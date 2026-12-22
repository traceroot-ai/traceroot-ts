import { diag, Attributes } from '@opentelemetry/api';
import { ExportResult, ExportResultCode } from '@opentelemetry/core';
import { ReadableSpan, SpanExporter } from '@opentelemetry/sdk-trace-base';

// Public ingest accepts 16 MiB on the wire and 32 MiB decompressed by default.
// Target a conservative 15 MiB uncompressed budget, leaving room for protobuf
// framing and gzip expansion even for incompressible data.
export const PUBLIC_EXPORT_BYTE_BUDGET = 15 * 1024 * 1024;

const success: ExportResult = { code: ExportResultCode.SUCCESS };

function failure(error: unknown): ExportResult {
  return {
    code: ExportResultCode.FAILED,
    error:
      error instanceof Error ? error : new Error('TraceRoot span export failed', { cause: error }),
  };
}

function textBytes(value?: string): number {
  return value === undefined ? 0 : Buffer.byteLength(value, 'utf8');
}

function attributeBytes(attributes?: Attributes): number {
  let bytes = 0;
  for (const [key, value] of Object.entries(attributes ?? {})) {
    bytes += 32 + textBytes(key);
    // Protobuf keys, nested messages, length prefixes and numeric values all
    // have overhead; charge per element rather than allocating encoded copies.
    for (const item of Array.isArray(value) ? value : [value]) {
      bytes += 32 + (typeof item === 'string' ? textBytes(item) : 0);
    }
  }
  return bytes;
}

/** @internal Conservative estimate; no new OTLP serialization or gzip allocation. */
export function estimateSpanBytes(span: ReadableSpan): number {
  const scope = span.instrumentationLibrary;
  let bytes =
    512 +
    textBytes(span.name) +
    textBytes(span.status.message) +
    textBytes(span.spanContext().traceState?.serialize()) +
    attributeBytes(span.attributes) +
    // An OTLP request groups spans by resource and scope. Counting these per
    // span deliberately overestimates shared-resource batches.
    attributeBytes(span.resource.attributes) +
    textBytes(scope.name) +
    textBytes(scope.version) +
    textBytes(scope.schemaUrl);

  for (const event of span.events) {
    bytes += 64 + textBytes(event.name) + attributeBytes(event.attributes);
  }
  for (const link of span.links) {
    bytes +=
      128 + textBytes(link.context.traceState?.serialize()) + attributeBytes(link.attributes);
  }
  return bytes;
}

function partition(spans: ReadableSpan[], maxBytes: number): ReadableSpan[][] {
  const batches: ReadableSpan[][] = [];
  let batch: ReadableSpan[] = [];
  let bytes = 0;
  for (const span of spans) {
    const size = estimateSpanBytes(span);
    if (batch.length > 0 && bytes + size > maxBytes) {
      batches.push(batch);
      batch = [];
      bytes = 0;
    }
    // A single large span is still attempted. The receiver may have higher
    // limits, or accept it after compression; never silently truncate it.
    batch.push(span);
    bytes += size;
  }
  if (batch.length > 0) batches.push(batch);
  return batches;
}

function isPayloadTooLarge(result: ExportResult): boolean {
  const code = (result.error as (Error & { code?: number | string }) | undefined)?.code;
  return result.code === ExportResultCode.FAILED && (code === 413 || code === '413');
}

interface ExportDeadline {
  at: number;
  expired: boolean;
}

/**
 * Splits one public OTLP export into byte-budgeted requests. Only an explicit
 * 413 is retried with smaller batches: ambiguous failures are never retried
 * here, so an already accepted request is not resent by this wrapper.
 */
export class SizeLimitedSpanExporter implements SpanExporter {
  private readonly pending = new Set<Promise<void>>();
  private shutdownPromise: Promise<void> | undefined;
  private readonly timeoutMillis: number;

  constructor(
    private readonly inner: SpanExporter,
    private readonly maxBytes = PUBLIC_EXPORT_BYTE_BUDGET,
    timeoutMillis = 30_000,
  ) {
    if (!Number.isSafeInteger(maxBytes) || maxBytes < 1) {
      throw new RangeError('Export byte budget must be a positive safe integer');
    }
    this.timeoutMillis =
      Number.isFinite(timeoutMillis) && timeoutMillis > 0
        ? Math.min(timeoutMillis, 2_147_483_647)
        : 30_000;
  }

  export(spans: ReadableSpan[], resultCallback: (result: ExportResult) => void): void {
    if (this.shutdownPromise) {
      resultCallback(failure(new Error('TraceRoot span exporter is shut down')));
      return;
    }

    const task = this.exportBatches(spans, {
      at: performance.now() + this.timeoutMillis,
      expired: false,
    })
      .catch(failure)
      .then(resultCallback)
      .catch((error: unknown) => {
        // A throwing upstream callback must not trigger a second callback.
        diag.error('TraceRoot span export callback failed', error);
      })
      .finally(() => this.pending.delete(task));
    this.pending.add(task);
  }

  private timeout(deadline: ExportDeadline): ExportResult {
    // Timers can fire just before the monotonic deadline. Latch expiration
    // so neither fallback recursion nor later batches restart an export.
    deadline.expired = true;
    const error = new Error('TraceRoot span export timed out');
    error.name = 'TraceRootExportTimeoutError';
    return failure(error);
  }

  private async exportBatches(
    spans: ReadableSpan[],
    deadline: ExportDeadline,
  ): Promise<ExportResult> {
    let firstFailure: ExportResult | undefined;
    for (const batch of partition(spans, this.maxBytes)) {
      // Splitting must not multiply the SDK's logical export timeout. Do not
      // start new requests after the deadline (an in-flight request may finish).
      if (deadline.expired || performance.now() >= deadline.at) {
        return firstFailure ?? this.timeout(deadline);
      }
      const result = await this.exportChunk(batch, deadline);
      if (result.code !== ExportResultCode.SUCCESS) firstFailure ??= result;
      if (deadline.expired) break;
    }
    return firstFailure ?? success;
  }

  private async exportChunk(
    spans: ReadableSpan[],
    deadline: ExportDeadline,
  ): Promise<ExportResult> {
    const result = await this.send(spans, deadline);
    // A smaller configured ingest cap (or underestimated batch) can still
    // produce 413. Bisect only the rejected request and continue its siblings.
    if (isPayloadTooLarge(result) && spans.length > 1) {
      const mid = Math.floor(spans.length / 2);
      const left = await this.exportChunk(spans.slice(0, mid), deadline);
      if (deadline.expired) return left;
      const right = await this.exportChunk(spans.slice(mid), deadline);
      return left.code === ExportResultCode.SUCCESS ? right : left;
    }
    return result;
  }

  private send(spans: ReadableSpan[], deadline: ExportDeadline): Promise<ExportResult> {
    const remaining = deadline.at - performance.now();
    if (deadline.expired || remaining <= 0) return Promise.resolve(this.timeout(deadline));
    return new Promise((resolve) => {
      let settled = false;
      const timer = setTimeout(() => {
        if (settled) return;
        settled = true;
        resolve(this.timeout(deadline));
      }, remaining);
      const done = (result: ExportResult) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        // I/O callbacks may run after the monotonic deadline but before the
        // timer. Treat their outcome as a timeout, never as a retryable 413.
        resolve(performance.now() >= deadline.at ? this.timeout(deadline) : result);
      };
      try {
        this.inner.export(spans, done);
      } catch (error) {
        done(failure(error));
      }
    });
  }

  async forceFlush(): Promise<void> {
    while (this.pending.size > 0) await Promise.all(this.pending);
    await this.inner.forceFlush?.();
  }

  shutdown(): Promise<void> {
    this.shutdownPromise ??= (async () => {
      await Promise.all(this.pending);
      await this.inner.shutdown();
    })();
    return this.shutdownPromise;
  }
}
