import type { ExternalModelAccess } from '../../libraries/external-protocol.js';
export type { ExternalModelAccess } from '../../libraries/external-protocol.js';
import { createServer } from 'node:http';
import { randomBytes, timingSafeEqual } from 'node:crypto';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';

/** Resolved by the trusted model authority, never supplied by a peer or browser. */
export const EXTERNAL_MODEL_ALIAS = 'keeco-model';

/** One run, one model, short-lived bearer. Provider credentials never leave the gateway. */
export async function externalModelRelay(
  access: ExternalModelAccess,
  authorize: () => Promise<void>,
  signal: AbortSignal
) {
  const token = randomBytes(32).toString('base64url');
  const stopped = new AbortController();
  const active = AbortSignal.any([signal, stopped.signal]);
  const server = createServer(async (req, res) => {
    const controller = new AbortController();
    const abort = () => {
      if (!res.writableFinished) controller.abort();
    };
    res.once('close', abort);
    try {
      active.throwIfAborted();
      const supplied =
        String(req.headers.authorization ?? '').replace(/^Bearer /, '') ||
        String(req.headers['x-api-key'] ?? '');
      if (
        req.headers.origin ||
        Buffer.byteLength(supplied) !== Buffer.byteLength(token) ||
        !timingSafeEqual(Buffer.from(supplied), Buffer.from(token))
      ) {
        res.writeHead(401).end();
        return;
      }
      await authorize();
      if (req.method === 'GET' && req.url === '/v1/models') {
        res.setHeader('content-type', 'application/json');
        res.end(
          JSON.stringify({
            object: 'list',
            data: [
              {
                id: EXTERNAL_MODEL_ALIAS,
                object: 'model',
                owned_by: 'keeco',
                context_length: access.contextLength,
                max_output_tokens: access.maxOutputTokens
              }
            ]
          })
        );
        return;
      }
      const path = req.url?.split('?')[0];
      const protocol =
        path === '/v1/messages' || path === '/v1/messages/count_tokens'
          ? 'anthropic.messages'
          : path === '/v1/chat/completions'
            ? 'openai.chat'
            : null;
      if (req.method !== 'POST' || protocol !== access.protocol) {
        res.writeHead(404).end();
        return;
      }
      const chunks: Buffer[] = [];
      let size = 0;
      for await (const chunk of req) {
        size += chunk.length;
        if (size > 4 * 1024 * 1024) throw new Error('request_limit');
        chunks.push(Buffer.from(chunk));
      }
      const body = JSON.parse(Buffer.concat(chunks).toString('utf8')) as Record<string, unknown>;
      if (!body || Array.isArray(body) || body.model !== EXTERNAL_MODEL_ALIAS)
        throw new Error('model_scope');
      const headers: Record<string, string> = {};
      for (const key of ['anthropic-version', 'anthropic-beta'])
        if (typeof req.headers[key] === 'string') headers[key] = req.headers[key];
      const result = await access.call({
        protocol,
        operation: path?.endsWith('/count_tokens') ? 'count_tokens' : 'inference',
        body,
        headers,
        signal: AbortSignal.any([active, controller.signal]),
        validateInput: authorize
      });
      res.writeHead(result.status, {
        'content-type': result.headers['content-type'] ?? 'application/json',
        'cache-control': 'no-store'
      });
      await pipeline(
        Readable.from(
          (async function* () {
            const reader = result.body.getReader();
            try {
              for (;;) {
                const item = await reader.read();
                if (item.done) break;
                yield item.value;
              }
            } finally {
              await reader.cancel().catch(() => {});
              reader.releaseLock();
            }
          })()
        ),
        res,
        { signal: active }
      );
    } catch {
      if (!res.headersSent)
        res.writeHead(403, { 'content-type': 'application/json' }).end(
          JSON.stringify({
            error: {
              type: 'permission_error',
              message: 'KeeCo model request denied or unavailable.'
            }
          })
        );
      else res.destroy();
    } finally {
      res.off('close', abort);
    }
  });
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('model_relay_address');
  const close = async () => {
    stopped.abort();
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  };
  return { url: `http://127.0.0.1:${address.port}`, port: address.port, token, access, close };
}
