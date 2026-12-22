// src/attributes.ts — native field → OTel attribute mapping (single source of truth)
import { Span, context } from '@opentelemetry/api';
import { getAttributesFromContext } from '@arizeai/openinference-core';
import {
  INPUT_VALUE,
  OUTPUT_VALUE,
  SemanticConventions,
  SESSION_ID,
  USER_ID,
} from '@arizeai/openinference-semantic-conventions';
import {
  SPAN_METADATA,
  SPAN_TAGS,
  OI_LLM_MODEL_NAME,
  LLM_MODEL,
  LLM_MODEL_PARAMETERS,
  LLM_USAGE,
  OI_LLM_TOKEN_COUNT_PROMPT,
  OI_LLM_TOKEN_COUNT_COMPLETION,
  OI_LLM_TOKEN_COUNT_TOTAL,
  OI_LLM_TOKEN_COUNT_CACHE_READ,
  OI_LLM_TOKEN_COUNT_CACHE_WRITE,
} from './constants';
import { ObserveOptions, SpanType, TokenUsage } from './types';
import { captureSourceLocation } from './git_context';

const OPENINFERENCE_SPAN_KIND = SemanticConventions.OPENINFERENCE_SPAN_KIND;

export const SPAN_KIND_MAP: Record<SpanType, string> = {
  agent: 'AGENT',
  tool: 'TOOL',
  llm: 'LLM',
  span: 'CHAIN',
  // Offline-evaluation kinds (additive).
  evaluation: 'CHAIN',
  task: 'CHAIN',
  scorer: 'EVALUATOR',
};

// A captured function argument, return value, or metadata blob is arbitrary user data
// with no inherent size limit. Without a ceiling here, a large or deeply nested value
// makes every call pay for building an oversized OTLP payload that the backend's own
// ingest cap then silently drops, losing the span's data entirely. 32 KiB keeps a
// single attribute well under typical collector/backend per-field limits while still
// showing enough of the value to be useful.
export const MAX_SPAN_ATTRIBUTE_BYTES = 32 * 1024;

// Raised internally to abort a bounded JSON.stringify walk once its byte budget is
// spent. Without this, a huge or deeply nested value forces JSON.stringify to visit
// and encode the complete input before clampToByteBudget ever runs on the result --
// unbounded CPU and memory for an input with no size limit of its own.
class SerializationBudgetError extends Error {}

// Caps how many values a single walk may visit, independent of their byte cost.
// undefined, function, and symbol property values cost 0 bytes below (see
// approxCost), so an input with many of them would spend no byte budget while
// JSON.stringify still visits every one -- the byte budget alone can't bound that
// walk's CPU cost, only this separate step count can.
const MAX_SERIALIZATION_STEPS = 100_000;

type SerializationBudget = { remaining: number; steps: number };

// A cheap, conservative byte-cost estimate, used only to bound a budgeted walk early.
// Doesn't need to match the final JSON size -- only to be cheap to compute and roughly
// proportional, so a walk charged against this stops within a bounded number of steps
// regardless of how large or deep the real input is.
//
// undefined, functions, and symbols cost 0 bytes in a plain object: JSON.stringify
// omits a property with one of these values (and its key) entirely rather than
// emitting anything for it. Inside an array, though, each becomes the 4-byte literal
// "null" instead of being omitted, so it's charged accordingly there.
function approxCost(value: unknown, inArray: boolean): number {
  if (typeof value === 'string') return value.length + 2;
  if (typeof value === 'number' || typeof value === 'boolean' || value === null) return 8;
  if (typeof value === 'undefined' || typeof value === 'function' || typeof value === 'symbol') {
    return inArray ? 4 : 0;
  }
  return 16; // objects/arrays/Maps/Sets: their own contents add their own cost as visited
}

// JSON.stringify has no Map/Set support: a Map has no enumerable own properties
// (it keeps its entries in an internal slot), and neither does a Set, so each
// silently serializes as `{}` with no error to catch. Map keys are JS values,
// not JSON keys, so a non-string key is coerced the same way a plain object's
// bracket-assigned key would be.
function replacer(
  budget: SerializationBudget,
): (this: unknown, key: string, value: unknown) => unknown {
  return function replacerFn(this: unknown, _key, value) {
    budget.steps -= 1;
    if (budget.steps < 0) throw new SerializationBudgetError();
    budget.remaining -= approxCost(value, Array.isArray(this));
    if (budget.remaining < 0) throw new SerializationBudgetError();
    if (value instanceof Map) {
      return mapToPlainValue(value, budget);
    }
    if (value instanceof Set) {
      return Array.from(value);
    }
    return value;
  };
}

// Coercing every key to a string the way a plain object's bracket assignment would
// is lossy when two distinct keys stringify the same way (the Map key `1` and the
// string key `'1'`, say): Object.fromEntries would silently keep only the later
// entry. Detect that collision and fall back to an array of [key, value] pairs,
// which can't collide, instead of silently dropping an entry.
//
// Array.from below materializes the whole Map before the budget can be checked on
// each entry, so a huge Map's own size is charged against the budget up front too.
function mapToPlainValue(map: Map<unknown, unknown>, budget: SerializationBudget): unknown {
  budget.remaining -= map.size * 8;
  if (budget.remaining < 0) throw new SerializationBudgetError();

  const seen = new Set<string>();
  let hasCollision = false;
  for (const key of map.keys()) {
    const coerced = String(key);
    if (seen.has(coerced)) {
      hasCollision = true;
      break;
    }
    seen.add(coerced);
  }
  if (hasCollision) {
    return Array.from(map, ([k, v]) => [k, v]);
  }
  return Object.fromEntries(Array.from(map, ([k, v]) => [String(k), v]));
}

export function clampToByteBudget(text: string, limit: number): string {
  const encoder = new TextEncoder();
  const encoded = encoder.encode(text);
  if (encoded.length <= limit) return text;
  // Slice UTF-8 bytes (not UTF-16 code units), so a multi-byte (non-ASCII) value can't
  // push the result past the budget. The marker's own bytes come out of the same
  // budget, so a truncated result never exceeds limit.
  const marker = `... <truncated, ${encoded.length} bytes total>`;
  const markerBytes = encoder.encode(marker);
  if (markerBytes.length >= limit) {
    return decodeLargestValidPrefix(markerBytes, limit);
  }
  const preview = decodeLargestValidPrefix(encoded, limit - markerBytes.length);
  return `${preview}${marker}`;
}

// Decoding a slice with a non-fatal decoder inserts a U+FFFD replacement character
// (3 bytes in UTF-8) for a byte sequence split mid-character, which can itself push
// the re-encoded result past `limit`. Back off byte by byte until the slice decodes
// as complete, valid UTF-8 on its own, so the result never grows past what was sliced.
function decodeLargestValidPrefix(bytes: Uint8Array, limit: number): string {
  const boundedLimit = Math.max(0, limit);
  for (let end = boundedLimit; end >= 0; end -= 1) {
    try {
      return new TextDecoder('utf-8', { fatal: true }).decode(bytes.slice(0, end));
    } catch {
      // Mid-character split at this boundary; try one byte shorter.
    }
  }
  return '';
}

const TRUNCATED_PLACEHOLDER = JSON.stringify({
  truncated: true,
  reason: 'value too large to serialize',
});

// A value nested deep enough can exceed JSON.stringify's own native recursion limit
// before the budget above ever gets the chance to trip. Only recognize that specific
// failure by its V8 message text -- a user's own toJSON() throwing an unrelated
// RangeError (say, a numeric range check) must not be reported as "too large".
function isRecursionLimitError(err: unknown): boolean {
  return err instanceof RangeError && /call stack/i.test(err.message);
}

export function trySerialize(value: unknown): string | undefined {
  const budget: SerializationBudget = {
    remaining: MAX_SPAN_ATTRIBUTE_BYTES * 2,
    steps: MAX_SERIALIZATION_STEPS,
  };
  try {
    const text = JSON.stringify(value, replacer(budget));
    if (text === undefined) return undefined;
    return clampToByteBudget(text, MAX_SPAN_ATTRIBUTE_BYTES);
  } catch (err) {
    if (err instanceof SerializationBudgetError || isRecursionLimitError(err)) {
      return TRUNCATED_PLACEHOLDER;
    }
    return undefined;
  }
}

export function applyModel(
  span: Span,
  model?: string,
  modelParameters?: Record<string, unknown>,
): void {
  if (model !== undefined) {
    span.setAttribute(OI_LLM_MODEL_NAME, model); // read by backend
    span.setAttribute(LLM_MODEL, model); // back-compat
  }
  if (modelParameters !== undefined) {
    const s = trySerialize(modelParameters);
    if (s !== undefined) span.setAttribute(LLM_MODEL_PARAMETERS, s);
  }
}

export function applyUsage(span: Span, usage: TokenUsage): void {
  const input = usage.input ?? 0;
  const cacheRead = usage.cacheRead ?? 0;
  const cacheWrite = usage.cacheWrite ?? 0;
  const output = usage.output ?? 0;
  const prompt = input + cacheRead + cacheWrite; // GROSS
  if (prompt > 0) span.setAttribute(OI_LLM_TOKEN_COUNT_PROMPT, prompt);
  if (output > 0) span.setAttribute(OI_LLM_TOKEN_COUNT_COMPLETION, output);
  const total = usage.total ?? prompt + output;
  if (total > 0) span.setAttribute(OI_LLM_TOKEN_COUNT_TOTAL, total);
  if (cacheRead > 0) span.setAttribute(OI_LLM_TOKEN_COUNT_CACHE_READ, cacheRead);
  if (cacheWrite > 0) span.setAttribute(OI_LLM_TOKEN_COUNT_CACHE_WRITE, cacheWrite);
  // Preserve the full object (incl. any custom keys) as a blob for completeness.
  const blob = trySerialize(usage);
  if (blob !== undefined) span.setAttribute(LLM_USAGE, blob);
}

export function applyIO(span: Span, io: { input?: unknown; output?: unknown }): void {
  if (io.input !== undefined) {
    const s = trySerialize(io.input);
    if (s !== undefined) span.setAttribute(INPUT_VALUE, s);
  }
  if (io.output !== undefined) {
    const s = trySerialize(io.output);
    if (s !== undefined) span.setAttribute(OUTPUT_VALUE, s);
  }
}

/** Moved verbatim from observe.ts:_applyCommonAttributes (kind, ambient ctx,
 *  session/user, input-from-args, metadata, tags, git source). */
export function applyCommonAttributes(span: Span, options: ObserveOptions, args: unknown[]): void {
  span.setAttribute(OPENINFERENCE_SPAN_KIND, SPAN_KIND_MAP[options.type ?? 'span']);

  const ctxAttrs = getAttributesFromContext(context.active());
  if (ctxAttrs && Object.keys(ctxAttrs).length > 0) span.setAttributes(ctxAttrs);

  if (options.sessionId !== undefined) span.setAttribute(SESSION_ID, options.sessionId);
  if (options.userId !== undefined) span.setAttribute(USER_ID, options.userId);

  if (options.captureInput !== false && args.length > 0) {
    const inputValue = args.length === 1 ? args[0] : args;
    const s = trySerialize(inputValue);
    if (s !== undefined) span.setAttribute(INPUT_VALUE, s);
  }
  if (options.metadata !== undefined) {
    const s = trySerialize(options.metadata);
    if (s !== undefined) span.setAttribute(SPAN_METADATA, s);
  }
  if (options.tags !== undefined) {
    const s = trySerialize(options.tags);
    if (s !== undefined) span.setAttribute(SPAN_TAGS, s);
  }

  const loc = captureSourceLocation();
  if (loc.file !== undefined) span.setAttribute('traceroot.git.source_file', loc.file);
  if (loc.line !== undefined) span.setAttribute('traceroot.git.source_line', loc.line);
  if (loc.functionName !== undefined)
    span.setAttribute('traceroot.git.source_function', loc.functionName);
}
