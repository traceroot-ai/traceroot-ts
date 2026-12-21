import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { gitContextFromFiles } from '../src/git_context';

function repoFor(url: string): string | undefined {
  const dir = mkdtempSync(join(tmpdir(), 'tr-git-'));
  try {
    mkdirSync(join(dir, '.git'));
    writeFileSync(join(dir, '.git', 'config'), `[remote "origin"]\n\turl = ${url}\n`);
    return gitContextFromFiles(dir).gitRepo;
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

for (const url of [
  'https://x-access-token:secret@github.com/owner/repo.git',
  'https://user@github.com/owner/repo',
  'https://github.com/owner/repo.git/',
  'git+ssh://git@github.com/owner/repo.git',
  'git+https://github.com/owner/repo.git',
]) {
  test(`reads owner/repo from ${url}`, () => assert.equal(repoFor(url), 'owner/repo'));
}

for (const url of [
  'https://example.com/@github.com/owner/repo',
  'https://example.com/https://user@github.com/owner/repo',
]) {
  test(`ignores github.com in another host's path: ${url}`, () =>
    assert.equal(repoFor(url), undefined));
}
