// Local runs that record LLM usage: the recording provider is closed. A processor added to it while
// it is the global provider receives none of the run's spans, and no trace headers reach the model.
// Kept in its own file because a patched module stays patched for the whole process.

import { describe, it, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { createServer, type IncomingHttpHeaders } from 'node:http';
import type { AddressInfo } from 'node:net';
import { context, trace, type ProxyTracerProvider } from '@opentelemetry/api';
import type { BasicTracerProvider, ReadableSpan } from '@opentelemetry/sdk-trace-base';
import Anthropic from '@anthropic-ai/sdk';
import * as openai from 'openai';

import { evaluate, type EvalRunResult } from '../src/eval';
import { watchInstrumentations } from '../src/instrumentation';
import { TraceRoot, _resetForTesting } from '../src/traceroot';

/** A server on a free port that answers every request with `body`, and keeps the request headers. */
async function fakeServer(
  body: object,
): Promise<{ url: string; headers: IncomingHttpHeaders[]; close: () => Promise<void> }> {
  const headers: IncomingHttpHeaders[] = [];
  const server = createServer((req, res) => {
    headers.push(req.headers);
    req.resume();
    req.on('end', () => {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify(body));
    });
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  return {
    url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
    headers,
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
    name: 'capture-closed',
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

describe('a local run that records LLM usage', () => {
  it('gives a span processor added to the global provider during the run none of its spans', async () => {
    const server = await fakeServer({
      choices: [],
      usage: { prompt_tokens: 3, completion_tokens: 1 },
    });
    armLocalCapture({ openAI: openai });
    const client = new openai.OpenAI({
      apiKey: 'sk-fake',
      baseURL: `${server.url}/v1`,
      maxRetries: 0,
    });
    const received: string[] = [];

    const result = await runLocally(async () => {
      // What a library does when it attaches its exporter to whatever provider is global, lazily.
      const globalProvider = (
        trace.getTracerProvider() as ProxyTracerProvider
      ).getDelegate() as BasicTracerProvider;
      globalProvider.addSpanProcessor({
        onStart: () => {},
        onEnd: (span: ReadableSpan) => void received.push(span.name),
        forceFlush: async () => {},
        shutdown: async () => {},
      });
      await client.chat.completions.create({
        model: 'm',
        messages: [{ role: 'user', content: 'hi' }],
      });
    });
    await server.close();

    assert.equal(result.itemResults[0].usage?.task.llm_calls, 1, 'the call is still counted');
    assert.deepEqual(received, [], 'the added processor received none of the run');
  });

  it('adds no trace headers to its model requests', async () => {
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

    assert.equal(result.itemResults[0].usage?.task.llm_calls, 1, 'the call is still counted');
    assert.deepEqual(
      server.headers.map((h) => h['traceparent']),
      [undefined],
      'no traceparent reached the model server',
    );
  });
});
