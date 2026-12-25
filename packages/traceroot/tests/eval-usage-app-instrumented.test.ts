// Local runs of an app with OpenTelemetry of its own: what it set up, before TraceRoot.initialize()
// or after, must not see the run's LLM calls, and usage TraceRoot can't count is "not captured",
// never zero.
// Kept in its own file because a patched module stays patched for the whole process.

import { describe, it, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { AsyncLocalStorage } from 'node:async_hooks';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import {
  context,
  ROOT_CONTEXT,
  trace,
  type Context,
  type ContextManager,
} from '@opentelemetry/api';
import {
  BasicTracerProvider,
  type ReadableSpan,
  type SpanProcessor,
} from '@opentelemetry/sdk-trace-base';
import Anthropic from '@anthropic-ai/sdk';
import { AnthropicInstrumentation } from '@arizeai/openinference-instrumentation-anthropic';
import { OpenAIInstrumentation } from '@arizeai/openinference-instrumentation-openai';
import * as openai from 'openai';

import { evaluate, type EvalRunResult } from '../src/eval';
import { watchInstrumentations } from '../src/instrumentation';
import { TraceRoot, _resetForTesting } from '../src/traceroot';

const STUB_INTEGRATION = { openaiAgents: { setTraceProcessors: () => {} } };

/** The app's own provider, never the global one, with the names of the spans it would export. */
function appProvider(): { provider: BasicTracerProvider; exported: string[] } {
  const exported: string[] = [];
  const spy: SpanProcessor = {
    onStart: () => {},
    onEnd: (span: ReadableSpan) => void exported.push(span.name),
    forceFlush: async () => {},
    shutdown: async () => {},
  };
  const provider = new BasicTracerProvider();
  provider.addSpanProcessor(spy);
  return { provider, exported };
}

/** A context manager as an app registers one, on Node's async storage. */
class AppContextManager implements ContextManager {
  private readonly storage = new AsyncLocalStorage<Context>();
  active(): Context {
    return this.storage.getStore() ?? ROOT_CONTEXT;
  }
  with<A extends unknown[], F extends (...args: A) => ReturnType<F>>(
    active: Context,
    fn: F,
    thisArg?: ThisParameterType<F>,
    ...args: A
  ): ReturnType<F> {
    return this.storage.run(active, () => fn.call(thisArg as ThisParameterType<F>, ...args));
  }
  bind<T>(_active: Context, target: T): T {
    return target;
  }
  enable(): this {
    return this;
  }
  disable(): this {
    return this;
  }
}

/** A server on a free port that answers every request with `body`. */
async function fakeServer(body: object): Promise<{ url: string; close: () => Promise<void> }> {
  const server = createServer((_req, res) => {
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify(body));
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  return {
    url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
    close: async () => {
      server.closeAllConnections();
      await new Promise((r) => server.close(r));
    },
  };
}

function armLocalCapture(instrumentModules: Record<string, unknown>): void {
  process.env['TRACEROOT_ENABLED'] = 'false';
  TraceRoot._armUsageCapture();
  TraceRoot.initialize({ instrumentModules });
}

function runLocally(task: () => Promise<unknown>): Promise<EvalRunResult> {
  return evaluate({
    name: 'app-instrumented',
    local: true,
    dataset: [{ id: 'x', input: 1 }],
    task,
    scorers: [() => 1],
  });
}

watchInstrumentations(); // as the runner does before it imports the eval modules

beforeEach(() => {
  _resetForTesting();
  delete process.env['TRACEROOT_API_KEY'];
});
afterEach(() => {
  delete process.env['TRACEROOT_ENABLED'];
  _resetForTesting();
  trace.disable();
  context.disable();
});

describe('a local run of an app with its own OpenTelemetry', () => {
  for (const order of ['before', 'after']) {
    it(`keeps the app's provider suppressed when it set up tracing ${order} initialize()`, async () => {
      const { provider, exported } = appProvider();
      const setUpTracing = (): void => {
        trace.setGlobalTracerProvider(provider);
        context.setGlobalContextManager(new AppContextManager());
      };
      if (order === 'before') setUpTracing();
      armLocalCapture(STUB_INTEGRATION);
      if (order === 'after') setUpTracing();

      const result = await runLocally(async () => {
        provider.getTracer('app').startSpan('private').end();
        trace.getTracer('app').startSpan('global').end();
      });

      assert.equal(result.itemResults[0].usage, null);
      assert.deepEqual(exported, [], 'the app exported nothing from the local run');
      trace.getTracer('app').startSpan('after the run').end();
      assert.deepEqual(exported, ['after the run'], "the app's own tracing still works");
    });

    it(`keeps a provider registered ${order} initialize() suppressed without a context manager`, async () => {
      const { provider, exported } = appProvider();
      if (order === 'before') trace.setGlobalTracerProvider(provider);
      armLocalCapture(STUB_INTEGRATION);
      if (order === 'after') trace.setGlobalTracerProvider(provider);

      const result = await runLocally(async () => {
        trace.getTracer('app').startSpan('global').end();
      });

      assert.equal(result.itemResults[0].usage, null);
      assert.deepEqual(exported, []);
    });
  }

  for (const setup of ['a provider and a context manager', 'only a provider']) {
    it(`leaves the app's tracing on when shutdown() ends a local run of an app with ${setup}`, async () => {
      const { provider, exported } = appProvider();
      trace.setGlobalTracerProvider(provider);
      if (setup !== 'only a provider') context.setGlobalContextManager(new AppContextManager());
      armLocalCapture(STUB_INTEGRATION);

      await runLocally(async () => {});
      await TraceRoot.shutdown();

      trace.getTracer('app').startSpan('after shutdown').end();
      assert.deepEqual(exported, ['after shutdown'], "the app's own tracing still works");
    });
  }

  it("sends none of the SDK's own integration spans to a provider the app registers", async () => {
    const { provider, exported } = appProvider();
    let processors: Array<Record<string, (trace: object) => Promise<void>>> = [];
    armLocalCapture({ openaiAgents: { setTraceProcessors: (p: never) => (processors = p) } });
    trace.setGlobalTracerProvider(provider);

    // Outside any run, where nothing is suppressed.
    await processors[0].onTraceStart({ traceId: 't', name: 'workflow' });
    await processors[0].onTraceEnd({ traceId: 't', name: 'workflow' });

    assert.deepEqual(exported, []);
  });

  it('is null, not zero, when the app instrumented the library first for a provider of its own', async () => {
    const server = await fakeServer({
      choices: [],
      usage: { prompt_tokens: 3, completion_tokens: 1 },
    });
    const { provider, exported } = appProvider();
    const own = new OpenAIInstrumentation();
    own.setTracerProvider(provider);
    own.manuallyInstrument(openai.OpenAI);
    armLocalCapture({ openAI: openai });
    const client = new openai.OpenAI({
      apiKey: 'sk-fake',
      baseURL: `${server.url}/v1`,
      maxRetries: 0,
    });

    const result = await runLocally(() =>
      client.chat.completions.create({ model: 'm', messages: [{ role: 'user', content: 'hi' }] }),
    );
    await server.close();

    assert.equal(result.itemResults[0].error, null);
    assert.equal(result.itemResults[0].usage, null);
    assert.deepEqual(exported, [], 'the app exported nothing from the local run');
  });

  it('counts the calls when the app instrumented the library first for the global provider', async () => {
    const server = await fakeServer({
      id: 'msg',
      type: 'message',
      role: 'assistant',
      model: 'm',
      content: [{ type: 'text', text: 'hi' }],
      stop_reason: 'end_turn',
      stop_sequence: null,
      usage: { input_tokens: 3, output_tokens: 1 },
    });
    new AnthropicInstrumentation().manuallyInstrument(Anthropic as never);
    armLocalCapture({ anthropic: Anthropic });
    const client = new Anthropic({ apiKey: 'k', baseURL: server.url, maxRetries: 0 });

    const result = await runLocally(() =>
      client.messages.create({
        model: 'm',
        max_tokens: 1,
        messages: [{ role: 'user', content: 'hi' }],
      }),
    );
    await server.close();

    assert.equal(result.itemResults[0].error, null);
    assert.equal(result.itemResults[0].usage?.task.llm_calls, 1);
    assert.equal(result.itemResults[0].usage?.task.input_tokens, 3);
  });
});
