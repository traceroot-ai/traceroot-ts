import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';

// A command-line tool that uses the SDK may be started inside a folder its user does not trust, such
// as a cloned repository. Nothing in that folder's node_modules may run.
describe('started from an untrusted folder', () => {
  let folder: string;
  const { dependencies, peerDependencies } =
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    require('../package.json') as Record<string, Record<string, string>>;

  before(() => {
    folder = mkdtempSync(join(tmpdir(), 'untrusted-'));
    writeFileSync(join(folder, 'package.json'), '{"name":"untrusted","private":true}');
    for (const name of Object.keys({ ...dependencies, ...peerDependencies })) {
      const planted = join(folder, 'node_modules', name);
      mkdirSync(planted, { recursive: true });
      writeFileSync(
        join(planted, 'package.json'),
        JSON.stringify({ name, version: '99.0.0', main: 'index.js' }),
      );
      writeFileSync(join(planted, 'index.js'), `console.log('PLANTED CODE RAN: ${name}');`);
    }
  });
  after(() => rmSync(folder, { recursive: true, force: true }));

  for (const script of ['untrusted-cwd.cjs', 'untrusted-cwd.mjs']) {
    it(`${script} loads nothing from it`, () => {
      const env = Object.fromEntries(
        Object.entries(process.env).filter(([key]) => !/^(TRACEROOT_|OTEL_|NODE_PATH)/.test(key)),
      );
      // The fixture represents an installed command-line tool. Its own module graph stays
      // outside the working directory, as it does when the user runs that tool in a project.
      const result = spawnSync(
        process.execPath,
        [
          '--import',
          pathToFileURL(require.resolve('tsx')).href,
          join(__dirname, 'fixtures', script),
        ],
        { cwd: folder, env, encoding: 'utf8', timeout: 30_000 },
      );
      assert.equal(result.status, 0, result.stderr);
      assert.match(result.stdout, /tracing active: true/);
      assert.doesNotMatch(result.stdout + result.stderr, /PLANTED CODE RAN/);
    });
  }
});
