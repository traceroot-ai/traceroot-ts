import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { build } from 'esbuild';

// The SDK is published unbundled. When a consumer bundles their app with node_modules
// included, the optional OpenInference instrumentations must stay runtime requires: the
// bundler must neither inline them nor chase their peers (@langchain/core, the Bedrock
// client), because a consumer who uses one provider does not have the others' peers.
describe('consumer bundling boundary', () => {
  it('leaves the optional instrumentations out of a consumer bundle', async () => {
    const result = await build({
      entryPoints: [path.join(process.cwd(), 'src', 'index.ts')],
      bundle: true,
      platform: 'node',
      format: 'cjs',
      write: false,
      metafile: true,
      logLevel: 'silent',
    });
    // metafile.inputs lists every module esbuild inlined into the bundle.
    const inlined = Object.keys(result.metafile.inputs);

    // Positive control: a statically imported dependency is inlined, so the bundle really
    // does include node_modules and the assertions below are meaningful.
    assert.ok(
      inlined.some((file) => file.includes('openinference-semantic-conventions')),
      'expected the statically imported semantic-conventions package to be bundled',
    );

    for (const provider of ['openai', 'anthropic', 'langchain', 'bedrock', 'typesafe']) {
      assert.ok(
        !inlined.some((file) => file.includes(`openinference-instrumentation-${provider}`)),
        `${provider} instrumentation was bundled`,
      );
    }
    assert.ok(
      !inlined.some((file) => file.includes('client-bedrock-runtime')),
      'the Bedrock client (a peer of an optional instrumentation) was bundled',
    );
  });
  // Cloudflare Workers runs the consumer bundle as an ES module, where __filename does not
  // exist. The banner gives the bundle a require (as workerd's nodejs_compat does) and
  // nothing else, so any module-level use of __filename fails this import.
  it('loads as an ES module bundle, where __filename is not defined', async () => {
    const result = await build({
      entryPoints: [path.join(process.cwd(), 'src', 'index.ts')],
      bundle: true,
      platform: 'node',
      format: 'esm',
      write: false,
      logLevel: 'silent',
      banner: {
        js: "import { createRequire as createBannerRequire } from 'node:module'; const require = createBannerRequire(import.meta.url);",
      },
    });
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'traceroot-esm-'));
    const file = path.join(dir, 'index.mjs');
    fs.writeFileSync(file, result.outputFiles[0].text);
    try {
      const mod = await import(pathToFileURL(file).href);
      assert.equal(typeof mod.TraceRoot.initialize, 'function');
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
