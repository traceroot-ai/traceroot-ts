import { afterEach, beforeEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import http from 'node:http';
import { PassThrough } from 'node:stream';
import { InMemorySpanExporter, SimpleSpanProcessor } from '@opentelemetry/sdk-trace-base';
import { NodeTracerProvider } from '@opentelemetry/sdk-trace-node';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import * as clientStdioModule from '@modelcontextprotocol/sdk/client/stdio.js';
import * as serverStdioModule from '@modelcontextprotocol/sdk/server/stdio.js';
import * as clientStreamableHTTPModule from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import * as serverStreamableHTTPModule from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { CallToolRequestSchema, ListToolsRequestSchema } from '@modelcontextprotocol/sdk/types.js';
import { observe } from '../src/observe';
import { wireInstrumentations } from '../src/instrumentation';
import { _resetForTesting } from '../src/traceroot';

function createEchoServer(): Server {
  const server = new Server(
    { name: 'test-mcp-server', version: '1.0.0' },
    { capabilities: { tools: {} } },
  );
  server.setRequestHandler(ListToolsRequestSchema, async () => ({
    tools: [
      {
        name: 'echo',
        description: 'Echoes a message',
        inputSchema: { type: 'object', properties: { message: { type: 'string' } } },
      },
    ],
  }));
  server.setRequestHandler(CallToolRequestSchema, async (req) => {
    const message = String(req.params.arguments?.message ?? '');
    return await observe({ name: 'mcp-server-echo', type: 'tool' }, async () => ({
      content: [{ type: 'text', text: `echo:${message}` }],
    }));
  });
  return server;
}

describe('MCP instrumentation context propagation', () => {
  let exporter: InMemorySpanExporter;
  let provider: NodeTracerProvider;

  beforeEach(() => {
    exporter = new InMemorySpanExporter();
    provider = new NodeTracerProvider();
    provider.addSpanProcessor(new SimpleSpanProcessor(exporter));
    provider.register();
  });

  afterEach(async () => {
    await provider.shutdown();
    exporter.reset();
    _resetForTesting();
  });

  it('propagates trace context from client to server over stdio transports', async () => {
    wireInstrumentations({
      mcp: { clientStdioModule, serverStdioModule },
    });

    const clientToServer = new PassThrough();
    const serverToClient = new PassThrough();

    const server = createEchoServer();
    const serverTransport = new serverStdioModule.StdioServerTransport(
      clientToServer,
      serverToClient,
    );
    await server.connect(serverTransport);

    const client = new Client({ name: 'test-mcp-client', version: '1.0.0' });
    const clientTransport = new clientStdioModule.StdioClientTransport({
      command: process.execPath,
      args: ['-e', ''],
    });
    // Replace child stdio streams with in-memory PassThrough streams so no subprocess is needed.
    (clientTransport as unknown as { _process?: unknown })._process = {
      stdin: clientToServer,
      stdout: serverToClient,
      kill: () => {},
    };
    clientTransport.start = async () => {
      serverToClient.on('data', (chunk: Buffer) => {
        for (const line of chunk.toString('utf8').split('\n')) {
          if (!line.trim()) continue;
          clientTransport.onmessage?.(JSON.parse(line));
        }
      });
    };
    clientTransport.send = clientStdioModule.StdioClientTransport.prototype.send.bind({
      _process: { stdin: clientToServer },
    });
    // Ensure send() actually writes to clientToServer through the patched prototype.
    const patchedSend = clientStdioModule.StdioClientTransport.prototype.send;
    let sendBuffer = '';
    clientToServer.on('data', (c: Buffer) => {
      sendBuffer += c.toString('utf8');
    });
    void sendBuffer;
    clientTransport.send = function (message) {
      return patchedSend.call(
        {
          _process: {
            stdin: {
              write: (data: string) => clientToServer.write(data),
              once: (ev: string, cb: () => void) => clientToServer.once(ev, cb),
            },
          },
        },
        message,
      );
    };
    clientTransport.close = async () => {
      clientToServer.end();
      serverToClient.end();
    };

    await client.connect(clientTransport);

    const result = await observe({ name: 'mcp-client-call', type: 'tool' }, async () => {
      return await client.callTool({ name: 'echo', arguments: { message: 'hello-stdio' } });
    });

    assert.deepEqual(result.content, [{ type: 'text', text: 'echo:hello-stdio' }]);

    const spans = exporter.getFinishedSpans();
    const clientSpan = spans.find((s) => s.name === 'mcp-client-call');
    const serverSpan = spans.find((s) => s.name === 'mcp-server-echo');
    assert.ok(clientSpan, 'expected client span');
    assert.ok(serverSpan, 'expected server span');
    assert.equal(serverSpan.spanContext().traceId, clientSpan.spanContext().traceId);
    assert.equal(serverSpan.parentSpanId, clientSpan.spanContext().spanId);

    await client.close();
    await server.close();
  });

  it('propagates trace context from client to server over Streamable HTTP transports', async () => {
    wireInstrumentations({
      mcp: { clientStreamableHTTPModule, serverStreamableHTTPModule },
    });

    const server = createEchoServer();
    const transport = new serverStreamableHTTPModule.StreamableHTTPServerTransport({
      sessionIdGenerator: () => randomUUID(),
    });
    await server.connect(transport);

    const httpServer = http.createServer((req, res) => {
      void transport.handleRequest(req, res);
    });
    await new Promise<void>((resolve) => httpServer.listen(0, '127.0.0.1', resolve));
    const client = new Client({ name: 'test-mcp-http-client', version: '1.0.0' });
    try {
      const addr = httpServer.address();
      assert.ok(addr && typeof addr === 'object');
      const url = new URL(`http://127.0.0.1:${addr.port}/mcp`);

      const clientTransport = new clientStreamableHTTPModule.StreamableHTTPClientTransport(url);
      await client.connect(clientTransport);

      const result = await observe({ name: 'mcp-http-client-call', type: 'tool' }, async () => {
        return await client.callTool({ name: 'echo', arguments: { message: 'hello-http' } });
      });

      assert.deepEqual(result.content, [{ type: 'text', text: 'echo:hello-http' }]);

      const spans = exporter.getFinishedSpans();
      const clientSpan = spans.find((s) => s.name === 'mcp-http-client-call');
      const serverSpan = spans.find((s) => s.name === 'mcp-server-echo');
      assert.ok(clientSpan, 'expected client span');
      assert.ok(serverSpan, 'expected server span');
      assert.equal(serverSpan.spanContext().traceId, clientSpan.spanContext().traceId);
      assert.equal(serverSpan.parentSpanId, clientSpan.spanContext().spanId);
    } finally {
      await client.close().catch(() => {});
      await server.close().catch(() => {});
      httpServer.closeAllConnections();
      await new Promise<void>((resolve) => httpServer.close(() => resolve()));
    }
  });
});
