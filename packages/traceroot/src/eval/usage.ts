// src/eval/usage.ts — the LLM usage of each evaluation case, read from the LLM spans the SDK's own
// instrumentation creates in-process (never inferred from a task's output).
//
// The engine runs the task call and each scorer call inside a usage scope (AsyncLocalStorage, so
// concurrent cases never see each other's scope). The collector, a span processor on whichever
// provider the run's spans reach, keys every span started inside a scope by its span id. When the
// case completes, its ended LLM calls are summed per role, counting only leaf LLM spans: an LLM
// span with an LLM-kind descendant wraps the provider call and would count it twice. A counted
// call that reported no tokens, or no price, takes them from its nearest LLM ancestor when that
// ancestor wraps this call alone, the rule TraceRoot applies to the same spans when it ingests them.

import { AsyncLocalStorage } from 'node:async_hooks';
import type { Attributes, Context } from '@opentelemetry/api';
import type { ReadableSpan, Span, SpanProcessor } from '@opentelemetry/sdk-trace-base';
import { OI_SPAN_KIND } from '../constants';

export type UsageRole = 'task' | 'scorer';

/**
 * One role's LLM usage. snake_case because it is written as-is to the run artifacts and events.
 *
 * Each token field sums the calls that reported it, and is null when none did. The
 * `llm_calls_with_<field>` right after it counts those calls: below `llm_calls`, the sum is a lower
 * bound. A count is 0 exactly when its sum is null, and never above `llm_calls`.
 */
export interface UsageBucket {
  /** Counted LLM calls. */
  llm_calls: number;
  input_tokens: number | null;
  llm_calls_with_input_tokens: number;
  output_tokens: number | null;
  llm_calls_with_output_tokens: number;
  /** A call's reported total, or its input + output when it reports both and no total. */
  total_tokens: number | null;
  llm_calls_with_total_tokens: number;
  cache_read_tokens: number | null;
  llm_calls_with_cache_read_tokens: number;
  cache_write_tokens: number | null;
  llm_calls_with_cache_write_tokens: number;
  reasoning_tokens: number | null;
  llm_calls_with_reasoning_tokens: number;
  /** Sum of the reported `llm.cost.total`, null when no call reported one. Never priced here, so
   *  an unreported cost is unknown, not 0, and so is a cost of 0 on a call that reported no tokens. */
  cost: number | null;
  llm_calls_with_cost: number;
  currency: 'USD' | null;
}

type TokenField =
  | 'input_tokens'
  | 'output_tokens'
  | 'total_tokens'
  | 'cache_read_tokens'
  | 'cache_write_tokens'
  | 'reasoning_tokens';

/** A case's (or a run's) usage, split between the candidate task and its scorers. */
export interface CaseUsage {
  task: UsageBucket;
  scorers: UsageBucket;
}

/** What one LLM call reported, each field null when absent. */
interface CallReading {
  input: number | null;
  output: number | null;
  total: number | null;
  cacheRead: number | null;
  cacheWrite: number | null;
  reasoning: number | null;
  cost: number | null;
}

// First present convention wins per field; conventions are never summed.
const INPUT_KEYS = [
  'llm.token_count.prompt',
  'gen_ai.usage.input_tokens',
  'ai.usage.promptTokens',
  'ai.usage.inputTokens',
];
const OUTPUT_KEYS = [
  'llm.token_count.completion',
  'gen_ai.usage.output_tokens',
  'ai.usage.completionTokens',
  'ai.usage.outputTokens',
];
const TOTAL_KEYS = ['llm.token_count.total'];
const CACHE_READ_KEYS = [
  'llm.token_count.prompt_details.cache_read',
  'gen_ai.usage.cache_read_input_tokens',
];
const CACHE_WRITE_KEYS = [
  'llm.token_count.prompt_details.cache_write',
  'llm.token_count.prompt_details.cache_creation',
  'gen_ai.usage.cache_creation_input_tokens',
];
const REASONING_KEYS = ['llm.token_count.completion_details.reasoning'];
const COST_KEYS = ['llm.cost.total'];

// The Vercel AI SDK's provider-call operations. Its spans carry no OpenInference kind until the
// export path maps them, and a local run has no export path, so the kind is read from the
// operation name the same way that mapping reads it ("ai.generateText.doGenerate <functionId>").
const VERCEL_LLM_OPERATIONS = new Set([
  'ai.generateText.doGenerate',
  'ai.generateObject.doGenerate',
  'ai.streamText.doStream',
  'ai.streamObject.doStream',
]);

/** An LLM call: OpenInference kind LLM. AGENT / CHAIN / TOOL spans never count, even when they
 *  carry aggregate tokens. */
function isLlmCall(attrs: Attributes): boolean {
  const kind = attrs[OI_SPAN_KIND];
  if (kind !== undefined) return kind === 'LLM';
  const operation = attrs['operation.name'];
  return typeof operation === 'string' && VERCEL_LLM_OPERATIONS.has(operation.split(' ')[0]);
}

function tokenCount(v: unknown): number | null {
  if (typeof v !== 'number' || !Number.isFinite(v) || v < 0) return null;
  // Half up (2.5 -> 3), the same rounding the Python SDK applies.
  return Math.round(v);
}

function costValue(v: unknown): number | null {
  return typeof v === 'number' && Number.isFinite(v) && v >= 0 ? v : null;
}

function first(attrs: Attributes, keys: string[], read: (v: unknown) => number | null) {
  for (const key of keys) {
    const value = read(attrs[key]);
    if (value !== null) return value;
  }
  return null;
}

/** Whether a call reported any input, output or total tokens. */
function hasUsage(call: CallReading): boolean {
  return Boolean(call.input || call.output || call.total);
}

/** A call's cost if it is a real price, else null: 0 on a call that reported no tokens is missing
 *  telemetry, not a free call. */
function price(call: CallReading): number | null {
  return call.cost === null || (!call.cost && !hasUsage(call)) ? null : call.cost;
}

/**
 * What a counted call adds, given `wrapper`, the LLM span that wraps it alone (if any). The call's
 * own figures stand. It takes the wrapper's tokens, all together, when it reported none, and the
 * wrapper's price when it has none of its own. Tokens and cost are taken separately: a call can
 * report tokens without a price, or a price without tokens.
 */
function counted(call: CallReading, wrapper: CallReading | null): CallReading {
  const tokens = wrapper !== null && !hasUsage(call) && hasUsage(wrapper) ? wrapper : call;
  return { ...tokens, cost: price(call) ?? (wrapper === null ? null : price(wrapper)) };
}

function readCall(attrs: Attributes): CallReading {
  const input = first(attrs, INPUT_KEYS, tokenCount);
  const output = first(attrs, OUTPUT_KEYS, tokenCount);
  const reported = first(attrs, TOTAL_KEYS, tokenCount);
  return {
    input,
    output,
    total: reported ?? (input !== null && output !== null ? input + output : null),
    cacheRead: first(attrs, CACHE_READ_KEYS, tokenCount),
    cacheWrite: first(attrs, CACHE_WRITE_KEYS, tokenCount),
    reasoning: first(attrs, REASONING_KEYS, tokenCount),
    cost: first(attrs, COST_KEYS, costValue),
  };
}

export function emptyBucket(): UsageBucket {
  return {
    llm_calls: 0,
    input_tokens: null,
    llm_calls_with_input_tokens: 0,
    output_tokens: null,
    llm_calls_with_output_tokens: 0,
    total_tokens: null,
    llm_calls_with_total_tokens: 0,
    cache_read_tokens: null,
    llm_calls_with_cache_read_tokens: 0,
    cache_write_tokens: null,
    llm_calls_with_cache_write_tokens: 0,
    reasoning_tokens: null,
    llm_calls_with_reasoning_tokens: 0,
    cost: null,
    llm_calls_with_cost: 0,
    currency: null,
  };
}

/** Each token sum, the reading it adds up, and the count of calls it covers. */
const TOKEN_FIELDS: Array<[TokenField, keyof CallReading]> = [
  ['input_tokens', 'input'],
  ['output_tokens', 'output'],
  ['total_tokens', 'total'],
  ['cache_read_tokens', 'cacheRead'],
  ['cache_write_tokens', 'cacheWrite'],
  ['reasoning_tokens', 'reasoning'],
];

const coverage = (field: TokenField) => `llm_calls_with_${field}` as const;

/** null + null stays null (nothing reported); anything reported sums. */
function plus(a: number | null, b: number | null): number | null {
  return b === null ? a : (a ?? 0) + b;
}

function addCall(bucket: UsageBucket, call: CallReading): void {
  bucket.llm_calls += 1;
  for (const [field, reading] of TOKEN_FIELDS) {
    const value = call[reading];
    if (value === null) continue;
    bucket[field] = (bucket[field] ?? 0) + value;
    bucket[coverage(field)] += 1;
  }
  if (call.cost !== null) {
    bucket.cost = plus(bucket.cost, call.cost);
    bucket.llm_calls_with_cost += 1;
    bucket.currency = 'USD';
  }
}

function addBucket(into: UsageBucket, b: UsageBucket): void {
  into.llm_calls += b.llm_calls;
  for (const [field] of TOKEN_FIELDS) {
    into[field] = plus(into[field], b[field]);
    into[coverage(field)] += b[coverage(field)];
  }
  into.cost = plus(into.cost, b.cost);
  into.llm_calls_with_cost += b.llm_calls_with_cost;
  into.currency = into.cost !== null ? 'USD' : null;
}

/** The sum over cases, or null when no case's usage was captured. */
export function sumUsage(cases: Array<CaseUsage | null | undefined>): CaseUsage | null {
  let total: CaseUsage | null = null;
  for (const usage of cases) {
    if (usage == null) continue;
    total ??= { task: emptyBucket(), scorers: emptyBucket() };
    addBucket(total.task, usage.task);
    addBucket(total.scorers, usage.scorers);
  }
  return total;
}

/** A run's usage: its cases' usage summed. A run with no cases has zero calls when capture was
 *  active, else null ("not captured"). */
export function runUsage(
  cases: Array<CaseUsage | null | undefined>,
  captured: boolean,
): CaseUsage | null {
  const total = sumUsage(cases);
  if (total !== null || !captured || cases.length > 0) return total;
  return { task: emptyBucket(), scorers: emptyBucket() };
}

interface Scope {
  readonly recorder: CaseUsageRecorder;
  readonly role: UsageRole;
}

const scopes = new AsyncLocalStorage<Scope>();

/** Records one case's LLM calls from the moment it is created until finish() or close(). */
export class CaseUsageRecorder {
  private closed = false;
  // Every span started inside this case's scopes, by span id, with its parent's span id when the
  // parent started in the same role: the ancestry the leaf and wrapper rules walk, through non-LLM
  // spans too. A task span is never a scorer call's ancestor, nor the other way round.
  private readonly parents = new Map<string, string | undefined>();
  private readonly roles = new Map<string, UsageRole>();
  private readonly open = new Set<string>();
  private readonly calls = new Map<string, { role: UsageRole; reading: CallReading }>();

  /** @internal Collector hook. */
  _started(spanId: string, parentSpanId: string | undefined, role: UsageRole): boolean {
    if (this.closed) return false;
    const parent =
      parentSpanId !== undefined && this.roles.get(parentSpanId) === role
        ? parentSpanId
        : undefined;
    this.parents.set(spanId, parent);
    this.roles.set(spanId, role);
    this.open.add(spanId);
    return true;
  }

  /** @internal Collector hook. */
  _ended(spanId: string, role: UsageRole, attrs: Attributes): void {
    this.open.delete(spanId);
    if (this.closed || !isLlmCall(attrs)) return;
    this.calls.set(spanId, { role, reading: readCall(attrs) });
  }

  /** Stop recording; spans that have not ended by now are not counted. Idempotent. */
  close(): void {
    if (this.closed) return;
    this.closed = true;
    collector.forget(this.open);
    this.open.clear();
  }

  /**
   * Close and sum the case. A call still running gets one turn of the event loop to end first: a
   * streamed response's span ends when the instrumentation finishes reading its copy of the
   * stream, which can trail the caller's own read.
   */
  async finish(): Promise<CaseUsage> {
    if (!this.closed && this.open.size > 0) await new Promise((r) => setImmediate(r));
    this.close();
    const wrappers = new Set<string>();
    for (const id of this.calls.keys()) {
      for (const p of this.ancestors(id)) if (this.calls.has(p)) wrappers.add(p);
    }
    // The counted calls beneath each span, so a call only takes figures from an ancestor whose
    // figures are that call's alone.
    const callsUnder = new Map<string, number>();
    for (const id of this.calls.keys()) {
      if (wrappers.has(id)) continue;
      for (const p of this.ancestors(id)) callsUnder.set(p, (callsUnder.get(p) ?? 0) + 1);
    }
    const usage: CaseUsage = { task: emptyBucket(), scorers: emptyBucket() };
    for (const [id, call] of this.calls) {
      if (wrappers.has(id)) continue;
      const reading = counted(call.reading, this.soleWrapper(id, callsUnder));
      addCall(call.role === 'task' ? usage.task : usage.scorers, reading);
    }
    return usage;
  }

  /** `id`'s ancestors within its role, nearest first. */
  private ancestors(id: string): string[] {
    const seen: string[] = [];
    for (
      let p = this.parents.get(id);
      p !== undefined && !seen.includes(p);
      p = this.parents.get(p)
    )
      seen.push(p);
    return seen;
  }

  /** The reading of counted call `id`'s nearest LLM ancestor when that ancestor wraps this call
   *  alone, else null. The walk stops at the first ancestor above another counted call too, and
   *  the nearest LLM ancestor decides: nothing above it is this call's alone. */
  private soleWrapper(id: string, callsUnder: Map<string, number>): CallReading | null {
    for (const p of this.ancestors(id)) {
      if (callsUnder.get(p) !== 1) return null;
      const call = this.calls.get(p);
      if (call !== undefined) return call.reading;
    }
    return null;
  }
}

/** Run `fn` with its LLM calls attributed to `recorder` under `role`; a plain call when the run
 *  is not recording usage. */
export function withUsageScope<T>(
  recorder: CaseUsageRecorder | null,
  role: UsageRole,
  fn: () => T,
): T {
  return recorder === null ? fn() : scopes.run({ recorder, role }, fn);
}

/** Span processor that hands every span started inside a usage scope to that scope's case. It
 *  exports nothing and never alters a span. */
export class UsageCollector implements SpanProcessor {
  private readonly tracked = new Map<string, Scope>();

  onStart(span: Span, _parentContext: Context): void {
    try {
      const scope = scopes.getStore();
      if (scope === undefined) return;
      const spanId = span.spanContext().spanId;
      const parent = span.parentSpanId;
      if (scope.recorder._started(spanId, parent, scope.role)) this.tracked.set(spanId, scope);
    } catch {
      // Usage capture must never break the span it observes.
    }
  }

  onEnd(span: ReadableSpan): void {
    try {
      const spanId = span.spanContext().spanId;
      const scope = this.tracked.get(spanId);
      if (scope === undefined) return;
      this.tracked.delete(spanId);
      scope.recorder._ended(spanId, scope.role, span.attributes);
    } catch {
      // Usage capture must never break the span it observes.
    }
  }

  /** Drop spans a closed case no longer waits for. */
  forget(spanIds: Iterable<string>): void {
    for (const id of spanIds) this.tracked.delete(id);
  }

  forceFlush(): Promise<void> {
    return Promise.resolve();
  }

  shutdown(): Promise<void> {
    return Promise.resolve();
  }
}

/** The one collector, added to the exporting provider and to the local capture provider alike. */
export const collector = new UsageCollector();
