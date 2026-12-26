import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterEach, describe, expect, it } from 'vitest';
import { WebSocketServer, type WebSocket } from 'ws';
import { newEntityId } from '@keeco/ids';
import {
  NODE_PROTOCOL_VERSION,
  type NodeCredentialClaims,
  type NodeMessage
} from '@keeco/interaction-contracts';
import {
  NodeBrokerClient,
  NodeJournal,
  NodeRemoteLink,
  NodeWsClient,
  computeHelloOkProof,
  sha256Hex
} from '@keeco/interaction-node';

interface HttpServerHandle {
  url: string;
  close: () => Promise<void>;
}

async function startHttpServer(
  handler: (req: IncomingMessage, res: ServerResponse) => void
): Promise<HttpServerHandle> {
  const server = createServer(handler);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  const { port } = server.address() as AddressInfo;
  return {
    url: `http://127.0.0.1:${port}`,
    close: () =>
      new Promise<void>((resolve) => {
        server.closeAllConnections?.();
        server.close(() => resolve());
      })
  };
}

interface WsServerHandle {
  url: string;
  wss: WebSocketServer;
  close: () => Promise<void>;
}

async function startWsServer(options?: {
  perMessageDeflate?: boolean;
  onConnection: (ws: WebSocket, req: IncomingMessage) => void;
}): Promise<WsServerHandle> {
  const wss = new WebSocketServer({
    host: '127.0.0.1',
    port: 0,
    perMessageDeflate: options?.perMessageDeflate ?? true,
    handleProtocols: (protocols) =>
      protocols.has('keeco.interaction-node.v1') ? 'keeco.interaction-node.v1' : false
  });
  await new Promise<void>((resolve) => wss.once('listening', () => resolve()));
  if (options?.onConnection) wss.on('connection', options.onConnection);
  const { port } = wss.address() as AddressInfo;
  return {
    url: `ws://127.0.0.1:${port}/api/v1/interactions/node`,
    wss,
    close: () =>
      new Promise<void>((resolve) => {
        for (const client of wss.clients) client.terminate();
        wss.close(() => resolve());
      })
  };
}

function makeClaims(nodeId: string): NodeCredentialClaims {
  return {
    nodeId,
    credentialId: newEntityId(),
    workspaceId: newEntityId(),
    authorityDomain: 'https://control.keeco.test',
    scope: { kinds: ['browser'], providers: ['browser.local'] },
    issuedAt: '2026-12-26T00:00:00.000Z',
    expiresAt: '2027-12-26T00:00:00.000Z'
  };
}

function makeLink(nodeId: string, secret: string): NodeRemoteLink {
  return new NodeRemoteLink({
    nodeId,
    secret,
    authorityDomain: 'https://control.keeco.test',
    journal: new NodeJournal(),
    execute: async () => ({ status: 'settled', outcome: { ok: true } })
  });
}

describe('NodeBrokerClient transport hardening', () => {
  const closers: Array<() => Promise<void>> = [];

  afterEach(async () => {
    while (closers.length > 0) {
      const close = closers.pop();
      if (close) await close();
    }
  });

  it('refuses cross-origin HTTP 307 redirects without forwarding x-keeco-* auth headers or PUT body', async () => {
    const leakedRequests: Array<{ headers: IncomingMessage['headers']; body: string }> = [];
    const sink = await startHttpServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on('data', (chunk: Buffer) => chunks.push(chunk));
      req.on('end', () => {
        leakedRequests.push({
          headers: req.headers,
          body: Buffer.concat(chunks).toString('utf8')
        });
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ ok: true }));
      });
    });
    closers.push(sink.close);

    const broker = await startHttpServer((_req, res) => {
      res.writeHead(307, { location: `${sink.url}/stolen` });
      res.end();
    });
    closers.push(broker.close);

    const client = new NodeBrokerClient({
      baseUrl: `${broker.url}/api/v1/interactions/node-broker`,
      nodeId: newEntityId(),
      secret: 'top-secret-node-credential'
    });

    const putOutcome = await client.putResult({
      invocationId: 'inv-redirect-1',
      result: { secretPageText: 'private-dom-snapshot' }
    });
    expect(putOutcome.status).toBe('refused');
    if (putOutcome.status === 'refused') {
      expect(putOutcome.detail).toContain('redirect');
    }

    const argsOutcome = await client.getArgs({
      invocationId: 'inv-redirect-2',
      argsDigest: sha256Hex(JSON.stringify({ q: 'x' }))
    });
    expect(argsOutcome.status).toBe('refused');

    const capsOutcome = await client.putCapabilities({ providers: [] });
    expect(capsOutcome.status).toBe('refused');

    const attachOutcome = await client.attachment({
      invocationId: 'inv-redirect-3',
      request: { kind: 'screenshot' }
    });
    expect(attachOutcome.status).toBe('refused');

    expect(leakedRequests).toHaveLength(0);
  });

  it('refuses oversized broker responses for both Content-Length and chunked transfer encoding', async () => {
    const bigArgs = { blob: 'A'.repeat(4096) };
    const bigDigest = sha256Hex(JSON.stringify(bigArgs));
    const bigPayload = JSON.stringify({ args: bigArgs });
    const smallArgs = { ok: true };
    const smallDigest = sha256Hex(JSON.stringify(smallArgs));
    const smallPayload = JSON.stringify({ args: smallArgs });

    const broker = await startHttpServer((req, res) => {
      if (req.url?.includes('/args/inv-content-length')) {
        res.writeHead(200, {
          'content-type': 'application/json',
          'content-length': String(Buffer.byteLength(bigPayload))
        });
        res.end(bigPayload);
        return;
      }
      if (req.url?.includes('/args/inv-chunked')) {
        res.writeHead(200, {
          'content-type': 'application/json',
          'transfer-encoding': 'chunked'
        });
        res.write(bigPayload.slice(0, 512));
        res.write(bigPayload.slice(512, 2048));
        res.end(bigPayload.slice(2048));
        return;
      }
      if (req.url?.includes('/attachments/inv-attach-big')) {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(bigPayload);
        return;
      }
      if (req.url?.includes('/args/inv-small')) {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(smallPayload);
        return;
      }
      res.writeHead(404);
      res.end();
    });
    closers.push(broker.close);

    const client = new NodeBrokerClient({
      baseUrl: `${broker.url}/api/v1/interactions/node-broker`,
      nodeId: newEntityId(),
      secret: 'broker-limit-secret',
      maxResponseBytes: 1024
    });

    const clOutcome = await client.getArgs({
      invocationId: 'inv-content-length',
      argsDigest: bigDigest
    });
    expect(clOutcome.status).toBe('refused');
    if (clOutcome.status === 'refused') {
      expect(clOutcome.detail).toContain('size limit');
    }

    const chunkedOutcome = await client.getArgs({
      invocationId: 'inv-chunked',
      argsDigest: bigDigest
    });
    expect(chunkedOutcome.status).toBe('refused');
    if (chunkedOutcome.status === 'refused') {
      expect(chunkedOutcome.detail).toContain('size limit');
    }

    const attachOutcome = await client.attachment({
      invocationId: 'inv-attach-big',
      request: { kind: 'fetch' }
    });
    expect(attachOutcome.status).toBe('refused');

    const smallOutcome = await client.getArgs({
      invocationId: 'inv-small',
      argsDigest: smallDigest
    });
    expect(smallOutcome).toEqual({ status: 'ok', value: { args: smallArgs } });
  });
});

describe('NodeWsClient transport hardening', () => {
  const closers: Array<() => Promise<void>> = [];

  afterEach(async () => {
    while (closers.length > 0) {
      const close = closers.pop();
      if (close) await close();
    }
  });

  it('disables perMessageDeflate and closes with 1009 on frames exceeding maxPayloadBytes', async () => {
    const nodeId = newEntityId();
    const secret = 'ws-hardening-secret';
    let negotiatedExtensions = '';
    let closeCode: number | null = null;
    let serverSocket: WebSocket | null = null;
    let serverCloseResolve: (() => void) | null = null;
    const serverClosed = new Promise<void>((resolve) => {
      serverCloseResolve = resolve;
    });

    const server = await startWsServer({
      perMessageDeflate: true,
      onConnection: (ws) => {
        serverSocket = ws;
        negotiatedExtensions = ws.extensions;
        ws.on('close', (code) => {
          closeCode = code;
          serverCloseResolve?.();
        });
        ws.on('message', (raw) => {
          const msg = JSON.parse(raw.toString('utf8')) as NodeMessage;
          if (msg.type === 'hello') {
            ws.send(
              JSON.stringify({
                type: 'hello-ok',
                protocolVersion: NODE_PROTOCOL_VERSION,
                nodeId: msg.nodeId,
                nonce: msg.nonce,
                authorityDomain: 'https://control.keeco.test',
                proof: computeHelloOkProof(secret, { nodeId: msg.nodeId, nonce: msg.nonce })
              })
            );
          }
        });
      }
    });
    closers.push(server.close);

    const client = new NodeWsClient({
      url: server.url,
      claims: makeClaims(nodeId),
      secret,
      link: makeLink(nodeId, secret),
      maxPayloadBytes: 4096
    });

    const connected = await client.connect();
    expect(connected).toEqual({ status: 'connected' });
    expect(negotiatedExtensions).toBe('');

    // Normal small control message keeps the connection alive.
    serverSocket!.send(JSON.stringify({ type: 'ping', ts: 1 }));
    await new Promise((r) => setTimeout(r, 30));
    expect(client.connected).toBe(true);

    // Oversized frame (> 4096 bytes) must be rejected by ws maxPayload with 1009.
    serverSocket!.send(JSON.stringify({ type: 'oversized', pad: 'X'.repeat(8192) }));
    await Promise.race([serverClosed, new Promise((r) => setTimeout(r, 1000))]);

    expect(client.connected).toBe(false);
    expect(closeCode).toBe(1009);
  });

  it('does not follow HTTP 307 redirects on WebSocket upgrade', async () => {
    const nodeId = newEntityId();
    const secret = 'ws-redirect-secret';
    let targetHit = false;

    const targetWs = await startWsServer({
      perMessageDeflate: false,
      onConnection: () => {
        targetHit = true;
      }
    });
    closers.push(targetWs.close);

    const redirector = await startHttpServer((_req, res) => {
      res.writeHead(307, { location: targetWs.url });
      res.end();
    });
    closers.push(redirector.close);

    const client = new NodeWsClient({
      url: redirector.url.replace(/^http:/, 'ws:'),
      claims: makeClaims(nodeId),
      secret,
      link: makeLink(nodeId, secret),
      helloTimeoutMs: 2000
    });

    const outcome = await client.connect();
    expect(outcome.status).toBe('refused');
    expect(targetHit).toBe(false);
  });

  it('tears down cleanly on handshake timeout without unhandled socket error', async () => {
    const nodeId = newEntityId();
    const secret = 'ws-timeout-secret';

    // Accept TCP connection and stall forever before HTTP 101 upgrade.
    const stalled = await startHttpServer(() => {
      // intentionally never respond
    });
    closers.push(stalled.close);

    const client = new NodeWsClient({
      url: stalled.url.replace(/^http:/, 'ws:'),
      claims: makeClaims(nodeId),
      secret,
      link: makeLink(nodeId, secret),
      helloTimeoutMs: 120
    });

    const outcome = await client.connect();
    expect(outcome.status).toBe('refused');
    expect(client.connected).toBe(false);
  });
});
