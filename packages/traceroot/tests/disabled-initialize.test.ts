// initialize({ enabled: false }) must hold: no traced call may start the SDK from TRACEROOT_API_KEY
// after it. Anything exported goes to a server on 127.0.0.1, so these tests see real exports.
import { after, afterEach, before, beforeEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { gunzipSync } from 'node:zlib';
import { context, propagation, trace } from '@opentelemetry/api';
import { InMemorySpanExporter, SimpleSpanProcessor } from '@opentelemetry/sdk-trace-base';
import { NodeTracerProvider } from '@opentelemetry/sdk-trace-node';

import { TraceRoot, _resetForTesting } from '../src/traceroot';
import { __setInstrumentedProvidersForTest } from '../src/instrumentation';
import { observe } from '../src/observe';
import { startSpan, _resetSpansState } from '../src/spans';
import { Dataset, evaluate, FakeTransport, llmJudge } from '../src/eval';
import type { ScorerContext } from '../src/eval';
import { _setJudgeProviderImport } from '../src/eval/scorers';

const ENV = [
  'TRACEROOT_API_KEY',
  'TRACEROOT_ENABLED',
  'TRACEROOT_HOST_URL',
  'TRACEROOT_GIT_REPO',
  'TRACEROOT_GIT_REF',
];
const savedEnv = Object.fromEntries(ENV.map((name) => [name, process.env[name]]));

function setEnv(name: string, value: string | undefined): void {
  if (value === undefined) delete process.env[name];
  else process.env[name] = value;
}

const exportedBodies: string[] = [];
const warnings: string[] = [];
const originalWarn = console.warn;
const server = createServer((req, res) => {
  const chunks: Buffer[] = [];
  req.on('data', (chunk: Buffer) => chunks.push(chunk));
  req.on('end', () => {
    const body = Buffer.concat(chunks);
    const gzipped = req.headers['content-encoding'] === 'gzip';
    exportedBodies.push((gzipped ? gunzipSync(body) : body).toString('latin1'));
    res.end();
  });
});

/** Whether a span with this name reached the server. */
async function exported(spanName: string): Promise<boolean> {
  await TraceRoot.flush();
  return exportedBodies.some((body) => body.includes(spanName));
}

async function assertNotStarted(): Promise<void> {
  assert.equal(TraceRoot.isInitialized(), false);
  assert.equal(TraceRoot.isTracingActive(), false);
  await TraceRoot.flush();
  assert.equal(exportedBodies.length, 0);
}

async function assertExports(): Promise<void> {
  await observe({ name: 'probe' }, async () => 1);
  assert.equal(TraceRoot.isTracingActive(), true);
  assert.equal(await exported('probe'), true);
}

interface TracedCall {
  label: string;
  run: () => Promise<unknown>;
  /** The span it exports once the SDK is started; the judge leaves its span to the provider's. */
  span?: string;
}

const tracedCalls: TracedCall[] = [
  {
    label: 'observe() with a sync function',
    run: () => observe({ name: 'probe' }, () => 1),
    span: 'probe',
  },
  {
    label: 'observe() with an async function',
    run: () => observe({ name: 'probe' }, async () => 1),
    span: 'probe',
  },
  {
    label: 'observe() with an async generator',
    run: async () => {
      const items = observe({ name: 'probe' }, async function* () {
        yield 1;
      });
      for await (const _item of items) {
        // consume
      }
    },
    span: 'probe',
  },
  {
    label: 'startSpan()',
    run: async () => startSpan({ name: 'probe' }).end(),
    span: 'probe',
  },
  {
    label: 'a reported evaluation',
    run: async () => {
      const dataset = new Dataset('d');
      dataset.upsert({ id: 'c0', input: 1, expected: 1 });
      const result = await evaluate({
        name: 'r',
        dataset,
        task: (x: unknown) => x,
        scorers: [(ctx: ScorerContext) => (ctx.output === ctx.expected ? 1 : 0)],
        transport: new FakeTransport(),
        progress: false,
      });
      assert.equal(result.itemResults.length, 1);
    },
    span: 'evaluation-item',
  },
  {
    label: "llmJudge()'s own model call",
    run: async () => {
      const create = async () => ({ choices: [{ message: { content: '1' } }] });
      _setJudgeProviderImport(async () => ({
        default: class {
          chat = { completions: { create } };
        },
      }));
      const judge = llmJudge({ name: 'j', model: 'gpt-test', rubric: 'grade it' });
      const ctx = { input: 'q', output: 'a', expected: null } as unknown as ScorerContext;
      assert.equal(((await judge(ctx)) as { value: number }).value, 1);
    },
  },
];

before(async () => {
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
});
after(() => {
  server.close();
  server.closeAllConnections();
});

beforeEach(() => {
  console.warn = (...args: unknown[]) => void warnings.push(args.join(' '));
  setEnv('TRACEROOT_API_KEY', 'test-key');
  setEnv('TRACEROOT_ENABLED', undefined);
  setEnv('TRACEROOT_HOST_URL', `http://127.0.0.1:${(server.address() as AddressInfo).port}`);
  setEnv('TRACEROOT_GIT_REPO', 'owner/repo');
  setEnv('TRACEROOT_GIT_REF', 'main');
});
afterEach(async () => {
  await TraceRoot.shutdown();
  _resetForTesting();
  _resetSpansState();
  _setJudgeProviderImport(null);
  __setInstrumentedProvidersForTest([]);
  TraceRoot._clearCredentials();
  exportedBodies.length = 0;
  console.warn = originalWarn;
  warnings.length = 0;
  for (const name of ENV) setEnv(name, savedEnv[name]);
});

describe('after initialize({ enabled: false })', () => {
  for (const key of ['test-key', undefined]) {
    for (const { label, run } of tracedCalls) {
      it(`${label} does not start the SDK, API key ${key ? 'set' : 'unset'}`, async () => {
        setEnv('TRACEROOT_API_KEY', key);
        TraceRoot.initialize({ enabled: false });
        await run();
        await assertNotStarted();
        assert.deepEqual(warnings, []);
      });
    }
  }

  it('an observe() call that is already running does not start the SDK', async () => {
    const running = observe({ name: 'probe' }, async () => 1);
    TraceRoot.initialize({ enabled: false });
    assert.equal(await running, 1);
    await assertNotStarted();
  });

  it('shutdown() does not let a traced call start the SDK', async () => {
    TraceRoot.initialize({ enabled: false });
    await TraceRoot.shutdown();
    await observe({ name: 'probe' }, async () => 1);
    await assertNotStarted();
  });

  it('initialize({ enabled: true }) starts the SDK', async () => {
    TraceRoot.initialize({ enabled: false });
    await observe({ name: 'probe-off' }, async () => 1);
    TraceRoot.initialize({ enabled: true });
    await assertExports();
    assert.equal(await exported('probe-off'), false);
  });

  it('a plain initialize() starts the SDK', async () => {
    TraceRoot.initialize({ enabled: false });
    await observe({ name: 'probe-off' }, async () => 1);
    TraceRoot.initialize();
    await assertExports();
    assert.equal(await exported('probe-off'), false);
  });

  it('a plain initialize() after shutdown() lets traced calls start the SDK again', async () => {
    TraceRoot.initialize({ enabled: false });
    await TraceRoot.shutdown();
    TraceRoot.initialize();
    await assertExports();
    await TraceRoot.shutdown();
    exportedBodies.length = 0;
    await assertExports();
  });
});

describe('explicit opt-out with an application-owned provider', () => {
  for (const order of ['before', 'after'] as const) {
    it(`keeps SDK spans off when the application registers its provider ${order} opt-out`, async () => {
      const exporter = new InMemorySpanExporter();
      const provider = new NodeTracerProvider({
        spanProcessors: [new SimpleSpanProcessor(exporter)],
      });
      try {
        if (order === 'before') provider.register();
        TraceRoot.initialize({ enabled: false });
        if (order === 'after') provider.register();

        for (const { run } of tracedCalls) await run();
        await assertNotStarted();
        assert.equal(exporter.getFinishedSpans().length, 0);

        // With no TraceRoot provider to release, shutdown preserves the application's globals.
        await TraceRoot.shutdown();
        const appTracer = trace.getTracer('app');
        await appTracer.startActiveSpan('parent', async (parent) => {
          try {
            const result = await observe({ name: 'disabled' }, async () => {
              assert.equal(trace.getActiveSpan(), parent);
              await Promise.resolve();
              assert.equal(trace.getActiveSpan(), parent);
              trace.getActiveSpan()?.addEvent('host-callback');
              const carrier: Record<string, string> = {};
              propagation.inject(context.active(), carrier);
              assert.ok(carrier.traceparent?.includes(parent.spanContext().traceId));
              appTracer.startSpan('child').end();
              return 42;
            });
            assert.equal(result, 42);
            const values = [];
            for await (const value of observe({ name: 'generator' }, async function* () {
              await Promise.resolve();
              assert.equal(trace.getActiveSpan(), parent);
              yield 7;
            }))
              values.push(value);
            assert.deepEqual(values, [7]);

            const create = async () => ({
              choices: [{ message: { content: '1' } }],
              usage: { prompt_tokens: 3, completion_tokens: 1, total_tokens: 4 },
            });
            _setJudgeProviderImport(async () => ({
              default: class {
                chat = { completions: { create } };
              },
            }));
            const judge = llmJudge({ name: 'j', model: 'gpt-test', rubric: 'grade' });
            const ctx = { input: 0, output: 0, expected: null } as unknown as ScorerContext;
            assert.equal(((await judge(ctx)) as { value: number }).value, 1);
            // A caller-supplied tracer is an explicit choice independent of the SDK default.
            startSpan({ name: 'explicit' }, appTracer).end();
          } finally {
            parent.end();
          }
        });
        const spans = exporter.getFinishedSpans();
        assert.deepEqual(
          spans.map((s) => s.name),
          ['child', 'explicit', 'parent'],
        );
        const parent = spans[2]!;
        assert.equal(spans[0]!.parentSpanContext?.spanId, parent.spanContext().spanId);
        assert.deepEqual(
          parent.events.map((event) => event.name),
          ['host-callback'],
        );
        assert.equal(parent.attributes['llm.token_count.total'], undefined);
        await assertNotStarted();
      } finally {
        await provider.shutdown();
      }
    });
  }
});

describe('initialize({ enabled: false }) on a started SDK', () => {
  it('warns, leaves tracing on, and no traced call restarts it after shutdown()', async () => {
    TraceRoot.initialize();
    assert.deepEqual(warnings, []);
    TraceRoot.initialize({ enabled: false });
    assert.equal(warnings.length, 1);
    assert.match(warnings[0]!, /initialize\(\{ enabled: false \}\).*shutdown\(\)/);
    await assertExports();
    await TraceRoot.shutdown();
    exportedBodies.length = 0;
    await observe({ name: 'probe' }, async () => 1);
    await assertNotStarted();
  });
});

describe('starting the SDK from TRACEROOT_API_KEY', () => {
  for (const { label, run, span } of tracedCalls) {
    it(`${label} starts it when initialize() was never called`, async () => {
      await run();
      assert.equal(TraceRoot.isTracingActive(), true);
      if (span !== undefined) assert.equal(await exported(span), true);
    });
  }

  it('a traced call without initialize() or an API key still warns', async () => {
    setEnv('TRACEROOT_API_KEY', undefined);
    await observe({ name: 'probe' }, async () => 1);
    startSpan({ name: 'probe' }).end();
    assert.equal(warnings.length, 2);
    for (const warning of warnings) assert.match(warning, /initialize\(\) was not called/);
  });

  it('observe() starts it again after shutdown()', async () => {
    TraceRoot.initialize({ enabled: true });
    await TraceRoot.shutdown();
    await assertExports();
  });

  it('keeps the redact from initialize() when it starts again after shutdown()', async () => {
    TraceRoot.initialize({ redact: () => ({}) });
    await TraceRoot.shutdown();
    await observe({ name: 'probe' }, async () => 'secret output');
    assert.equal(await exported('probe'), true);
    assert.equal(await exported('secret output'), false);
  });

  it('follows TRACEROOT_ENABLED as it is when the call is traced', async () => {
    setEnv('TRACEROOT_ENABLED', 'false');
    TraceRoot.initialize();
    await observe({ name: 'probe' }, async () => 1);
    await assertNotStarted();
    setEnv('TRACEROOT_ENABLED', undefined);
    await assertExports();
  });
});
