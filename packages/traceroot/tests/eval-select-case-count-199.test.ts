import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Emitter, runSuite } from '../src/eval/runner';

describe('evaluation_started dataset.case_count (#199)', () => {
  const evalSource = `
import { Evaluation } from ${JSON.stringify(path.resolve(__dirname, '../src/eval/evaluation'))};
export default new Evaluation({
  name: 'select-count-test',
  dataset: [
    { id: 'c1', input: 'alpha', expected_output: 'ALPHA' },
    { id: 'c2', input: 'beta', expected_output: 'BETA' },
    { id: 'c3', input: 'gamma', expected_output: 'GAMMA' },
    { id: 'c4', input: 'delta', expected_output: 'DELTA' },
    { id: 'c5', input: 'epsilon', expected_output: 'EPSILON' },
  ],
  select: (c) => ['beta', 'delta'].includes(String(c.input)),
  task: (input) => String(input).toUpperCase(),
  scorers: [({ output, expected_output }: { output: unknown; expected_output?: unknown }) => ({ name: 'exact', score: output === expected_output ? 1 : 0 })],
});
`;

  it('matches case_completed count when evaluation.select filters cases', async () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), 'tr-eval-199-'));
    const evalFile = path.join(dir, 'ev.ts');
    writeFileSync(evalFile, evalSource);
    try {
      const events: Array<{ type: string; dataset?: { case_count?: number } }> = [];
      await runSuite(
        [evalFile],
        { reporting: false },
        new Emitter((ln) => events.push(JSON.parse(ln))),
      );
      const started = events.find((e) => e.type === 'evaluation_started');
      const completed = events.filter((e) => e.type === 'case_completed');
      assert.ok(started);
      assert.equal(started.dataset?.case_count, 2);
      assert.equal(started.dataset?.case_count, completed.length);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('counts selected inline cases after assigning the same ids as the evaluation engine', async () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), 'tr-eval-199-inline-'));
    const evalFile = path.join(dir, 'ev.ts');
    writeFileSync(
      evalFile,
      `
import { Evaluation } from ${JSON.stringify(path.resolve(__dirname, '../src/eval/evaluation'))};
export default new Evaluation({
  name: 'inline-select-count-test',
  dataset: [
    { input: 'first', expected_output: 'FIRST' },
    { input: 'second', expected_output: 'SECOND' },
    { input: 'third', expected_output: 'THIRD' },
  ],
  select: (c) => c.id === 'case-1',
  task: (input) => String(input).toUpperCase(),
  scorers: [({ output, expected_output }: { output: unknown; expected_output?: unknown }) => ({ name: 'exact', score: output === expected_output ? 1 : 0 })],
});
`,
    );
    try {
      const events: Array<{ type: string; dataset?: { case_count?: number } }> = [];
      await runSuite(
        [evalFile],
        { reporting: false },
        new Emitter((ln) => events.push(JSON.parse(ln))),
      );
      const started = events.find((e) => e.type === 'evaluation_started');
      const completed = events.filter((e) => e.type === 'case_completed');
      assert.ok(started);
      assert.equal(started.dataset?.case_count, 1);
      assert.equal(started.dataset?.case_count, completed.length);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('matches case_completed count when both select and sample are used', async () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), 'tr-eval-199-sample-'));
    const evalFile = path.join(dir, 'ev.ts');
    writeFileSync(evalFile, evalSource);
    try {
      const events: Array<{ type: string; dataset?: { case_count?: number } }> = [];
      await runSuite(
        [evalFile],
        { reporting: false, sample: 3, seed: 42 },
        new Emitter((ln) => events.push(JSON.parse(ln))),
      );
      const started = events.find((e) => e.type === 'evaluation_started');
      const completed = events.filter((e) => e.type === 'case_completed');
      assert.ok(started);
      assert.equal(started.dataset?.case_count, completed.length);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
