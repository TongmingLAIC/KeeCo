import { createServer, type ServerResponse } from 'node:http';
import { afterEach, expect, it } from 'vitest';
import { workbuddyHttp } from '../packages/plugins/src/modules/external-agents/workbuddy-http.js';
import {
  DesktopAgentRpc,
  DesktopResourceDenied
} from '../packages/plugins/src/modules/external-agents/desktop-rpc.js';

const cleanup: Array<() => Promise<unknown>> = [];
afterEach(async () => {
  for (const close of cleanup.splice(0).reverse()) await close();
});

it('keeps a prompt stream open while returning a host denial on a separate POST, including split Unicode frames', async () => {
  let events: ServerResponse | undefined, prompt: ServerResponse | undefined;
  const content = '中文文件内容。'.repeat(2000);
  const server = createServer(async (req, res) => {
    if (req.url === '/api/v1/acp/connect') {
      res.setHeader('content-type', 'application/json');
      res.end(
        JSON.stringify({
          connectionId: 'external-test-connection',
          sessionToken: 'connection-only-token'
        })
      );
      return;
    }
    expect(req.headers['acp-connection-id']).toBe('external-test-connection');
    expect(req.headers['acp-session-token']).toBe('connection-only-token');
    if (req.method === 'GET') {
      events = res;
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      res.write(': ready\n\n');
      return;
    }
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(chunk);
    const message = JSON.parse(Buffer.concat(chunks).toString('utf8'));
    if (message.method === 'initialize') {
      res.setHeader('content-type', 'application/json');
      res.end(JSON.stringify({ jsonrpc: '2.0', id: message.id, result: { protocolVersion: 1 } }));
    } else if (message.method === 'session/prompt') {
      prompt = res;
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      res.write(': prompt\n\n');
      const frame = Buffer.from(
        `event: message\r\ndata: ${JSON.stringify({
          jsonrpc: '2.0',
          id: 0,
          method: 'fs/write_text_file',
          params: { path: '中文.ts', content }
        })}\r\n\r\n`
      );
      // Split inside UTF-8 characters and JSON tokens.
      for (let i = 0; i < frame.length; i += 113) events!.write(frame.subarray(i, i + 113));
    } else {
      expect(message.id).toBe(0);
      expect(message.error).toEqual({ code: -32000, message: 'KeeCo 资源访问被拒绝。' });
      res.writeHead(202);
      res.end();
      prompt!.end(
        `data: ${JSON.stringify({ jsonrpc: '2.0', id: 2, result: { stopReason: 'end_turn' } })}\n\n`
      );
    }
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  cleanup.push(async () => {
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('missing test listener');
  const stop = new AbortController();
  const transport = await workbuddyHttp(
    `http://127.0.0.1:${address.port}/api/v1/acp`,
    stop.signal,
    'a'.repeat(64)
  );
  cleanup.push(async () => {
    transport.close();
  });
  let requests = 0;
  const rpc = new DesktopAgentRpc(transport, true, (method, params) => {
    requests++;
    expect(method).toBe('fs/write_text_file');
    expect(params).toEqual({ path: '中文.ts', content });
    throw new DesktopResourceDenied();
  });
  expect(await rpc.request('initialize', {}, 2000)).toEqual({ protocolVersion: 1 });
  expect(await rpc.request('session/prompt', {}, 2000)).toEqual({ stopReason: 'end_turn' });
  expect(requests).toBe(1);
  stop.abort();
  await expect(transport.wait()).resolves.toEqual({ code: 0, signal: null });
  await expect(rpc.request('session/new', {})).rejects.toThrow('closed');
});

it.each([
  'https://example.com/api/v1/acp',
  'http://127.0.0.1:1234/other',
  'http://user:password@127.0.0.1:1234/api/v1/acp',
  'http://127.0.0.1:1234/api/v1/acp?target=other'
])('refuses non-owned endpoint shapes before connecting: %s', async (url) => {
  await expect(workbuddyHttp(url, new AbortController().signal, 'a'.repeat(64))).rejects.toThrow(
    'endpoint_invalid'
  );
});
