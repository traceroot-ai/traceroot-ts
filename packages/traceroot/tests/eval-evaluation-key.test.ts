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

import { Dataset, EvalRunResult, evaluate } from '../src/eval';
import type { ScorerContext } from '../src/eval';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { rmSync } from 'node:fs';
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

// Regression (traceroot-ai/traceroot#3656): a run saved and re-uploaded through
// `EvalRunResult.load(...).upload()` re-registered under the display name and the default
// environment instead of the identity it ran under. The platform resolves `evaluation_key`
// before looking up `client_run_id` within that evaluation, so the retry landed in a
// different evaluation history under the same idempotency key.
describe('re-upload keeps the identity', () => {
  it('sends the original key, environment, and run id', async () => {
    const result = await evaluate({
      name: 'City lookup',
      dataset: dataset(),
      task: echo,
      scorers: [ok],
      // An explicit transport's own environment is what registration sends (the engine has no
      // environment seam onto a caller transport); 'staging' stands in for the environment the
      // auto-built transport would get from evaluate({ environment: 'staging' }).
      transport: transport({ environment: 'staging' }),
      evaluationKey: 'capitals-ci',
    });
    calls.length = 0; // the re-registration below is the request under test

    // upload() builds its own PlatformTransport, which needs credentials; the stubbed fetch
    // answers every request regardless of host.
    process.env['TRACEROOT_API_KEY'] = 'tr-x';
    const artifact = join(tmpdir(), `run-${result.localRunId}.json`);
    result.save(artifact);
    try {
      await EvalRunResult.load(artifact).upload();
    } finally {
      rmSync(artifact, { force: true });
      delete process.env['TRACEROOT_API_KEY'];
    }

    const body = registerBody();
    assert.equal(body.evaluation_key, 'capitals-ci');
    assert.equal(body.environment, 'staging');
    assert.equal(body.client_run_id, result.localRunId);
  });

  it('without a key still falls back to the name', async () => {
    // A run with no explicit key keeps the pre-existing grouping: name as key, the 'evaluation'
    // environment — identical wire values on registration and re-upload.
    const result = await evaluate({
      name: 'City lookup',
      dataset: dataset(),
      task: echo,
      scorers: [ok],
      transport: transport(),
    });
    calls.length = 0;

    process.env['TRACEROOT_API_KEY'] = 'tr-x';
    const artifact = join(tmpdir(), `run-${result.localRunId}.json`);
    result.save(artifact);
    try {
      await EvalRunResult.load(artifact).upload();
    } finally {
      rmSync(artifact, { force: true });
      delete process.env['TRACEROOT_API_KEY'];
    }

    const body = registerBody();
    assert.equal(body.evaluation_key, 'City lookup');
    assert.equal(body.environment, 'evaluation');
    assert.equal(body.client_run_id, result.localRunId);
  });

  it('copies the retained identity onto an explicit transport that left it unset', async () => {
    // upload(transport) must give a caller-supplied transport the same retained identity the
    // auto-built one gets — the scorerSpecs seam already works this way.
    const result = await evaluate({
      name: 'City lookup',
      dataset: dataset(),
      task: echo,
      scorers: [ok],
      transport: transport({ environment: 'staging' }),
      evaluationKey: 'capitals-ci',
    });
    calls.length = 0;

    await result.upload(transport());

    const body = registerBody();
    assert.equal(body.evaluation_key, 'capitals-ci');
    assert.equal(body.environment, 'staging');
  });

  it('identity set on an explicit transport wins over the retained one', async () => {
    const result = await evaluate({
      name: 'City lookup',
      dataset: dataset(),
      task: echo,
      scorers: [ok],
      transport: transport({ environment: 'staging' }),
      evaluationKey: 'capitals-ci',
    });
    calls.length = 0;

    await result.upload(transport({ evaluationKey: 'caller-key', environment: 'prod' }));

    const body = registerBody();
    assert.equal(body.evaluation_key, 'caller-key');
    assert.equal(body.environment, 'prod');
  });
});
