// OE-8: trace-native execution parity (Python OE-4): span hierarchy, attributes, isolation.
import { afterEach, beforeEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  InMemorySpanExporter,
  SimpleSpanProcessor,
  ReadableSpan,
} from '@opentelemetry/sdk-trace-base';
import { NodeTracerProvider } from '@opentelemetry/sdk-trace-node';

import { _resetSpansState } from '../src/spans';
import { _resetForTesting } from '../src/traceroot';
import { observe, _resetObserveState } from '../src/observe';
import { Dataset, evaluate, evaluateAsync, FakeTransport } from '../src/eval';
import type { ScorerContext } from '../src/eval';

// Cloud-only: every run reports and exports its per-case spans. These structural tests run
// through a non-network FakeTransport (a stand-in cloud transport) so spans are inspectable.
const reported = () => ({ transport: new FakeTransport() });

let exporter: InMemorySpanExporter;
let provider: NodeTracerProvider;

beforeEach(() => {
  exporter = new InMemorySpanExporter();
  provider = new NodeTracerProvider({ spanProcessors: [new SimpleSpanProcessor(exporter)] });
  provider.register();
});
afterEach(async () => {
  await provider.shutdown();
  exporter.reset();
  _resetForTesting();
  _resetObserveState();
  _resetSpansState();
});

function ds(n: number, extra: Record<string, unknown> = {}): Dataset {
  const d = new Dataset('d');
  for (let i = 0; i < n; i++) d.upsert({ input: i, id: `c${i}`, expected: i, ...extra });
  return d;
}
const echo = (x: unknown) => x;
const exact = (ctx: ScorerContext) => (ctx.output === ctx.expected ? 1 : 0);

function byName(spans: ReadableSpan[]): Record<string, ReadableSpan> {
  return Object.fromEntries(spans.map((s) => [s.name, s]));
}

describe('span hierarchy', () => {
  it('emits evaluation-item -> task + scorer sibling', async () => {
    await evaluate({ name: 'r', dataset: ds(1), task: echo, scorers: [exact], ...reported() });
    const spans = exporter.getFinishedSpans();
    assert.deepEqual(spans.map((s) => s.name).sort(), ['evaluation-item', 'exact', 'task']);
    const by = byName(spans);
    const rootId = by['evaluation-item'].spanContext().spanId;
    assert.equal(by['evaluation-item'].parentSpanContext?.spanId, undefined);
    assert.equal(by['task'].parentSpanContext?.spanId, rootId);
    assert.equal(by['exact'].parentSpanContext?.spanId, rootId); // sibling of task, under root
  });

  it('user observe() span nests under the task span', async () => {
    const taskWithInner = async (x: unknown) =>
      observe({ name: 'inner_llm', type: 'llm' }, () => x);
    await evaluateAsync({
      name: 'r',
      dataset: ds(1),
      task: taskWithInner,
      scorers: [exact],
      ...reported(),
    });
    const by = byName(exporter.getFinishedSpans());
    assert.ok(by['inner_llm']);
    assert.equal(by['inner_llm'].parentSpanContext?.spanId, by['task'].spanContext().spanId);
  });
});

describe('concurrency isolation', () => {
  it('5 concurrent cases produce 5 clean traces', async () => {
    await evaluate({
      name: 'r',
      dataset: ds(5),
      task: echo,
      scorers: [exact],
      maxConcurrency: 5,
      ...reported(),
    });
    const spans = exporter.getFinishedSpans();
    const byTrace = new Map<string, ReadableSpan[]>();
    for (const s of spans) {
      const t = s.spanContext().traceId;
      byTrace.set(t, [...(byTrace.get(t) ?? []), s]);
    }
    assert.equal(byTrace.size, 5);
    for (const traceSpans of byTrace.values()) {
      assert.deepEqual(traceSpans.map((s) => s.name).sort(), ['evaluation-item', 'exact', 'task']);
      const by = byName(traceSpans);
      const rootId = by['evaluation-item'].spanContext().spanId;
      assert.equal(by['task'].parentSpanContext?.spanId, rootId);
      assert.equal(by['exact'].parentSpanContext?.spanId, rootId);
    }
  });
});

describe('eval attributes and trace id', () => {
  it('root/task/scorer attributes', async () => {
    const dataset = ds(1, { metadata: { cat: 'x' }, sourceTraceId: 't1', sourceSpanId: 's1' });
    await evaluate({
      name: 'routing-v2',
      dataset: dataset,
      task: echo,
      scorers: [exact],
      ...reported(),
    });
    const by = byName(exporter.getFinishedSpans());
    const root = by['evaluation-item'].attributes;
    assert.equal(root['traceroot.span.type'], 'evaluation');
    assert.equal(root['traceroot.eval.run_name'], 'routing-v2');
    assert.equal(root['traceroot.eval.dataset_name'], 'd');
    assert.equal(root['traceroot.eval.case_id'], 'c0');
    assert.equal(root['traceroot.eval.has_expected'], true);
    assert.equal(root['traceroot.eval.source_trace_id'], 't1');
    assert.equal(root['traceroot.eval.source_span_id'], 's1');
    assert.equal(by['task'].attributes['traceroot.eval.task_name'], 'echo');
    assert.equal(by['exact'].attributes['traceroot.eval.scorer_name'], 'exact');
    assert.equal(by['exact'].attributes['traceroot.eval.score_value'], 1);
  });

  it('task and scorer spans carry canonical SPAN_TYPE (platform ingests them as eval spans)', async () => {
    // Regression: TASK and SCORER spans must set traceroot.span.type ('task'/'scorer') exactly as
    // Python does; without it the platform ingests them as generic SPAN with is_evaluation=0. The
    // root already set it -- the SDK-created children did not. OpenInference kind + I/O preserved.
    await evaluate({ name: 'r', dataset: ds(1), task: echo, scorers: [exact], ...reported() });
    const by = byName(exporter.getFinishedSpans());
    assert.equal(by['evaluation-item'].attributes['traceroot.span.type'], 'evaluation');
    assert.equal(by['task'].attributes['traceroot.span.type'], 'task');
    assert.equal(by['exact'].attributes['traceroot.span.type'], 'scorer');
    // OpenInference classification + input value are preserved on the very same spans.
    assert.equal(by['task'].attributes['openinference.span.kind'], 'CHAIN');
    assert.equal(by['exact'].attributes['openinference.span.kind'], 'EVALUATOR');
    assert.ok('input.value' in by['task'].attributes);
  });

  it('has_expected false when absent, run_name on all spans', async () => {
    const d = new Dataset('d');
    d.upsert({ input: 1, id: 'c0' });
    await evaluate({ name: 'run-x', dataset: d, task: echo, scorers: [exact], ...reported() });
    const by = byName(exporter.getFinishedSpans());
    assert.equal(by['evaluation-item'].attributes['traceroot.eval.has_expected'], false);
    for (const n of ['evaluation-item', 'task', 'exact']) {
      assert.equal(by[n].attributes['traceroot.eval.run_name'], 'run-x');
    }
  });

  it('trace id returned per item and matches root (reported run)', async () => {
    // Parity with Python: a result carries a trace id only for a REPORTED run.
    const { FakeTransport } = await import('../src/eval');
    const result = await evaluate({
      name: 'r',
      dataset: ds(1),
      task: echo,
      scorers: [exact],
      transport: new FakeTransport(),
    });
    const root = byName(exporter.getFinishedSpans())['evaluation-item'];
    assert.equal(result.itemResults[0].traceId, root.spanContext().traceId);
  });

  it('task error marks span and isolates', async () => {
    const boom = (x: number) => {
      if (x === 1) throw new Error('kaboom');
      return x;
    };
    const result = await evaluate({
      name: 'r',
      dataset: ds(3),
      task: boom,
      scorers: [exact],
      ...reported(),
    });
    const byId = Object.fromEntries(result.itemResults.map((it) => [it.caseId, it]));
    assert.ok(byId.c1.error?.includes('kaboom'));
    assert.equal(byId.c0.error, null);
    const errTasks = exporter
      .getFinishedSpans()
      .filter((s) => s.name === 'task' && s.attributes['traceroot.eval.error']);
    assert.ok(
      errTasks.some((s) => String(s.attributes['traceroot.eval.error']).includes('kaboom')),
    );
  });
});

describe('llm judge trace', () => {
  it('the judge emits a nested LLM span (input=prompt, output=response)', async () => {
    const { llmJudge } = await import('../src/eval');
    const judge = llmJudge({
      name: 'conciseness',
      model: 'claude-sonnet-5',
      messages: [{ role: 'user', content: 'ANSWER:\n{{output}}' }],
      complete: () => '0.8', // deterministic, no network
    });
    const d = new Dataset('d');
    d.upsert({ input: 0, id: 'c0', expected: 0 });
    await evaluate({ name: 'r', dataset: d, task: echo, scorers: [judge], ...reported() });

    const by = byName(exporter.getFinishedSpans());
    const llm = by['llm_judge:conciseness'];
    const scorer = by['conciseness']; // scorer span named by the judge
    assert.ok(llm, 'expected a nested llm_judge span');
    assert.equal(llm.parentSpanContext?.spanId, scorer.spanContext().spanId); // nested under the scorer
    assert.match(String(llm.attributes['input.value']), /ANSWER/); // rendered prompt in
    assert.match(String(llm.attributes['output.value']), /0\.8/); // model response out
  });

  it('self-instruments a custom complete even when a provider integration is active', async () => {
    // A user-supplied complete is NOT what the provider integration traces (it never calls the
    // provider SDK), so we must still emit our own LLM span for it — otherwise the judge call
    // would have no span at all. Deferring to the integration only applies to the default dispatch.
    const { llmJudge } = await import('../src/eval');
    const { __setInstrumentedProvidersForTest } = await import('../src/instrumentation');
    __setInstrumentedProvidersForTest(['anthropic']); // active anthropic integration
    try {
      const judge = llmJudge({
        name: 'conciseness',
        model: 'claude-sonnet-5', // anthropic model, but reached via a custom complete below
        messages: [{ role: 'user', content: 'ANSWER:\n{{output}}' }],
        complete: () => '0.8',
      });
      const d = new Dataset('d');
      d.upsert({ input: 0, id: 'c0', expected: 0 });
      const result = await evaluate({
        name: 'r',
        dataset: d,
        task: echo,
        scorers: [judge],
        ...reported(),
      });
      const by = byName(exporter.getFinishedSpans());
      const llm = by['llm_judge:conciseness'];
      assert.ok(llm, 'a custom complete must be self-instrumented, integration or not');
      assert.equal(llm.parentSpanContext?.spanId, by['conciseness'].spanContext().spanId); // nested under scorer
      assert.equal(result.itemResults[0].scores[0].value, 0.8); // judge still ran + scored
    } finally {
      __setInstrumentedProvidersForTest([]); // reset for other tests
    }
  });
});

describe('local runs export nothing', () => {
  // `local: true` means the run's data never leaves the process. Swapping the transport alone
  // does not deliver that: the per-case span tree carries the case input and the task output as
  // span I/O, so creating those spans on the configured (exporting) tracer ships exactly the
  // payloads local promised to keep in-process.
  const localRun = () => ({ name: 'r', dataset: ds(1), task: echo, scorers: [exact], local: true });

  it('exports no eval spans, while a reported run does', async () => {
    await evaluate(localRun());
    assert.deepEqual(
      exporter.getFinishedSpans().map((s) => s.name),
      [],
    );

    await evaluate({ name: 'r', dataset: ds(1), task: echo, scorers: [exact], ...reported() });
    assert.deepEqual(
      exporter
        .getFinishedSpans()
        .map((s) => s.name)
        .sort(),
      ['evaluation-item', 'exact', 'task'],
    );
  });

  it('still runs the whole span-driven pipeline, and reports no trace id', async () => {
    const result = await evaluate(localRun());
    assert.equal(result.itemResults[0].scores[0].value, 1); // scored as usual
    assert.equal(result.itemResults[0].traceId, null); // nothing was exported to link to
  });

  it('does not warn that the SDK was never initialized', async () => {
    const warnings: string[] = [];
    const realWarn = console.warn;
    console.warn = (...args: unknown[]) => warnings.push(String(args[0]));
    try {
      await evaluate(localRun());
    } finally {
      console.warn = realWarn;
    }
    assert.deepEqual(warnings, []);
  });
});
