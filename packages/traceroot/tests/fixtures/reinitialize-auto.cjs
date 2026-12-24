/* global require, process, console, Response */
/* eslint-disable @typescript-eslint/no-require-imports */
// Fresh-process fixture for tests/reinitialize.test.ts. initialize() runs with no instrumentModules
// and openai and LangChain are required only after it, so the require hook patches them. Then
// shutdown() and initialize() again. Prints the span names each provider's exporter received.
const net = require('node:net');
const { trace } = require('@opentelemetry/api');
net.Socket.prototype.connect = function () {
  throw new Error('Unexpected network access');
};
const { TraceRoot } = require('../../src/traceroot.ts');
const { TraceRootSpanProcessor } = require('../../src/processor.ts');

const options = {
  apiKey: 'test-key',
  baseUrl: 'http://127.0.0.1:9',
  disableBatch: true,
  gitRepo: 'offline/mock',
  gitRef: 'offline',
};
const received = { gen1: [], gen2: [] };
function recordExports(gen) {
  const processor = trace
    .getTracerProvider()
    .getDelegate()
    ._registeredSpanProcessors.find((p) => p instanceof TraceRootSpanProcessor);
  processor.inner._exporter.export = (spans, done) => {
    received[gen].push(...spans.map((s) => s.name));
    done({ code: 0 });
  };
}

(async () => {
  TraceRoot.initialize(options);
  recordExports('gen1');
  const { OpenAI } = require('openai');
  const { RunnableLambda } = require('@langchain/core/runnables');
  const client = new OpenAI({
    apiKey: 'sk-test',
    baseURL: 'http://127.0.0.1:9/v1',
    maxRetries: 0,
    fetch: async () =>
      new Response(
        JSON.stringify({
          id: 'chatcmpl-test',
          object: 'chat.completion',
          created: 0,
          model: 'test-model',
          choices: [
            { index: 0, message: { role: 'assistant', content: 'ok' }, finish_reason: 'stop' },
          ],
          usage: { prompt_tokens: 11, completion_tokens: 3, total_tokens: 14 },
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      ),
  });
  const work = async (n) => {
    await client.chat.completions.create({
      model: 'test-model',
      messages: [{ role: 'user', content: 'hi' }],
    });
    await RunnableLambda.from((x) => x)
      .withConfig({ runName: `chain-${n}` })
      .invoke(n);
  };

  await work(1);
  await TraceRoot.shutdown();
  TraceRoot.initialize(options);
  recordExports('gen2');
  await work(2);
  await TraceRoot.flush();
  console.log(JSON.stringify(received));
  await TraceRoot.shutdown();
})().catch((e) => {
  console.error(e);
  process.exitCode = 1;
});
