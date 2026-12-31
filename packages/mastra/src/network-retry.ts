// src/network-retry.ts — keep in step with packages/traceroot/src/network-retry.ts
import * as http from 'node:http';
import * as https from 'node:https';
import { ExportResultCode, globalErrorHandler, type ExportResult } from '@opentelemetry/core';
import type { ReadableSpan, SpanExporter } from '@opentelemetry/sdk-trace-base';

// The connection errors @opentelemetry/otlp-exporter-base retries.
const RETRYABLE = new Set([
  'ECONNRESET',
  'ECONNREFUSED',
  'EPIPE',
  'ETIMEDOUT',
  'EAI_AGAIN',
  'ENOTFOUND',
  'ENETUNREACH',
  'EHOSTUNREACH',
]);
const FIRST_BACKOFF_MS = 1000;
const RETRY_FOR_MS = 10_000;
const MAX_HELD_SPANS = 2048; // the batch processor's own queue limit

type AgentInternals = http.Agent & {
  addRequest(req: http.ClientRequest, ...rest: unknown[]): void;
};

const networkErrors = new WeakSet<Error>();

/**
 * Agent for the OTLP exporter that hides connection errors' codes from it. The exporter would retry
 * them for up to 10 s on timers that hold up flush() and keep a finished script alive, so
 * NetworkRetryExporter does that instead.
 */
export function createExportAgent(protocol: string): http.Agent {
  const agent = new (protocol === 'https:' ? https : http).Agent({
    keepAlive: true,
  }) as AgentInternals;
  const addRequest = agent.addRequest;
  agent.addRequest = (req, ...rest) => {
    // Added before the exporter's own listener, so it runs first.
    req.once('error', (error: NodeJS.ErrnoException) => {
      if (error.code === undefined || !RETRYABLE.has(error.code)) return;
      networkErrors.add(error);
      error.code = undefined;
    });
    addRequest.call(agent, req, ...rest);
  };
  return agent;
}

/**
 * Retries exports that failed on a connection error, but only in the background. While flush() or
 * shutdown() is waiting, each export gets one more try and then fails. A retry never keeps the
 * process alive: its timers are unref'd, and the span processor, which holds a timer of its own
 * until an export reports back, is released before the first retry.
 */
export class NetworkRetryExporter implements SpanExporter {
  private waiting = 0;
  private heldSpans = 0;
  private readonly sleeping = new Set<() => void>();
  private readonly retries = new Set<Promise<void>>();

  constructor(private readonly inner: SpanExporter) {}

  export(spans: ReadableSpan[], resultCallback: (result: ExportResult) => void): void {
    this.inner.export(spans, (result) => {
      if (!this.mayRetry(result) || this.heldSpans + spans.length > MAX_HELD_SPANS) {
        resultCallback(result);
        return;
      }
      resultCallback({ code: ExportResultCode.SUCCESS });
      const retry: Promise<void> = this.retry(spans).finally(() => this.retries.delete(retry));
      this.retries.add(retry);
    });
  }

  private mayRetry({ code, error }: ExportResult): boolean {
    return (
      code !== ExportResultCode.SUCCESS &&
      error !== undefined &&
      networkErrors.has(error) &&
      this.waiting === 0
    );
  }

  private async retry(spans: ReadableSpan[]): Promise<void> {
    this.heldSpans += spans.length;
    const deadline = Date.now() + RETRY_FOR_MS;
    let delay = FIRST_BACKOFF_MS;
    let result: ExportResult;
    do {
      await this.sleep(delay * (0.8 + Math.random() * 0.4));
      result = await new Promise<ExportResult>((resolve) => this.inner.export(spans, resolve));
      delay *= 1.5;
    } while (this.mayRetry(result) && Date.now() + delay < deadline);
    this.heldSpans -= spans.length;
    if (result.code !== ExportResultCode.SUCCESS)
      globalErrorHandler(result.error ?? new Error('span export failed'));
  }

  private sleep(ms: number): Promise<void> {
    return new Promise((resolve) => {
      const wake = () => {
        clearTimeout(timer);
        this.sleeping.delete(wake);
        resolve();
      };
      const timer = setTimeout(wake, ms);
      timer.unref();
      this.sleeping.add(wake);
    });
  }

  /** Runs `work` with retries off, giving exports that are between retries one last try. */
  async withoutRetries<T>(work: () => Promise<T>): Promise<T> {
    this.waiting += 1;
    for (const wake of [...this.sleeping]) wake();
    try {
      return await work();
    } finally {
      await Promise.all(this.retries);
      this.waiting -= 1;
    }
  }

  async forceFlush(): Promise<void> {
    await this.inner.forceFlush?.();
  }

  shutdown(): Promise<void> {
    return this.withoutRetries(() => this.inner.shutdown());
  }
}
