// `evaluationKey`: the stable identity a run is grouped by, separate from its display name.
//
// The backend groups runs by evaluation_key and falls back to evaluation_name when the SDK sends
// none — which makes the display name the identity, so renaming an evaluation forks its history,
// and a TypeScript and a Python run of the SAME evaluation only group if their names match
// character for character. The SDK therefore always sends a key (defaulting to the name, so
// nothing changes for a caller who never sets one) and lets it be set explicitly. Same design as
// a scorer's `key`. Parity with traceroot-py/tests/eval/test_evaluation_key.py.
import { describe, it, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { Dataset, EvalRunResult, evaluate } from '../src/eval';
import type { ScorerContext } from '../src/eval';
import { PlatformTransport } from '../src/eval/platform';
import type { PlatformTransportOptions } from '../src/eval/platform';

type Call = { url: string; body: any };
let calls: Call[];
const realFetch = globalThis.fetch;

const echo = (x: unknown) => x;
const ok = (_ctx: ScorerContext) => 1;

beforeEach(() => {
  calls = [];
  process.env['TRACEROOT_ENABLED'] = 'false';
  globalThis.fetch = (async (url: string, init?: any) => {
    calls.push({ url: String(url), body: init?.body ? JSON.parse(init.body) : undefined });
    return new Response(JSON.stringify({ evaluation_run_id: 'run_1' }), { status: 200 });
  }) as any;
});

afterEach(() => {
  globalThis.fetch = realFetch;
  delete process.env['TRACEROOT_ENABLED'];
});

function transport(opts: PlatformTransportOptions = {}): PlatformTransport {
  return new PlatformTransport('ds_1', { apiKey: 'tr-x', baseUrl: 'https://h', ...opts });
}

function registerBody(): any {
  return calls.find((c) => c.url.endsWith('/evaluation-runs'))!.body;
}

function dataset(): Dataset {
  const d = new Dataset('d');
  d.upsert({ input: 1, id: 'c0', expected: 1 });
  d.datasetId = 'ds_1';
  d.datasetVersionId = 'dsv_1';
  return d;
}

describe('registration always carries a key', () => {
  it('defaults to the evaluation name', async () => {
    await transport().createRun('regression suite', 'd', null);
    assert.equal(registerBody().evaluation_key, 'regression suite');
    // The display name is still sent; the key is identity, the name is presentation.
    assert.equal(registerBody().evaluation_name, 'regression suite');
  });

  it('an explicit key overrides the name', async () => {
    await transport({ evaluationKey: 'checkout-flow' }).createRun(
      'Checkout Flow (nightly)',
      'd',
      null,
    );
    assert.equal(registerBody().evaluation_key, 'checkout-flow');
    assert.equal(registerBody().evaluation_name, 'Checkout Flow (nightly)');
  });

  it('sends the key verbatim for cross-language grouping', async () => {
    // The value on the wire is the key as written — no normalization, no language marker — so a
    // TypeScript and a Python run under the same key land in the same group.
    await transport({ evaluationKey: 'checkout-flow' }).createRun('ts runner', 'd', null);
    assert.equal(registerBody().evaluation_key, 'checkout-flow');
  });
});

describe('evaluate threads the key', () => {
  it('forwards an explicit key to registration', async () => {
    await evaluate({
      name: 'Nightly regression',
      dataset: dataset(),
      task: echo,
      scorers: [ok],
      transport: transport(),
      evaluationKey: 'nightly-regression',
    });
    assert.equal(registerBody().evaluation_key, 'nightly-regression');
  });

  it('without one, the name is the key', async () => {
    await evaluate({
      name: 'Nightly regression',
      dataset: dataset(),
      task: echo,
      scorers: [ok],
      transport: transport(),
    });
    assert.equal(registerBody().evaluation_key, 'Nightly regression');
  });

  it('a key set on the transport is not overwritten', async () => {
    await evaluate({
      name: 'n',
      dataset: dataset(),
      task: echo,
      scorers: [ok],
      transport: transport({ evaluationKey: 'from-the-transport' }),
      evaluationKey: 'from-the-call',
    });
    assert.equal(registerBody().evaluation_key, 'from-the-transport');
  });
});

describe('saved run re-upload preserves evaluationKey and environment', () => {
  const prevApiKey = process.env['TRACEROOT_API_KEY'];
  const prevHost = process.env['TRACEROOT_HOST_URL'];

  afterEach(() => {
    if (prevApiKey === undefined) delete process.env['TRACEROOT_API_KEY'];
    else process.env['TRACEROOT_API_KEY'] = prevApiKey;
    if (prevHost === undefined) delete process.env['TRACEROOT_HOST_URL'];
    else process.env['TRACEROOT_HOST_URL'] = prevHost;
  });

  it('save -> load -> upload preserves evaluationKey, environment, and client_run_id', async () => {
    process.env['TRACEROOT_API_KEY'] = 'tr-test';
    process.env['TRACEROOT_HOST_URL'] = 'https://h';
    const dir = mkdtempSync(join(tmpdir(), 'traceroot-reupload-'));
    try {
      const artifact = join(dir, 'run.json');
      const result = await evaluate({
        name: 'City lookup',
        dataset: dataset(),
        datasetId: 'ds_1',
        task: echo,
        scorers: [ok],
        evaluationKey: 'capitals-ci',
        environment: 'staging',
        progress: false,
      });
      result.save(artifact);
      await EvalRunResult.load(artifact).upload();

      const regs = calls.filter((c) => c.url.endsWith('/evaluation-runs')).map((c) => c.body);
      assert.equal(regs.length, 2);
      for (const reg of regs) {
        assert.equal(reg.evaluation_key, 'capitals-ci');
        assert.equal(reg.environment, 'staging');
      }
      assert.equal(regs[0].client_run_id, regs[1].client_run_id);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('local run save -> load -> upload preserves evaluationKey and environment', async () => {
    process.env['TRACEROOT_API_KEY'] = 'tr-test';
    process.env['TRACEROOT_HOST_URL'] = 'https://h';
    const dir = mkdtempSync(join(tmpdir(), 'traceroot-local-reupload-'));
    try {
      const artifact = join(dir, 'run.json');
      const result = await evaluate({
        name: 'City lookup',
        dataset: dataset(),
        datasetId: 'ds_1',
        task: echo,
        scorers: [ok],
        evaluationKey: 'capitals-ci',
        environment: 'staging',
        local: true,
        progress: false,
      });
      result.save(artifact);
      await EvalRunResult.load(artifact).upload();

      const regs = calls.filter((c) => c.url.endsWith('/evaluation-runs')).map((c) => c.body);
      assert.equal(regs.length, 1);
      assert.equal(regs[0].evaluation_key, 'capitals-ci');
      assert.equal(regs[0].environment, 'staging');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('re-upload with an explicit transport forwards key without overwriting caller key', async () => {
    const result = await evaluate({
      name: 'City lookup',
      dataset: dataset(),
      task: echo,
      scorers: [ok],
      evaluationKey: 'capitals-ci',
      environment: 'staging',
      local: true,
    });
    await result.upload(transport());
    assert.equal(registerBody().evaluation_key, 'capitals-ci');
    assert.equal(registerBody().environment, 'staging');

    calls = [];
    await result.upload(transport({ evaluationKey: 'override-key', environment: 'prod' }));
    assert.equal(registerBody().evaluation_key, 'override-key');
    assert.equal(registerBody().environment, 'prod');

    calls = [];
    await result.upload(transport({ environment: 'evaluation' }));
    assert.equal(registerBody().environment, 'evaluation');
  });

  it('evaluate forwards environment to a default-env explicit transport without overwriting explicit transport env', async () => {
    const defaultEnvTransport = transport();
    const res1 = await evaluate({
      name: 'City lookup',
      dataset: dataset(),
      task: echo,
      scorers: [ok],
      transport: defaultEnvTransport,
      environment: 'staging',
    });
    assert.equal(res1.environment, 'staging');
    assert.equal(registerBody().environment, 'staging');

    calls = [];
    const explicitEnvTransport = transport({ environment: 'prod' });
    const res2 = await evaluate({
      name: 'City lookup',
      dataset: dataset(),
      task: echo,
      scorers: [ok],
      transport: explicitEnvTransport,
      environment: 'staging',
    });
    assert.equal(res2.environment, 'prod');
    assert.equal(registerBody().environment, 'prod');
  });
});
