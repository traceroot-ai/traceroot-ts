import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { it } from 'node:test';
import { warnAboutNewerApi } from '../src/api-version-check';

it('checks the installed API versions in a pnpm virtual store and its project', (t) => {
  const folder = mkdtempSync(join(tmpdir(), 'traceroot-pnpm-'));
  t.after(() => rmSync(folder, { recursive: true, force: true }));
  const root = join(folder, 'node_modules');
  const virtualModules = join(root, '.pnpm', 'sdk', 'node_modules');
  const sdk = join(virtualModules, '@traceroot-ai', 'traceroot');
  const warn = t.mock.method(console, 'warn', () => {});
  const setVersion = (modules: string, version: string): void => {
    const api = join(modules, '@opentelemetry', 'api');
    mkdirSync(api, { recursive: true });
    writeFileSync(join(api, 'package.json'), JSON.stringify({ version }));
  };

  setVersion(virtualModules, '1.9.1');
  setVersion(root, '1.9.1');
  warnAboutNewerApi(sdk);
  assert.equal(warn.mock.callCount(), 0);

  setVersion(root, '1.10.0');
  warnAboutNewerApi(sdk);
  warnAboutNewerApi(sdk);
  assert.equal(warn.mock.callCount(), 1);
  const message = String(warn.mock.calls[0].arguments[0]);
  assert.match(message, /1\.10\.0.*1\.9\.1/);
  assert.match(message, /may be missing/);
});
