// src/eval/tracer.ts — the tracer used for evaluation structural spans.
//
// Parity with Python `traceroot/eval/engine.py::_eval_tracer`. A REPORTED run exports its per-case
// spans through the global production tracer, which are then linked to the reported results. A
// LOCAL run gets a non-exporting tracer instead: the span tree still drives the run, but the case
// inputs and task outputs it carries never leave the process.

import type { Tracer } from '@opentelemetry/api';
import { _getSdkTracer, _nonRecordingTracer } from '../spans';
import { TraceRoot } from '../traceroot';

/**
 * The tracer for evaluation spans. `local` selects the non-exporting tracer: a local run must not
 * ship its case payloads as span I/O, and it also must not initialize the exporting SDK.
 */
export function evalTracer(local = false): Tracer {
  if (local) return _nonRecordingTracer;
  if (process.env['TRACEROOT_API_KEY']) TraceRoot._autoInitialize();
  return _getSdkTracer() ?? _nonRecordingTracer;
}

/** @internal test reset (no-op; retained for test compatibility) */
export function _resetEvalTracer(): void {}
