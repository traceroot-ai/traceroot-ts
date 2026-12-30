// shutdown() followed by another initialize(), as in a serverless handler that awaits shutdown() in
// `finally`: on the next warm invocation the SDK starts again, explicitly or from observe(). The
// LLM calls made after that restart must reach the new provider's exporter. Each provider's OTLP
// exporter is swapped for a recorder and every client answers in process, so nothing leaves the
// process.

import { after, afterEach, before, describe, it, mock } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createRequire } from 'node:module';
import path from 'node:path';
import { ExportResultCode, type ExportResult } from '@opentelemetry/core';
import { OTLPTraceExporter } from '@opentelemetry/exporter-trace-otlp-proto';
import type { ReadableSpan } from '@opentelemetry/sdk-trace-base';
import OpenAI from 'openai';
import Anthropic from '@anthropic-ai/sdk';
import * as anthropicSDK from '@anthropic-ai/sdk';

import { TraceRoot, _resetForTesting } from '../src/traceroot';
import { observe } from '../src/observe';
import { llmJudge, _setJudgeProviderImport } from '../src/eval/scorers';
import type { ScorerContext } from '../src/eval/types';

const OPTIONS = {
  apiKey: 'test-key',
  baseUrl: 'http://127.0.0.1:9',
  disableBatch: true,
  gitRepo: 'offline/mock',
  gitRef: 'offline',
};

const exported: { gen: string; name: string }[] = [];

// Each exporter records under the generation current when it first exports. A shut-down provider
// drops its spans before they reach its exporter, so after recordExports(gen) only the provider
// the latest initialize() registered can add spans under `gen`.
let currentGen = '';
const exporterGen = new WeakMap<object, string>();

/** Record what the OTLP exporters receive from now on under `gen`. */
function recordExports(gen: string): void {
  currentGen = gen;
}

// Every provider's OTLP exporter records what it receives instead of sending it. TRACEROOT_ENABLED
// is forced on for the file: every initialize() here reads it, explicit or started by observe().
let savedEnabled: string | undefined;
before(() => {
  savedEnabled = process.env['TRACEROOT_ENABLED'];
  process.env['TRACEROOT_ENABLED'] = 'true';
  mock.method(
    OTLPTraceExporter.prototype,
    'export',
    function (this: object, spans: ReadableSpan[], done: (r: ExportResult) => void) {
      if (!exporterGen.has(this)) exporterGen.set(this, currentGen);
      const gen = exporterGen.get(this) ?? currentGen;
      for (const span of spans) exported.push({ gen, name: span.name });
      done({ code: ExportResultCode.SUCCESS });
    },
  );
});
after(() => {
  mock.restoreAll();
  if (savedEnabled === undefined) delete process.env['TRACEROOT_ENABLED'];
  else process.env['TRACEROOT_ENABLED'] = savedEnabled;
});

/** The span names recorded under `gen`, sorted. */
const received = (gen: string): string[] =>
  exported
    .filter((s) => s.gen === gen)
    .map((s) => s.name)
    .sort();

const respond = (body: unknown) => async (): Promise<Response> =>
  new Response(JSON.stringify(body), {
    status: 200,
    headers: { 'content-type': 'application/json' },
  });

const completion = (content: string) => ({
  id: 'chatcmpl-test',
  object: 'chat.completion',
  created: 0,
  model: 'test-model',
  choices: [{ index: 0, message: { role: 'assistant', content }, finish_reason: 'stop' }],
  usage: { prompt_tokens: 11, completion_tokens: 3, total_tokens: 14 },
});

const openai = new OpenAI({
  apiKey: 'sk-test',
  baseURL: 'http://127.0.0.1:9/v1',
  maxRetries: 0,
  fetch: respond(completion('ok')),
});
const chat = () =>
  openai.chat.completions.create({
    model: 'test-model',
    messages: [{ role: 'user', content: 'hi' }],
  });

/** A Bedrock client module whose send() answers in process. A new class on every call, so each
 *  test starts from one no instrumentation has patched. */
function bedrockModule() {
  class BedrockRuntimeClient {
    async send(_command: unknown) {
      return {
        output: { message: { role: 'assistant', content: [{ text: 'ok' }] } },
        usage: { inputTokens: 11, outputTokens: 3, totalTokens: 14 },
        stopReason: 'end_turn',
      };
    }
  }
  return { BedrockRuntimeClient };
}

// The command class the instrumentation checks with instanceof, from its own copy of the SDK.
const { ConverseCommand } = createRequire(
  require.resolve('@arizeai/openinference-instrumentation-bedrock'),
)('@aws-sdk/client-bedrock-runtime');
const converseWith = (Client: ReturnType<typeof bedrockModule>['BedrockRuntimeClient']) =>
  new Client().send(
    new ConverseCommand({
      modelId: 'anthropic.claude-3-haiku',
      messages: [{ role: 'user', content: [{ text: 'hi' }] }],
    }),
  );

type Wrapped = { __original?: Wrapped };
/** How many instrumentation wrappers sit around a method. */
const wrappers = (method: unknown): number => {
  let count = 0;
  for (let fn = method as Wrapped; fn.__original; fn = fn.__original) count++;
  return count;
};

afterEach(async () => {
  await TraceRoot.shutdown();
  _resetForTesting();
  exported.length = 0;
  currentGen = '';
});

describe('LLM calls after shutdown() and a second initialize()', () => {
  it('reach the new exporter when instrumentModules passes the module', async () => {
    const options = { ...OPTIONS, instrumentModules: { openAI: OpenAI } };
    TraceRoot.initialize(options);
    recordExports('gen1');
    await observe({ name: 'handler-1' }, chat);
    await TraceRoot.shutdown();

    TraceRoot.initialize(options);
    recordExports('gen2');
    await observe({ name: 'handler-2' }, chat);
    await TraceRoot.flush();

    assert.deepEqual(received('gen1'), ['OpenAI Chat Completions', 'handler-1']);
    assert.deepEqual(received('gen2'), ['OpenAI Chat Completions', 'handler-2']);
  });

  it('reach the new exporter when observe() starts the SDK again', async () => {
    // With TRACEROOT_API_KEY set, observe() starts a stopped SDK itself: a warm invocation does not
    // run the module top again.
    const env = [
      'TRACEROOT_API_KEY',
      'TRACEROOT_HOST_URL',
      'TRACEROOT_GIT_REPO',
      'TRACEROOT_GIT_REF',
    ];
    const saved = env.map((name) => process.env[name]);
    Object.assign(process.env, {
      TRACEROOT_API_KEY: 'test-key',
      TRACEROOT_HOST_URL: 'http://127.0.0.1:9',
      TRACEROOT_GIT_REPO: 'offline/mock',
      TRACEROOT_GIT_REF: 'offline',
    });
    try {
      TraceRoot.initialize({ instrumentModules: { openAI: OpenAI } });
      recordExports('gen1');
      await observe({ name: 'handler-1' }, chat);
      await TraceRoot.shutdown();

      await observe({ name: 'handler-2' }, async () => {
        recordExports('gen2');
        return chat();
      });
      await TraceRoot.flush();

      assert.deepEqual(received('gen2'), ['OpenAI Chat Completions', 'handler-2']);
    } finally {
      env.forEach((name, i) => {
        if (saved[i] === undefined) delete process.env[name];
        else process.env[name] = saved[i];
      });
    }
  });

  it('reach the new exporter through the Anthropic instrumentation', async () => {
    const anthropic = new Anthropic({
      apiKey: 'offline-placeholder',
      maxRetries: 0,
      fetch: respond({
        id: 'msg_test',
        type: 'message',
        role: 'assistant',
        model: 'claude-sonnet-4-6',
        content: [{ type: 'text', text: 'ok' }],
        stop_reason: 'end_turn',
        stop_sequence: null,
        usage: { input_tokens: 11, output_tokens: 3 },
      }),
    });
    const message = () =>
      anthropic.messages.create({
        model: 'claude-sonnet-4-6',
        max_tokens: 10,
        messages: [{ role: 'user', content: 'hi' }],
      });
    const options = { ...OPTIONS, instrumentModules: { anthropic: anthropicSDK } };
    TraceRoot.initialize(options);
    recordExports('gen1');
    await observe({ name: 'handler-1' }, message);
    await TraceRoot.shutdown();

    TraceRoot.initialize(options);
    recordExports('gen2');
    await observe({ name: 'handler-2' }, message);
    await TraceRoot.flush();

    assert.deepEqual(received('gen1'), ['Anthropic Messages', 'handler-1']);
    assert.deepEqual(received('gen2'), ['Anthropic Messages', 'handler-2']);
  });

  it('reach the new exporter when the require hook patched the module', () => {
    // A fresh process: openai and LangChain are first required after an initialize() with no
    // instrumentModules, so the require hook is what patches them. A third initialize() with
    // instrumentModules: {} takes the wrappers off, and a fourth with none puts them back once.
    const env = Object.fromEntries(
      Object.entries(process.env).filter(
        ([key]) => !/^(TRACEROOT_|OTEL_|OPENINFERENCE_)/.test(key),
      ),
    );
    const result = spawnSync(
      process.execPath,
      ['--import', 'tsx', path.join(__dirname, 'fixtures', 'reinitialize-auto.cjs')],
      { cwd: path.resolve(__dirname, '..'), env, encoding: 'utf8', timeout: 30_000 },
    );
    assert.equal(result.status, 0, result.stderr || result.stdout);
    const names = JSON.parse(result.stdout.trim().split('\n').at(-1) ?? '{}');
    assert.deepEqual(names.gen1.sort(), ['OpenAI Chat Completions', 'chain-1']);
    assert.deepEqual(names.gen2.sort(), ['OpenAI Chat Completions', 'chain-2']);
    assert.deepEqual(names.gen3, []);
    assert.deepEqual(names.gen4.sort(), ['OpenAI Chat Completions', 'chain-4']);
    assert.deepEqual(names.wrappers, { gen3: 0, gen4: 1 });
  });

  it('do not wrap a module passed again a second time', async () => {
    // The Bedrock instrumentation has no patch-once guard, and a handler that calls initialize()
    // on every invocation passes a new `{ BedrockRuntimeClient }` object each time. Patching it
    // again would add a second wrapper around send(), and each call would export two LLM spans.
    const { BedrockRuntimeClient } = bedrockModule();
    const converse = () => converseWith(BedrockRuntimeClient);
    const initialize = () =>
      TraceRoot.initialize({
        ...OPTIONS,
        instrumentModules: { bedrock: { BedrockRuntimeClient } },
      });
    initialize();
    recordExports('gen1');
    await observe({ name: 'handler-1' }, converse);
    await TraceRoot.shutdown();

    initialize();
    recordExports('gen2');
    await observe({ name: 'handler-2' }, converse);
    await TraceRoot.flush();

    assert.equal(wrappers(BedrockRuntimeClient.prototype.send), 1);
    assert.deepEqual(received('gen1'), ['bedrock.converse', 'handler-1']);
    assert.deepEqual(received('gen2'), ['bedrock.converse', 'handler-2']);
  });

  it('come unwrapped when the next initialize() omits the integration', async () => {
    // A process-lifetime instrumentation must not keep its wrappers on a module a later
    // initialize() leaves out: they would keep starting spans on the provider it last wrote to.
    // When a later initialize() passes the module again, it is wrapped once, Bedrock included.
    const { BedrockRuntimeClient } = bedrockModule();
    const work = async () => {
      await chat();
      await converseWith(BedrockRuntimeClient);
    };
    const depths = () => [
      wrappers(OpenAI.Chat.Completions.prototype.create),
      wrappers(BedrockRuntimeClient.prototype.send),
    ];
    const both = () =>
      TraceRoot.initialize({
        ...OPTIONS,
        instrumentModules: { openAI: OpenAI, bedrock: { BedrockRuntimeClient } },
      });
    both();
    recordExports('gen1');
    await observe({ name: 'handler-1' }, work);
    await TraceRoot.shutdown();

    TraceRoot.initialize({ ...OPTIONS, instrumentModules: {} });
    recordExports('gen2');
    assert.deepEqual(depths(), [0, 0]);
    await observe({ name: 'handler-2' }, work);
    await TraceRoot.shutdown();

    both();
    recordExports('gen3');
    await observe({ name: 'handler-3' }, work);
    await TraceRoot.flush();

    assert.deepEqual(depths(), [1, 1]);
    assert.deepEqual(received('gen1'), [
      'OpenAI Chat Completions',
      'bedrock.converse',
      'handler-1',
    ]);
    assert.deepEqual(received('gen2'), ['handler-2']);
    assert.deepEqual(received('gen3'), [
      'OpenAI Chat Completions',
      'bedrock.converse',
      'handler-3',
    ]);
  });

  describe('llmJudge', () => {
    const ctx = { input: 'q', output: 'a', expected: null } as unknown as ScorerContext;

    afterEach(() => _setJudgeProviderImport(null));

    // The judge's default dispatch builds this client: the patched OpenAI client, offline.
    class JudgeOpenAI extends OpenAI {
      constructor() {
        super({
          apiKey: 'sk-test',
          baseURL: 'http://127.0.0.1:9/v1',
          maxRetries: 0,
          fetch: respond(completion('0.9')),
        });
      }
    }

    it('leaves the call to the re-wired integration, which reaches the new exporter', async () => {
      _setJudgeProviderImport(async () => ({ default: JudgeOpenAI }));
      const judge = llmJudge({ name: 'quality', model: 'gpt-4.1-mini', rubric: 'Grade 0 to 1.' });
      const options = { ...OPTIONS, instrumentModules: { openAI: OpenAI } };
      TraceRoot.initialize(options);
      await TraceRoot.shutdown();

      TraceRoot.initialize(options);
      recordExports('gen2');
      await observe({ name: 'handler-2' }, () => judge(ctx));
      await TraceRoot.flush();

      assert.deepEqual(received('gen2'), ['OpenAI Chat Completions', 'handler-2']);
    });

    it('traces the call itself once the new initialize() no longer wires the integration', async () => {
      _setJudgeProviderImport(async () => ({ default: JudgeOpenAI }));
      const judge = llmJudge({ name: 'quality', model: 'gpt-4.1-mini', rubric: 'Grade 0 to 1.' });
      TraceRoot.initialize({ ...OPTIONS, instrumentModules: { openAI: OpenAI } });
      await TraceRoot.shutdown();

      TraceRoot.initialize({ ...OPTIONS, instrumentModules: {} });
      recordExports('gen2');
      await observe({ name: 'handler-2' }, () => judge(ctx));
      await TraceRoot.flush();

      assert.deepEqual(received('gen2'), ['handler-2', 'llm_judge:quality']);
    });
  });
});
