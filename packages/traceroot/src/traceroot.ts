// src/traceroot.ts
import {
  context,
  diag,
  DiagConsoleLogger,
  DiagLogLevel,
  propagation,
  ProxyTracerProvider,
  ROOT_CONTEXT,
  trace,
} from '@opentelemetry/api';
import { isTracingSuppressed, suppressTracing } from '@opentelemetry/core';
import { OTLPTraceExporter } from '@opentelemetry/exporter-trace-otlp-proto';
import { AlwaysOnSampler, NodeTracerProvider } from '@opentelemetry/sdk-trace-node';
import {
  OpenInferenceBatchSpanProcessor,
  OpenInferenceSimpleSpanProcessor,
} from './vendor/openinference-vercel';
import { InitializeOptions, Redact } from './types';
import {
  RedactingSpanExporter,
  SDK_NAME,
  SDK_VERSION,
  TraceRootSpanProcessor,
  _resetProcessorState,
} from './processor';
import { wireInstrumentations, type WiredIntegrations } from './instrumentation';
import { setIntegrationProvider } from './integration-tracer';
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
import { createExportAgent, NetworkRetryExporter } from './network-retry';
import { warnAboutNewerApi } from './api-version-check';
import { assertValidProjectId, _resetProjectIdState } from './project-id';
import { collector as usageCollector } from './eval/usage';

const DEFAULT_BASE_URL = 'https://app.traceroot.ai';

let _isInitialized = false;
// Set by initialize({ enabled: false }), so a traced call does not start the SDK after it.
let _autoInitDisabled = false;
let _tracingActive = false;
let _provider: NodeTracerProvider | undefined;
// Flushed after the provider: the batch processor's flush does not wait for an export in flight.
let _redactingExporter: RedactingSpanExporter | undefined;
let _retryExporter: NetworkRetryExporter | undefined;
let _disableBatch = false;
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
// LLM integrations wired against _provider; an eval run reads usage only through one.
let _exportIntegrations: WiredIntegrations | undefined;
// Set by the local eval runner before it imports eval modules: a disabled initialize() then builds
// _captureProvider, which exports nothing and whose only processor records LLM usage. It is
// registered when a run starts.
let _usageCaptureArmed = false;
let _captureProvider: NodeTracerProvider | undefined;
let _captureIntegrations: WiredIntegrations | undefined;

/** The provider the global OpenTelemetry API delegates to (the registered one, or a proxy). */
function globalTracerDelegate(): unknown {
  const globalProvider = trace.getTracerProvider();
  return 'getDelegate' in globalProvider &&
    typeof (globalProvider as { getDelegate: () => unknown }).getDelegate === 'function'
    ? (globalProvider as { getDelegate: () => unknown }).getDelegate()
    : globalProvider;
}

// What a proxy delegates to while no provider is registered.
const NO_PROVIDER = new ProxyTracerProvider().getDelegate();

/** Whether a context manager is registered. Without one, suppressing tracing has no effect. */
function contextManagerRegistered(): boolean {
  return context.with(suppressTracing(ROOT_CONTEXT), () => isTracingSuppressed(context.active()));
}

/**
 * Local eval runs only. Wires the integrations initialize() was asked for, as a reported run would,
 * to a provider with no exporter whose single processor is the usage collector. Nothing it records
 * leaves the process. An app that already has an OpenTelemetry of its own gets none wired, since
 * its run records no usage (see {@link registerUsageCapture}). Any failure leaves the run as it was
 * before capture existed: no provider, no integrations, usage not recorded.
 */
function prepareUsageCapture(options: InitializeOptions): void {
  if (_captureProvider !== undefined) return;
  // It counts every call whatever the environment says about sampling, and a long conversation can't
  // push a call's token counts off its span.
  const provider = new NodeTracerProvider({
    sampler: new AlwaysOnSampler(),
    spanLimits: { attributeCountLimit: Infinity },
    spanProcessors: [usageCollector],
  });
  _captureProvider = provider;
  if (globalTracerDelegate() !== NO_PROVIDER || contextManagerRegistered()) return;
  setIntegrationProvider(provider);
  try {
    _captureIntegrations = wireInstrumentations(options.instrumentModules, provider);
  } catch (err) {
    setIntegrationProvider(undefined);
    _captureProvider = undefined;
    void provider.shutdown().catch(() => {});
    console.warn(
      `[traceroot] LLM usage is not recorded for this local run: ${err instanceof Error ? err.message : String(err)}`,
    );
  }
}

/**
 * As a local run starts, registers the capture provider globally, unless the app registered a
 * context manager. This waits for the run because an app can do that after TraceRoot.initialize().
 * Recording lifts the tracing suppression a local run sets, and with a context manager that
 * suppression reaches the app's own providers too, so lifting it would let them export the run's
 * LLM calls, prompts included. That app's run stays suppressed and records no usage. So does the
 * run of an app that registered only a provider: it keeps the global slot, and the context manager
 * registered here makes the suppression reach it.
 */
function registerUsageCapture(): void {
  if (_captureProvider !== undefined && !contextManagerRegistered()) _captureProvider.register();
}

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

// The longest delay setTimeout honors; a longer one fires after 1 ms instead.
const MAX_TIMER_MS = 2_147_483_647;

/**
 * Read a batch-processor setting from env. The processor takes whatever number it is given:
 * TRACEROOT_FLUSH_AT=0 makes flush() loop until the process runs out of memory, and "abc", -1 or
 * 0.5 means no span is ever exported. A delay that is not a number, or does not fit a timer, fires
 * after 1 ms: as TRACEROOT_TIMEOUT every flush() then times out, as TRACEROOT_FLUSH_INTERVAL
 * batching is off. A value `valid` rejects falls back to the default, with a warning.
 */
function batchEnv(
  name: string,
  fallback: number,
  valid: (value: number) => boolean,
  expected: string,
): number {
  const raw = process.env[name]?.trim();
  if (!raw) return fallback;
  const value = Number(raw);
  if (valid(value)) return value;
  console.warn(`[traceroot] ${name}=${JSON.stringify(raw)} is not ${expected}; using ${fallback}.`);
  return fallback;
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
      // An explicit `enabled: false` opts out, as it would leave a reported run uninstrumented.
      if (_usageCaptureArmed && options.enabled !== false) prepareUsageCapture(options);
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

    _disableBatch = options.disableBatch ?? false;
    const otlpExporter = new OTLPTraceExporter({
      httpAgentOptions: createExportAgent,
      url: target.url,
      headers: target.headers,
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      compression: 'gzip' as any,
    });
    const retryExporter = new NetworkRetryExporter(otlpExporter);
    const redactingExporter =
      options.redact !== undefined
        ? new RedactingSpanExporter(retryExporter, options.redact)
        : undefined;
    const exporter = redactingExporter ?? retryExporter;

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
    const flushIntervalSec = batchEnv(
      'TRACEROOT_FLUSH_INTERVAL',
      DEFAULT_FLUSH_INTERVAL_SEC,
      (sec) => sec >= 0 && sec * 1000 <= MAX_TIMER_MS,
      'a number of seconds from 0 to 2147483',
    );
    const flushAt = batchEnv(
      'TRACEROOT_FLUSH_AT',
      DEFAULT_FLUSH_AT,
      (count) => Number.isInteger(count) && count >= 1,
      'a whole number of at least 1',
    );
    const timeoutSec = batchEnv(
      'TRACEROOT_TIMEOUT',
      DEFAULT_TIMEOUT_SEC,
      (sec) => sec * 1000 >= 1 && sec * 1000 <= MAX_TIMER_MS,
      'a number of seconds from 0.001 to 2147483',
    );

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

    _provider = new NodeTracerProvider({
      ...(target.internal ? { idGenerator: new ContextIdGenerator() } : {}),
      spanProcessors: [
        new TraceRootSpanProcessor(innerProcessor, {
          environment,
          gitRepo,
          gitRef,
          globalAttributes: options.globalAttributes,
          dropSpansWithoutProjectId: shouldDropUnattributed(
            target.internal,
            options.internalExport,
          ),
          exportSpan: options.exportSpan,
        }),
        // Capture usage after the Vercel processor adds OpenInference attributes.
        usageCollector,
      ],
    });
    _redactingExporter = redactingExporter;
    _retryExporter = retryExporter;
    _provider.register();

    // register() calls trace.setGlobalTracerProvider() internally, which is a no-op
    // (logs via diag, returns false — never throws) if another OTel provider was
    // already registered. Detect that by checking whether our provider actually became
    // the global delegate: if not, spans flow through the other provider and trace-id
    // forcing silently does nothing. Surface it loudly and record it for isTracingActive().
    _tracingActive = globalTracerDelegate() === _provider;
    if (_tracingActive) warnAboutNewerApi();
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
      _exportIntegrations = wireInstrumentations(options.instrumentModules);
    } catch (err) {
      trace.disable();
      context.disable();
      propagation.disable();
      void _provider.shutdown().catch(() => {});
      _provider = undefined;
      _redactingExporter = undefined;
      _retryExporter = undefined;
      _tracingActive = false;
      _exportIntegrations = undefined;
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
    const flush = async (): Promise<void> => {
      try {
        await _provider?.forceFlush();
      } catch (err) {
        // The simple processor has already sent the failure to the global error handler.
        if (!_disableBatch) throw err;
      } finally {
        await _redactingExporter?.forceFlush();
      }
    };
    await (_retryExporter ? _retryExporter.withoutRetries(flush) : flush());
  }

  static async shutdown(): Promise<void> {
    // Before startup, any global OTel registrations belong to the application.
    if (!_provider && !_captureProvider) return;
    // The capture provider is always released. Only the tracer slot decides whether the global
    // APIs are released: they are while one of TraceRoot's providers is the global tracer
    // delegate. While another provider holds that slot, all three stay, and the context manager
    // and propagator left behind can be the ones TraceRoot's own registration set.
    const delegate = globalTracerDelegate();
    const ownsGlobals = [_provider, _captureProvider].some(
      (p) => p !== undefined && p === delegate,
    );
    try {
      try {
        const shutdown = async (): Promise<void> => _provider?.shutdown();
        await (_retryExporter ? _retryExporter.withoutRetries(shutdown) : shutdown());
      } finally {
        await _captureProvider?.shutdown();
      }
    } finally {
      // Reset even when shutdown() rejects (e.g. a flush failure) — otherwise
      // the SDK is left claiming to be initialized with internal mode still on.
      _isInitialized = false;
      _tracingActive = false;
      _provider = undefined;
      _redactingExporter = undefined;
      _retryExporter = undefined;
      _exportTarget = undefined;
      _exportIntegrations = undefined;
      _captureProvider = undefined;
      _captureIntegrations = undefined;
      setIntegrationProvider(undefined);
      _setInternalMode(false);
      _resetObserveState();

      // Release the global tracer/context/propagation registration so a later
      // initialize() re-registers cleanly instead of losing to this dead provider.
      if (ownsGlobals) {
        trace.disable();
        context.disable();
        propagation.disable();
      }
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

  /** @internal Called by the local eval runner before it imports eval modules, so their
   *  initialize() call records LLM usage in-process instead of returning disabled. */
  static _armUsageCapture(): void {
    _usageCaptureArmed = true;
  }

  /** @internal Called as an evaluation run starts. Returns {@link _usageCapturable}. */
  static _startUsageCapture(local: boolean): boolean {
    if (local) registerUsageCapture();
    return TraceRoot._usageCapturable(local);
  }

  /**
   * @internal Whether an evaluation run should record its cases' LLM calls: the provider its spans
   * reach carries the usage collector, at least one integration was wired against it, and none
   * of their libraries sends its calls elsewhere because the app had instrumented it first.
   * `local` selects the local capture provider, else the exporting one.
   */
  static _usageCapturable(local: boolean): boolean {
    const provider = local ? _captureProvider : _provider;
    const integrations = local ? _captureIntegrations : _exportIntegrations;
    return (
      provider !== undefined &&
      integrations !== undefined &&
      integrations.count > 0 &&
      !integrations.missesCalls(provider) &&
      globalTracerDelegate() === provider
    );
  }

  /**
   * @internal Whether the recorded usage can be reported: recordable, and an LLM integration has
   * actually patched a module. Until then every client call is invisible, so usage is "not
   * captured", never 0. Checked as each case's usage is taken, since an auto-wired hook can patch
   * lazily, after initialize().
   */
  static _usageCaptured(local: boolean): boolean {
    const integrations = local ? _captureIntegrations : _exportIntegrations;
    return TraceRoot._usageCapturable(local) && integrations!.patched();
  }
}

/** @internal */
export function _resetForTesting(): void {
  _isInitialized = false;
  _autoInitDisabled = false;
  _redact = undefined;
  _tracingActive = false;
  _provider = undefined;
  _redactingExporter = undefined;
  _retryExporter = undefined;
  _exportTarget = undefined;
  _exportIntegrations = undefined;
  _usageCaptureArmed = false;
  _captureProvider = undefined;
  _captureIntegrations = undefined;
  setIntegrationProvider(undefined);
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
