import { context, SpanStatusCode, trace, type Span } from '@opentelemetry/api';
import { applyIO, applyModel, applyUsage } from './attributes';
import { OI_SPAN_KIND } from './constants';

type MethodKind = 'chat' | 'generate';

interface OllamaRequest {
  model?: string;
  messages?: unknown;
  prompt?: string;
  system?: string;
  stream?: boolean;
  [key: string]: unknown;
}

interface OllamaChunk {
  model?: string;
  message?: { role?: string; content?: string; tool_calls?: unknown[] };
  response?: string;
  done?: boolean;
  prompt_eval_count?: number;
  eval_count?: number;
}

type OllamaMethod = (request: OllamaRequest, ...rest: unknown[]) => Promise<unknown>;
type PatchTarget = Record<string, unknown>;

const patched = new WeakSet<object>();

function recordError(span: Span, err: unknown): void {
  span.recordException(err instanceof Error ? err : new Error(String(err)));
  span.setStatus({
    code: SpanStatusCode.ERROR,
    message: err instanceof Error ? err.message : String(err),
  });
}

function buildInput(kind: MethodKind, req: OllamaRequest | undefined): unknown {
  if (!req) return undefined;
  if (kind === 'chat') {
    return req.messages !== undefined ? { model: req.model, messages: req.messages } : req;
  }
  return {
    model: req.model,
    prompt: req.prompt,
    ...(req.system !== undefined ? { system: req.system } : {}),
  };
}

function finalizeSpan(
  span: Span,
  model: string | undefined,
  output: unknown,
  promptTokens: number | undefined,
  completionTokens: number | undefined,
): void {
  applyModel(span, model);
  if (output !== undefined) applyIO(span, { output });
  if (promptTokens !== undefined || completionTokens !== undefined) {
    applyUsage(span, { input: promptTokens, output: completionTokens });
  }
  span.end();
}

function isAsyncIterable(
  value: unknown,
): value is AsyncIterable<OllamaChunk> & { abort?: () => void } {
  return (
    typeof value === 'object' &&
    value !== null &&
    Symbol.asyncIterator in value &&
    typeof (value as AsyncIterable<unknown>)[Symbol.asyncIterator] === 'function'
  );
}

function wrapStream(
  stream: AsyncIterable<OllamaChunk> & { abort?: () => void },
  span: Span,
  kind: MethodKind,
  initialModel: string | undefined,
): AsyncIterable<OllamaChunk> & { abort?: () => void } {
  const inner = stream[Symbol.asyncIterator]();
  let model = initialModel;
  let text = '';
  let role: string | undefined;
  let toolCalls: unknown[] | undefined;
  let promptTokens: number | undefined;
  let completionTokens: number | undefined;
  let settled = false;
  let closed = false;

  const finish = () => {
    if (settled) return;
    settled = true;
    const output =
      kind === 'chat'
        ? {
            role: role ?? 'assistant',
            content: text,
            ...(toolCalls ? { tool_calls: toolCalls } : {}),
          }
        : text;
    finalizeSpan(span, model, output, promptTokens, completionTokens);
  };

  const iterator: AsyncIterator<OllamaChunk> & AsyncIterable<OllamaChunk> & { abort?: () => void } =
    {
      [Symbol.asyncIterator]() {
        return iterator;
      },
      async next() {
        try {
          const step = await inner.next();
          if (step.done) {
            closed = true;
            finish();
            return step;
          }
          const chunk = step.value;
          if (chunk?.model) model = chunk.model;
          if (kind === 'chat') {
            if (chunk?.message?.role) role = chunk.message.role;
            if (typeof chunk?.message?.content === 'string') text += chunk.message.content;
            if (Array.isArray(chunk?.message?.tool_calls) && chunk.message.tool_calls.length > 0) {
              toolCalls = [...(toolCalls ?? []), ...chunk.message.tool_calls];
            }
          } else if (typeof chunk?.response === 'string') {
            text += chunk.response;
          }
          if (typeof chunk?.prompt_eval_count === 'number') promptTokens = chunk.prompt_eval_count;
          if (typeof chunk?.eval_count === 'number') completionTokens = chunk.eval_count;
          return step;
        } catch (err) {
          closed = true;
          if (!settled) {
            settled = true;
            recordError(span, err);
            span.end();
          }
          throw err;
        }
      },
      async return(value?: unknown) {
        try {
          if (!closed && typeof inner.return === 'function') {
            closed = true;
            return await inner.return(value);
          }
          return { value: value as OllamaChunk, done: true as const };
        } finally {
          finish();
        }
      },
      async throw(err?: unknown) {
        closed = true;
        if (!settled) {
          settled = true;
          recordError(span, err);
          span.end();
        }
        if (typeof inner.throw === 'function') {
          return await inner.throw(err);
        }
        throw err;
      },
    };

  if (typeof stream.abort === 'function') {
    iterator.abort = () => stream.abort!();
  }
  return iterator;
}

function wrapMethod(target: PatchTarget, kind: MethodKind): void {
  const original = target[kind];
  if (typeof original !== 'function') return;

  target[kind] = async function (this: unknown, ...args: unknown[]) {
    const req = args[0] as OllamaRequest | undefined;
    const span = trace.getTracer('@traceroot-ai/ollama').startSpan(`ollama.${kind}`, {
      attributes: { [OI_SPAN_KIND]: 'LLM' },
    });
    applyModel(span, req?.model);
    applyIO(span, { input: buildInput(kind, req) });

    try {
      const result = await context.with(trace.setSpan(context.active(), span), () =>
        (original as OllamaMethod).apply(this, args as [OllamaRequest, ...unknown[]]),
      );

      if (isAsyncIterable(result)) {
        return wrapStream(result, span, kind, req?.model);
      }

      const res = result as OllamaChunk | undefined;
      const output = kind === 'chat' ? (res?.message ?? res) : (res?.response ?? res);
      finalizeSpan(span, res?.model ?? req?.model, output, res?.prompt_eval_count, res?.eval_count);
      return result;
    } catch (err) {
      recordError(span, err);
      span.end();
      throw err;
    }
  };
}

function collectTargets(moduleRef: unknown): PatchTarget[] {
  if (typeof moduleRef !== 'object' || moduleRef === null) return [];
  const mod = moduleRef as Record<string, unknown>;
  const unwrapped =
    typeof mod.default === 'object' && mod.default !== null
      ? (mod.default as Record<string, unknown>)
      : mod;

  const targets: PatchTarget[] = [];
  const seen = new Set<object>();
  const add = (obj: unknown) => {
    if (typeof obj === 'object' && obj !== null && !seen.has(obj)) {
      seen.add(obj);
      targets.push(obj as PatchTarget);
    }
  };

  const OllamaCtor = (mod.Ollama ?? unwrapped.Ollama) as { prototype?: unknown } | undefined;
  if (OllamaCtor?.prototype) add(OllamaCtor.prototype);

  for (const candidate of [unwrapped, mod]) {
    if (
      (typeof candidate.chat === 'function' || typeof candidate.generate === 'function') &&
      (!OllamaCtor?.prototype || !Object.is(Object.getPrototypeOf(candidate), OllamaCtor.prototype))
    ) {
      add(candidate);
    }
  }
  return targets;
}

/**
 * Instruments the native `ollama` npm package (`chat` and `generate`, regular and streaming).
 * Accepts the default `ollama` instance, the module namespace (`import * as ollama from 'ollama'`),
 * `{ Ollama }`, or an individual `new Ollama()` client instance.
 */
export function wireOllamaInstrumentation(moduleRef: unknown): void {
  for (const target of collectTargets(moduleRef)) {
    if (patched.has(target)) continue;
    patched.add(target);
    wrapMethod(target, 'chat');
    wrapMethod(target, 'generate');
  }
}
