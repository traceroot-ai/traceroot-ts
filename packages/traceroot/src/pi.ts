import { win32 } from 'node:path';
import { context, diag, SpanKind, SpanStatusCode, trace } from '@opentelemetry/api';
import type { Context, Span, Tracer } from '@opentelemetry/api';
import {
  OI_INPUT_VALUE,
  OI_LLM_MODEL_NAME,
  OI_LLM_TOKEN_COUNT_CACHE_READ,
  OI_LLM_TOKEN_COUNT_CACHE_WRITE,
  OI_LLM_TOKEN_COUNT_COMPLETION,
  OI_LLM_TOKEN_COUNT_PROMPT,
  OI_LLM_TOKEN_COUNT_TOTAL,
  OI_OUTPUT_VALUE,
  OI_SPAN_KIND,
  OI_TRACE_SESSION_ID,
  TOOL_NAME,
} from './constants';
import { getIntegrationTracer } from './integration-tracer';
import { SDK_VERSION } from './processor';
import { forcedTraceRootContext } from './trace-id';
import type { PiCodingAgentInstrumentation } from './types';

/**
 * Hand-transcribed local mirror of @earendil-works/pi-coding-agent / pi-agent-core, verified against published .d.ts at 0.80.6.
 */

export interface Usage {
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
  reasoning?: number;
  totalTokens: number;
  cost: {
    input: number;
    output: number;
    cacheRead: number;
    cacheWrite: number;
    total: number;
  };
}

export type StopReason = 'stop' | 'length' | 'toolUse' | 'error' | 'aborted';

export interface AssistantMessage {
  role: 'assistant';
  content: unknown[];
  api: string;
  provider: string;
  model: string;
  responseModel?: string;
  responseId?: string;
  usage: Usage;
  stopReason: StopReason;
  errorMessage?: string;
  timestamp: number;
}

export interface UserMessage {
  role: 'user';
  content: unknown;
  timestamp: number;
}

export interface ToolResultMessage {
  role: 'toolResult';
  toolCallId: string;
  toolName: string;
  content: unknown[];
  details?: unknown;
  isError: boolean;
  timestamp: number;
}

// The real AgentMessage union is wider; every consumer here narrows by `.role` first, so these four suffice.
export interface OtherAgentMessage {
  role: 'bashExecution' | 'custom' | 'branchSummary' | 'compactionSummary';
  timestamp?: number;
}

export type AgentMessage = AssistantMessage | UserMessage | ToolResultMessage | OtherAgentMessage;

// Shapes shared by AgentSession.subscribe() and Agent.subscribe(); the former also adds `willRetry` to agent_end.
export type AgentEvent =
  | { type: 'agent_start' }
  | { type: 'agent_end'; messages: AgentMessage[]; willRetry?: boolean }
  | { type: 'turn_start' }
  | { type: 'turn_end'; message: AgentMessage; toolResults: ToolResultMessage[] }
  | { type: 'message_start'; message: AgentMessage }
  | { type: 'message_update'; message: AgentMessage }
  | { type: 'message_end'; message: AgentMessage }
  | { type: 'tool_execution_start'; toolCallId: string; toolName: string; args: unknown }
  | {
      type: 'tool_execution_update';
      toolCallId: string;
      toolName: string;
      args: unknown;
      partialResult: unknown;
    }
  | {
      type: 'tool_execution_end';
      toolCallId: string;
      toolName: string;
      result: unknown;
      isError: boolean;
    };

export interface PromptOptions {
  images?: unknown[];
  streamingBehavior?: 'steer' | 'followUp';
}

export interface AgentSessionInstance {
  readonly sessionId?: string;
  /** True while a run is actively executing; prompt() routes through steer()/followUp() instead of starting fresh (see isQueueOnlySteer). */
  readonly isStreaming?: boolean;
  prompt(text: string, options?: PromptOptions): Promise<void>;
  /** Queue a steering message mid-run. Optional so a partial double doesn't disable instrumentation over one missing method. */
  steer?(text: string, images?: unknown[]): Promise<void>;
  /** Queue a follow-up message, processed once the agent has no more tool calls or steering messages left. */
  followUp?(text: string, images?: unknown[]): Promise<void>;
  subscribe(listener: (event: AgentEvent) => void): () => void;
  /** dispose() reassigns the private _eventListeners array to a fresh empty array, so no listener (including this file's own) fires again after dispose(). */
  dispose(): void;
}

export interface AgentSessionConstructor {
  prototype: AgentSessionInstance;
}

/** Structural shape of the imported `@earendil-works/pi-coding-agent` module namespace. */
export interface PiCodingAgentModule {
  AgentSession?: AgentSessionConstructor;
  [key: string]: unknown;
}

export const TRACER_NAME = '@traceroot-ai/pi-coding-agent';

/** Which piece of a run's content a `captureContent` function is being asked to record. */
export type ContentCaptureKind = 'agent_input' | 'agent_output' | 'llm_input' | 'llm_output';

/**
 * What a `captureContent` function receives. Which fields are set depends on the kind:
 * `agent_input` carries the prompt `text`; `agent_output` the run's final `messages`
 * and the last assistant `message`; `llm_input` the `messages` (and `systemPrompt`)
 * sent to the model for that call, when the host exposes them; `llm_output` the
 * assistant `message` the model returned.
 */
export interface ContentCaptureValue {
  text?: string;
  messages?: readonly AgentMessage[];
  systemPrompt?: string;
  message?: AgentMessage;
}

/**
 * Handed to a capture function for the span its value lands on. A capture
 * function is only ever called for a recording span, so whatever it writes
 * into `attributes` is set on that span next to the value — the place for a
 * marker such as "this content was cut", which a query or a viewer can key on.
 */
export interface CaptureContext {
  attributes: Record<string, string | number | boolean>;
}

/**
 * Decides what text lands on a span for one piece of content: return the string to
 * record, or `undefined` to record nothing. Lets a host redact, cap, or summarise
 * prompts and completions before they leave the process, the same way a
 * `ToolIoCapture` does for tool I/O.
 */
export type ContentCaptureFn = (
  kind: ContentCaptureKind,
  value: ContentCaptureValue,
  ctx: CaptureContext,
) => string | undefined;

/**
 * `true` records the prompt on the AGENT span and the assistant text on the AGENT and
 * LLM spans as-is (the model's input messages are never recorded under `true`: they
 * repeat the whole conversation on every call). `false` records none of it. A
 * function is asked for every kind, `llm_input` included, and is the only way to
 * record model inputs.
 */
export type ContentCapture = boolean | ContentCaptureFn;

export interface PiInstrumentationConfig {
  /** Capture prompt/response text as input.value/output.value on AGENT and LLM spans. Default true. See ContentCapture. */
  captureContent?: ContentCapture;
  /** Capture tool call args/results as input.value/output.value on TOOL spans. Default true. */
  captureToolIo?: boolean;
}

export interface ResolvedPiInstrumentationConfig {
  captureContent: ContentCapture;
  captureToolIo: boolean;
}

/**
 * Records one piece of content on `span` under `capture`: nothing for `false`,
 * the instrumentation's own rendering for `true`, whatever the function returns
 * otherwise, plus any attributes the function asked for. `fallback` is only
 * evaluated when `true` asks for it. Nothing runs for a span that is not
 * recording (no provider registered, or sampled out): capture is the one
 * instrumentation cost that scales with the content, and a host with tracing
 * off must not pay it on every call.
 */
export function captureContentOnto(
  span: Span,
  key: string,
  capture: ContentCapture,
  kind: ContentCaptureKind,
  value: ContentCaptureValue,
  fallback: () => string | undefined,
): void {
  if (capture === false || !span.isRecording()) return;
  if (capture === true) {
    setAttr(span, key, fallback());
    return;
  }
  // A host's capture function must never abort the run it observes: a throw
  // records nothing for this piece and is logged, like a throwing tool capture.
  const ctx: CaptureContext = { attributes: {} };
  let text: string | undefined;
  try {
    text = capture(kind, value, ctx);
  } catch (err) {
    diag.warn(`[traceroot-pi] captureContent threw for ${kind}; recording nothing:`, err);
    return;
  }
  setAttr(span, key, text);
  applyCaptureAttributes(span, ctx);
}

/** Sets what a capture function wrote into its context's `attributes` on the span. */
export function applyCaptureAttributes(span: Span, ctx: CaptureContext): void {
  for (const [key, value] of Object.entries(ctx.attributes)) setAttr(span, key, value);
}

export function resolveConfig(config?: PiInstrumentationConfig): ResolvedPiInstrumentationConfig {
  const captureContent = config?.captureContent ?? true;
  const captureToolIo = config?.captureToolIo ?? true;
  return {
    captureContent,
    captureToolIo,
  };
}

const OI_SPAN_KIND_VALUE = {
  AGENT: 'AGENT',
  LLM: 'LLM',
  TOOL: 'TOOL',
} as const;

// Attribute triad matching other traceroot-ts integrations: OpenInference span-kind, OTel gen_ai.*, traceroot.pi.* retry/force-close markers.
const TR_ATTRIBUTES = {
  RETRY_COUNT: 'traceroot.pi.retry_count',
  FORCE_CLOSED: 'traceroot.pi.force_closed',
  FORCE_CLOSED_REASON: 'traceroot.pi.force_closed_reason',
} as const;

// Pi reports usage in the gen_ai.* family; LLM spans dual-write the OpenInference
// llm.* keys (from constants.ts) alongside these — see openLlmSpan/closeLlmSpan.
const GEN_AI_ATTRIBUTES = {
  SYSTEM: 'gen_ai.system',
  REQUEST_MODEL: 'gen_ai.request.model',
  RESPONSE_MODEL: 'gen_ai.response.model',
  USAGE_INPUT_TOKENS: 'gen_ai.usage.input_tokens',
  USAGE_OUTPUT_TOKENS: 'gen_ai.usage.output_tokens',
  CACHE_WRITE_INPUT_TOKENS: 'gen_ai.usage.cache_creation_input_tokens',
  CACHE_READ_INPUT_TOKENS: 'gen_ai.usage.cache_read_input_tokens',
  TOOL_NAME: 'gen_ai.tool.name',
  TOOL_CALL_ID: 'gen_ai.tool.call.id',
} as const;

function setAttr(
  span: Span,
  key: string,
  value: string | number | boolean | undefined | null,
): void {
  if (value === undefined || value === null) return;
  span.setAttribute(key, value);
}

// Pi's usage.input leaves out cacheRead and cacheWrite. Report it gross, as
// applyUsage does and as gen_ai.usage.input_tokens is defined, so the backend's
// input - cache_read - cache_write gets the uncached count back.
function grossInputTokens(usage: Usage | undefined): number | undefined {
  if (usage?.input == null) return undefined;
  return usage.input + (usage.cacheRead ?? 0) + (usage.cacheWrite ?? 0);
}

function endSpanSafe(span: Span | undefined): void {
  if (!span) return;
  try {
    span.end();
  } catch {
    // Never let a misbehaving OTel exporter/processor crash the host app.
  }
}

// Caps exported tool JSON so one call can't inflate a span's attribute payload without bound.
const MAX_TOOL_IO_JSON_CHARS = 32 * 1024; // 32 KB of UTF-16 code units

// Caps array/object breadth so a "wide" payload (tens of thousands of small entries,
// e.g. a custom/MCP tool result) can't fully materialize in JSON.stringify before
// capJsonWithMarker discards it — bounds transient serialization cost, not just the
// final attribute size.
const MAX_TOOL_IO_ENTRIES = 2048;

// Appended whenever capJsonWithMarker cuts, so truncation is distinguishable from coincidence.
const TRUNCATION_MARKER = '…[truncated]';

function capJsonWithMarker(json: string): string {
  if (json.length <= MAX_TOOL_IO_JSON_CHARS) return json;
  return `${json.slice(0, MAX_TOOL_IO_JSON_CHARS)}${TRUNCATION_MARKER}`;
}

// Caps each oversized string field AND array/object breadth while walking the tree, so
// neither one huge field nor tens of thousands of small ones fully materialize first.
function capFieldReplacer(_key: string, value: unknown): unknown {
  if (typeof value === 'string' && value.length > MAX_TOOL_IO_JSON_CHARS) {
    return value.slice(0, MAX_TOOL_IO_JSON_CHARS);
  }
  if (Array.isArray(value) && value.length > MAX_TOOL_IO_ENTRIES) {
    return [...value.slice(0, MAX_TOOL_IO_ENTRIES), TRUNCATION_MARKER];
  }
  if (value !== null && typeof value === 'object' && !Array.isArray(value)) {
    const keys = Object.keys(value as Record<string, unknown>);
    if (keys.length > MAX_TOOL_IO_ENTRIES) {
      const capped: Record<string, unknown> = {};
      for (const key of keys.slice(0, MAX_TOOL_IO_ENTRIES)) {
        capped[key] = (value as Record<string, unknown>)[key];
      }
      capped[TRUNCATION_MARKER] = TRUNCATION_MARKER;
      return capped;
    }
  }
  return value;
}

// JSON.stringify can return undefined for a top-level undefined value, despite its `string` type — short-circuit before capJsonWithMarker's .length.
function stringifyToolIo(value: unknown): string | undefined {
  if (value === undefined) return undefined;
  return JSON.stringify(value, capFieldReplacer);
}

function assistantTextOf(message: AgentMessage | undefined): string | undefined {
  if (!message) return undefined;
  if (message.role === 'user' && typeof message.content === 'string') return message.content;
  if (message.role !== 'assistant') return undefined;
  // Malformed/non-array content is treated as "no text", not thrown, to avoid skipping the caller's span close.
  if (!Array.isArray(message.content)) return undefined;
  const parts = message.content
    .filter((c): c is { type: 'text'; text: string } => {
      return typeof c === 'object' && c !== null && (c as { type?: unknown }).type === 'text';
    })
    .map((c) => c.text);
  return parts.length > 0 ? parts.join('') : undefined;
}

interface ToolCallPart {
  type: 'toolCall';
  id?: string;
  name?: string;
  arguments?: unknown;
}

function isToolCallPart(part: unknown): part is ToolCallPart {
  return (
    typeof part === 'object' && part !== null && (part as { type?: unknown }).type === 'toolCall'
  );
}

// OpenAI-convention function-call `arguments` is a JSON *string*: keep a string
// as-is, else serialize. A non-serializable value (circular/BigInt) collapses to
// "" rather than throwing, so one bad arg can't drop the whole output.
function toolCallArgumentsString(args: unknown): string {
  if (typeof args === 'string') return args;
  try {
    return JSON.stringify(args) ?? '';
  } catch {
    return '';
  }
}

// Output value for an assistant turn. A text-only turn stays a plain string
// (unchanged). A turn that ISSUED tool calls — which is exactly the turn that
// owns the nested TOOL spans — serializes an OpenAI-style assistant message so
// the tool calls the model produced aren't silently dropped from the LLM span
// (assistantTextOf alone returns undefined for a tool-call-only turn). Mirrors
// claude-agent-sdk.ts, which serializes the full assistant message content.
function assistantOutputValue(message: AgentMessage | undefined): string | undefined {
  const text = assistantTextOf(message);
  if (!message || message.role !== 'assistant' || !Array.isArray(message.content)) {
    return text;
  }
  const toolCalls = message.content.filter(isToolCallPart).map((part) => ({
    id: part.id,
    type: 'function' as const,
    function: { name: part.name, arguments: toolCallArgumentsString(part.arguments) },
  }));
  if (toolCalls.length === 0) return text;
  try {
    return capJsonWithMarker(
      JSON.stringify({ role: 'assistant', content: text ?? null, tool_calls: toolCalls }),
    );
  } catch {
    // arguments are already strings, so this should not throw; never lose the close.
    return text;
  }
}

export function openRootSpan(
  tracer: Pick<Tracer, 'startSpan'>,
  parentCtx: Context,
  input: {
    text: string | undefined;
    sessionId: string | undefined;
    captureContent: ContentCapture;
  },
): Span {
  const span = tracer.startSpan('AgentSession.prompt', { kind: SpanKind.INTERNAL }, parentCtx);
  setAttr(span, OI_SPAN_KIND, OI_SPAN_KIND_VALUE.AGENT);
  setAttr(span, OI_TRACE_SESSION_ID, input.sessionId);
  captureContentOnto(
    span,
    OI_INPUT_VALUE,
    input.captureContent,
    'agent_input',
    { text: input.text },
    () => input.text,
  );
  return span;
}

// Stamps output onto the root span without ending it; continuations share one root, so the last agent_end wins.
export function stampRootOutput(
  span: Span,
  finalMessages: AgentMessage[],
  captureContent: ContentCapture,
): void {
  if (captureContent === false) return;
  let lastAssistant: AgentMessage | undefined;
  for (let i = finalMessages.length - 1; i >= 0; i -= 1) {
    if (finalMessages[i].role === 'assistant') {
      lastAssistant = finalMessages[i];
      break;
    }
  }
  captureContentOnto(
    span,
    OI_OUTPUT_VALUE,
    captureContent,
    'agent_output',
    { messages: finalMessages, message: lastAssistant },
    () => assistantOutputValue(lastAssistant),
  );
}

// Ends the root span exactly once, when the wrapping prompt() call's own returned promise settles.
export function finalizeRootSpan(
  span: Span,
  retryCount: number,
  status: { code: SpanStatusCode; message?: string },
  error?: unknown,
): void {
  // Called from a detached .then() chain nobody awaits, so guard against unhandledRejection here too.
  try {
    setAttr(span, TR_ATTRIBUTES.RETRY_COUNT, retryCount);
    span.setStatus(status);
    if (error !== undefined) {
      span.recordException(error instanceof Error ? error : new Error(String(error)));
    }
  } catch {
    // best-effort, same as endSpanSafe
  }
  endSpanSafe(span);
}

/**
 * `input`, when the host can supply it, is what this model call was given: the
 * conversation so far and the system prompt. Only a `captureContent` function
 * records it (see ContentCapture); the boolean form never does.
 */
export function openLlmSpan(
  tracer: Pick<Tracer, 'startSpan'>,
  parentCtx: Context,
  message: AssistantMessage,
  input?: {
    captureContent: ContentCapture;
    messages?: readonly AgentMessage[];
    systemPrompt?: string;
  },
): Span {
  const span = tracer.startSpan(message.model || 'pi.llm', { kind: SpanKind.CLIENT }, parentCtx);
  setAttr(span, OI_SPAN_KIND, OI_SPAN_KIND_VALUE.LLM);
  setAttr(span, GEN_AI_ATTRIBUTES.SYSTEM, message.provider);
  setAttr(span, GEN_AI_ATTRIBUTES.REQUEST_MODEL, message.model);
  // Dual-write the OpenInference llm.* family alongside gen_ai.* for downstream
  // consumers. model_name starts at the request model; closeLlmSpan resolves it.
  setAttr(span, OI_LLM_MODEL_NAME, message.model);
  if (input) {
    captureContentOnto(
      span,
      OI_INPUT_VALUE,
      input.captureContent,
      'llm_input',
      { messages: input.messages, systemPrompt: input.systemPrompt, message },
      () => undefined,
    );
  }
  return span;
}

/**
 * Why a run failed, or undefined when it did not. pi does not reject prompt()
 * when a model call fails or is aborted: it ends the run with an assistant
 * message whose stopReason says so, and the promise resolves.
 */
export function runFailure(finalMessages: readonly AgentMessage[]): string | undefined {
  for (let i = finalMessages.length - 1; i >= 0; i -= 1) {
    const message = finalMessages[i];
    if (message.role === 'assistant') return messageFailure(message);
  }
  return undefined;
}

function messageFailure(message: AssistantMessage): string | undefined {
  if (message.stopReason !== 'error' && message.stopReason !== 'aborted') return undefined;
  return message.errorMessage || message.stopReason;
}

export function closeLlmSpan(
  span: Span,
  message: AssistantMessage,
  captureContent: ContentCapture,
): void {
  span.updateName(message.responseModel || message.model || 'pi.llm');
  setAttr(span, GEN_AI_ATTRIBUTES.RESPONSE_MODEL, message.responseModel || message.model);
  const inputTokens = grossInputTokens(message.usage);
  setAttr(span, GEN_AI_ATTRIBUTES.USAGE_INPUT_TOKENS, inputTokens);
  setAttr(span, GEN_AI_ATTRIBUTES.USAGE_OUTPUT_TOKENS, message.usage?.output);
  setAttr(span, GEN_AI_ATTRIBUTES.CACHE_READ_INPUT_TOKENS, message.usage?.cacheRead);
  setAttr(span, GEN_AI_ATTRIBUTES.CACHE_WRITE_INPUT_TOKENS, message.usage?.cacheWrite);
  // OpenInference llm.* dual-write of the same numbers (see openLlmSpan). Pi
  // reports totalTokens directly, so llm.token_count.total uses it as-is rather
  // than recomputing prompt+completion.
  setAttr(span, OI_LLM_MODEL_NAME, message.responseModel || message.model);
  setAttr(span, OI_LLM_TOKEN_COUNT_PROMPT, inputTokens);
  setAttr(span, OI_LLM_TOKEN_COUNT_COMPLETION, message.usage?.output);
  setAttr(span, OI_LLM_TOKEN_COUNT_TOTAL, message.usage?.totalTokens);
  setAttr(span, OI_LLM_TOKEN_COUNT_CACHE_READ, message.usage?.cacheRead);
  setAttr(span, OI_LLM_TOKEN_COUNT_CACHE_WRITE, message.usage?.cacheWrite);
  captureContentOnto(span, OI_OUTPUT_VALUE, captureContent, 'llm_output', { message }, () =>
    assistantOutputValue(message),
  );
  const failure = messageFailure(message);
  if (failure !== undefined) {
    span.setStatus({ code: SpanStatusCode.ERROR, message: failure });
  }
  endSpanSafe(span);
}

// Privacy-safe tool span naming: never a full file path, commands/basenames capped to MAX_NAME_SEGMENT_CHARS.
const basename = win32.basename;

const MAX_NAME_SEGMENT_CHARS = 60;

const TOOL_PATH_ARGUMENT_KEYS = [
  'path',
  'file',
  'filePath',
  'file_path',
  'filename',
  'target',
] as const;

function firstPathArgument(args: Record<string, unknown>): string | undefined {
  for (const key of TOOL_PATH_ARGUMENT_KEYS) {
    const value = args[key];
    if (typeof value === 'string' && value) return value;
  }
  return undefined;
}

function truncateWithEllipsis(text: string, maxLen: number): string {
  if (text.length <= maxLen) return text;
  return `${text.slice(0, maxLen)}…`;
}

export function describeToolCallSpan(toolName: string, args: unknown): string {
  if (args && typeof args === 'object') {
    const a = args as Record<string, unknown>;
    // Checked first, exclusively by command, so an incidental path/target argument (e.g. cwd) can't shadow it.
    if (toolName === 'bash' && typeof a.command === 'string' && a.command) {
      const cmd = a.command.replace(/\s+/g, ' ').trim();
      if (cmd) return `bash: ${truncateWithEllipsis(cmd, MAX_NAME_SEGMENT_CHARS)}`;
    }
    const pathLike = firstPathArgument(a);
    if (pathLike) {
      const base = basename(pathLike);
      // Can still basename() to '' (e.g. "/") — fall through instead of "toolName: ".
      if (base) {
        return `${toolName}: ${truncateWithEllipsis(base, MAX_NAME_SEGMENT_CHARS)}`;
      }
    }
  }
  return toolName;
}

export function openToolSpan(
  tracer: Pick<Tracer, 'startSpan'>,
  parentCtx: Context,
  toolCallId: string,
  toolName: string,
  args: unknown,
  captureToolIo: boolean,
): Span {
  const span = tracer.startSpan(toolName, { kind: SpanKind.INTERNAL }, parentCtx);
  setAttr(span, OI_SPAN_KIND, OI_SPAN_KIND_VALUE.TOOL);
  // Dual-write OpenInference tool.name alongside gen_ai.tool.name (matches
  // claude-agent-sdk.ts) so dashboards keyed on the OI attribute surface pi tool spans.
  setAttr(span, TOOL_NAME, toolName);
  setAttr(span, GEN_AI_ATTRIBUTES.TOOL_NAME, toolName);
  setAttr(span, GEN_AI_ATTRIBUTES.TOOL_CALL_ID, toolCallId);
  // captureToolIo gates arg-derived content in the NAME too, not just input/output:
  // a bash command or file path is tool IO and must not leak into the span name when
  // the caller opted out (e.g. `bash: curl -H "Authorization: Bearer ..."`).
  if (captureToolIo) recordToolArgs(span, toolName, args);
  return span;
}

/**
 * Names the tool span after its call and records the args as its input. Only
 * for a recording span: serialising tool I/O is the instrumentation's one
 * content-sized cost, and a span nobody will export (no provider, sampled
 * out) must not pay it.
 */
export function recordToolArgs(span: Span, toolName: string, args: unknown): void {
  if (!span.isRecording()) return;
  span.updateName(describeToolCallSpan(toolName, args));
  try {
    const serializedArgs = stringifyToolIo(args);
    if (serializedArgs !== undefined) {
      setAttr(span, OI_INPUT_VALUE, capJsonWithMarker(serializedArgs));
    }
  } catch {
    // args may contain circular refs or BigInt — skip rather than crash.
  }
}

export function closeToolSpan(
  span: Span,
  result: unknown,
  isError: boolean,
  captureToolIo: boolean,
): void {
  if (captureToolIo && span.isRecording()) {
    try {
      const serializedResult = stringifyToolIo(result);
      if (serializedResult !== undefined) {
        setAttr(span, OI_OUTPUT_VALUE, capJsonWithMarker(serializedResult));
      }
    } catch {
      // result may contain circular refs or BigInt — skip rather than crash.
    }
  }
  if (isError) {
    span.setStatus({ code: SpanStatusCode.ERROR });
  }
  endSpanSafe(span);
}

// Used when a span is force-closed by a later event; only the setAttr call is guarded so a throw there can't skip endSpanSafe.
export function closeDanglingSpan(span: Span | undefined): void {
  if (!span) return;
  try {
    setAttr(span, TR_ATTRIBUTES.FORCE_CLOSED, true);
  } catch (err) {
    // diag.warn, not console: proper OTel logging infrastructure, silent unless the host registers a DiagLogger, and it must never throw mid-flight.
    diag.warn('[traceroot-pi] failed to mark a dangling span force_closed (still ending it):', err);
  }
  endSpanSafe(span);
}

// Symbol.for(), not a bare Symbol(): two independently-loaded copies of this package must see the same registry key to detect a second instrumentPiCodingAgent() call — do not change this without adding multiplexing support.
const WRAPPED = Symbol.for('traceroot.pi.wrapped');

interface SessionSpanState {
  rootSpan: Span | undefined;
  rootCtx: Context | undefined;
  llmSpan: Span | undefined;
  llmCtx: Context | undefined;
  toolSpans: Map<string, Span>;
  retryCount: number;
  /** Why the latest attempt under this root failed; a retry that succeeds clears it. */
  failure: string | undefined;
}

// Force-closes spans left open by an abandoned run, root only when requested.
function sweepDanglingSpans(
  state: SessionSpanState,
  options: { includeRoot?: boolean } = {},
): void {
  for (const [, span] of state.toolSpans) {
    closeDanglingSpan(span);
  }
  state.toolSpans.clear();
  closeDanglingSpan(state.llmSpan);
  state.llmSpan = undefined;
  state.llmCtx = undefined;
  if (options.includeRoot) {
    closeDanglingSpan(state.rootSpan);
    state.rootSpan = undefined;
    state.rootCtx = undefined;
  }
}

// Guarantees subscribe() ran once — proto.prompt/steer/followUp can each independently be a session's first call.
function ensureSubscribed(
  session: AgentSessionInstance,
  tracer: Pick<Tracer, 'startSpan'>,
  config: ResolvedPiInstrumentationConfig,
  subscribedSessions: WeakSet<AgentSessionInstance>,
  sessionSpanState: WeakMap<AgentSessionInstance, SessionSpanState>,
): void {
  if (subscribedSessions.has(session)) return;
  subscribedSessions.add(session);
  attachSpanListener(session, tracer, config, sessionSpanState);
}

/**
 * An `instrumentModules.piCodingAgent` value is the `{ module, config }` wrapper
 * form (vs a raw pi module ref) when it carries a `module` property and is NOT
 * itself a pi module namespace. The negative `AgentSession` check guards against a
 * future pi module that also exports a `module` symbol: the real pi namespace
 * exposes `AgentSession`, the wrapper does not, so the two stay distinguishable.
 */
function isPiCodingAgentWrapper(entry: unknown): entry is PiCodingAgentInstrumentation {
  return (
    typeof entry === 'object' &&
    entry !== null &&
    'module' in entry &&
    (entry as { module?: unknown }).module != null &&
    !('AgentSession' in entry)
  );
}

/**
 * Dispatcher entry point for pi, called once by wireInstrumentations() in
 * instrumentation.ts. Kept here rather than inline in that shared file so the
 * dispatcher stays symmetric with claude/openai (one import + one call). Unwraps
 * the optional { module, config } form; pi carries its own captureContent/
 * captureToolIo config, passed through unmerged (there is no apiKey/baseUrl to
 * thread). A throw from instrumentPiCodingAgent() surfaces, same as claude's.
 */
export function wirePiCodingAgentInstrumentation(entry: unknown): void {
  let mod: unknown = entry;
  let explicitConfig: PiInstrumentationConfig | undefined;
  if (isPiCodingAgentWrapper(entry)) {
    mod = entry.module;
    explicitConfig = entry.config;
  }
  instrumentPiCodingAgent(mod, explicitConfig);
}

export function instrumentPiCodingAgent(sdk: unknown, config?: PiInstrumentationConfig): unknown {
  const mod = sdk as PiCodingAgentModule;

  const resolved = resolveConfig(config);

  // Stamped on AgentSession.prototype, never on `mod`: an ESM namespace object is permanently non-extensible, so defineProperty(mod, ...) would throw.
  const proto = mod?.AgentSession?.prototype as
    | (AgentSessionInstance & { [WRAPPED]?: boolean })
    | undefined;
  if (typeof proto?.prompt !== 'function' || typeof proto?.subscribe !== 'function') {
    // Fail loudly: a pi SDK rename must not silently emit zero traces.
    throw new Error(
      '[traceroot-pi] AgentSession.prototype.prompt/subscribe not found — cannot install instrumentation.',
    );
  }

  // Idempotent no-op on a second install for the same sdk; the first call's config stands.
  if (proto[WRAPPED]) {
    return sdk;
  }

  // resolve at use, never capture: TraceRoot.shutdown() calls trace.disable(),
  // which swaps the OTel proxy provider for a fresh instance. A tracer captured
  // once here would stay bound to the old, now-detached provider, so after a
  // shutdown()/initialize() cycle every span it opens goes silently dark.
  // Re-resolve the globally-registered provider on each span-open.
  const tracer: Pick<Tracer, 'startSpan'> = {
    startSpan: (name, options, ctx) =>
      getIntegrationTracer(TRACER_NAME, SDK_VERSION).startSpan(name, options, ctx),
  };

  const subscribedSessions = new WeakSet<AgentSessionInstance>();
  // Out-of-band, since dispose() (below) has no closure over a session.
  const sessionSpanState = new WeakMap<AgentSessionInstance, SessionSpanState>();

  const rollback: Array<() => void> = [];
  try {
    const originalPrompt = proto.prompt;
    proto.prompt = function (this: AgentSessionInstance, text, options) {
      ensureSubscribed(this, tracer, resolved, subscribedSessions, sessionSpanState);

      // Queue-only steer: if already streaming with streamingBehavior set, delegate straight through before any root management, or we'd force-close the active run's still-open root.
      const isQueueOnlySteer = this.isStreaming === true && !!options?.streamingBehavior;
      if (isQueueOnlySteer) {
        return originalPrompt.call(this, text, options);
      }

      // Non-undefined: ensureSubscribed() above created or found this entry.
      const state = sessionSpanState.get(this) as SessionSpanState;

      // OVERLAP SAFETY: a new call raced a still-open prior root — force-close it rather than silently leaking it.
      // This can also fire on an accidental double-submit (isStreaming flips only after several awaits inside
      // prompt()), so stamp a distinct reason on the superseded root: its trace is truncated by design, and this
      // keeps that debuggable from the exported data.
      if (state.rootSpan) {
        setAttr(state.rootSpan, TR_ATTRIBUTES.FORCE_CLOSED_REASON, 'superseded_by_new_prompt');
        sweepDanglingSpans(state, { includeRoot: true });
      }

      // context.active() lets a host span nest this trace under it.
      const parentCtx = context.active();
      const rootSpan = openRootSpan(tracer, parentCtx, {
        text: typeof text === 'string' ? text : undefined,
        sessionId: this.sessionId,
        captureContent: resolved.captureContent,
      });
      state.rootSpan = rootSpan;
      state.rootCtx = trace.setSpan(parentCtx, rootSpan);
      state.retryCount = 0;
      state.failure = undefined;

      // Guarded by identity so a mid-run dispose() or a later sweep, which may have already force-closed it, never double-ends. Derives the status message from the error, if any.
      const finalize = (code: SpanStatusCode, error?: unknown): void => {
        if (state.rootSpan !== rootSpan) return;
        state.rootSpan = undefined;
        state.rootCtx = undefined;
        // A rejection can leave the in-flight attempt's spans unclosed.
        sweepDanglingSpans(state);
        const message =
          error === undefined
            ? state.failure
            : error instanceof Error
              ? error.message
              : String(error);
        finalizeRootSpan(rootSpan, state.retryCount, { code, message }, error);
      };

      // A synchronous throw here never reached agent_start: finalize ERROR and rethrow.
      let result: Promise<void>;
      try {
        result = originalPrompt.call(this, text, options);
      } catch (err) {
        finalize(SpanStatusCode.ERROR, err);
        throw err;
      }
      // Separate .then() chain, not a return of result.then(...): that would swallow the rejection since onReject here doesn't rethrow.
      result.then(
        () => finalize(state.failure === undefined ? SpanStatusCode.OK : SpanStatusCode.ERROR),
        (err: unknown) => finalize(SpanStatusCode.ERROR, err),
      );
      return result;
    };
    rollback.push(() => {
      proto.prompt = originalPrompt;
    });

    // Standalone entry points, not prompt() wrappers — needed so a session's first call being one of these still triggers subscribe(). Both just subscribe then delegate, so they share one wrapper.
    const patchSubscribeTrigger = (name: 'steer' | 'followUp'): void => {
      const original = proto[name];
      if (typeof original !== 'function') return;
      proto[name] = function (this: AgentSessionInstance, text: string, images?: unknown[]) {
        ensureSubscribed(this, tracer, resolved, subscribedSessions, sessionSpanState);
        return original.call(this, text, images);
      };
      rollback.push(() => {
        proto[name] = original;
      });
    };
    patchSubscribeTrigger('steer');
    patchSubscribeTrigger('followUp');

    if (typeof proto.dispose === 'function') {
      const originalDispose = proto.dispose;
      proto.dispose = function (this: AgentSessionInstance): void {
        // The real dispose() only clears _eventListeners, so force-close any still-open spans first.
        const state = sessionSpanState.get(this);
        if (state) {
          try {
            sweepDanglingSpans(state, { includeRoot: true });
          } catch (err) {
            // Must never make dispose() throw — the host still needs teardown. diag.warn, not console (see closeDanglingSpan).
            diag.warn(
              '[traceroot-pi] failed to force-close in-flight spans during dispose() (a span may leak):',
              err,
            );
          } finally {
            // sweepDanglingSpans({ includeRoot: true }) above already nulled every span/ctx field; the state is dropped here regardless.
            sessionSpanState.delete(this);
            // Else a reused session would never re-subscribe (still "has" it).
            subscribedSessions.delete(this);
          }
        }
        return originalDispose.call(this);
      };
      rollback.push(() => {
        proto.dispose = originalDispose;
      });
    }

    // Only mark wrapped after every patch succeeded, else a re-entrant call could double-emit spans.
    Object.defineProperty(proto, WRAPPED, { value: true, enumerable: false });
  } catch (err) {
    for (let i = rollback.length - 1; i >= 0; i--) {
      rollback[i]();
    }
    throw new Error('[traceroot-pi] failed to install instrumentation on AgentSession.prototype', {
      cause: err,
    });
  }

  return sdk;
}

function attachSpanListener(
  session: AgentSessionInstance,
  tracer: Pick<Tracer, 'startSpan'>,
  config: ResolvedPiInstrumentationConfig,
  sessionSpanState: WeakMap<AgentSessionInstance, SessionSpanState>,
): void {
  const state: SessionSpanState = {
    rootSpan: undefined,
    rootCtx: undefined,
    llmSpan: undefined,
    llmCtx: undefined,
    toolSpans: new Map(),
    retryCount: 0,
    failure: undefined,
  };
  sessionSpanState.set(session, state);

  session.subscribe((event: AgentEvent) => {
    try {
      handleEvent(event, tracer, config, state);
    } catch (err) {
      // Must never reach Pi's event dispatcher and destabilize its agent loop. diag.warn, not console (see closeDanglingSpan).
      diag.warn(
        '[traceroot-pi] instrumentation handler failed (a span may be missing or incomplete):',
        err,
      );
    }
  });
}

function handleEvent(
  event: AgentEvent,
  tracer: Pick<Tracer, 'startSpan'>,
  config: ResolvedPiInstrumentationConfig,
  state: SessionSpanState,
): void {
  switch (event.type) {
    case 'agent_start': {
      // Sweep dangling spans from a crashed prior attempt; root is untouched (owned by prompt()).
      sweepDanglingSpans(state);
      // An undefined state.rootSpan means this run bypassed the wrapped prompt() call — do not synthesize one.
      break;
    }
    case 'message_start': {
      if (event.message.role !== 'assistant') return;
      // A second message_start with no intervening message_end means the previous LLM span was abandoned — force-close it first.
      closeDanglingSpan(state.llmSpan);
      // Falls back to forcedTraceRootContext() (ROOT_CONTEXT-shaped), never context.active(): the
      // latter is the host's ambient OTel context, unrelated to this session, and would risk
      // cross-trace contamination. forcedTraceRootContext() carries a local eval run's suppression
      // flag forward onto the fresh root instead of silently dropping it the way a bare ROOT_CONTEXT
      // would -- the same fix already applied to spans.ts/observe.ts's forced-trace-id branches.
      const parentCtx = state.rootCtx ?? forcedTraceRootContext();
      state.llmSpan = openLlmSpan(tracer, parentCtx, event.message);
      state.llmCtx = trace.setSpan(parentCtx, state.llmSpan);
      break;
    }
    case 'message_end': {
      if (event.message.role !== 'assistant') return;
      if (state.llmSpan) closeLlmSpan(state.llmSpan, event.message, config.captureContent);
      state.llmSpan = undefined;
      // llmCtx stays alive on purpose: this turn's tool_execution events fire after message_end but before turn_end, and still parent under the ended LLM span.
      break;
    }
    case 'turn_end': {
      // If a stream error cut the turn short before message_end closed llmSpan, sweep force-closes it (and tool spans); root is untouched.
      sweepDanglingSpans(state);
      break;
    }
    case 'tool_execution_start': {
      // An already-open toolCallId would have its Map slot silently overwritten — force-close first.
      const existing = state.toolSpans.get(event.toolCallId);
      closeDanglingSpan(existing);
      // Same forcedTraceRootContext() fallback as message_start above, for the same reason.
      const parentCtx = state.llmCtx ?? state.rootCtx ?? forcedTraceRootContext();
      const span = openToolSpan(
        tracer,
        parentCtx,
        event.toolCallId,
        event.toolName,
        event.args,
        config.captureToolIo,
      );
      state.toolSpans.set(event.toolCallId, span);
      break;
    }
    case 'tool_execution_end': {
      const span = state.toolSpans.get(event.toolCallId);
      if (span) closeToolSpan(span, event.result, event.isError, config.captureToolIo);
      state.toolSpans.delete(event.toolCallId);
      break;
    }
    case 'agent_end': {
      // Mirrors turn_end's sweep; root is not swept (closing it is proto.prompt's job) — this only stamps output onto whatever is open.
      sweepDanglingSpans(state);
      if (state.rootSpan) {
        stampRootOutput(state.rootSpan, event.messages, config.captureContent);
      }
      state.failure = runFailure(event.messages);
      if (event.willRetry) {
        state.retryCount += 1;
      }
      break;
    }
    default:
      break;
  }
}
