// src/traceroot.ts
import {
  context,
  diag,
  DiagConsoleLogger,
  DiagLogLevel,
  propagation,
  trace,
} from '@opentelemetry/api';
import { OTLPTraceExporter } from '@opentelemetry/exporter-trace-otlp-proto';
import { NodeTracerProvider } from '@opentelemetry/sdk-trace-node';
import type { SpanProcessor } from '@opentelemetry/sdk-trace-base';
import {
  OpenInferenceBatchSpanProcessor,
  OpenInferenceSimpleSpanProcessor,
} from '@arizeai/openinference-vercel';
import { InitializeOptions, Redact } from './types';
import {
  RedactingSpanExporter,
  SDK_NAME,
  SDK_VERSION,
  TraceRootSpanProcessor,
  _resetProcessorState,
} from './processor';
import { wireInstrumentations } from './instrumentation';
import { DEFAULT_FLUSH_AT, DEFAULT_FLUSH_INTERVAL_SEC, DEFAULT_TIMEOUT_SEC } from './constants';
import { _resetObserveState } from './observe';
import {
  autoDetectGitContext,
  getGitRoot,
  harvestCiGitContext,
  gitContextFromFiles,
  _resetGitContextCache,
} from './git_context';
import { ContextIdGenerator, _resetTraceIdState, _setInternalMode } from './trace-id';
import { assertValidProjectId, _resetProjectIdState } from './project-id';

const DEFAULT_BASE_URL = 'https://app.traceroot.ai';

let _isInitialized = false;
// Set by initialize({ enabled: false }), so a traced call does not start the SDK after it.
let _autoInitDisabled = false;
let _tracingActive = false;
let _provider: NodeTracerProvider | undefined;
let _processor: TraceRootSpanProcessor | undefined;
// Flushed after the provider: the batch processor's flush does not wait for an export in flight.
let _redactingExporter: RedactingSpanExporter | undefined;
// Resolved on initialize() so the offline-eval module can reach the same credentials
// (parity with the Python client that eval's _resolve_credentials reads).
let _apiKey: string | undefined;
// The configured redact, so eval result uploads are rewritten the same way spans are.
let _redact: Redact | undefined;
// Left undefined until initialize() so an offline-eval call made before init still honors the
// TRACEROOT_HOST_URL env fallback (a hard default here would silently route to the default host).
let _baseUrl: string | undefined;
// Git context resolved at initialize(), so eval run provenance can reuse the repo/ref supplied
// through initialization even on packaged deployments with no .git to re-derive from.
let _gitRepo: string | undefined;
let _gitRef: string | undefined;
let _exportTarget: ExportTarget | undefined;

export interface ExportTarget {
  url: string;
  headers: Record<string, string>;
  internal: boolean;
}

/**
 * Resolve the OTLP export URL + headers. Public mode targets the public traces route
 * with Bearer auth; internal mode targets the bare baseUrl+path with the project id in
 * an X-Project-Id header only when a process-default projectId is configured (no
 * Authorization; a caller-supplied X-Project-Id overrides the option). SDK identity
 * headers always win on collision with caller-supplied headers.
 */
export function resolveExportTarget(
  baseUrl: string,
  apiKey: string | undefined,
  sdkHeaders: Record<string, string>,
  internalExport: InitializeOptions['internalExport'],
): ExportTarget {
  if (internalExport) {
    // The OTLP exporter strips query strings from its endpoint URL, so the
    // project id travels as a header (the route accepts X-Project-Id). It is a
    // request-level fallback only — per-span attribution is primary — so when no
    // default is configured, no header is sent at all.
    return {
      url: `${baseUrl}${internalExport.path}`,
      headers: {
        ...(internalExport.projectId !== undefined
          ? { 'X-Project-Id': internalExport.projectId }
          : {}),
        ...(internalExport.headers ?? {}),
        ...sdkHeaders,
      },
      internal: true,
    };
  }
  const headers = { ...sdkHeaders };
  if (apiKey) headers['Authorization'] = `Bearer ${apiKey}`;
  return { url: `${baseUrl}/api/v1/public/traces`, headers, internal: false };
}

/** @internal — the target resolved by the last initialize(); for tests only. */
export function _getExportTargetForTesting(): ExportTarget | undefined {
  return _exportTarget;
}

/**
 * Decide whether unattributed spans should be dropped at export. Only when internal
 * mode has no request-level fallback at all: no process-default projectId AND no
 * caller-supplied X-Project-Id header (matched case-insensitively — HTTP header
 * names are case-insensitive, and a caller may spell it however they like via
 * `internalExport.headers`) — that header is exactly the same fallback the
 * process-default projectId would have produced, so it must gate the drop the
 * same way.
 */
export function shouldDropUnattributed(
  internal: boolean,
  internalExport: InitializeOptions['internalExport'],
): boolean {
  if (!internal || internalExport?.projectId !== undefined) return false;
  const hasCallerProjectHeader = Object.keys(internalExport?.headers ?? {}).some(
    (h) => h.toLowerCase() === 'x-project-id',
  );
  return !hasCallerProjectHeader;
}

export class TraceRoot {
  private constructor() {}

  static isInitialized(): boolean {
    return _isInitialized;
  }

  /** Git repo/ref resolved at initialize() (undefined until then). Read by eval provenance. */
  static get gitRepo(): string | undefined {
    return _gitRepo;
  }
  static get gitRef(): string | undefined {
    return _gitRef;
  }

  /** @internal The redact passed to initialize(), applied to eval result uploads. */
  static get _redact(): Redact | undefined {
    return _redact;
  }

  /**
   * Resolve eval credentials with the same precedence the client uses: an explicit
   * argument wins, else the value resolved at initialize(), else the env var, else the
   * default host. Returns an empty apiKey when none is set (callers degrade to local).
   */
  static resolveCredentials(
    apiKey?: string,
    baseUrl?: string,
  ): { apiKey: string; baseUrl: string } {
    return {
      apiKey: apiKey ?? _apiKey ?? process.env['TRACEROOT_API_KEY'] ?? '',
      baseUrl: (
        baseUrl ??
        _baseUrl ??
        process.env['TRACEROOT_HOST_URL'] ??
        DEFAULT_BASE_URL
      ).replace(/\/$/, ''),
    };
  }

  /**
   * True only when initialize() completed AND this SDK's tracer provider actually won
   * the global OpenTelemetry registration. False when never initialized, after
   * shutdown(), or when another provider was already registered and ours was rejected
   * (spans flow elsewhere and trace-id forcing does not take effect). Lets callers
   * detect a lost registration directly instead of probing span behavior.
   */
  static isTracingActive(): boolean {
    return _isInitialized && _tracingActive;
  }

  /**
   * A SpanProcessor that sends spans recorded elsewhere, and handed over already ended,
   * through TraceRoot's own pipeline: exportSpan, redact, globalAttributes, environment and
   * git context apply to them as to any other span. Built for Temporal's workflow spans:
   *
   *   sinks: { exporter: makeWorkflowExporter(TraceRoot.spanProcessor(), resource) }
   *
   * Safe to take before initialize() or with tracing disabled: spans that arrive while
   * TraceRoot is not initialized are dropped. Its shutdown() is a no-op; TraceRoot.shutdown()
   * owns the pipeline.
   *
   * In internal export mode these spans carry no per-root project id (it lives in the
   * in-process OTel context, which never reaches them), so they need a default
   * internalExport.projectId or an X-Project-Id header, or they are dropped like any other
   * unattributed span.
   */
  static spanProcessor(): SpanProcessor {
    return _endedSpanProcessor;
  }

  static initialize(options: InitializeOptions = {}): void {
    const enabled = options.enabled ?? process.env['TRACEROOT_ENABLED'] !== 'false';
    // Only the option counts: TRACEROOT_ENABLED is read again on every automatic start.
    _autoInitDisabled = !(options.enabled ?? true);
    // Kept even with tracing disabled: eval uploads can still run on ambient credentials.
    if (!_isInitialized) _redact = options.redact;
    if (!enabled) {
      if (_isInitialized && _autoInitDisabled) {
        console.warn(
          '[traceroot] initialize({ enabled: false }) called after tracing started. Tracing stays on until shutdown().',
        );
      }
      return;
    }

    if (_isInitialized) {
      console.warn('[traceroot] Already initialized. Skipping duplicate initialize() call.');
      return;
    }

    if (options.internalExport && !options.internalExport.path.startsWith('/')) {
      throw new TypeError(
        `[traceroot] internalExport.path must start with '/', got: ${JSON.stringify(options.internalExport.path)}`,
      );
    }

    const apiKey = options.apiKey ?? process.env['TRACEROOT_API_KEY'];
    if (!apiKey && !options.internalExport) {
      console.warn(
        '[traceroot] No API key provided. Set TRACEROOT_API_KEY env var or pass apiKey to initialize(). ' +
          'Spans will be emitted but export will fail.',
      );
    }

    const logLevelMap: Record<string, DiagLogLevel> = {
      debug: DiagLogLevel.DEBUG,
      info: DiagLogLevel.INFO,
      warn: DiagLogLevel.WARN,
      error: DiagLogLevel.ERROR,
    };
    diag.setLogger(
      new DiagConsoleLogger(),
      logLevelMap[options.logLevel ?? 'error'] ?? DiagLogLevel.ERROR,
    );

    const baseUrl = (
      options.baseUrl ??
      process.env['TRACEROOT_HOST_URL'] ??
      DEFAULT_BASE_URL
    ).replace(/\/$/, '');

    // Expose to the offline-eval module (pull/report reuse the same credentials).
    _apiKey = apiKey;
    _baseUrl = baseUrl;

    const sdkHeaders: Record<string, string> = {
      'x-traceroot-sdk-name': SDK_NAME,
      'x-traceroot-sdk-version': SDK_VERSION,
    };
    const target = resolveExportTarget(baseUrl, apiKey, sdkHeaders, options.internalExport);

    const otlpExporter = new OTLPTraceExporter({
      url: target.url,
      headers: target.headers,
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      compression: 'gzip' as any,
    });
    const redactingExporter =
      options.redact !== undefined
        ? new RedactingSpanExporter(otlpExporter, options.redact)
        : undefined;
    const exporter = redactingExporter ?? otlpExporter;

    const environment = options.environment ?? process.env['TRACEROOT_ENVIRONMENT'];

    // `|| undefined` so an empty option/env var ('') is treated as unset —
    // otherwise it would block fallback detection and suppress the warning.
    let gitRepo = options.gitRepo || process.env['TRACEROOT_GIT_REPO'] || undefined;
    let gitRef = options.gitRef || process.env['TRACEROOT_GIT_REF'] || undefined;

    // CI/platform env vars — production path (no .git needed).
    if (gitRepo === undefined || gitRef === undefined) {
      const ci = harvestCiGitContext();
      gitRepo ??= ci.gitRepo;
      gitRef ??= ci.gitRef;
    }

    // .git read as files — dev fallback, no git binary required.
    if (gitRepo === undefined || gitRef === undefined) {
      const fromFiles = gitContextFromFiles();
      gitRepo ??= fromFiles.gitRepo;
      gitRef ??= fromFiles.gitRef;
    }

    // git subprocess — last resort (handles run-from-subdirectory).
    if (gitRepo === undefined || gitRef === undefined) {
      const autoGit = autoDetectGitContext();
      gitRepo ??= autoGit.gitRepo;
      gitRef ??= autoGit.gitRef;
    }

    // Persist the resolved git context so eval run provenance reuses exactly what was
    // initialized here (not only what it can independently re-derive from env/.git).
    _gitRepo = gitRepo;
    _gitRef = gitRef;

    // Warm git-root cache for per-span source paths (cached/idempotent).
    getGitRoot();

    // Honest absence: warn once, never fabricate.
    if (gitRepo === undefined || gitRef === undefined) {
      console.warn(
        '[traceroot] git context incomplete (repo=' +
          (gitRepo ?? 'unset') +
          ', ref=' +
          (gitRef ?? 'unset') +
          '). The AI agent needs both to correlate traces to source. ' +
          'Set TRACEROOT_GIT_REPO / TRACEROOT_GIT_REF (see ' +
          'https://traceroot.ai/docs/tracing/git-context).',
      );
    }

    if (options.internalExport?.projectId !== undefined) {
      assertValidProjectId(options.internalExport.projectId);
    }

    // Flush/batch tuning — env vars take precedence over SDK defaults.
    const flushIntervalSec = Number(
      process.env['TRACEROOT_FLUSH_INTERVAL'] || DEFAULT_FLUSH_INTERVAL_SEC,
    );
    const flushAt = Number(process.env['TRACEROOT_FLUSH_AT'] || DEFAULT_FLUSH_AT);
    const timeoutSec = Number(process.env['TRACEROOT_TIMEOUT'] || DEFAULT_TIMEOUT_SEC);

    // ── Vercel AI SDK: wrap the exporter in OpenInference span processors ──────
    // These processors enrich spans emitted by Vercel AI SDK's experimental_telemetry
    // with OpenInference semantic conventions (model name, token counts, IO, etc.)
    // before they reach the OTLP exporter. All other SDK spans pass through unchanged.
    const innerProcessor = options.disableBatch
      ? new OpenInferenceSimpleSpanProcessor({ exporter })
      : new OpenInferenceBatchSpanProcessor({
          exporter,
          config: {
            scheduledDelayMillis: flushIntervalSec * 1000,
            maxExportBatchSize: flushAt,
            exportTimeoutMillis: timeoutSec * 1000,
          },
        });

    _provider = new NodeTracerProvider(
      target.internal ? { idGenerator: new ContextIdGenerator() } : {},
    );
    _redactingExporter = redactingExporter;
    _processor = new TraceRootSpanProcessor(innerProcessor, {
      environment,
      gitRepo,
      gitRef,
      globalAttributes: options.globalAttributes,
      dropSpansWithoutProjectId: shouldDropUnattributed(target.internal, options.internalExport),
      exportSpan: options.exportSpan,
    });
    _provider.addSpanProcessor(_processor);
    _provider.register();

    // register() calls trace.setGlobalTracerProvider() internally, which is a no-op
    // (logs via diag, returns false — never throws) if another OTel provider was
    // already registered. Detect that by checking whether our provider actually became
    // the global delegate: if not, spans flow through the other provider and trace-id
    // forcing silently does nothing. Surface it loudly and record it for isTracingActive().
    const globalProvider = trace.getTracerProvider();
    const delegate =
      'getDelegate' in globalProvider &&
      typeof (globalProvider as { getDelegate: () => unknown }).getDelegate === 'function'
        ? (globalProvider as { getDelegate: () => unknown }).getDelegate()
        : globalProvider;
    _tracingActive = delegate === _provider;
    if (!_tracingActive) {
      console.error(
        '[traceroot] tracer-provider registration was rejected: another OpenTelemetry ' +
          'provider is already registered globally (registered before TraceRoot.initialize()). ' +
          'Spans flow through that provider and trace-id forcing will not take effect. ' +
          'Initialize traceroot before any other OpenTelemetry SDK.',
      );
    }

    // Wire instrumentations under a rollback guard: if this throws, the global is
    // already taken by our provider but the init did not complete. Undo the
    // registration and drop the provider so the NEXT initialize() starts clean —
    // otherwise it would build a second provider whose register() loses to this one,
    // leaving flush()/shutdown() operating on a provider that never received spans
    // (silent data loss).
    try {
      wireInstrumentations(options.instrumentModules);
    } catch (err) {
      trace.disable();
      context.disable();
      propagation.disable();
      void _provider.shutdown().catch(() => {});
      _provider = undefined;
      _processor = undefined;
      _redactingExporter = undefined;
      _tracingActive = false;
      throw err;
    }

    // Flip trusted-mode state only now that every fallible step above has
    // succeeded — a failed init must not leave forced-trace-id behavior
    // (or a stale _exportTarget) enabled while isInitialized() is false.
    _exportTarget = target;
    _setInternalMode(target.internal);
    _isInitialized = true;
    process.once('beforeExit', () => {
      void TraceRoot.flush().catch(() => {});
    });
  }

  /** @internal Whether an explicit opt-out applies to new spans. A running SDK stays active until shutdown. */
  static _isTurnedOff(): boolean {
    return _autoInitDisabled && !_isInitialized;
  }

  /** @internal Start the SDK for a traced call, unless the caller turned tracing off with
   *  initialize({ enabled: false }). Every automatic start goes through here, and keeps the
   *  caller's redact: without it, spans and eval results would leave unredacted. */
  static _autoInitialize(): void {
    if (!_isInitialized && !_autoInitDisabled) TraceRoot.initialize({ redact: _redact });
  }

  /**
   * Flush buffered spans to the exporter. In batched mode (the default) this rejects
   * if an in-flight export failed (e.g. the ingest route returned an error status) —
   * callers whose work must never fail on a bad emit should catch the rejection
   * themselves. With `disableBatch` the simple processor routes export failures to
   * the OTel global error handler instead, and flush() resolves.
   */
  static async flush(): Promise<void> {
    try {
      await _provider?.forceFlush();
    } finally {
      await _redactingExporter?.forceFlush();
    }
  }

  static async shutdown(): Promise<void> {
    // Before startup, any global OTel registrations belong to the application.
    if (!_provider) return;
    try {
      await _provider.shutdown();
    } finally {
      // Reset even when shutdown() rejects (e.g. a flush failure) — otherwise
      // the SDK is left claiming to be initialized with internal mode still on.
      _isInitialized = false;
      _tracingActive = false;
      _provider = undefined;
      _processor = undefined;
      _redactingExporter = undefined;
      _exportTarget = undefined;
      _setInternalMode(false);
      _resetObserveState();

      // Release the global tracer/context/propagation registration so a later
      // initialize() re-registers cleanly instead of losing to this dead provider.
      trace.disable();
      context.disable();
      propagation.disable();
    }
  }

  /** @internal Drop resolved credentials so no reporting transport can be built. The
   *  local-only eval runner uses this (mirroring traceroot-py resetting its client) to
   *  guarantee a local run never uploads on ambient credentials. */
  static _clearCredentials(): void {
    _apiKey = undefined;
    _redact = undefined;
    // undefined (not the hard default) so a later resolveCredentials() still honors the
    // TRACEROOT_HOST_URL env fallback — matching the module-load invariant above.
    _baseUrl = undefined;
    _isInitialized = false;
  }
}

// Resolves the live processor per span, so one handle survives initialize()/shutdown() cycles.
const _endedSpanProcessor: SpanProcessor = {
  onStart: () => {},
  // Gated on _isInitialized too: _clearCredentials() clears it but keeps the provider.
  onEnd: (span) => {
    if (_isInitialized) _processor?.onEndedSpan(span);
  },
  forceFlush: () => TraceRoot.flush(),
  shutdown: () => Promise.resolve(),
};

/** @internal */
export function _resetForTesting(): void {
  _isInitialized = false;
  _autoInitDisabled = false;
  _redact = undefined;
  _tracingActive = false;
  _provider = undefined;
  _processor = undefined;
  _redactingExporter = undefined;
  _exportTarget = undefined;
  _setInternalMode(false);
  _resetTraceIdState();
  _resetProjectIdState();
  _resetProcessorState();
  _resetObserveState();
  _resetGitContextCache();
  trace.disable();
  context.disable();
  propagation.disable();
}
