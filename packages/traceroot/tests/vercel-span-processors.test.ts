import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { describe, it } from 'node:test';
import { ROOT_CONTEXT, SpanStatusCode } from '@opentelemetry/api';
import { BasicTracerProvider, InMemorySpanExporter } from '@opentelemetry/sdk-trace-base';
import { createVercelSpanProcessor } from '../src/vercel-span-processors';

async function exportRoots(batch: boolean) {
  const exporter = new InMemorySpanExporter();
  const provider = new BasicTracerProvider();
  provider.addSpanProcessor(createVercelSpanProcessor(exporter, batch ? {} : undefined));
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
  // The published processors changed these two root spans in 2.8.1. Read the installed
  // version without evaluating the upstream entry, which fails in non-hoisted installs.
  const entry = require.resolve('@arizeai/openinference-vercel');
  const manifest = resolve(dirname(entry), '../../package.json');
  const { version } = JSON.parse(readFileSync(manifest, 'utf8')) as { version: string };
  const olderRoots = version.startsWith('2.7.') || version === '2.8.0';
  const expected = olderRoots
    ? [
        { name: 'wrapper', code: SpanStatusCode.UNSET },
        { name: 'turn', code: SpanStatusCode.OK },
      ]
    : [
        { name: 'turn', code: SpanStatusCode.OK },
        { name: 'ai.wrapper', code: SpanStatusCode.OK },
      ];
  for (const batch of [false, true]) {
    it(`matches the installed processor's root names and statuses in ${batch ? 'batch' : 'simple'} mode`, async () => {
      assert.deepEqual(await exportRoots(batch), expected);
    });
  }
});
