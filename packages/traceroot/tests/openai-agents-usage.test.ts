import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import path from 'node:path';
import { describe, it } from 'node:test';

const packageDir = path.resolve(__dirname, '..');
const fixture = path.join(__dirname, 'fixtures', 'openai-agents-usage.cjs');

type Usage = {
  name: string;
  prompt: number;
  completion: number;
  cacheRead: number | null;
  reasoning: number | null;
};

// One real @openai/agents run per fresh process; the fixture answers the OpenAI client in memory.
function run(
  api: 'responses' | 'chat',
  stream: boolean,
  streamUsage = true,
): { requests: number; usage: Usage[] } {
  const env = Object.fromEntries(
    Object.entries(process.env).filter(
      ([key]) => !/^(OPENAI_|TRACEROOT_|OTEL_|OPENINFERENCE_)/.test(key),
    ),
  );
  const result = spawnSync(
    process.execPath,
    ['--import', 'tsx', fixture, api, String(Number(stream)), String(Number(streamUsage))],
    { cwd: packageDir, env, encoding: 'utf8', timeout: 30_000 },
  );
  assert.equal(result.status, 0, result.stderr || result.stdout);
  return JSON.parse(result.stdout.trim().split('\n').at(-1) ?? '{}');
}

describe('OpenAI Agents runs record the model call usage', () => {
  for (const api of ['responses', 'chat'] as const) {
    for (const stream of [false, true]) {
      it(`${api}, stream=${stream}: one LLM span with the call's tokens`, () => {
        const { requests, usage } = run(api, stream);
        assert.equal(requests, 1);
        assert.equal(usage.length, 1);
        assert.equal(usage[0].prompt, 598);
        assert.equal(usage[0].completion, 53);
        // Without the cache read, all 598 input tokens are priced as new input.
        assert.equal(usage[0].cacheRead, 100);
        assert.equal(usage[0].reasoning, 20);
      });
    }
  }

  it('chat, stream without a usage chunk: no zero counts, so ingest estimates them', () => {
    const { requests, usage } = run('chat', true, false);
    assert.equal(requests, 1);
    assert.deepEqual(usage, []);
  });
});
