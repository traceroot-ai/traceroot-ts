/* global require, process, console */
/* eslint-disable @typescript-eslint/no-require-imports */
// Fresh-process fixture: one Bedrock call that reads and writes the prompt cache, against a local
// server. Bedrock's inputTokens leave out cached tokens, so the whole prompt is 498 + 150 + 50.
const http = require('node:http');
const { OTLPTraceExporter } = require('@opentelemetry/exporter-trace-otlp-proto');
const captured = [];
OTLPTraceExporter.prototype.export = function (spans, done) {
  captured.push(...spans);
  done({ code: 0 });
};
const [api = 'converse'] = process.argv.slice(2);
const usage = {
  inputTokens: 498,
  outputTokens: 53,
  totalTokens: 751,
  cacheReadInputTokens: 150,
  cacheWriteInputTokens: 50,
};
// InvokeModel with a Claude body reports Anthropic's usage, also net of cache.
const claudeBody = {
  id: 'msg_offline',
  type: 'message',
  role: 'assistant',
  model: 'claude-sonnet-4-6',
  content: [{ type: 'text', text: 'hi' }],
  stop_reason: 'end_turn',
  usage: {
    input_tokens: 498,
    output_tokens: 53,
    cache_read_input_tokens: 150,
    cache_creation_input_tokens: 50,
  },
};
const server = http.createServer((req, res) => {
  req.resume();
  req.on('end', () => {
    const body = req.url.endsWith('/converse')
      ? {
          output: { message: { role: 'assistant', content: [{ text: 'hi' }] } },
          stopReason: 'end_turn',
          usage,
          metrics: { latencyMs: 1 },
        }
      : claudeBody;
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify(body));
  });
});
server.listen(0, '127.0.0.1', async () => {
  const runtime = require('@aws-sdk/client-bedrock-runtime');
  const { TraceRoot } = require('../../src/traceroot.ts');
  TraceRoot.initialize({
    apiKey: 'offline-placeholder',
    baseUrl: 'http://offline.invalid',
    gitRepo: 'offline/mock',
    gitRef: 'offline',
    disableBatch: true,
    instrumentModules: { bedrock: runtime },
  });
  // The client defaults to HTTP/2 for this service; the local server speaks HTTP/1.1.
  const { NodeHttpHandler } = require(
    require.resolve('@smithy/node-http-handler', {
      paths: [require.resolve('@aws-sdk/client-bedrock-runtime')],
    }),
  );
  const client = new runtime.BedrockRuntimeClient({
    requestHandler: new NodeHttpHandler(),
    region: 'us-east-1',
    endpoint: `http://127.0.0.1:${server.address().port}`,
    credentials: { accessKeyId: 'offline', secretAccessKey: 'offline' },
  });
  if (api === 'converse') {
    await client.send(
      new runtime.ConverseCommand({
        modelId: 'anthropic.claude-sonnet-4-6',
        messages: [{ role: 'user', content: [{ text: 'hi' }] }],
      }),
    );
  } else {
    await client.send(
      new runtime.InvokeModelCommand({
        modelId: 'anthropic.claude-sonnet-4-6',
        contentType: 'application/json',
        body: JSON.stringify({
          anthropic_version: 'bedrock-2023-05-31',
          max_tokens: 10,
          messages: [{ role: 'user', content: 'hi' }],
        }),
      }),
    );
  }
  await TraceRoot.flush();
  server.close();
  const spans = captured
    .filter((span) => span.attributes['llm.token_count.prompt'] !== undefined)
    .map((span) => ({
      scope: span.instrumentationLibrary.name,
      prompt: span.attributes['llm.token_count.prompt'],
      cacheRead: span.attributes['llm.token_count.prompt_details.cache_read'],
      cacheWrite: span.attributes['llm.token_count.prompt_details.cache_write'],
    }));
  console.log(JSON.stringify({ spans }));
});
