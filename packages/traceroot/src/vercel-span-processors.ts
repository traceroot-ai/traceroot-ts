// src/vercel-span-processors.ts
//
// The two span processors of @arizeai/openinference-vercel 2.x (Apache-2.0), built on this
// package's own @opentelemetry/sdk-trace-base. Upstream's entry point loads sdk-trace-base without
// declaring it, so it crashes on import whenever the package manager does not hoist that package.
// The attribute mapping still comes from upstream, through its public ./utils entry.
import { SpanStatusCode, type Context } from '@opentelemetry/api';
import {
  BatchSpanProcessor,
  SimpleSpanProcessor,
  type BufferConfig,
  type ReadableSpan,
  type Span,
  type SpanExporter,
} from '@opentelemetry/sdk-trace-base';
import { addOpenInferenceAttributesToSpan } from '@arizeai/openinference-vercel/utils';

type Aggregate = { active: number; failed: boolean; message?: string; isAISDK: boolean };
type Mutable = { name: string; status: { code: SpanStatusCode; message?: string } };

function isAISDKSpan(span: ReadableSpan): boolean {
  const { 'operation.name': name, 'ai.operationId': id } = span.attributes;
  return (
    (typeof name === 'string' && name.startsWith('ai.')) ||
    (typeof id === 'string' && id.startsWith('ai.')) ||
    Object.keys(span.attributes).some((key) => key.startsWith('gen_ai.') || key.startsWith('ai.'))
  );
}

function errorOf(span: ReadableSpan): { message?: string } | undefined {
  if (span.status.code === SpanStatusCode.ERROR) return { message: span.status.message };
  if (span.attributes['ai.response.finishReason'] === 'error')
    return { message: 'ai.response.finishReason=error' };
  const reasons = span.attributes['gen_ai.response.finish_reasons'];
  if (Array.isArray(reasons) && (reasons as unknown[]).includes('error'))
    return { message: 'gen_ai.response.finish_reasons includes error' };
  return span.events.some((event) => event.name === 'exception')
    ? { message: 'exception' }
    : undefined;
}

/** Renames AI SDK roots to their operation name and settles the status of AI SDK spans. */
class AISDKTraces {
  private readonly traces = new Map<string, Aggregate>();

  onStart(span: Span): void {
    const { traceId } = span.spanContext();
    const trace = this.traces.get(traceId);
    if (trace) trace.active += 1;
    else this.traces.set(traceId, { active: 1, failed: false, isAISDK: false });
  }

  onEnd(span: ReadableSpan): void {
    addOpenInferenceAttributesToSpan(span);
    const { traceId } = span.spanContext();
    const trace = this.traces.get(traceId);
    const isAISDK = isAISDKSpan(span);
    const isRoot = span.parentSpanId == null;
    // Ended spans refuse updateName() and setStatus(), so write the fields directly.
    const ended = span as unknown as Mutable;
    if (trace) {
      trace.isAISDK ||= isAISDK;
      const error = trace.isAISDK ? errorOf(span) : undefined;
      if (error) {
        trace.failed = true;
        trace.message ??= error.message;
      }
    }
    const operation = span.attributes['operation.name'];
    if (isRoot && isAISDK && typeof operation === 'string' && operation.length > 0) {
      // Keep a framework's own ai.* name when operation.name is something unrelated.
      if (!(span.name.startsWith('ai.') && !operation.startsWith('ai.'))) ended.name = operation;
    }
    if (!trace) return;
    if (trace.isAISDK && isAISDK && span.status.code === SpanStatusCode.UNSET) {
      ended.status =
        isRoot && trace.failed
          ? { code: SpanStatusCode.ERROR, message: trace.message }
          : { code: SpanStatusCode.OK };
    }
    trace.active -= 1;
    if (trace.active <= 0) this.traces.delete(traceId);
  }

  clear(): void {
    this.traces.clear();
  }
}

export class OpenInferenceSimpleSpanProcessor extends SimpleSpanProcessor {
  private readonly traces = new AISDKTraces();
  constructor({ exporter }: { exporter: SpanExporter }) {
    super(exporter);
  }
  onStart(span: Span, parentContext: Context): void {
    this.traces.onStart(span);
    super.onStart(span, parentContext);
  }
  onEnd(span: ReadableSpan): void {
    this.traces.onEnd(span);
    super.onEnd(span);
  }
  async shutdown(): Promise<void> {
    this.traces.clear();
    return super.shutdown();
  }
  async forceFlush(): Promise<void> {
    this.traces.clear();
    return super.forceFlush();
  }
}

export class OpenInferenceBatchSpanProcessor extends BatchSpanProcessor {
  private readonly traces = new AISDKTraces();
  constructor({ exporter, config }: { exporter: SpanExporter; config?: BufferConfig }) {
    super(exporter, config);
  }
  onStart(span: Span, parentContext: Context): void {
    this.traces.onStart(span);
    super.onStart(span, parentContext);
  }
  onEnd(span: ReadableSpan): void {
    this.traces.onEnd(span);
    super.onEnd(span);
  }
  async shutdown(): Promise<void> {
    this.traces.clear();
    return super.shutdown();
  }
  async forceFlush(): Promise<void> {
    this.traces.clear();
    return super.forceFlush();
  }
}
