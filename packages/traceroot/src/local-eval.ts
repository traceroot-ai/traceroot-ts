// src/local-eval.ts — the async context an evaluation run's cases execute in, local or reported.
//
// The eval engine runs a run's cases inside it, and a local run's cases also under the suppressed
// OTel context. That one only follows async work once a context manager is registered, so in a
// process that has not initialized tracing a case loses it at its first await. AsyncLocalStorage
// (as in trace-id.ts) always follows: a case a cancelled run stopped waiting for keeps the mark
// after the run returns, even if tracing comes up later. The innermost run decides, so a reported
// run started inside a local run's case is not local. A leaf module: spans.ts and processor.ts both
// read it, and spans.ts already reaches processor.ts through traceroot.ts.
import { AsyncLocalStorage } from 'node:async_hooks';

const _evalMode = new AsyncLocalStorage<boolean>();

/** Run fn, and the async work it starts, as an evaluation run's cases: local or reported. */
export function runAsEval<T>(local: boolean, fn: () => T): T {
  return _evalMode.run(local, fn);
}

/** True in a local evaluation run's cases, including one still running after the run returned,
 *  and false inside a reported run started there. */
export function inLocalEval(): boolean {
  return _evalMode.getStore() === true;
}
