// src/local-eval.ts — the async context a local evaluation run's cases execute in.
//
// The eval engine runs a local run's cases inside it, alongside the suppressed OTel context. That
// one only follows async work once a context manager is registered, so in a process that has not
// initialized tracing a case loses it at its first await. AsyncLocalStorage (as in trace-id.ts)
// always follows: a case a cancelled run stopped waiting for keeps the mark after the run
// returns, even if tracing comes up later. A leaf module: spans.ts and processor.ts both read it,
// and spans.ts already reaches processor.ts through traceroot.ts.
import { AsyncLocalStorage } from 'node:async_hooks';

const _localEval = new AsyncLocalStorage<true>();

/** Run fn, and the async work it starts, as part of a local evaluation run. */
export function runAsLocalEval<T>(fn: () => T): T {
  return _localEval.run(true, fn);
}

/** True in a local evaluation run's cases, including one still running after the run returned. */
export function inLocalEval(): boolean {
  return _localEval.getStore() === true;
}
