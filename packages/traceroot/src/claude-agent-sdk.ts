import { context, SpanStatusCode, trace } from '@opentelemetry/api';
import type { Context, Span as OTelSpan } from '@opentelemetry/api';
import { isDeepStrictEqual } from 'node:util';
import {
  OI_INPUT_VALUE,
  OI_LLM_MODEL_NAME,
  OI_LLM_TOKEN_COUNT_COMPLETION,
  OI_LLM_TOKEN_COUNT_PROMPT,
  OI_OUTPUT_VALUE,
  OI_SPAN_KIND,
  OI_TRACE_SESSION_ID,
  TOOL_NAME,
} from './constants';
import { getIntegrationTracer } from './integration-tracer';

type ClaudeAgentSDKMessage = {
  type?: string;
  subtype?: string;
  message?: {
    id?: string;
    role?: string;
    content?: unknown;
    model?: string;
    usage?: ClaudeUsage;
  };
  parent_tool_use_id?: string | null;
  result?: string;
  usage?: ClaudeUsage;
  modelUsage?: ClaudeModelUsage;
  // Sent by newer Agent SDK versions, but not in their types.
  model_usage_since_last_result?: ClaudeModelUsage;
  num_turns?: number;
  permission_denials?: ({ tool_use_id?: string } | null)[];
  session_id?: string;
  total_cost_usd?: number;
  [key: string]: unknown;
};

type ClaudeUsage = {
  input_tokens?: number;
  output_tokens?: number;
  cache_read_input_tokens?: number;
  cache_creation_input_tokens?: number;
};

// Usage per model, by the name that was asked for.
type ClaudeModelUsage = Record<
  string,
  {
    inputTokens?: number;
    outputTokens?: number;
    cacheReadInputTokens?: number;
    cacheCreationInputTokens?: number;
  } | null
>;

type ClaudeAgentSDKQueryParams = {
  prompt?: string | AsyncIterable<ClaudeAgentSDKMessage>;
  options?: ClaudeAgentSDKQueryOptions;
};

type ClaudeAgentSDKQueryOptions = {
  model?: string;
  maxTurns?: number;
  allowedTools?: string[];
  disallowedTools?: string[];
  permissionMode?: string;
  hooks?: Record<string, HookMatcher[]>;
  [key: string]: unknown;
};

type HookMatcher = {
  matcher?: string;
  hooks: HookCallback[];
};

type HookCallback = (
  input: Record<string, unknown>,
  toolUseId?: string,
  options?: { signal: AbortSignal },
) => Promise<Record<string, unknown>>;

type ClaudeAgentSDKModule = {
  query?: (params: ClaudeAgentSDKQueryParams) => AsyncIterable<ClaudeAgentSDKMessage>;
  [key: string]: unknown;
};

type ToolState = {
  ctx: Context;
  // The error sent for a call that no hook has ended.
  denial?: { reason?: string; time: Date };
  hasSubagent: boolean;
  name: string;
  span: OTelSpan;
  toolUseId: string;
};

type SubagentState = {
  agentId?: string;
  ctx: Context;
  ended?: boolean;
  span: OTelSpan;
  toolUseId: string;
};

type ActiveLLMSpanState = {
  ctx: Context;
  span: OTelSpan;
};

// A model call whose messages are still arriving.
type PendingCall = {
  // When another agent's message or a result followed. Unset again if the call goes on.
  endTime?: Date;
  messageId?: string;
  messages: ClaudeAgentSDKMessage[];
  startTime: Date;
};

// The keys are base model names. `model` is the name to show.
type UsageByModel = Map<string, { model: string; usage: ClaudeUsage }>;

type QueryState = {
  activeLLMSpansByParent: Map<string, ActiveLLMSpanState>;
  agentIdToToolUseId: Map<string, string>;
  ctx: Context;
  params: ClaudeAgentSDKQueryParams;
  // One per agent: the messages of parallel agents interleave.
  pendingCallsByParent: Map<string, PendingCall>;
  querySpan: OTelSpan;
  // The last result's usage of the whole session.
  queryTotals?: UsageByModel;
  rawSubagentToolUseIdToToolUseId: Map<string, string>;
  // What the LLM spans have.
  recordedUsage: UsageByModel;
  // What each result says was used since the one before. Undefined if one of them doesn't say it.
  reportedUsage?: ClaudeModelUsage[];
  // Whether the session started with this query, so that the totals are this query's alone.
  startedSession: boolean;
  subagents: Map<string, SubagentState>;
  toolUseToParent: Map<string, string | null>;
  tools: Map<string, ToolState>;
  // Set if an LLM span has no counts: traceroot estimates them from its text, and then what the
  // results report would count the call again.
  hasUncountedCall?: boolean;
  tracer: ReturnType<typeof trace.getTracer>;
  // What main-loop LLM spans have recorded since the last result message.
  turnUsage: ClaudeUsage;
};

// Use the global symbol registry so duplicated package copies still avoid double wrapping.
const WRAPPED = Symbol.for('traceroot.claude_agent_sdk.wrapped');
const ROOT_LLM_PARENT_KEY = '__root__';
const LLM_SPAN_NAME = 'anthropic.messages.create';
const QUERY_SPAN_NAME = 'ClaudeAgent.query';
const UNATTRIBUTED_USAGE_SPAN_NAME = 'ClaudeAgent.unattributed_usage';
const UNATTRIBUTED_USAGE_OUTPUT =
  "Usage the Agent SDK reported for the whole query, but not for any single model call. This isn't a model response.";

const OI_SPAN_KIND_VALUE = {
  AGENT: 'AGENT',
  LLM: 'LLM',
  TOOL: 'TOOL',
} as const;

const LLM_TOKEN_ATTRIBUTES = {
  TOTAL: 'llm.token_count.total',
  CACHE_READ: 'llm.token_count.prompt_details.cache_read',
  CACHE_CREATION: 'llm.token_count.prompt_details.cache_creation',
} as const;

// Counts that may be incomplete on assistant messages and are completed from the result message.
const RESULT_USAGE_KEYS = [
  'output_tokens',
  'cache_read_input_tokens',
  'cache_creation_input_tokens',
] as const;
const USAGE_KEYS = ['input_tokens', ...RESULT_USAGE_KEYS] as const;

const GEN_AI_ATTRIBUTES = {
  RESPONSE_MODEL: 'gen_ai.response.model',
  TOOL_CALL_ID: 'gen_ai.tool.call.id',
  TOOL_NAME: 'gen_ai.tool.name',
} as const;

const CLAUDE_AGENT_ATTRIBUTES = {
  AGENT_ID: 'claude_agent_sdk.agent_id',
  AGENT_TYPE: 'claude_agent_sdk.agent_type',
  CWD: 'claude_agent_sdk.cwd',
  DURATION_MS: 'claude_agent_sdk.duration_ms',
  MODEL: 'claude_agent_sdk.model',
  NUM_TURNS: 'claude_agent_sdk.num_turns',
  TOOL_USE_COUNT: 'claude_agent_sdk.tool_use_count',
  TOOL_USE_ID: 'claude_agent_sdk.tool_use_id',
  TOTAL_COST_USD: 'claude_agent_sdk.total_cost_usd',
  UNATTRIBUTED_USAGE: 'claude_agent_sdk.unattributed_usage',
} as const;

function tryStringify(value: unknown): string | undefined {
  if (value === undefined) return undefined;
  if (typeof value === 'string') return value;
  try {
    return JSON.stringify(value);
  } catch {
    return undefined;
  }
}

function setJsonAttribute(span: OTelSpan, key: string, value: unknown): void {
  const serialized = tryStringify(value);
  if (serialized !== undefined) span.setAttribute(key, serialized);
}

function getToolUseId(input: Record<string, unknown>, toolUseId?: string): string | undefined {
  return toolUseId ?? (typeof input.tool_use_id === 'string' ? input.tool_use_id : undefined);
}

function getString(input: Record<string, unknown>, key: string): string | undefined {
  const value = input[key];
  return typeof value === 'string' ? value : undefined;
}

function getNumber(input: Record<string, unknown>, key: string): number | undefined {
  const value = input[key];
  return typeof value === 'number' ? value : undefined;
}

function getUsage(message: ClaudeAgentSDKMessage): ClaudeUsage | undefined {
  return message.message?.usage ?? message.usage;
}

function setUsageAttributes(span: OTelSpan, usage: ClaudeUsage | undefined): void {
  if (!usage) return;

  const cacheRead = usage.cache_read_input_tokens ?? 0;
  const cacheCreation = usage.cache_creation_input_tokens ?? 0;
  const prompt = (usage.input_tokens ?? 0) + cacheRead + cacheCreation;
  const completion = usage.output_tokens ?? 0;

  // Also when they are 0: traceroot estimates the tokens of a span without counts from its text.
  span.setAttribute(OI_LLM_TOKEN_COUNT_PROMPT, prompt);
  span.setAttribute(OI_LLM_TOKEN_COUNT_COMPLETION, completion);
  span.setAttribute(LLM_TOKEN_ATTRIBUTES.TOTAL, prompt + completion);
  if (cacheRead > 0) {
    span.setAttribute(LLM_TOKEN_ATTRIBUTES.CACHE_READ, cacheRead);
  }
  if (cacheCreation > 0) {
    span.setAttribute(LLM_TOKEN_ATTRIBUTES.CACHE_CREATION, cacheCreation);
  }
}

function setCommonModel(span: OTelSpan, model: string | undefined): void {
  if (!model) return;
  span.setAttribute(OI_LLM_MODEL_NAME, model);
  span.setAttribute(GEN_AI_ATTRIBUTES.RESPONSE_MODEL, model);
}

function getMessageModel(
  message: ClaudeAgentSDKMessage,
  options: ClaudeAgentSDKQueryOptions | undefined,
): string | undefined {
  return message.message?.model ?? options?.model;
}

// [1m] asks for the long context window.
function withoutContextWindow(model: string): string {
  return model.replace(/\[1m\]$/, '');
}

// The model that answers can be named differently from the one that was asked for: with a provider
// prefix, a date, a version or [1m] on one side only. A gateway's own names stay whole.
function baseModelName(name: string): string {
  const model = withoutContextWindow(name);
  if (!model.includes('claude-')) return model;
  return model
    .replace(/^.*?(?=claude-)/, '')
    .replace(/-v\d+(:\d+)?$/, '')
    .replace(/[-@]\d{8}$/, '');
}

function addUsage(byModel: UsageByModel, model: string, usage: ClaudeUsage, sign = 1): void {
  const name = baseModelName(model);
  const entry = byModel.get(name) ?? { model, usage: {} };
  for (const key of USAGE_KEYS) {
    const count = usage[key] ?? 0;
    // Anything but a number spoils the sum. Then nothing is added.
    entry.usage[key] = (entry.usage[key] ?? 0) + (typeof count === 'number' ? sign * count : NaN);
  }
  byModel.set(name, entry);
}

// Adds up the counts when a result arrives: the app gets the same object and can change it.
function addModelUsage(byModel: UsageByModel, modelUsage: ClaudeModelUsage): UsageByModel {
  for (const [model, total] of Object.entries(modelUsage)) {
    addUsage(byModel, withoutContextWindow(model), {
      input_tokens: total?.inputTokens,
      output_tokens: total?.outputTokens,
      cache_read_input_tokens: total?.cacheReadInputTokens,
      cache_creation_input_tokens: total?.cacheCreationInputTokens,
    });
  }
  return byModel;
}

// The totals of a resumed session can include its earlier queries. False with any option that can
// resume one.
function startsNewSession(options: ClaudeAgentSDKQueryOptions | undefined): boolean {
  return !(
    options?.resume ||
    options?.continue ||
    Object.keys(options?.executableArgs ?? {}).length > 0 ||
    Object.keys(options?.extraArgs ?? {}).length > 0 ||
    options?.pathToClaudeCodeExecutable ||
    options?.spawnClaudeCodeProcess
  );
}

function llmParentKey(parentToolUseId: string | null | undefined): string {
  return parentToolUseId ?? ROOT_LLM_PARENT_KEY;
}

function isTaskSiblingTool(toolName: string): boolean {
  return toolName === 'Agent' || toolName === 'Task' || toolName === 'Bash';
}

function getParentToolUseIdForTool(
  state: QueryState,
  toolUseId: string,
  input: Record<string, unknown>,
): string | null {
  if (state.toolUseToParent.has(toolUseId)) {
    return state.toolUseToParent.get(toolUseId) ?? null;
  }

  const agentId = getString(input, 'agent_id');
  if (!agentId) return null;
  return state.agentIdToToolUseId.get(agentId) ?? null;
}

function getToolParentContext(state: QueryState, input: Record<string, unknown>): Context {
  const agentId = getString(input, 'agent_id');
  const subagentToolUseId = agentId ? state.agentIdToToolUseId.get(agentId) : undefined;
  const subagent = subagentToolUseId ? state.subagents.get(subagentToolUseId) : undefined;
  return subagent?.ctx ?? state.ctx;
}

function getTaskParentContext(
  state: QueryState,
  parentToolUseId: string | null | undefined,
): Context {
  if (parentToolUseId) {
    return state.subagents.get(parentToolUseId)?.ctx ?? state.ctx;
  }
  return state.ctx;
}

function ensureActiveLLMSpan(
  state: QueryState,
  parentToolUseId: string | null | undefined,
  startTime: Date,
): ActiveLLMSpanState {
  const parentKey = llmParentKey(parentToolUseId);
  const existing = state.activeLLMSpansByParent.get(parentKey);
  if (existing) return existing;

  const parentCtx = getTaskParentContext(state, parentToolUseId);
  const span = state.tracer.startSpan(
    LLM_SPAN_NAME,
    {
      attributes: {
        [OI_SPAN_KIND]: OI_SPAN_KIND_VALUE.LLM,
      },
      startTime,
    },
    parentCtx,
  );
  const llm = { ctx: trace.setSpan(parentCtx, span), span };
  state.activeLLMSpansByParent.set(parentKey, llm);
  return llm;
}

function resolveToolParentContext(
  state: QueryState,
  toolUseId: string,
  toolName: string,
  input: Record<string, unknown>,
): Context {
  const parentToolUseId = getParentToolUseIdForTool(state, toolUseId, input);
  if (isTaskSiblingTool(toolName)) {
    return getTaskParentContext(state, parentToolUseId);
  }

  const parentKey = llmParentKey(parentToolUseId);
  const ended = state.pendingCallsByParent.get(parentKey)?.endTime !== undefined;
  const activeLLM = ended ? undefined : state.activeLLMSpansByParent.get(parentKey);
  // Claude hook events can arrive before the assistant message that creates the
  // LLM turn span. In that case, keep the tool under the task/subagent context.
  return activeLLM?.ctx ?? getToolParentContext(state, input);
}

function findActiveAgentToolUseId(state: QueryState): string | undefined {
  for (const tool of state.tools.values()) {
    if (tool.name === 'Agent' && !tool.hasSubagent) return tool.toolUseId;
  }
  return undefined;
}

function canonicalSubagentToolUseId(
  state: QueryState,
  rawToolUseId: string,
  input?: Record<string, unknown>,
): string {
  const existing = state.rawSubagentToolUseIdToToolUseId.get(rawToolUseId);
  if (existing) return existing;

  if (state.tools.has(rawToolUseId)) {
    state.rawSubagentToolUseIdToToolUseId.set(rawToolUseId, rawToolUseId);
    return rawToolUseId;
  }

  const agentId = input ? getString(input, 'agent_id') : undefined;
  const agentToolUseId = agentId ? state.agentIdToToolUseId.get(agentId) : undefined;
  if (agentToolUseId) {
    state.rawSubagentToolUseIdToToolUseId.set(rawToolUseId, agentToolUseId);
    return agentToolUseId;
  }

  const activeAgentToolUseId = findActiveAgentToolUseId(state);
  if (activeAgentToolUseId) {
    state.rawSubagentToolUseIdToToolUseId.set(rawToolUseId, activeAgentToolUseId);
    return activeAgentToolUseId;
  }

  state.rawSubagentToolUseIdToToolUseId.set(rawToolUseId, rawToolUseId);
  return rawToolUseId;
}

function ensureSubagent(
  state: QueryState,
  toolUseId: string,
  input?: Record<string, unknown>,
): SubagentState {
  const existing = state.subagents.get(toolUseId);
  if (existing) return existing;

  const toolState = state.tools.get(toolUseId);
  if (toolState) toolState.hasSubagent = true;
  const parentCtx = toolState?.ctx ?? state.ctx;
  const span = state.tracer.startSpan(
    'Subagent',
    {
      attributes: {
        [OI_SPAN_KIND]: OI_SPAN_KIND_VALUE.AGENT,
        ...(input && getString(input, 'agent_type')
          ? { [CLAUDE_AGENT_ATTRIBUTES.AGENT_TYPE]: getString(input, 'agent_type')! }
          : {}),
        [CLAUDE_AGENT_ATTRIBUTES.TOOL_USE_ID]: toolUseId,
      },
    },
    parentCtx,
  );
  const stateEntry = {
    agentId: input ? getString(input, 'agent_id') : undefined,
    ctx: trace.setSpan(parentCtx, span),
    span,
    toolUseId,
  };
  state.subagents.set(toolUseId, stateEntry);
  if (stateEntry.agentId) state.agentIdToToolUseId.set(stateEntry.agentId, toolUseId);
  return stateEntry;
}

function cleanupToolUseMappings(state: QueryState, rawToolUseId: string, toolUseId: string): void {
  state.toolUseToParent.delete(rawToolUseId);
  state.toolUseToParent.delete(toolUseId);
  state.rawSubagentToolUseIdToToolUseId.delete(rawToolUseId);
}

function cleanupSubagentMappings(state: QueryState, subagent: SubagentState): void {
  if (subagent.agentId) state.agentIdToToolUseId.delete(subagent.agentId);
}

function createTracingHooks(state: QueryState): Record<string, HookMatcher[]> {
  const preToolUse: HookCallback = async (input, toolUseIdArg) => {
    if (input.hook_event_name !== 'PreToolUse') return {};
    const now = new Date();
    const toolUseId = getToolUseId(input, toolUseIdArg);
    const toolName = getString(input, 'tool_name');
    if (!toolUseId || !toolName) return {};

    const startTime = now;
    const parentCtx = resolveToolParentContext(state, toolUseId, toolName, input);
    const span = state.tracer.startSpan(
      toolName,
      {
        attributes: {
          [OI_SPAN_KIND]: OI_SPAN_KIND_VALUE.TOOL,
          [TOOL_NAME]: toolName,
          [GEN_AI_ATTRIBUTES.TOOL_NAME]: toolName,
          [GEN_AI_ATTRIBUTES.TOOL_CALL_ID]: toolUseId,
          ...(getString(input, 'cwd')
            ? { [CLAUDE_AGENT_ATTRIBUTES.CWD]: getString(input, 'cwd')! }
            : {}),
          ...(getString(input, 'session_id')
            ? { [OI_TRACE_SESSION_ID]: getString(input, 'session_id')! }
            : {}),
        },
        startTime,
      },
      parentCtx,
    );
    setJsonAttribute(span, OI_INPUT_VALUE, input.tool_input);
    state.tools.set(toolUseId, {
      ctx: trace.setSpan(parentCtx, span),
      hasSubagent: false,
      name: toolName,
      span,
      toolUseId,
    });
    return {};
  };

  const postToolUse: HookCallback = async (input, toolUseIdArg) => {
    if (input.hook_event_name !== 'PostToolUse') return {};
    const now = new Date();
    const rawToolUseId = getToolUseId(input, toolUseIdArg);
    if (!rawToolUseId) return {};
    const toolUseId = state.tools.has(rawToolUseId)
      ? rawToolUseId
      : canonicalSubagentToolUseId(state, rawToolUseId, input);

    const tool = state.tools.get(toolUseId);
    if (tool) {
      setJsonAttribute(tool.span, OI_OUTPUT_VALUE, input.tool_response);
      tool.span.setStatus({ code: SpanStatusCode.OK });
      tool.span.end(now);
      state.tools.delete(toolUseId);
      cleanupToolUseMappings(state, rawToolUseId, toolUseId);
    }

    const subagent = state.subagents.get(toolUseId);
    const response = input.tool_response;
    if (subagent && !subagent.ended && response && typeof response === 'object') {
      const record = response as Record<string, unknown>;
      const agentType = getString(record, 'agentType');
      if (agentType) subagent.span.setAttribute(CLAUDE_AGENT_ATTRIBUTES.AGENT_TYPE, agentType);
      const agentId = getString(record, 'agentId');
      if (agentId) subagent.span.setAttribute(CLAUDE_AGENT_ATTRIBUTES.AGENT_ID, agentId);
      const durationMs = getNumber(record, 'totalDurationMs');
      if (durationMs !== undefined)
        subagent.span.setAttribute(CLAUDE_AGENT_ATTRIBUTES.DURATION_MS, durationMs);
      const toolUseCount = getNumber(record, 'totalToolUseCount');
      if (toolUseCount !== undefined) {
        subagent.span.setAttribute(CLAUDE_AGENT_ATTRIBUTES.TOOL_USE_COUNT, toolUseCount);
      }
      setJsonAttribute(subagent.span, OI_OUTPUT_VALUE, record.content);
      subagent.span.setStatus({ code: SpanStatusCode.OK });
      subagent.span.end(now);
      subagent.ended = true;
      cleanupSubagentMappings(state, subagent);
    }

    return {};
  };

  const postToolUseFailure: HookCallback = async (input, toolUseIdArg) => {
    if (input.hook_event_name !== 'PostToolUseFailure') return {};
    const now = new Date();
    const rawToolUseId = getToolUseId(input, toolUseIdArg);
    if (!rawToolUseId) return {};
    const toolUseId = state.tools.has(rawToolUseId)
      ? rawToolUseId
      : canonicalSubagentToolUseId(state, rawToolUseId, input);
    const error = getString(input, 'error') ?? 'Tool failed';

    const tool = state.tools.get(toolUseId);
    if (tool) {
      tool.span.setStatus({ code: SpanStatusCode.ERROR, message: error });
      tool.span.recordException(new Error(error));
      tool.span.end(now);
      state.tools.delete(toolUseId);
      cleanupToolUseMappings(state, rawToolUseId, toolUseId);
    }

    const subagent = state.subagents.get(toolUseId);
    if (subagent && !subagent.ended) {
      subagent.span.setStatus({ code: SpanStatusCode.ERROR, message: error });
      subagent.span.recordException(new Error(error));
      subagent.span.end(now);
      subagent.ended = true;
      cleanupSubagentMappings(state, subagent);
    }
    return {};
  };

  const subagentStart: HookCallback = async (input, toolUseIdArg) => {
    if (input.hook_event_name !== 'SubagentStart') return {};
    const rawToolUseId = getToolUseId(input, toolUseIdArg);
    if (!rawToolUseId) return {};
    const toolUseId = canonicalSubagentToolUseId(state, rawToolUseId, input);
    const subagent = ensureSubagent(state, toolUseId, input);
    const agentId = getString(input, 'agent_id');
    if (agentId) {
      subagent.agentId = agentId;
      state.agentIdToToolUseId.set(agentId, toolUseId);
      subagent.span.setAttribute(CLAUDE_AGENT_ATTRIBUTES.AGENT_ID, agentId);
    }
    const agentType = getString(input, 'agent_type');
    if (agentType) subagent.span.setAttribute(CLAUDE_AGENT_ATTRIBUTES.AGENT_TYPE, agentType);
    return {};
  };

  const subagentStop: HookCallback = async (input, toolUseIdArg) => {
    if (input.hook_event_name !== 'SubagentStop') return {};
    const now = new Date();
    const rawToolUseId = getToolUseId(input, toolUseIdArg);
    if (!rawToolUseId) return {};
    const toolUseId = canonicalSubagentToolUseId(state, rawToolUseId, input);
    const subagent = state.subagents.get(toolUseId);
    if (!subagent || subagent.ended) return {};
    const output = input.last_assistant_message;
    if (output !== undefined) setJsonAttribute(subagent.span, OI_OUTPUT_VALUE, output);
    subagent.span.setStatus({ code: SpanStatusCode.OK });
    subagent.span.end(now);
    subagent.ended = true;
    cleanupSubagentMappings(state, subagent);
    return {};
  };

  return {
    PostToolUse: [{ hooks: [postToolUse] }],
    PostToolUseFailure: [{ hooks: [postToolUseFailure] }],
    PreToolUse: [{ hooks: [preToolUse] }],
    SubagentStart: [{ hooks: [subagentStart] }],
    SubagentStop: [{ hooks: [subagentStop] }],
  };
}

function mergeHooks(
  options: ClaudeAgentSDKQueryOptions | undefined,
  hooks: Record<string, HookMatcher[]>,
): ClaudeAgentSDKQueryOptions {
  const existing = options?.hooks ?? {};
  const merged: Record<string, HookMatcher[]> = { ...existing };
  for (const [event, matchers] of Object.entries(hooks)) {
    merged[event] = [...(existing[event] ?? []), ...matchers];
  }
  return { ...(options ?? {}), hooks: merged };
}

function trackToolUseContext(state: QueryState, message: ClaudeAgentSDKMessage): void {
  if (message.type !== 'assistant' || !Array.isArray(message.message?.content)) return;

  const parentToolUseId = message.parent_tool_use_id ?? null;
  for (const block of message.message.content) {
    if (!block || typeof block !== 'object') continue;
    const record = block as Record<string, unknown>;
    if (record.type !== 'tool_use' || typeof record.id !== 'string') continue;
    state.toolUseToParent.set(record.id, parentToolUseId);
  }
}

function emitLLMSpan(state: QueryState, call: PendingCall, endTime: Date): void {
  const { messages } = call;
  const firstMessage = messages[0];
  const lastMessage = messages[messages.length - 1];
  if (firstMessage.type !== 'assistant' || !lastMessage.message) return;

  const parentToolUseId = firstMessage.parent_tool_use_id ?? null;
  const parentKey = llmParentKey(parentToolUseId);
  const activeLLM = ensureActiveLLMSpan(state, parentToolUseId, call.startTime);
  const model = getMessageModel(lastMessage, state.params.options);
  const span = activeLLM.span;
  setCommonModel(span, model);
  setUsageAttributes(span, getUsage(lastMessage));
  if (!firstMessage.parent_tool_use_id) {
    if (typeof state.params.prompt === 'string') {
      setJsonAttribute(span, OI_INPUT_VALUE, [{ role: 'user', content: state.params.prompt }]);
    }
  }
  const output = messages
    .map((message) =>
      message.message?.content !== undefined || message.message?.role !== undefined
        ? {
            role: message.message?.role ?? 'assistant',
            content: message.message?.content,
          }
        : undefined,
    )
    .filter((message): message is { role: string; content: unknown } => message !== undefined);
  if (output.length > 0) {
    setJsonAttribute(span, OI_OUTPUT_VALUE, output);
  }
  const usage = getUsage(lastMessage) ?? {};
  addUsage(state.recordedUsage, String(model), usage);
  if (!parentToolUseId) {
    for (const key of RESULT_USAGE_KEYS) {
      state.turnUsage[key] = (state.turnUsage[key] ?? 0) + (usage[key] ?? 0);
    }
  }
  span.setStatus({ code: SpanStatusCode.OK });
  span.end(endTime);
  state.activeLLMSpansByParent.delete(parentKey);
}

function flushPendingCall(state: QueryState, parentKey: string, now: Date): void {
  const call = state.pendingCallsByParent.get(parentKey);
  if (!call) return;
  state.pendingCallsByParent.delete(parentKey);
  emitLLMSpan(state, call, call.endTime ?? now);
}

// A message of another agent, or a result, doesn't show that these calls are over. Their spans stay
// open until the agent's next call or its end, and then get the end time noted here.
function notePendingCallsEnd(state: QueryState, now: Date, exceptParentKey?: string): void {
  for (const [parentKey, call] of state.pendingCallsByParent) {
    if (parentKey !== exceptParentKey) call.endTime ??= now;
  }
}

function isNewCall(state: QueryState, call: PendingCall, message: ClaudeAgentSDKMessage): boolean {
  const messageId = message.message?.id;
  if (messageId && messageId !== call.messageId) return true;
  return (
    getMessageModel(call.messages[0], state.params.options) !==
    getMessageModel(message, state.params.options)
  );
}

function adjustPendingAssistantUsageFromResult(
  state: QueryState,
  resultMessage: ClaudeAgentSDKMessage,
): void {
  const finalUsage = getUsage(resultMessage);
  // Not a subagent's call, even if that answered last.
  const messages = state.pendingCallsByParent.get(ROOT_LLM_PARENT_KEY)?.messages;
  const lastMessage = messages?.at(-1);
  if (!finalUsage || !messages || !lastMessage?.message?.usage) return;

  // Part of the turn's usage can belong to another model: in plan mode, after a fallback or an API
  // error, or when a call broke off before its first message. Then the spans for unattributed usage
  // get it, if the totals allow them.
  const model = String(getMessageModel(lastMessage, state.params.options));
  const lastUsage = { ...lastMessage.message.usage };
  const own: UsageByModel = new Map();
  addUsage(own, model, lastUsage);
  const rest = unattributedUsage(state, own);
  if (rest) {
    const left = rest.get(baseModelName(model))!.usage;
    const missing = (key: (typeof RESULT_USAGE_KEYS)[number]) =>
      (finalUsage[key] ?? 0) - (state.turnUsage[key] ?? 0) - (lastUsage[key] ?? 0);
    if (RESULT_USAGE_KEYS.some((key) => missing(key) > left[key]!)) return;
  }

  // The app already has this message, so the adjusted counts go on a copy.
  messages[messages.length - 1] = {
    ...lastMessage,
    message: { ...lastMessage.message, usage: lastUsage },
  };

  // A result's usage is the sum over one turn of the main loop, without subagents. The last call
  // gets what earlier spans haven't recorded, but never less than its own message reports: the
  // result of a failed query can leave calls out.
  for (const key of RESULT_USAGE_KEYS) {
    const remaining = (finalUsage[key] ?? 0) - (state.turnUsage[key] ?? 0);
    if (remaining > (lastUsage[key] ?? 0)) lastUsage[key] = remaining;
  }
}

// What the query used beyond the recorded usage. Undefined if that can't be told.
function unattributedUsage(state: QueryState, pending?: UsageByModel): UsageByModel | undefined {
  const { queryTotals, reportedUsage, startedSession } = state;
  const reported = reportedUsage?.map((usage) => addModelUsage(new Map(), usage));
  const used = reported ?? (startedSession && queryTotals ? [queryTotals] : []);
  if (state.hasUncountedCall || !used.length) return undefined;
  const rest: UsageByModel = new Map();
  for (const recorded of [state.recordedUsage, pending ?? new Map()] as UsageByModel[]) {
    for (const { model, usage } of recorded.values()) addUsage(rest, model, usage, -1);
  }
  for (const byModel of used) {
    for (const { model, usage } of byModel.values()) addUsage(rest, model, usage);
  }
  // Totals below what the spans have don't cover the same calls, or name a model differently.
  const counts = [...rest.values()].flatMap(({ usage }) => Object.values(usage));
  return counts.every((count) => count >= 0) ? rest : undefined;
}

// The Agent SDK doesn't send every call, and the output count on some messages is a placeholder.
// What the query's totals have beyond the LLM spans goes on one more span per model.
function emitUnattributedUsage(state: QueryState, now: Date): void {
  for (const { model, usage } of unattributedUsage(state)?.values() ?? []) {
    if (USAGE_KEYS.every((key) => !usage[key])) continue;
    const span = state.tracer.startSpan(
      UNATTRIBUTED_USAGE_SPAN_NAME,
      {
        attributes: {
          [OI_SPAN_KIND]: OI_SPAN_KIND_VALUE.LLM,
          [CLAUDE_AGENT_ATTRIBUTES.UNATTRIBUTED_USAGE]: true,
          // Shown in the trace view, where the span would look like an empty model call.
          [OI_OUTPUT_VALUE]: UNATTRIBUTED_USAGE_OUTPUT,
        },
        startTime: now,
      },
      state.ctx,
    );
    setCommonModel(span, model);
    setUsageAttributes(span, usage);
    span.setStatus({ code: SpanStatusCode.OK });
    span.end(now);
  }
}

function endDeniedTool(state: QueryState, toolUseId: string | undefined): void {
  const tool = state.tools.get(toolUseId ?? '');
  if (!tool?.denial) return;
  const { reason, time } = tool.denial;
  setJsonAttribute(tool.span, OI_OUTPUT_VALUE, reason);
  tool.span.setStatus({ code: SpanStatusCode.ERROR, message: reason });
  tool.span.recordException(new Error(reason ?? 'Tool call denied'), time);
  tool.span.end(time);
  state.tools.delete(tool.toolUseId);
  cleanupToolUseMappings(state, tool.toolUseId, tool.toolUseId);
}

// No hook runs after a denied call, only its error in the messages shows that it is over. Other
// results don't end a call: some come before their hook, and some while the call goes on.
function endDeniedTools(state: QueryState, message: ClaudeAgentSDKMessage): void {
  const content = message.type === 'user' ? message.message?.content : undefined;
  for (const block of Array.isArray(content) ? content : []) {
    const tool = state.tools.get(block?.tool_use_id);
    if (!tool || !block.is_error) continue;
    tool.denial = { reason: tryStringify(block.content), time: new Date() };
    // Running calls that an interrupt stops get this too. The result says which ones were denied.
    if (message.tool_use_result !== 'User rejected tool use') endDeniedTool(state, tool.toolUseId);
  }
  if (message.type !== 'result' || !Array.isArray(message.permission_denials)) return;
  for (const denial of message.permission_denials) endDeniedTool(state, denial?.tool_use_id);
}

function finishedToolUseIds(message: ClaudeAgentSDKMessage): string[] {
  if (message.type === 'system' && message.subtype === 'task_notification') {
    return typeof message.tool_use_id === 'string' ? [message.tool_use_id] : [];
  }
  // Older Agent SDK versions send no notification, only the tool's result. That also comes when a
  // subagent starts in the background or moves there, and then its calls go on.
  const content = message.type === 'user' ? message.message?.content : undefined;
  const output = message.tool_use_result as { isAsync?: boolean } | null | undefined;
  if (!Array.isArray(content) || output?.isAsync) return [];
  return content
    .filter((block) => block?.type === 'tool_result' && typeof block.tool_use_id === 'string')
    .map((block) => block.tool_use_id);
}

function processMessage(
  state: QueryState,
  message: ClaudeAgentSDKMessage,
  params: ClaudeAgentSDKQueryParams,
): void {
  trackToolUseContext(state, message);
  endDeniedTools(state, message);

  if (message.type === 'system' && message.subtype === 'init') {
    const model = typeof message.model === 'string' ? message.model : params.options?.model;
    if (model) state.querySpan.setAttribute(CLAUDE_AGENT_ATTRIBUTES.MODEL, model);
    if (typeof message.session_id === 'string') {
      state.querySpan.setAttribute(OI_TRACE_SESSION_ID, message.session_id);
    }
    return;
  }

  // Not in the SubagentStop hook: it can run before the app has read the subagent's last messages.
  for (const toolUseId of finishedToolUseIds(message)) {
    flushPendingCall(state, toolUseId, new Date());
  }

  if (message.type === 'assistant') {
    if (!getUsage(message)) state.hasUncountedCall = true;
    const now = new Date();
    const messageId = message.message?.id;
    const parentKey = llmParentKey(message.parent_tool_use_id);
    notePendingCallsEnd(state, now, parentKey);
    let call = state.pendingCallsByParent.get(parentKey);
    if (call && isNewCall(state, call, message)) {
      flushPendingCall(state, parentKey, now);
      call = undefined;
    }
    if (!call) {
      call = { messages: [], startTime: now };
      state.pendingCallsByParent.set(parentKey, call);
    }
    call.endTime = undefined;
    call.messageId = messageId ?? call.messageId;
    call.messages.push(message);
    if (message.message?.usage) {
      ensureActiveLLMSpan(state, message.parent_tool_use_id ?? null, call.startTime);
    }
    return;
  }

  if (message.type === 'result') {
    const now = new Date();
    const sinceLastResult = message.model_usage_since_last_result;
    const noTotalsYet = !state.queryTotals?.size;
    if (sinceLastResult && noTotalsYet && !isDeepStrictEqual(sinceLastResult, message.modelUsage)) {
      // The totals have more than the first usage of the query: other code resumed the session.
      state.startedSession = false;
    }
    if (sinceLastResult) state.reportedUsage?.push(sinceLastResult);
    else state.reportedUsage = undefined;
    state.queryTotals = message.modelUsage && addModelUsage(new Map(), message.modelUsage);
    adjustPendingAssistantUsageFromResult(state, message);
    // Background subagents can go on after the result.
    notePendingCallsEnd(state, now);
    flushPendingCall(state, ROOT_LLM_PARENT_KEY, now);
    state.turnUsage = {};
    if (typeof message.result === 'string') {
      state.querySpan.setAttribute(OI_OUTPUT_VALUE, message.result);
    }
    if (typeof message.session_id === 'string') {
      state.querySpan.setAttribute(OI_TRACE_SESSION_ID, message.session_id);
    }
    if (typeof message.num_turns === 'number') {
      state.querySpan.setAttribute(CLAUDE_AGENT_ATTRIBUTES.NUM_TURNS, message.num_turns);
    }
    if (typeof message.total_cost_usd === 'number') {
      state.querySpan.setAttribute(CLAUDE_AGENT_ATTRIBUTES.TOTAL_COST_USD, message.total_cost_usd);
    }
  }
}

function endInFlight(state: QueryState, status?: { code: SpanStatusCode; message?: string }): void {
  const now = new Date();
  for (const parentKey of [...state.pendingCallsByParent.keys()]) {
    flushPendingCall(state, parentKey, now);
  }

  for (const tool of state.tools.values()) {
    if (status) tool.span.setStatus(status);
    tool.span.end(now);
  }
  state.tools.clear();

  for (const subagent of state.subagents.values()) {
    if (!subagent.ended) {
      if (status) subagent.span.setStatus(status);
      subagent.span.end(now);
      subagent.ended = true;
    }
  }
  state.subagents.clear();
  state.activeLLMSpansByParent.clear();
  state.agentIdToToolUseId.clear();
  state.rawSubagentToolUseIdToToolUseId.clear();
  state.toolUseToParent.clear();
  emitUnattributedUsage(state, now);
}

function wrapQuery(
  original: NonNullable<ClaudeAgentSDKModule['query']>,
): NonNullable<ClaudeAgentSDKModule['query']> {
  return function wrappedQuery(
    params: ClaudeAgentSDKQueryParams,
  ): AsyncIterable<ClaudeAgentSDKMessage> {
    // Resolved per query, not when the module is wrapped: the module stays wrapped across
    // shutdown() and a later initialize(), and the provider it was wrapped under is closed then.
    const tracer = getIntegrationTracer('@traceroot-ai/claude-agent-sdk');
    const parentCtx = context.active();

    return {
      [Symbol.asyncIterator]() {
        const querySpan = tracer.startSpan(
          QUERY_SPAN_NAME,
          {
            attributes: {
              [OI_SPAN_KIND]: OI_SPAN_KIND_VALUE.AGENT,
              ...(params.options?.model
                ? { [CLAUDE_AGENT_ATTRIBUTES.MODEL]: params.options.model }
                : {}),
            },
          },
          parentCtx,
        );
        if (typeof params.prompt === 'string')
          querySpan.setAttribute(OI_INPUT_VALUE, params.prompt);

        const state: QueryState = {
          activeLLMSpansByParent: new Map(),
          agentIdToToolUseId: new Map(),
          ctx: trace.setSpan(parentCtx, querySpan),
          params,
          pendingCallsByParent: new Map(),
          querySpan,
          rawSubagentToolUseIdToToolUseId: new Map(),
          recordedUsage: new Map(),
          reportedUsage: [],
          startedSession: startsNewSession(params.options),
          subagents: new Map(),
          toolUseToParent: new Map(),
          tools: new Map(),
          tracer,
          turnUsage: {},
        };

        const modifiedParams = {
          ...params,
          options: mergeHooks(params.options, createTracingHooks(state)),
        };

        let finished = false;
        const finish = (
          status: { code: SpanStatusCode; message?: string } = { code: SpanStatusCode.OK },
          error?: unknown,
        ): void => {
          if (finished) return;
          finished = true;
          endInFlight(state, status);
          if (error !== undefined) {
            querySpan.recordException(error instanceof Error ? error : new Error(String(error)));
          }
          querySpan.setStatus(status);
          querySpan.end();
        };

        let inner: AsyncIterator<ClaudeAgentSDKMessage>;
        try {
          inner = original(modifiedParams)[Symbol.asyncIterator]();
        } catch (error) {
          const message = error instanceof Error ? error.message : String(error);
          finish({ code: SpanStatusCode.ERROR, message }, error);
          throw error;
        }

        return {
          async next() {
            try {
              const result = await context.with(state.ctx, () => inner.next());
              if (!result.done) {
                processMessage(state, result.value, params);
              } else {
                finish();
              }
              return result;
            } catch (error) {
              const message = error instanceof Error ? error.message : String(error);
              finish({ code: SpanStatusCode.ERROR, message }, error);
              throw error;
            }
          },
          async return(value?: unknown) {
            if (finished) return { done: true as const, value: undefined };
            try {
              const result = inner.return
                ? await inner.return(value as ClaudeAgentSDKMessage)
                : { done: true as const, value: undefined };
              finish();
              return result;
            } catch (error) {
              const message = error instanceof Error ? error.message : String(error);
              finish({ code: SpanStatusCode.ERROR, message }, error);
              throw error;
            }
          },
          async throw(error?: unknown) {
            const message = error instanceof Error ? error.message : String(error);
            if (finished) throw error;
            try {
              if (inner.throw) {
                const result = await inner.throw(error);
                finish({ code: SpanStatusCode.ERROR, message }, error);
                return result;
              }
              finish({ code: SpanStatusCode.ERROR, message }, error);
              throw error;
            } catch (thrown) {
              const thrownMessage = thrown instanceof Error ? thrown.message : String(thrown);
              finish({ code: SpanStatusCode.ERROR, message: thrownMessage }, thrown);
              throw thrown;
            }
          },
        };
      },
    };
  };
}

export function wireClaudeAgentSDKInstrumentation(mod: unknown): void {
  const sdk = mod as ClaudeAgentSDKModule & { [WRAPPED]?: boolean };
  if (!sdk || typeof sdk !== 'object' || typeof sdk.query !== 'function') {
    throw new Error(
      '[traceroot] instrumentModules.claudeAgentSDK does not expose query. ' +
        'Pass a mutable module namespace, e.g. `{ ...claudeAgentSDK }`.',
    );
  }
  if (sdk[WRAPPED]) return;

  sdk.query = wrapQuery(sdk.query);
  Object.defineProperty(sdk, WRAPPED, {
    configurable: false,
    enumerable: false,
    value: true,
  });
}
