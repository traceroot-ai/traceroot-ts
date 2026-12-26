// The registration request carries the number of cases the run will score, not the size of
// the whole dataset. Parity with traceroot-py tests/eval/test_case_count.py: a run with
// `select`, inline cases, a reused transport, a saved run uploaded later, and a cancelled
// run uploaded later all declare the planned count.
import { describe, it, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { Dataset, Emitter, EvalRunResult, FakeTransport, evaluate, runSuite } from '../src/eval';
import type { ScorerContext } from '../src/eval';
import { PlatformTransport } from '../src/eval/platform';

type Call = { url: string; body: any };
let calls: Call[];
const realFetch = globalThis.fetch;

const echo = (x: unknown) => x;
const ok = (_ctx: ScorerContext) => 1;

beforeEach(() => {
  calls = [];
  process.env['TRACEROOT_ENABLED'] = 'false';
  globalThis.fetch = (async (url: string, init?: any) => {
    calls.push({ url: String(url), body: init?.body ? JSON.parse(init.body) : undefined });
    if (String(url).endsWith('/evaluation-runs'))
      return new Response(JSON.stringify({ evaluation_run_id: 'run_1' }), { status: 200 });
    return new Response(JSON.stringify({}), { status: 200 });
  }) as any;
});

afterEach(() => {
  globalThis.fetch = realFetch;
  delete process.env['TRACEROOT_ENABLED'];
  delete process.env['TRACEROOT_API_KEY'];
  delete process.env['TRACEROOT_HOST_URL'];
});

function transport(opts: Record<string, unknown> = {}): PlatformTransport {
  return new PlatformTransport('ds_1', { apiKey: 'tr-x', baseUrl: 'https://h', ...opts });
}

function registrations(): any[] {
  return calls.filter((c) => c.url.endsWith('/evaluation-runs')).map((c) => c.body);
}

function dataset(n: number): Dataset {
  const d = new Dataset('d');
  for (let i = 0; i < n; i++) d.upsert({ input: i, id: `c${i}`, expected: i });
  d.datasetId = 'ds_1';
  d.datasetVersionId = 'dsv_1';
  return d;
}

describe('registration declares the planned case count', () => {
  it('full run sends the dataset size', async () => {
    await evaluate({
      name: 'suite',
      dataset: dataset(3),
      task: echo,
      scorers: [ok],
      transport: transport(),
    });
    assert.equal(registrations()[0].case_count, 3);
  });

  it('run with select sends the selected count', async () => {
    await evaluate({
      name: 'suite',
      dataset: dataset(3),
      task: echo,
      scorers: [ok],
      transport: transport(),
      select: (c) => c.id !== 'c1',
    });
    assert.equal(registrations()[0].case_count, 2);
  });

  it('inline cases send their own count', async () => {
    await evaluate({
      name: 'suite',
      dataset: [
        { input: 1, id: 'a' },
        { input: 2, id: 'b' },
      ],
      task: echo,
      scorers: [ok],
      transport: transport(),
    });
    assert.equal(registrations()[0].case_count, 2);
  });

  it('a reused transport sends each run its own count', async () => {
    const t = transport();
    const d = dataset(5);
    await evaluate({
      name: 'suite',
      dataset: d,
      task: echo,
      scorers: [ok],
      transport: t,
      select: (c) => c.id === 'c0',
    });
    await evaluate({ name: 'suite', dataset: d, task: echo, scorers: [ok], transport: t });
    assert.deepEqual(
      registrations().map((b) => b.case_count),
      [1, 5],
    );
  });

  it('a saved run uploaded later sends the count it ran with', async () => {
    const run = await evaluate({
      name: 'suite',
      dataset: dataset(3),
      task: echo,
      scorers: [ok],
      transport: new FakeTransport(),
      select: (c) => c.id !== 'c0',
    });
    assert.equal('caseCount' in new FakeTransport(), false);
    const dir = mkdtempSync(join(tmpdir(), 'case-count-'));
    const path = join(dir, 'run.json');
    run.save(path);
    process.env['TRACEROOT_API_KEY'] = 'tr-x';
    process.env['TRACEROOT_HOST_URL'] = 'https://h';
    await EvalRunResult.load(path).upload();
    assert.equal(registrations()[0].case_count, 2);
  });

  it('reused transport on saved runs and a run without a dataset', async () => {
    const subset = await evaluate({
      name: 'suite',
      dataset: dataset(3),
      task: echo,
      scorers: [ok],
      transport: new FakeTransport(),
      select: (c) => c.id !== 'c0',
    });
    const full = await evaluate({
      name: 'suite',
      dataset: dataset(3),
      task: echo,
      scorers: [ok],
      transport: new FakeTransport(),
    });
    const dir = mkdtempSync(join(tmpdir(), 'case-count-'));
    const t = transport();
    for (const [name, run] of [
      ['subset', subset],
      ['full', full],
    ] as const) {
      const path = join(dir, `${name}.json`);
      run.save(path);
      await EvalRunResult.load(path).upload(t);
    }
    assert.deepEqual(
      registrations().map((b) => b.case_count),
      [2, 3],
    );
    const withoutDataset = EvalRunResult.fromJSON({ ...full.toJSON(), dataset: null });
    await withoutDataset.upload(t);
    assert.equal('case_count' in registrations()[2], false);
  });

  it('a cancelled run uploaded later keeps its planned selection size', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'case-count-'));
    const evalDir = join(__dirname, '..', 'src', 'eval').replace(/\\/g, '/');
    const evalFile = join(dir, 'cancel_eval.ts');
    writeFileSync(
      evalFile,
      `import { Dataset, Evaluation } from '${evalDir}';
       const ds = new Dataset('d');
       for (const id of ['a', 'b', 'c']) ds.add({ id }, { id, expected: id });
       function task(x: any) { return x.id; }
       function ok() { return 1; }
       export const e = new Evaluation({
         name: 'cancel-count',
         dataset: ds,
         task,
         scorers: [ok],
         select: (c: any) => c.id !== 'c',
       });`,
    );
    const controller = new AbortController();
    controller.abort();
    const events: Record<string, any>[] = [];
    await runSuite(
      [evalFile],
      { reporting: false, out_dir: dir },
      new Emitter((ln) => events.push(JSON.parse(ln))),
      controller.signal,
    );
    const completed = events.find((e) => e.type === 'evaluation_completed');
    assert.ok(completed?.artifact, 'no saved run');
    const saved = EvalRunResult.load(completed.artifact.run);
    assert.equal(saved.caseCount, 0);
    assert.equal(saved.dataset?.caseCount, 2);
    await saved.upload(transport());
    assert.equal(registrations()[0].case_count, 2);
  });
});
