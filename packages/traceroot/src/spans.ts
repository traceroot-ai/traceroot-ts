// src/spans.ts — imperative span handle API
import {
  context,
  Context,
  ProxyTracerProvider,
  trace,
  SpanStatusCode,
  Span as OtelSpan,
  Tracer,
} from '@opentelemetry/api';
import { isTracingSuppressed } from '@opentelemetry/core';
import { applyCommonAttributes, applyModel, applyUsage, applyIO, trySerialize } from './attributes';
import { OI_LLM_COST_TOTAL, SPAN_METADATA } from './constants';
import { StartSpanOptions, SpanUpdate } from './types';
import { TraceRoot } from './traceroot';
import {
  forcedTraceRootContext,
  shouldForceTraceId,
  warnIfForcingFailed,
  withForcedTraceId,
} from './trace-id';
import { contextWithoutProjectId, contextWithProjectId, shouldAttachProjectId } from './project-id';
import { inLocalEval } from './local-eval';

export interface Span {
  readonly spanId: string;
  readonly traceId: string;
  update(attrs: SpanUpdate): this;
  end(): void;
  // traceId and projectId are excluded: a child handle always parents to `this`,
  // so forcing a trace id through it can never work, and the project id is
  // inherited from the root — reject both at the type level.
  startSpan(options: Omit<StartSpanOptions, 'parent' | 'traceId' | 'projectId'>): Span;
  setError(err: unknown): this;
}

class TracerootSpan implements Span {
  // `tracer` is the tracer that created this span; child spans reuse it so a subtree
  // stays on the same provider (e.g. the private, non-exporting eval provider).
  constructor(
    readonly otelSpan: OtelSpan,
    private readonly tracer?: Tracer,
  ) {}
  get spanId(): string {
    return this.otelSpan.spanContext().spanId;
  }
  get traceId(): string {
    return this.otelSpan.spanContext().traceId;
  }
  update(attrs: SpanUpdate): this {
    if (attrs.name !== undefined) this.otelSpan.updateName(attrs.name);
    applyIO(this.otelSpan, { input: attrs.input, output: attrs.output });
    if (attrs.metadata !== undefined) {
      const s = trySerialize(attrs.metadata);
      if (s !== undefined) this.otelSpan.setAttribute(SPAN_METADATA, s);
    }
    if (attrs.model !== undefined || attrs.modelParameters !== undefined) {
      applyModel(this.otelSpan, attrs.model, attrs.modelParameters);
    }
    if (attrs.usage !== undefined) applyUsage(this.otelSpan, attrs.usage);
    if (attrs.cost !== undefined) this.otelSpan.setAttribute(OI_LLM_COST_TOTAL, attrs.cost);
    if (attrs.attributes !== undefined) this.otelSpan.setAttributes(attrs.attributes);
    return this;
  }
  end(): void {
    this.otelSpan.end();
  }
  startSpan(options: Omit<StartSpanOptions, 'parent' | 'traceId' | 'projectId'>): Span {
    return startSpan({ ...options, parent: this }, this.tracer);
  }
  setError(err: unknown): this {
    const exception = toException(err);
    this.otelSpan.recordException(exception);
    this.otelSpan.setStatus({ code: SpanStatusCode.ERROR, message: exception.message });
    return this;
  }
}

/**
 * A thrown value of any type as an Error for recordException(), never throwing: that would
 * replace the app's own error. Anything but an Error of this realm is copied into a new Error
 * (its message, name and stack, if strings), since OTel reads `code` and stringifies values it
 * cannot use, and either can throw. A Proxy's traps and String() on a null-prototype object throw.
 */
export function toException(err: unknown): Error {
  try {
    if (err instanceof Error) {
      // A Proxy passes instanceof too, so read what recordException() reads: a trap, or a
      // `code` without toString(), throws here into the catch rather than into the app.
      const { code } = err as { code?: { toString(): string } };
      void [code && code.toString(), err.name, err.message, err.stack];
      return err;
    }
    const e = err as { message?: unknown; name?: unknown; stack?: unknown } | null | undefined;
    const exception = new Error(typeof e?.message === 'string' ? e.message : String(err));
    if (typeof e?.name === 'string') exception.name = e.name;
    if (typeof e?.stack === 'string') exception.stack = e.stack;
    return exception;
  } catch {
    return new Error('[unreadable thrown value]');
  }
}

/** Wrap an existing OTel span (e.g. the active one) as a Span handle. */
export function wrapSpan(otel: OtelSpan): Span {
  return new TracerootSpan(otel);
}

// This provider never gets a delegate. Its spans do not reach an application-owned exporter.
export const _nonRecordingTracer = new ProxyTracerProvider().getTracer('traceroot-ts');

/** @internal Select the tracer for SDK-owned spans at the time the call starts. */
export function _getSdkTracer(): Tracer | undefined {
  return TraceRoot._isTurnedOff() ? undefined : trace.getTracer('traceroot-ts');
}

let _hasWarnedUninit = false;

// While > 0, startSpan()/observe() must NOT lazily initialize the global exporting
// provider. A local evaluation raises this for the duration of the run so that nested
// application spans (user startSpan/observe, auto-instrumentation) created during a
// local eval cannot bring up the OTLP exporter and leak to the network. This guard only
// covers the *lazy* case (no provider exists yet); once the app has ALREADY initialized
// tracing itself, the leak is closed by native OTel context suppression: the eval engine
// runs a local run's cases under context.with(suppressTracing(...)), so any span started on
// that context is non-recording and never exported. That mechanism is origin-scoped — a
// concurrent reported run on a different context still exports normally (traceroot-ai/traceroot#1969).
// A local run's cases are also marked in local-eval.ts, so one still running after the run returned
// (a cancelled run stops waiting for it) stays suppressed once the count is back to 0.
let _suppressGlobalAutoInitDepth = 0;
export function _pushSuppressGlobalAutoInit(): void {
  _suppressGlobalAutoInitDepth += 1;
}
export function _popSuppressGlobalAutoInit(): void {
  _suppressGlobalAutoInitDepth = Math.max(0, _suppressGlobalAutoInitDepth - 1);
}
export function _isGlobalAutoInitSuppressed(): boolean {
  return _suppressGlobalAutoInitDepth > 0 || inLocalEval();
}

/** @internal Whether spans are unrecorded by choice, so "initialize() was not called" would be wrong. */
export function _isTracingOffOnPurpose(): boolean {
  return TraceRoot._isTurnedOff() || isTracingSuppressed(context.active()) || inLocalEval();
}

export function startSpan(options: StartSpanOptions, tracerOverride?: Tracer): Span {
  // When a tracer is supplied (e.g. the eval engine's private, non-exporting tracer for
  // a local run), use it verbatim and do NOT touch the global exporting provider — this
  // is what keeps a local evaluation from initializing/exporting through the OTLP path.
  let tracer = tracerOverride;
  if (!tracer) {
    // Synchronous init guard — mirrors observe(). Unlike observe() (which is async
    // and can await a dynamic import), startSpan() is synchronous, so it must init
    // BEFORE creating the span or the first span would be dropped. initialize() is
    // synchronous and safe to call repeatedly.
    if (process.env['TRACEROOT_API_KEY'] && !_isGlobalAutoInitSuppressed()) {
      TraceRoot._autoInitialize();
    }
    tracer = _getSdkTracer() ?? _nonRecordingTracer;
  }

  if (options.traceId !== undefined && options.parent !== undefined) {
    throw new TypeError(
      '[traceroot] startSpan: traceId forces a new root and is mutually exclusive with parent.',
    );
  }
  if (options.projectId !== undefined && options.parent !== undefined) {
    throw new TypeError(
      '[traceroot] startSpan: projectId applies to a new root and is mutually exclusive with parent (children inherit it).',
    );
  }
  const forcedId = options.traceId;
  const attachedProjectId =
    options.projectId !== undefined && shouldAttachProjectId(options.projectId)
      ? options.projectId
      : undefined;
  const withProjectId = (base: Context): Context =>
    attachedProjectId !== undefined ? contextWithProjectId(base, attachedProjectId) : base;

  let otel: OtelSpan;
  if (forcedId !== undefined && shouldForceTraceId(forcedId)) {
    otel = withForcedTraceId(forcedId, () =>
      tracer.startSpan(options.name, undefined, withProjectId(forcedTraceRootContext())),
    );
    // A non-recording span (e.g. suppressed by a local eval run, same as any other sampler
    // decision) never gets the forced id — that is expected, not a forcing failure, so it
    // must not trip the "was another provider registered?" warning below.
    if (otel.isRecording()) warnIfForcingFailed(forcedId, otel);
  } else {
    const parentOtel = options.parent ? (options.parent as TracerootSpan).otelSpan : undefined;
    // Strip any ambient project id when parenting explicitly: a different root's
    // active scope must not leak onto this child — the processor's parent map
    // attributes it from the parent's own project id instead.
    const ctx = parentOtel
      ? contextWithoutProjectId(trace.setSpan(context.active(), parentOtel))
      : context.active();
    otel = tracer.startSpan(options.name, undefined, withProjectId(ctx));
  }
  // Only the DEFAULT tracer can be un-initialized by accident. A supplied tracer that does not
  // record is a deliberate choice by its caller (the eval engine's non-exporting tracer for a
  // local run), so telling that caller to call initialize() would be wrong advice. A DEFAULT
  // tracer that does not record because the active context is suppressed (any startSpan()/
  // observe() call made from inside a local run's task) is the same kind of deliberate choice,
  // just made via the context instead of via tracerOverride -- same exemption. Without a context
  // manager that suppression doesn't reach the task, so the local-run mark exempts it too.
  if (!tracerOverride && !otel.isRecording() && !_isTracingOffOnPurpose() && !_hasWarnedUninit) {
    _hasWarnedUninit = true;
    console.warn(
      '[traceroot] startSpan() called but TraceRoot.initialize() was not called. Spans will not be recorded.',
    );
  }
  if (otel.isRecording()) {
    applyCommonAttributes(
      otel,
      {
        type: options.type,
        metadata: options.metadata,
        tags: options.tags,
        sessionId: options.sessionId,
        userId: options.userId,
      },
      options.input !== undefined ? [options.input] : [],
    );
    if (options.model !== undefined || options.modelParameters !== undefined) {
      applyModel(otel, options.model, options.modelParameters);
    }
    if (options.attributes !== undefined) otel.setAttributes(options.attributes);
  }
  return new TracerootSpan(otel, tracerOverride);
}

/** Run fn with `span` as the active span so inner observe()/startSpan() nest under it. */
export function usingSpan<T>(span: Span, fn: () => T): T {
  const otel = (span as TracerootSpan).otelSpan;
  return context.with(trace.setSpan(context.active(), otel), fn);
}

/** @internal test reset */
export function _resetSpansState(): void {
  _hasWarnedUninit = false;
}
