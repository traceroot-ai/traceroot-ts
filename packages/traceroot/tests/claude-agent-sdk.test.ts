import { afterEach, beforeEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { context, propagation, trace } from '@opentelemetry/api';
import { InMemorySpanExporter, SimpleSpanProcessor } from '@opentelemetry/sdk-trace-base';
import type { SpanProcessor } from '@opentelemetry/sdk-trace-base';
import { NodeTracerProvider } from '@opentelemetry/sdk-trace-node';
import { wireClaudeAgentSDKInstrumentation } from '../src/claude-agent-sdk';
import { setIntegrationProvider } from '../src/integration-tracer';

type HookInput = Record<string, unknown>;
type HookCallback = (input: HookInput, toolUseId?: string) => Promise<Record<string, unknown>>;
type QueryParams = {
  prompt?: string;
  options?: {
    model?: string;
    hooks?: Record<string, Array<{ hooks: HookCallback[] }>>;
  };
};

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function spanDurationMs(span: { duration: [number, number] }): number {
  return span.duration[0] * 1000 + span.duration[1] / 1_000_000;
}

function spanStartMs(span: { startTime: [number, number] }): number {
  return span.startTime[0] * 1000 + span.startTime[1] / 1_000_000;
}

function spanEndMs(span: { duration: [number, number]; startTime: [number, number] }): number {
  return spanStartMs(span) + spanDurationMs(span);
}

async function runHooks(params: QueryParams, event: string, input: HookInput, toolUseId: string) {
  const matchers = params.options?.hooks?.[event] ?? [];
  for (const matcher of matchers) {
    for (const hook of matcher.hooks) {
      await hook({ ...input, hook_event_name: event, tool_use_id: toolUseId }, toolUseId);
    }
  }
}

async function exhaustQuery(
  sdk: { query(params: QueryParams): AsyncIterable<unknown> },
  params: QueryParams = { prompt: 'test prompt', options: { model: 'claude-opus-4-7' } },
): Promise<void> {
  for await (const _message of sdk.query(params)) {
    // Exhaust the stream.
  }
}

describe('Claude Agent SDK instrumentation', () => {
  let exporter: InMemorySpanExporter;
  let provider: NodeTracerProvider;

  function registerProvider(...extraProcessors: SpanProcessor[]): void {
    provider = new NodeTracerProvider({
      spanProcessors: [new SimpleSpanProcessor(exporter), ...extraProcessors],
    });
    provider.register();
  }

  async function unregisterProvider(): Promise<void> {
    await provider.shutdown();
    trace.disable();
    context.disable();
    propagation.disable();
  }

  // OpenTelemetry 2 takes span processors only when the provider is made.
  async function useProcessor(processor: SpanProcessor): Promise<void> {
    await unregisterProvider();
    exporter = new InMemorySpanExporter();
    registerProvider(processor);
  }

  beforeEach(() => {
    exporter = new InMemorySpanExporter();
    registerProvider();
  });

  afterEach(async () => {
    await unregisterProvider();
    exporter.reset();
  });

  it('emits a bare Claude Agent SDK tree with models and cache tokens', async () => {
    const sdk = {
      async *query(params: QueryParams) {
        await sleep(5);
        yield {
          type: 'assistant',
          message: {
            id: 'msg_main_1',
            role: 'assistant',
            model: 'claude-opus-4-7',
            usage: {
              input_tokens: 10,
              output_tokens: 1,
              cache_read_input_tokens: 20,
              cache_creation_input_tokens: 30,
            },
            content: [
              {
                type: 'tool_use',
                id: 'toolu_agent_1',
                name: 'Agent',
                input: { subagent_type: 'researcher' },
              },
            ],
          },
        };

        await sleep(5);
        await runHooks(
          params,
          'PreToolUse',
          {
            tool_name: 'Agent',
            tool_input: { subagent_type: 'researcher' },
            session_id: 'session-1',
          },
          'toolu_agent_1',
        );
        await runHooks(
          params,
          'SubagentStart',
          { agent_id: 'agent-1', agent_type: 'researcher' },
          'subagent-task-1',
        );

        await sleep(5);
        await runHooks(
          params,
          'PreToolUse',
          {
            agent_id: 'agent-1',
            tool_name: 'WebSearch',
            tool_input: { query: 'OpenTelemetry AI observability' },
            session_id: 'session-1',
          },
          'toolu_web_1',
        );
        await sleep(5);
        yield {
          type: 'assistant',
          parent_tool_use_id: 'toolu_agent_1',
          message: {
            id: 'msg_research_1',
            role: 'assistant',
            model: 'claude-haiku-4-5-20251001',
            usage: { input_tokens: 5, output_tokens: 2 },
            content: [
              {
                type: 'tool_use',
                id: 'toolu_web_1',
                name: 'WebSearch',
                input: { query: 'OpenTelemetry AI observability' },
              },
            ],
          },
        };

        await sleep(5);
        await runHooks(
          params,
          'PostToolUse',
          {
            agent_id: 'agent-1',
            tool_name: 'WebSearch',
            tool_response: { results: ['one'] },
          },
          'toolu_web_1',
        );
        await runHooks(
          params,
          'PostToolUse',
          {
            tool_name: 'Agent',
            tool_response: {
              agentId: 'agent-1',
              agentType: 'researcher',
              content: [{ text: 'research done' }],
              totalDurationMs: 123,
              totalToolUseCount: 1,
            },
          },
          'toolu_agent_1',
        );

        yield {
          type: 'result',
          result: 'final answer',
          session_id: 'session-1',
          usage: { input_tokens: 20, output_tokens: 3 },
          total_cost_usd: 0.123,
        };
      },
    };

    wireClaudeAgentSDKInstrumentation(sdk);

    const tracer = trace.getTracer('test');
    const root = tracer.startSpan('root');
    await context.with(trace.setSpan(context.active(), root), async () => {
      for await (const _message of sdk.query({
        prompt: 'test prompt',
        options: { model: 'claude-opus-4-7' },
      })) {
        // Exhaust the stream.
      }
    });
    root.end();

    const spans = exporter.getFinishedSpans();
    const rootSpan = spans.find((s) => s.name === 'root')!;
    const query = spans.find((s) => s.name === 'ClaudeAgent.query')!;
    const agent = spans.find((s) => s.name === 'Agent')!;
    const subagent = spans.find((s) => s.name === 'Subagent')!;
    const webSearch = spans.find((s) => s.name === 'WebSearch')!;
    const llmSpans = spans.filter((s) => s.name === 'anthropic.messages.create');

    assert.ok(rootSpan, 'root missing');
    assert.ok(query, 'query missing');
    assert.ok(agent, 'Agent tool missing');
    assert.ok(subagent, 'Subagent missing');
    assert.ok(webSearch, 'WebSearch missing');
    assert.equal(llmSpans.length, 2);

    assert.equal(query.parentSpanContext?.spanId, rootSpan.spanContext().spanId);
    assert.equal(agent.parentSpanContext?.spanId, query.spanContext().spanId);
    assert.equal(subagent.parentSpanContext?.spanId, agent.spanContext().spanId);
    const opus = llmSpans.find((s) => s.attributes['llm.model_name'] === 'claude-opus-4-7')!;
    const haiku = llmSpans.find(
      (s) => s.attributes['llm.model_name'] === 'claude-haiku-4-5-20251001',
    )!;
    assert.ok(opus, 'opus LLM span missing');
    assert.ok(haiku, 'haiku LLM span missing');
    assert.equal(opus.parentSpanContext?.spanId, query.spanContext().spanId);
    assert.equal(haiku.parentSpanContext?.spanId, subagent.spanContext().spanId);
    assert.equal(webSearch.parentSpanContext?.spanId, subagent.spanContext().spanId);
    assert.ok(spanDurationMs(opus) > 0, 'opus LLM span should have inferred duration');
    assert.ok(spanDurationMs(haiku) > 0, 'haiku LLM span should have inferred duration');
    assert.ok(
      spanStartMs(opus) > spanStartMs(query),
      'first LLM span should start at the assistant message boundary, not query start',
    );
    assert.ok(
      spanEndMs(haiku) >= spanEndMs(webSearch) - 1,
      'tool-use LLM turn should be allowed to cover tool execution',
    );
    assert.equal(query.attributes['claude_agent_sdk.model'], 'claude-opus-4-7');
    assert.equal(query.attributes['claude_agent_sdk.total_cost_usd'], 0.123);
    assert.equal(query.attributes['llm.model_name'], undefined);
    assert.equal(query.attributes['llm.token_count.prompt'], undefined);
    assert.equal(query.attributes['llm.token_count.completion'], undefined);
    assert.equal(query.attributes['llm.cost.total'], undefined);
    assert.equal(opus.attributes['llm.token_count.prompt'], 60);
    assert.equal(opus.attributes['llm.token_count.prompt_details.cache_read'], 20);
    assert.equal(opus.attributes['llm.token_count.prompt_details.cache_creation'], 30);
    assert.equal(haiku.attributes['llm.token_count.prompt'], 5);
    assert.equal(subagent.attributes['claude_agent_sdk.agent_type'], 'researcher');
    assert.equal(subagent.attributes['claude_agent_sdk.tool_use_count'], 1);
  });

  it('groups repeated assistant chunks by message id', async () => {
    const sdk = {
      async *query(_params: QueryParams) {
        yield {
          type: 'assistant',
          message: {
            id: 'msg_same',
            role: 'assistant',
            model: 'claude-opus-4-7',
            usage: { input_tokens: 10, output_tokens: 0 },
            content: [{ type: 'text', text: 'partial' }],
          },
        };
        yield {
          type: 'assistant',
          message: {
            id: 'msg_same',
            role: 'assistant',
            model: 'claude-opus-4-7',
            usage: { input_tokens: 10, output_tokens: 5 },
            content: [{ type: 'text', text: 'done' }],
          },
        };
        yield {
          type: 'result',
          result: 'done',
          usage: { input_tokens: 10, output_tokens: 5 },
        };
      },
    };

    wireClaudeAgentSDKInstrumentation(sdk);

    for await (const _message of sdk.query({
      prompt: 'test prompt',
      options: { model: 'claude-opus-4-7' },
    })) {
      // Exhaust the stream.
    }

    const llmSpans = exporter
      .getFinishedSpans()
      .filter((s) => s.name === 'anthropic.messages.create');

    assert.equal(llmSpans.length, 1);
    assert.equal(llmSpans[0].attributes['llm.token_count.completion'], 5);
  });

  it('keeps tools as subagent siblings when tool hooks arrive before assistant usage', async () => {
    const sdk = {
      async *query(params: QueryParams) {
        yield {
          type: 'assistant',
          message: {
            id: 'msg_main',
            role: 'assistant',
            model: 'claude-opus-4-7',
            usage: { input_tokens: 10, output_tokens: 1 },
            content: [{ type: 'tool_use', id: 'toolu_agent_1', name: 'Agent', input: {} }],
          },
        };

        await runHooks(
          params,
          'PreToolUse',
          { tool_name: 'Agent', tool_input: {} },
          'toolu_agent_1',
        );
        await runHooks(
          params,
          'SubagentStart',
          { agent_id: 'agent-1', agent_type: 'researcher' },
          'toolu_agent_1',
        );
        await runHooks(
          params,
          'PreToolUse',
          {
            agent_id: 'agent-1',
            tool_name: 'WebSearch',
            tool_input: { query: 'OpenTelemetry' },
          },
          'toolu_web_1',
        );

        yield {
          type: 'assistant',
          parent_tool_use_id: 'toolu_agent_1',
          message: {
            id: 'msg_subagent',
            role: 'assistant',
            model: 'claude-haiku-4-5-20251001',
            usage: { input_tokens: 20, output_tokens: 2 },
            content: [
              {
                type: 'tool_use',
                id: 'toolu_web_1',
                name: 'WebSearch',
                input: { query: 'OpenTelemetry' },
              },
            ],
          },
        };

        await runHooks(
          params,
          'PostToolUse',
          {
            agent_id: 'agent-1',
            tool_name: 'WebSearch',
            tool_response: { results: [] },
          },
          'toolu_web_1',
        );
        await runHooks(
          params,
          'PostToolUse',
          { tool_name: 'Agent', tool_response: {} },
          'toolu_agent_1',
        );
        yield { type: 'result', result: 'done', usage: { input_tokens: 30, output_tokens: 3 } };
      },
    };

    wireClaudeAgentSDKInstrumentation(sdk);
    await exhaustQuery(sdk);

    const spans = exporter.getFinishedSpans();
    const subagent = spans.find((s) => s.name === 'Subagent')!;
    const webSearch = spans.find((s) => s.name === 'WebSearch')!;
    const haiku = spans.find(
      (s) =>
        s.name === 'anthropic.messages.create' &&
        s.attributes['llm.model_name'] === 'claude-haiku-4-5-20251001',
    )!;

    assert.ok(subagent, 'Subagent missing');
    assert.ok(webSearch, 'WebSearch missing');
    assert.ok(haiku, 'Haiku LLM span missing');
    assert.equal(webSearch.parentSpanContext?.spanId, subagent.spanContext().spanId);
    assert.equal(haiku.parentSpanContext?.spanId, subagent.spanContext().spanId);
  });

  it('parents non-delegation tools under the active LLM when assistant usage arrives first', async () => {
    const sdk = {
      async *query(params: QueryParams) {
        yield {
          type: 'assistant',
          message: {
            id: 'msg_main',
            role: 'assistant',
            model: 'claude-opus-4-7',
            usage: { input_tokens: 10, output_tokens: 1 },
            content: [{ type: 'tool_use', id: 'toolu_agent_1', name: 'Agent', input: {} }],
          },
        };

        await runHooks(
          params,
          'PreToolUse',
          { tool_name: 'Agent', tool_input: {} },
          'toolu_agent_1',
        );
        await runHooks(
          params,
          'SubagentStart',
          { agent_id: 'agent-1', agent_type: 'researcher' },
          'toolu_agent_1',
        );

        yield {
          type: 'assistant',
          parent_tool_use_id: 'toolu_agent_1',
          message: {
            id: 'msg_subagent',
            role: 'assistant',
            model: 'claude-haiku-4-5-20251001',
            usage: { input_tokens: 20, output_tokens: 2 },
            content: [
              {
                type: 'tool_use',
                id: 'toolu_web_1',
                name: 'WebSearch',
                input: { query: 'OpenTelemetry' },
              },
            ],
          },
        };

        await runHooks(
          params,
          'PreToolUse',
          {
            agent_id: 'agent-1',
            tool_name: 'WebSearch',
            tool_input: { query: 'OpenTelemetry' },
          },
          'toolu_web_1',
        );
        await runHooks(
          params,
          'PostToolUse',
          {
            agent_id: 'agent-1',
            tool_name: 'WebSearch',
            tool_response: { results: [] },
          },
          'toolu_web_1',
        );
        await runHooks(
          params,
          'PostToolUse',
          { tool_name: 'Agent', tool_response: {} },
          'toolu_agent_1',
        );
        yield { type: 'result', result: 'done', usage: { input_tokens: 30, output_tokens: 3 } };
      },
    };

    wireClaudeAgentSDKInstrumentation(sdk);
    await exhaustQuery(sdk);

    const spans = exporter.getFinishedSpans();
    const webSearch = spans.find((s) => s.name === 'WebSearch')!;
    const haiku = spans.find(
      (s) =>
        s.name === 'anthropic.messages.create' &&
        s.attributes['llm.model_name'] === 'claude-haiku-4-5-20251001',
    )!;

    assert.ok(webSearch, 'WebSearch missing');
    assert.ok(haiku, 'Haiku LLM span missing');
    assert.equal(webSearch.parentSpanContext?.spanId, haiku.spanContext().spanId);
  });

  it('does not parent later tools under an already-ended LLM span', async () => {
    const sdk = {
      async *query(params: QueryParams) {
        yield {
          type: 'assistant',
          message: {
            id: 'msg_main',
            role: 'assistant',
            model: 'claude-opus-4-7',
            usage: { input_tokens: 10, output_tokens: 1 },
            content: [{ type: 'tool_use', id: 'toolu_agent_1', name: 'Agent', input: {} }],
          },
        };

        await runHooks(
          params,
          'PreToolUse',
          { tool_name: 'Agent', tool_input: {} },
          'toolu_agent_1',
        );
        await runHooks(
          params,
          'SubagentStart',
          { agent_id: 'agent-1', agent_type: 'researcher' },
          'toolu_agent_1',
        );

        yield {
          type: 'assistant',
          parent_tool_use_id: 'toolu_agent_1',
          message: {
            id: 'msg_subagent',
            role: 'assistant',
            model: 'claude-haiku-4-5-20251001',
            usage: { input_tokens: 20, output_tokens: 2 },
            content: [
              {
                type: 'tool_use',
                id: 'toolu_web_1',
                name: 'WebSearch',
                input: { query: 'OpenTelemetry' },
              },
            ],
          },
        };

        yield {
          type: 'assistant',
          message: {
            id: 'msg_root_2',
            role: 'assistant',
            model: 'claude-opus-4-7',
            usage: { input_tokens: 30, output_tokens: 3 },
            content: [{ type: 'text', text: 'continue' }],
          },
        };

        await runHooks(
          params,
          'PreToolUse',
          {
            agent_id: 'agent-1',
            tool_name: 'WebSearch',
            tool_input: { query: 'OpenTelemetry' },
          },
          'toolu_web_1',
        );
        await runHooks(
          params,
          'PostToolUse',
          {
            agent_id: 'agent-1',
            tool_name: 'WebSearch',
            tool_response: { results: [] },
          },
          'toolu_web_1',
        );
        await runHooks(
          params,
          'PostToolUse',
          { tool_name: 'Agent', tool_response: {} },
          'toolu_agent_1',
        );
        yield { type: 'result', result: 'done', usage: { input_tokens: 60, output_tokens: 6 } };
      },
    };

    wireClaudeAgentSDKInstrumentation(sdk);
    await exhaustQuery(sdk);

    const spans = exporter.getFinishedSpans();
    const subagent = spans.find((s) => s.name === 'Subagent')!;
    const webSearch = spans.find((s) => s.name === 'WebSearch')!;
    const haiku = spans.find(
      (s) =>
        s.name === 'anthropic.messages.create' &&
        s.attributes['llm.model_name'] === 'claude-haiku-4-5-20251001',
    )!;

    assert.ok(subagent, 'Subagent missing');
    assert.ok(webSearch, 'WebSearch missing');
    assert.ok(haiku, 'Haiku LLM span missing');
    assert.equal(webSearch.parentSpanContext?.spanId, subagent.spanContext().spanId);
    assert.notEqual(webSearch.parentSpanContext?.spanId, haiku.spanContext().spanId);
  });

  it('keeps Agent and Bash as task siblings even when an LLM span is active', async () => {
    const sdk = {
      async *query(params: QueryParams) {
        yield {
          type: 'assistant',
          message: {
            id: 'msg_main',
            role: 'assistant',
            model: 'claude-opus-4-7',
            usage: { input_tokens: 10, output_tokens: 1 },
            content: [
              { type: 'tool_use', id: 'toolu_agent_1', name: 'Agent', input: {} },
              { type: 'tool_use', id: 'toolu_bash_1', name: 'Bash', input: { command: 'true' } },
            ],
          },
        };

        await runHooks(
          params,
          'PreToolUse',
          { tool_name: 'Agent', tool_input: {} },
          'toolu_agent_1',
        );
        await runHooks(
          params,
          'PostToolUse',
          { tool_name: 'Agent', tool_response: {} },
          'toolu_agent_1',
        );
        await runHooks(
          params,
          'PreToolUse',
          { tool_name: 'Bash', tool_input: { command: 'true' } },
          'toolu_bash_1',
        );
        await runHooks(
          params,
          'PostToolUse',
          { tool_name: 'Bash', tool_response: { stdout: '' } },
          'toolu_bash_1',
        );
        yield { type: 'result', result: 'done', usage: { input_tokens: 10, output_tokens: 1 } };
      },
    };

    wireClaudeAgentSDKInstrumentation(sdk);
    await exhaustQuery(sdk);

    const spans = exporter.getFinishedSpans();
    const query = spans.find((s) => s.name === 'ClaudeAgent.query')!;
    const agent = spans.find((s) => s.name === 'Agent')!;
    const bash = spans.find((s) => s.name === 'Bash')!;
    const llm = spans.find((s) => s.name === 'anthropic.messages.create')!;

    assert.ok(query, 'query missing');
    assert.ok(agent, 'Agent missing');
    assert.ok(bash, 'Bash missing');
    assert.ok(llm, 'LLM missing');
    assert.equal(agent.parentSpanContext?.spanId, query.spanContext().spanId);
    assert.equal(bash.parentSpanContext?.spanId, query.spanContext().spanId);
    assert.notEqual(agent.parentSpanContext?.spanId, llm.spanContext().spanId);
    assert.notEqual(bash.parentSpanContext?.spanId, llm.spanContext().spanId);
  });

  it('writes each query to the integration provider set when it starts, not when wrapped', async () => {
    const sdk = {
      async *query(_params: QueryParams) {
        yield { type: 'result', result: 'done', usage: { input_tokens: 1, output_tokens: 1 } };
      },
    };
    const first = new InMemorySpanExporter();
    const firstProvider = new NodeTracerProvider({
      spanProcessors: [new SimpleSpanProcessor(first)],
    });
    const next = new InMemorySpanExporter();
    const nextProvider = new NodeTracerProvider({
      spanProcessors: [new SimpleSpanProcessor(next)],
    });
    setIntegrationProvider(firstProvider);
    wireClaudeAgentSDKInstrumentation(sdk);
    setIntegrationProvider(nextProvider);
    try {
      await exhaustQuery(sdk);
      assert.equal(first.getFinishedSpans().length, 0);
      assert.ok(next.getFinishedSpans().some((s) => s.name === 'ClaudeAgent.query'));
    } finally {
      setIntegrationProvider(undefined);
      await firstProvider.shutdown();
      await nextProvider.shutdown();
    }
  });

  it('ends the query span when the wrapped query throws during iterator construction', async () => {
    const sdk = {
      query(_params: QueryParams): AsyncIterable<unknown> {
        throw new Error('construction failed');
      },
    };

    wireClaudeAgentSDKInstrumentation(sdk);

    await assert.rejects(() => exhaustQuery(sdk), /construction failed/);

    const query = exporter.getFinishedSpans().find((s) => s.name === 'ClaudeAgent.query')!;
    assert.ok(query, 'query missing');
    assert.equal(query.status.code, 2);
  });

  it('cleans up the query span only once when an iterator is returned multiple times', async () => {
    const sdk = {
      async *query(_params: QueryParams) {
        yield {
          type: 'assistant',
          message: {
            id: 'msg_one',
            role: 'assistant',
            model: 'claude-opus-4-7',
            usage: { input_tokens: 10, output_tokens: 1 },
            content: [{ type: 'text', text: 'partial' }],
          },
        };
        await sleep(50);
        yield { type: 'result', result: 'done', usage: { input_tokens: 10, output_tokens: 1 } };
      },
    };

    wireClaudeAgentSDKInstrumentation(sdk);

    const iterable = sdk.query({ prompt: 'test prompt', options: { model: 'claude-opus-4-7' } });
    const iterator = iterable[Symbol.asyncIterator]();
    await iterator.next();
    await iterator.return?.();
    await iterator.return?.();

    const querySpans = exporter.getFinishedSpans().filter((s) => s.name === 'ClaudeAgent.query');
    assert.equal(querySpans.length, 1);
    assert.equal(querySpans[0].status.code, 1);
  });

  it('uses final result usage to correct the last pending assistant group', async () => {
    const sdk = {
      async *query(params: QueryParams) {
        yield {
          type: 'assistant',
          message: {
            id: 'msg_tool',
            role: 'assistant',
            model: 'claude-opus-4-7',
            usage: { input_tokens: 100, output_tokens: 10 },
            content: [{ type: 'tool_use', id: 'toolu_agent_1', name: 'Agent', input: {} }],
          },
        };
        await runHooks(
          params,
          'PreToolUse',
          { tool_name: 'Agent', tool_input: {} },
          'toolu_agent_1',
        );
        await runHooks(
          params,
          'PostToolUse',
          { tool_name: 'Agent', tool_response: {} },
          'toolu_agent_1',
        );
        yield {
          type: 'assistant',
          message: {
            id: 'msg_final',
            role: 'assistant',
            model: 'claude-opus-4-7',
            usage: { input_tokens: 200, output_tokens: 1 },
            content: [{ type: 'text', text: 'final answer' }],
          },
        };
        yield {
          type: 'result',
          result: 'final answer',
          usage: {
            input_tokens: 300,
            output_tokens: 110,
            cache_read_input_tokens: 20,
            cache_creation_input_tokens: 30,
          },
        };
      },
    };

    wireClaudeAgentSDKInstrumentation(sdk);

    for await (const _message of sdk.query({
      prompt: 'test prompt',
      options: { model: 'claude-opus-4-7' },
    })) {
      // Exhaust the stream.
    }

    const llmSpans = exporter
      .getFinishedSpans()
      .filter((s) => s.name === 'anthropic.messages.create');

    assert.equal(llmSpans.length, 2);
    assert.equal(llmSpans[0].attributes['llm.token_count.completion'], 10);
    assert.equal(llmSpans[1].attributes['llm.token_count.completion'], 100);
    assert.equal(llmSpans[1].attributes['llm.token_count.prompt_details.cache_read'], 20);
    assert.equal(llmSpans[1].attributes['llm.token_count.prompt_details.cache_creation'], 30);
  });

  describe('usage split between LLM spans and result messages', () => {
    type Usage = [input: number, cacheRead?: number, cacheCreation?: number, output?: number];

    const usage = ([input, cacheRead, cacheCreation, output = 1]: Usage) => ({
      input_tokens: input,
      output_tokens: output,
      cache_read_input_tokens: cacheRead,
      cache_creation_input_tokens: cacheCreation,
    });
    const call = (id: string, counts: Usage, parent: string | null = null) => ({
      type: 'assistant',
      parent_tool_use_id: parent,
      message: {
        id,
        role: 'assistant',
        model: 'claude-haiku-4-5',
        usage: usage(counts),
        content: [{ type: 'text', text: id }],
      },
    });
    const result = (counts: Usage, subtype = 'success') => ({
      type: 'result',
      subtype,
      usage: usage(counts),
    });

    // Replays a message stream and returns [prompt, cacheRead, cacheCreation, output] per LLM span.
    async function recordedUsage(messages: unknown[]) {
      const sdk = {
        async *query(_params: QueryParams) {
          yield* messages;
        },
      };
      wireClaudeAgentSDKInstrumentation(sdk);
      await exhaustQuery(sdk);
      return exporter
        .getFinishedSpans()
        .filter((s) => s.name === 'anthropic.messages.create')
        .map(({ attributes }) => [
          attributes['llm.token_count.prompt'] ?? 0,
          attributes['llm.token_count.prompt_details.cache_read'] ?? 0,
          attributes['llm.token_count.prompt_details.cache_creation'] ?? 0,
          attributes['llm.token_count.completion'] ?? 0,
        ]);
    }

    it('counts each call once over a multi-turn query', async () => {
      const spans = await recordedUsage([
        call('msg_1', [1, 1000, 100]),
        call('msg_2', [2, 2000, 200]),
        // Parallel tool calls: one response, several messages, the same usage on each.
        call('msg_2', [2, 2000, 200]),
        call('msg_3', [3, 3000, 300]),
        result([6, 6000, 600, 60]),
      ]);

      assert.deepEqual(spans, [
        [1101, 1000, 100, 1],
        [2202, 2000, 200, 1],
        [3303, 3000, 300, 58],
      ]);
    });

    it('gives the last call the cache tokens that no call reported', async () => {
      const spans = await recordedUsage([
        call('msg_1', [1, 1000, 100]),
        call('msg_2', [2]),
        result([3, 3000, 300, 30]),
      ]);

      assert.deepEqual(spans, [
        [1101, 1000, 100, 1],
        [2202, 2000, 200, 29],
      ]);
    });

    it('treats cache counts of 0 on the messages as not reported when the result has more', async () => {
      const spans = await recordedUsage([
        call('msg_1', [1, 0, 0]),
        call('msg_2', [2, 0, 0]),
        result([3, 3000, 300, 30]),
      ]);

      assert.deepEqual(spans, [
        [1, 0, 0, 1],
        [3302, 3000, 300, 29],
      ]);
    });

    it('keeps subagent calls out of the result total', async () => {
      const spans = await recordedUsage([
        call('msg_main_1', [1, 1000, 100]),
        call('msg_sub_1', [50, 50_000, 5_000, 40], 'toolu_agent_1'),
        call('msg_main_2', [2]),
        result([3, 3000, 300, 30]),
      ]);

      assert.deepEqual(spans, [
        [1101, 1000, 100, 1],
        [2202, 2000, 200, 29],
        [55_050, 50_000, 5_000, 40],
      ]);
    });

    it('keeps the counts of a background subagent call that is pending when the result arrives', async () => {
      const spans = await recordedUsage([
        call('msg_main_1', [1, 1000, 100, 10]),
        call('msg_sub_1', [50, 50_000, 5_000, 3], 'toolu_agent_1'),
        result([1, 1000, 100, 10]),
        call('msg_sub_2', [60, 60_000, 6_000, 3], 'toolu_agent_1'),
        result([0, 0, 0, 0]),
      ]);

      assert.deepEqual(spans, [
        [1101, 1000, 100, 10],
        [55_050, 50_000, 5_000, 3],
        [66_060, 60_000, 6_000, 3],
      ]);
    });

    it('matches each result to the calls of its own turn', async () => {
      const spans = await recordedUsage([
        call('msg_1', [1, 1000, 100]),
        call('msg_2', [2, 2000, 200]),
        result([3, 3000, 300, 30]),
        call('msg_3', [3, 3000, 300]),
        call('msg_4', [4]),
        result([7, 7000, 700, 70]),
      ]);

      assert.deepEqual(spans, [
        [1101, 1000, 100, 1],
        [2202, 2000, 200, 29],
        [3303, 3000, 300, 1],
        [4404, 4000, 400, 69],
      ]);
    });

    it('never lowers a call below its own counts when an error result covers less', async () => {
      const spans = await recordedUsage([
        call('msg_1', [1, 1000, 100]),
        call('msg_2', [2, 2000, 200]),
        result([1, 1000, 100, 10], 'error_max_budget_usd'),
        call('msg_3', [3, 3000, 300]),
        result([0, 0, 0, 0], 'error_during_execution'),
      ]);

      assert.deepEqual(spans, [
        [1101, 1000, 100, 1],
        [2202, 2000, 200, 9],
        [3303, 3000, 300, 1],
      ]);
    });

    it('leaves the messages the app receives unchanged', async () => {
      const deepFreeze = <T>(value: T): T => {
        if (value && typeof value === 'object') Object.values(value).forEach(deepFreeze);
        return Object.freeze(value);
      };
      const sent = [call('msg_1', [1, 1000, 100]), call('msg_2', [2]), result([3, 3000, 300, 30])];
      const before = structuredClone(sent);
      const received: unknown[] = [];
      const sdk = {
        async *query(_params: QueryParams) {
          yield* sent;
        },
      };
      wireClaudeAgentSDKInstrumentation(sdk);

      // An app may freeze what it receives, for example by keeping it in a store.
      for await (const message of sdk.query({ prompt: 'hi' })) received.push(deepFreeze(message));

      assert.deepEqual(received, before);
      const spans = exporter
        .getFinishedSpans()
        .filter((s) => s.name === 'anthropic.messages.create');
      assert.equal(spans.at(-1)?.attributes['llm.token_count.completion'], 29);
    });

    it('records one span per call when the messages of parallel agents interleave', async () => {
      const a1 = call('msg_a1', [50, 50_000, 5_000], 'toolu_a');
      const b1 = call('msg_b1', [60, 60_000, 6_000], 'toolu_b');
      // A subagent of agent a.
      const nested = call('msg_n1', [70, 70_000, 7_000], 'toolu_nested');
      const spans = await recordedUsage([
        call('msg_main_1', [1, 1000, 100, 10]),
        a1,
        b1,
        a1,
        nested,
        result([1, 1000, 100, 10]),
        b1,
        nested,
        a1,
        call('msg_main_2', [2, 2000, 200]),
        result([2, 2000, 200, 20]),
      ]);

      assert.deepEqual(spans, [
        [1101, 1000, 100, 10],
        [2202, 2000, 200, 20],
        [55_050, 50_000, 5_000, 1],
        [66_060, 60_000, 6_000, 1],
        [77_070, 70_000, 7_000, 1],
      ]);
    });

    it("keeps the main loop's remaining output when a subagent answers before the result", async () => {
      const spans = await recordedUsage([
        call('msg_main_1', [1, 1000, 100]),
        call('msg_main_2', [2, 2000, 200]),
        call('msg_sub_1', [50, 50_000, 5_000], 'toolu_a'),
        result([3, 3000, 300, 30]),
      ]);

      assert.deepEqual(spans, [
        [1101, 1000, 100, 1],
        [2202, 2000, 200, 29],
        [55_050, 50_000, 5_000, 1],
      ]);
    });

    it('groups messages without an id per agent and starts a new call when the model changes', async () => {
      const block = (parent: string, counts: Usage, model = 'claude-haiku-4-5', id?: string) => {
        const { message, ...rest } = call('unused', counts, parent);
        return { ...rest, message: { ...message, id, model } };
      };
      const spans = await recordedUsage([
        block('toolu_a', [1]),
        block('toolu_b', [2]),
        block('toolu_a', [1]),
        block('toolu_b', [2]),
        block('toolu_a', [3], 'claude-opus-4-7'),
        block('toolu_c', [4], undefined, 'msg_c1'),
        block('toolu_c', [4]),
        block('toolu_c', [4], undefined, 'msg_c1'),
      ]);

      assert.deepEqual(spans, [
        [1, 0, 0, 1],
        [2, 0, 0, 1],
        [3, 0, 0, 1],
        [4, 0, 0, 1],
      ]);
    });

    it("exports a subagent's last call when the subagent ends, not when the query does", async () => {
      const seen: number[] = [];
      const llmSpans = () =>
        exporter.getFinishedSpans().filter((s) => s.name === 'anthropic.messages.create').length;
      const sdk = {
        async *query(_params: QueryParams) {
          yield call('msg_sub_1', [50], 'toolu_a');
          seen.push(llmSpans());
          yield { type: 'system', subtype: 'task_notification', tool_use_id: 'toolu_a' };
          seen.push(llmSpans());
        },
      };
      wireClaudeAgentSDKInstrumentation(sdk);
      await exhaustQuery(sdk);

      assert.deepEqual([...seen, llmSpans()], [0, 1, 1]);
    });

    it("leaves the other agents' calls open when one subagent ends", async () => {
      const main = call('msg_main', [1]);
      const b1 = call('msg_b1', [60], 'toolu_b');
      const spans = await recordedUsage([
        main,
        call('msg_a1', [50], 'toolu_a'),
        b1,
        { type: 'system', subtype: 'task_notification', tool_use_id: 'toolu_a' },
        main,
        b1,
        result([1]),
      ]);

      assert.deepEqual(
        spans.map(([prompt]) => prompt),
        [50, 1, 60],
      );
    });

    describe('Agent SDK versions without task notifications', () => {
      const toolResult = (toolUseId: string, output?: object) => ({
        type: 'user',
        parent_tool_use_id: null,
        message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: toolUseId }] },
        tool_use_result: output,
      });

      it('records every call of an app that exits at the last result without closing the query', async () => {
        const turn = (n: number) => [
          call(`msg_main_${n}a`, [n]),
          call(`msg_sub_${n}`, [n * 10], `toolu_${n}`),
          toolResult(`toolu_${n}`),
          call(`msg_main_${n}b`, [n * 100]),
          result([n * 101]),
        ];
        const messages = [...turn(1), ...turn(2)];
        const sdk = {
          async *query(_params: QueryParams) {
            yield* messages;
          },
        };
        wireClaudeAgentSDKInstrumentation(sdk);
        const iterator = sdk.query({ prompt: 'hi' })[Symbol.asyncIterator]();
        for (const _message of messages) await iterator.next();

        const prompts = exporter
          .getFinishedSpans()
          .map((s) => s.attributes['llm.token_count.prompt']);
        assert.deepEqual(prompts, [10, 1, 100, 20, 2, 200]);
      });

      it('holds no calls of finished subagents', async () => {
        let open = 0;
        await useProcessor({
          onStart: (span) => void (span.name === 'anthropic.messages.create' && open++),
          onEnd: (span) => void (span.name === 'anthropic.messages.create' && open--),
          forceFlush: async () => {},
          shutdown: async () => {},
        });
        const openAfterEach: number[] = [];
        const sdk = {
          async *query(_params: QueryParams) {
            for (let i = 0; i < 3; i++) {
              yield call(`msg_sub_${i}`, [50], `toolu_${i}`);
              yield toolResult(`toolu_${i}`, { status: 'completed' });
              openAfterEach.push(open);
            }
          },
        };
        wireClaudeAgentSDKInstrumentation(sdk);
        await exhaustQuery(sdk);

        assert.deepEqual(openAfterEach, [0, 0, 0]);
      });

      it('keeps the call of a subagent that moves to the background in one span', async () => {
        const a1 = call('msg_a1', [50], 'toolu_a');
        const spans = await recordedUsage([a1, toolResult('toolu_a', { isAsync: true }), a1]);

        assert.equal(spans.length, 1);
      });
    });

    for (const exit of ['ends', 'throws', 'is left early'] as const) {
      it(`records every pending call once when the query ${exit}`, async () => {
        const a1 = call('msg_a1', [50], 'toolu_a');
        const b1 = call('msg_b1', [60], 'toolu_b');
        const sdk = {
          async *query(_params: QueryParams) {
            yield* [call('msg_main_1', [1]), a1, b1, a1, b1];
            if (exit === 'throws') throw new Error('aborted');
            if (exit === 'is left early') yield { type: 'system', subtype: 'status' };
          },
        };
        wireClaudeAgentSDKInstrumentation(sdk);
        const run = async () => {
          for await (const message of sdk.query({ prompt: 'hi' })) {
            if ((message as { type: string }).type === 'system') break;
          }
        };
        if (exit === 'throws') await assert.rejects(run, /aborted/);
        else await run();

        const prompts = exporter
          .getFinishedSpans()
          .filter((s) => s.name === 'anthropic.messages.create')
          .map((s) => s.attributes['llm.token_count.prompt']);
        assert.deepEqual(prompts, [1, 50, 60]);
      });
    }

    it('ends a call after its last message, when another agent or the result follows', async () => {
      const times: Record<string, [from: number, to: number]> = {};
      const sdk = {
        async *query(params: QueryParams) {
          const a1 = call('msg_a1', [50], 'toolu_a');
          const b1 = call('msg_b1', [60], 'toolu_b');
          const agent = { tool_name: 'Agent', tool_input: {} };
          await runHooks(params, 'PreToolUse', agent, 'toolu_a');
          await runHooks(params, 'SubagentStart', { agent_id: 'agent-a' }, 'toolu_a');
          const steps: [string, unknown][] = [
            ['main', call('msg_main', [1])],
            ['a, first block', a1],
            ['b, first block', b1],
            ['a, second block', a1],
            ['b, second block', b1],
            ['result', result([1])],
          ];
          for (const [name, message] of steps) {
            await sleep(5);
            const from = Date.now();
            yield message;
            times[name] = [from, Date.now()];
            if (name === 'a, second block') {
              const read = { agent_id: 'agent-a', tool_name: 'Read', tool_input: {} };
              await runHooks(params, 'PreToolUse', read, 'toolu_read');
              await runHooks(params, 'PostToolUse', read, 'toolu_read');
            }
          }
          await sleep(5);
        },
      };
      wireClaudeAgentSDKInstrumentation(sdk);
      await exhaustQuery(sdk);

      const spans = exporter.getFinishedSpans();
      const llm = (prompt: number) =>
        spans.filter((s) => s.attributes['llm.token_count.prompt'] === prompt);
      const within = (ms: number, [from, to]: [number, number]) => ms >= from && ms <= to;
      for (const [prompt, start, end] of [
        [1, 'main', 'a, first block'],
        [50, 'a, first block', 'b, second block'],
        [60, 'b, first block', 'result'],
      ] as const) {
        assert.equal(llm(prompt).length, 1);
        assert.ok(within(spanStartMs(llm(prompt)[0]), times[start]), `${prompt} start`);
        assert.ok(within(spanEndMs(llm(prompt)[0]), times[end]), `${prompt} end`);
      }
      // The call went on after agent b's message, so its tool belongs to it.
      const read = spans.find((s) => s.name === 'Read')!;
      assert.equal(read.parentSpanContext?.spanId, llm(50)[0].spanContext().spanId);
    });

    describe('usage the Agent SDK only reports per model', () => {
      type Total = [input: number, cacheRead: number, cacheCreation: number, output: number];
      type Row = [name: string, model: unknown, ...usage: unknown[]];

      const OPUS = 'claude-opus-4-7';
      const HAIKU = 'claude-haiku-4-5';
      const NAME = 'ClaudeAgent.unattributed_usage';
      const on = (model: string, message: ReturnType<typeof call>) => ({
        ...message,
        message: { ...message.message, model },
      });
      const perModel = (totals: Record<string, Total>) =>
        Object.fromEntries(
          Object.entries(totals).map(([model, [input, cacheRead, cacheCreation, output]]) => [
            model,
            {
              inputTokens: input,
              outputTokens: output,
              cacheReadInputTokens: cacheRead,
              cacheCreationInputTokens: cacheCreation,
            },
          ]),
        );
      const resultWith = (counts: Usage, totals: Record<string, Total>) => ({
        ...result(counts),
        modelUsage: perModel(totals),
      });
      // The subagent makes two calls. The Agent SDK sends only the first, with a placeholder output.
      const withSubagent = [
        on(OPUS, call('msg_main_1', [1, 1000, 100])),
        on(HAIKU, call('msg_sub_1', [50, 50_000, 5_000], 'toolu_a')),
        on(OPUS, call('msg_main_2', [2, 2000, 200])),
      ];
      const opusTotal: Total = [3, 3000, 300, 30];
      const haikuTotal: Total = [100, 100_000, 10_000, 600];
      const finished = resultWith([3, 3000, 300, 30], { [OPUS]: opusTotal, [HAIKU]: haikuTotal });
      const missingHaiku: Row = [NAME, HAIKU, 55_050, 50_000, 5_000, 599];

      async function replay(messages: unknown[], options: object = {}, error?: Error) {
        const sdk = {
          async *query(_params: QueryParams) {
            yield* messages;
            if (error) throw error;
          },
        };
        wireClaudeAgentSDKInstrumentation(sdk);
        const run = exhaustQuery(sdk, { prompt: 'hi', options: { model: OPUS, ...options } });
        if (error) await assert.rejects(run, error);
        else await run;
        return exporter.getFinishedSpans();
      }
      const unattributed = (spans: Awaited<ReturnType<typeof replay>>) =>
        spans
          .filter((s) => s.attributes['claude_agent_sdk.unattributed_usage'])
          .map(
            ({ name, attributes }): Row => [
              name,
              attributes['llm.model_name'],
              attributes['llm.token_count.prompt'] ?? 0,
              attributes['llm.token_count.prompt_details.cache_read'] ?? 0,
              attributes['llm.token_count.prompt_details.cache_creation'] ?? 0,
              attributes['llm.token_count.completion'] ?? 0,
            ],
          );

      it('records what no LLM span has on one span per model under the query', async () => {
        const spans = await replay([...withSubagent, finished]);

        assert.deepEqual(unattributed(spans), [missingHaiku]);
        const query = spans.find((s) => s.name === 'ClaudeAgent.query')!;
        const extra = spans.find((s) => s.name === NAME)!;
        assert.equal(extra.parentSpanContext?.spanId, query.spanContext().spanId);
        assert.equal(extra.attributes['openinference.span.kind'], 'LLM');
        assert.equal(extra.attributes['input.value'], undefined);
        assert.match(String(extra.attributes['output.value']), /^Usage the Agent SDK reported/);
        assert.equal(spanDurationMs(extra), 0);
        assert.equal(spans.at(-1), query);
      });

      it('adds no span when the LLM spans have everything', async () => {
        const spans = await replay([
          on(OPUS, call('msg_1', [1, 1000, 100])),
          on(OPUS, call('msg_2', [2, 2000, 200])),
          resultWith([3, 3000, 300, 30], { [OPUS]: opusTotal }),
        ]);

        assert.deepEqual(unattributed(spans), []);
      });

      it('uses the last of several results, which has the totals of the whole query', async () => {
        const spans = await replay([
          ...withSubagent,
          finished,
          on(OPUS, call('msg_main_3', [4, 4000, 400])),
          resultWith([4, 4000, 400, 40], { [OPUS]: [7, 7000, 700, 70], [HAIKU]: haikuTotal }),
        ]);

        assert.deepEqual(unattributed(spans), [missingHaiku]);
      });

      it('records models that only the totals name', async () => {
        const spans = await replay([
          on(OPUS, call('msg_1', [1, 1000, 100])),
          resultWith([1, 1000, 100, 10], {
            [OPUS]: [1, 1000, 100, 10],
            [`${HAIKU}[1m]`]: [5, 0, 0, 7],
          }),
        ]);

        assert.deepEqual(unattributed(spans), [[NAME, HAIKU, 5, 0, 0, 7]]);
      });

      for (const [asked, answered] of [
        ['claude-haiku-4-5[1m]', 'claude-haiku-4-5'],
        ['claude-haiku-4-5', 'claude-haiku-4-5[1m]'],
        ['claude-haiku-4-5[1m]', 'claude-haiku-4-5-20251001[1m]'],
        ['claude-haiku-4-5', 'claude-haiku-4-5-20251001'],
        ['claude-haiku-4-5@20251001', 'claude-haiku-4-5-20251001'],
        ['us.anthropic.claude-haiku-4-5-20251001-v1:0', 'claude-haiku-4-5-20251001'],
        ['claude-haiku-4-5', 'gateway/claude-haiku-4-5'],
        ['my-model', 'my-model'],
      ]) {
        it(`matches ${asked} in the totals to ${answered} on the messages`, async () => {
          const spans = await replay([
            on(answered, call('msg_1', [1, 1000, 100])),
            resultWith([1, 1000, 100, 10], { [asked]: [3, 3000, 300, 30] }),
          ]);

          assert.deepEqual(unattributed(spans), [[NAME, answered, 2202, 2000, 200, 20]]);
        });
      }

      it('matches a [1m] model from the options when the messages name none', async () => {
        const answer = call('msg_1', [1, 1000, 100]);
        const { model: _model, ...message } = answer.message;
        const spans = await replay(
          [{ ...answer, message }, resultWith([1, 1000, 100, 10], { [HAIKU]: [3, 3000, 300, 30] })],
          { model: `${HAIKU}[1m]` },
        );

        assert.deepEqual(unattributed(spans), [[NAME, `${HAIKU}[1m]`, 2202, 2000, 200, 20]]);
      });

      it('uses the counts as they arrived when the app changes the result', async () => {
        const last = structuredClone(finished);
        const sdk = {
          async *query(_params: QueryParams) {
            yield* [...withSubagent, last];
          },
        };
        wireClaudeAgentSDKInstrumentation(sdk);
        for await (const message of sdk.query({ prompt: 'hi', options: { model: OPUS } })) {
          if (message === last) delete last.modelUsage[HAIKU];
        }

        assert.deepEqual(unattributed(exporter.getFinishedSpans()), [missingHaiku]);
      });

      it("keeps a gateway's own model names apart", async () => {
        const spans = await replay([
          on('my-model-v1', call('msg_1', [1, 1000, 100])),
          resultWith([1, 1000, 100, 10], {
            'my-model-v1': [1, 1000, 100, 10],
            'my-model-v2': [2, 2000, 200, 20],
          }),
        ]);

        assert.deepEqual(unattributed(spans), [[NAME, 'my-model-v2', 2202, 2000, 200, 20]]);
      });

      it('adds up the entries of one model', async () => {
        const spans = await replay([
          on(OPUS, call('msg_1', [1, 1000, 100])),
          on(OPUS, call('msg_2', [2, 2000, 200], 'toolu_a')),
          resultWith([1, 1000, 100, 10], {
            [OPUS]: [1, 1000, 100, 10],
            [`${OPUS}[1m]`]: [4, 4000, 400, 40],
          }),
        ]);

        assert.deepEqual(unattributed(spans), [[NAME, OPUS, 2202, 2000, 200, 39]]);
      });

      const { usage: _usage, ...messageWithoutUsage } = withSubagent[0].message;
      const skipped: [reason: string, messages: unknown[], options?: object][] = [
        ['the session was resumed', [...withSubagent, finished], { resume: 'session-1' }],
        ['the session was continued', [...withSubagent, finished], { continue: true }],
        [
          'a CLI argument resumed the session',
          [...withSubagent, finished],
          { extraArgs: { resume: 'session-1' } },
        ],
        [
          'a CLI argument continued the session',
          [...withSubagent, finished],
          { extraArgs: { continue: null } },
        ],
        ...[
          ['--resume', 'session-1'],
          ['--resume=session-1'],
          ['-r', 'session-1'],
          ['--continue'],
          ['-c'],
          ['--from-pr', '1'],
        ].map((executableArgs): [string, unknown[], object] => [
          `the executable got ${executableArgs.join(' ')}`,
          [...withSubagent, finished],
          { executableArgs },
        ]),
        ...['spawnClaudeCodeProcess', 'pathToClaudeCodeExecutable'].map(
          (launcher): [string, unknown[], object] => [
            `${launcher} may resume a session and the result doesn't show it`,
            [...withSubagent, finished],
            { [launcher]: 'custom' },
          ],
        ),
        ['the last result has no totals', [...withSubagent, finished, result([0, 0, 0, 0])]],
        [
          'a main-loop message has no usage',
          [
            { ...withSubagent[0], message: messageWithoutUsage },
            ...withSubagent.slice(1),
            finished,
          ],
        ],
        [
          'a subagent message has no usage',
          [
            withSubagent[0],
            { ...withSubagent[1], message: { ...withSubagent[1].message, usage: undefined } },
            withSubagent[2],
            finished,
          ],
        ],
        ...['5', NaN, -1].map((count): [string, unknown[]] => [
          `a count in the totals is the ${typeof count} ${count}`,
          [
            ...withSubagent,
            { ...finished, modelUsage: { ...finished.modelUsage, other: { inputTokens: count } } },
          ],
        ]),
        ['the result has no totals', [...withSubagent, result([3, 3000, 300, 30])]],
        [
          'the totals are null for a model',
          [...withSubagent, { ...finished, modelUsage: { [OPUS]: null } }],
        ],
        ['a crash left the totals empty', [...withSubagent, resultWith([0, 0, 0, 0], {})]],
        [
          'the totals have less than the spans',
          [
            ...withSubagent,
            resultWith([3, 3000, 300, 30], {
              [OPUS]: [9, 9000, 900, 90],
              [HAIKU]: [100, 0, 0, 600],
            }),
          ],
        ],
        [
          'a model on the messages is not in the totals',
          [
            on('proxy-model', call('msg_1', [1, 1000, 100])),
            resultWith([1, 1000, 100, 10], { [OPUS]: opusTotal }),
          ],
        ],
      ];
      for (const [reason, messages, options] of skipped) {
        it(`adds no span when ${reason}`, async () => {
          assert.deepEqual(unattributed(await replay(messages, options)), []);
        });
      }

      it('ends at the last totals, also when a call comes after them', async () => {
        const late = on(HAIKU, call('msg_sub_2', [50, 50_000, 5_000], 'toolu_a'));
        const spans = await replay([...withSubagent, finished, late]);

        assert.deepEqual(unattributed(spans), [[NAME, HAIKU, 0, 0, 0, 598]]);
      });

      it('records the same calls as before when /clear resets the totals', async () => {
        const spans = await replay([
          on(HAIKU, call('msg_1', [1, 1000, 100])),
          resultWith([1, 1000, 100, 10], { [HAIKU]: [1, 1000, 100, 10] }),
          on(OPUS, call('msg_2', [1, 1000, 100])),
          resultWith([1, 1000, 100, 10], {
            [HAIKU]: [1, 1000, 100, 10],
            [OPUS]: [1, 1000, 100, 10],
          }),
          resultWith([0, 0, 0, 0], {}),
          on(HAIKU, call('msg_3', [2, 2000, 200])),
          resultWith([2, 2000, 200, 10], { [HAIKU]: [2, 2000, 200, 10] }),
        ]);

        const outputs = spans.map((s) => s.attributes['llm.token_count.completion']);
        assert.deepEqual(outputs, [10, 10, 10, undefined]);
      });

      // From Agent SDK 0.3.309 on, each result also has the usage since the one before.
      const since = (message: object, usage: Record<string, Total>) => ({
        ...message,
        model_usage_since_last_result: perModel(usage),
      });
      const ownUsage = { [OPUS]: opusTotal, [HAIKU]: haikuTotal };
      const withEarlierUsage = resultWith([3, 3000, 300, 30], {
        [OPUS]: [9, 9000, 900, 90],
        [HAIKU]: [700, 700_000, 70_000, 900],
      });

      for (const [how, options] of [
        ['resume', { resume: 'session-1' }],
        ['continue', { continue: true }],
        ['extraArgs', { extraArgs: { resume: 'session-1' } }],
        ['executableArgs', { executableArgs: ['--resume', 'session-1'] }],
        ['pathToClaudeCodeExecutable', { pathToClaudeCodeExecutable: 'custom' }],
        ['spawnClaudeCodeProcess', { spawnClaudeCodeProcess: 'custom' }],
        ['other code', {}],
      ] as const) {
        it(`records only the query's own usage in a session resumed by ${how}`, async () => {
          const spans = await replay([...withSubagent, since(withEarlierUsage, ownUsage)], options);

          assert.deepEqual(unattributed(spans), [missingHaiku]);
        });
      }

      it('adds up what several results report', async () => {
        const spans = await replay(
          [
            since(resultWith([0, 0, 0, 0], {}), {}),
            ...withSubagent,
            since(withEarlierUsage, ownUsage),
            on(OPUS, call('msg_main_3', [4, 4000, 400])),
            since(resultWith([4, 4000, 400, 40], {}), {
              [OPUS]: [4, 4000, 400, 40],
              [HAIKU]: [1, 0, 0, 1],
            }),
          ],
          { resume: 'session-1' },
        );

        assert.deepEqual(unattributed(spans), [[NAME, HAIKU, 55_051, 50_000, 5_000, 600]]);
      });

      it('keeps the usage a result reported when the app changes that result', async () => {
        const last = structuredClone(since(withEarlierUsage, ownUsage));
        const sdk = {
          async *query(_params: QueryParams) {
            yield* [...withSubagent, last];
          },
        };
        wireClaudeAgentSDKInstrumentation(sdk);
        const options = { model: OPUS, resume: 'session-1' };
        for await (const message of sdk.query({ prompt: 'hi', options })) {
          if (message === last) delete last.model_usage_since_last_result[HAIKU];
        }

        assert.deepEqual(unattributed(exporter.getFinishedSpans()), [missingHaiku]);
      });

      it('keeps the usage from before a /clear, which resets the totals', async () => {
        const spans = await replay([
          ...withSubagent,
          since(finished, ownUsage),
          since(resultWith([0, 0, 0, 0], {}), {}),
          on(OPUS, call('msg_main_3', [4, 4000, 400])),
          since(resultWith([4, 4000, 400, 40], { [OPUS]: [4, 4000, 400, 40] }), {
            [OPUS]: [4, 4000, 400, 40],
          }),
        ]);

        assert.deepEqual(unattributed(spans), [missingHaiku]);
      });

      it('uses the totals if one result lacks its own usage', async () => {
        const messages = [
          since(resultWith([0, 0, 0, 0], {}), {}),
          ...withSubagent,
          { ...finished, model_usage_since_last_result: null },
        ];

        assert.deepEqual(unattributed(await replay(messages)), [missingHaiku]);
        exporter.reset();
        assert.deepEqual(unattributed(await replay(messages, { resume: 'session-1' })), []);
      });

      it('adds no span if other code resumed the session and one result lacks its own usage', async () => {
        const spans = await replay([
          on(OPUS, call('msg_main_0', [1, 1000, 100])),
          since(withEarlierUsage, { [OPUS]: [1, 1000, 100, 30] }),
          ...withSubagent,
          withEarlierUsage,
        ]);

        assert.deepEqual(unattributed(spans), []);
      });

      it('adds no span when a message has no usage, whatever the results report', async () => {
        const [first, ...others] = withSubagent;
        const uncounted = { ...first, message: messageWithoutUsage };
        const spans = await replay([uncounted, ...others, since(finished, ownUsage)]);

        assert.deepEqual(unattributed(spans), []);
      });

      it('decides from the options the query started with', async () => {
        const run = async (options: { resume?: string }, change: () => void) => {
          exporter.reset();
          const sdk = {
            async *query(_params: QueryParams) {
              yield* withSubagent;
              change();
              yield finished;
            },
          };
          wireClaudeAgentSDKInstrumentation(sdk);
          await exhaustQuery(sdk, { prompt: 'hi', options });
          return unattributed(exporter.getFinishedSpans());
        };
        const resumed: { resume?: string } = { resume: 'session-1' };
        const fresh: { resume?: string } = {};

        assert.deepEqual(await run(resumed, () => delete resumed.resume), []);
        assert.deepEqual(await run(fresh, () => (fresh.resume = 'session-2')), [missingHaiku]);
      });

      it('counts a call once when a span processor throws on it', async () => {
        await useProcessor({
          onStart: () => {},
          onEnd: (span) => {
            if (String(span.attributes['output.value']).includes('msg_main_2'))
              throw new Error('x');
          },
          forceFlush: async () => {},
          shutdown: async () => {},
        });
        await assert.rejects(replay([...withSubagent, finished]), /x/);

        assert.deepEqual(unattributed(exporter.getFinishedSpans()), [missingHaiku]);
      });

      it('records a new session whose resume options are set but empty', async () => {
        const options = { resume: undefined, continue: false, extraArgs: {}, executableArgs: [] };

        assert.deepEqual(unattributed(await replay([...withSubagent, finished], options)), [
          missingHaiku,
        ]);
      });

      it('records the rest of a query that throws after its result', async () => {
        const spans = await replay([...withSubagent, finished], {}, new Error('max turns'));

        assert.deepEqual(unattributed(spans), [missingHaiku]);
      });

      it("keeps a turn's output off the message the Agent SDK adds after an API error", async () => {
        const spans = await replay([
          on(OPUS, call('msg_1', [1, 1000, 100])),
          on(OPUS, call('msg_2', [2, 2000, 200])),
          on('<synthetic>', call('msg_error', [0, 0, 0, 0])),
          resultWith([3, 3000, 300, 30], { [OPUS]: opusTotal }),
        ]);

        const error = spans.find((s) => s.attributes['llm.model_name'] === '<synthetic>')!;
        assert.equal(error.attributes['llm.token_count.completion'], 0);
        assert.deepEqual(unattributed(spans), [[NAME, OPUS, 0, 0, 0, 28]]);
      });

      for (const [end, model] of [
        ['an API error', '<synthetic>'],
        ['a fallback', HAIKU],
      ]) {
        const turn = [
          on(OPUS, call('msg_1', [1, 1000, 100])),
          on(model, call('msg_2', model === HAIKU ? [2, 2000, 200] : [0, 0, 0, 0])),
        ];
        const opusOutput = model === HAIKU ? 10 : 30;
        const done = resultWith([3, 3000, 300, 30], {
          [OPUS]: [1, 1000, 100, opusOutput],
          ...(model === HAIKU ? { [HAIKU]: [2, 2000, 200, 20] } : {}),
        });

        it(`keeps the turn's output on the last message after ${end} in a resumed session`, async () => {
          const spans = await replay([...turn, done], { resume: 'session-1' });

          const last = spans.find((s) => s.attributes['llm.model_name'] === model)!;
          assert.equal(last.attributes['llm.token_count.completion'], 29);
          assert.deepEqual(unattributed(spans), []);
        });
      }

      it('records the rest when a turn includes a call that broke off', async () => {
        // The result's usage has the broken call, the totals don't. No message shows it.
        const spans = await replay([
          ...withSubagent,
          finished,
          on(OPUS, call('msg_main_3', [4, 4000, 400])),
          resultWith([7, 7000, 700, 40], { [OPUS]: [7, 7000, 700, 70], [HAIKU]: haikuTotal }),
        ]);

        assert.deepEqual(unattributed(spans), [[NAME, OPUS, 0, 0, 0, 39], missingHaiku]);
      });

      for (const [reason, totals] of [
        ['the totals have other model names', { 'asked-opus': opusTotal }],
        ['the result has no totals', undefined],
      ] as [string, Record<string, Total> | undefined][]) {
        it(`keeps the output of a turn with two models when ${reason}`, async () => {
          const spans = await replay([
            on('big-model', call('msg_1', [1, 1000, 100])),
            on('small-model', call('msg_2', [2, 2000, 200])),
            totals ? resultWith([3, 3000, 300, 30], totals) : result([3, 3000, 300, 30]),
          ]);

          const last = spans.find((s) => s.attributes['llm.model_name'] === 'small-model')!;
          assert.equal(last.attributes['llm.token_count.completion'], 29);
          assert.deepEqual(unattributed(spans), []);
        });
      }

      it('gives the last call the rest of the output when its turn used one model', async () => {
        const spans = await replay([
          on(HAIKU, call('msg_1', [1, 1000, 100])),
          resultWith([1, 1000, 100, 10], { [HAIKU]: [1, 1000, 100, 10] }),
          on(HAIKU, call('msg_sub_1', [2, 2000, 200], 'toolu_a')),
          on('proxy-model', call('msg_2', [3, 3000, 300])),
          resultWith([3, 3000, 300, 20], {
            [HAIKU]: [3, 3000, 300, 40],
            [OPUS]: [3, 3000, 300, 20],
          }),
        ]);

        const proxy = spans.find((s) => s.attributes['llm.model_name'] === 'proxy-model')!;
        assert.equal(proxy.attributes['llm.token_count.completion'], 20);
      });

      it('writes counts of 0, so they are not estimated from the text on top of the rest', async () => {
        // Some gateways report 0 when an answer starts and the real counts when it ends.
        const spans = await replay([
          on(OPUS, call('msg_main_1', [0, 0, 0, 0])),
          on(HAIKU, call('msg_sub_1', [0, 0, 0, 0], 'toolu_a')),
          resultWith([1, 1000, 100, 10], {
            [OPUS]: [1, 1000, 100, 10],
            [HAIKU]: [5, 5000, 500, 50],
          }),
        ]);

        const subagentCall = spans.find((s) => s.attributes['llm.model_name'] === HAIKU)!;
        assert.equal(subagentCall.attributes['llm.token_count.prompt'], 0);
        assert.equal(subagentCall.attributes['llm.token_count.completion'], 0);
        assert.deepEqual(unattributed(spans), [
          [NAME, OPUS, 1, 0, 0, 0],
          [NAME, HAIKU, 5505, 5000, 500, 50],
        ]);
      });

      it('leaves the output of a turn with a fallback to the extra spans', async () => {
        const spans = await replay([
          on(OPUS, call('msg_1', [1, 1000, 100])),
          on(HAIKU, call('msg_2', [2, 2000, 200])),
          resultWith([3, 3000, 300, 30], {
            [OPUS]: [1, 1000, 100, 10],
            [HAIKU]: [2, 2000, 200, 20],
          }),
        ]);

        const fallback = spans.find((s) => s.attributes['llm.model_name'] === HAIKU)!;
        assert.equal(fallback.attributes['llm.token_count.completion'], 1);
        assert.deepEqual(unattributed(spans), [
          [NAME, OPUS, 0, 0, 0, 9],
          [NAME, HAIKU, 0, 0, 0, 19],
        ]);
      });
    });
  });

  describe('denied tool calls', () => {
    // A message, or something that happens between two messages, such as a hook.
    type Step = object | ((params: QueryParams) => unknown);
    const STOPPED = "The user doesn't want to proceed with this tool use.";

    const start =
      (id: string, name = 'Bash', agentId?: string): Step =>
      (params: QueryParams) =>
        runHooks(params, 'PreToolUse', { tool_name: name, tool_input: {}, agent_id: agentId }, id);
    const finish =
      (id: string, event: string, input: HookInput): Step =>
      (params: QueryParams) =>
        runHooks(params, event, input, id);
    const results = (blocks: unknown, rest: object = {}) => ({
      type: 'user',
      message: { role: 'user', content: blocks },
      parent_tool_use_id: null,
      ...rest,
    });
    const refused = (id: string, content: unknown) => ({
      type: 'tool_result',
      tool_use_id: id,
      content,
      is_error: true,
    });

    async function run(steps: Step[], error?: Error) {
      const sdk = {
        async *query(params: QueryParams) {
          for (const step of steps) {
            if (typeof step === 'function') await step(params);
            else yield step;
          }
          if (error) throw error;
        },
      };
      wireClaudeAgentSDKInstrumentation(sdk);
      await exhaustQuery(sdk);
      return exporter.getFinishedSpans();
    }

    // Id, status code, status message and output of each tool span, in the order they ended.
    const tools = (spans = exporter.getFinishedSpans()) =>
      spans
        .filter((s) => s.attributes['openinference.span.kind'] === 'TOOL')
        .map((s) => [
          s.attributes['gen_ai.tool.call.id'],
          s.status.code,
          s.status.message,
          s.attributes['output.value'],
        ]);

    it('ends a denied call with the reason when the denial arrives', async () => {
      let afterDenial: unknown;
      let deniedAt = 0;
      const spans = await run([
        start('denied'),
        start('running'),
        results([refused('denied', 'Ask finance first.')]),
        async () => {
          afterDenial = tools();
          deniedAt = Date.now();
          await sleep(20);
        },
        finish('running', 'PostToolUse', { tool_response: 'fine' }),
        // Claude tries again, and this time it may.
        start('retry'),
        finish('retry', 'PostToolUse', { tool_response: 'done' }),
        { type: 'result', subtype: 'success', permission_denials: [{ tool_use_id: 'denied' }] },
      ]);

      const denied = ['denied', 2, 'Ask finance first.', 'Ask finance first.'];
      assert.deepEqual(afterDenial, [denied]);
      assert.deepEqual(tools(spans), [
        denied,
        ['running', 1, undefined, 'fine'],
        ['retry', 1, undefined, 'done'],
      ]);
      const span = spans.find((s) => s.attributes['gen_ai.tool.call.id'] === 'denied')!;
      assert.ok(spanEndMs(span) <= deniedAt + 1);
      // The app shows the type next to the reason.
      const [exception] = span.events;
      assert.equal(exception?.attributes?.['exception.type'], 'Error');
      assert.equal(exception?.attributes?.['exception.message'], 'Ask finance first.');
    });

    it('ends a call that is denied inside a subagent under that subagent', async () => {
      const spans = await run([
        start('agent', 'Agent'),
        (params: QueryParams) =>
          runHooks(params, 'SubagentStart', { agent_id: 'a1', agent_type: 'x' }, 'agent'),
        start('denied', 'Write', 'a1'),
        results([refused('denied', 'No.')], { parent_tool_use_id: 'agent' }),
        finish('agent', 'PostToolUse', { tool_response: { content: 'done' } }),
      ]);

      const denied = spans.find((s) => s.attributes['gen_ai.tool.call.id'] === 'denied')!;
      const subagent = spans.find((s) => s.name === 'Subagent')!;
      assert.equal(denied.parentSpanContext?.spanId, subagent.spanContext().spanId);
      assert.deepEqual(tools(spans)[0], ['denied', 2, 'No.', 'No.']);
      assert.ok(spanEndMs(denied) <= spanEndMs(subagent));
    });

    it('puts a subagent under the call that started it, not under one denied before', async () => {
      const spans = await run([
        start('denied', 'Agent'),
        results([refused('denied', 'No.')]),
        start('agent', 'Agent'),
        (params: QueryParams) => runHooks(params, 'SubagentStart', { agent_id: 'a1' }, 'raw-id'),
        finish('agent', 'PostToolUse', { tool_response: { content: 'done' } }),
      ]);

      const agent = spans.find((s) => s.attributes['gen_ai.tool.call.id'] === 'agent')!;
      const subagent = spans.find((s) => s.name === 'Subagent')!;
      assert.equal(subagent.parentSpanContext?.spanId, agent.spanContext().spanId);
    });

    it('keeps what the hooks recorded for calls that ran', async () => {
      const ok = { type: 'tool_result', content: 'text for the model' };
      const spans = await run([
        start('failed'),
        finish('failed', 'PostToolUseFailure', { error: 'Exit code 3' }),
        results([refused('failed', 'Exit code 3, with more for the model')]),
        start('ok'),
        finish('ok', 'PostToolUse', { tool_response: { stdout: 'fine' } }),
        results([{ ...ok, tool_use_id: 'ok', is_error: false }]),
        // Older Agent SDK versions send a result before they run its hook.
        start('late-hook'),
        results([{ ...ok, tool_use_id: 'late-hook', is_error: false }]),
        finish('late-hook', 'PostToolUse', { tool_response: { stdout: 'late' } }),
        // The call goes on after this result.
        start('detached'),
        results([{ ...ok, tool_use_id: 'detached' }], {
          tool_use_result: { detachedToolCall: true },
        }),
        finish('detached', 'PostToolUse', { tool_response: 'found' }),
      ]);

      assert.deepEqual(tools(spans), [
        ['failed', 2, 'Exit code 3', undefined],
        ['ok', 1, undefined, '{"stdout":"fine"}'],
        ['late-hook', 1, undefined, '{"stdout":"late"}'],
        ['detached', 1, undefined, 'found'],
      ]);
    });

    it('tells a denied call from the running ones that its interrupt stops', async () => {
      let deniedAt = 0;
      const stopped = { tool_use_result: 'User rejected tool use' };
      const spans = await run([
        start('running'),
        start('denied'),
        results([refused('denied', STOPPED)], stopped),
        results([refused('running', STOPPED)], stopped),
        async () => {
          deniedAt = Date.now();
          await sleep(20);
        },
        {
          type: 'result',
          subtype: 'error_during_execution',
          permission_denials: [{ tool_use_id: 'denied' }],
        },
      ]);

      assert.deepEqual(tools(spans), [
        ['denied', 2, STOPPED, STOPPED],
        ['running', 1, undefined, undefined],
      ]);
      const span = spans.find((s) => s.attributes['gen_ai.tool.call.id'] === 'denied')!;
      assert.ok(spanEndMs(span) <= deniedAt + 1);
    });

    it('leaves calls without a result to the end of the query', async () => {
      const denials = { permission_denials: [{ tool_use_id: 'running' }, null, {}] };
      await assert.rejects(
        run(
          [
            start('running'),
            { type: 'result', subtype: 'error_max_budget_usd', ...denials },
            { type: 'result', subtype: 'success', permission_denials: 'none' },
          ],
          new Error('Reached maximum budget'),
        ),
      );

      assert.deepEqual(tools(), [['running', 2, 'Reached maximum budget', undefined]]);
    });

    it('takes denials of any shape', async () => {
      const long = 'R'.repeat(200_000);
      const parts = [{ type: 'text', text: 'No.' }];
      const circular: Record<string, unknown> = {};
      circular.self = circular;
      const frozen = results(Object.freeze([Object.freeze(refused('frozen', 'No.'))]));
      Object.freeze(frozen.message);
      const spans = await run([
        ...['long', 'array', 'empty', 'none', 'circular', 'frozen'].map((id) => start(id)),
        results('a plain text message'),
        results(undefined),
        results([null, 'text', { type: 'text', text: 'hi' }, { type: 'tool_result' }]),
        results([refused('unknown', 'No.'), { ...refused('x', 'No.'), tool_use_id: undefined }]),
        results([refused('long', long), refused('array', parts), refused('empty', '')]),
        results([refused('none', undefined), refused('circular', circular)]),
        Object.freeze(frozen),
        // A repeated result changes nothing.
        results([refused('long', 'again')]),
      ]);

      assert.deepEqual(tools(spans), [
        ['long', 2, long, long],
        ['array', 2, JSON.stringify(parts), JSON.stringify(parts)],
        ['empty', 2, '', ''],
        ['none', 2, undefined, undefined],
        ['circular', 2, undefined, undefined],
        ['frozen', 2, 'No.', 'No.'],
      ]);
    });
  });
});
