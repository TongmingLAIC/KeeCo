import { lookup } from 'node:dns/promises';
import type { LookupAddress } from 'node:dns';
import { BlockList, isIP } from 'node:net';
import { request as httpRequest } from 'node:http';
import { request as httpsRequest } from 'node:https';
import { Readable } from 'node:stream';
import { normalizedProviderEndpoint } from '@keeco/contracts/provider-endpoint';
import { ProviderHttpError } from '@keeco/model-adapters';
import type { ModelCatalogStore } from './catalog/port.js';
import type { ModelProviderTransportOptions, ProviderRecord } from './catalog/types.js';
import { readProviderMedia } from './media-read.js';
import { ProviderConnections } from './provider-connections.js';
import { providerTransports, type ProviderScope } from './provider-scope.js';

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
/** Connection failures that waiting can clear, unlike a rejected certificate. */
const networkErrors: ReadonlySet<string> = new Set([
  'EADDRNOTAVAIL',
  'EAI_AGAIN',
  'ECONNABORTED',
  'ECONNREFUSED',
  'ECONNRESET',
  'EHOSTDOWN',
  'EHOSTUNREACH',
  'ENETDOWN',
  'ENETUNREACH',
  'ENOTFOUND',
  'EPIPE',
  'ETIMEDOUT'
]);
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

interface PrivateProviderGrant {
  readonly tenantId: string;
  readonly providerId: string;
  readonly baseUrl: string;
  readonly addresses?: readonly string[] | undefined;
}

export function createWebModelProviderTransport(
  store: Pick<ModelCatalogStore, 'getProvider'> | null,
  privateProviders: readonly PrivateProviderGrant[] = [],
  fetchImpl: typeof fetch = fetchPublic
): ModelProviderTransportOptions {
  if (!store || privateProviders.length === 0) return { fetchImpl };
  const grants = new Map<string, { baseUrl: string; origin: string; addresses: BlockList }>();
  for (const grant of privateProviders) {
    const baseUrl = normalizedProviderEndpoint(grant.baseUrl);
    if (!baseUrl) throw new Error('Invalid private model provider base URL');
    const url = new URL(baseUrl);
    if (!['http:', 'https:'].includes(url.protocol))
      throw new Error('Invalid private model provider base URL');
    const hostname = url.hostname.replace(/^\[|\]$/g, '');
    const addresses = new BlockList();
    const allowed = grant.addresses ?? [hostname];
    if (allowed.length === 0) throw new Error('A private model provider requires an IP address');
    for (const address of allowed) {
      const family = isIP(address) === 4 ? 'ipv4' : 'ipv6';
      if (!modelProviderAddressAllowed(address, true) || !privateAddresses.check(address, family))
        throw new Error('Private model provider addresses must be permitted private IPs');
      addresses.addAddress(address, family);
    }
    const key = `${grant.tenantId}/${grant.providerId}`;
    if (grants.has(key)) throw new Error('Duplicate private model provider grant');
    grants.set(key, { baseUrl, origin: url.origin, addresses });
  }
  return {
    fetchImpl,
    fetchForProvider(provider: ProviderRecord) {
      const grant = grants.get(`${provider.tenantId}/${provider.id}`);
      if (
        !grant ||
        provider.ownerUserId !== null ||
        provider.status !== 'active' ||
        normalizedProviderEndpoint(provider.baseUrl) !== grant.baseUrl
      )
        return undefined;
      return createModelProviderFetch({
        allowPrivate: true,
        privateTarget: {
          origin: grant.origin,
          addresses: grant.addresses,
          async authorizeConnect() {
            const current = await store
              .getProvider(provider.tenantId, provider.id)
              .catch(() => null);
            if (
              !current ||
              current.id !== provider.id ||
              current.tenantId !== provider.tenantId ||
              current.ownerUserId !== null ||
              current.status !== 'active' ||
              current.baseUrl !== provider.baseUrl ||
              current.credentialRef !== provider.credentialRef
            )
              fail();
          }
        }
      });
    }
  };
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
  reuseModelTransport?: boolean;
  resolve?: typeof lookup;
  privateTarget?: { origin: string; addresses: BlockList; authorizeConnect: () => Promise<void> };
  /** Trusted desktop host capability only, never request or provider configuration. */
  systemProxy?: (url: string) => Promise<string | null>;
  systemProxyGeneration?: () => number;
  /** Trusted personal host fallback used only when no desktop proxy channel exists.
   * The caller derives it from validated configuration; portable/Web hosts omit
   * it, so ambient proxy variables never reach them. */
  fallbackProxy?: (url: string) => string | null;
}) {
  const connections = new ProviderConnections();
  async function send(
    input: Parameters<typeof fetch>[0],
    init?: RequestInit,
    scope?: ProviderScope
  ) {
    const request = new Request(input, init);
    const url = new URL(request.url);
    const hostname = url.hostname.replace(/^\[|\]$/g, '');
    if (
      !['http:', 'https:'].includes(url.protocol) ||
      url.username ||
      url.password ||
      url.hash ||
      (options.privateTarget && url.origin !== options.privateTarget.origin) ||
      /(?:^|\.)metadata(?:\.|$)/i.test(hostname)
    )
      return fail();
    const checkActive = () => {
      if (!request.signal.aborted) return;
      if (!scope) request.signal.throwIfAborted();
      throw Object.assign(new DOMException('Model provider request aborted', 'AbortError'), {
        dispatched: false
      });
    };
    checkActive();
    const beforeConnect = (error: unknown): never => {
      checkActive();
      const failure =
        error instanceof ProviderHttpError
          ? error
          : new ProviderHttpError('provider_unreachable', 502, 'Model provider request failed');
      throw Object.assign(failure, { dispatched: false });
    };
    const waitFor = <T>(work: () => Promise<T>) =>
      new Promise<T>((resolve, reject) => {
        const aborted = () => reject(request.signal.reason);
        request.signal.addEventListener('abort', aborted, { once: true });
        Promise.resolve()
          .then(() => {
            checkActive();
            return work();
          })
          .then(resolve, reject)
          .finally(() => request.signal.removeEventListener('abort', aborted));
      }).catch(beforeConnect);
    const publicHostname =
      !isIP(hostname) &&
      hostname.includes('.') &&
      !/(?:^localhost$|\.(?:localhost|local|internal|intranet|corp))\.?$/i.test(hostname);
    let proxyUrl: string | null = null;
    let generation: number | undefined;
    if (
      options.allowPrivate &&
      !options.privateTarget &&
      url.protocol === 'https:' &&
      publicHostname
    ) {
      if (options.systemProxy) {
        // Control-channel reconnection can invalidate an in-flight route lookup.
        for (let attempt = 0; ; attempt++) {
          generation = options.systemProxyGeneration?.();
          proxyUrl = await waitFor(() => options.systemProxy!(url.href));
          checkActive();
          if (generation === options.systemProxyGeneration?.()) break;
          if (attempt > 0) return fail();
        }
      } else if (options.fallbackProxy) {
        // No desktop proxy channel (headless/CLI/container personal host):
        // honor the operator's configured proxy instead of failing direct.
        // The resolver already validates and applies the bypass rules.
        proxyUrl = options.fallbackProxy(url.href);
        checkActive();
      }
      if (proxyUrl && !validProxyUrl(proxyUrl)) return fail();
    }
    const addresses = proxyUrl
      ? []
      : isIP(hostname)
        ? [{ address: hostname, family: isIP(hostname) }]
        : await waitFor<LookupAddress[]>(() =>
            (options.resolve ?? lookup)(hostname, { all: true, verbatim: true })
          );
    checkActive();
    if (
      (!proxyUrl && !addresses.length) ||
      addresses.length > 64 ||
      addresses.some(
        ({ address, family }) =>
          !modelProviderAddressAllowed(address, options.allowPrivate) ||
          (options.privateTarget &&
            !options.privateTarget.addresses.check(address, family === 4 ? 'ipv4' : 'ipv6'))
      )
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
    if (options.privateTarget) {
      await waitFor(() => options.privateTarget!.authorizeConnect());
      checkActive();
    }
    if (scope && !isIP(hostname)) {
      // DNS and desktop proxy resolution can outlive a grant or credential.
      const authorized = await waitFor(() => scope.revalidate().catch(() => false));
      checkActive();
      if (
        !authorized ||
        (generation !== undefined && generation !== options.systemProxyGeneration?.())
      )
        return fail();
    }
    const headers = Object.fromEntries(request.headers);
    headers['accept-encoding'] = 'identity';
    delete headers['host'];
    delete headers['proxy-authorization'];
    return new Promise<Response>((resolve, reject) => {
      const lease = connections.acquire(scope, url, proxyUrl, selected, generation);
      let complete = false;
      let client: import('node:http').ClientRequest;
      try {
        client = (url.protocol === 'https:' ? httpsRequest : httpRequest)(
          url,
          {
            method: request.method,
            headers,
            agent: lease.agent,
            signal: request.signal,
            lookup: (_name, lookupOptions, callback) => {
              if (!selected) return callback(new Error('provider_dns_not_pinned'), '', 4);
              if (lookupOptions.all)
                callback(null, [{ address: selected.address, family: selected.family }]);
              else callback(null, selected.address, selected.family);
            }
          },
          (response) => {
            response.once('end', () => {
              complete = response.complete;
            });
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
      } catch (error) {
        lease.release(false);
        return beforeConnect(error);
      }
      // Nothing is written until a direct connection opens or a proxy grants its tunnel.
      let connected = false;
      client.once('socket', (socket) => {
        if (client.reusedSocket || !socket.connecting) connected = true;
        else
          socket.once(url.protocol === 'https:' ? 'secureConnect' : 'connect', () => {
            connected = true;
          });
      });
      client.once('proxyConnect', ({ statusCode }: { statusCode: number }) => {
        if ([502, 503, 504].includes(statusCode))
          client.destroy(Object.assign(new Error('proxy_tunnel_refused'), { code: 'ENETUNREACH' }));
      });
      client.once('close', () => lease.release(complete));
      client.on('error', (error: NodeJS.ErrnoException) => {
        complete = false;
        const offline = request.signal.aborted || networkErrors.has(error.code ?? '');
        reject(
          Object.assign(
            new ProviderHttpError(
              'provider_unreachable',
              502,
              'Model provider request failed',
              undefined,
              connected || offline ? undefined : false
            ),
            connected ? {} : { dispatched: false }
          )
        );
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
  }
  const transport =
    (scope?: ProviderScope): typeof fetch =>
    (input, init) =>
      send(input, init, scope);
  const fetchImpl = Object.assign(transport(), { close: () => connections.close() });
  if (options.reuseModelTransport && options.allowPrivate && !options.privateTarget)
    providerTransports.set(fetchImpl, transport);
  return fetchImpl;
}
