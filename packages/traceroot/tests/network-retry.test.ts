import { afterEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { SpanStatusCode, trace } from '@opentelemetry/api';
import { TraceRoot, _resetForTesting } from '../src/traceroot';
import { startSpan, _resetSpansState } from '../src/spans';

const DEAD = 'http://127.0.0.1:9';
const listen = (server: Server, port = 0) =>
  new Promise<number>((resolve) =>
    server.listen(port, '127.0.0.1', () => resolve((server.address() as AddressInfo).port)),
  );

describe('exports while TraceRoot is unreachable', () => {
  afterEach(async () => {
    delete process.env['TRACEROOT_FLUSH_AT'];
    await TraceRoot.shutdown().catch(() => {});
    _resetForTesting();
    _resetSpansState();
  });

  it('flush() rejects without waiting for retries', async () => {
    TraceRoot.initialize({ apiKey: 'k', baseUrl: DEAD, instrumentModules: {} });
    startSpan({ name: 's' }).end();
    const start = Date.now();
    await assert.rejects(TraceRoot.flush());
    assert.ok(Date.now() - start < 500);
  });

  it('flush() resolves with disableBatch, as a failed export is already reported', async () => {
    TraceRoot.initialize({
      apiKey: 'k',
      baseUrl: DEAD,
      instrumentModules: {},
      disableBatch: true,
    });
    startSpan({ name: 's' }).end();
    await TraceRoot.flush();
  });

  it('flush() during a background retry makes one last try at once', async () => {
    process.env['TRACEROOT_FLUSH_AT'] = '1';
    TraceRoot.initialize({ apiKey: 'k', baseUrl: DEAD, instrumentModules: {} });
    startSpan({ name: 's' }).end();
    await new Promise((resolve) => setTimeout(resolve, 200)); // failed once, now between retries
    const start = Date.now();
    await TraceRoot.flush();
    assert.ok(Date.now() - start < 500);
  });

  it('retries a background export, so a short outage loses nothing', async () => {
    let received = 0;
    const answer = () =>
      createServer((req, res) => {
        req.resume();
        received += 1;
        res.end();
      });
    const first = answer();
    const port = await listen(first);
    await new Promise((resolve) => first.close(resolve));
    process.env['TRACEROOT_FLUSH_AT'] = '1'; // export as soon as the span ends
    TraceRoot.initialize({
      apiKey: 'k',
      baseUrl: `http://127.0.0.1:${port}`,
      instrumentModules: {},
    });
    startSpan({ name: 's' }).end();
    await new Promise((resolve) => setTimeout(resolve, 200)); // the first attempt has failed
    const second = answer();
    await listen(second, port);
    try {
      for (let i = 0; i < 40 && received === 0; i++)
        await new Promise((resolve) => setTimeout(resolve, 100));
      assert.equal(received, 1);
    } finally {
      second.close();
      second.closeAllConnections();
    }
  });
});

describe('AI SDK spans', () => {
  afterEach(() => {
    _resetForTesting();
  });

  it('keeps the name and status of a child span in a trace that failed', async () => {
    const ended: { name: string; code: SpanStatusCode }[] = [];
    const server = createServer((req, res) => {
      req.resume();
      res.end();
    });
    const port = await listen(server);
    TraceRoot.initialize({
      apiKey: 'k',
      baseUrl: `http://127.0.0.1:${port}`,
      instrumentModules: {},
      disableBatch: true,
    });
    const tracer = trace.getTracer('ai');
    const spans: { name: string; status: { code: SpanStatusCode } }[] = [];
    const start = (operation: string, fn: () => void) =>
      tracer.startActiveSpan(
        operation,
        { attributes: { 'operation.name': `${operation} fn`, 'ai.operationId': operation } },
        (span) => {
          spans.push(span as unknown as (typeof spans)[number]);
          fn();
          span.end();
        },
      );
    start('ai.generateText', () => {
      start('ai.toolCall', () => trace.getActiveSpan()?.setStatus({ code: SpanStatusCode.ERROR }));
      start('ai.generateText.doGenerate', () => {});
    });
    for (const span of spans) ended.push({ name: span.name, code: span.status.code });
    assert.deepEqual(ended, [
      { name: 'ai.generateText fn', code: SpanStatusCode.ERROR },
      { name: 'ai.toolCall', code: SpanStatusCode.ERROR },
      { name: 'ai.generateText.doGenerate', code: SpanStatusCode.OK },
    ]);
    await TraceRoot.shutdown();
    server.close();
    server.closeAllConnections();
  });
});
