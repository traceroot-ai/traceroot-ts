// src/types.ts
import type { Attributes } from '@opentelemetry/api';
import type { ReadableSpan } from '@opentelemetry/sdk-trace-base';
import type { PiInstrumentationConfig } from './pi';

/** Rewrites span attributes before export; see `InitializeOptions.redact`. */
export type Redact = (attributes: Attributes) => Attributes | Promise<Attributes>;

export type SpanType = 'span' | 'agent' | 'tool' | 'llm' | 'evaluation' | 'task' | 'scorer';

/**
 * The object form of `instrumentModules.piCodingAgent`: the pi module ref plus
 * an explicit {@link PiInstrumentationConfig}. Use instead of the bare module
 * ref to override capture behavior (e.g. `captureContent: false` for PII).
 */
export interface PiCodingAgentInstrumentation {
  /** `import * as pi from '@earendil-works/pi-coding-agent'`. */
  module: unknown;
  /** Explicit pi instrumentation config (captureContent/captureToolIo); overrides the defaults. */
  config?: PiInstrumentationConfig;
}

export interface ObserveOptions {
  /** Span name. Defaults to fn.name, then 'anonymous'. */
  name?: string;
  /** Span kind. Defaults to 'span' → openinference.span.kind = 'CHAIN'. */
  type?: SpanType;
  /** Arbitrary metadata to attach to this span. */
  metadata?: Record<string, unknown>;
  /** Tags to attach to this span. */
  tags?: string[];
  /**
   * Whether to auto-capture function arguments as input.value. Defaults to true.
   * Set to false to suppress input recording (e.g. for PII or non-serializable args).
   * Only applies when args are passed: observe(opts, fn, arg1, arg2).
   */
  captureInput?: boolean;
  /**
   * Whether to capture the return value as output.value. Defaults to true.
   * Set to false to suppress output recording (e.g. for large or sensitive responses).
   */
  captureOutput?: boolean;
  /**
   * Session / conversation ID to associate with this span.
   * Equivalent to calling updateCurrentTrace({ sessionId }) inside fn.
   */
  sessionId?: string;
  /**
   * User ID to associate with this span.
   * Equivalent to calling updateCurrentTrace({ userId }) inside fn.
   */
  userId?: string;
  /**
   * Force this root span's trace id to an explicit lowercase 32-hex string.
   * Honored ONLY in internal export mode; ignored (with a warning) otherwise.
   * Malformed ids throw synchronously.
   */
  traceId?: string;
  /**
   * Attribute this span's whole subtree to a project: every descendant span —
   * including third-party auto-instrumented spans started in the active context —
   * is stamped with `traceroot.project_id`. Intended for roots (pair with `traceId`);
   * under an ambient active span the value applies from this span downward, which
   * splits the trace's project routing — avoid that unless it is exactly what you
   * mean. Honored ONLY in internal export mode; ignored (with a warning) otherwise.
   * Malformed values throw synchronously.
   */
  projectId?: string;
}

/**
 * Transport modules passed to `instrumentModules.mcp` for OpenInference MCP
 * context propagation (`@arizeai/openinference-instrumentation-mcp`).
 */
export interface McpInstrumentationModules {
  /** `import * as clientSSEModule from '@modelcontextprotocol/sdk/client/sse.js'`. */
  clientSSEModule?: unknown;
  /** `import * as serverSSEModule from '@modelcontextprotocol/sdk/server/sse.js'`. */
  serverSSEModule?: unknown;
  /** `import * as clientStdioModule from '@modelcontextprotocol/sdk/client/stdio.js'`. */
  clientStdioModule?: unknown;
  /** `import * as serverStdioModule from '@modelcontextprotocol/sdk/server/stdio.js'`. */
  serverStdioModule?: unknown;
  /** `import * as clientStreamableHTTPModule from '@modelcontextprotocol/sdk/client/streamableHttp.js'`. */
  clientStreamableHTTPModule?: unknown;
  /** `import * as serverStreamableHTTPModule from '@modelcontextprotocol/sdk/server/streamableHttp.js'`. */
  serverStreamableHTTPModule?: unknown;
}

export interface InitializeOptions {
  /** API key for traceroot. Falls back to TRACEROOT_API_KEY env var. */
  apiKey?: string;
  /** Base URL for the traceroot backend. Defaults to https://app.traceroot.ai */
  baseUrl?: string;
  /**
   * Modules to instrument.
   * - undefined → auto-instrument all supported modules (CJS only, RITM hooks)
   * - {}        → disable all auto-instrumentation
   * - { openAI: OpenAI } → instrument only the provided modules
   *
   * LangChain note: pass `import * as lcCallbackManager from '@langchain/core/callbacks/manager'`
   * as the `langchain` value — NOT the LangChain class itself.
   */
  instrumentModules?: {
    openAI?: unknown;
    anthropic?: unknown;
    langchain?: unknown;
    claudeAgentSDK?: unknown;
    bedrock?: unknown;
    typeSafe?: unknown;
    /**
     * `@modelcontextprotocol/sdk` transport modules for client -> server trace
     * context propagation via `@arizeai/openinference-instrumentation-mcp`.
     */
    mcp?: McpInstrumentationModules;
    /**
     * @openai/agents module ref. Pass `import * as agents from '@openai/agents'`.
     *
     * Replaces the SDK's default OpenAI tracing processor with traceroot's —
     * spans go to traceroot only, NOT to OpenAI's tracing backend.
     * To dual-export, call `addTraceProcessor(...)` from `@openai/agents`
     * after `initialize()`.
     */
    openaiAgents?: unknown;
    /**
     * @earendil-works/pi-coding-agent module ref, or a
     * {@link PiCodingAgentInstrumentation} wrapper (`{ module: pi, config }`)
     * to override `captureContent`/`captureToolIo` — a deliberate divergence
     * from {@link claudeAgentSDK}, which has no config at all.
     *
     * Traces through the globally-registered provider and builds no export
     * pipeline of its own, so there is no apiKey/baseUrl to thread here.
     */
    piCodingAgent?: unknown;
    /**
     * @earendil-works/pi-agent-core module ref (`import * as piAgentCore from
     * '@earendil-works/pi-agent-core'`), passed as `{ Agent }` or the module
     * namespace itself. Instruments the standalone `Agent` class's `prompt()`/
     * `subscribe()` — a narrower surface than {@link piCodingAgent}'s AgentSession
     * (no steer()/followUp()/dispose()). Config (captureContent/captureToolIo/
     * onToolSpan) is not threaded through this option; call
     * `instrumentPiAgentCore(mod, config)` directly for that.
     */
    piAgentCore?: unknown;
  };
  /** Use SimpleSpanProcessor instead of BatchSpanProcessor. Useful for scripts/tests. */
  disableBatch?: boolean;
  /**
   * Decide, per finished span, whether it is exported; return false to drop it.
   * The span still runs and still parents its children, it just never leaves
   * the process. Meant for spans a third-party library opens on the global
   * tracer that carry nothing a reader can use. Receives the finished
   * `ReadableSpan` (name, attributes, instrumentationScope). A throwing
   * predicate counts as "export".
   */
  exportSpan?: (span: ReadableSpan) => boolean;
  /**
   * Rewrite a finished span's attributes before export to traceroot, so
   * personal data never reaches traceroot; return the attributes to keep.
   * Other exporters still see the original span. Also runs on event
   * attributes and the status message. It receives the attributes as they
   * will be exported, including keys derived from the Vercel AI SDK ones.
   * traceroot's bookkeeping keys (its own `traceroot.*` keys plus user,
   * session, model, token usage and span kind) are not passed in; recorded
   * input, output, metadata, prompt, model parameters and eval error, score
   * value and score comment are. A function that throws or returns
   * a non-object (e.g. null or an array) fails closed: span and trace metadata
   * are dropped, and every other value except numbers and booleans becomes
   * '[redaction failed]'. It may be async (e.g. to call a detection service)
   * and runs when spans are exported; a promise that rejects or does not
   * settle within 5 seconds fails closed the same way. A call that misses the
   * deadline is not cancelled; its late answer is ignored. Eval results uploaded
   * to traceroot are redacted too; datasets and scorer definitions are not.
   */
  redact?: Redact;
  /** OTel diagnostic log level. Defaults to 'error'. */
  logLevel?: 'debug' | 'info' | 'warn' | 'error';
  /**
   * Disable all tracing. Falls back to TRACEROOT_ENABLED env var ('false' disables).
   * When false, initialize() is a no-op and no spans are recorded. If tracing has already
   * started, it stays on until shutdown().
   */
  enabled?: boolean;
  /**
   * Deployment environment tag (e.g. 'production', 'staging').
   * Falls back to TRACEROOT_ENVIRONMENT env var.
   * Stamped on every span as 'deployment.environment'.
   */
  environment?: string;
  /**
   * Git repository in normalized 'owner/repo' form (e.g. 'acme/my-service').
   * Falls back to TRACEROOT_GIT_REPO env var, then auto-detected via `git remote get-url origin`.
   */
  gitRepo?: string;
  /**
   * Git commit SHA (typically a 40-character hash). Falls back to TRACEROOT_GIT_REF env var,
   * then auto-detected via `git rev-parse HEAD`.
   */
  gitRef?: string;
  /**
   * Attributes stamped on EVERY span (root and children), applied at span start so
   * they survive any batch composition. Reserve the `traceroot.*` namespace.
   * e.g. { 'traceroot.source': 'detector' }.
   */
  globalAttributes?: Record<string, string | number | boolean>;
  /**
   * Internal / trusted export mode. When set, spans export to `baseUrl + path` with
   * the project id in an `X-Project-Id` header only when a process-default projectId
   * is configured, plus the given headers, instead of the public route + Bearer apiKey.
   * Presence of this option also unlocks deterministic trace-id forcing (see `traceId`
   * on ObserveOptions/StartSpanOptions). Leave unset for normal (public) operation.
   */
  internalExport?: {
    /** Ingest path appended to baseUrl, e.g. '/api/v1/internal/traces'. Must start with '/'. */
    path: string;
    /**
     * Optional process-default project id, sent as the `X-Project-Id` header.
     * The server uses it only as a request-level fallback for spans lacking the
     * per-span attribute. Prefer per-root attribution via the `projectId` option
     * on observe()/startSpan(); leave this unset when every root sets its own.
     * When this is unset, spans that end up with no per-span project id are dropped
     * at export (with a one-time warning) rather than guessed.
     */
    projectId?: string;
    /** Extra headers, e.g. { 'X-Internal-Secret': '...' }. Auth-only by convention. */
    headers?: Record<string, string>;
  };
}

/** LLM token usage. Known fields map to OpenInference token-count keys;
 *  extra keys are preserved in the traceroot.llm.usage blob. */
export interface TokenUsage {
  /** Uncached prompt tokens. */
  input?: number;
  /** Completion tokens. */
  output?: number;
  /** Cache-read (Anthropic cache_read_input_tokens). */
  cacheRead?: number;
  /** Cache-write / creation (Anthropic cache_creation_input_tokens). */
  cacheWrite?: number;
  /** Total; derived from prompt+completion if omitted. */
  total?: number;
  [key: string]: number | undefined;
}

export interface StartSpanOptions {
  name: string;
  type?: SpanType;
  input?: unknown;
  metadata?: Record<string, unknown>;
  tags?: string[];
  sessionId?: string;
  userId?: string;
  model?: string;
  modelParameters?: Record<string, unknown>;
  /** Arbitrary span attributes (see {@link SpanUpdate.attributes}). */
  attributes?: Record<string, string | number | boolean>;
  /**
   * Force this root span's trace id to an explicit lowercase 32-hex string.
   * Honored ONLY in internal export mode; ignored (with a warning) otherwise.
   * Starts a root — mutually exclusive with `parent` (throws if both are given).
   * Malformed ids throw.
   */
  traceId?: string;
  /**
   * Attribute this root and its descendants to a project (`traceroot.project_id`
   * on every span). Honored ONLY in internal export mode; ignored (with a warning)
   * otherwise. Applies to a new root — mutually exclusive with `parent` (throws if
   * both are given); children inherit it. Under an ambient active span the value
   * applies from this span downward, which splits the trace's project routing —
   * avoid that unless it is exactly what you mean. Malformed values throw.
   */
  projectId?: string;
  /** Explicit parent handle. Default: the current active span. */
  parent?: import('./spans').Span;
}

export interface SpanUpdate {
  name?: string;
  input?: unknown;
  output?: unknown;
  metadata?: Record<string, unknown>;
  model?: string;
  modelParameters?: Record<string, unknown>;
  usage?: TokenUsage;
  /** Total cost of this LLM call in USD; replaces traceroot's computed price for this span. */
  cost?: number;
  /**
   * Arbitrary span attributes for keys the typed fields above don't cover
   * (e.g. `gen_ai.*` semconv keys, domain-specific tags). Set through to the
   * underlying span verbatim — the escape hatch so callers never need raw
   * OpenTelemetry for a one-off attribute.
   */
  attributes?: Record<string, string | number | boolean>;
}
