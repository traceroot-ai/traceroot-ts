import { afterEach, beforeEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { setTimeout as sleep } from 'node:timers/promises';
import { SpanStatusCode } from '@opentelemetry/api';
import { InMemorySpanExporter, SimpleSpanProcessor } from '@opentelemetry/sdk-trace-base';
import { NodeTracerProvider } from '@opentelemetry/sdk-trace-node';
import { observe } from '../src/observe';
import { SpanAttributes } from '../src/constants';
import { _resetForTesting } from '../src/traceroot';

const CANCELLED = SpanAttributes.SPAN_CANCELLED;

describe('observe() when the call is aborted', () => {
  let exporter: InMemorySpanExporter;
  let provider: NodeTracerProvider;

  beforeEach(() => {
    exporter = new InMemorySpanExporter();
    provider = new NodeTracerProvider();
    provider.addSpanProcessor(new SimpleSpanProcessor(exporter));
    provider.register();
  });

  afterEach(async () => {
    await provider.shutdown();
    exporter.reset();
    _resetForTesting();
  });

  const byName = () => new Map(exporter.getFinishedSpans().map((s) => [s.name, s]));

  it('marks an aborted call cancelled, not errored', async () => {
    const controller = new AbortController();
    const call = observe({ name: 'search_hotels', type: 'tool' }, async () => {
      await sleep(10_000, undefined, { signal: controller.signal });
      return 'done';
    });
    controller.abort();
    await assert.rejects(call, { name: 'AbortError' });

    const span = byName().get('search_hotels')!;
    assert.equal(span.attributes[CANCELLED], true);
    assert.deepEqual(
      span.events.map((e) => e.name),
      ['cancelled'],
    );
    assert.equal(span.status.code, SpanStatusCode.UNSET);
  });

  it('marks each aborted level and not the coordinator that handled it', async () => {
    const result = await observe({ name: 'coordinator', type: 'agent' }, async () => {
      const controller = new AbortController();
      const subAgent = observe({ name: 'hotel_agent', type: 'agent' }, async () =>
        observe({ name: 'search_hotels', type: 'tool' }, async () =>
          sleep(10_000, undefined, { signal: controller.signal }),
        ),
      );
      await sleep(5);
      controller.abort(); // the user switched to a different request
      await subAgent.catch(() => undefined);
      return 'switched tasks';
    });
    assert.equal(result, 'switched tasks');

    const spans = byName();
    assert.equal(spans.get('search_hotels')!.attributes[CANCELLED], true);
    assert.equal(spans.get('hotel_agent')!.attributes[CANCELLED], true);
    assert.equal(spans.get('coordinator')!.attributes[CANCELLED], undefined);
    assert.equal(spans.get('coordinator')!.status.code, SpanStatusCode.UNSET);
  });

  it('still records a normal error as ERROR', async () => {
    await assert.rejects(
      observe({ name: 'broken' }, async () => {
        throw new Error('boom');
      }),
    );
    const span = byName().get('broken')!;
    assert.equal(span.status.code, SpanStatusCode.ERROR);
    assert.equal(span.attributes[CANCELLED], undefined);
  });

  it('treats a timeout as an error, not a cancellation', async () => {
    await assert.rejects(
      observe({ name: 'slow' }, async () =>
        sleep(10_000, undefined, { signal: AbortSignal.timeout(5) }),
      ),
    );
    const span = byName().get('slow')!;
    assert.equal(span.status.code, SpanStatusCode.ERROR);
    assert.equal(span.attributes[CANCELLED], undefined);
  });

  it('treats a fetch-style TimeoutError as an error', async () => {
    await assert.rejects(
      observe({ name: 'fetch_like' }, async () => {
        throw new DOMException('The operation timed out.', 'TimeoutError');
      }),
    );
    const span = byName().get('fetch_like')!;
    assert.equal(span.status.code, SpanStatusCode.ERROR);
    assert.equal(span.attributes[CANCELLED], undefined);
  });

  it('marks an abort whose reason is an AbortError DOMException cancelled', async () => {
    const controller = new AbortController();
    controller.abort(new DOMException('user switched tasks', 'AbortError'));
    await assert.rejects(
      observe({ name: 'abort_with_reason' }, async () => {
        controller.signal.throwIfAborted();
      }),
    );
    const span = byName().get('abort_with_reason')!;
    assert.equal(span.attributes[CANCELLED], true);
    assert.equal(span.status.code, SpanStatusCode.UNSET);
  });

  it('records an abort with a custom Error reason as ERROR (documented limitation)', async () => {
    const controller = new AbortController();
    controller.abort(new Error('user switched tasks'));
    await assert.rejects(
      observe({ name: 'custom_reason' }, async () => {
        controller.signal.throwIfAborted();
      }),
    );
    const span = byName().get('custom_reason')!;
    assert.equal(span.status.code, SpanStatusCode.ERROR);
    assert.equal(span.attributes[CANCELLED], undefined);
  });

  it('marks an aborted async generator cancelled', async () => {
    const controller = new AbortController();
    async function* stream() {
      yield 'first';
      await sleep(10_000, undefined, { signal: controller.signal });
      yield 'second';
    }
    const gen = observe({ name: 'stream_reply', type: 'llm' }, stream);
    const consume = (async () => {
      for await (const _ of gen) {
        // keep reading until aborted
      }
    })();
    await sleep(5);
    controller.abort();
    await assert.rejects(consume, { name: 'AbortError' });

    const span = byName().get('stream_reply')!;
    assert.equal(span.attributes[CANCELLED], true);
    assert.equal(span.status.code, SpanStatusCode.UNSET);
  });
});
