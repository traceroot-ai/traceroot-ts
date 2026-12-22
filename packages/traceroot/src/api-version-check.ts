// src/api-version-check.ts
import { readFileSync } from 'node:fs';
import { basename, join, resolve } from 'node:path';

let _hasWarned = false;

function apiVersionIn(nodeModules: string): string | undefined {
  try {
    const file = join(nodeModules, '@opentelemetry', 'api', 'package.json');
    return (JSON.parse(readFileSync(file, 'utf8')) as { version?: string }).version;
  } catch {
    return undefined;
  }
}

const minor = (version: string): number => Number(version.split('.')[1]);

/**
 * A package manager may install a second, older copy of @opentelemetry/api for this package when the project asks for
 * 1.10. The newer copy ignores a tracer registered through the older one, so spans made through it
 * are lost. Say so once.
 *
 * This only reads version numbers, from this package's own install folder. It must never load the
 * other copy or look in the current folder: a tool may be started inside an untrusted project.
 */
export function warnAboutNewerApi(ownPackage = resolve(__dirname, '..')): void {
  if (_hasWarned) return;
  const nodeModules = resolve(ownPackage, '..', '..');
  if (basename(nodeModules) !== 'node_modules') return;
  // npm nests the older API inside our package. pnpm links it beside our package in its
  // virtual store, with the application's API in the node_modules above .pnpm.
  const virtualStore = resolve(nodeModules, '..', '..');
  const projectModules =
    basename(virtualStore) === '.pnpm' ? resolve(virtualStore, '..') : nodeModules;
  if (basename(projectModules) !== 'node_modules') return;
  const ours = apiVersionIn(join(ownPackage, 'node_modules')) ?? apiVersionIn(nodeModules);
  const projects = apiVersionIn(projectModules);
  if (!ours || !projects || minor(projects) <= minor(ours)) return;
  _hasWarned = true;
  console.warn(
    `[traceroot] This project installs @opentelemetry/api ${projects}, but TraceRoot works with ${ours}. ` +
      "Spans made outside TraceRoot's own functions, for example by OpenAI or the AI SDK, will be " +
      `missing. With npm, run: npm install @opentelemetry/api@${ours} ` +
      '(npm only: with Yarn 1, pinning that version loses every span)',
  );
}
