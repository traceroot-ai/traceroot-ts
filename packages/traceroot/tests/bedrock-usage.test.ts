import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import path from 'node:path';
import { describe, it } from 'node:test';

const packageDir = path.resolve(__dirname, '..');
const fixture = path.join(__dirname, 'fixtures', 'bedrock-usage.cjs');

function run(api: string) {
  const env = Object.fromEntries(
    Object.entries(process.env).filter(
      ([key]) => !/^(AWS_|TRACEROOT_|OTEL_|OPENINFERENCE_)/.test(key),
    ),
  );
  const result = spawnSync(process.execPath, ['--import', 'tsx', fixture, api], {
    cwd: packageDir,
    env,
    encoding: 'utf8',
    timeout: 30_000,
  });
  assert.equal(result.status, 0, result.stderr || result.stdout);
  const lines = result.stdout.trim().split('\n');
  return JSON.parse(lines[lines.length - 1]).spans;
}

// Bedrock reports input net of cache: 498 uncached, 150 read from and 50 written to the cache.
// Ingest reads llm.token_count.prompt as the whole prompt and subtracts the cache from it, so a
// prompt count that leaves out the cache prices the call low.
describe('Bedrock prompt token counts include the prompt cache', () => {
  for (const api of ['converse', 'invoke-model']) {
    it(api, () => {
      assert.deepEqual(run(api), [
        {
          scope: '@arizeai/openinference-instrumentation-bedrock',
          prompt: 698,
          cacheRead: 150,
          cacheWrite: 50,
        },
      ]);
    });
  }
});
