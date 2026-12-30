// A BigInt anywhere in a captured value (a database id, a token amount) made JSON.stringify throw,
// so the whole input, output or metadata was dropped from the span, and in the OpenAI Agents
// processor the throw left the span open. It is recorded as its decimal string instead, and the
// rest of the value is kept.
import { afterEach, beforeEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { runInNewContext } from 'node:vm';
import { ROOT_CONTEXT, trace } from '@opentelemetry/api';
import { InMemorySpanExporter, SimpleSpanProcessor } from '@opentelemetry/sdk-trace-base';
import { NodeTracerProvider } from '@opentelemetry/sdk-trace-node';
import * as agents from '@openai/agents';
import { observe } from '../src/observe';
import { startSpan } from '../src/spans';
import { updateCurrentSpan, updateCurrentTrace } from '../src/context';
import { trySerialize } from '../src/attributes';
import { wireClaudeAgentSDKInstrumentation } from '../src/claude-agent-sdk';
import { closeLlmSpan, closeToolSpan, openLlmSpan, openToolSpan } from '../src/pi';
import { getSpanAttributes, OpenAIAgentsProcessor } from '../src/openai-agents';
import { _resetForTesting } from '../src/traceroot';
import { assistantMessage } from './pi-test-helpers';

const ORDER = { id: 12345678901234567890n, item: 'book' };
const ORDER_JSON = '{"id":"12345678901234567890","item":"book"}';

describe('a captured value holding a BigInt', () => {
  let exporter: InMemorySpanExporter;
  let provider: NodeTracerProvider;

  beforeEach(() => {
    exporter = new InMemorySpanExporter();
    provider = new NodeTracerProvider();
    provider.addSpanProcessor(new SimpleSpanProcessor(exporter));
    provider.register();
  });

  afterEach(async () => {
    await provider.shutdown();
    exporter.reset();
    _resetForTesting();
  });

  const attribute = (key: string) => exporter.getFinishedSpans()[0].attributes[key];

  it('observe() records it in the input', async () => {
    await observe({ name: 'lookup' }, async (order: typeof ORDER) => order.item, ORDER);
    assert.equal(attribute('input.value'), ORDER_JSON);
  });

  it('observe() records it in the output', async () => {
    await observe({ name: 'lookup' }, async () => ORDER);
    assert.equal(attribute('output.value'), ORDER_JSON);
  });

  it('observe() records it in the output of an async generator', async () => {
    async function* orders() {
      yield ORDER;
    }
    for await (const _ of observe({ name: 'stream' }, orders));
    assert.equal(attribute('output.value'), `[${ORDER_JSON}]`);
  });

  it('startSpan() records it in the input and Span.update() in the metadata', () => {
    startSpan({ name: 'lookup', input: ORDER }).update({ metadata: ORDER }).end();
    assert.equal(attribute('input.value'), ORDER_JSON);
    assert.equal(attribute('traceroot.span.metadata'), ORDER_JSON);
  });

  it('updateCurrentSpan() records it in the metadata and the prompt', async () => {
    await observe({ name: 'lookup' }, async () => {
      updateCurrentSpan({ metadata: ORDER, prompt: [ORDER] });
    });
    assert.equal(attribute('traceroot.span.metadata'), ORDER_JSON);
    assert.equal(attribute('traceroot.llm.prompt'), `[${ORDER_JSON}]`);
  });

  it('updateCurrentTrace() records it in the metadata', async () => {
    await observe({ name: 'lookup' }, async () => {
      updateCurrentTrace({ metadata: ORDER });
    });
    assert.equal(attribute('traceroot.trace.metadata'), ORDER_JSON);
  });

  it('a boxed BigInt is recorded too', () => {
    assert.equal(trySerialize({ id: Object(5n) }), '{"id":"5"}');
  });

  it('a boxed BigInt from another realm is recorded too', () => {
    assert.equal(trySerialize({ id: runInNewContext('Object(5n)') }), '{"id":"5"}');
  });

  it('a value that fails for another reason is not walked a second time', () => {
    let reads = 0;
    const cyclic: Record<string, unknown> = {
      get counted() {
        reads += 1;
        return 1;
      },
    };
    cyclic.self = cyclic;
    assert.equal(trySerialize(cyclic), undefined);
    assert.equal(reads, 1);
  });

  it('the Claude Agent SDK instrumentation records it in tool input and output', async () => {
    type Hook = (input: Record<string, unknown>, toolUseId?: string) => Promise<unknown>;
    type Params = { options?: { hooks?: Record<string, Array<{ hooks: Hook[] }>> } };
    const runHooks = async (params: Params, event: string, input: Record<string, unknown>) => {
      for (const matcher of params.options?.hooks?.[event] ?? []) {
        for (const hook of matcher.hooks) {
          await hook({ ...input, hook_event_name: event, tool_use_id: 'toolu_1' }, 'toolu_1');
        }
      }
    };
    const sdk = {
      async *query(params: Params) {
        await runHooks(params, 'PreToolUse', { tool_name: 'lookup', tool_input: ORDER });
        await runHooks(params, 'PostToolUse', { tool_name: 'lookup', tool_response: ORDER });
        yield { type: 'result', result: 'done' };
      },
    };
    wireClaudeAgentSDKInstrumentation(sdk);
    for await (const _ of sdk.query({ options: {} }));
    const tool = exporter.getFinishedSpans().find((s) => s.name === 'lookup')!;
    assert.equal(tool.attributes['input.value'], ORDER_JSON);
    assert.equal(tool.attributes['output.value'], ORDER_JSON);
  });

  it('the pi instrumentation records it in tool-call arguments and tool input and output', () => {
    const tracer = trace.getTracer('test');
    const message = assistantMessage({
      content: [{ type: 'toolCall', id: 't1', name: 'lookup', arguments: ORDER }],
      stopReason: 'toolUse',
    });
    closeLlmSpan(openLlmSpan(tracer, ROOT_CONTEXT, message), message, true);
    closeToolSpan(
      openToolSpan(tracer, ROOT_CONTEXT, 't1', 'lookup', ORDER, true),
      ORDER,
      false,
      true,
    );
    const [llm, tool] = exporter.getFinishedSpans();
    const output = JSON.parse(llm.attributes['output.value'] as string);
    assert.equal(output.tool_calls[0].function.arguments, ORDER_JSON);
    assert.equal(tool.attributes['input.value'], ORDER_JSON);
    assert.equal(tool.attributes['output.value'], ORDER_JSON);
  });

  it('the OpenAI Agents span attributes record it in model input and output', () => {
    const cases: [Parameters<typeof getSpanAttributes>[0], string][] = [
      [{ type: 'generation', input: [ORDER] }, 'input.value'],
      [{ type: 'generation', output: [ORDER] }, 'output.value'],
      [{ type: 'response', _input: [ORDER] }, 'input.value'],
      [{ type: 'response', _response: { output: [ORDER] } }, 'output.value'],
      [{ type: 'custom', name: 'lookup', data: ORDER }, 'input.value'],
    ];
    for (const [data, key] of cases) {
      const value = getSpanAttributes(data)[key] as string;
      assert.equal(value.replace(/^\[|\]$/g, ''), ORDER_JSON, `${data.type} ${key}`);
    }
  });

  it('the OpenAI Agents span attributes leave out data that cannot be serialized', () => {
    const cyclic: Record<string, unknown> = {};
    cyclic.self = cyclic;
    const attrs = getSpanAttributes({ type: 'custom', name: 'lookup', data: cyclic });
    assert.equal('input.value' in attrs, false);
  });

  it('the OpenAI Agents processor records it in custom span data and still ends the span', async () => {
    const processor = new OpenAIAgentsProcessor();
    agents.setTraceProcessors([processor]);
    await agents.withTrace('workflow', () =>
      agents.withCustomSpan(
        async (span) => {
          // Set while the span runs: @openai/agents serializes the data it was created with.
          span.spanData.data.id = ORDER.id;
        },
        { data: { name: 'lookup', data: { item: ORDER.item } } },
      ),
    );
    const custom = exporter.getFinishedSpans().find((s) => s.name === 'lookup');
    assert.ok(custom, 'the custom span was never ended');
    assert.equal(custom.attributes['input.value'], '{"item":"book","id":"12345678901234567890"}');
    const maps = processor as unknown as {
      spanMap: Map<string, unknown>;
      ctxMap: Map<string, unknown>;
    };
    assert.equal(maps.spanMap.size, 0);
    assert.equal(maps.ctxMap.size, 0);
  });
});
