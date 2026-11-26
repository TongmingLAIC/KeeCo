import { hostNetworkRoute, type HostNetworkResolver } from '@keeco/contracts';
import { HttpsProxyAgent } from 'https-proxy-agent';
import { lookup } from 'node:dns/promises';
import { request as httpsRequest } from 'node:https';
import type { ClientRequest } from 'node:http';
import { httpServiceAudience, resolvePublicAddress } from './http-request.js';
import type { EgressTransport } from './registry.js';

export interface PublicHttpsTransportOptions {
  readonly resolveAddresses?: (hostname: string) => Promise<{ address: string }[]>;
  /** Only the desktop host can delegate DNS for these fixed provider origins to its OS proxy. */
  readonly systemProxy?: {
    readonly origins: readonly string[];
    readonly resolve: HostNetworkResolver;
  };
  readonly maxRequestBytes?: number;
  readonly maxResponseBytes?: number;
  readonly timeoutMs?: number;
}

/** Host-owned HTTPS transport: DNS and bounded body preparation precede final authorization. */
export function createPublicHttpsTransport(
  options: PublicHttpsTransportOptions = {}
): EgressTransport {
  const requestLimit = options.maxRequestBytes ?? 2 * 1024 * 1024;
  const responseLimit = options.maxResponseBytes ?? 2 * 1024 * 1024;
  const timeoutMs = options.timeoutMs ?? 20_000;
  for (const limit of [requestLimit, responseLimit, timeoutMs])
    if (!Number.isSafeInteger(limit) || limit <= 0)
      throw new Error('invalid_https_transport_limit');
  return {
    async prepare(request) {
      httpServiceAudience(request.url);
      const target = new URL(request.url);
      const signal = AbortSignal.any([request.signal, AbortSignal.timeout(timeoutMs)]);
      const body = await readRequestBody(request.clone(), requestLimit, signal);
      const proxy = options.systemProxy;
      const proxyUrl = proxy?.origins.includes(target.origin)
        ? hostNetworkRoute.parse(await abortable(() => proxy.resolve(target.href), signal)).proxyUrl
        : null;
      const address = proxyUrl
        ? target.hostname
        : await abortable(
            () =>
              resolvePublicAddress(
                target.hostname,
                options.resolveAddresses ??
                  ((hostname) => lookup(hostname, { all: true, verbatim: true }))
              ),
            signal
          );
      signal.throwIfAborted();
      let used = false;
      return {
        send(authorized) {
          // A prepared socket target/body cannot become a reusable capability or change destination.
          if (used || authorized.url !== request.url || authorized.method !== request.method)
            return Promise.reject(new Error('https_prepared_request_mismatch'));
          used = true;
          const liveSignal = AbortSignal.any([signal, authorized.signal]);
          return new Promise<Response>((resolve, reject) => {
            let outgoing: ClientRequest | undefined;
            let settled = false;
            const onAbort = () => fail(new Error('https_request_cancelled'));
            const fail = (error: unknown) => {
              if (settled) return;
              settled = true;
              liveSignal.removeEventListener('abort', onAbort);
              outgoing?.destroy();
              reject(error);
            };
            if (liveSignal.aborted) {
              onAbort();
              return;
            }
            liveSignal.addEventListener('abort', onAbort, { once: true });
            try {
              const headers = Object.fromEntries(authorized.headers);
              headers['host'] = target.host;
              headers['connection'] = 'close';
              delete headers['transfer-encoding'];
              delete headers['content-length'];
              if (body !== null) headers['content-length'] = String(body.byteLength);
              outgoing = httpsRequest(
                {
                  hostname: address,
                  servername: target.hostname,
                  rejectUnauthorized: true,
                  agent: proxyUrl ? new HttpsProxyAgent(proxyUrl, { signal: liveSignal }) : false,
                  port: Number(target.port || 443),
                  path: `${target.pathname}${target.search}`,
                  method: authorized.method,
                  headers
                },
                (incoming) => {
                  void (async () => {
                    const chunks: Buffer[] = [];
                    let total = 0;
                    for await (const chunk of incoming) {
                      liveSignal.throwIfAborted();
                      const bytes = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
                      total += bytes.byteLength;
                      if (total > responseLimit) throw new Error('https_response_too_large');
                      chunks.push(bytes);
                    }
                    liveSignal.throwIfAborted();
                    if (!incoming.complete) throw new Error('https_response_incomplete');
                    const status = incoming.statusCode ?? 0;
                    const responseHeaders = new Headers();
                    for (let i = 0; i < incoming.rawHeaders.length; i += 2)
                      responseHeaders.append(incoming.rawHeaders[i]!, incoming.rawHeaders[i + 1]!);
                    const response = new Response(
                      authorized.method === 'HEAD' || [204, 205, 304].includes(status)
                        ? null
                        : Buffer.concat(chunks),
                      { status, headers: responseHeaders }
                    );
                    if (settled) return;
                    settled = true;
                    liveSignal.removeEventListener('abort', onAbort);
                    resolve(response);
                  })().catch((error: unknown) => {
                    incoming.destroy();
                    fail(error);
                  });
                }
              );
              outgoing.once('error', fail);
              // All asynchronous preparation is finished: this is the actual send boundary.
              outgoing.end(body ?? undefined);
            } catch (error) {
              fail(error);
            }
          });
        }
      };
    }
  };
}

async function readRequestBody(
  request: Request,
  limit: number,
  signal: AbortSignal
): Promise<Buffer | null> {
  if (!request.body) return null;
  const reader = request.body.getReader();
  const chunks: Buffer[] = [];
  let size = 0;
  try {
    for (;;) {
      const next = await abortable(() => reader.read(), signal);
      if (next.done) return Buffer.concat(chunks);
      size += next.value.byteLength;
      if (size > limit) throw new Error('https_request_too_large');
      chunks.push(Buffer.from(next.value));
    }
  } finally {
    // A cloned/teed stream's cancel promise may wait for its sibling, which we do not own.
    void reader.cancel().catch(() => undefined);
    reader.releaseLock();
  }
}

async function abortable<T>(work: () => Promise<T>, signal: AbortSignal): Promise<T> {
  signal.throwIfAborted();
  let stop: (() => void) | undefined;
  try {
    return await Promise.race([
      Promise.resolve().then(() => {
        signal.throwIfAborted();
        return work();
      }),
      new Promise<never>((_, reject) => {
        const abort = () => reject(signal.reason);
        signal.addEventListener('abort', abort, { once: true });
        stop = () => signal.removeEventListener('abort', abort);
      })
    ]);
  } finally {
    stop?.();
  }
}
