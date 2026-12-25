import { afterEach, beforeEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { SpanStatusCode } from '@opentelemetry/api';
import { InMemorySpanExporter, SimpleSpanProcessor } from '@opentelemetry/sdk-trace-base';
import { NodeTracerProvider } from '@opentelemetry/sdk-trace-node';
import { wireInstrumentations } from '../src/instrumentation';
import { wireOllamaInstrumentation } from '../src/ollama';
import { _resetForTesting } from '../src/traceroot';

describe('wireOllamaInstrumentation()', () => {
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

  it('traces non-streaming chat() with model, IO, and token usage', async () => {
    const mockOllama = {
      async chat(req: { model: string; messages: unknown[] }) {
        return {
          model: req.model,
          message: { role: 'assistant', content: 'Hello from llama!' },
          done: true,
          prompt_eval_count: 12,
          eval_count: 5,
        };
      },
      async generate() {
        throw new Error('unused');
      },
    };

    wireInstrumentations({ ollama: mockOllama });

    const res = (await mockOllama.chat({
      model: 'llama3.2',
      messages: [{ role: 'user', content: 'Hi' }],
    })) as { message: { content: string } };

    assert.equal(res.message.content, 'Hello from llama!');
    const spans = exporter.getFinishedSpans();
    assert.equal(spans.length, 1);
    const span = spans[0];
    assert.equal(span.name, 'ollama.chat');
    assert.equal(span.attributes['openinference.span.kind'], 'LLM');
    assert.equal(span.attributes['llm.model_name'], 'llama3.2');
    assert.equal(span.attributes['llm.token_count.prompt'], 12);
    assert.equal(span.attributes['llm.token_count.completion'], 5);
    assert.equal(span.attributes['llm.token_count.total'], 17);
    assert.ok(String(span.attributes['input.value']).includes('Hi'));
    assert.ok(String(span.attributes['output.value']).includes('Hello from llama!'));
  });

  it('traces streaming chat() and preserves abort() and early break cleanup', async () => {
    let aborted = false;
    let cleanedUp = false;

    const mockOllama = {
      async chat() {
        async function* gen() {
          try {
            yield {
              model: 'llama3.2',
              message: { role: 'assistant', content: 'Hel' },
              done: false,
            };
            yield {
              model: 'llama3.2',
              message: { role: 'assistant', content: 'lo' },
              done: true,
              prompt_eval_count: 8,
              eval_count: 2,
            };
          } finally {
            cleanedUp = true;
          }
        }
        const stream = gen() as AsyncGenerator<unknown> & { abort?: () => void };
        stream.abort = () => {
          aborted = true;
        };
        return stream;
      },
    };

    wireOllamaInstrumentation(mockOllama);

    const stream = await (
      mockOllama.chat as (req: unknown) => Promise<AsyncIterable<unknown> & { abort?: () => void }>
    )({
      model: 'llama3.2',
      messages: [{ role: 'user', content: 'Hi' }],
      stream: true,
    });

    const chunks: string[] = [];
    for await (const chunk of stream) {
      chunks.push((chunk as { message: { content: string } }).message.content);
    }
    assert.deepEqual(chunks, ['Hel', 'lo']);
    assert.equal(cleanedUp, true);

    const spans = exporter.getFinishedSpans();
    assert.equal(spans.length, 1);
    assert.equal(spans[0].attributes['llm.token_count.prompt'], 8);
    assert.equal(spans[0].attributes['llm.token_count.completion'], 2);
    assert.ok(String(spans[0].attributes['output.value']).includes('"content":"Hello"'));

    // Early break aborts the source stream, closes inner generator, and ends span
    cleanedUp = false;
    aborted = false;
    const stream2 = await (mockOllama.chat as (req: unknown) => Promise<AsyncIterable<unknown>>)({
      model: 'llama3.2',
      messages: [{ role: 'user', content: 'Stop' }],
      stream: true,
    });
    for await (const _chunk of stream2) {
      break;
    }
    assert.equal(aborted, true);
    assert.equal(cleanedUp, true);
    assert.equal(exporter.getFinishedSpans().length, 2);

    // Calling abort() on an active stream closes inner iterator and ends the span with error status
    aborted = false;
    cleanedUp = false;
    const stream3 = await (
      mockOllama.chat as (req: unknown) => Promise<AsyncIterable<unknown> & { abort?: () => void }>
    )({
      model: 'llama3.2',
      messages: [{ role: 'user', content: 'Abort' }],
      stream: true,
    });
    const iter3 = stream3[Symbol.asyncIterator]();
    await iter3.next();
    stream3.abort?.();
    await new Promise((r) => setTimeout(r, 0));
    assert.equal(aborted, true);
    assert.equal(cleanedUp, true);
    const spansAfterAbort = exporter.getFinishedSpans();
    assert.equal(spansAfterAbort.length, 3);
    assert.equal(spansAfterAbort[2].status.code, SpanStatusCode.ERROR);
    assert.equal(spansAfterAbort[2].status.message, 'Stream aborted');
  });

  it('traces generate() (regular and streaming)', async () => {
    const mockOllama = {
      async generate(req: { model: string; prompt: string; stream?: boolean }) {
        if (req.stream) {
          return (async function* () {
            yield { model: req.model, response: 'foo', done: false };
            yield {
              model: req.model,
              response: 'bar',
              done: true,
              prompt_eval_count: 4,
              eval_count: 2,
            };
          })();
        }
        return {
          model: req.model,
          response: '42',
          done: true,
          prompt_eval_count: 3,
          eval_count: 1,
        };
      },
    };

    wireOllamaInstrumentation(mockOllama);

    const single = (await mockOllama.generate({ model: 'qwen3', prompt: '6*7?' })) as {
      response: string;
    };
    assert.equal(single.response, '42');

    const stream = (await mockOllama.generate({
      model: 'qwen3',
      prompt: 'say foobar',
      stream: true,
    })) as AsyncIterable<unknown>;
    for await (const _c of stream) {
      // drain
    }

    const spans = exporter.getFinishedSpans();
    assert.equal(spans.length, 2);
    assert.equal(spans[0].name, 'ollama.generate');
    assert.equal(spans[0].attributes['output.value'], '"42"');
    assert.equal(spans[1].attributes['output.value'], '"foobar"');
    assert.equal(spans[1].attributes['llm.token_count.prompt'], 4);
    assert.equal(spans[1].attributes['llm.token_count.completion'], 2);
  });

  it('records errors on rejected calls and stream failures', async () => {
    const mockOllama = {
      async chat() {
        throw new Error('connection refused');
      },
      async generate() {
        return (async function* () {
          yield { model: 'llama3.2', response: 'partial', done: false };
          throw new Error('stream reset');
        })();
      },
    };

    wireOllamaInstrumentation(mockOllama);

    await assert.rejects(() => mockOllama.chat(), /connection refused/);

    const stream = (await (
      mockOllama.generate as (req: unknown) => Promise<AsyncIterable<unknown>>
    )({ model: 'llama3.2', prompt: 'hi', stream: true })) as AsyncIterable<unknown>;
    await assert.rejects(async () => {
      for await (const _c of stream) {
        // iterate until error
      }
    }, /stream reset/);

    const spans = exporter.getFinishedSpans();
    assert.equal(spans.length, 2);
    assert.equal(spans[0].status.code, SpanStatusCode.ERROR);
    assert.equal(spans[0].status.message, 'connection refused');
    assert.equal(spans[1].status.code, SpanStatusCode.ERROR);
    assert.equal(spans[1].status.message, 'stream reset');
  });

  it('instruments { Ollama } class prototype and avoids double-wrapping', async () => {
    class FakeOllama {
      async chat(req: { model: string; messages: unknown[] }) {
        return { model: req.model, message: { role: 'assistant', content: 'ok' } };
      }
    }
    const defaultClient = new FakeOllama();
    const mod = { default: defaultClient, Ollama: FakeOllama };

    wireOllamaInstrumentation(mod);
    wireOllamaInstrumentation(mod);

    const customClient = new FakeOllama();
    wireOllamaInstrumentation(customClient);
    await customClient.chat({ model: 'mistral', messages: [{ role: 'user', content: 'hey' }] });

    // Also verify wiring an unpatched client instance directly works independently
    class UnpatchedClient {
      async chat(req: { model: string; messages: unknown[] }) {
        return { model: req.model, message: { role: 'assistant', content: 'direct' } };
      }
    }
    const directClient = new UnpatchedClient();
    wireOllamaInstrumentation(directClient);
    await directClient.chat({ model: 'gemma3', messages: [{ role: 'user', content: 'hi' }] });

    const spans = exporter.getFinishedSpans();
    assert.equal(spans.length, 2);
    assert.equal(spans[0].attributes['llm.model_name'], 'mistral');
    assert.equal(spans[1].attributes['llm.model_name'], 'gemma3');
  });

  it('ignores non-finite or negative token counts', async () => {
    const mockOllama = {
      async generate(req: { model: string; prompt: string }) {
        return {
          model: req.model,
          response: 'ok',
          prompt_eval_count: -5,
          eval_count: Number.NaN,
        };
      },
    };

    wireOllamaInstrumentation(mockOllama);
    await mockOllama.generate({ model: 'llama3.2', prompt: 'hi' });

    const spans = exporter.getFinishedSpans();
    assert.equal(spans.length, 1);
    assert.equal(spans[0].attributes['llm.token_count.prompt'], undefined);
    assert.equal(spans[0].attributes['llm.token_count.completion'], undefined);
  });
});
