// src/processor.ts
import { diag, trace as otelTrace, Attributes, Context, Span } from '@opentelemetry/api';
import { ExportResult, ExportResultCode } from '@opentelemetry/core';
import { ReadableSpan, SpanExporter, SpanProcessor } from '@opentelemetry/sdk-trace-base';
import {
  LLM_MODEL_PARAMETERS,
  LLM_PROMPT,
  OI_LLM_COST_TOTAL,
  OI_LLM_MODEL_NAME,
  OI_SPAN_KIND,
  OI_TRACE_SESSION_ID,
  OI_TRACE_USER_ID,
  REDACT_TIMEOUT_MS,
  SPAN_METADATA,
  SpanAttributes,
  TRACE_METADATA,
} from './constants';
import { PROJECT_ID_ATTR, projectIdFromContext } from './project-id';
import { inLocalEval } from './local-eval';
import type { Redact } from './types';

// eslint-disable-next-line @typescript-eslint/no-require-imports
const { version } = require('../package.json') as { version: string };

export const SDK_NAME = 'traceroot-ts';
export const SDK_VERSION = version;

let _hasWarnedUnattributedDrop = false;

// The traceroot.* keys that carry recorded content, so redact sees them.
/** @internal — exported for the key-classification guard test. */
export const REDACTABLE_KEYS = new Set([
  SPAN_METADATA,
  TRACE_METADATA,
  LLM_PROMPT,
  LLM_MODEL_PARAMETERS,
  SpanAttributes.EVAL_ERROR,
  SpanAttributes.EVAL_SCORE_COMMENT,
  SpanAttributes.EVAL_SCORE_VALUE,
]);
const METADATA_KEYS = new Set([SPAN_METADATA, TRACE_METADATA]);
// Non-traceroot keys ingest reads for user, session, model, token usage, cost, span kind and error
// grouping (mirrors backend/worker/otel_transform.py), held back so redact cannot drop them.
const HELD_BACK_KEYS = new Set([
  OI_TRACE_USER_ID,
  'session.user_id',
  OI_TRACE_SESSION_ID,
  OI_LLM_MODEL_NAME,
  'gen_ai.request.model',
  'gen_ai.system',
  'decision.model_name',
  'embedding.model_name',
  'ai.model.id',
  OI_LLM_COST_TOTAL,
  OI_SPAN_KIND,
  'gen_ai.operation.name',
  'ai.operationId',
  'operation.name',
  'exception.type',
]);
const HELD_BACK_PREFIXES = [
  'llm.token_count.',
  'gen_ai.usage.',
  'decision.token_count.',
  'ai.usage.',
];

// Marks a span whose redact lost the race against the batch deadline.
const LATE = Symbol('late');

/** @internal — reset warn-once state between tests. */
export function _resetProcessorState(): void {
  _hasWarnedUnattributedDrop = false;
}

// Cross-language span-name normalization for auto-instrumentation. Some OpenInference JS
// instrumentors label spans differently from their Python counterparts for the SAME call; we
// rewrite the JS label to the Python/method-style name so a trace reads identically in both SDKs.
// Keyed by the upstream JS span name → the normalized name. Display-only (attributes/kind stay).
const SPAN_NAME_NORMALIZATION: Record<string, string> = {
  'Anthropic Messages': 'messages.create',
};

export interface TraceRootSpanProcessorOptions {
  environment?: string;
  gitRepo?: string;
  gitRef?: string;
  globalAttributes?: Record<string, string | number | boolean>;
  /**
   * Drop spans that carry no traceroot.project_id attribute instead of exporting
   * them. Enabled in internal export mode when no process-default project id is
   * configured: an unroutable span must go nowhere — exporting it would either
   * poison the whole batch server-side or land it in a project it doesn't belong
   * to (cross-tenant safety).
   */
  dropSpansWithoutProjectId?: boolean;
  /**
   * Decide, per finished span, whether it is exported. Return false to drop
   * it; the span still ran, still parented its children, it just never leaves
   * the process. For spans a third-party library opens on the global tracer
   * that carry nothing a reader can use (a sandbox client's HTTP-call spans,
   * say). A throwing predicate counts as "export": tracing never breaks the
   * host over a filter.
   */
  exportSpan?: (span: ReadableSpan) => boolean;
}

/**
 * Wraps an inner SpanProcessor and injects traceroot SDK metadata attributes
 * on every span start. The inner processor handles export batching and, when
 * the Vercel AI SDK is in use, OpenInference attribute enrichment.
 */
export class TraceRootSpanProcessor implements SpanProcessor {
  private readonly inner: SpanProcessor; // ← WIDENED from BatchSpanProcessor | SimpleSpanProcessor

  private readonly _environment: string | undefined;
  private readonly _gitRepo: string | undefined;
  private readonly _gitRef: string | undefined;
  private readonly _globalAttributes: Record<string, string | number | boolean> | undefined;
  // Keyed by spanId. Allows children to inherit paths even when the parent
  // is a NonRecordingSpan (remote context) with no attributes — which is
  // what OpenInference produces for LangGraph-instrumented node spans.
  private readonly _idsPathBySpanId = new Map<string, string[]>();
  private readonly _namePathBySpanId = new Map<string, string[]>();

  // Project id by spanId, so children created from an explicit parent handle —
  // where the active context does not carry the root's value — still inherit
  // their root's project id.
  private readonly _projectIdBySpanId = new Map<string, string>();

  private readonly _dropSpansWithoutProjectId: boolean;
  private readonly _exportSpan?: (span: ReadableSpan) => boolean;

  // Spans started in a local evaluation run's cases (see local-eval.ts), never exported. Those are
  // normally non-recording already; this catches one started through a provider that came up only
  // after its case began, e.g. a case a cancelled run stopped waiting for.
  private readonly _localEvalSpans = new WeakSet<object>();

  constructor(
    inner: SpanProcessor, // ← WIDENED
    opts: TraceRootSpanProcessorOptions = {},
  ) {
    this.inner = inner;
    this._environment = opts.environment;
    this._gitRepo = opts.gitRepo;
    this._gitRef = opts.gitRef;
    this._globalAttributes = opts.globalAttributes;
    this._dropSpansWithoutProjectId = opts.dropSpansWithoutProjectId ?? false;
    this._exportSpan = opts.exportSpan;
  }

  onStart(span: Span, parentContext: Context): void {
    if (inLocalEval()) {
      this._localEvalSpans.add(span);
      return;
    }
    span.setAttributes({
      'traceroot.sdk.name': SDK_NAME,
      'traceroot.sdk.version': SDK_VERSION,
    });
    if (this._environment !== undefined) {
      span.setAttribute('deployment.environment', this._environment); // back-compat
      span.setAttribute('traceroot.environment', this._environment); // key the backend transform reads
    }
    if (this._gitRepo !== undefined) {
      span.setAttribute('traceroot.git.repo', this._gitRepo);
    }
    if (this._gitRef !== undefined) {
      span.setAttribute('traceroot.git.ref', this._gitRef);
    }
    // Caller-supplied globals may override the sdk/environment/git keys above, but the
    // structural traceroot.span.* keys computed below stay SDK-owned.
    if (this._globalAttributes !== undefined) {
      span.setAttributes(this._globalAttributes);
    }

    // Enrich every span with its full name path from root to current span.
    // path[0] is always the root span name, so the backend can recover the
    // correct trace name even when child spans arrive before the root span.
    // Guard: a bare `{}` context (used in unit tests) has no getValue — skip gracefully.
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const isRealContext = typeof (parentContext as any)?.getValue === 'function';
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const parentSpan = (isRealContext ? otelTrace.getSpan(parentContext) : undefined) as any;
    // Normalize auto-instrumentation span names so the SAME call reads the same across SDK
    // languages. The JS OpenInference Anthropic instrumentor hardcodes `Anthropic Messages`;
    // the Python one names the identical call `messages.create` (the literal SDK method path).
    // We adopt the method-style name for py/ts parity. Display-only: attributes/kind untouched.
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const rawName = ((span as any).name as string) ?? '';
    const normalizedName = SPAN_NAME_NORMALIZATION[rawName];
    if (normalizedName !== undefined) span.updateName(normalizedName);
    const spanName = normalizedName ?? rawName;

    // `span.name` and `span.parentSpanContext` are not on the public @opentelemetry/api
    // Span interface but are stable internal fields on the SDK implementation.
    const parentSpanId: string | undefined =
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      ((span as any).parentSpanContext?.spanId as string | undefined) ||
      (parentSpan?.spanContext?.()?.spanId as string | undefined);

    // Project attribution: the OTel context the span was started under is primary
    // (descendants — including auto-instrumented spans — inherit it); the in-process
    // map covers children created from an explicit parent handle; and, when the
    // parent has already ended (its map entry was deleted in onEnd), fall back to
    // the project id already stamped on the parent span object itself — same trick
    // as the parentPath resolution below.
    const projectId =
      (isRealContext ? projectIdFromContext(parentContext) : undefined) ??
      (parentSpanId ? this._projectIdBySpanId.get(parentSpanId) : undefined) ??
      (parentSpan?.attributes?.[PROJECT_ID_ATTR] as string | undefined);
    if (projectId !== undefined) {
      span.setAttribute(PROJECT_ID_ATTR, projectId);
    }

    // Prefer the in-process map over span attributes: OpenInference creates
    // LangGraph node spans with a remote/NonRecordingSpan parent that carries
    // no attributes, so reading parentSpan.attributes would give undefined and
    // break the ancestry chain.
    const parentPath: string[] | undefined =
      (parentSpanId && this._namePathBySpanId.get(parentSpanId)) ||
      (parentSpan?.attributes?.['traceroot.span.path'] as string[] | undefined);
    const parentIdsPath: string[] | undefined =
      (parentSpanId && this._idsPathBySpanId.get(parentSpanId)) ||
      (parentSpan?.attributes?.['traceroot.span.ids_path'] as string[] | undefined);

    const spanPath: string[] = parentPath ? [...parentPath, spanName] : [spanName];
    // Gate on parentPath (not just parentSpanId) so path and ids_path stay in sync:
    // if path resolution failed (map miss + NonRecordingSpan), treat this span as a
    // root rather than emitting an inconsistent single-element path with a non-empty ids_path.
    const spanIdsPath: string[] =
      parentPath && parentSpanId
        ? parentIdsPath
          ? [...parentIdsPath, parentSpanId]
          : [parentSpanId]
        : [];

    span.setAttribute('traceroot.span.path', spanPath);
    span.setAttribute('traceroot.span.ids_path', spanIdsPath);

    // Store paths so descendant spans can inherit them via map lookup.
    const spanId =
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      typeof (span as any).spanContext === 'function' ? span.spanContext().spanId : undefined;
    if (spanId) {
      this._namePathBySpanId.set(spanId, spanPath);
      this._idsPathBySpanId.set(spanId, spanIdsPath);
      if (projectId !== undefined) this._projectIdBySpanId.set(spanId, projectId);
    }

    addLegacySpanFields(span);

    // Cast required: inner processor expects the internal sdk-trace-base Span,
    // but the SpanProcessor interface uses the public @opentelemetry/api Span.
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    this.inner.onStart(span as any, parentContext);
  }

  onEnd(span: ReadableSpan): void {
    if (this._localEvalSpans.has(span)) return;
    // Invariant: children must be started before their parent ends. A child span
    // started after onEnd runs here loses the map-based ancestry lookup for
    // NonRecordingSpan parents (no attribute fallback exists for those).
    const spanId = span.spanContext().spanId;
    this._idsPathBySpanId.delete(spanId);
    this._namePathBySpanId.delete(spanId);
    this._projectIdBySpanId.delete(spanId);
    if (this._dropSpansWithoutProjectId && span.attributes[PROJECT_ID_ATTR] === undefined) {
      if (!_hasWarnedUnattributedDrop) {
        _hasWarnedUnattributedDrop = true;
        console.warn(
          `[traceroot] dropping span "${span.name}": no traceroot.project_id and no ` +
            'process-default project is configured, so it cannot be routed. ' +
            'Further drops will not be logged.',
        );
      }
      return;
    }
    if (this._exportSpan !== undefined && !shouldExport(this._exportSpan, span)) return;
    this.inner.onEnd(span);
  }

  forceFlush(): Promise<void> {
    return this.inner.forceFlush();
  }

  shutdown(): Promise<void> {
    return this.inner.shutdown();
  }
}

/**
 * OpenTelemetry 2.x renamed `parentSpanId` and `instrumentationLibrary`. Keep the old names on
 * live spans: @arizeai/openinference-vercel 2.x treats a span without `parentSpanId` as a trace
 * root (it renames it and sets its status), and `exportSpan` callbacks may read either one.
 */
function addLegacySpanFields(span: Span): void {
  const { parentSpanContext, instrumentationScope } = span as unknown as Partial<ReadableSpan>;
  Object.defineProperties(span, {
    parentSpanId: { value: parentSpanContext?.spanId, writable: true, configurable: true },
    instrumentationLibrary: { value: instrumentationScope, writable: true, configurable: true },
  });
}

/**
 * Rewrites each span with `redact` as its batch is exported, so the inner processor has already
 * seen every span of the trace in its original order.
 */
export class RedactingSpanExporter implements SpanExporter {
  private readonly pending = new Set<Promise<void>>();

  constructor(
    private readonly inner: SpanExporter,
    private readonly redact: Redact,
  ) {}

  export(spans: ReadableSpan[], resultCallback: (result: ExportResult) => void): void {
    const exported: Promise<void> = this.redactBatch(spans)
      .then((redacted) => {
        let reported = false;
        try {
          this.inner.export(redacted, (result) => {
            reported = true;
            resultCallback(result);
          });
        } catch (error) {
          // Not if inner already reported: a callback that throws is still called only once.
          if (!reported) resultCallback({ code: ExportResultCode.FAILED, error: error as Error });
        }
      })
      .finally(() => this.pending.delete(exported));
    this.pending.add(exported);
  }

  // One deadline for the whole batch; spans whose redact misses it are sent blanked.
  private async redactBatch(spans: ReadableSpan[]): Promise<ReadableSpan[]> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const deadline = new Promise<typeof LATE>((resolve) => {
      timer = setTimeout(() => resolve(LATE), REDACT_TIMEOUT_MS);
    });
    try {
      const copies = await Promise.all(
        spans.map((span) => Promise.race([redactedCopy(this.redact, span), deadline])),
      );
      const late = copies.filter((copy) => copy === LATE).length;
      if (late > 0) {
        diag.warn(
          `[traceroot] redact did not settle within ${REDACT_TIMEOUT_MS}ms for ${late} of ${spans.length} spans; blanking their attribute values`,
        );
      }
      return await Promise.all(
        copies.map((copy, i) => (copy === LATE ? redactedCopy(blankAll, spans[i]) : copy)),
      );
    } finally {
      clearTimeout(timer);
    }
  }

  async forceFlush(): Promise<void> {
    await Promise.all(this.pending);
    await this.inner.forceFlush?.();
  }

  async shutdown(): Promise<void> {
    await Promise.all(this.pending);
    await this.inner.shutdown();
  }
}

function shouldExport(predicate: (span: ReadableSpan) => boolean, span: ReadableSpan): boolean {
  try {
    return predicate(span) !== false;
  } catch (err) {
    diag.warn('[traceroot] exportSpan threw; exporting the span', err);
    return true;
  }
}

function isBookkeeping(key: string): boolean {
  if (key.startsWith('traceroot.')) return !REDACTABLE_KEYS.has(key);
  return HELD_BACK_KEYS.has(key) || HELD_BACK_PREFIXES.some((prefix) => key.startsWith(prefix));
}

/** @internal — the fail-closed rewrite, shared with eval result uploads. Never rejects. */
export async function redactAttributes(
  redact: Redact,
  attributes: Attributes,
): Promise<Attributes> {
  const ours: Attributes = {};
  const theirs: Attributes = {};
  for (const [key, value] of Object.entries(attributes)) {
    // Copy arrays so a redact that mutates one in place leaves the original span intact.
    (isBookkeeping(key) ? ours : theirs)[key] = Array.isArray(value) ? value.slice() : value;
  }
  try {
    const redacted: unknown = await redact(theirs);
    if (typeof redacted !== 'object' || redacted === null || Array.isArray(redacted)) {
      diag.warn('[traceroot] redact returned a non-object; blanking attribute values');
      return blanked(theirs, ours);
    }
    // Spread inside the try: copying the result can throw (e.g. a throwing getter).
    return { ...redacted, ...ours };
  } catch (err) {
    // Name only the error type: its message may quote the data being redacted.
    diag.warn(
      `[traceroot] redact threw ${err instanceof Error ? err.name : typeof err}; blanking attribute values`,
    );
    return blanked(theirs, ours);
  }
}

// Stands in for a redact that missed the deadline; redactAttributes still holds back bookkeeping.
const blankAll: Redact = (attributes) => blanked(attributes, {});

// Metadata is dropped rather than blanked: ingest expects a JSON object there.
function blanked(theirs: Attributes, ours: Attributes): Attributes {
  const kept = Object.entries(theirs)
    .filter(([key]) => !METADATA_KEYS.has(key))
    .map(([key, value]) => [
      key,
      typeof value === 'number' || typeof value === 'boolean' ? value : '[redaction failed]',
    ]);
  return { ...Object.fromEntries(kept), ...ours };
}

async function redactedCopy(redact: Redact, span: ReadableSpan): Promise<ReadableSpan> {
  const { message } = span.status;
  const [{ 'otel.status_description': redactedMessage, ...rest }, redactedEvents] =
    await Promise.all([
      redactAttributes(
        redact,
        message ? { ...span.attributes, 'otel.status_description': message } : span.attributes,
      ),
      Promise.all(
        span.events.map((event) => event.attributes && redactAttributes(redact, event.attributes)),
      ),
    ]);
  // Object.create, not a spread: a spread loses spanContext() and the prototype getters.
  // Only traceroot's exporter receives this copy; other processors keep the original span.
  return Object.assign(Object.create(span), {
    attributes: { ...rest, 'traceroot.redacted': true },
    events: span.events.map((event, i) =>
      event.attributes ? { ...event, attributes: redactedEvents[i] } : event,
    ),
    status: {
      ...span.status,
      message: typeof redactedMessage === 'string' ? redactedMessage : undefined,
    },
  }) as ReadableSpan;
}
