import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { ROOT_CONTEXT } from '@opentelemetry/api';
import {
  BasicTracerProvider,
  InMemorySpanExporter,
  type SpanProcessor,
} from '@opentelemetry/sdk-trace-base';
import {
  OpenInferenceBatchSpanProcessor,
  OpenInferenceSimpleSpanProcessor,
} from '@arizeai/openinference-vercel';
import {
  createUnhoistedVercelSpanProcessor,
  createVercelSpanProcessor,
} from '../src/vercel-span-processors';

async function exportRoots(makeProcessor: (exporter: InMemorySpanExporter) => SpanProcessor) {
  const exporter = new InMemorySpanExporter();
  const provider = new BasicTracerProvider();
  provider.addSpanProcessor(makeProcessor(exporter));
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
    return spans.map(({ name, status }) => ({ name, status }));
  } finally {
    await provider.shutdown();
  }
}

describe('Vercel span processor compatibility', () => {
  for (const batch of [false, true]) {
    it(`matches the installed processor's root names and statuses in ${batch ? 'batch' : 'simple'} mode`, async () => {
      const expected = await exportRoots((exporter) =>
        batch
          ? new OpenInferenceBatchSpanProcessor({ exporter })
          : new OpenInferenceSimpleSpanProcessor({ exporter }),
      );
      for (const make of [createVercelSpanProcessor, createUnhoistedVercelSpanProcessor]) {
        const actual = await exportRoots((exporter) => make(exporter, batch ? {} : undefined));
        assert.deepEqual(actual, expected);
      }
    });
  }
});
