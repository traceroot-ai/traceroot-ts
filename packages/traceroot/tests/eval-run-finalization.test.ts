// Finalization honesty (parity with traceroot-py tests/eval/test_run_finalization.py).
//
// The completion call runs in the engine's `finally`, so it is the last thing that can go wrong —
// and the easiest place to lose the truth. Two rules: (1) a completion failure never MASKS the
// error the run already failed with, and on its own it surfaces as ONE clear error; (2) per-case
// result POSTs dropped on the floor are COUNTED on the upload state, so a run that reports
// "uploaded" with silently-missing results is detectable.
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

import { Dataset, EvalCompletionError, FakeTransport, evaluate } from '../src/eval';
import { CANCEL_DRAIN_MS, CancelledError } from '../src/eval/engine';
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
