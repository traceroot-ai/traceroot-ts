// truthful local/cloud boundary. A local-only (non-reporting) runner run drops
// credentials (mirroring traceroot-py) so it can never silently upload eval results on
// ambient credentials, and makes zero network calls. Parity with the Python local-only tests.

import { describe, it, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { trace, TraceFlags, type Span } from '@opentelemetry/api';
import type { ReadableSpan } from '@opentelemetry/sdk-trace-base';

import { Dataset, Emitter, FakeTransport, evaluate, runSuite } from '../src/eval';
import { TraceRoot, _resetForTesting } from '../src/traceroot';
import { _isGlobalAutoInitSuppressed, _resetSpansState, startSpan } from '../src/spans';
import { _resetObserveState, observe } from '../src/observe';
import { CancelledError } from '../src/eval/engine';
import { TraceRootSpanProcessor, _resetProcessorState } from '../src/processor';

const realFetch = globalThis.fetch;
const evalDir = join(__dirname, '..', 'src', 'eval').replace(/\\/g, '/');

// Records the names the registered TraceRootSpanProcessor would hand its exporter from now on, and
// returns them. Replaces the exporting processor's onEnd with a non-forwarding recorder, so no
// network export can happen even if a span gets that far.
function spyExporter(): string[] {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const gp = trace.getTracerProvider() as any;
  const delegate = typeof gp.getDelegate === 'function' ? gp.getDelegate() : gp;
  const registered = delegate._activeSpanProcessor._spanProcessors as unknown[];
  const proc = registered.find((p) => p instanceof TraceRootSpanProcessor) as
    | TraceRootSpanProcessor
    | undefined;
  assert.ok(proc, 'a TraceRootSpanProcessor should be registered after initialize()');
  const exported: string[] = [];
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  (proc as any).inner.onEnd = (span: ReadableSpan) => {
    // A span the processor drops still reaches inner.onEnd, marked unsampled; it is not exported.
    if (span.spanContext().traceFlags & TraceFlags.SAMPLED) exported.push(span.name);
  };
  return exported;
}

beforeEach(() => {
  delete process.env['TRACEROOT_API_KEY'];
  delete process.env['TRACEROOT_ENABLED'];
});
afterEach(() => {
  globalThis.fetch = realFetch;
  delete process.env['TRACEROOT_API_KEY'];
  delete process.env['TRACEROOT_ENABLED'];
});

describe('local-only network boundary', () => {
  it('_clearCredentials drops resolved credentials (no reporting transport can be built)', () => {
    process.env['TRACEROOT_API_KEY'] = 'tr-x';
    assert.notEqual(TraceRoot.resolveCredentials().apiKey, '');
    delete process.env['TRACEROOT_API_KEY'];
    TraceRoot._clearCredentials();
    assert.equal(TraceRoot.resolveCredentials().apiKey, '');
  });

  it('a local (non-reporting) run makes zero network calls even with ambient credentials', async () => {
    process.env['TRACEROOT_API_KEY'] = 'tr-ambient';
    let fetchCalls = 0;
    globalThis.fetch = ((...args: unknown[]) => {
      fetchCalls += 1;
      return (realFetch as any)(...args);
    }) as any;

    const dir = mkdtempSync(join(tmpdir(), 'localonly-'));
    const evalFile = join(dir, 'routing_eval.ts');
    writeFileSync(
      evalFile,
      `import { Dataset, Evaluation, FakeTransport } from '${evalDir}';
       const ds = new Dataset('t');
       ds.add({ m: 'charge' }, { id: 'a', expected: { r: 'billing' } });
       function task(x: any) { return { r: 'billing' }; }
       function acc(ctx: any) { return 1; }
       export const e = new Evaluation({ name: 'e', dataset: ds, task, scorers: [acc], transport: new FakeTransport() });`,
    );

    const events: Record<string, any>[] = [];
    await runSuite(
      [evalFile],
      { reporting: false, no_artifact: true },
      new Emitter((ln) => events.push(JSON.parse(ln))),
    );

    // Enforced local-only: TRACEROOT_ENABLED is off AND the ambient API key was dropped.
    assert.equal(fetchCalls, 0);
    assert.equal(process.env['TRACEROOT_ENABLED'], 'false');
    assert.equal(process.env['TRACEROOT_API_KEY'], undefined);
    assert.ok(events.some((e) => e.type === 'evaluation_completed'));
  });
});

describe('local-leak hardening + snapshot runner input', () => {
  it('_clearCredentials keeps the TRACEROOT_HOST_URL fallback (not the hard default host)', () => {
    process.env['TRACEROOT_HOST_URL'] = 'https://self.example.com';
    TraceRoot._clearCredentials();
    assert.equal(TraceRoot.resolveCredentials().baseUrl, 'https://self.example.com');
    delete process.env['TRACEROOT_HOST_URL'];
  });

  it('a local run suppresses global auto-init during the task and releases it afterward', async () => {
    let suppressedDuringTask = false;
    const ds = new Dataset('supp');
    ds.add({ q: 1 }, { id: 'a' });
    await evaluate({
      name: 'supp',
      dataset: ds,
      local: true,
      task: () => {
        suppressedDuringTask = _isGlobalAutoInitSuppressed();
        return { r: 1 };
      },
      scorers: [() => 1],
    });
    assert.equal(suppressedDuringTask, true, 'suppression active during a local task');
    assert.equal(_isGlobalAutoInitSuppressed(), false, 'suppression released after the run');
  });

  it(
    'a cancelled local run releases auto-init at once, and the cases it stopped waiting for stay local',
    { timeout: 20_000 },
    async () => {
      process.env['TRACEROOT_API_KEY'] = 'tr-ambient';
      // Unreachable, and the exporter is spied below, so nothing could leave the machine.
      process.env['TRACEROOT_HOST_URL'] = 'http://127.0.0.1:9';
      // A case the run stops waiting for. Once resumed it starts a span through startSpan() and
      // one the way an instrumented client would, and reports the first one's trace id.
      const stalledCase = () => {
        let resume!: () => void;
        const resumed = new Promise<void>((resolve) => (resume = resolve));
        let report!: (traceId: string) => void;
        const done = new Promise<string>((resolve) => (report = resolve));
        return { resume, resumed, report, done };
      };
      // One resumes before anything brings tracing up, the other after something else did.
      const stalled = { before: stalledCase(), after: stalledCase() };
      const controller = new AbortController();
      const ds = new Dataset('late');
      for (const id of ['a', 'before', 'after']) ds.add(id, { id });
      try {
        const err = await evaluate({
          name: 'late',
          dataset: ds,
          local: true,
          maxConcurrency: 3,
          signal: controller.signal,
          task: async (input: unknown) => {
            const late = stalled[input as keyof typeof stalled];
            if (late !== undefined) {
              await late.resumed;
              const span = startSpan({ name: `late ${String(input)}` });
              trace
                .getTracer('app')
                .startSpan(`late ${String(input)} instrumented`)
                .end();
              span.end();
              late.report(span.traceId);
            }
            return input;
          },
          scorers: [() => 1],
          onCaseComplete: () => controller.abort(),
        }).then(
          () => null,
          (e) => e,
        );
        assert.ok(err instanceof CancelledError, `expected CancelledError, got ${String(err)}`);
        assert.equal(_isGlobalAutoInitSuppressed(), false, 'still suppressed outside the run');

        // A case the run stopped waiting for still can't bring up the exporting provider.
        stalled.before.resume();
        assert.match(await stalled.before.done, /^0+$/);
        assert.equal(TraceRoot.isInitialized(), false, 'the late case brought up the exporter');

        // An application span outside the run brings it up as if the run had never happened.
        const unrelated = startSpan({ name: 'unrelated' });
        assert.doesNotMatch(unrelated.traceId, /^0+$/, 'an unrelated span got an all-zero id');
        const exported = spyExporter();
        unrelated.end();

        // Even with tracing up, a span from a case the run stopped waiting for is never exported.
        stalled.after.resume();
        await stalled.after.done;
        assert.deepEqual(exported, ['unrelated']);
      } finally {
        stalled.before.resume();
        stalled.after.resume();
        await Promise.all([stalled.before.done, stalled.after.done]);
        await TraceRoot.shutdown().catch(() => {});
        delete process.env['TRACEROOT_HOST_URL'];
      }
    },
  );

  it('a local run never tells its case to call initialize(), with no context manager registered', async () => {
    // Without one, the run's suppressed OTel context doesn't reach the case, so its spans are
    // non-recording only because the run kept tracing from starting. That is the local run doing
    // its job, not a forgotten initialize().
    process.env['TRACEROOT_API_KEY'] = 'tr-ambient';
    _resetSpansState();
    _resetObserveState();
    const warnings: string[] = [];
    const restore = console.warn;
    console.warn = (...a: unknown[]) => {
      warnings.push(a.map(String).join(' '));
    };
    try {
      const ds = new Dataset('quiet');
      ds.add({ q: 1 }, { id: 'a' });
      await evaluate({
        name: 'quiet',
        dataset: ds,
        local: true,
        task: async () => {
          startSpan({ name: 'app' }).end();
          await observe({ name: 'observed' }, async () => 1);
          // observe() warns once per process: reset it so the generator path is checked too.
          _resetObserveState();
          for await (const _ of observe({ name: 'streamed' }, async function* () {
            yield 1;
          })) {
            // drain
          }
          return 1;
        },
        scorers: [() => 1],
      });
    } finally {
      console.warn = restore;
    }
    assert.equal(TraceRoot.isInitialized(), false);
    assert.deepEqual(
      warnings.filter((w) => w.includes('was not called')),
      [],
    );
  });

  it('the runner runs an Evaluation whose dataset is a DatasetSnapshot (no caseIds crash)', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'snaprun-'));
    const evalFile = join(dir, 'snap_eval.ts');
    writeFileSync(
      evalFile,
      `import { Dataset, Evaluation } from '${evalDir}';
       const ds = new Dataset('snap', null, { key: 'snap' });
       ds.add({ m: 'a' }, { id: 'a', expected: 1 });
       ds.add({ m: 'b' }, { id: 'b', expected: 2 });
       export const e = new Evaluation({ name: 'snap', dataset: ds.snapshot(), task: (x: any) => x.m, scorers: [() => 1] });`,
    );
    const events: Record<string, any>[] = [];
    await runSuite(
      [evalFile],
      { reporting: false, no_artifact: true },
      new Emitter((ln) => events.push(JSON.parse(ln))),
    );
    const started = events.find((e) => e.type === 'evaluation_started');
    assert.equal(started?.dataset?.case_count, 2, 'snapshot cases counted, not crashed on');
    assert.ok(events.some((e) => e.type === 'evaluation_completed'));
  });
});

// Measures at the EXPORTER boundary, not at span creation. After the app has already
// initialized tracing, we spy the inner (exporting) processor's onEnd on the registered
// TraceRootSpanProcessor and record which span names it would hand off. The spy does NOT
// forward to the real OTLP exporter, so the test stays offline even if a span leaks.
describe('local: true export suppression at the exporter boundary', () => {
  // Initializes tracing the way an app would, then spies its exporter (see spyExporter).
  function spyExporterAfterInit(): string[] {
    TraceRoot.initialize({
      apiKey: 'dummy-key',
      baseUrl: 'http://127.0.0.1:9', // unroutable; guards against a real background export
      disableBatch: true,
      instrumentModules: {}, // no auto-instrumentation; we create the app span by hand
    });
    return spyExporter();
  }

  beforeEach(() => {
    // Never let a real background export reject and crash the run (defense in depth:
    // the spy above already blocks forwarding).
    process.on('unhandledRejection', () => {});
  });
  afterEach(() => {
    process.removeAllListeners('unhandledRejection');
    _resetForTesting();
    _resetProcessorState();
  });

  it('a local: true run forwards NOTHING from an already-initialized provider to the exporter', async () => {
    const exported = spyExporterAfterInit();
    const ds = new Dataset('leak');
    ds.add({ q: 1 }, { id: 'a' });
    await evaluate({
      name: 'leak',
      dataset: ds,
      local: true,
      // An app / auto-instrumentation span created through the GLOBAL exporting provider during
      // the run. Under context.with(suppressTracing(...)) it is created non-recording, so it
      // never reaches the processor's onEnd at all — the spy records nothing.
      task: () => {
        trace.getTracer('app').startSpan('messages.create').end();
        return { r: 1 };
      },
      scorers: [() => 1],
    });
    assert.deepEqual(exported, [], 'no span reached the exporter during a local run');
  });

  it('a concurrent span on a different (un-suppressed) context still exports during a local run', async () => {
    const exported = spyExporterAfterInit();
    // Hold the local run open mid-flight so an unrelated span can be created WHILE it runs, but
    // on the test's own context — which never entered the suppressed context. Origin scoping (not
    // the old process-global gate) means that span must still export. This is the case #1969 filed.
    let releaseTask!: () => void;
    const taskGate = new Promise<void>((r) => {
      releaseTask = r;
    });
    let signalStarted!: () => void;
    const taskStarted = new Promise<void>((r) => {
      signalStarted = r;
    });
    const ds = new Dataset('concurrent');
    ds.add({ q: 1 }, { id: 'a' });
    const runPromise = evaluate({
      name: 'concurrent',
      dataset: ds,
      local: true,
      task: async () => {
        signalStarted(); // the run is now mid-flight, holding its suppressed context
        await taskGate;
        return { r: 1 };
      },
      scorers: [() => 1],
    });
    await taskStarted;
    // Created + ended on the test's own (un-suppressed) context, concurrent with the live run.
    trace.getTracer('other').startSpan('unrelated.work').end();
    releaseTask();
    await runPromise;
    assert.deepEqual(
      exported,
      ['unrelated.work'],
      'a concurrent span outside the run still exports',
    );
  });

  it("a reported run started inside a local run's case still exports", async () => {
    // The innermost run decides whether a case is local. Tracing comes up inside the local case,
    // after the run set up its suppressed OTel context with no context manager to carry it, so
    // that suppression doesn't reach the reported run either: only the local mark could drop it.
    _resetSpansState();
    let exported: string[] = [];
    const outer = new Dataset('outer');
    outer.add({ q: 1 }, { id: 'a' });
    const inner = new Dataset('inner');
    inner.add({ q: 2 }, { id: 'b' });
    await evaluate({
      name: 'outer',
      dataset: outer,
      local: true,
      task: async () => {
        exported = spyExporterAfterInit();
        await evaluate({
          name: 'inner',
          dataset: inner,
          transport: new FakeTransport(),
          task: () => {
            startSpan({ name: 'inner.app' }).end();
            return 1;
          },
          scorers: [
            function innerScore() {
              return 1;
            },
          ],
        });
        // Back in the local case: still local.
        startSpan({ name: 'outer.app' }).end();
        return 1;
      },
      scorers: [() => 1],
    });
    assert.deepEqual([...exported].sort(), ['evaluation-item', 'inner.app', 'innerScore', 'task']);
  });

  it("a reported run inside a local run's case exports when the app initialized tracing first", async () => {
    // The usual order for an instrumented app: tracing is up before the local run starts, so a
    // context manager carries the local run's suppressed context into its case, and from there
    // into the reported run started in it.
    _resetSpansState();
    const exported = spyExporterAfterInit();
    const outer = new Dataset('outer');
    outer.add({ q: 1 }, { id: 'a' });
    const inner = new Dataset('inner');
    inner.add({ q: 2 }, { id: 'b' });
    await evaluate({
      name: 'outer',
      dataset: outer,
      local: true,
      task: async () => {
        startSpan({ name: 'outer.before' }).end();
        await evaluate({
          name: 'inner',
          dataset: inner,
          transport: new FakeTransport(),
          task: () => {
            startSpan({ name: 'inner.app' }).end();
            return 1;
          },
          scorers: [
            function innerScore() {
              return 1;
            },
          ],
        });
        // Back in the local case: still suppressed.
        startSpan({ name: 'outer.after' }).end();
        return 1;
      },
      scorers: [() => 1],
    });
    assert.deepEqual([...exported].sort(), ['evaluation-item', 'inner.app', 'innerScore', 'task']);
  });

  it('a span created inside the suppressed run is non-recording — a late .end() never forwards', async () => {
    const exported = spyExporterAfterInit();
    // Captured inside the run (under suppression) but NOT ended there; ended after the run
    // returns and its context is gone. It was created non-recording, so onEnd never fires at the
    // processor even when .end() runs later — the leak the origin-scoped gate closes for real.
    let lateSpan: Span | undefined;
    const ds = new Dataset('late');
    ds.add({ q: 1 }, { id: 'a' });
    await evaluate({
      name: 'late',
      dataset: ds,
      local: true,
      task: () => {
        lateSpan = trace.getTracer('app').startSpan('late.work');
        return { r: 1 };
      },
      scorers: [() => 1],
    });
    lateSpan?.end();
    assert.deepEqual(
      exported,
      [],
      'a late-ended span from a suppressed run never reaches the exporter',
    );
  });

  it('a forced-trace-id span inside a local run is still suppressed (internal export mode)', async () => {
    // Deterministic trace-id forcing rebuilds its root on ROOT_CONTEXT (so an ambient parent
    // span never steals the root, and the id generator is always asked) rather than on
    // context.active() -- which is exactly the context the local-run suppression flag lives
    // on. ROOT_CONTEXT must still carry that ONE flag forward, or a forced-id span silently
    // escapes suppression while every other span kind stays caught. Only reachable in
    // internal export mode (unlocked by `internalExport`), which is where trace-id forcing is
    // used at all.
    TraceRoot.initialize({
      internalExport: { path: '/api/v1/internal/traces', projectId: 'proj-1' },
      baseUrl: 'http://127.0.0.1:9',
      disableBatch: true,
      instrumentModules: {},
    });
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const gp = trace.getTracerProvider() as any;
    const delegate = typeof gp.getDelegate === 'function' ? gp.getDelegate() : gp;
    const proc = (delegate._activeSpanProcessor._spanProcessors as unknown[]).find(
      (p) => p instanceof TraceRootSpanProcessor,
    ) as TraceRootSpanProcessor | undefined;
    assert.ok(proc, 'a TraceRootSpanProcessor should be registered after initialize()');
    const exported: string[] = [];
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    (proc as any).inner.onEnd = (span: ReadableSpan) => {
      if (span.spanContext().traceFlags & TraceFlags.SAMPLED) exported.push(span.name);
    };

    const { startSpan } = await import('../src/spans');
    const ds = new Dataset('forced-id');
    ds.add({ q: 1 }, { id: 'a' });
    let wasRecording: boolean | undefined;
    await evaluate({
      name: 'forced-id',
      dataset: ds,
      local: true,
      task: () => {
        const s = startSpan({
          name: 'forced.id.span',
          traceId: 'abcdef0123456789abcdef0123456789',
          projectId: 'proj-1',
        });
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        wasRecording = (s as any).otelSpan.isRecording();
        s.end();
        return { r: 1 };
      },
      scorers: [() => 1],
    });
    assert.equal(wasRecording, false, 'a forced-trace-id span inside a local run is non-recording');
    assert.deepEqual(exported, [], 'a forced-trace-id span inside a local run never exports');
  });

  it('a forced-trace-id observe() call inside a local run is still suppressed, including a nested span', async () => {
    // observe()'s forced-id branch has the SAME ROOT_CONTEXT shape as startSpan()'s (both
    // now go through trace-id.ts's forcedTraceRootContext()), but observe() has a second
    // failure mode startSpan() does not: it also re-activates a FRESH base context to run
    // the callback body under, so a span nested inside the observed function must inherit
    // the suppression flag from that activation, not just from the outer span's own
    // creation. Covers both observe() and the nested startSpan() inside it.
    TraceRoot.initialize({
      internalExport: { path: '/api/v1/internal/traces', projectId: 'proj-1' },
      baseUrl: 'http://127.0.0.1:9',
      disableBatch: true,
      instrumentModules: {},
    });
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const gp = trace.getTracerProvider() as any;
    const delegate = typeof gp.getDelegate === 'function' ? gp.getDelegate() : gp;
    const proc = (delegate._activeSpanProcessor._spanProcessors as unknown[]).find(
      (p) => p instanceof TraceRootSpanProcessor,
    ) as TraceRootSpanProcessor | undefined;
    assert.ok(proc, 'a TraceRootSpanProcessor should be registered after initialize()');
    const exported: string[] = [];
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    (proc as any).inner.onEnd = (span: ReadableSpan) => {
      if (span.spanContext().traceFlags & TraceFlags.SAMPLED) exported.push(span.name);
    };

    const { observe } = await import('../src/observe');
    const { startSpan } = await import('../src/spans');
    const ds = new Dataset('forced-id-observe');
    ds.add({ q: 1 }, { id: 'a' });
    let nestedWasRecording: boolean | undefined;
    await evaluate({
      name: 'forced-id-observe',
      dataset: ds,
      local: true,
      task: async () => {
        const result = await observe(
          { name: 'observed.fn', traceId: 'fedcba9876543210fedcba9876543210', projectId: 'proj-1' },
          async (n: number) => {
            const nested = startSpan({ name: 'nested.inside.observe' });
            // eslint-disable-next-line @typescript-eslint/no-explicit-any
            nestedWasRecording = (nested as any).otelSpan.isRecording();
            nested.end();
            return n * 2;
          },
          1,
        );
        return { r: result };
      },
      scorers: [() => 1],
    });
    assert.equal(
      nestedWasRecording,
      false,
      'a span nested inside a forced-trace-id observe() call is non-recording',
    );
    assert.deepEqual(
      exported,
      [],
      'neither the observed span nor its nested child exports from a local run',
    );
  });
});
