import { request as httpRequest } from 'node:http';
import { request as httpsRequest } from 'node:https';
import type { IncomingHttpHeaders, IncomingMessage } from 'node:http';
import type { ClientRequest } from 'node:http';
import type { Duplex } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import type { FastifyInstance } from 'fastify';
import { isServicePath } from './ui.js';

/** Hop-by-hop and length headers never travel through the proxy verbatim. */
const DROPPED_HEADERS = new Set([
  'connection',
  'content-length',
  'keep-alive',
  'host',
  'proxy-authenticate',
  'proxy-authorization',
  'te',
  'trailer',
  'transfer-encoding',
  'upgrade'
]);

function forwardHeaders(source: IncomingHttpHeaders): Record<string, string> {
  const headers: Record<string, string> = {};
  for (const [key, value] of Object.entries(source)) {
    if (DROPPED_HEADERS.has(key.toLowerCase())) continue;
    if (value === undefined) continue;
    headers[key] = Array.isArray(value) ? value.join(', ') : value;
  }
  return headers;
}

/**
 * Single-port development mode: the gateway keeps serving every service path
 * (API, health, SSE) itself and forwards everything else — pages, modules,
 * HMR and client WebSocket upgrades — to the configured Vite dev server.
 * Production keeps serving the built client bundle from disk instead.
 */
export function registerDevUiProxy(app: FastifyInstance, upstream: URL): void {
  const pending = new Set<ClientRequest>();
  app.addHook('preClose', async () => {
    for (const request of pending) request.destroy(new Error('Development UI proxy closing'));
  });
  app.route({
    method: ['GET', 'HEAD', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS'],
    url: '/*',
    config: { clientUi: true },
    handler: async (request, reply) => {
      if (isServicePath(request.url)) {
        return reply.code(404).send({
          error: { code: 'NOT_FOUND', message: 'Route not found', requestId: request.id }
        });
      }
      let body: string | Buffer | undefined;
      if (request.body !== undefined && request.method !== 'GET' && request.method !== 'HEAD') {
        // The content-type parser already consumed the stream: JSON bodies
        // arrive parsed and are re-serialized; unknown types arrive as buffers.
        body = Buffer.isBuffer(request.body)
          ? request.body
          : typeof request.body === 'string'
            ? request.body
            : JSON.stringify(request.body);
      }
      // Keep one native stream lifecycle. In particular, a browser can close
      // before upstream headers arrive; that must cancel the upstream request,
      // not leave a fetch body adapter producing an unhandled error later.
      await new Promise<void>((resolve) => {
        let incoming: IncomingMessage | undefined;
        let finished = false;
        const finish = () => {
          if (finished) return;
          finished = true;
          request.raw.off('aborted', cancel);
          reply.raw.off('close', cancel);
          pending.delete(outgoing);
          resolve();
        };
        const cancel = () => {
          incoming?.destroy();
          outgoing.destroy();
          finish();
        };
        const target = new URL(request.url, upstream);
        const outgoing = (target.protocol === 'https:' ? httpsRequest : httpRequest)(target, {
          method: request.method,
          headers: forwardHeaders(request.headers)
        });
        pending.add(outgoing);
        outgoing.on('error', () => {
          if (!finished && !reply.raw.destroyed && !reply.raw.headersSent) {
            reply.code(502).send({
              error: {
                code: 'DEV_UI_UPSTREAM_UNAVAILABLE',
                message: 'Development UI upstream is not responding',
                requestId: request.id
              }
            });
          }
          finish();
        });
        outgoing.on('response', (response) => {
          incoming = response;
          // Retain the listener for late errors, including after cancellation.
          response.on('error', () => request.log.debug('Development UI upstream interrupted'));
          if (finished || reply.raw.destroyed) {
            response.destroy();
            return;
          }
          reply.hijack();
          const headers: Record<string, string | string[]> = {};
          for (const [key, value] of Object.entries(response.headers)) {
            if (value !== undefined && !DROPPED_HEADERS.has(key)) headers[key] = value;
          }
          // Native HTTP does not decompress: preserve content-encoding along
          // with the original bytes, validators, redirects and Set-Cookie.
          reply.raw.writeHead(response.statusCode ?? 502, headers);
          void pipeline(response, reply.raw)
            .catch(() => request.log.debug('Development UI response stream interrupted'))
            .finally(finish);
        });
        request.raw.once('aborted', cancel);
        reply.raw.once('close', cancel);
        if (request.raw.aborted || reply.raw.destroyed) cancel();
        else outgoing.end(body);
      });
      return reply;
    }
  });
}

/**
 * Raw upgrade bridge to the Vite dev server, installed by the gateway's
 * single upgrade arbiter for every non-service path (Vite HMR and client
 * sockets). The arbiter — not this module — decides which upgrades reach the
 * bridge, so a bridged handshake can never race the websocket router for the
 * same socket.
 */
export interface DevUiUpgradeBridge {
  handle(request: IncomingMessage, socket: Duplex, head: Buffer): void;
  /** Destroy and confirm every pending handshake and upgraded socket closed. */
  close(): Promise<void>;
}

export function createUpgradeBridge(upstream: URL): DevUiUpgradeBridge {
  const clients = new Set<Duplex>();
  const peers = new Set<Duplex>();
  const requests = new Set<ClientRequest>();
  let closed = false;
  const waitClosed = (resource: Duplex | ClientRequest): Promise<void> => {
    if (resource.destroyed) return Promise.resolve();
    return new Promise((resolve) => resource.once('close', resolve));
  };
  const handle = (request: IncomingMessage, socket: Duplex, head: Buffer): void => {
    if (closed || socket.destroyed || socket.readableEnded) {
      socket.destroy();
      return;
    }
    clients.add(socket);
    socket.once('close', () => clients.delete(socket));
    const target = new URL(request.url ?? '/', upstream);
    const headers = forwardHeaders(request.headers);
    // The hop-by-hop filter strips these for ordinary request forwarding
    // (fetch forbids them), but the upgrade handshake needs them intact.
    headers.connection = 'Upgrade';
    headers.upgrade = request.headers.upgrade ?? 'websocket';
    const proxyRequest = httpRequest({
      hostname: target.hostname,
      port: target.port || 80,
      path: `${target.pathname}${target.search}`,
      headers
    });
    requests.add(proxyRequest);
    proxyRequest.once('close', () => requests.delete(proxyRequest));
    const cancelHandshake = () => proxyRequest.destroy();
    // Navigation can end the browser socket before Vite sends its 101.
    // Upgraded HTTP sockets may remain half-open, so close alone is too late.
    socket.once('end', cancelHandshake);
    socket.once('close', cancelHandshake);
    socket.on('error', cancelHandshake);
    proxyRequest.on('upgrade', (response, proxySocket, proxyHead) => {
      socket.off('end', cancelHandshake);
      socket.off('error', cancelHandshake);
      if (closed || socket.destroyed || socket.readableEnded) {
        proxySocket.destroy();
        socket.destroy();
        return;
      }
      peers.add(proxySocket);
      proxySocket.once('close', () => peers.delete(proxySocket));
      const statusLine = `HTTP/1.1 ${response.statusCode ?? 101} ${
        response.statusMessage ?? 'Switching Protocols'
      }`;
      const headerLines = Object.entries(response.headers).map(([key, value]) => {
        const joined = Array.isArray(value) ? value.join(', ') : value;
        return joined === undefined ? '' : `${key}: ${joined}`;
      });
      socket.write(`${statusLine}\r\n${headerLines.filter(Boolean).join('\r\n')}\r\n\r\n`);
      if (proxyHead.length > 0) socket.write(proxyHead);
      if (head.length > 0) proxySocket.write(head);
      proxySocket.pipe(socket);
      socket.pipe(proxySocket);
      const drop = () => {
        proxySocket.destroy();
        socket.destroy();
      };
      proxySocket.on('error', drop);
      socket.on('error', drop);
      proxySocket.on('close', () => socket.destroy());
      socket.on('close', () => proxySocket.destroy());
    });
    proxyRequest.on('response', (response) => {
      response.destroy();
      socket.destroy();
    });
    proxyRequest.on('error', () => socket.destroy());
    proxyRequest.end();
  };
  return {
    handle,
    async close() {
      closed = true;
      const owned = [...requests, ...clients, ...peers];
      const receipts = owned.map(waitClosed);
      for (const request of requests) request.destroy();
      for (const socket of clients) socket.destroy();
      for (const socket of peers) socket.destroy();
      await Promise.all(receipts);
    }
  };
}
