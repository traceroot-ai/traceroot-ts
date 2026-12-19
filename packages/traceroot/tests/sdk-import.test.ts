import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';

// The main entry of @arizeai/openinference-vercel loads @opentelemetry/sdk-trace-base without
// declaring it, so importing the SDK failed wherever that package was out of its reach. It is within
// reach in this repo, so check that the SDK never loads that entry.
describe('loading the SDK', () => {
  const sdk = join(__dirname, '..', 'src', 'index.ts');
  const scripts = {
    require: `require(${JSON.stringify(sdk)}); report();`,
    import: `import(${JSON.stringify(pathToFileURL(sdk).href)}).then(report);`,
  };

  for (const [how, script] of Object.entries(scripts)) {
    it(`with ${how} does not load the main entry of openinference-vercel`, () => {
      const result = spawnSync(
        process.execPath,
        [
          '--import',
          pathToFileURL(require.resolve('tsx')).href,
          '--eval',
          `const report = () => console.log(Object.keys(require.cache).join('\\n')); ${script}`,
        ],
        { encoding: 'utf8', timeout: 30_000 },
      );
      assert.equal(result.status, 0, result.stderr);
      const loaded = result.stdout.split('\n');
      // The SDK does use ./utils, so this shows that the list is complete enough to trust.
      assert.ok(loaded.includes(require.resolve('@arizeai/openinference-vercel/utils')));
      assert.ok(!loaded.includes(require.resolve('@arizeai/openinference-vercel')));
    });
  }
});
