/* global require, process, console, Response */
/* eslint-disable @typescript-eslint/no-require-imports */
// Fresh-process fixture: one @openai/agents run, every request and exported span in memory.
const net = require('node:net');
const { OTLPTraceExporter } = require('@opentelemetry/exporter-trace-otlp-proto');
net.Socket.prototype.connect = function () {
  throw new Error('Unexpected network access');
};
const captured = [];
OTLPTraceExporter.prototype.export = function (spans, done) {
  captured.push(...spans);
  done({ code: 0 });
};
// streamUsage = '0': an OpenAI-compatible server that sends no usage chunk in a stream.
const [api = 'responses', stream = '0', streamUsage = '1'] = process.argv.slice(2);

// 598 input tokens, 100 of them read from the cache; 53 output tokens, 20 of them reasoning.
const responsesUsage = {
  input_tokens: 598,
  input_tokens_details: { cached_tokens: 100 },
  output_tokens: 53,
  output_tokens_details: { reasoning_tokens: 20 },
  total_tokens: 651,
};
const chatUsage = {
  prompt_tokens: 598,
  prompt_tokens_details: { cached_tokens: 100 },
  completion_tokens: 53,
  completion_tokens_details: { reasoning_tokens: 20 },
  total_tokens: 651,
};
const response = {
  id: 'resp_offline',
  object: 'response',
  created_at: 0,
  status: 'completed',
  model: 'gpt-5.5',
  output: [
    {
      id: 'msg_offline',
      type: 'message',
      role: 'assistant',
      status: 'completed',
      content: [{ type: 'output_text', text: 'offline mock', annotations: [] }],
    },
  ],
  usage: responsesUsage,
  parallel_tool_calls: true,
  tool_choice: 'auto',
  tools: [],
};
const completion = {
  id: 'chatcmpl-offline',
  object: 'chat.completion',
  created: 0,
  model: 'gpt-5.5',
  choices: [
    {
      index: 0,
      message: { role: 'assistant', content: 'offline mock' },
      finish_reason: 'stop',
    },
  ],
  usage: chatUsage,
};

function sse(events) {
  return events.map((e) => `data: ${JSON.stringify(e)}\n\n`).join('') + 'data: [DONE]\n\n';
}

function reply(request) {
  if (api === 'responses') {
    if (!request.stream) return Response.json(response);
    const events = [
      {
        type: 'response.created',
        sequence_number: 0,
        response: { ...response, status: 'in_progress', output: [], usage: null },
      },
      {
        type: 'response.output_text.delta',
        sequence_number: 1,
        item_id: 'msg_offline',
        output_index: 0,
        content_index: 0,
        delta: 'offline mock',
      },
      { type: 'response.completed', sequence_number: 2, response },
    ];
    return new Response(sse(events), { headers: { 'content-type': 'text/event-stream' } });
  }
  if (!request.stream) return Response.json(completion);
  const chunk = {
    id: 'chatcmpl-offline',
    object: 'chat.completion.chunk',
    created: 0,
    model: 'gpt-5.5',
  };
  const events = [
    { ...chunk, choices: [{ index: 0, delta: { role: 'assistant', content: 'offline mock' } }] },
    { ...chunk, choices: [{ index: 0, delta: {}, finish_reason: 'stop' }] },
    ...(streamUsage === '1' ? [{ ...chunk, choices: [], usage: chatUsage }] : []),
  ];
  return new Response(sse(events), { headers: { 'content-type': 'text/event-stream' } });
}

(async () => {
  const { TraceRoot } = require('../../src/traceroot.ts');
  const agents = require('@openai/agents');
  const OpenAI = require('openai').default ?? require('openai');
  TraceRoot.initialize({
    apiKey: 'offline-placeholder',
    baseUrl: 'http://offline.invalid',
    gitRepo: 'offline/mock',
    gitRef: 'offline',
    disableBatch: true,
    instrumentModules: { openaiAgents: agents },
  });
  let requests = 0;
  const client = new OpenAI({
    apiKey: 'offline-placeholder',
    maxRetries: 0,
    fetch: async (_url, init) => {
      requests++;
      return reply(JSON.parse(init.body));
    },
  });
  agents.setDefaultOpenAIClient(client);
  agents.setOpenAIAPI(api === 'responses' ? 'responses' : 'chat_completions');
  agents.setTracingExportApiKey?.('offline-placeholder');
  const agent = new agents.Agent({ name: 'offline', instructions: 'be brief', model: 'gpt-5.5' });
  if (stream === '1') {
    const result = await agents.run(agent, 'hi', { stream: true });
    for await (const _event of result) void _event;
    await result.completed;
  } else {
    await agents.run(agent, 'hi');
  }
  await agents.getGlobalTraceProvider?.().forceFlush?.();
  await TraceRoot.flush();
  const usage = captured
    .filter((s) => s.attributes['llm.token_count.prompt'] !== undefined)
    .map((s) => ({
      name: s.name,
      prompt: s.attributes['llm.token_count.prompt'],
      completion: s.attributes['llm.token_count.completion'],
      cacheRead: s.attributes['llm.token_count.prompt_details.cache_read'] ?? null,
      reasoning: s.attributes['llm.token_count.completion_details.reasoning'] ?? null,
    }));
  console.log(JSON.stringify({ requests, usage }));
  await TraceRoot.shutdown();
})().catch((error) => {
  console.error(error);
  process.exit(1);
});
