import { afterEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { gunzipSync } from 'node:zlib';
import { ExportResultCode, type ExportResult } from '@opentelemetry/core';
import { BasicTracerProvider, type ReadableSpan } from '@opentelemetry/sdk-trace-base';
import { FetchSpanExporter } from '../src/fetch-exporter';
import { TraceRoot, _resetForTesting } from '../src/traceroot';
import { observe } from '../src/observe';

const URL = 'https://ingest.test/api/v1/public/traces';

type Call = { url: string; init: RequestInit };
const realFetch = globalThis.fetch;
const realNavigator = Object.getOwnPropertyDescriptor(globalThis, 'navigator');

function stubFetch(respond: () => Promise<Response>): Call[] {
  const calls: Call[] = [];
  globalThis.fetch = (async (url: string, init: RequestInit) => {
    calls.push({ url, init });
    return respond();
  }) as typeof fetch;
  return calls;
}

// A finished span to hand straight to the exporter.
function makeSpan(name: string, attrs: Record<string, string> = {}): ReadableSpan {
  const span = new BasicTracerProvider().getTracer('test').startSpan(name, { attributes: attrs });
  span.end();
  return span as unknown as ReadableSpan;
}

function exportOnce(exporter: FetchSpanExporter, spans: ReadableSpan[]): Promise<ExportResult> {
  return new Promise((resolve) => exporter.export(spans, resolve));
}

function runScript(script: string) {
  const pkgDir = process.cwd();
  const tsxLoader = pathToFileURL(
    path.join(pkgDir, 'node_modules', 'tsx', 'dist', 'loader.mjs'),
  ).href;
  return spawnSync(process.execPath, ['--import', tsxLoader, '-e', script], {
    cwd: pkgDir,
    encoding: 'utf8',
  });
}

afterEach(() => {
  globalThis.fetch = realFetch;
  if (realNavigator) Object.defineProperty(globalThis, 'navigator', realNavigator);
});

describe('FetchSpanExporter', () => {
  it('posts gzipped OTLP protobuf with the given headers', async () => {
    const calls = stubFetch(async () => new Response(null, { status: 200 }));
    const exporter = new FetchSpanExporter({ url: URL, headers: { authorization: 'Bearer k' } });

    const result = await exportOnce(exporter, [makeSpan('story')]);

    assert.equal(result.code, ExportResultCode.SUCCESS);
    assert.equal(calls.length, 1);
    assert.equal(calls[0].url, URL);
    assert.equal(calls[0].init.method, 'POST');
    const headers = new Headers(calls[0].init.headers);
    assert.equal(headers.get('content-type'), 'application/x-protobuf');
    assert.equal(headers.get('content-encoding'), 'gzip');
    assert.equal(headers.get('authorization'), 'Bearer k');
    const body = gunzipSync(Buffer.from(calls[0].init.body as ArrayBuffer));
    assert.ok(body.includes(Buffer.from('story')), 'span name missing from the protobuf body');
  });

  it('reports FAILED on a non-2xx response', async () => {
    stubFetch(async () => new Response(null, { status: 401 }));
    const exporter = new FetchSpanExporter({ url: URL, headers: {} });

    const result = await exportOnce(exporter, [makeSpan('story')]);

    assert.equal(result.code, ExportResultCode.FAILED);
    assert.match(String(result.error), /401/);
  });

  it('reports FAILED when fetch rejects', async () => {
    stubFetch(async () => {
      throw new TypeError('network');
    });
    const exporter = new FetchSpanExporter({ url: URL, headers: {} });

    const result = await exportOnce(exporter, [makeSpan('story')]);

    assert.equal(result.code, ExportResultCode.FAILED);
  });

  it('forceFlush waits for an in-flight export', async () => {
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    stubFetch(async () => {
      await gate;
      return new Response(null, { status: 200 });
    });
    const exporter = new FetchSpanExporter({ url: URL, headers: {} });
    let exported = false;
    exporter.export([makeSpan('story')], () => (exported = true));

    let flushed = false;
    const flush = exporter.forceFlush().then(() => (flushed = true));
    await new Promise((r) => setTimeout(r, 20));
    assert.equal(flushed, false, 'forceFlush resolved before the POST finished');

    release();
    await flush;
    assert.equal(exported, true);
  });

  it(
    'reports FAILED when ingest does not answer within timeoutMillis',
    { timeout: 2000 },
    async () => {
      // A hung ingest: the request settles only when its signal aborts.
      globalThis.fetch = ((_url: string, init: RequestInit) =>
        new Promise<Response>((_resolve, reject) => {
          init.signal?.addEventListener('abort', () => reject(init.signal?.reason));
        })) as typeof fetch;
      const exporter = new FetchSpanExporter({ url: URL, headers: {}, timeoutMillis: 20 });

      const result = await exportOnce(exporter, [makeSpan('story')]);

      assert.equal(result.code, ExportResultCode.FAILED);
    },
  );

  // workerd's Buffer.utf8Write throws when called with an offset and no length
  // (cloudflare/workerd#6875). protobufjs makes exactly that call for strings of 40+ chars.
  it("serializes 40+ character strings under workerd's utf8Write", () => {
    const result = runScript(`
      const realUtf8Write = Buffer.prototype.utf8Write;
      Buffer.prototype.utf8Write = function (str, offset, length) {
        if (offset > 0 && length === undefined) {
          const err = new RangeError('The value of "length" is out of range.');
          err.code = 'ERR_OUT_OF_RANGE';
          throw err;
        }
        return realUtf8Write.call(this, str, offset, length);
      };
      let body;
      globalThis.fetch = async (_url, init) => {
        body = Buffer.from(init.body);
        return new Response(null, { status: 200 });
      };
      const { BasicTracerProvider } = require('@opentelemetry/sdk-trace-base');
      const { FetchSpanExporter } = require('./src/fetch-exporter.ts');
      const span = new BasicTracerProvider().getTracer('t').startSpan('story', {
        attributes: { prompt: 'x'.repeat(200) },
      });
      span.end();
      new FetchSpanExporter({ url: 'https://ingest.test', headers: {} }).export([span], (r) => {
        console.log('CODE:' + r.code + ' ' + (r.error ? r.error.message : ''));
        const raw = require('node:zlib').gunzipSync(body);
        console.log('INTACT:' + raw.includes(Buffer.from('x'.repeat(200))));
      });
    `);
    assert.equal(result.status, 0, result.stderr);
    assert.ok(result.stdout.includes('CODE:0'), result.stdout);
    assert.ok(result.stdout.includes('INTACT:true'), result.stdout);
  });
});

describe('TraceRoot.initialize() on Cloudflare Workers', () => {
  afterEach(() => _resetForTesting());

  it('exports through fetch', async () => {
    Object.defineProperty(globalThis, 'navigator', {
      value: { userAgent: 'Cloudflare-Workers' },
      configurable: true,
    });
    const calls = stubFetch(async () => new Response(null, { status: 200 }));

    TraceRoot.initialize({ apiKey: 'k', baseUrl: 'https://ingest.test', disableBatch: true });
    await observe({ name: 'story' }, async () => 'ok');
    await TraceRoot.flush();

    assert.equal(calls.length, 1);
    assert.equal(calls[0].url, URL);
    assert.equal(new Headers(calls[0].init.headers).get('authorization'), 'Bearer k');
  });

  for (const disableBatch of [true, false]) {
    it(`flush() waits for the in-flight POST (disableBatch: ${disableBatch})`, async () => {
      Object.defineProperty(globalThis, 'navigator', {
        value: { userAgent: 'Cloudflare-Workers' },
        configurable: true,
      });
      let release!: () => void;
      const gate = new Promise<void>((r) => (release = r));
      stubFetch(async () => {
        await gate;
        return new Response(null, { status: 200 });
      });

      TraceRoot.initialize({ apiKey: 'k', baseUrl: 'https://ingest.test', disableBatch });
      await observe({ name: 'story' }, async () => 'ok');
      let flushed = false;
      const flush = TraceRoot.flush().then(() => (flushed = true));
      await new Promise((r) => setTimeout(r, 50));
      assert.equal(flushed, false, 'flush() resolved before the POST finished');

      release();
      await flush;
    });
  }
});
