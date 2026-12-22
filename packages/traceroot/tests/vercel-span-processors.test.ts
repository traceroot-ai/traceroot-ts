import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { ROOT_CONTEXT, SpanStatusCode } from '@opentelemetry/api';
import { BasicTracerProvider, InMemorySpanExporter } from '@opentelemetry/sdk-trace-base';
import {
  OpenInferenceBatchSpanProcessor,
  OpenInferenceSimpleSpanProcessor,
} from '../src/vendor/openinference-vercel';

async function exportRoots(batch: boolean) {
  const exporter = new InMemorySpanExporter();
  const processor = batch
    ? new OpenInferenceBatchSpanProcessor({ exporter })
    : new OpenInferenceSimpleSpanProcessor({ exporter });
  const provider = new BasicTracerProvider({ spanProcessors: [processor] });
  try {
    const tracer = provider.getTracer('test');
    tracer
      .startSpan(
        'wrapper',
        {
          attributes: { 'operation.name': 'turn', 'ai.telemetry.functionId': 'help' },
        },
        ROOT_CONTEXT,
      )
      .end();
    tracer
      .startSpan(
        'ai.wrapper',
        {
          attributes: { 'operation.name': 'turn', 'gen_ai.system': 'test' },
        },
        ROOT_CONTEXT,
      )
      .end();
    await provider.forceFlush();
    const spans = exporter.getFinishedSpans();
    assert.equal(spans.length, 2);
    return spans.map(({ name, status }) => ({ name, code: status.code }));
  } finally {
    await provider.shutdown();
  }
}

describe('Vercel span processor compatibility', () => {
  const expected = [
    { name: 'turn', code: SpanStatusCode.OK },
    { name: 'ai.wrapper', code: SpanStatusCode.OK },
  ];
  for (const batch of [false, true]) {
    it(`preserves the 2.8.1 root names and statuses in ${batch ? 'batch' : 'simple'} mode`, async () => {
      assert.deepEqual(await exportRoots(batch), expected);
    });
  }
});
