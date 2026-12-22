import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { trace, context, TraceFlags, createTraceState } from '@opentelemetry/api';
import { ExportResult, ExportResultCode } from '@opentelemetry/core';
import { Resource } from '@opentelemetry/resources';
import {
  AlwaysOnSampler,
  InMemorySpanExporter,
  ReadableSpan,
  SimpleSpanProcessor,
  SpanExporter,
} from '@opentelemetry/sdk-trace-base';
import { NodeTracerProvider } from '@opentelemetry/sdk-trace-node';
import { estimateSpanBytes, SizeLimitedSpanExporter } from '../src/size-limited-exporter';

const OK: ExportResult = { code: ExportResultCode.SUCCESS };
function httpFailure(code: number | string): ExportResult {
  return { code: ExportResultCode.FAILED, error: Object.assign(new Error('Rejected'), { code }) };
}

class Recorder implements SpanExporter {
  readonly calls: ReadableSpan[][] = [];
  readonly accepted: ReadableSpan[] = [];
  flushed = 0;
  closed = 0;
  constructor(
    private readonly response: (spans: ReadableSpan[], call: number) => ExportResult = () => OK,
  ) {}

  export(spans: ReadableSpan[], done: (r: ExportResult) => void): void {
    this.calls.push(spans);
    const result = this.response(spans, this.calls.length);
    if (result.code === ExportResultCode.SUCCESS) this.accepted.push(...spans);
    done(result);
  }
  async forceFlush(): Promise<void> {
    this.flushed++;
  }
  async shutdown(): Promise<void> {
    this.closed++;
  }
}

async function makeSpans(sizes: number[]): Promise<ReadableSpan[]> {
  const exporter = new InMemorySpanExporter();
  const provider = new NodeTracerProvider({
    sampler: new AlwaysOnSampler(),
    resource: new Resource({ service: 'test' }),
  });
  provider.addSpanProcessor(new SimpleSpanProcessor(exporter));
  const tracer = provider.getTracer('test-scope', '1.0');
  for (const [i, size] of sizes.entries()) {
    const span = tracer.startSpan(`span-${i}`, { attributes: { text: 'x'.repeat(size) } });
    span.end();
  }
  await provider.forceFlush();
  const result = exporter.getFinishedSpans();
  await provider.shutdown();
  return result;
}

function send(exporter: SpanExporter, spans: ReadableSpan[]): Promise<ExportResult> {
  return new Promise((resolve) => exporter.export(spans, resolve));
}

function status(result: ExportResult): number | undefined {
  return (result.error as (Error & { code?: number }) | undefined)?.code;
}

describe('size-limited public span exporter', () => {
  it('passes small batches through once, preserving the original span objects', async () => {
    const spans = await makeSpans([50, 50, 50]);
    const inner = new Recorder();
    const exporter = new SizeLimitedSpanExporter(inner, 10_000);
    assert.equal((await send(exporter, spans)).code, ExportResultCode.SUCCESS);
    assert.equal(inner.calls.length, 1);
    assert.deepEqual(inner.accepted, spans);
    inner.accepted.forEach((span, i) => assert.strictEqual(span, spans[i]));
  });

  it('splits estimated oversized batches into bounded groups, preserving order and identity', async () => {
    const spans = await makeSpans([2000, 2000, 2000, 2000, 2000]);
    const maxBytes = Math.max(...spans.map(estimateSpanBytes)) * 2;
    const inner = new Recorder();
    assert.equal(
      (await send(new SizeLimitedSpanExporter(inner, maxBytes), spans)).code,
      ExportResultCode.SUCCESS,
    );
    assert.deepEqual(
      inner.calls.map((batch) => batch.length),
      [2, 2, 1],
    );
    assert.deepEqual(inner.accepted, spans);
    for (const batch of inner.calls) {
      assert.ok(batch.reduce((n, span) => n + estimateSpanBytes(span), 0) <= maxBytes);
    }
  });

  it('bisects a rejected 413 and never resends a successful sub-batch', async () => {
    const spans = await makeSpans([20, 20, 20, 20, 20]);
    const inner = new Recorder((batch) => (batch.length > 2 ? httpFailure(413) : OK));
    assert.equal(
      (await send(new SizeLimitedSpanExporter(inner, 1_000_000), spans)).code,
      ExportResultCode.SUCCESS,
    );
    assert.deepEqual(
      inner.calls.map((batch) => batch.length),
      [5, 2, 3, 1, 2],
    );
    assert.deepEqual(inner.accepted, spans);
  });

  it('bisects an explicit string-valued 413', async () => {
    const spans = await makeSpans([20, 20]);
    const inner = new Recorder((batch) => (batch.length > 1 ? httpFailure('413') : OK));
    assert.equal(
      (await send(new SizeLimitedSpanExporter(inner), spans)).code,
      ExportResultCode.SUCCESS,
    );
    assert.deepEqual(inner.calls, [spans, [spans[0]], [spans[1]]]);
    assert.deepEqual(inner.accepted, spans);
  });

  it('isolates an individually oversized span, reports rejection and exports both neighbours', async () => {
    const spans = await makeSpans([10, 20_000, 10]);
    const inner = new Recorder((batch) => (batch.includes(spans[1]) ? httpFailure(413) : OK));
    const result = await send(new SizeLimitedSpanExporter(inner, 5_000), spans);
    assert.equal(status(result), 413);
    assert.deepEqual(inner.calls, [[spans[0]], [spans[1]], [spans[2]]]);
    assert.deepEqual(inner.accepted, [spans[0], spans[2]]);
  });

  it('continues after a 413 singleton found by fallback splitting', async () => {
    const spans = await makeSpans([10, 20_000, 10]);
    const inner = new Recorder((batch) => (batch.includes(spans[1]) ? httpFailure(413) : OK));
    const result = await send(new SizeLimitedSpanExporter(inner, 1_000_000), spans);
    assert.equal(status(result), 413);
    assert.deepEqual(inner.accepted, [spans[0], spans[2]]);
    assert.equal(
      inner.calls.filter((batch) => batch.length === 1 && batch[0] === spans[1]).length,
      1,
    );
  });

  it('does not retry ambiguous errors and attempts later groups', async () => {
    const spans = await makeSpans([2000, 2000, 2000]);
    const inner = new Recorder((_batch, call) => (call === 1 ? httpFailure(500) : OK));
    const maxBytes = Math.max(...spans.map(estimateSpanBytes));
    const result = await send(new SizeLimitedSpanExporter(inner, maxBytes), spans);
    assert.equal(status(result), 500);
    assert.deepEqual(
      inner.calls,
      spans.map((span) => [span]),
    );
    assert.deepEqual(inner.accepted, spans.slice(1));
  });

  it('handles synchronous transport throws without losing later groups', async () => {
    const spans = await makeSpans([2000, 2000]);
    const inner = new Recorder((_batch, call) => {
      if (call === 1) throw new Error('transport failed');
      return OK;
    });
    const result = await send(
      new SizeLimitedSpanExporter(inner, Math.max(...spans.map(estimateSpanBytes))),
      spans,
    );
    assert.equal(result.error?.message, 'transport failed');
    assert.deepEqual(inner.accepted, [spans[1]]);
  });

  it('does not let splitting multiply the export deadline or resend a timed-out request', async () => {
    const spans = await makeSpans([2000, 2000]);
    const calls: ReadableSpan[][] = [];
    let lateCallback: ((result: ExportResult) => void) | undefined;
    const inner: SpanExporter = {
      export(batch, done) {
        calls.push(batch);
        lateCallback = done;
      },
      async shutdown() {},
    };
    const exporter = new SizeLimitedSpanExporter(
      inner,
      Math.max(...spans.map(estimateSpanBytes)),
      20,
    );
    const result = await send(exporter, spans);
    assert.equal(result.error?.message, 'TraceRoot span export timed out');
    assert.deepEqual(calls, [[spans[0]]]);
    lateCallback?.(httpFailure(413));
    await exporter.forceFlush();
    assert.deepEqual(calls, [[spans[0]]]);
  });

  it('stops fallback bisection and later groups on a timed-out subrequest', async () => {
    const spans = await makeSpans([2000, 2000, 2000]);
    const calls: ReadableSpan[][] = [];
    const inner: SpanExporter = {
      export(batch, done) {
        calls.push(batch);
        if (batch.length > 1) done(httpFailure(413));
      },
      async shutdown() {},
    };
    const maxBytes = 2 * Math.max(...spans.map(estimateSpanBytes));
    const result = await send(new SizeLimitedSpanExporter(inner, maxBytes, 20), spans);
    assert.equal(result.error?.name, 'TraceRootExportTimeoutError');
    assert.deepEqual(calls, [spans.slice(0, 2), [spans[0]]]);
  });

  it('rejects a response arriving after the deadline before the timer can run', async (t) => {
    const spans = await makeSpans([2000, 2000]);
    for (const lateResult of [OK, httpFailure(413)]) {
      let now = 0;
      const clock = t.mock.method(performance, 'now', () => now);
      try {
        const calls: ReadableSpan[][] = [];
        const inner: SpanExporter = {
          export(batch, done) {
            calls.push(batch);
            // Model a callback after the monotonic deadline while the event
            // loop has not yet run the scheduled timeout handler.
            now = 101;
            done(lateResult);
            done(OK);
          },
          async shutdown() {},
        };
        const result = await send(new SizeLimitedSpanExporter(inner, 1_000_000, 100), spans);
        assert.equal(result.error?.name, 'TraceRootExportTimeoutError');
        assert.deepEqual(calls, [spans]);
      } finally {
        clock.mock.restore();
      }
    }
  });

  it('waits for another export started while forceFlush drains pending work', async () => {
    const spans = await makeSpans([20, 20]);
    const callbacks: ((result: ExportResult) => void)[] = [];
    const inner: SpanExporter = {
      export(_batch, done) {
        callbacks.push(done);
      },
      async shutdown() {},
    };
    const exporter = new SizeLimitedSpanExporter(inner);
    const first = send(exporter, [spans[0]]);
    let flushed = false;
    const flush = exporter.forceFlush().then(() => {
      flushed = true;
    });
    const second = send(exporter, [spans[1]]);
    callbacks[0](OK);
    await first;
    await new Promise<void>((resolve) => setImmediate(resolve));
    assert.equal(flushed, false);
    callbacks[1](OK);
    await Promise.all([second, flush]);
    assert.equal(flushed, true);
  });

  it('emits no requests for an empty batch and rejects invalid budgets', async () => {
    const inner = new Recorder();
    assert.equal(
      (await send(new SizeLimitedSpanExporter(inner), [])).code,
      ExportResultCode.SUCCESS,
    );
    assert.equal(inner.calls.length, 0);
    assert.throws(() => new SizeLimitedSpanExporter(inner, 0), RangeError);
  });

  it('waits for all subrequests during flush and shutdown, and shuts down once', async () => {
    const spans = await makeSpans([2000, 2000]);
    const callbacks: ((result: ExportResult) => void)[] = [];
    let flushes = 0;
    let closes = 0;
    const inner: SpanExporter = {
      export(_spans, done) {
        callbacks.push(done);
      },
      async forceFlush() {
        flushes++;
      },
      async shutdown() {
        closes++;
      },
    };
    const exporter = new SizeLimitedSpanExporter(inner, Math.max(...spans.map(estimateSpanBytes)));
    const result = send(exporter, spans);
    const flushed = exporter.forceFlush();
    const closed = exporter.shutdown();
    assert.strictEqual(closed, exporter.shutdown());
    assert.equal(callbacks.length, 1);
    assert.equal(flushes, 0);
    assert.equal(closes, 0);
    callbacks[0](OK);
    await new Promise<void>((resolve) => setImmediate(resolve));
    assert.equal(callbacks.length, 2);
    assert.equal(flushes, 0);
    assert.equal(closes, 0);
    callbacks[1](OK);
    assert.equal((await result).code, ExportResultCode.SUCCESS);
    await Promise.all([flushed, closed]);
    assert.equal(flushes, 1);
    assert.equal(closes, 1);
    assert.equal((await send(exporter, spans)).code, ExportResultCode.FAILED);
  });

  it('calls the result callback exactly once even when transport misbehaves', async () => {
    const spans = await makeSpans([50]);
    const inner: SpanExporter = {
      export(_spans, done) {
        done(OK);
        done(httpFailure(500));
      },
      async shutdown() {},
    };
    const exporter = new SizeLimitedSpanExporter(inner);
    let callbacks = 0;
    exporter.export(spans, () => {
      callbacks++;
    });
    await exporter.forceFlush();
    assert.equal(callbacks, 1);
  });

  it('estimates protobuf size conservatively for multibyte text, arrays, events, links and resources', async () => {
    const exporterRequire = createRequire(
      createRequire(__filename).resolve('@opentelemetry/exporter-trace-otlp-proto'),
    );
    const { ProtobufTraceSerializer } = exporterRequire('@opentelemetry/otlp-transformer');
    const memory = new InMemorySpanExporter();
    const provider = new NodeTracerProvider({
      sampler: new AlwaysOnSampler(),
      resource: new Resource({ service: '服務'.repeat(500), labels: ['é', '😀'] }),
    });
    provider.addSpanProcessor(new SimpleSpanProcessor(memory));
    const tracer = provider.getTracer('scope'.repeat(100), '1.0');
    const remote = {
      traceId: '1'.repeat(32),
      spanId: '2'.repeat(16),
      isRemote: true,
      traceFlags: TraceFlags.SAMPLED,
      traceState: createTraceState('vendor=' + 'x'.repeat(200)),
    };
    const parent = trace.setSpanContext(context.active(), remote);
    const span = tracer.startSpan(
      'name😀',
      {
        attributes: {
          unicode: '你好😀'.repeat(3000),
          numbers: [-1, 25, 1.2],
          flags: [true, false],
          strings: ['a', '日本語', '😀'],
        },
        links: [{ context: remote, attributes: { link: 'x'.repeat(1000) } }],
      },
      parent,
    );
    span.addEvent('event', { event: 'é'.repeat(1000) });
    span.setStatus({ code: 2, message: 'failed'.repeat(500) });
    span.end();
    await provider.forceFlush();
    const spans = memory.getFinishedSpans();
    assert.equal(spans.length, 1);
    const actual = ProtobufTraceSerializer.serializeRequest(spans).byteLength;
    assert.ok(estimateSpanBytes(spans[0]) >= actual, `estimate below wire size ${actual}`);
    await provider.shutdown();
  });
});
