import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

function runScript(script: string) {
  const pkgDir = process.cwd();
  const tsxLoader = pathToFileURL(
    path.join(pkgDir, 'node_modules', 'tsx', 'dist', 'loader.mjs'),
  ).href;
  return spawnSync(process.execPath, ['--import', tsxLoader, '-e', script], {
    cwd: pkgDir,
    encoding: 'utf8',
  });
}

describe('wireInstrumentations() lazy loading', () => {
  it('does not load OpenAI package when only Anthropic is requested', () => {
    const result = runScript(`
      const Module = require('node:module');
      const orig = Module._load;
      Module._load = function(request, ...rest) {
        if (request === '@arizeai/openinference-instrumentation-openai')
          throw new Error('should not load openai instrumentation');
        if (request === '@arizeai/openinference-instrumentation-anthropic')
          return { AnthropicInstrumentation: class { manuallyInstrument() {} } };
        if (request === '@arizeai/openinference-instrumentation-langchain')
          throw new Error('should not load langchain instrumentation');
        if (request === '@arizeai/openinference-instrumentation-bedrock')
          throw new Error('should not load bedrock instrumentation');
        if (request === '@arizeai/openinference-instrumentation-typesafe')
          throw new Error('should not load typesafe instrumentation');
        return orig.apply(this, [request, ...rest]);
      };
      const { wireInstrumentations } = require('./src/instrumentation.ts');
      wireInstrumentations({ anthropic: { name: 'mock' } });
      console.log('OK');
    `);
    assert.equal(result.status, 0, result.stderr || result.stdout);
    assert.ok(result.stdout.includes('OK'));
  });

  it('auto-instrumentation path skips missing packages gracefully', () => {
    const result = runScript(`
      const Module = require('node:module');
      const orig = Module._load;
      const loaded = [];
      Module._load = function(request, ...rest) {
        if (request.startsWith('@arizeai/openinference-instrumentation-')) {
          throw new Error('MODULE_NOT_FOUND');
        }
        return orig.apply(this, [request, ...rest]);
      };
      const { wireInstrumentations } = require('./src/instrumentation.ts');
      wireInstrumentations(undefined);
      console.log('OK');
    `);
    assert.equal(result.status, 0, result.stderr || result.stdout);
    assert.ok(result.stdout.includes('OK'));
  });

  it('explicit-modules path throws when a requested package is missing', () => {
    const result = runScript(`
      const Module = require('node:module');
      const orig = Module._load;
      Module._load = function(request, ...rest) {
        if (request === '@arizeai/openinference-instrumentation-openai')
          throw new Error('MODULE_NOT_FOUND');
        return orig.apply(this, [request, ...rest]);
      };
      const { wireInstrumentations } = require('./src/instrumentation.ts');
      try {
        wireInstrumentations({ openAI: { name: 'mock' } });
        console.log('SHOULD_HAVE_THROWN');
      } catch (e) {
        console.log('THREW:' + e.message);
      }
    `);
    assert.equal(result.status, 0, result.stderr || result.stdout);
    assert.ok(result.stdout.includes('THREW:'));
    assert.ok(result.stdout.includes('Failed to load'));
  });

  it('claudeAgentSDK path does not go through OpenInference loader', () => {
    const result = runScript(`
      const Module = require('node:module');
      const orig = Module._load;
      Module._load = function(request, ...rest) {
        if (request.startsWith('@arizeai/openinference-instrumentation-'))
          throw new Error('should not load any openinference package');
        return orig.apply(this, [request, ...rest]);
      };
      const { wireInstrumentations } = require('./src/instrumentation.ts');
      wireInstrumentations({ claudeAgentSDK: { query: function() {} } });
      console.log('OK');
    `);
    assert.equal(result.status, 0, result.stderr || result.stdout);
    assert.ok(result.stdout.includes('OK'));
  });
});

// Cloudflare Workers: a bundled Worker cannot require an instrumentation by name at runtime,
// so the caller imports the class and passes it with the module ref.
describe('wireInstrumentations() with a passed-in instrumentation class', () => {
  const preamble = `
    const Module = require('node:module');
    const orig = Module._load;
    Module._load = function(request, ...rest) {
      if (request.startsWith('@arizeai/openinference-instrumentation-'))
        throw new Error('MODULE_NOT_FOUND');
      return orig.apply(this, [request, ...rest]);
    };
    class Fake {
      // Like InstrumentationBase: enable() runs in the constructor unless disabled.
      constructor(options) {
        Fake.options = options;
        this.config = options?.instrumentationConfig ?? {};
        if (this.config.enabled !== false) this.enable();
      }
      instrumentationName = 'fake';
      manuallyInstrument(mod) { console.log('PATCHED:' + mod.name); }
      setTracerProvider() {}
      setMeterProvider() {}
      getConfig() { return this.config; }
      enable() {}
      disable() {}
    }
    // On workerd, OpenInference classes extend the browser InstrumentationBase and have no
    // enable(); calling it is the crash the real runtime shows.
    const workerd = () => {
      Object.defineProperty(globalThis, 'navigator', {
        value: { userAgent: 'Cloudflare-Workers' }, configurable: true,
      });
      delete Fake.prototype.enable;
    };
    const { wireInstrumentations } = require('./src/instrumentation.ts');
  `;

  it('uses the passed class and patches the passed module without requiring the package', () => {
    const result = runScript(`${preamble}
      wireInstrumentations({ openAI: { module: { name: 'openai-mod' }, instrumentation: Fake } });
      console.log('OPTIONS:' + JSON.stringify(Fake.options));
    `);
    assert.equal(result.status, 0, result.stderr || result.stdout);
    assert.ok(result.stdout.includes('PATCHED:openai-mod'), result.stdout);
    assert.ok(result.stdout.includes('OPTIONS:undefined'), 'Node construction must not change');
  });

  it('constructs it disabled on workerd, where enabling in the constructor crashes', () => {
    const result = runScript(`${preamble}
      workerd();
      wireInstrumentations({ openAI: { module: { name: 'openai-mod' }, instrumentation: Fake } });
      console.log('ENABLED:' + Fake.options?.instrumentationConfig?.enabled);
    `);
    assert.equal(result.status, 0, result.stderr || result.stdout);
    assert.ok(result.stdout.includes('PATCHED:openai-mod'), result.stdout);
    assert.ok(result.stdout.includes('ENABLED:false'), result.stdout);
  });

  it('keeps the Anthropic fallback provider and the workerd config together', () => {
    const result = runScript(`${preamble}
      workerd();
      wireInstrumentations({ anthropic: { module: { name: 'anthropic-mod' }, instrumentation: Fake } });
      console.log('ENABLED:' + Fake.options?.instrumentationConfig?.enabled);
      console.log('PROVIDER:' + (Fake.options?.tracerProvider !== undefined));
    `);
    assert.equal(result.status, 0, result.stderr || result.stdout);
    assert.ok(result.stdout.includes('PATCHED:anthropic-mod'), result.stdout);
    assert.ok(result.stdout.includes('ENABLED:false'), result.stdout);
    assert.ok(result.stdout.includes('PROVIDER:true'), result.stdout);
  });

  it('tells a Workers user to pass the class when the package cannot load', () => {
    const result = runScript(`${preamble}
      workerd();
      try {
        wireInstrumentations({ anthropic: { name: 'anthropic-mod' } });
      } catch (e) {
        console.log('THREW:' + e.message);
      }
    `);
    assert.equal(result.status, 0, result.stderr || result.stdout);
    assert.ok(result.stdout.includes('THREW:'), result.stdout);
    assert.ok(result.stdout.includes('{ module, instrumentation }'), result.stdout);
  });

  // TypeSafeInstrumentation.manuallyInstrument calls this.isEnabled(), which only the Node
  // build of InstrumentationBase defines.
  it('rejects typeSafe on workerd with a clear error', () => {
    const result = runScript(`${preamble}
      workerd();
      try {
        wireInstrumentations({ typeSafe: { module: { name: 'ts-mod' }, instrumentation: Fake } });
        console.log('SHOULD_HAVE_THROWN');
      } catch (e) {
        console.log('THREW:' + e.message);
      }
    `);
    assert.equal(result.status, 0, result.stderr || result.stdout);
    assert.ok(
      result.stdout.includes('typeSafe is not supported on Cloudflare Workers'),
      result.stdout,
    );
    assert.ok(!result.stdout.includes('PATCHED'), result.stdout);
  });

  it('rejects an instrumentation that is not a class instead of patching nothing', () => {
    const result = runScript(`${preamble}
      try {
        wireInstrumentations({ openAI: { module: { name: 'openai-mod' }, instrumentation: undefined } });
        console.log('SHOULD_HAVE_THROWN');
      } catch (e) {
        console.log('THREW:' + e.message);
      }
    `);
    assert.equal(result.status, 0, result.stderr || result.stdout);
    assert.ok(
      result.stdout.includes('THREW:[traceroot] instrumentModules.openAI.instrumentation must be'),
      result.stdout,
    );
  });

  it('rejects an arrow function passed as the instrumentation', () => {
    const result = runScript(`${preamble}
      try {
        wireInstrumentations({ openAI: { module: { name: 'openai-mod' }, instrumentation: () => ({}) } });
        console.log('SHOULD_HAVE_THROWN');
      } catch (e) {
        console.log('THREW:' + e.message);
      }
    `);
    assert.equal(result.status, 0, result.stderr || result.stdout);
    assert.ok(
      result.stdout.includes('THREW:[traceroot] instrumentModules.openAI.instrumentation must be'),
      result.stdout,
    );
  });
});
