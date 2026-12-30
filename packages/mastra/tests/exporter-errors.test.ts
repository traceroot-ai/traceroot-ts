/**
 * Error details — the exception event must carry the error's own type and stack.
 * Spans come from a real Mastra Observability instance, except where a test needs
 * an errorInfo without `name` or `stack`, as in early Mastra 1.x releases.
 */
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { SpanType, TracingEventType } from '@mastra/core/observability';
import type { AnyExportedSpan } from '@mastra/core/observability';
import { Observability } from '@mastra/observability';
import { InMemorySpanExporter } from '@opentelemetry/sdk-trace-base';
import { TraceRootExporter } from '../src/exporter';

function makeRig() {
  const memory = new InMemorySpanExporter();
  const exporter = new TraceRootExporter({
    apiKey: 'test-key',
    disableBatch: true,
    _spanExporter: memory,
  });
  return { exporter, memory };
}

function exceptionAttributes(memory: InMemorySpanExporter) {
  const [span] = memory.getFinishedSpans();
  assert.ok(span, 'span should be exported');
  assert.equal(span.events.length, 1);
  assert.equal(span.events[0].name, 'exception');
  return span.events[0].attributes ?? {};
}

/** Export one failed span whose errorInfo is exactly `errorInfo`. */
async function exportErrorInfo(errorInfo: AnyExportedSpan['errorInfo']) {
  const { exporter, memory } = makeRig();
  const now = new Date();
  const exportedSpan = {
    id: '00000000000000a1',
    traceId: '000000000000000000000000000000b1',
    name: 'failing-tool',
    type: SpanType.TOOL_CALL,
    isEvent: false,
    isRootSpan: true,
    startTime: now,
    endTime: now,
    errorInfo,
  } as unknown as AnyExportedSpan;
  await exporter.exportTracingEvent({ type: TracingEventType.SPAN_ENDED, exportedSpan });
  return exceptionAttributes(memory);
}

describe('exception event', () => {
  it('records the type and stack of an error thrown in a Mastra span', async () => {
    const { exporter, memory } = makeRig();
    const observability = new Observability({
      configs: { default: { serviceName: 'errors', exporters: [exporter] } },
    });
    const mastra = observability.getDefaultInstance();
    assert.ok(mastra);

    const error = new TypeError('order is undefined');
    const span = mastra.startSpan({ type: SpanType.TOOL_CALL, name: 'lookup-order' });
    span.error({ error, endSpan: true });
    await mastra.flush();

    const attributes = exceptionAttributes(memory);
    assert.equal(attributes['exception.type'], 'TypeError');
    assert.equal(attributes['exception.message'], 'order is undefined');
    assert.equal(attributes['exception.stacktrace'], error.stack);
  });

  it('still reads a stack from errorInfo.details', async () => {
    const attributes = await exportErrorInfo({
      message: 'boom',
      details: { stack: 'Error: boom\n  at old:1' },
    });
    assert.equal(attributes['exception.type'], 'Error');
    assert.equal(attributes['exception.stacktrace'], 'Error: boom\n  at old:1');
  });

  it('falls back to "Error" and omits the stack when Mastra reports neither', async () => {
    const attributes = await exportErrorInfo({ message: 'boom' });
    assert.equal(attributes['exception.type'], 'Error');
    assert.equal('exception.stacktrace' in attributes, false);
  });
});
