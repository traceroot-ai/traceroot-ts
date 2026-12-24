// Parity: the runner — discovery, handshake, event stream, artifacts, list mode, filter.
import { describe, it, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, readFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';

import {
  Emitter,
  EvalCompletionError,
  EvalRunResult,
  FakeTransport,
  makeRunResult,
  runSuite,
  writeArtifacts,
} from '../src/eval';
import type { ScorerSpec } from '../src/eval';
import { main } from '../src/eval/runner';
import { TraceRoot } from '../src/traceroot';

const EVAL_IMPORT = join(__dirname, '..', 'src', 'eval').replace(/\\/g, '/');

const EVAL_SRC = `
import { Dataset, Evaluation, FakeTransport } from '${EVAL_IMPORT}';
const ds = new Dataset('tickets');
ds.add({ m: 'charge' }, { id: 'a', expected: { r: 'billing' } });
ds.add({ m: 'hello' }, { id: 'b', expected: { r: 'general' } });
function route(x: any) { return { r: x.m === 'charge' ? 'billing' : 'general' }; }
function accuracy(ctx: any) { return JSON.stringify(ctx.output) === JSON.stringify(ctx.expected) ? 1 : 0; }
// Cloud-only: a run reports through a transport. This eval configures a non-network
// FakeTransport (a real eval would report to the platform with credentials).
export const routing = new Evaluation({ name: 'ticket-routing', dataset: ds, task: route, scorers: [accuracy], transport: new FakeTransport() });
`;

let dir: string;
let evalFile: string;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'runner-'));
  evalFile = join(dir, 'routing_eval.ts');
  writeFileSync(evalFile, EVAL_SRC);
});
const realFlush = TraceRoot.flush;
afterEach(() => {
  TraceRoot.flush = realFlush;
  delete process.env['TRACEROOT_ENABLED'];
  delete process.env['TRACEROOT_EVAL_OPTIONS'];
  delete process.env['TRACEROOT_EVAL_EVENT_FILE'];
});

function collect(
  paths: string[],
  options: Record<string, unknown>,
): Promise<Record<string, any>[]> {
  const events: Record<string, any>[] = [];
  return runSuite(paths, options, new Emitter((ln) => events.push(JSON.parse(ln)))).then(
    () => events,
  );
}

describe('runner', () => {
  it('list mode: hello + definitions, no run', async () => {
    const events = await collect([evalFile], { mode: 'list', reporting: true });
    assert.equal(events[0].type, 'hello');
    assert.equal(events[0].eval_api_version, 1);
    assert.equal(events[0].capabilities.cancellation, true);
    const defs = events.find((e) => e.type === 'definitions');
    assert.equal(defs.evaluations[0].name, 'ticket-routing');
  });

  it('full run: hello -> started -> case_completed x2 -> completed -> suite_completed', async () => {
    const events = await collect([evalFile], { reporting: true, no_artifact: true });
    const types = events.map((e) => e.type);
    assert.equal(types[0], 'hello');
    assert.ok(types.includes('evaluation_started'));
    assert.equal(types.filter((t) => t === 'case_completed').length, 2);
    const done = events.find((e) => e.type === 'evaluation_completed');
    assert.equal(done.status, 'completed');
    // No headline pass/fail: both error-free cases are not_scored (per-metric verdicts ride scores).
    // The counts block is the JSONL protocol traceroot-cli parses, so its keys are pinned to
    // Python's (runner.py::_counts) — a harness must read the same names from either SDK.
    assert.deepEqual(Object.keys(done.counts), [
      'cases',
      'errored',
      'task_errors',
      'scorer_errors',
      'not_scored',
    ]);
    assert.equal(done.counts.not_scored, 2);
    assert.equal(done.counts.errored, 0);
    assert.ok(done.local_run_id.startsWith('run_'));
    assert.equal(types[types.length - 1], 'suite_completed');
  });

  it('writes the two-file artifact with run.json + cases.jsonl', async () => {
    const out = join(dir, 'runs');
    const events = await collect([evalFile], { reporting: true, out_dir: out });
    const done = events.find((e) => e.type === 'evaluation_completed');
    const runPath = done.artifact.run as string;
    const casesPath = done.artifact.cases as string;
    assert.ok(existsSync(runPath) && runPath.endsWith('.json'));
    assert.ok(existsSync(casesPath) && casesPath.endsWith('.cases.jsonl'));
    const runDoc = JSON.parse(readFileSync(runPath, 'utf8'));
    assert.equal(runDoc.kind, 'eval_run');
    assert.equal(runDoc.counts.cases, 2);
    assert.ok(!('input' in runDoc.cases[0])); // run.json carries metadata, not payloads
    const lines = readFileSync(casesPath, 'utf8')
      .trim()
      .split('\n')
      .map((l) => JSON.parse(l));
    assert.equal(lines.length, 2);
    assert.ok('input' in lines[0]); // full payloads in the sidecar
  });

  it('filter selects by evaluation name', async () => {
    const events = await collect([evalFile], { filter: ['nope'], mode: 'list', reporting: true });
    assert.equal(events.find((e) => e.type === 'definitions').evaluations.length, 0);
  });
});

// --- a run whose close fails after every case ran ------------------------------------------------

interface ClosingEval {
  /** A synced-style Dataset, or inline cases. Either way `select` drops case 'd'. */
  data: 'dataset' | 'inline';
  /** TraceRoot rejects closing the run. */
  closeFails: boolean;
  /** Every per-case result POST is rejected too. */
  dropResults?: boolean;
  /** The 'quality' scorer throws on case 'b'. */
  scorerThrowsOnB?: boolean;
}

/** One evaluation that registers as platform-run-1, scores three of four cases and then closes. */
function closingEval(o: ClosingEval): string {
  const data =
    o.data === 'dataset'
      ? `const data = new Dataset('tickets');
for (const [id, m, r] of CASES) data.add({ m }, { id, expected: { r } });`
      : `const data = CASES.map(([id, m, r]) => ({ id, input: { m }, expected: { r } }));`;
  return `
import { Dataset, Evaluation, FakeTransport, scorer } from '${EVAL_IMPORT}';
const CASES: Array<[string, string, string]> = [
  ['a', 'charge', 'billing'],
  ['b', 'hello', 'general'],
  ['c', 'refund', 'billing'],
  ['d', 'skipped', 'general'],
];
${data}
class Registered extends FakeTransport {
  runId = 'platform-run-1';
  async recordItemResult(...args: any[]): Promise<void> {
    ${o.dropResults ? "throw new Error('POST /results returned 400');" : 'return (super.recordItemResult as any)(...args);'}
  }
  async finishRun(...args: any[]): Promise<any> {
    ${o.closeFails ? "throw new Error('POST /complete returned 503');" : 'return (super.finishRun as any)(...args);'}
  }
}
const exact = scorer(
  (ctx: any) => JSON.stringify(ctx.output) === JSON.stringify(ctx.expected),
  { name: 'exact_match', version: '1' },
);
const quality = scorer(
  (ctx: any) => {
    ${o.scorerThrowsOnB ? "if (ctx.input.m === 'hello') throw new Error('judge unavailable');" : ''}
    return 0.9;
  },
  { name: 'quality', valueType: 'numeric', threshold: 0.8, version: '2' },
);
export const routing = new Evaluation({
  name: 'ticket-routing',
  dataset: data,
  select: (c: any) => c.id !== 'd',
  task: (x: any) => ({ r: x.m === 'hello' ? 'general' : 'billing' }),
  scorers: [exact, quality],
  transport: new Registered(),
});
`;
}

/** The message an upload close failure has always been reported with. */
const CLOSE_FAILED =
  'EvalCompletionError: the evaluation ran but the run could not be finalized on the platform: ' +
  "Error: POST /complete returned 503. The run stays 'running' until a retry completes it.";

/** What a failed write of a run TraceRoot didn't close adds before the close failure. */
const ALSO_UNFINALIZED = "; the run also couldn't be finalized on TraceRoot: ";

/** The unconfirmed-close upload state, written for a run TraceRoot didn't confirm closing. */
const UNCONFIRMED_CLOSE = {
  status: 'uploaded',
  dashboard_url: null,
  failed_result_count: 0,
  unconfirmed_result_count: 0,
  close_confirmed: false,
};

let runs = 0;

/** Run the runner's entry point on one eval file, as traceroot-cli does, and read its events. */
async function runMain(
  src: string,
  options: Record<string, unknown>,
): Promise<{ code: number; events: Record<string, any>[] }> {
  runs += 1;
  const file = join(dir, `closing_${runs}_eval.ts`);
  writeFileSync(file, src);
  const eventFile = join(dir, `events_${runs}.ndjson`);
  process.env['TRACEROOT_EVAL_EVENT_FILE'] = eventFile;
  process.env['TRACEROOT_EVAL_OPTIONS'] = JSON.stringify(options);
  TraceRoot.flush = async () => {};
  const code = await main([file]);
  const events = readFileSync(eventFile, 'utf8')
    .trim()
    .split('\n')
    .map((l) => JSON.parse(l));
  return { code, events };
}

function only(events: Record<string, any>[], type: string): Record<string, any> {
  const matching = events.filter((e) => e.type === type);
  assert.equal(matching.length, 1, `expected one ${type} event, got ${matching.length}`);
  return matching[0];
}

/** Event types other than the per-case ones, whose order depends on concurrency. */
function lifecycle(events: Record<string, any>[]): string[] {
  return events.map((e) => e.type).filter((t) => !t.startsWith('case_'));
}

/** A case record without the fields that differ between two runs of the same cases. */
function stable(record: Record<string, any>): Record<string, any> {
  const { trace_id: _t, duration_ms: _d, ...rest } = record;
  return rest;
}

/** A run file without what differs between two runs of the same cases: its own id, time and
 *  files, how its close went, and each case's trace and timing. */
function content(run: ReturnType<typeof readRun>): ReturnType<typeof readRun> {
  const { local_run_id: _l, created_at: _c, artifact: _a, upload: _u, cases, ...rest } = run;
  return { ...rest, cases: cases.map(stable) };
}

function readRun(path: string): Record<string, any> {
  return JSON.parse(readFileSync(path, 'utf8'));
}

function readCases(path: string): Record<string, any>[] {
  return readFileSync(path, 'utf8')
    .trim()
    .split('\n')
    .map((l) => stable(JSON.parse(l)));
}

describe('runner: a run whose close fails after every case ran', () => {
  for (const data of ['dataset', 'inline'] as const) {
    it(`keeps the run's files, as a normal run writes them (${data})`, async () => {
      const okOut = join(dir, 'ok');
      const failOut = join(dir, 'failed');
      const normal = await runMain(closingEval({ data, closeFails: false }), {
        reporting: true,
        out_dir: okOut,
      });
      const failed = await runMain(closingEval({ data, closeFails: true }), {
        reporting: true,
        out_dir: failOut,
      });

      // The failure is still reported, after the run, the way every runner failure is.
      assert.equal(failed.code, 0);
      assert.deepEqual(lifecycle(failed.events), [
        'hello',
        'evaluation_started',
        'evaluation_completed',
        'fatal',
      ]);
      assert.equal(failed.events.filter((e) => e.type === 'case_completed').length, 3);

      const done = only(failed.events, 'evaluation_completed');
      const fatal = only(failed.events, 'fatal');
      assert.equal(fatal.kind, 'harness_error');
      assert.equal(fatal.message, CLOSE_FAILED);
      assert.equal(fatal.local_run_id, done.local_run_id);
      assert.ok(String(done.local_run_id).startsWith('run_'));
      // TraceRoot didn't confirm the close, so the run isn't reported as uploaded.
      assert.equal(done.run_id, null);
      assert.equal(done.status, 'completed');

      const okDone = only(normal.events, 'evaluation_completed');
      assert.equal(okDone.run_id, 'platform-run-1');
      assert.deepEqual(done.counts, okDone.counts);
      assert.deepEqual(done.dataset, okDone.dataset);
      assert.deepEqual(done.score_summary, okDone.score_summary);
      assert.equal(done.artifact.run, join(failOut, `${done.local_run_id}.json`));
      assert.equal(done.artifact.cases, join(failOut, `${done.local_run_id}.cases.jsonl`));
      assert.ok(existsSync(done.artifact.run));
      assert.ok(existsSync(done.artifact.cases));

      const run = readRun(done.artifact.run);
      const okRun = readRun(okDone.artifact.run);
      assert.equal(run.local_run_id, done.local_run_id);
      assert.equal(run.run_id, 'platform-run-1'); // the registered run
      assert.deepEqual(run.upload, UNCONFIRMED_CLOSE);
      assert.deepEqual(okRun.upload, { ...UNCONFIRMED_CLOSE, close_confirmed: true });
      assert.equal(run.status, 'completed');
      assert.equal(run.run_mode, 'full');
      assert.equal(run.is_final, true);
      // Everything else is what the run TraceRoot closed records: dataset ref, counts, scores,
      // policy, ownership, SDK and cases.
      assert.deepEqual(content(run), content(okRun));
      assert.deepEqual(run.emitted_metrics, { exact_match: ['exact_match'], quality: ['quality'] });
      assert.equal(run.sdk_language, 'typescript');
      assert.equal(run.sdk_version, only(failed.events, 'hello').sdk_version);
      // The engine's own dataset ref: the selected cases, never a partial run's placeholder.
      assert.equal(run.dataset.case_count, 3);
      if (data === 'inline') {
        assert.deepEqual(run.dataset, {
          dataset_id: 'ds_inline',
          revision: 'local-3',
          dataset_version_id: null,
          case_count: 3,
        });
      } else {
        assert.notEqual(run.dataset.revision, 'rev_partial');
      }
      assert.deepEqual(readCases(done.artifact.cases), readCases(okDone.artifact.cases));
      assert.deepEqual(
        readCases(done.artifact.cases).map((c) => c.case_id),
        ['a', 'b', 'c'],
      );
    });
  }

  it('records the case errors and dropped results of the run it keeps', async () => {
    const out = join(dir, 'runs');
    const { events } = await runMain(
      closingEval({ data: 'dataset', closeFails: true, dropResults: true, scorerThrowsOnB: true }),
      { reporting: true, out_dir: out },
    );
    const done = only(events, 'evaluation_completed');
    assert.equal(done.status, 'completed_with_errors');
    assert.equal(done.counts.scorer_errors, 1);
    assert.equal(only(events, 'fatal').local_run_id, done.local_run_id);
    const run = readRun(done.artifact.run);
    assert.equal(run.status, 'completed_with_errors');
    assert.deepEqual(run.upload, { ...UNCONFIRMED_CLOSE, failed_result_count: 3 });
    const b = run.cases.find((c: any) => c.case_id === 'b');
    assert.deepEqual(
      b.scorer_errors.map((e: any) => e.scorer_name),
      ['quality'],
    );
  });

  it('reports the kept run without files when artifacts are off', async () => {
    const { events } = await runMain(closingEval({ data: 'inline', closeFails: true }), {
      reporting: true,
      no_artifact: true,
    });
    assert.deepEqual(lifecycle(events), [
      'hello',
      'evaluation_started',
      'evaluation_completed',
      'fatal',
    ]);
    const done = only(events, 'evaluation_completed');
    assert.equal(done.artifact, null);
    assert.equal(done.run_id, null);
    const fatal = only(events, 'fatal');
    assert.equal(fatal.message, CLOSE_FAILED);
    assert.equal(fatal.local_run_id, done.local_run_id);
  });

  it('a failed write is reported with the close failure, naming no run', async () => {
    // The run directory can't be created under a file, so writing the kept run fails. The write
    // error is still the failure reported, and it says the run wasn't finalized on TraceRoot.
    const blocker = join(dir, 'blocker');
    writeFileSync(blocker, '');
    const src = closingEval({ data: 'dataset', closeFails: true });
    const options = { reporting: true, out_dir: join(blocker, 'runs') };
    const { events } = await runMain(src, options);
    assert.deepEqual(lifecycle(events), ['hello', 'evaluation_started', 'fatal']);
    const fatal = only(events, 'fatal');
    assert.equal(fatal.kind, 'harness_error');
    const [written, unfinalized, ...rest] = fatal.message.split(ALSO_UNFINALIZED);
    assert.match(written, /^Error: ENOTDIR\b/);
    assert.equal(unfinalized, CLOSE_FAILED.replace(/^EvalCompletionError: /, ''));
    assert.deepEqual(rest, []);
    assert.ok(!('local_run_id' in fatal));

    // The error thrown keeps the write error's code, and is caused by the close failure.
    const file = join(dir, 'closing_write_eval.ts');
    writeFileSync(file, src);
    const err = await runSuite([file], options, new Emitter(() => {})).then(
      () => null,
      (e) => e,
    );
    assert.equal(err.code, 'ENOTDIR');
    assert.ok(err.cause instanceof EvalCompletionError);
    assert.equal(err.cause.message, unfinalized);
    assert.ok(!Object.keys(err).includes('cause'));
  });

  // A score's own toJSON can throw anything while the run is written, and most of these can't take
  // another message. Each is reported in full beside the close failure, and left as it was thrown.
  const THROWN: Array<{ what: string; source: string; reported: string; code?: unknown }> = [
    { what: 'an error', source: `new RangeError('boom')`, reported: 'RangeError: boom' },
    {
      what: 'a frozen error',
      source: `Object.freeze(Object.assign(new TypeError('boom'), { code: 'E_BOOM' }))`,
      reported: 'TypeError: boom',
      code: 'E_BOOM',
    },
    {
      what: 'an error with a read-only message',
      source: `Object.defineProperty(new Error(), 'message', { value: 'boom' })`,
      reported: 'Error: boom',
    },
    {
      what: 'a DOMException',
      source: `new DOMException('boom', 'InvalidCharacterError')`,
      reported: 'InvalidCharacterError: boom',
      code: 5,
    },
    { what: 'a string', source: `'boom'`, reported: 'Error: boom' },
    {
      what: 'an error whose message raises',
      source: `Object.defineProperty(new Error(), 'message', { get() { throw new Error('no'); } })`,
      reported: "Error: an error that can't be read",
    },
    {
      what: 'an object with no string form',
      source: `Object.create(null)`,
      reported: "Error: an error that can't be read",
    },
  ];
  for (const { what, source, reported, code } of THROWN) {
    it(`reports both failures when the write throws ${what}`, async () => {
      const src = closingEval({ data: 'dataset', closeFails: true }).replace(
        '    return 0.9;',
        `    return { name: 'quality', value: 0.9, comment: UNWRITABLE };`,
      ).concat(`export const thrown: any = ${source};
const UNWRITABLE: any = { toJSON() { throw thrown; } };
`);
      const unfinalized = CLOSE_FAILED.replace(/^EvalCompletionError: /, '');
      const options = { reporting: true, out_dir: join(dir, 'runs') };
      const { events } = await runMain(src, options);
      assert.deepEqual(lifecycle(events), ['hello', 'evaluation_started', 'fatal']);
      const fatal = only(events, 'fatal');
      assert.equal(fatal.kind, 'harness_error');
      assert.equal(fatal.message, reported + ALSO_UNFINALIZED + unfinalized);

      const file = join(dir, 'closing_throws_eval.ts');
      writeFileSync(file, src);
      const err = await runSuite([file], options, new Emitter(() => {})).then(
        () => null,
        (e) => e,
      );
      assert.equal(err.code, code);
      assert.ok(err.cause instanceof EvalCompletionError);
      const { thrown } = await import(pathToFileURL(file).href);
      assert.notEqual(err, thrown);
      if (what === 'an error')
        assert.deepEqual([thrown.message, thrown.cause], ['boom', undefined]);
    });
  }

  it('a run that fails to register keeps nothing and names no run', async () => {
    const out = join(dir, 'runs');
    const src = closingEval({ data: 'dataset', closeFails: true }).replace(
      "runId = 'platform-run-1';",
      "runId = null;\n  async createRun(): Promise<any> { throw new Error('POST /runs returned 503'); }",
    );
    const { code, events } = await runMain(src, { reporting: true, out_dir: out });
    assert.equal(code, 0);
    assert.deepEqual(lifecycle(events), ['hello', 'evaluation_started', 'fatal']);
    const fatal = only(events, 'fatal');
    assert.equal(fatal.message, 'Error: POST /runs returned 503');
    assert.ok(!('local_run_id' in fatal));
    assert.ok(!existsSync(out));
  });
});

// --- scorer policy, ownership and provenance in the run file --------------------------------------

/** Every ownership shape one run can record, one scorer each. */
const OWNERSHIP_SRC = `
import { Dataset, Evaluation, scorer } from '${EVAL_IMPORT}';
const data = new Dataset('ownership');
for (const id of ['a', 'b', 'c']) data.add({ id }, { id, expected: id });
// A boolean metric under its scorer's own name.
const exact = scorer((ctx: any) => ctx.output === ctx.expected, { name: 'exact_match', version: '1' });
// One numeric metric under another name than its scorer's.
const grade = scorer(() => ({ name: 'quality', value: 0.9 }), {
  name: 'grade', valueType: 'numeric', threshold: 0.5, version: '1',
});
// A metric map.
const multi = scorer(() => ({ ok: true, conf: 0.7 }), { name: 'multi', threshold: 0.5, version: '1' });
// Runs on every case and emits nothing.
const silent = scorer(() => null, { name: 'silent', version: '1' });
// Emits on two cases and raises on the third.
const flaky = scorer(
  (ctx: any) => {
    if (ctx.input.id === 'b') throw new Error('judge unavailable');
    return 1;
  },
  { name: 'flaky', version: '1' },
);
// Raises on every case.
const broken = scorer(
  () => {
    throw new Error('always');
  },
  { name: 'broken', version: '1' },
);
export const ownership = new Evaluation({
  name: 'ownership',
  dataset: data,
  task: (x: any) => x.id,
  scorers: [exact, grade, multi, silent, flaky, broken],
  metadata: { team: 'routing' },
});
`;

/** Two scorers that both emit 'lenient': ownership is recorded as it happened, not corrected. */
const MISOWNED_SRC = `
import { Dataset, Evaluation, scorer } from '${EVAL_IMPORT}';
const data = new Dataset('misowned');
for (const id of ['a', 'b']) data.add({ id }, { id });
const lenient = scorer(() => 0.85, {
  name: 'lenient', valueType: 'numeric', threshold: 0.5, version: '1',
});
const strict = scorer(() => ({ name: 'lenient', value: 0.85 }), {
  name: 'strict', valueType: 'numeric', threshold: 0.9, version: '1',
});
export const misowned = new Evaluation({
  name: 'misowned', dataset: data, task: (x: any) => x.id, scorers: [lenient, strict],
});
`;

/** Every task raises, so no scorer ever runs. */
const NO_SCORER_SRC = `
import { Dataset, Evaluation, scorer } from '${EVAL_IMPORT}';
const data = new Dataset('no-scorer');
for (const id of ['a', 'b']) data.add({ id }, { id });
const exact = scorer(() => true, { name: 'exact_match', version: '1' });
export const noScorer = new Evaluation({
  name: 'no-scorer',
  dataset: data,
  task: () => {
    throw new Error('provider down');
  },
  scorers: [exact],
});
`;

/** Metadata, on the evaluation or on its scorer, that JSON can't hold as it is: a BigInt or a
 *  cycle. `plain` is the same evaluation with nothing unusual in it. */
function unusualMetadataEval(
  on: 'evaluation' | 'scorer',
  value: 'plain' | 'bigint' | 'cycle',
): string {
  const odd =
    value === 'bigint'
      ? `meta.odd = { tokens: BigInt(10) };`
      : value === 'cycle'
        ? `meta.odd = { meta };`
        : '';
  return `
import { Dataset, Evaluation, scorer } from '${EVAL_IMPORT}';
const meta: Record<string, unknown> = { suite: 'meta' };
${odd}
const data = new Dataset('unusual');
for (const id of ['a', 'b']) data.add({ id }, { id, expected: id });
const exact = scorer((ctx: any) => ctx.output === ctx.expected, {
  name: 'exact_match', version: '1', ${on === 'scorer' ? 'metadata: meta' : ''}
});
export const unusual = new Evaluation({
  name: 'unusual', dataset: data, task: (x: any) => x.id, scorers: [exact],
  ${on === 'evaluation' ? 'metadata: meta,' : `metadata: { suite: 'meta' },`}
});
`;
}

/** A judge with an explicit version, whose system message carries something JSON can't hold. */
function oddJudgeEval(odd: 'plain' | 'bigint' | 'cycle', prompt: string): string {
  const tag = { plain: '', bigint: 'system.tag = BigInt(1);', cycle: 'system.self = system;' }[odd];
  return `
import { Dataset, Evaluation, llmJudge } from '${EVAL_IMPORT}';
const system: any = { role: 'system', content: '${prompt}' };
${tag}
const data = new Dataset('judged');
for (const id of ['a', 'b']) data.add({ id }, { id, expected: id });
const grader = llmJudge({
  name: 'grader', model: 'offline', version: '1', threshold: 0.5,
  messages: [system, { role: 'user', content: '{{output}}' }],
  complete: async () => '0.9',
});
export const judged = new Evaluation({
  name: 'judged', dataset: data, task: (x: any) => x.id, scorers: [grader],
});
`;
}

/** Records what a re-upload declares: policy on registration, metadata, ownership on close. */
class RecordingTransport extends FakeTransport {
  scorerSpecs: ScorerSpec[] | undefined = undefined;
}

/** Run one eval file locally into `out` and read back the run file and its events. */
async function runLocally(
  name: string,
  src: string,
): Promise<{ events: Record<string, any>[]; run: Record<string, any>; path: string }> {
  const out = join(dir, 'runs');
  const events = await collect([writeEvalFile(name, src)], { out_dir: out });
  const done = events.find((e) => e.type === 'evaluation_completed')!;
  return { events, run: readRun(done.artifact.run), path: done.artifact.run };
}

function writeEvalFile(name: string, src: string): string {
  const file = join(dir, name);
  writeFileSync(file, src);
  return file;
}

/** A copy of a dataset snapshot with one case's metadata edited: its `revision` field is still the
 *  original's. The task also changes the cases it is given into something that can't be hashed. */
const editedCasesSrc = (dataset: string) => `
import { Dataset, Evaluation } from '${EVAL_IMPORT}';
class Edited extends Dataset {
  *[Symbol.iterator]() {
    yield* cases;
  }
}
const data = new Dataset('edited');
for (const id of ['a', 'b']) data.add({ id }, { id, metadata: { team: 'billing' } });
export const snapshot = data.snapshot();
const cases = snapshot.cases.map((c) => ({ ...c, input: { ...(c.input as any) } }));
cases[0].metadata = { team: 'routing' };
export const edited = new Evaluation({
  name: 'edited',
  dataset: ${dataset},
  task: (x: any) => ((x.seen = BigInt(1)), x.id),
  scorers: [() => 1],
  maxConcurrency: 1,
});
`;

describe('runner: the dataset revision of edited cases', () => {
  for (const [what, dataset] of [
    ['a snapshot copy', '{ ...snapshot, cases }'],
    ['a Dataset subclass', "new Edited('edited')"],
  ]) {
    it(`is the same for a cancelled run as for a finished one, from ${what}`, async () => {
      const run = async (cancel: boolean) => {
        const name = `${cancel ? 'cancelled' : 'finished'}_${what.replaceAll(' ', '_')}_eval.ts`;
        const file = writeEvalFile(name, editedCasesSrc(dataset));
        const events: Record<string, any>[] = [];
        const controller = new AbortController();
        const emitter = new Emitter((line) => {
          events.push(JSON.parse(line));
          if (cancel && events.at(-1)!.type === 'case_completed') controller.abort();
        });
        await runSuite([file], { out_dir: join(dir, 'runs') }, emitter, controller.signal);
        const done = only(events, 'evaluation_completed');
        const { edited } = await import(pathToFileURL(file).href);
        const stated = edited.dataset.revision ?? edited.dataset.snapshot().revision;
        return { status: done.status, ...readRun(done.artifact.run).dataset, stated };
      };
      const finished = await run(false);
      const cancelled = await run(true);
      assert.deepEqual([finished.status, cancelled.status], ['completed', 'incomplete']);
      assert.deepEqual([finished.case_count, cancelled.case_count], [2, 1]);
      assert.match(finished.revision, /^rev_[0-9a-f]{16}$/);
      assert.notEqual(finished.revision, finished.stated);
      assert.equal(cancelled.revision, finished.revision);
    });
  }
});

describe('runner: scorer policy and ownership in the run file', () => {
  it('records the metrics of each scorer as the engine recorded them', async () => {
    const { run } = await runLocally('ownership_eval.ts', OWNERSHIP_SRC);
    assert.deepEqual(run.emitted_metrics, {
      exact_match: ['exact_match'],
      grade: ['quality'], // a renamed metric keeps its real owner
      multi: ['conf', 'ok'], // sorted
      silent: [], // ran on every case, emitted nothing
      flaky: ['flaky'], // emitted on some cases, raised on another
      broken: [], // raised on every case
    });
  });

  it('writes the same scorer policy and ownership as save() does for the run', async () => {
    const file = writeEvalFile('ownership_eval.ts', OWNERSHIP_SRC);
    const events = await collect([file], { out_dir: join(dir, 'runs') });
    const run = readRun(events.find((e) => e.type === 'evaluation_completed')!.artifact.run);

    const mod = await import(pathToFileURL(file).href);
    const savedPath = join(dir, 'saved.json');
    (await mod.ownership.run({ local: true, progress: false })).save(savedPath);
    const saved = JSON.parse(readFileSync(savedPath, 'utf8'));

    assert.deepEqual(run.scorer_specs, saved.scorer_specs);
    assert.deepEqual(run.emitted_metrics, saved.emitted_metrics);
    assert.deepEqual(run.metadata, saved.metadata);
    assert.deepEqual(
      run.scorer_specs.map((s: any) => s.name),
      ['exact_match', 'grade', 'multi', 'silent', 'flaky', 'broken'],
    );
    const grade = run.scorer_specs.find((s: any) => s.name === 'grade');
    assert.deepEqual(
      {
        key: grade.key,
        version: grade.version,
        scorer_type: grade.scorer_type,
        value_type: grade.value_type,
        direction: grade.direction,
        threshold: grade.threshold,
        output_type: grade.output_type,
      },
      {
        key: 'grade',
        version: '1',
        scorer_type: 'code',
        value_type: 'numeric',
        direction: 'higher_is_better',
        threshold: 0.5,
        output_type: 'score',
      },
    );
    assert.equal(run.metadata.team, 'routing');
  });

  it('records the SDK that wrote the run', async () => {
    const { events, run } = await runLocally('ownership_eval.ts', OWNERSHIP_SRC);
    assert.equal(run.sdk_language, 'typescript');
    assert.equal(run.sdk_version, events.find((e) => e.type === 'hello')!.sdk_version);
    assert.match(run.sdk_version, /^\d+\.\d+\.\d+/);
  });

  it('records two scorers emitting one metric as it happened', async () => {
    const { run } = await runLocally('misowned_eval.ts', MISOWNED_SRC);
    assert.deepEqual(run.emitted_metrics, { lenient: ['lenient'], strict: ['lenient'] });
    assert.deepEqual(
      run.scorer_specs.map((s: any) => [s.name, s.threshold]),
      [
        ['lenient', 0.5],
        ['strict', 0.9],
      ],
    );
  });

  it('records an empty map when no scorer ran', async () => {
    const { run } = await runLocally('no_scorer_eval.ts', NO_SCORER_SRC);
    assert.equal(run.counts.task_errors, 2);
    assert.deepEqual(run.emitted_metrics, {});
    assert.deepEqual(
      run.scorer_specs.map((s: any) => s.name),
      ['exact_match'],
    );
  });

  it('a run file loads back and re-uploads with its policy, ownership and metadata', async () => {
    const { run, path } = await runLocally('ownership_eval.ts', OWNERSHIP_SRC);
    const loaded = EvalRunResult.load(path);
    assert.deepEqual(loaded.scorerSpecs, run.scorer_specs);
    assert.deepEqual(loaded.emittedMetrics, run.emitted_metrics);
    assert.deepEqual(loaded.metadata, run.metadata);

    const sink = new RecordingTransport();
    await loaded.upload(sink);
    assert.deepEqual(sink.scorerSpecs, run.scorer_specs);
    assert.deepEqual(sink.lastRunMetadata, run.metadata);
    assert.deepEqual(sink.lastEmittedMetrics, run.emitted_metrics);
  });

  for (const on of ['evaluation', 'scorer'] as const) {
    it(`keeps the run when the ${on}'s metadata holds a BigInt or a cycle`, async () => {
      const save = async (value: 'plain' | 'bigint' | 'cycle') => {
        const file = writeEvalFile(
          `unusual_${on}_${value}_eval.ts`,
          unusualMetadataEval(on, value),
        );
        const events = await collect([file], { out_dir: join(dir, value) });
        assert.deepEqual(lifecycle(events).slice(-2), ['evaluation_completed', 'suite_completed']);
        const done = only(events, 'evaluation_completed');
        assert.ok(existsSync(done.artifact.cases));
        return { done, run: readRun(done.artifact.run), cases: readCases(done.artifact.cases) };
      };
      const plain = await save('plain');
      for (const value of ['bigint', 'cycle'] as const) {
        const { done, run, cases } = await save(value);
        // Everything the CLI reads is what the same run without the BigInt or cycle records.
        assert.deepEqual(done.counts, plain.done.counts);
        assert.deepEqual(done.score_summary, plain.done.score_summary);
        assert.deepEqual(run.counts, plain.run.counts);
        assert.deepEqual(run.scores, plain.run.scores);
        assert.deepEqual(run.emitted_metrics, plain.run.emitted_metrics);
        assert.deepEqual(cases, plain.cases);
        // Only what JSON can't hold becomes a marker, as a case payload does: one key of the run's
        // metadata, which keeps the others (git and CI provenance too), or a scorer's metadata.
        const [spec] = run.scorer_specs;
        const odd = on === 'evaluation' ? run.metadata.odd : spec.metadata;
        assert.equal(odd.unserializable, true);
        assert.match(odd.reason, value === 'bigint' ? /BigInt/ : /circular/);
        if (on === 'evaluation') {
          assert.deepEqual({ ...run.metadata, odd: null }, { ...plain.run.metadata, odd: null });
          assert.deepEqual(run.scorer_specs, plain.run.scorer_specs);
        } else {
          assert.deepEqual(run.metadata, plain.run.metadata);
          assert.deepEqual(
            { ...spec, metadata: null },
            { ...plain.run.scorer_specs[0], metadata: null },
          );
        }
      }
    });
  }
});

// --- a scorer policy JSON can't hold ----------------------------------------------------------------

/** The run file of a run with one scorer spec, written as the runner writes it and read back. */
function writtenRun(init: {
  spec?: Record<string, unknown>;
  metadata?: Record<string, unknown>;
}): Record<string, any> {
  const result = makeRunResult(
    'r',
    [],
    { status: 'uploaded', dashboardUrl: null },
    {
      scorerSpecs: [{ name: 'judge', version: '1', ...init.spec } as ScorerSpec],
      metadata: init.metadata,
    },
  );
  const path = join(dir, 'written.json');
  writeArtifacts(result, path, join(dir, 'written.cases.jsonl'), {
    status: 'completed',
    runMode: 'full',
    isFinal: true,
    sampleCount: null,
    sampleSeed: null,
    candidateVersion: null,
  });
  return readRun(path);
}

const recorded = (field: string, value: unknown) =>
  writtenRun({ spec: { [field]: value } }).scorer_specs[0][field];

/** Whether the marker a gate refuses is anywhere in a recorded value. */
const hasMarker = (value: any): boolean =>
  typeof value === 'object' &&
  value !== null &&
  (value.unserializable === true || Object.values(value).some(hasMarker));

/** A message whose prompt JSON leaves out, with nothing on the object to say so. */
class PrivateMessage {
  role = 'system';
  #content: string;
  constructor(content: string) {
    this.#content = content;
  }
  render(): string {
    return this.#content;
  }
}
/** A message that says what it holds. */
class ShownMessage {
  #content: string;
  constructor(content: string) {
    this.#content = content;
  }
  toJSON(): unknown {
    return { role: 'system', content: this.#content };
  }
}

/** An object nested so that its innermost level points `up` levels above itself. */
function loop(up: number): Record<string, unknown> {
  const levels: Record<string, unknown>[] = [{}, {}, {}];
  levels[0].next = levels[1];
  levels[1].next = levels[2];
  levels[2].next = levels[3 - up];
  return levels[0];
}

describe("runner: a scorer policy JSON can't hold", () => {
  for (const odd of ['bigint', 'cycle'] as const) {
    it(`keeps the run, and shows a changed judge prompt beside a ${odd}`, async () => {
      const specs = async (prompt: string, value: 'plain' | typeof odd) => {
        const name = `judge_${prompt}_${value}_eval.ts`;
        const { events, run } = await runLocally(name, oddJudgeEval(value, prompt));
        assert.deepEqual(lifecycle(events).slice(-2), ['evaluation_completed', 'suite_completed']);
        assert.equal(run.counts.cases, 2);
        return run.scorer_specs[0];
      };
      const strict = await specs('strict', odd);
      assert.equal(strict.messages[0].content, 'strict');
      assert.deepEqual(await specs('strict', odd), strict);
      assert.notDeepEqual((await specs('lenient', odd)).messages, strict.messages);
      // Only the value JSON can't hold differs from the same judge without it.
      const { tag, self, ...system } = strict.messages[0];
      assert.deepEqual(
        odd === 'bigint' ? tag : self,
        odd === 'bigint' ? { $bigint: '1' } : { $cycle: 1 },
      );
      const plain = await specs('strict', 'plain');
      assert.deepEqual({ ...strict, messages: [system, strict.messages[1]] }, plain);
    });
  }

  it('never writes two different values of a policy field as the same one', () => {
    const at = (value: unknown) => [{ role: 'system', content: 'x', value }];
    const values: Record<string, unknown> = {
      'the number 1': at(1),
      'the string 1': at('1'),
      '1n': at(1n),
      '2n': at(2n),
      'a large BigInt': at(2n ** 70n),
      'the string 1n': at('1n'),
      null: at(null),
      'the string null': at('null'),
      NaN: at(NaN),
      'the string NaN': at('NaN'),
      Infinity: at(Infinity),
      '-Infinity': at(-Infinity),
      'an empty object': at({}),
      'an empty array': at([]),
      'a cycle to its parent': at(loop(1)),
      'a cycle two levels up': at(loop(2)),
      'a cycle three levels up': at(loop(3)),
      'the same levels with no cycle': at({ next: { next: {} } }),
    };
    const seen = new Map<string, string>();
    for (const [what, value] of Object.entries(values)) {
      const written = recorded('messages', value);
      assert.ok(!hasMarker(written), `${what} is shown, not marked`);
      assert.equal(written[0].content, 'x');
      const text = JSON.stringify(written);
      assert.equal(seen.get(text), undefined, `${what} reads as ${seen.get(text)}`);
      seen.set(text, what);
      assert.deepEqual(recorded('messages', value), written);
    }
  });

  it('marks what it cannot show where it stands, so a gate can refuse it', () => {
    const named = Object.assign(['x'], { tone: 'strict' });
    const hidden = Object.defineProperty({ role: 'system' }, 'content', { value: 'strict' });
    for (const [what, value] of Object.entries({
      'a function': () => 'strict',
      'a symbol': Symbol('strict'),
      'a Map': new Map([['tone', 'strict']]),
      'a Set': new Set(['strict']),
      'a RegExp': /strict/,
      'an Error': new Error('strict'),
      'a Promise': Promise.resolve('strict'),
      'a symbol key': { [Symbol('tone')]: 'strict' },
      'an array with a named property': named,
      'an array property named like an index': Object.assign(['x'], { '01': 'strict' }),
      'an array property past the last index': Object.assign(['x'], { '4294967295': 'strict' }),
      'a property that is not enumerable': hidden,
      'an inherited property': Object.create({ content: 'strict' }),
      'a class instance': new PrivateMessage('strict'),
      'an array of a class of its own': new (class Messages extends Array<string> {})(),
      'an object written like a BigInt': { $bigint: '1' },
    })) {
      const [first, second] = recorded('messages', [{ role: 'user', content: 'kept' }, value]);
      assert.deepEqual(first, { role: 'user', content: 'kept' }, what);
      assert.equal(second.unserializable, true, what);
      assert.match(second.reason, /JSON can't hold /, what);
    }
  });

  it('marks the whole field when reading it raises', () => {
    const raising = {
      'a getter': Object.defineProperty({}, 'content', {
        enumerable: true,
        get() {
          throw new Error('unreadable');
        },
      }),
      'a toJSON': {
        toJSON() {
          throw new Error('unreadable');
        },
      },
      'a toJSON that raises something unprintable': {
        toJSON() {
          throw Object.create(null);
        },
      },
      'a toJSON that never ends': {
        toJSON() {
          return { next: { toJSON: this.toJSON } };
        },
      },
    };
    for (const [what, value] of Object.entries(raising)) {
      const written = recorded('messages', [value]);
      assert.deepEqual(Object.keys(written), ['unserializable', 'reason'], what);
      assert.equal(written.unserializable, true, what);
    }
  });

  it('writes a policy JSON can hold as save() does', () => {
    const shared = { tone: 'plain' };
    const spec = {
      key: 'k',
      threshold: 0.5,
      direction: null,
      model: undefined,
      required_inputs: ['output'],
      messages: [
        new ShownMessage('é 🚚'),
        {
          role: 'user',
          content: '{{output}}',
          at: new Date(0),
          gone: undefined,
          a: shared,
          b: shared,
        },
        Object.assign(Object.create(null), {
          role: 'user',
          content: JSON.parse('{"__proto__":1}'),
        }),
        [1, [undefined, -0, 1e21]],
      ],
    };
    const [written] = writtenRun({ spec }).scorer_specs;
    assert.deepEqual(written, JSON.parse(JSON.stringify({ name: 'judge', version: '1', ...spec })));
  });

  it('encodes every field but metadata and description, which are marked whole', () => {
    const odd = () => ({ text: 'x', n: 1n });
    const fields = ['key', 'scorer_type', 'value_type', 'direction', 'threshold', 'output_type'];
    for (const field of [...fields, 'required_inputs', 'model', 'messages']) {
      assert.deepEqual(recorded(field, odd()), { text: 'x', n: { $bigint: '1' } }, field);
    }
    for (const field of ['metadata', 'description']) {
      assert.equal(recorded(field, odd()).unserializable, true, field);
    }
  });

  it('loads back a threshold that is not finite, so its verdicts stay the same', async () => {
    for (const threshold of [Infinity, -Infinity, NaN, 0.5, null]) {
      writtenRun({ spec: { threshold } });
      const loaded = EvalRunResult.load(join(dir, 'written.json'));
      assert.equal(loaded.scorerSpecs![0].threshold, threshold);
      const sink = new RecordingTransport();
      await loaded.upload(sink);
      assert.equal(sink.scorerSpecs![0].threshold, threshold);
    }
  });

  it("keeps each key of the run's metadata that JSON can hold", () => {
    const metadata: Record<string, unknown> = {
      git: { commit: 'abc' },
      ratio: 0.1,
      at: new Date(0),
      gone: undefined,
      call: () => 1,
      tokens: 10n,
      nan: NaN,
      raises: {
        toJSON() {
          throw Object.create(null);
        },
      },
    };
    metadata.self = metadata;
    const { tokens, self, raises, ...held } = writtenRun({ metadata }).metadata;
    const { tokens: _t, self: _s, raises: _r, ...holdable } = metadata;
    assert.deepEqual(held, JSON.parse(JSON.stringify(holdable)));
    for (const marker of [tokens, self, raises]) assert.equal(marker.unserializable, true);
  });
});
