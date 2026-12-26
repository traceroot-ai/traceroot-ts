// Ctrl+C reaching the runner while a case is stalled, driven the way traceroot-cli drives it: the
// runner entry under tsx, in a process group of its own, with the signal sent to that group and the
// group killed if it is still alive ten seconds later (the CLI's grace period). The CLI forwards
// SIGINT, SIGTERM and SIGHUP alike.
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { ChildProcess, spawn } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';

import { CANCEL_SAVE_MS } from '../src/eval/engine';

const RUNNER = join(__dirname, '..', 'src', 'eval', 'runner.ts');
const TSX = pathToFileURL(require.resolve('tsx')).href;
const SDK = join(__dirname, '..', 'src', 'eval').replace(/\\/g, '/');
const GRACE_MS = 10_000;
// After a second Ctrl+C, traceroot-cli sends SIGTERM to the group and SIGKILL this long after.
const KILL_AFTER_SECOND_MS = 2_000;

// 'stalled' waits a minute for a reply, as a stream that sent one chunk and went silent does.
const STALLED_SRC = `
import { Dataset, Evaluation } from '${SDK}';
const data = new Dataset('stall');
for (const id of ['a', 'b', 'c', 'stalled']) data.add({ id }, { id, expected: id });
async function task(input: { id: string }) {
  if (input.id === 'stalled') await new Promise((resolve) => setTimeout(resolve, 60_000));
  return input.id;
}
function scored() { return 1; }
export const stall = new Evaluation({ name: 'stall', dataset: data, task, scorers: [scored], maxConcurrency: 4 });
`;

// Every case completes at once; TraceRoot is slow to acknowledge 'slow' (see fakeTraceRoot).
const UPLOADED_SRC = `
import { Dataset, Evaluation } from '${SDK}';
const data = new Dataset('slow-ack');
for (const id of ['a', 'b', 'c', 'slow']) data.add({ id }, { id, expected: id });
function task(input: { id: string }) { return input.id; }
function scored() { return 1; }
export const slowAck = new Evaluation({ name: 'slow-ack', dataset: data, task, scorers: [scored], maxConcurrency: 4 });
`;

// Two evaluations in one file, each of whose cases completes at once.
const TWO_EVALUATIONS_SRC = `
import { Dataset, Evaluation } from '${SDK}';
const data = new Dataset('two');
for (const id of ['a', 'b']) data.add({ id }, { id, expected: id });
function task(input: { id: string }) { return input.id; }
function scored() { return 1; }
export const first = new Evaluation({ name: 'first', dataset: data, task, scorers: [scored] });
export const second = new Evaluation({ name: 'second', dataset: data, task, scorers: [scored] });
`;

/** The fields of the runner's events and saved cases this test reads. */
interface Event {
  type?: string;
  name?: string;
  case_id?: string;
  status?: string;
  counts?: { cases: number };
  artifact?: { run: string; cases: string };
}

function readEvents(path: string): Event[] {
  if (!existsSync(path)) return [];
  return readFileSync(path, 'utf8')
    .split('\n')
    .filter((line) => line.trim() !== '')
    .map((line) => JSON.parse(line));
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

interface Runner {
  dir: string;
  eventFile: string;
  child: ChildProcess;
  output: () => string;
  exited: Promise<{ code: number | null; signal: NodeJS.Signals | null }>;
}

/** Starts the runner on `source` in a process group of its own, with the CLI's `variables`. */
function startRunner(source: string, variables: Record<string, string>): Runner {
  const dir = mkdtempSync(join(tmpdir(), 'runner-cancel-'));
  const evalFile = join(dir, 'case.eval.ts');
  const eventFile = join(dir, 'events.jsonl');
  writeFileSync(evalFile, source);
  const env = Object.fromEntries(
    Object.entries(process.env).filter(([key]) => !/^(TRACEROOT_|OTEL_)/.test(key)),
  );
  Object.assign(env, variables, { TRACEROOT_EVAL_EVENT_FILE: eventFile });
  const child = spawn(process.execPath, ['--import', TSX, RUNNER, evalFile], {
    cwd: dir,
    env,
    detached: true,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let output = '';
  child.stdout!.on('data', (chunk) => (output += chunk));
  child.stderr!.on('data', (chunk) => (output += chunk));
  const exited = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((resolve) =>
    child.on('exit', (code, signal) => resolve({ code, signal })),
  );
  return { dir, eventFile, child, output: () => output, exited };
}

async function waitUntil(runner: Runner, ready: (events: Event[]) => boolean): Promise<void> {
  const by = Date.now() + 30_000;
  while (!ready(readEvents(runner.eventFile))) {
    assert.ok(Date.now() < by, `the runner never got there:\n${runner.output()}`);
    await sleep(50);
  }
}

/** `sig` to the group, then SIGKILL if it outlives the CLI's grace period. */
async function interrupt(runner: Runner, sig: NodeJS.Signals = 'SIGINT') {
  process.kill(-runner.child.pid!, sig);
  const exit = await Promise.race([runner.exited, sleep(GRACE_MS).then(() => null)]);
  if (exit === null) process.kill(-runner.child.pid!, 'SIGKILL');
  return { killed: exit === null, ...(await runner.exited) };
}

/**
 * `first` to the group, then `second` `gapMs` later, as traceroot-cli does on a second Ctrl+C (it
 * sends SIGTERM), then SIGKILL if the runner outlives the 2 s the CLI gives it after that.
 */
async function interruptTwice(
  runner: Runner,
  first: NodeJS.Signals,
  second: NodeJS.Signals,
  gapMs: number,
) {
  process.kill(-runner.child.pid!, first);
  const early = await Promise.race([runner.exited, sleep(gapMs).then(() => null)]);
  assert.equal(early, null, `the runner exited before the second signal:\n${runner.output()}`);
  const secondAt = Date.now();
  process.kill(-runner.child.pid!, second);
  const exit = await Promise.race([runner.exited, sleep(KILL_AFTER_SECOND_MS).then(() => null)]);
  if (exit === null) process.kill(-runner.child.pid!, 'SIGKILL');
  return { secondAt, killed: exit === null, ...(await runner.exited) };
}

function stop(runner: Runner): void {
  try {
    process.kill(-runner.child.pid!, 'SIGKILL');
  } catch {
    // Already gone.
  }
  rmSync(runner.dir, { recursive: true, force: true });
}

/** The run's terminal events and the run file and cases file it saved. */
function saved(runner: Runner) {
  const events = readEvents(runner.eventFile);
  const completed = events.find((e) => e.type === 'evaluation_completed');
  assert.ok(completed?.artifact, `no saved run:\n${runner.output()}`);
  const runFile = join(runner.dir, completed.artifact.run);
  const casesFile = join(runner.dir, completed.artifact.cases);
  const run = JSON.parse(readFileSync(runFile, 'utf8'));
  const cases = readFileSync(casesFile, 'utf8')
    .trim()
    .split('\n')
    .map((line) => JSON.parse(line));
  return {
    events,
    completed,
    last: events[events.length - 1],
    run,
    runIds: run.cases.map((c: Event) => c.case_id).sort(),
    caseIds: cases.map((c: Event) => c.case_id).sort(),
    writtenAt: Math.max(statSync(runFile).mtimeMs, statSync(casesFile).mtimeMs),
  };
}

/**
 * A TraceRoot host with just the endpoints an uploaded run calls. It saves every case result as it
 * arrives, but holds its reply to `heldCase`'s for `holdMs`. With `silentClose` it takes the
 * request closing the run and never answers it. `closeArrived` settles once that request arrives.
 */
async function fakeTraceRoot(
  options: { heldCase?: string; holdMs?: number; silentClose?: boolean } = {},
) {
  const { heldCase, holdMs = 0, silentClose = false } = options;
  const results: string[] = [];
  let completedAs: string | null = null;
  let arrived!: () => void;
  const heldArrived = new Promise<void>((resolve) => (arrived = resolve));
  let closing!: () => void;
  const closeArrived = new Promise<void>((resolve) => (closing = resolve));
  const timers: NodeJS.Timeout[] = [];
  const server = createServer((req, res) => {
    let body = '';
    req.on('data', (chunk) => (body += chunk));
    req.on('end', () => {
      const url = req.url ?? '';
      const reply = (status: number, payload: unknown) => {
        res.writeHead(status, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify(payload));
      };
      if (req.method === 'GET' && /\/public\/datasets\/[^/]+$/.test(url))
        return reply(404, { detail: 'not found' });
      if (url.endsWith('/versions'))
        return reply(200, { dataset_version_id: 'dsv_1', version_number: 1 });
      if (url.endsWith('/public/evaluation-runs'))
        return reply(200, { evaluation_run_id: 'run_1' });
      if (url.endsWith('/results')) {
        const caseId = JSON.parse(body).test_case_id;
        results.push(caseId);
        if (caseId !== heldCase) return reply(200, {});
        arrived();
        timers.push(setTimeout(() => reply(200, {}), holdMs));
        return;
      }
      if (url.endsWith('/complete')) {
        completedAs = JSON.parse(body).status;
        closing();
        if (silentClose) return;
      }
      // Dataset metadata, completion, span export.
      return reply(200, {});
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  return {
    url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
    results,
    completedAs: () => completedAs,
    heldArrived,
    closeArrived,
    close: () => {
      timers.forEach(clearTimeout);
      server.closeAllConnections();
      server.close();
    },
  };
}

describe('Ctrl+C while a case is stalled', () => {
  it(
    'saves the completed cases as an incomplete run and exits 130',
    { timeout: 60_000 },
    async () => {
      // What the CLI sets for a run that stays on this machine.
      const runner = startRunner(STALLED_SRC, {
        TRACEROOT_ENABLED: 'false',
        TRACEROOT_EVAL_OPTIONS: '{}',
      });
      try {
        // Three completed cases and the stalled one running.
        await waitUntil(
          runner,
          (events) =>
            events.filter((e) => e.type === 'case_completed').length === 3 &&
            events.some((e) => e.type === 'case_started' && e.case_id === 'stalled'),
        );

        const { killed, code, signal } = await interrupt(runner);
        assert.equal(killed, false, `the runner was still running ${GRACE_MS} ms after SIGINT`);
        assert.deepEqual({ code, signal }, { code: 130, signal: null }, runner.output());

        const { events, completed, last, run, runIds, caseIds } = saved(runner);
        assert.deepEqual(last, { type: 'suite_completed', evaluations: 1, cancelled: true });
        assert.equal(completed.status, 'incomplete');
        assert.equal(completed.counts?.cases, 3);
        assert.ok(
          !events.some((e) => e.type === 'case_completed' && e.case_id === 'stalled'),
          'the stalled case was reported as completed',
        );
        assert.equal(run.status, 'incomplete');
        assert.equal(run.is_final, false);
        assert.deepEqual(runIds, ['a', 'b', 'c']);
        assert.deepEqual(caseIds, ['a', 'b', 'c']);
        // A cancelled run is saved from the cases it collected, which carry no scorer ownership
        // or policy; the file still says which SDK wrote it.
        assert.equal(run.emitted_metrics, null);
        assert.equal(run.scorer_specs, null);
        assert.equal(run.sdk_language, 'typescript');
      } finally {
        stop(runner);
      }
    },
  );

  it(
    'keeps an uploaded result TraceRoot saved but had not acknowledged, counted as unconfirmed',
    { timeout: 60_000 },
    async () => {
      // TraceRoot saves 'slow' at once but replies 8 s later: past the 5 s drain, inside the 10 s.
      const host = await fakeTraceRoot({ heldCase: 'slow', holdMs: 8_000 });
      // What the CLI sets for an uploaded run.
      const runner = startRunner(UPLOADED_SRC, {
        TRACEROOT_API_KEY: 'tr-test-key',
        TRACEROOT_HOST_URL: host.url,
        TRACEROOT_ENABLED: 'true',
        TRACEROOT_EVAL_OPTIONS: JSON.stringify({ reporting: true }),
      });
      try {
        await host.heldArrived;
        await waitUntil(
          runner,
          (events) => events.filter((e) => e.type === 'case_completed').length === 3,
        );

        const { killed, code, signal } = await interrupt(runner);
        assert.equal(killed, false, `the runner was still running ${GRACE_MS} ms after SIGINT`);
        assert.deepEqual({ code, signal }, { code: 130, signal: null }, runner.output());

        const { events, completed, last, run, runIds, caseIds } = saved(runner);
        assert.deepEqual(last, { type: 'suite_completed', evaluations: 1, cancelled: true });
        assert.equal(completed.status, 'incomplete');
        assert.equal(completed.counts?.cases, 4);
        const slow = events.filter((e) => e.type === 'case_completed' && e.case_id === 'slow');
        assert.equal(slow.length, 1);
        assert.equal(run.status, 'incomplete');
        assert.deepEqual(runIds, ['a', 'b', 'c', 'slow']);
        assert.deepEqual(caseIds, ['a', 'b', 'c', 'slow']);
        assert.equal(run.upload.unconfirmed_result_count, 1);
        assert.equal(run.upload.failed_result_count, 0);
        assert.equal(run.upload.close_confirmed, true);
        // TraceRoot has the same four, and the run closed incomplete.
        assert.deepEqual([...host.results].sort(), ['a', 'b', 'c', 'slow']);
        assert.equal(host.completedAs(), 'incomplete');
      } finally {
        stop(runner);
        host.close();
      }
    },
  );
});

describe('Ctrl+C while TraceRoot never answers closing the run', () => {
  it(
    'saves the completed cases within the save budget, with the close unconfirmed, and exits 130',
    { timeout: 60_000 },
    async () => {
      const host = await fakeTraceRoot({ silentClose: true });
      const runner = startRunner(STALLED_SRC, {
        TRACEROOT_API_KEY: 'tr-test-key',
        TRACEROOT_HOST_URL: host.url,
        TRACEROOT_ENABLED: 'true',
        TRACEROOT_EVAL_OPTIONS: JSON.stringify({ reporting: true }),
      });
      try {
        await waitUntil(
          runner,
          (events) =>
            events.filter((e) => e.type === 'case_completed').length === 3 &&
            events.some((e) => e.type === 'case_started' && e.case_id === 'stalled'),
        );

        const signalledAt = Date.now();
        const { killed, code, signal } = await interrupt(runner);
        assert.equal(killed, false, `the runner was still running ${GRACE_MS} ms after SIGINT`);
        assert.deepEqual({ code, signal }, { code: 130, signal: null }, runner.output());

        const { completed, last, run, runIds, caseIds, writtenAt } = saved(runner);
        // The budget counts from when the runner sees the signal; allow for delivery and the writes.
        const after = writtenAt - signalledAt;
        assert.ok(after < CANCEL_SAVE_MS + 1_000, `the run was saved ${after} ms after the signal`);
        assert.deepEqual(last, { type: 'suite_completed', evaluations: 1, cancelled: true });
        assert.equal(completed.status, 'incomplete');
        assert.equal(run.status, 'incomplete');
        assert.deepEqual(runIds, ['a', 'b', 'c']);
        assert.deepEqual(caseIds, ['a', 'b', 'c']);
        assert.equal(run.upload.close_confirmed, false);
        assert.equal(run.upload.unconfirmed_result_count, 0);
        assert.equal(run.upload.failed_result_count, 0);
        // TraceRoot got the request closing the run as incomplete; it just never answered.
        assert.equal(host.completedAs(), 'incomplete');
        assert.deepEqual([...host.results].sort(), ['a', 'b', 'c']);
      } finally {
        stop(runner);
        host.close();
      }
    },
  );
});

describe('Ctrl+C once the run has started closing', () => {
  it(
    'stops waiting for the close, saves the run completed within the save budget, and exits 130',
    { timeout: 60_000 },
    async () => {
      // Every case completes at once, and TraceRoot never answers the request closing the run.
      const host = await fakeTraceRoot({ silentClose: true });
      const runner = startRunner(UPLOADED_SRC, {
        TRACEROOT_API_KEY: 'tr-test-key',
        TRACEROOT_HOST_URL: host.url,
        TRACEROOT_ENABLED: 'true',
        TRACEROOT_EVAL_OPTIONS: JSON.stringify({ reporting: true }),
      });
      try {
        await host.closeArrived;

        const signalledAt = Date.now();
        const { killed, code, signal } = await interrupt(runner);
        assert.equal(killed, false, `the runner was still running ${GRACE_MS} ms after SIGINT`);
        assert.deepEqual({ code, signal }, { code: 130, signal: null }, runner.output());

        const { completed, last, run, runIds, caseIds, writtenAt } = saved(runner);
        const after = writtenAt - signalledAt;
        assert.ok(after < CANCEL_SAVE_MS + 1_000, `the run was saved ${after} ms after the signal`);
        assert.deepEqual(last, { type: 'suite_completed', evaluations: 1, cancelled: true });
        // Its cases were all done: the run keeps the status its close asked TraceRoot for.
        assert.equal(host.completedAs(), 'completed');
        assert.equal(completed.status, 'completed');
        assert.equal(run.status, 'completed');
        assert.equal(run.is_final, true);
        assert.deepEqual(runIds, ['a', 'b', 'c', 'slow']);
        assert.deepEqual(caseIds, ['a', 'b', 'c', 'slow']);
        assert.equal(run.upload.close_confirmed, false);
        assert.equal(run.upload.unconfirmed_result_count, 0);
        assert.equal(run.upload.failed_result_count, 0);
        assert.deepEqual([...host.results].sort(), ['a', 'b', 'c', 'slow']);
      } finally {
        stop(runner);
        host.close();
      }
    },
  );

  it(
    'keeps that evaluation completed and does not start the next one',
    { timeout: 60_000 },
    async () => {
      const host = await fakeTraceRoot({ silentClose: true });
      const runner = startRunner(TWO_EVALUATIONS_SRC, {
        TRACEROOT_API_KEY: 'tr-test-key',
        TRACEROOT_HOST_URL: host.url,
        TRACEROOT_ENABLED: 'true',
        TRACEROOT_EVAL_OPTIONS: JSON.stringify({ reporting: true }),
      });
      try {
        // The first evaluation is closing.
        await host.closeArrived;

        const { killed, code, signal } = await interrupt(runner);
        assert.equal(killed, false, `the runner was still running ${GRACE_MS} ms after SIGINT`);
        assert.deepEqual({ code, signal }, { code: 130, signal: null }, runner.output());

        const { events, completed, last, run } = saved(runner);
        const started = events.filter((e) => e.type === 'evaluation_started').map((e) => e.name);
        assert.deepEqual(started, ['first']);
        assert.equal(completed.name, 'first');
        assert.equal(completed.status, 'completed');
        assert.equal(run.status, 'completed');
        assert.equal(run.upload.close_confirmed, false);
        assert.deepEqual(last, { type: 'suite_completed', evaluations: 1, cancelled: true });
        assert.deepEqual([...host.results].sort(), ['a', 'b']);
      } finally {
        stop(runner);
        host.close();
      }
    },
  );
});

describe('SIGTERM or SIGHUP while a case is stalled', () => {
  // `kill`, a cancelled CI job or a stopped container sends SIGTERM; closing the terminal, SIGHUP.
  for (const sig of ['SIGTERM', 'SIGHUP'] as const) {
    it(
      `${sig} saves the completed cases and closes the uploaded run as incomplete, as Ctrl+C does`,
      { timeout: 60_000 },
      async () => {
        const host = await fakeTraceRoot();
        const runner = startRunner(STALLED_SRC, {
          TRACEROOT_API_KEY: 'tr-test-key',
          TRACEROOT_HOST_URL: host.url,
          TRACEROOT_ENABLED: 'true',
          TRACEROOT_EVAL_OPTIONS: JSON.stringify({ reporting: true }),
        });
        try {
          await waitUntil(
            runner,
            (events) =>
              events.filter((e) => e.type === 'case_completed').length === 3 &&
              events.some((e) => e.type === 'case_started' && e.case_id === 'stalled'),
          );

          const { killed, code, signal } = await interrupt(runner, sig);
          assert.equal(killed, false, `the runner was still running ${GRACE_MS} ms after ${sig}`);
          assert.deepEqual({ code, signal }, { code: 130, signal: null }, runner.output());

          const { events, completed, last, run, runIds, caseIds } = saved(runner);
          assert.deepEqual(last, { type: 'suite_completed', evaluations: 1, cancelled: true });
          assert.equal(completed.status, 'incomplete');
          assert.ok(
            !events.some((e) => e.type === 'case_completed' && e.case_id === 'stalled'),
            'the stalled case was reported as completed',
          );
          assert.equal(run.status, 'incomplete');
          assert.equal(run.is_final, false);
          assert.deepEqual(runIds, ['a', 'b', 'c']);
          assert.deepEqual(caseIds, ['a', 'b', 'c']);
          assert.equal(run.upload.close_confirmed, true);
          assert.equal(host.completedAs(), 'incomplete');
          assert.deepEqual([...host.results].sort(), ['a', 'b', 'c']);
        } finally {
          stop(runner);
          host.close();
        }
      },
    );
  }
});

describe('SIGTERM or SIGHUP once the run has started closing', () => {
  for (const sig of ['SIGTERM', 'SIGHUP'] as const) {
    it(
      `${sig} stops waiting for the close and saves the run completed within the save budget, as Ctrl+C does`,
      { timeout: 60_000 },
      async () => {
        // Every case completes at once, and TraceRoot never answers the request closing the run.
        const host = await fakeTraceRoot({ silentClose: true });
        const runner = startRunner(UPLOADED_SRC, {
          TRACEROOT_API_KEY: 'tr-test-key',
          TRACEROOT_HOST_URL: host.url,
          TRACEROOT_ENABLED: 'true',
          TRACEROOT_EVAL_OPTIONS: JSON.stringify({ reporting: true }),
        });
        try {
          await host.closeArrived;

          const signalledAt = Date.now();
          const { killed, code, signal } = await interrupt(runner, sig);
          assert.equal(killed, false, `the runner was still running ${GRACE_MS} ms after ${sig}`);
          assert.deepEqual({ code, signal }, { code: 130, signal: null }, runner.output());

          const { completed, last, run, runIds, caseIds, writtenAt } = saved(runner);
          const after = writtenAt - signalledAt;
          assert.ok(after < CANCEL_SAVE_MS + 1_000, `the run was saved ${after} ms after ${sig}`);
          assert.deepEqual(last, { type: 'suite_completed', evaluations: 1, cancelled: true });
          // Its cases were all done: the run keeps the status its close asked TraceRoot for.
          assert.equal(host.completedAs(), 'completed');
          assert.equal(completed.status, 'completed');
          assert.equal(run.status, 'completed');
          assert.equal(run.is_final, true);
          assert.deepEqual(runIds, ['a', 'b', 'c', 'slow']);
          assert.deepEqual(caseIds, ['a', 'b', 'c', 'slow']);
          assert.equal(run.upload.close_confirmed, false);
          assert.deepEqual([...host.results].sort(), ['a', 'b', 'c', 'slow']);
        } finally {
          stop(runner);
          host.close();
        }
      },
    );
  }
});

describe('A second signal saves the run now', () => {
  // The runner prints nothing while it drains a cancelled run, so a second Ctrl+C is likely, and
  // traceroot-cli then kills the runner within 2 s. The runner must have saved the run by then.
  for (const second of ['SIGINT', 'SIGTERM'] as const) {
    it(
      `SIGINT then ${second} 1 s later, with a case stalled, saves the completed cases in time`,
      { timeout: 60_000 },
      async () => {
        const runner = startRunner(STALLED_SRC, {
          TRACEROOT_ENABLED: 'false',
          TRACEROOT_EVAL_OPTIONS: '{}',
        });
        try {
          await waitUntil(
            runner,
            (events) =>
              events.filter((e) => e.type === 'case_completed').length === 3 &&
              events.some((e) => e.type === 'case_started' && e.case_id === 'stalled'),
          );

          const { secondAt, killed, code, signal } = await interruptTwice(
            runner,
            'SIGINT',
            second,
            1_000,
          );
          assert.equal(killed, false, `the runner was still running 2 s after ${second}`);
          assert.deepEqual({ code, signal }, { code: 130, signal: null }, runner.output());

          const { completed, last, run, runIds, caseIds, writtenAt } = saved(runner);
          const after = writtenAt - secondAt;
          assert.ok(after < KILL_AFTER_SECOND_MS, `saved ${after} ms after the second signal`);
          assert.deepEqual(last, { type: 'suite_completed', evaluations: 1, cancelled: true });
          assert.equal(completed.status, 'incomplete');
          assert.equal(run.status, 'incomplete');
          assert.deepEqual(runIds, ['a', 'b', 'c']);
          assert.deepEqual(caseIds, ['a', 'b', 'c']);
        } finally {
          stop(runner);
        }
      },
    );
  }

  it(
    'keeps a result TraceRoot had not acknowledged as unconfirmed, and saves in time when the close never answers',
    { timeout: 60_000 },
    async () => {
      // TraceRoot holds its reply to 'slow' for a minute and never answers the close.
      const host = await fakeTraceRoot({ heldCase: 'slow', holdMs: 60_000, silentClose: true });
      const runner = startRunner(UPLOADED_SRC, {
        TRACEROOT_API_KEY: 'tr-test-key',
        TRACEROOT_HOST_URL: host.url,
        TRACEROOT_ENABLED: 'true',
        TRACEROOT_EVAL_OPTIONS: JSON.stringify({ reporting: true }),
      });
      try {
        await host.heldArrived;
        await waitUntil(
          runner,
          (events) => events.filter((e) => e.type === 'case_completed').length === 3,
        );

        const { secondAt, killed, code, signal } = await interruptTwice(
          runner,
          'SIGINT',
          'SIGTERM',
          1_000,
        );
        assert.equal(killed, false, 'the runner was still running 2 s after SIGTERM');
        assert.deepEqual({ code, signal }, { code: 130, signal: null }, runner.output());

        const { completed, last, run, runIds, caseIds, writtenAt } = saved(runner);
        const after = writtenAt - secondAt;
        assert.ok(after < KILL_AFTER_SECOND_MS, `saved ${after} ms after the second signal`);
        assert.deepEqual(last, { type: 'suite_completed', evaluations: 1, cancelled: true });
        assert.equal(completed.status, 'incomplete');
        assert.equal(run.status, 'incomplete');
        assert.deepEqual(runIds, ['a', 'b', 'c', 'slow']);
        assert.deepEqual(caseIds, ['a', 'b', 'c', 'slow']);
        assert.equal(run.upload.unconfirmed_result_count, 1);
        assert.equal(run.upload.failed_result_count, 0);
        assert.equal(run.upload.close_confirmed, false);
        // TraceRoot got the request closing the run as incomplete; it just never answered.
        assert.equal(host.completedAs(), 'incomplete');
      } finally {
        stop(runner);
        host.close();
      }
    },
  );

  it(
    'cuts a close already under way to save the run in time, keeping it completed',
    { timeout: 60_000 },
    async () => {
      // Every case completes at once, and TraceRoot never answers the request closing the run.
      const host = await fakeTraceRoot({ silentClose: true });
      const runner = startRunner(UPLOADED_SRC, {
        TRACEROOT_API_KEY: 'tr-test-key',
        TRACEROOT_HOST_URL: host.url,
        TRACEROOT_ENABLED: 'true',
        TRACEROOT_EVAL_OPTIONS: JSON.stringify({ reporting: true }),
      });
      try {
        await host.closeArrived;

        const { secondAt, killed, code, signal } = await interruptTwice(
          runner,
          'SIGINT',
          'SIGTERM',
          1_000,
        );
        assert.equal(killed, false, 'the runner was still running 2 s after SIGTERM');
        assert.deepEqual({ code, signal }, { code: 130, signal: null }, runner.output());

        const { completed, run, runIds, writtenAt } = saved(runner);
        const after = writtenAt - secondAt;
        assert.ok(after < KILL_AFTER_SECOND_MS, `saved ${after} ms after the second signal`);
        assert.equal(host.completedAs(), 'completed');
        assert.equal(completed.status, 'completed');
        assert.equal(run.status, 'completed');
        assert.deepEqual(runIds, ['a', 'b', 'c', 'slow']);
        assert.equal(run.upload.close_confirmed, false);
      } finally {
        stop(runner);
        host.close();
      }
    },
  );
});
