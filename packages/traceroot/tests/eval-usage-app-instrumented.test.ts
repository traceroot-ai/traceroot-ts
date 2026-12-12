// Local runs of an app with OpenTelemetry of its own: what it set up before TraceRoot.initialize()
// must not see the run's LLM calls, and usage TraceRoot can't count is "not captured", never zero.
// Kept in its own file because a patched module stays patched for the whole process.

import { describe, it, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { AsyncLocalStorage } from 'node:async_hooks';
import { createServer, type Server } from 'node:http';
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
import { OpenAIInstrumentation } from '@arizeai/openinference-instrumentation-openai';
import * as openai from 'openai';

import { evaluate, type EvalRunResult } from '../src/eval';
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
  it("keeps the app's provider suppressed when the app registered a context manager", async () => {
    context.setGlobalContextManager(new AppContextManager());
    const { provider, exported } = appProvider();
    armLocalCapture(STUB_INTEGRATION);

    const result = await runLocally(async () => {
      provider.getTracer('app').startSpan('private').end();
    });

    assert.equal(result.itemResults[0].usage, null);
    assert.deepEqual(exported, [], 'the app exported nothing from the local run');
  });

  it('is null, not zero, when the app instrumented the library first', async () => {
    const server: Server = createServer((_req, res) => {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ choices: [], usage: { prompt_tokens: 3, completion_tokens: 1 } }));
    });
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
    const { provider } = appProvider();
    const own = new OpenAIInstrumentation();
    own.setTracerProvider(provider);
    own.manuallyInstrument(openai.OpenAI);
    armLocalCapture({ openAI: openai });
    const client = new openai.OpenAI({
      apiKey: 'sk-fake',
      baseURL: `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1`,
      maxRetries: 0,
    });

    const result = await runLocally(() =>
      client.chat.completions.create({ model: 'm', messages: [{ role: 'user', content: 'hi' }] }),
    );
    server.closeAllConnections();
    await new Promise((r) => server.close(r));

    assert.equal(result.itemResults[0].error, null);
    assert.equal(result.itemResults[0].usage, null);
  });
});
