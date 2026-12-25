// Finalization honesty (parity with traceroot-py tests/eval/test_run_finalization.py).
//
// The completion call runs in the engine's `finally`, so it is the last thing that can go wrong —
// and the easiest place to lose the truth. Two rules: (1) a completion failure never MASKS the
// error the run already failed with, and on its own it surfaces as ONE clear error; (2) per-case
// result POSTs dropped on the floor are COUNTED on the upload state, so a run that reports
// "uploaded" with silently-missing results is detectable.
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { getEventListeners } from 'node:events';
import { format, inspect } from 'node:util';

import { Dataset, EvalCompletionError, EvalRunResult, FakeTransport, evaluate } from '../src/eval';
import {
  CANCEL_DRAIN_MS,
  CANCEL_SAVE_MS,
  CancelledError,
  SAVE_NOW_CLOSE_MS,
} from '../src/eval/engine';
import type { EvalCase, EvalItemResult, RunHandle, UploadState } from '../src/eval';
import type { ScorerContext } from '../src/eval';

function ds(n: number): Dataset {
  const d = new Dataset('d');
  for (let i = 0; i < n; i++) d.upsert({ input: i, id: `c${i}`, expected: i });
  return d;
}
const echo = (x: unknown) => x;
const ok = (_ctx: ScorerContext) => 1;

/** The live failure: /complete rejects the payload (400) after the run is done. */
class BrokenFinish extends FakeTransport {
  async finishRun(): Promise<UploadState> {
    throw new Error('HTTP 400: /complete rejected the payload');
  }
}

/** A backend that has not deployed the new per-case fields: every result POST 400s. */
class DroppingResults extends FakeTransport {
  async recordItemResult(_run: RunHandle, _item: EvalItemResult): Promise<void> {
    throw new Error("HTTP 400: unknown field 'passed'");
  }
}

describe('completion never masks the real error', () => {
  it('a run failure survives a failing completion', async () => {
    // Body throws AND finishRun rejects. The user must still see the real cause.
    const boom = () => {
      throw new Error('no running event loop');
    };
    const err = await evaluate({
      name: 'r',
      dataset: ds(1),
      task: echo,
      scorers: [ok],
      transport: new BrokenFinish(),
      onCaseComplete: boom,
    }).then(
      () => null,
      (e) => e,
    );
    assert.ok(err instanceof Error);
    assert.match(err.message, /no running event loop/);
    assert.ok(!(err instanceof EvalCompletionError));
    // The completion failure is not lost either — it rides along as secondary context.
    assert.match(String((err as { completionError?: Error }).completionError?.message), /400/);
    // A run that failed before closing isn't a finished run, so none is handed back.
    assert.equal((err as { result?: unknown }).result, undefined);
  });

  it('a completion failure alone is one clear error', async () => {
    const err = await evaluate({
      name: 'r',
      dataset: ds(1),
      task: echo,
      scorers: [ok],
      transport: new BrokenFinish(),
    }).then(
      () => null,
      (e) => e,
    );
    assert.ok(err instanceof EvalCompletionError);
    assert.match(err.message, /\/complete rejected the payload/); // names the completion failure
    assert.match(err.message, /running/); // says what it means for the run
    // The transport error is carried as data, not chained — one error, not a cause chain.
    assert.equal(err.cause, undefined);
    assert.ok(err.completionError instanceof Error);
  });

  it('a completion failure hands back the run it could not close', async () => {
    // Every case ran, so the run exists in full: the caller can still save it.
    const err = await evaluate({
      name: 'r',
      dataset: ds(3),
      task: echo,
      scorers: [ok],
      transport: new BrokenFinish(),
    }).then(
      () => null,
      (e) => e,
    );
    assert.ok(err instanceof EvalCompletionError);
    assert.equal(
      err.message,
      'the evaluation ran but the run could not be finalized on the platform: ' +
        "Error: HTTP 400: /complete rejected the payload. The run stays 'running' until a retry " +
        'completes it.',
    );
    const result = err.result;
    assert.ok(result instanceof EvalRunResult);
    assert.deepEqual(
      result.itemResults.map((it) => [it.caseId, it.scores.map((s) => s.value)]),
      [
        ['c0', [1]],
        ['c1', [1]],
        ['c2', [1]],
      ],
    );
    assert.equal(result.dataset?.caseCount, 3);
    assert.ok(result.localRunId.startsWith('run_'));
    assert.deepEqual(result.uploadState, {
      status: 'uploaded',
      dashboardUrl: null,
      failedResultCount: 0,
      unconfirmedResultCount: 0,
      closeConfirmed: false,
    });
  });

  it('keeps the run it hands back off the error, so logging or copying the error leaves it out', async () => {
    // The run holds every case's input and output. Logging or reporting the error must not carry
    // them: `%o` and `showHidden` print non-enumerable own properties, and error reporters copy
    // every own property name.
    const data = new Dataset('d');
    data.upsert({ input: { note: 'case-payload-7f3a' }, id: 'c0', expected: null });
    const err = await evaluate({
      name: 'r',
      dataset: data,
      task: echo,
      scorers: [ok],
      transport: new BrokenFinish(),
    }).then(
      () => null,
      (e) => e,
    );
    assert.ok(err instanceof EvalCompletionError);
    // Still there for a caller that asks for it.
    assert.deepEqual(err.result?.itemResults[0].output, { note: 'case-payload-7f3a' });
    // Not even a non-enumerable property of the error itself.
    assert.ok(!Object.getOwnPropertyNames(err).includes('result'));
    assert.ok(!JSON.stringify(err).includes('case-payload-7f3a'));
    assert.ok(!JSON.stringify({ ...err }).includes('case-payload-7f3a'));
    assert.ok(!inspect(err, { depth: Infinity }).includes('case-payload-7f3a'));
    assert.ok(!inspect(err, { showHidden: true, depth: Infinity }).includes('case-payload-7f3a'));
    assert.ok(!format('%o', err).includes('case-payload-7f3a')); // console.log('%o', err)
    const copy: Record<string, unknown> = {};
    for (const k of Object.getOwnPropertyNames(err)) copy[k] = Reflect.get(err, k);
    assert.ok(!JSON.stringify(copy).includes('case-payload-7f3a'));
  });
});

describe('a cancelled run keeps its cancellation identity', () => {
  it('cancel + a failing completion still raises CancelledError', async () => {
    // Cancellation is the story the caller handles (Ctrl-C is not a bug); a /complete failure on
    // the way out is secondary context. Reporting EvalCompletionError here would make an aborted
    // run indistinguishable from a broken backend.
    const controller = new AbortController();
    controller.abort();
    const err = await evaluate({
      name: 'r',
      dataset: ds(2),
      task: echo,
      scorers: [ok],
      transport: new BrokenFinish(),
      signal: controller.signal,
    }).then(
      () => null,
      (e) => e,
    );
    assert.ok(err instanceof CancelledError, `expected CancelledError, got ${String(err)}`);
    assert.ok(!(err instanceof EvalCompletionError));
    // The completion failure is not lost — it rides along as secondary context.
    assert.match(String((err as { completionError?: Error }).completionError?.message), /400/);
    // And the run is still handed back to be saved, saying TraceRoot didn't confirm the close.
    assert.equal(err.uploadState?.closeConfirmed, false);
    assert.equal(err.uploadState?.failedResultCount, 0);
    assert.equal(err.uploadState?.unconfirmedResultCount, 0);
  });

  it('a close TraceRoot acknowledges is confirmed, cancelled or not', async () => {
    const run = await evaluate({
      name: 'r',
      dataset: ds(2),
      task: echo,
      scorers: [ok],
      transport: new FakeTransport(),
    });
    assert.equal(run.uploadState.closeConfirmed, true);
    const controller = new AbortController();
    controller.abort();
    const err = await evaluate({
      name: 'r',
      dataset: ds(2),
      task: echo,
      scorers: [ok],
      transport: new FakeTransport(),
      signal: controller.signal,
    }).then(
      () => null,
      (e) => e,
    );
    assert.ok(err instanceof CancelledError, `expected CancelledError, got ${String(err)}`);
    assert.equal(err.uploadState?.closeConfirmed, true);
  });
});

describe('a cancelled run does not wait on a close that never answers', () => {
  // traceroot-cli kills the runner 10 s after the signal, so a close still waiting then would take
  // the run's completed cases down with it.
  it(
    'stops waiting once the save budget runs out and says the close is unconfirmed',
    { timeout: 30_000 },
    async () => {
      let offered: number | undefined;
      // Ignores the bound it is given, so the run itself has to stop waiting.
      class SilentClose extends FakeTransport {
        finishRun(
          _run: RunHandle,
          _status?: string | null,
          _emitted?: Record<string, string[]> | null,
          options?: { timeoutMs?: number },
        ): Promise<UploadState> {
          offered = options?.timeoutMs;
          return new Promise<UploadState>(() => {});
        }
      }
      const controller = new AbortController();
      const completed: string[] = [];
      const task = async (input: unknown) => {
        if (input === 'stalled') await new Promise(() => {});
        return input;
      };
      const data = new Dataset('d');
      for (const id of ['a', 'b', 'c', 'stalled']) data.add(id, { id, expected: id });

      let abortedAt = 0;
      const err = await evaluate({
        name: 'r',
        dataset: data,
        task,
        scorers: [ok],
        transport: new SilentClose(),
        maxConcurrency: 4,
        signal: controller.signal,
        onCaseComplete: (item) => {
          completed.push(item.caseId);
          if (completed.length === 3) {
            abortedAt = performance.now();
            controller.abort();
          }
        },
      }).then(
        () => null,
        (e) => e,
      );
      const waited = performance.now() - abortedAt;

      assert.ok(err instanceof CancelledError, `expected CancelledError, got ${String(err)}`);
      assert.deepEqual([...completed].sort(), ['a', 'b', 'c']);
      assert.equal(err.uploadState?.closeConfirmed, false);
      assert.ok(err.completionError instanceof Error);
      // The close gets what the drain left of the budget, and the run waits no longer than that.
      assert.ok(offered !== undefined, 'the close was not told its bound');
      const remainder = CANCEL_SAVE_MS - CANCEL_DRAIN_MS;
      assert.ok(Math.abs(offered - remainder) < 250, `the close was offered ${offered} ms`);
      assert.ok(waited >= CANCEL_SAVE_MS - 50, `finalized after ${waited} ms, before the budget`);
      assert.ok(waited < CANCEL_SAVE_MS + 1_000, `finalized after ${waited} ms`);
    },
  );

  it(
    'counts the save budget from a signal that arrives while the run is registering',
    { timeout: 30_000 },
    async () => {
      const controller = new AbortController();
      let abortedAt = 0;
      let offered: number | undefined;
      // Registration takes 2 s and the signal arrives 100 ms into it; the close never answers.
      class SlowRegistration extends FakeTransport {
        async createRun(
          name: string,
          datasetName: string,
          metadata: Record<string, unknown> | null,
        ): Promise<RunHandle> {
          setTimeout(() => {
            abortedAt = performance.now();
            controller.abort();
          }, 100);
          await new Promise((resolve) => setTimeout(resolve, 2_000));
          return super.createRun(name, datasetName, metadata);
        }
        finishRun(
          _run: RunHandle,
          _status?: string | null,
          _emitted?: Record<string, string[]> | null,
          options?: { timeoutMs?: number },
        ): Promise<UploadState> {
          offered = options?.timeoutMs;
          return new Promise<UploadState>(() => {});
        }
      }
      const err = await evaluate({
        name: 'r',
        dataset: ds(2),
        task: echo,
        scorers: [ok],
        transport: new SlowRegistration(),
        signal: controller.signal,
      }).then(
        () => null,
        (e) => e,
      );
      const waited = performance.now() - abortedAt;

      assert.ok(err instanceof CancelledError, `expected CancelledError, got ${String(err)}`);
      assert.equal(err.uploadState?.closeConfirmed, false);
      // The close gets what registration left of the budget, so the run is saved on time.
      assert.ok(offered !== undefined, 'the close was not told its bound');
      assert.ok(Math.abs(offered - (CANCEL_SAVE_MS - 1_900)) < 250, `offered ${offered} ms`);
      assert.ok(waited >= CANCEL_SAVE_MS - 50, `finalized after ${waited} ms, before the budget`);
      assert.ok(waited < CANCEL_SAVE_MS + 500, `finalized after ${waited} ms`);
    },
  );

  it(
    'stops waiting for a close already under way once a signal arrives, and keeps the run completed',
    { timeout: 30_000 },
    async () => {
      const controller = new AbortController();
      let abortedAt = 0;
      let closedAs: string | null | undefined;
      // Takes the request closing an ordinary run and never answers it; the signal arrives 100 ms
      // into the wait.
      class SilentClose extends FakeTransport {
        finishRun(_run: RunHandle, status?: string | null): Promise<UploadState> {
          closedAs = status;
          setTimeout(() => {
            abortedAt = performance.now();
            controller.abort();
          }, 100);
          return new Promise<UploadState>(() => {});
        }
      }
      const run = await evaluate({
        name: 'r',
        dataset: ds(3),
        task: echo,
        scorers: [ok],
        transport: new SilentClose(),
        signal: controller.signal,
      });
      const waited = performance.now() - abortedAt;

      // Every case had completed, so the close under way asked for the status the run derives,
      // and the signal leaves that status alone: the run is handed back, not cancelled.
      assert.equal(closedAs, null);
      assert.deepEqual(run.itemResults.map((r) => r.caseId).sort(), ['c0', 'c1', 'c2']);
      assert.equal(run.uploadState.closeConfirmed, false);
      assert.equal(run.uploadState.failedResultCount, 0);
      assert.equal(run.uploadState.unconfirmedResultCount, 0);
      // The run is handed back once the budget after the signal runs out.
      assert.ok(waited >= CANCEL_SAVE_MS - 50, `finalized after ${waited} ms, before the budget`);
      assert.ok(waited < CANCEL_SAVE_MS + 500, `finalized after ${waited} ms`);
      assert.equal(getEventListeners(controller.signal, 'abort').length, 0);
    },
  );

  it('saves the run completed when its close fails after a signal arrives', async () => {
    const controller = new AbortController();
    // Takes the request closing an ordinary run, the signal arrives 100 ms into the wait, and
    // TraceRoot then answers with an error.
    class FailingClose extends FakeTransport {
      finishRun(): Promise<UploadState> {
        setTimeout(() => controller.abort(), 100);
        return new Promise<UploadState>((_resolve, reject) =>
          setTimeout(() => reject(new Error('HTTP 400: /complete rejected the payload')), 200),
        );
      }
    }
    const run = await evaluate({
      name: 'r',
      dataset: ds(3),
      task: echo,
      scorers: [ok],
      transport: new FailingClose(),
      signal: controller.signal,
    });

    // Not an EvalCompletionError with nothing to save: the run is handed back with its cases.
    assert.deepEqual(run.itemResults.map((r) => r.caseId).sort(), ['c0', 'c1', 'c2']);
    assert.equal(run.uploadState.closeConfirmed, false);
    assert.equal(run.uploadState.failedResultCount, 0);
    assert.equal(getEventListeners(controller.signal, 'abort').length, 0);
  });

  it('leaves no listener on the signal when the run fails to register', async () => {
    const controller = new AbortController();
    class FailingRegistration extends FakeTransport {
      async createRun(): Promise<RunHandle> {
        throw new Error('HTTP 503: registration failed');
      }
    }
    await assert.rejects(
      evaluate({
        name: 'r',
        dataset: ds(1),
        task: echo,
        scorers: [ok],
        transport: new FailingRegistration(),
        signal: controller.signal,
      }),
      /registration failed/,
    );
    assert.equal(getEventListeners(controller.signal, 'abort').length, 0);
  });
});

describe('dropped per-case results are counted', () => {
  it('surfaces dropped result posts on the upload state', async () => {
    const run = await evaluate({
      name: 'r',
      dataset: ds(3),
      task: echo,
      scorers: [ok],
      transport: new DroppingResults(),
    });
    assert.equal(run.uploadState.status, 'uploaded');
    assert.equal(run.uploadState.failedResultCount, 3);
  });

  it('a clean run reports no dropped results', async () => {
    const run = await evaluate({
      name: 'r',
      dataset: ds(2),
      task: echo,
      scorers: [ok],
      transport: new FakeTransport(),
    });
    assert.equal(run.uploadState.failedResultCount, 0);
  });
});

describe('an unfinished run is not "completed"', () => {
  // A run whose body did not get through its cases is `incomplete`, whatever stopped it. Left to
  // derive its own status the transport reports `completed` — a green run on the platform for an
  // evaluation that scored two cases out of five, disagreeing with the local artifact and with
  // the Python SDK (where the same gap made a Ctrl-C report `completed`).
  it('a cancelled run finishes incomplete', async () => {
    const t = new FakeTransport();
    const controller = new AbortController();
    controller.abort();
    await assert.rejects(
      () =>
        evaluate({
          name: 'r',
          dataset: ds(2),
          task: echo,
          scorers: [ok],
          transport: t,
          signal: controller.signal,
        }),
      /cancelled/,
    );
    assert.equal(t.lastFinishStatus, 'incomplete');
  });

  it('a run whose body throws finishes incomplete', async () => {
    const t = new FakeTransport();
    await assert.rejects(
      () =>
        evaluate({
          name: 'r',
          dataset: ds(2),
          task: echo,
          scorers: [ok],
          transport: t,
          onCaseComplete: () => {
            throw new Error('hook exploded');
          },
        }),
      /hook exploded/,
    );
    assert.equal(t.lastFinishStatus, 'incomplete');
  });

  it('a run that finished its cases still derives its own status', async () => {
    const t = new FakeTransport();
    await evaluate({ name: 'r', dataset: ds(2), task: echo, scorers: [ok], transport: t });
    // null = "you work it out from the error counts". An errored CASE is not an unfinished RUN.
    assert.equal(t.lastFinishStatus, null);
  });
});

describe('a cancelled run does not wait on a case that never settles', () => {
  // A stream that sends one chunk and goes silent keeps its case running indefinitely. Cancelling
  // used to await it, so the run was never finalized and the process was killed with nothing
  // saved: the cases that had completed were lost with it.
  it(
    'finalizes the completed cases as incomplete within the drain bound',
    { timeout: 20_000 },
    async () => {
      const t = new FakeTransport();
      const controller = new AbortController();
      const completed: string[] = [];
      let release!: () => void;
      const stalled = new Promise<void>((resolve) => (release = resolve));
      const returned: unknown[] = [];
      const task = async (input: unknown) => {
        if (input === 'stalled') await stalled;
        // Still running when the abort arrives, but settles well within the bound.
        if (input === 'late') await new Promise((resolve) => setTimeout(resolve, 200));
        returned.push(input);
        return input;
      };
      const scored: string[] = [];
      const first = async (ctx: ScorerContext) => {
        scored.push(`first ${ctx.input}`);
        if (ctx.input === 'scoring') await stalled;
        return 1;
      };
      const second = (ctx: ScorerContext) => {
        scored.push(`second ${ctx.input}`);
        return 1;
      };
      const data = new Dataset('d');
      // 'stalled' is still in its task when the drain runs out, and 'scoring' in its first scorer.
      const ids = ['a', 'b', 'c', 'late', 'stalled', 'scoring'];
      for (const id of ids) data.add(id, { id, expected: id });

      let abortedAt = 0;
      const err = await evaluate({
        name: 'r',
        dataset: data,
        task,
        scorers: [first, second],
        transport: t,
        maxConcurrency: 6,
        signal: controller.signal,
        onCaseComplete: (item) => {
          completed.push(item.caseId);
          if (completed.length === 3) {
            abortedAt = performance.now();
            controller.abort();
          }
        },
      }).then(
        () => null,
        (e) => e,
      );
      const waited = performance.now() - abortedAt;

      assert.ok(err instanceof CancelledError, `expected CancelledError, got ${String(err)}`);
      assert.equal(t.lastFinishStatus, 'incomplete');
      // The case that settled in time is kept; those still running are left out, not errored.
      assert.deepEqual([...completed].sort(), ['a', 'b', 'c', 'late']);
      const recorded = t.calls.filter((call) => call[0] === 'record_item_result').map((c) => c[1]);
      assert.deepEqual([...recorded].sort(), ['a', 'b', 'c', 'late']);
      // Timers may fire a millisecond early; the upper bound is the point.
      assert.ok(waited >= CANCEL_DRAIN_MS - 50, `finalized after ${waited} ms, before the bound`);
      assert.ok(waited < CANCEL_DRAIN_MS + 1_000, `finalized after ${waited} ms`);

      // The stalled cases settle after the run was finalized without them: that must change nothing.
      const callsAtFinish = t.calls.length;
      const scoredAtFinish = [...scored];
      assert.ok(!returned.includes('stalled'));
      assert.deepEqual(
        scored.filter((call) => call.endsWith('scoring')),
        ['first scoring'],
      );
      const unhandled: unknown[] = [];
      const onUnhandled = (reason: unknown) => unhandled.push(reason);
      process.on('unhandledRejection', onUnhandled);
      try {
        release();
        await new Promise((resolve) => setTimeout(resolve, 100));
      } finally {
        process.off('unhandledRejection', onUnhandled);
      }
      assert.deepEqual([...completed].sort(), ['a', 'b', 'c', 'late']);
      assert.equal(t.calls.length, callsAtFinish);
      assert.deepEqual(unhandled, []);
      // No scorer starts for either: not for the task that returns now, and not the one after the
      // scorer that returns now.
      assert.ok(returned.includes('stalled'), "the stalled case's task never returned");
      assert.deepEqual(scored, scoredAtFinish);
      assert.equal(scored.filter((call) => call.endsWith('stalled')).length, 0);
    },
  );
});

describe('a cancelled run keeps a result whose upload is not yet acknowledged', () => {
  // The result was computed and sent, and TraceRoot may already have saved it; only the reply is
  // late. Leaving it out when the drain runs out would save fewer cases here than TraceRoot shows,
  // with nothing to say why.
  it(
    'reports it once as unconfirmed, writes no scores to the closed run, and leaves out a case still computing',
    { timeout: 20_000 },
    async () => {
      let acknowledge!: () => void;
      const acknowledged = new Promise<void>((resolve) => (acknowledge = resolve));
      class SlowAcknowledgement extends FakeTransport {
        async recordItemResult(run: RunHandle, item: EvalItemResult): Promise<void> {
          await super.recordItemResult(run, item);
          if (item.caseId === 'slow') await acknowledged;
        }
      }
      const t = new SlowAcknowledgement();
      const controller = new AbortController();
      const completed: string[] = [];
      let release!: () => void;
      const stalled = new Promise<void>((resolve) => (release = resolve));
      const task = async (input: unknown) => {
        if (input === 'stalled') await stalled;
        return input;
      };
      const data = new Dataset('d');
      for (const id of ['a', 'b', 'c', 'slow', 'stalled']) data.add(id, { id, expected: id });

      const unhandled: unknown[] = [];
      const onUnhandled = (reason: unknown) => unhandled.push(reason);
      process.on('unhandledRejection', onUnhandled);
      try {
        const err = await evaluate({
          name: 'r',
          dataset: data,
          task,
          scorers: [ok],
          transport: t,
          maxConcurrency: 5,
          signal: controller.signal,
          onCaseComplete: (item) => {
            completed.push(item.caseId);
            if (completed.length === 3) controller.abort();
          },
        }).then(
          () => null,
          (e) => e,
        );

        assert.ok(err instanceof CancelledError, `expected CancelledError, got ${String(err)}`);
        assert.equal(t.lastFinishStatus, 'incomplete');
        assert.deepEqual([...completed].sort(), ['a', 'b', 'c', 'slow']);
        assert.equal(err.uploadState?.unconfirmedResultCount, 1);
        assert.equal(err.uploadState?.failedResultCount, 0);

        // The acknowledgement arrives, and the stalled case finishes, after the run was finalized.
        const callsAtFinish = t.calls.length;
        acknowledge();
        release();
        await new Promise((resolve) => setTimeout(resolve, 100));
        assert.deepEqual([...completed].sort(), ['a', 'b', 'c', 'slow']);
        const uploaded = t.calls.filter((call) => call[0] === 'record_item_result');
        assert.ok(!uploaded.some((call) => call[1] === 'stalled'), 'the stalled case was uploaded');
        // Nothing follows the close: not the stalled case, and no score write for the slow result
        // once its reply arrives.
        assert.deepEqual(t.calls.slice(callsAtFinish), []);
        assert.deepEqual(unhandled, []);
      } finally {
        process.off('unhandledRejection', onUnhandled);
      }
    },
  );
});

describe('a cancelled run does not start a case it was finalized without', () => {
  // Registering a case can be a network call. One still pending when the drain runs out belongs to
  // a run that is already closed: its task must not run once registration returns.
  it(
    'never runs the task of a case still registering when the drain ran out',
    { timeout: 20_000 },
    async () => {
      let register!: () => void;
      const registered = new Promise<void>((resolve) => (register = resolve));
      class SlowRegistration extends FakeTransport {
        async registerItem(run: RunHandle, evalCase: EvalCase): Promise<void> {
          await super.registerItem(run, evalCase);
          if (evalCase.id === 'slow') await registered;
        }
      }
      const t = new SlowRegistration();
      const controller = new AbortController();
      const completed: string[] = [];
      const ran: unknown[] = [];
      const task = async (input: unknown) => {
        ran.push(input);
        return input;
      };
      const data = new Dataset('d');
      for (const id of ['a', 'b', 'c', 'slow']) data.add(id, { id, expected: id });

      const unhandled: unknown[] = [];
      const onUnhandled = (reason: unknown) => unhandled.push(reason);
      process.on('unhandledRejection', onUnhandled);
      try {
        const err = await evaluate({
          name: 'r',
          dataset: data,
          task,
          scorers: [ok],
          transport: t,
          maxConcurrency: 4,
          signal: controller.signal,
          onCaseComplete: (item) => {
            completed.push(item.caseId);
            if (completed.length === 3) controller.abort();
          },
        }).then(
          () => null,
          (e) => e,
        );

        assert.ok(err instanceof CancelledError, `expected CancelledError, got ${String(err)}`);
        assert.equal(t.lastFinishStatus, 'incomplete');
        assert.deepEqual([...completed].sort(), ['a', 'b', 'c']);

        // Registration returns after the run was finalized without the case.
        const callsAtFinish = t.calls.length;
        register();
        await new Promise((resolve) => setTimeout(resolve, 100));
        assert.deepEqual([...ran].sort(), ['a', 'b', 'c']);
        assert.deepEqual([...completed].sort(), ['a', 'b', 'c']);
        assert.equal(t.calls.length, callsAtFinish);
        assert.deepEqual(unhandled, []);
      } finally {
        process.off('unhandledRejection', onUnhandled);
      }
    },
  );
});

describe('a repeated signal saves a cancelled run now', () => {
  // traceroot-cli kills the runner 2 s after a second Ctrl+C. The runner aborts saveNow on a
  // repeated signal, so the run stops waiting for its cases at once and its close gets at most
  // SAVE_NOW_CLOSE_MS.

  /** Takes the request closing the run, records the bound it was offered, and never answers. */
  class SilentClose extends FakeTransport {
    offered: number | undefined;
    closing: () => void = () => {};
    finishRun(
      _run: RunHandle,
      _status?: string | null,
      _emitted?: Record<string, string[]> | null,
      options?: { timeoutMs?: number },
    ): Promise<UploadState> {
      this.offered = options?.timeoutMs;
      this.closing();
      return new Promise<UploadState>(() => {});
    }
  }

  it(
    'stops waiting for a stalled case at once and gives the close SAVE_NOW_CLOSE_MS',
    { timeout: 20_000 },
    async () => {
      const t = new SilentClose();
      const controller = new AbortController();
      const saveNow = new AbortController();
      const completed: string[] = [];
      const task = async (input: unknown) => {
        if (input === 'stalled') await new Promise(() => {});
        return input;
      };
      const data = new Dataset('d');
      for (const id of ['a', 'b', 'c', 'stalled']) data.add(id, { id, expected: id });

      let savedNowAt = 0;
      const err = await evaluate({
        name: 'r',
        dataset: data,
        task,
        scorers: [ok],
        transport: t,
        maxConcurrency: 4,
        signal: controller.signal,
        saveNow: saveNow.signal,
        onCaseComplete: (item) => {
          completed.push(item.caseId);
          if (completed.length === 3) {
            controller.abort();
            setTimeout(() => {
              savedNowAt = performance.now();
              saveNow.abort();
            }, 200);
          }
        },
      }).then(
        () => null,
        (e) => e,
      );
      const waited = performance.now() - savedNowAt;

      assert.ok(err instanceof CancelledError, `expected CancelledError, got ${String(err)}`);
      assert.deepEqual([...completed].sort(), ['a', 'b', 'c']);
      assert.equal(err.uploadState?.closeConfirmed, false);
      assert.ok(err.completionError instanceof Error);
      assert.equal(t.offered, SAVE_NOW_CLOSE_MS);
      assert.ok(waited >= SAVE_NOW_CLOSE_MS - 50, `finalized after ${waited} ms, before the bound`);
      assert.ok(waited < SAVE_NOW_CLOSE_MS + 500, `finalized after ${waited} ms`);
      assert.equal(getEventListeners(controller.signal, 'abort').length, 0);
      assert.equal(getEventListeners(saveNow.signal, 'abort').length, 0);
    },
  );

  it(
    'cuts a close already waiting to SAVE_NOW_CLOSE_MS from the repeated signal',
    { timeout: 20_000 },
    async () => {
      const t = new SilentClose();
      const controller = new AbortController();
      const saveNow = new AbortController();
      let savedNowAt = 0;
      // Cancelled once its cases are done, so the close is offered the whole save budget; the
      // repeated signal arrives 300 ms into it.
      t.closing = () =>
        setTimeout(() => {
          savedNowAt = performance.now();
          saveNow.abort();
        }, 300);
      const err = await evaluate({
        name: 'r',
        dataset: ds(3),
        task: echo,
        scorers: [ok],
        transport: t,
        signal: controller.signal,
        saveNow: saveNow.signal,
        onCaseComplete: () => controller.abort(),
      }).then(
        () => null,
        (e) => e,
      );
      const waited = performance.now() - savedNowAt;

      assert.ok(err instanceof CancelledError, `expected CancelledError, got ${String(err)}`);
      assert.equal(err.uploadState?.closeConfirmed, false);
      assert.ok(t.offered !== undefined && t.offered > CANCEL_SAVE_MS - 500, `${t.offered} ms`);
      assert.ok(waited >= SAVE_NOW_CLOSE_MS - 50, `finalized after ${waited} ms, before the bound`);
      assert.ok(waited < SAVE_NOW_CLOSE_MS + 500, `finalized after ${waited} ms`);
      assert.equal(getEventListeners(saveNow.signal, 'abort').length, 0);
    },
  );

  it(
    'cuts the close of a run whose cases were done to SAVE_NOW_CLOSE_MS, and keeps it completed',
    { timeout: 20_000 },
    async () => {
      const t = new SilentClose();
      const controller = new AbortController();
      const saveNow = new AbortController();
      let savedNowAt = 0;
      // The first signal arrives 100 ms into the close, the repeated one 200 ms after that.
      t.closing = () => {
        setTimeout(() => controller.abort(), 100);
        setTimeout(() => {
          savedNowAt = performance.now();
          saveNow.abort();
        }, 300);
      };
      const run = await evaluate({
        name: 'r',
        dataset: ds(3),
        task: echo,
        scorers: [ok],
        transport: t,
        signal: controller.signal,
        saveNow: saveNow.signal,
      });
      const waited = performance.now() - savedNowAt;

      assert.deepEqual(run.itemResults.map((r) => r.caseId).sort(), ['c0', 'c1', 'c2']);
      assert.equal(run.uploadState.closeConfirmed, false);
      assert.ok(waited >= SAVE_NOW_CLOSE_MS - 50, `finalized after ${waited} ms, before the bound`);
      assert.ok(waited < SAVE_NOW_CLOSE_MS + 500, `finalized after ${waited} ms`);
      assert.equal(getEventListeners(controller.signal, 'abort').length, 0);
      assert.equal(getEventListeners(saveNow.signal, 'abort').length, 0);
    },
  );

  it('changes nothing while the run has not been cancelled', async () => {
    const t = new FakeTransport();
    const controller = new AbortController();
    const saveNow = new AbortController();
    saveNow.abort();
    const run = await evaluate({
      name: 'r',
      dataset: ds(3),
      task: async (x: unknown) => {
        await new Promise((resolve) => setTimeout(resolve, 50));
        return x;
      },
      scorers: [ok],
      transport: t,
      signal: controller.signal,
      saveNow: saveNow.signal,
    });

    assert.deepEqual(run.itemResults.map((r) => r.caseId).sort(), ['c0', 'c1', 'c2']);
    // The close asked for the status the run derives, as with no signal at all.
    assert.equal(t.lastFinishStatus, null);
    assert.equal(run.uploadState.closeConfirmed, true);
  });
});
