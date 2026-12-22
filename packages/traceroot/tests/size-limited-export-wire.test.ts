import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { randomBytes } from 'node:crypto';
import { createRequire } from 'node:module';
import { gunzipSync } from 'node:zlib';
import { context, trace } from '@opentelemetry/api';
import { TraceRoot, _resetForTesting } from '../src/traceroot';

const MiB = 1024 * 1024;
const exporterRequire = createRequire(
  createRequire(__filename).resolve('@opentelemetry/exporter-trace-otlp-proto'),
);
const transformerRequire = createRequire(
  exporterRequire.resolve('@opentelemetry/otlp-transformer'),
);
const protoRoot = transformerRequire('@opentelemetry/otlp-transformer/build/src/generated/root');
const ExportTraceServiceRequest =
  protoRoot.opentelemetry.proto.collector.trace.v1.ExportTraceServiceRequest;

interface WireSpan {
  name: string;
  spanId: Uint8Array;
  traceId: Uint8Array;
  parentSpanId?: Uint8Array;
  attributes: { key: string; value: { stringValue?: string } }[];
}
interface RequestRecord {
  wireBytes: number;
  rawBytes: number;
  accepted: boolean;
  spans: WireSpan[];
}

async function receiver(rawLimit: number) {
  const requests: RequestRecord[] = [];
  const server = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (chunk: Buffer) => chunks.push(chunk));
    req.on('end', () => {
      const wire = Buffer.concat(chunks);
      const raw = req.headers['content-encoding'] === 'gzip' ? gunzipSync(wire) : wire;
      const decoded = ExportTraceServiceRequest.decode(raw) as {
        resourceSpans: { scopeSpans: { spans: WireSpan[] }[] }[];
      };
      const spans = decoded.resourceSpans.flatMap((resource) =>
        resource.scopeSpans.flatMap((scope) => scope.spans),
      );
      const accepted = wire.length <= 16 * MiB && raw.length <= rawLimit;
      requests.push({ wireBytes: wire.length, rawBytes: raw.length, accepted, spans });
      res.statusCode = accepted ? 200 : 413;
      res.end();
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address() as { port: number };
  return {
    url: `http://127.0.0.1:${address.port}`,
    requests,
    async close() {
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}

function hex(bytes?: Uint8Array): string {
  return bytes ? Buffer.from(bytes).toString('hex') : '';
}

async function withReceiver(
  rawLimit: number,
  run: (r: Awaited<ReturnType<typeof receiver>>) => Promise<void>,
) {
  const r = await receiver(rawLimit);
  const original = process.env.TRACEROOT_FLUSH_AT;
  process.env.TRACEROOT_FLUSH_AT = '100';
  try {
    await run(r);
  } finally {
    if (original === undefined) delete process.env.TRACEROOT_FLUSH_AT;
    else process.env.TRACEROOT_FLUSH_AT = original;
    await TraceRoot.shutdown().catch(() => {});
    _resetForTesting();
    await r.close();
  }
}

describe('public SDK byte-budget wire contract', () => {
  it('delivers all 41 spans across multiple requests under the real public size limits', async () => {
    await withReceiver(32 * MiB, async ({ url, requests }) => {
      TraceRoot.initialize({ baseUrl: url, apiKey: 'local-test' });
      const tracer = trace.getTracer('byte-budget-wire');
      const payload = 'synthetic trace text '.repeat(45_000);
      const root = tracer.startSpan('root', { attributes: { 'input.value': payload } });
      const rootContext = trace.setSpan(context.active(), root);
      const expected = new Map<string, { traceId: string; parentSpanId: string }>();
      expected.set(root.spanContext().spanId, {
        traceId: root.spanContext().traceId,
        parentSpanId: '',
      });
      for (let i = 0; i < 39; i++) {
        const child = tracer.startSpan(
          `child-${i}`,
          { attributes: { 'input.value': payload } },
          rootContext,
        );
        expected.set(child.spanContext().spanId, {
          traceId: child.spanContext().traceId,
          parentSpanId: root.spanContext().spanId,
        });
        child.end();
      }
      root.end();
      const unrelated = tracer.startSpan('unrelated');
      expected.set(unrelated.spanContext().spanId, {
        traceId: unrelated.spanContext().traceId,
        parentSpanId: '',
      });
      unrelated.end();
      await TraceRoot.flush();
      assert.ok(requests.length > 1);
      assert.ok(
        requests.every(
          (req) => req.accepted && req.rawBytes <= 32 * MiB && req.wireBytes <= 16 * MiB,
        ),
      );
      const received = requests.flatMap((req) => req.spans);
      assert.equal(received.length, 41);
      assert.equal(new Set(received.map((span) => hex(span.spanId))).size, 41);
      for (const span of received) {
        assert.deepEqual(
          { traceId: hex(span.traceId), parentSpanId: hex(span.parentSpanId) },
          expected.get(hex(span.spanId)),
        );
      }
      assert.ok(received.some((span) => span.name === 'unrelated'));
    });
  });

  it('keeps incompressible telemetry within the compressed wire limit', async () => {
    await withReceiver(32 * MiB, async ({ url, requests }) => {
      TraceRoot.initialize({ baseUrl: url, apiKey: 'local-test' });
      const tracer = trace.getTracer('incompressible-wire');
      // Base64 increases raw size to 24 MB. With independent random payloads,
      // gzip is still about 18 MB, larger than the public 16 MiB wire cap.
      for (let i = 0; i < 20; i++) {
        tracer
          .startSpan(`binary-${i}`, {
            attributes: { 'input.value': randomBytes(900_000).toString('base64') },
          })
          .end();
      }
      await TraceRoot.flush();
      assert.ok(requests.length > 1);
      assert.ok(requests.every((request) => request.accepted && request.wireBytes <= 16 * MiB));
      assert.ok(requests.reduce((n, request) => n + request.wireBytes, 0) > 16 * MiB);
      const spans = requests.flatMap((request) => request.spans);
      assert.equal(spans.length, 20);
      assert.equal(new Set(spans.map((span) => hex(span.spanId))).size, 20);
    });
  });

  it('recovers from a lower ingest limit without repeating redaction or duplicating accepted spans', async () => {
    await withReceiver(150_000, async ({ url, requests }) => {
      let redactions = 0;
      TraceRoot.initialize({
        baseUrl: url,
        apiKey: 'local-test',
        redact: (attributes) => {
          redactions++;
          return { ...attributes, 'input.value': 'redacted ' + 'x'.repeat(60_000) };
        },
      });
      const tracer = trace.getTracer('low-cap-wire');
      for (let i = 0; i < 5; i++) {
        tracer
          .startSpan(`request-${i}`, { attributes: { 'input.value': 'synthetic-private-content' } })
          .end();
      }
      await TraceRoot.flush();
      assert.ok(
        requests.some((request) => !request.accepted),
        'real exporter received 413',
      );
      const accepted = requests
        .filter((request) => request.accepted)
        .flatMap((request) => request.spans);
      assert.equal(accepted.length, 5);
      assert.equal(new Set(accepted.map((span) => hex(span.spanId))).size, 5);
      assert.equal(redactions, 5);
      for (const span of requests.flatMap((request) => request.spans)) {
        assert.ok(
          span.attributes.some(
            (attr) => attr.key === 'input.value' && attr.value.stringValue?.startsWith('redacted '),
          ),
        );
        assert.ok(
          !span.attributes.some((attr) =>
            attr.value.stringValue?.includes('synthetic-private-content'),
          ),
        );
      }
    });
  });
});
