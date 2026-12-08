import { lookup } from 'node:dns/promises';
import { ProxyAgent } from 'proxy-agent';
import type { LookupAddress } from 'node:dns';
import { BlockList, isIP } from 'node:net';
import { request as httpRequest } from 'node:http';
import { request as httpsRequest } from 'node:https';
import { Readable } from 'node:stream';
import { ProviderHttpError } from '@keeco/model-adapters';
import { readProviderMedia } from './media-read.js';

const fetchPublic = createModelProviderFetch({ allowPrivate: false });

export function readPublicProviderOutput(url: string, limit: number, signal?: AbortSignal) {
  const target = new URL(url);
  if (target.protocol !== 'https:')
    throw new ProviderHttpError('provider_invalid_response', 502, 'Invalid provider output URL');
  return readProviderMedia(fetchPublic, target.href, limit, signal);
}

const privateAddresses = new BlockList();
for (const [address, prefix] of [
  ['10.0.0.0', 8],
  ['127.0.0.0', 8],
  ['172.16.0.0', 12],
  ['192.168.0.0', 16],
  ['100.64.0.0', 10]
] as const)
  privateAddresses.addSubnet(address, prefix, 'ipv4');
privateAddresses.addSubnet('fc00::', 7, 'ipv6');
privateAddresses.addAddress('::1', 'ipv6');
const neverAllowed = new BlockList();
for (const [address, prefix] of [
  ['0.0.0.0', 8],
  ['169.254.0.0', 16],
  ['192.0.0.0', 24],
  ['192.0.2.0', 24],
  ['198.18.0.0', 15],
  ['198.51.100.0', 24],
  ['203.0.113.0', 24],
  ['224.0.0.0', 3]
] as const)
  neverAllowed.addSubnet(address, prefix, 'ipv4');
neverAllowed.addSubnet('fe80::', 10, 'ipv6');
neverAllowed.addSubnet('ff00::', 8, 'ipv6');
neverAllowed.addSubnet('2001:db8::', 32, 'ipv6');
neverAllowed.addAddress('::', 'ipv6');
neverAllowed.addSubnet('2002::', 16, 'ipv6');
neverAllowed.addSubnet('2001::', 32, 'ipv6');
neverAllowed.addAddress('100.100.100.200', 'ipv4');
neverAllowed.addAddress('168.63.129.16', 'ipv4');
neverAllowed.addAddress('fd00:ec2::254', 'ipv6');
const publicV6 = new BlockList();
publicV6.addSubnet('2000::', 3, 'ipv6');
const fail = (): never => {
  throw Object.assign(
    new ProviderHttpError(
      'provider_permission_denied',
      403,
      'Model provider network destination is not allowed'
    ),
    { dispatched: false }
  );
};

export function modelProviderAddressAllowed(address: string, allowPrivate: boolean): boolean {
  const version = isIP(address),
    family = version === 4 ? 'ipv4' : 'ipv6';
  if (!version || neverAllowed.check(address, family)) return false;
  // Block mapped/compatible IPv6 and transition prefixes rather than permitting an alternate route to metadata.
  if (version === 6 && !publicV6.check(address, 'ipv6') && !privateAddresses.check(address, 'ipv6'))
    return false;
  return !privateAddresses.check(address, family) || allowPrivate;
}

/** A proxy origin must be a credential-free HTTP(S) origin; anything else is refused
 * rather than silently downgraded to a direct connection. */
function validProxyUrl(value: string): boolean {
  const proxy = URL.parse(value);
  return (
    !!proxy &&
    ['http:', 'https:'].includes(proxy.protocol) &&
    !proxy.username &&
    !proxy.password &&
    !proxy.hash &&
    !proxy.search &&
    proxy.pathname === '/'
  );
}

function splitHostPort(entry: string): { host: string; port?: string } {
  if (entry.startsWith('[')) {
    const close = entry.indexOf(']');
    if (close !== -1) {
      const rest = entry.slice(close + 1);
      const host = entry.slice(1, close);
      return rest.startsWith(':') ? { host, port: rest.slice(1) } : { host };
    }
  }
  const colon = entry.indexOf(':');
  if (colon !== -1 && entry.indexOf(':', colon + 1) === -1)
    return { host: entry.slice(0, colon), port: entry.slice(colon + 1) };
  return { host: entry };
}

/** Standard `no_proxy` matching: suffix rules, `*`, optional port, IPv6 literals. */
function bypassesProxy(noProxy: string, url: URL): boolean {
  const host = url.hostname
    .replace(/^\[|\]$/g, '')
    .replace(/\.$/, '')
    .toLowerCase();
  const port = url.port !== '' ? url.port : url.protocol === 'https:' ? '443' : '80';
  for (const raw of noProxy.split(/[,\s]+/)) {
    const entry = raw.trim().toLowerCase();
    if (entry === '') continue;
    if (entry === '*') return true;
    const split = splitHostPort(entry);
    if (split.port !== undefined && split.port !== port) continue;
    const candidate = split.host.replace(/^\*?\./, '').replace(/\.$/, '');
    if (candidate === '') continue;
    if (host === candidate || host.endsWith(`.${candidate}`)) return true;
  }
  return false;
}

/**
 * Resolve a configured outbound proxy for a trusted personal host that has no
 * desktop proxy channel. The caller supplies validated deployment configuration
 * — never ambient environment — so portable/Web hosts keep their fail-closed
 * direct behavior. Returns the validated credential-free HTTP(S) proxy origin,
 * or null for a direct/bypassed request.
 */
export function configuredProxyForUrl(
  target: string,
  options: { proxyUrl?: string | null; noProxy?: string | null }
): string | null {
  let url: URL;
  try {
    url = new URL(target);
  } catch {
    return null;
  }
  if (url.protocol !== 'https:' && url.protocol !== 'http:') return null;
  if (options.noProxy && bypassesProxy(options.noProxy, url)) return null;
  const candidate = options.proxyUrl?.trim();
  return candidate && validProxyUrl(candidate) ? candidate : null;
}

/** Direct requests pin validated DNS. A personal desktop may explicitly delegate public
 * HTTPS DNS to its trusted OS proxy; no ambient proxy, redirect or global fetch patch. */
export function createModelProviderFetch(options: {
  allowPrivate: boolean;
  resolve?: typeof lookup;
  /** Trusted desktop host capability only, never request or provider configuration. */
  systemProxy?: (url: string) => Promise<string | null>;
  /** Trusted personal host fallback used only when no desktop proxy channel exists.
   * The caller derives it from validated configuration; portable/Web hosts omit
   * it, so ambient proxy variables never reach them. */
  fallbackProxy?: (url: string) => string | null;
}): typeof fetch {
  return async (input, init) => {
    const request = new Request(input, init);
    const url = new URL(request.url);
    const hostname = url.hostname.replace(/^\[|\]$/g, '');
    if (
      !['http:', 'https:'].includes(url.protocol) ||
      url.username ||
      url.password ||
      url.hash ||
      /(?:^|\.)metadata(?:\.|$)/i.test(hostname)
    )
      return fail();
    request.signal.throwIfAborted();
    const publicHostname =
      !isIP(hostname) &&
      hostname.includes('.') &&
      !/(?:^localhost$|\.(?:localhost|local|internal|intranet|corp))\.?$/i.test(hostname);
    let proxyUrl: string | null = null;
    if (options.allowPrivate && url.protocol === 'https:' && publicHostname) {
      if (options.systemProxy) {
        proxyUrl = await new Promise<string | null>((resolve, reject) => {
          const aborted = () => reject(request.signal.reason);
          request.signal.addEventListener('abort', aborted, { once: true });
          Promise.resolve()
            .then(() => {
              request.signal.throwIfAborted();
              return options.systemProxy!(url.href);
            })
            .then(resolve, reject)
            .finally(() => request.signal.removeEventListener('abort', aborted));
        });
        request.signal.throwIfAborted();
        if (proxyUrl && !validProxyUrl(proxyUrl)) return fail();
      } else if (options.fallbackProxy) {
        // No desktop proxy channel (headless/CLI/container personal host):
        // honor the operator's configured proxy instead of failing direct.
        // The resolver already validates and applies the bypass rules.
        proxyUrl = options.fallbackProxy(url.href);
        request.signal.throwIfAborted();
      }
    }
    const addresses = proxyUrl
      ? []
      : isIP(hostname)
        ? [{ address: hostname, family: isIP(hostname) }]
        : await new Promise<LookupAddress[]>((resolve, reject) => {
            const aborted = () => reject(request.signal.reason);
            request.signal.addEventListener('abort', aborted, { once: true });
            (options.resolve ?? lookup)(hostname, { all: true, verbatim: true })
              .then(resolve, reject)
              .finally(() => request.signal.removeEventListener('abort', aborted));
          });
    request.signal.throwIfAborted();
    if (
      (!proxyUrl && !addresses.length) ||
      addresses.length > 64 ||
      addresses.some((item) => !modelProviderAddressAllowed(item.address, options.allowPrivate))
    )
      return fail();
    const selected = addresses[0];
    if (
      url.protocol === 'http:' &&
      (!options.allowPrivate ||
        !selected ||
        !privateAddresses.check(selected.address, selected.family === 4 ? 'ipv4' : 'ipv6'))
    )
      return fail();
    const headers = Object.fromEntries(request.headers);
    headers['accept-encoding'] = 'identity';
    delete headers['host'];
    delete headers['proxy-authorization'];
    const proxyAgent = proxyUrl
      ? new ProxyAgent({ getProxyForUrl: () => proxyUrl!, keepAlive: true })
      : undefined;
    return new Promise<Response>((resolve, reject) => {
      const client = (url.protocol === 'https:' ? httpsRequest : httpRequest)(
        url,
        {
          method: request.method,
          headers,
          agent: proxyAgent ?? false,
          signal: request.signal,
          lookup: (_name, lookupOptions, callback) => {
            if (!selected) return callback(new Error('provider_dns_not_pinned'), '', 4);
            if (lookupOptions.all)
              callback(null, [{ address: selected.address, family: selected.family }]);
            else callback(null, selected.address, selected.family);
          }
        },
        (response) => {
          response.once('close', () => proxyAgent?.destroy());
          const responseHeaders = new Headers();
          for (const [key, value] of Object.entries(response.headers)) {
            if (Array.isArray(value)) value.forEach((item) => responseHeaders.append(key, item));
            else if (value !== undefined) responseHeaders.set(key, value);
          }
          if (
            response.headers['content-encoding'] &&
            response.headers['content-encoding'] !== 'identity'
          ) {
            response.destroy();
            reject(
              new ProviderHttpError(
                'provider_invalid_response',
                502,
                'Unsupported model response encoding'
              )
            );
            return;
          }
          const status = response.statusCode ?? 502;
          if ([204, 205, 304].includes(status)) {
            response.resume();
            resolve(new Response(null, { status, headers: responseHeaders }));
          } else
            resolve(
              new Response(Readable.toWeb(response) as ReadableStream<Uint8Array>, {
                status,
                headers: responseHeaders
              })
            );
        }
      );
      client.on('error', () => {
        proxyAgent?.destroy();
        reject(new ProviderHttpError('provider_unreachable', 502, 'Model provider request failed'));
      });
      if (!request.body) client.end();
      else {
        const source = Readable.fromWeb(
          request.body as import('node:stream/web').ReadableStream<Uint8Array>
        );
        let bytes = 0;
        source.on('data', (chunk: Buffer) => {
          bytes += chunk.length;
          if (bytes > 128 * 1024 * 1024) source.destroy(new Error('body_too_large'));
        });
        source.on('error', () => client.destroy(new Error('Model request body interrupted')));
        client.once('close', () => source.destroy());
        source.pipe(client);
      }
    });
  };
}
