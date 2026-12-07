// src/fetch-exporter.ts
import { ExportResult, ExportResultCode } from '@opentelemetry/core';
import { ProtobufTraceSerializer } from '@opentelemetry/otlp-transformer';
import { ReadableSpan, SpanExporter } from '@opentelemetry/sdk-trace-base';
import * as protobuf from 'protobufjs/minimal';

/** Cloudflare's documented runtime check: workerd sets this user agent. */
export function isWorkerd(): boolean {
  const nav = (globalThis as { navigator?: { userAgent?: string } }).navigator;
  return nav?.userAgent === 'Cloudflare-Workers';
}

/**
 * OTLP/protobuf over fetch, gzipped, for Cloudflare Workers. Bundlers targeting workerd
 * resolve the OTLP exporter's browser build, which needs XMLHttpRequest; workerd only has
 * fetch. Same wire format as OTLPTraceExporter, so the ingest route is unchanged.
 */
export class FetchSpanExporter implements SpanExporter {
  private readonly pending = new Set<Promise<void>>();

  constructor(
    private readonly opts: {
      url: string;
      headers: Record<string, string>;
      /** Abort an export after this long. Defaults to 10s, like OTLPTraceExporter. */
      timeoutMillis?: number;
    },
  ) {
    // workerd's Buffer.utf8Write throws when called with an offset and no length
    // (cloudflare/workerd#6875), which protobufjs does for strings of 40+ chars. Its
    // Uint8Array writer avoids Buffer entirely. This is isolate-wide: every protobufjs user
    // in the Worker gets the Uint8Array writer, which is safe there since Buffer-backed
    // writes are what break. It runs here, not at module load, so Node is never affected.
    (protobuf.util as { Buffer: unknown }).Buffer = null;
    protobuf.configure();
  }

  export(spans: ReadableSpan[], resultCallback: (result: ExportResult) => void): void {
    const sent = this.send(spans).then(
      () => resultCallback({ code: ExportResultCode.SUCCESS }),
      (error: Error) => resultCallback({ code: ExportResultCode.FAILED, error }),
    );
    this.pending.add(sent);
    void sent.finally(() => this.pending.delete(sent));
  }

  async forceFlush(): Promise<void> {
    await Promise.all(this.pending);
  }

  async shutdown(): Promise<void> {
    await this.forceFlush();
  }

  private async send(spans: ReadableSpan[]): Promise<void> {
    const bytes = ProtobufTraceSerializer.serializeRequest(spans);
    if (!bytes) throw new Error('[traceroot] failed to serialize spans');
    const gzipped = await new Response(
      new Blob([bytes]).stream().pipeThrough(new CompressionStream('gzip')),
    ).arrayBuffer();
    const res = await fetch(this.opts.url, {
      method: 'POST',
      headers: {
        ...this.opts.headers,
        'content-type': 'application/x-protobuf',
        'content-encoding': 'gzip',
      },
      body: gzipped,
      signal: AbortSignal.timeout(this.opts.timeoutMillis ?? 10_000),
    });
    if (!res.ok) throw new Error(`[traceroot] trace export failed: HTTP ${res.status}`);
  }
}
