import type { IncomingMessage, ServerResponse } from 'node:http';
import { SSE_HEADERS, formatSSEEvent } from '@a2a-js/sdk';
import { AgentCard, A2A_VERSION_HEADER } from '@a2a-js/sdk';
import { ServerCallContext, STATE_HEADERS_KEY } from '@a2a-js/sdk/server';
import type { A2AInboundService } from './server.js';
import { A2A_PRINCIPAL_STATE_KEY } from './server.js';
import { isA2ATransportPrincipal, type A2AAuthorizationPort } from './authz.js';
import { A2A_SERVER_ERROR } from './types.js';

/** Minimal JSON-RPC response envelope (structural; the SDK type is not exported). */
interface RpcEnvelope {
  jsonrpc: string;
  id?: string | number | null;
  result?: unknown;
  error?: { code: number; message: string; data?: unknown };
}

function isAsyncGenerator(value: unknown): value is AsyncGenerator<RpcEnvelope, void, undefined> {
  return (
    typeof value === 'object' &&
    value !== null &&
    typeof (value as Record<string, unknown>)['next'] === 'function' &&
    typeof (value as Record<string, unknown>)['return'] === 'function'
  );
}

/**
 * Framework-free HTTP bridge for the inbound A2A endpoint (real local HTTP;
 * the app mounts this listener, tests create one on 127.0.0.1). Routes:
 *
 *   GET  /a2a/:agentKey/card.json   — projected AgentCard (auth-gated)
 *   POST /a2a/:agentKey/jsonrpc     — JSON-RPC over the official SDK handler
 *
 * Transport-level rules enforced here, BEFORE the JSON-RPC handler runs:
 * authentication (401), coarse per-method authorization (403), A2A-Version
 * gate (only 1.0 when the header is present), body size cap, and
 * application/json + SSE response shapes the official SDK client expects.
 */

const MAX_BODY_BYTES = 1_024 * 1_024;

export interface A2AHttpBridgeOptions {
  readonly inbound: A2AInboundService;
  readonly authorization: A2AAuthorizationPort;
  /** Allow unauthenticated card reads (default false: fail closed). */
  readonly allowAnonymousCard?: boolean;
}

interface Envelope {
  jsonrpc: '2.0';
  id: string | number | null;
  error: { code: number; message: string };
}

function errorEnvelope(id: string | number | null, code: number, message: string): Envelope {
  return { jsonrpc: '2.0', id, error: { code, message } };
}

function sendJson(res: ServerResponse, status: number, body: unknown): void {
  const payload = JSON.stringify(body);
  res.writeHead(status, {
    'Content-Type': 'application/json',
    'Content-Length': Buffer.byteLength(payload)
  });
  res.end(payload);
}

async function readBody(req: IncomingMessage, cap: number): Promise<string | null> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    size += (chunk as Buffer).length;
    if (size > cap) return null;
    chunks.push(chunk as Buffer);
  }
  return Buffer.concat(chunks).toString('utf8');
}

/** Request id of a JSON-RPC body, when already parsed (echoed in error envelopes). */
function requestIdOf(body: unknown): string | number | null {
  if (typeof body !== 'object' || body === null) return null;
  const id = (body as Record<string, unknown>)['id'];
  return typeof id === 'string' || typeof id === 'number' ? id : null;
}

const SUBMIT_METHODS = new Set(['SendMessage', 'SendStreamingMessage']);
const TASK_METHODS = new Set(['GetTask', 'ListTasks', 'CancelTask', 'SubscribeToTask']);

export function createA2AHttpHandler(
  options: A2AHttpBridgeOptions
): (req: IncomingMessage, res: ServerResponse) => void {
  const { inbound, authorization } = options;
  const allowAnonymousCard = options.allowAnonymousCard ?? false;

  const handle = (req: IncomingMessage, res: ServerResponse): void => {
    void (async () => {
      try {
        await dispatch(req, res);
      } catch {
        // Stable public error only: underlying causes (auth/credential/
        // database failures) never leak to the client — the wire, protocol
        // ledger and receipts must not echo internal detail or secrets.
        if (!res.headersSent) sendJson(res, 500, errorEnvelope(null, -32603, 'bridge failure'));
        else res.end();
      }
    })();
  };

  async function dispatch(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const url = new URL(req.url ?? '/', 'http://a2a.local');
    const segments = url.pathname.split('/').filter((s) => s.length > 0);
    const agentKey = segments[1];
    const leaf = segments[2];
    if (segments.length !== 3 || segments[0] !== 'a2a' || !agentKey || !leaf) {
      sendJson(res, 404, errorEnvelope(null, -32601, 'unknown A2A route'));
      return;
    }
    if (req.method !== 'GET' && req.method !== 'POST') {
      sendJson(res, 405, errorEnvelope(null, -32601, 'method not allowed'));
      return;
    }
    if (inbound.isClosed()) {
      sendJson(
        res,
        503,
        errorEnvelope(null, A2A_SERVER_ERROR.ADMISSION_CLOSED, 'admission closed')
      );
      return;
    }

    const headers: Record<string, string | string[] | undefined> = { ...req.headers };
    // Narrow host context captured HERE, at the API boundary: the
    // connecting socket's remote address and the routed request path. Proxy
    // headers are never consulted — an arbitrary client can send any
    // X-Forwarded-For it likes; only the socket (or a trusted proxy layer
    // producing an address at ITS boundary) is an address fact.
    const host = {
      remoteAddress: req.socket?.remoteAddress ?? null,
      endpoint: url.pathname
    };
    const principal = await authorization.authenticate({ headers, host });
    if (principal !== null && !isA2ATransportPrincipal(principal)) {
      // The port answered with something that is not a valid principal — a
      // port bug, not a client failure. Fail closed with the stable public
      // error (never echo the malformed value).
      sendJson(res, 500, errorEnvelope(null, -32603, 'bridge failure'));
      return;
    }

    if (req.method === 'GET') {
      if (leaf !== 'card.json') {
        sendJson(res, 404, errorEnvelope(null, -32601, 'unknown A2A route'));
        return;
      }
      if (!principal && !allowAnonymousCard) {
        sendJson(
          res,
          401,
          errorEnvelope(null, A2A_SERVER_ERROR.AUTH_REQUIRED, 'authentication required')
        );
        return;
      }
      if (inbound.isClosed()) {
        sendJson(
          res,
          503,
          errorEnvelope(null, A2A_SERVER_ERROR.ADMISSION_CLOSED, 'admission closed')
        );
        return;
      }
      const card = await inbound.track(inbound.cardFor(agentKey, principal));
      if (!card.ok) {
        const status = card.reason === 'forbidden' ? 403 : 404;
        sendJson(
          res,
          status,
          errorEnvelope(
            null,
            card.reason === 'forbidden' ? A2A_SERVER_ERROR.FORBIDDEN : -32601,
            card.reason === 'forbidden' ? 'card read forbidden' : 'unknown agent'
          )
        );
        return;
      }
      sendJson(res, 200, AgentCard.toJSON(card.card));
      return;
    }

    if (leaf !== 'jsonrpc') {
      sendJson(res, 404, errorEnvelope(null, -32601, 'unknown A2A route'));
      return;
    }
    if (!principal) {
      sendJson(
        res,
        401,
        errorEnvelope(null, A2A_SERVER_ERROR.AUTH_REQUIRED, 'authentication required')
      );
      return;
    }

    const bodyText = await readBody(req, MAX_BODY_BYTES);
    if (bodyText === null) {
      sendJson(res, 413, errorEnvelope(null, -32600, 'request body exceeds 1 MiB'));
      return;
    }
    let body: unknown;
    try {
      body = JSON.parse(bodyText);
    } catch {
      sendJson(res, 400, errorEnvelope(null, -32700, 'request body is not valid JSON'));
      return;
    }
    const rpcId = requestIdOf(body);
    const method =
      typeof body === 'object' && body !== null
        ? (body as Record<string, unknown>)['method']
        : undefined;
    const methodName = typeof method === 'string' ? method : '';

    const version = req.headers[A2A_VERSION_HEADER.toLowerCase()];
    if (version !== undefined && version !== '1.0') {
      sendJson(
        res,
        400,
        errorEnvelope(rpcId, -32009, `A2A protocol version ${version} not supported (only 1.0)`)
      );
      return;
    }

    // Coarse per-method authorization BEFORE dispatch. Task-scoped checks
    // (cross-tenant/subject get/cancel) stay inside the handler. Denials
    // answer with a stable public message only — the port's own message text
    // (which may embed policy internals or secrets) is never echoed.
    if (SUBMIT_METHODS.has(methodName)) {
      const decision = await authorization.authorize(principal, {
        kind: 'submit',
        agentKey
      });
      if (!decision.allowed) {
        sendJson(res, 403, errorEnvelope(rpcId, A2A_SERVER_ERROR.FORBIDDEN, 'request forbidden'));
        return;
      }
    } else if (TASK_METHODS.has(methodName)) {
      const decision = await authorization.authorize(principal, {
        kind: 'list-tasks',
        agentKey
      });
      if (!decision.allowed) {
        sendJson(res, 403, errorEnvelope(rpcId, A2A_SERVER_ERROR.FORBIDDEN, 'request forbidden'));
        return;
      }
    }

    const cachedAgent = SUBMIT_METHODS.has(methodName) ? null : inbound.agentOf(agentKey);
    const transport = inbound.transportHandlerFor(
      agentKey,
      cachedAgent ?? (await inbound.findLiveAgent(agentKey, principal))
    );
    if (!transport) {
      sendJson(
        res,
        404,
        errorEnvelope(rpcId, A2A_SERVER_ERROR.AGENT_NOT_PUBLISHED, 'agent is not published')
      );
      return;
    }

    const context = new ServerCallContext({
      ...(version !== undefined ? { requestedVersion: version } : {}),
      state: new Map<string, unknown>([
        [STATE_HEADERS_KEY, headers],
        [A2A_PRINCIPAL_STATE_KEY, principal]
      ])
    });

    if (inbound.isClosed()) {
      sendJson(
        res,
        503,
        errorEnvelope(rpcId, A2A_SERVER_ERROR.ADMISSION_CLOSED, 'admission closed')
      );
      return;
    }

    await inbound.track(
      (async () => {
        const settled = await transport.handle(bodyText, context);
        if (isAsyncGenerator(settled)) {
          // The WHOLE owned stream lifecycle — handle resolution, pump loop,
          // every write, and the generator's cooperative return — stays under
          // one tracked entry so close() cannot resolve in the handoff gap.
          await streamSse(res, settled, inbound.abortSignal());
          return;
        }
        sendJson(res, 200, settled);
      })()
    );
  }

  return handle;
}

/** Upper bound on waiting for a slow consumer's socket to drain (backpressure). */
export const SSE_DRAIN_TIMEOUT_MS = 10_000;

/**
 * Structural subset of ServerResponse the SSE writer depends on — kept
 * interface-shaped so the backpressure contract is unit-testable with a
 * plain event-emitter double (no socket needed).
 */
export interface SseWriteTarget {
  write(chunk: string): boolean;
  on(event: 'drain' | 'close', listener: () => void): unknown;
  off(event: 'drain' | 'close', listener: () => void): unknown;
}

/**
 * Writes one SSE frame, honoring backpressure with a BOUNDED wait: when the
 * socket buffer is full, wait for 'drain' — but never indefinitely. Returns
 * false when the consumer is gone or the wait exceeded the bound (the frame
 * may have been buffered or dropped; the caller stops either way).
 */
export function writeSseFrame(res: SseWriteTarget, frame: string): Promise<boolean> {
  if (res.write(frame)) return Promise.resolve(true);
  return new Promise<boolean>((resolve) => {
    const finish = (value: boolean): void => {
      clearTimeout(timer);
      res.off('drain', onDrain);
      res.off('close', onClose);
      resolve(value);
    };
    const onDrain = (): void => finish(true);
    const onClose = (): void => finish(false);
    const timer = setTimeout(() => finish(false), SSE_DRAIN_TIMEOUT_MS);
    res.on('drain', onDrain);
    res.on('close', onClose);
  });
}

/**
 * Terminates the owned HTTP response on every non-normal stream exit. The
 * owned connection must not linger after the stream stops pumping: a slow
 * consumer past the drain bound, or a consumer that already left, gets the
 * socket destroyed (buffered bytes are unflushable anyway); a service close
 * with the consumer still attached gets a clean END so the client's stream
 * terminates instead of hanging. Without this the generator returns but the
 * response stays half-open.
 */
function terminateSseResponse(res: ServerResponse, mode: 'destroy' | 'end'): void {
  if (mode === 'destroy') res.destroy();
  else res.end();
}

function raceNextOrHeartbeat<T>(
  pending: Promise<IteratorResult<T, void>>,
  ms: number,
  signal: AbortSignal
): Promise<IteratorResult<T, void> | null> {
  if (signal.aborted) return Promise.resolve(null);
  return new Promise<IteratorResult<T, void> | null>((resolve, reject) => {
    let settled = false;
    const cleanup = (): void => {
      clearTimeout(timer);
      signal.removeEventListener('abort', onAbort);
    };
    const onAbort = (): void => {
      if (settled) return;
      settled = true;
      cleanup();
      resolve(null);
    };
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      cleanup();
      resolve(null);
    }, ms);
    signal.addEventListener('abort', onAbort, { once: true });
    pending.then(
      (result) => {
        if (settled) return;
        settled = true;
        cleanup();
        resolve(result);
      },
      (error: unknown) => {
        if (settled) return;
        settled = true;
        cleanup();
        reject(error);
      }
    );
  });
}

async function streamSse(
  res: ServerResponse,
  events: AsyncGenerator<RpcEnvelope, void, undefined>,
  signal: AbortSignal
): Promise<void> {
  let open = !res.destroyed && !res.writableEnded;
  const onClose = (): void => {
    open = false;
  };
  res.on('close', onClose);
  try {
    if (!open) {
      terminateSseResponse(res, 'destroy');
      return;
    }
    res.writeHead(200, SSE_HEADERS);
    // EXACTLY ONE pull is outstanding at any moment, held ACROSS heartbeat
    // ticks: creating a new next() after a timeout would queue a second pull
    // while the first is still pending, and the event the abandoned pull
    // receives would be silently discarded — event loss. The heartbeat only
    // re-checks consumer/abort state; it never touches the pull.
    let pending = events.next();
    pending.catch(() => undefined);
    for (;;) {
      const next = await raceNextOrHeartbeat(pending, 50, signal);
      if (next === null) {
        if (!open) return terminateSseResponse(res, 'destroy'); // consumer gone
        if (signal.aborted) return terminateSseResponse(res, 'end'); // closing
        continue; // SAME pending stays outstanding
      }
      if (next.done) break;
      if (!open) return terminateSseResponse(res, 'destroy'); // consumer gone: stop observing (run keeps going)
      const flushed = await writeSseFrame(res, formatSSEEvent(next.value));
      if (!flushed) {
        // Bounded backpressure exceeded or socket closed: stop producing AND
        // terminate the owned connection — returning alone left it half-open.
        return terminateSseResponse(res, 'destroy');
      }
      pending = events.next(); // pull again only AFTER the event was consumed
      pending.catch(() => undefined);
    }
    res.end();
  } catch {
    if (open) {
      // Same sanitization rule as the non-streaming bridge failure: no
      // internal detail, no secrets, a stable public error only.
      res.write(
        `event: error\ndata: ${JSON.stringify({
          code: -32603,
          message: 'stream failed'
        })}\n\n`
      );
    }
    // Every exit terminates the response — including this one (generator
    // failure): the client stream must end, never hang.
    terminateSseResponse(res, open ? 'end' : 'destroy');
  } finally {
    res.off('close', onClose);
    // Ensure the generator's finally blocks run even when the consumer left.
    // This is part of the tracked lifecycle: close() waits for it.
    await events.return(undefined).catch(() => undefined);
  }
}
