import { lookup } from 'node:dns/promises';
import { BlockList, isIP } from 'node:net';
import { request as httpsRequest } from 'node:https';
import type { PersonalConnectorDefinition, ConnectorInvokeContext } from './connectors.js';
import { ConnectorInvokeError, personalOperations, requirePersonalGrant } from './connectors.js';

/**
 * Host-internal HTTPS adapter for fixed-service implementations, including
 * repository hosting. The adapter shape also supports legacy connection
 * protocol tests; it is not a shipped provider or a model-facing tool.
 * Service implementations own the endpoint, method and credential binding.
 * Keep this transport out of plugin composition and capability discovery.
 *
 * Transport boundary:
 * - HTTPS only; plaintext http is refused before any DNS lookup;
 * - SSRF guard: the hostname is DNS-resolved first, every resolved address is
 *   checked against the IP blocklist (loopback, private, link-local,
 *   unique-local, IPv4-mapped IPv6, multicast/reserved), and the TLS
 *   connection is dialed ON the resolved address with `servername` pinned to
 *   the real hostname — a rebinding lookup between check and connect cannot
 *   redirect the dial, and certificate verification still targets the
 *   hostname the user authorized;
 * - no redirect following: the authorized endpoint's exact URL or a refusal;
 * - response size cap and wall-clock deadline; §151 cancel destroys the
 *   socket through the abort signal;
 * - the credential is a bearer token in the sealed record; it crosses ONLY
 *   into the Authorization header, never into output, logs, or the receipt.
 *
 * The adapter stays deliberately small: GET/POST with JSON bodies and bearer
 * auth. Richer methods/protocols are future adapter versions, not runtime
 * surface.
 */

export const HTTP_REQUEST_CONNECTOR_ID = 'http-request';

const MAX_URL_LENGTH = 2048;
const MAX_RESPONSE_BYTES = 2 * 1024 * 1024;
const REQUEST_TIMEOUT_MS = 20_000;

interface HttpCredential {
  readonly kind: 'bearer';
  readonly token: string;
  /** Exact service origin consented to, required on every invocation. */
  readonly audience: string;
}

const isHttpCredential = (value: unknown): value is HttpCredential => {
  if (typeof value !== 'object' || value === null) return false;
  const object = value as Record<string, unknown>;
  return (
    object['kind'] === 'bearer' &&
    typeof object['token'] === 'string' &&
    object['token'].length > 0 &&
    typeof object['audience'] === 'string' &&
    object['audience'].length > 0
  );
};

/** Conservative blocklist — deny everything that is not clearly public. */
const blockedAddresses = new BlockList();
for (const [address, prefix] of [
  ['0.0.0.0', 8],
  ['10.0.0.0', 8],
  ['100.64.0.0', 10],
  ['127.0.0.0', 8],
  ['168.63.129.16', 32], // Azure WireServer / IMDS
  ['169.254.0.0', 16],
  ['172.16.0.0', 12],
  ['192.0.0.0', 24],
  ['192.0.2.0', 24],
  ['192.88.99.0', 24], // 6to4 relay anycast (RFC 7526)
  ['192.168.0.0', 16],
  ['198.18.0.0', 15],
  ['198.51.100.0', 24],
  ['203.0.113.0', 24],
  ['224.0.0.0', 3]
] as const)
  blockedAddresses.addSubnet(address, prefix, 'ipv4');
for (const [address, prefix] of [
  ['2001::', 32],
  ['2001:2::', 48],
  ['2001:10::', 28],
  ['2001:20::', 28],
  ['2001:db8::', 32],
  ['2002::', 16],
  ['3fff::', 20] // documentation (RFC 9637)
] as const)
  blockedAddresses.addSubnet(address, prefix, 'ipv6');
const publicV6 = new BlockList();
publicV6.addSubnet('2000::', 3, 'ipv6');
function isBlockedAddress(address: string): boolean {
  const family = isIP(address);
  if (family === 4) return blockedAddresses.check(address, 'ipv4');
  if (family === 6)
    return !publicV6.check(address, 'ipv6') || blockedAddresses.check(address, 'ipv6');
  return true;
}

interface ParsedTarget {
  readonly origin: string;
  readonly path: string;
  readonly hostname: string;
  readonly host: string;
  readonly port: number;
}

function parseTarget(rawUrl: string): ParsedTarget {
  let url: URL;
  try {
    url = new URL(rawUrl);
  } catch {
    throw new ConnectorInvokeError('http_request_invalid_url', 'The service URL is invalid');
  }
  if (url.protocol !== 'https:')
    throw new ConnectorInvokeError(
      'http_request_https_required',
      'only https:// endpoints are callable'
    );
  if (rawUrl.length > MAX_URL_LENGTH)
    throw new ConnectorInvokeError('http_request_invalid_url', 'URL exceeds the length bound');
  if (url.username || url.password)
    throw new ConnectorInvokeError(
      'http_request_invalid_url',
      'credentials do not belong in the URL'
    );
  if (isIP(url.hostname.replace(/^\[|\]$/g, '')) !== 0)
    throw new ConnectorInvokeError(
      'http_request_invalid_url',
      'IP-literal hosts are not callable; use the service hostname'
    );
  return {
    origin: url.origin,
    path: `${url.pathname}${url.search}`,
    hostname: url.hostname,
    host: url.host,
    port: Number(url.port || 443)
  };
}

/** Canonical credential audience, with the same URL boundary as invocation. */
export function httpServiceAudience(url: string): string {
  return parseTarget(url).origin;
}

export async function resolvePublicAddress(
  hostname: string,
  resolve: (hostname: string) => Promise<{ address: string }[]>
): Promise<string> {
  let records: { address: string }[];
  try {
    records = await resolve(hostname);
  } catch {
    throw new ConnectorInvokeError(
      'http_request_dns_failed',
      `hostname ${hostname} did not resolve`
    );
  }
  const blocked = records.filter((record) => isBlockedAddress(record.address));
  if (blocked.length > 0)
    throw new ConnectorInvokeError(
      'http_request_blocked_host',
      `hostname ${hostname} resolves to a non-public address; connector calls refuse it`
    );
  const first = records[0];
  if (!first)
    throw new ConnectorInvokeError(
      'http_request_dns_failed',
      `hostname ${hostname} did not resolve`
    );
  return first.address;
}

export interface HttpRequestConnectorOptions {
  /** Host-composed protocol headers; callers cannot override routing or authorization. */
  protocolHeaders?: Readonly<Record<string, string>>;
  /** Host resolver, injectable for deterministic network-boundary tests. */
  resolveAddresses?: (hostname: string) => Promise<{ address: string }[]>;
  /** Response body cap (default 2 MiB). */
  maxResponseBytes?: number;
  /** Wall-clock bound per request including DNS (default 20s). */
  timeoutMs?: number;
}

export function createHttpRequestConnector(
  options: HttpRequestConnectorOptions = {}
): PersonalConnectorDefinition {
  const maxBytes = options.maxResponseBytes ?? MAX_RESPONSE_BYTES;
  const timeoutMs = options.timeoutMs ?? REQUEST_TIMEOUT_MS;
  return {
    id: HTTP_REQUEST_CONNECTOR_ID,
    provider: HTTP_REQUEST_CONNECTOR_ID,
    version: '1.0.0',

    operations: personalOperations(HTTP_REQUEST_CONNECTOR_ID, [
      {
        id: 'get',
        title: 'GET (authorized)',
        effect: 'none',
        description:
          'GET one HTTPS endpoint of the connected service. Returns {status, headers, json|text} with the response body capped; redirects are never followed.',
        inputSchema: {
          type: 'object',
          properties: {
            url: { type: 'string', description: 'Absolute https:// URL on the connected service.' }
          },
          required: ['url'],
          additionalProperties: false
        },
        version: '1.0.0'
      },
      {
        id: 'post',
        title: 'POST (authorized)',
        effect: 'external-unknown',
        description:
          'POST a JSON body to one HTTPS endpoint of the connected service. The operation has external effects; a timeout settles as unknown, never auto-retried.',
        inputSchema: {
          type: 'object',
          properties: {
            url: { type: 'string', description: 'Absolute https:// URL on the connected service.' },
            body: { type: 'object', description: 'JSON request body.' }
          },
          required: ['url'],
          additionalProperties: false
        },
        version: '1.0.0'
      }
    ]),
    invoke: requirePersonalGrant,
    personalGrant: {
      title: 'HTTP Request',

      async connect(input) {
        const token = input['accessToken'];
        if (typeof token !== 'string' || token.length < 8)
          throw new ConnectorInvokeError(
            'http_request_consent_invalid',
            'an accessToken of at least 8 characters is required to connect an HTTP service account'
          );
        const audienceRaw = input['audience'];
        if (typeof audienceRaw !== 'string' || !audienceRaw.trim())
          throw new ConnectorInvokeError(
            'http_request_consent_invalid',
            '请选择此账号授权的 HTTPS 服务地址'
          );
        const audience = parseTarget(audienceRaw).origin;
        const credential: HttpCredential = { kind: 'bearer', token, audience };
        return credential;
      },
      async refresh(credential) {
        // Bearer tokens issued out-of-band have no refresh flow here: rotating
        // them is the account owner reconnecting. Report the honest terminal
        // answer so the authorization settles as expired rather than pretending.
        if (!isHttpCredential(credential))
          throw new ConnectorInvokeError(
            'http_request_bad_credential',
            'credential is not an http-request account'
          );
        return { kind: 'expired' as const };
      },
      async invoke(
        operation: string,
        credential: unknown,
        input: Record<string, unknown>,
        context: ConnectorInvokeContext
      ): Promise<Record<string, unknown>> {
        if (!isHttpCredential(credential))
          throw new ConnectorInvokeError(
            'http_request_bad_credential',
            'credential is not an http-request account'
          );
        if (operation !== 'get' && operation !== 'post')
          throw new ConnectorInvokeError(
            'http_request_unknown_operation',
            `unknown http-request operation ${operation}`
          );
        const url = input['url'];
        if (typeof url !== 'string' || !url.trim())
          throw new ConnectorInvokeError(
            'http_request_invalid_url',
            'url must be a non-empty string'
          );
        const target = parseTarget(url);
        if (target.origin !== credential.audience)
          throw new ConnectorInvokeError(
            'http_request_audience_mismatch',
            `the connected account is authorized for ${credential.audience}, not ${target.origin}`
          );
        const signal = AbortSignal.any([
          ...(context.signal ? [context.signal] : []),
          AbortSignal.timeout(timeoutMs)
        ]);
        const aborted = () =>
          new ConnectorInvokeError(
            signal.reason?.name === 'TimeoutError'
              ? 'http_request_timeout'
              : 'http_request_canceled',
            signal.reason?.name === 'TimeoutError' ? 'request timed out' : 'request was canceled'
          );
        const address = await new Promise<string>((resolve, reject) => {
          const onAbort = () => reject(aborted());
          if (signal.aborted) {
            onAbort();
            return;
          }
          signal.addEventListener('abort', onAbort, { once: true });
          void resolvePublicAddress(
            target.hostname,
            options.resolveAddresses ??
              ((hostname) => lookup(hostname, { all: true, verbatim: true }))
          )
            .then(resolve, reject)
            .finally(() => signal.removeEventListener('abort', onAbort));
        });
        if (signal.aborted) throw aborted();
        const body = operation === 'post' ? JSON.stringify(input['body'] ?? {}) : undefined;
        return await new Promise<Record<string, unknown>>((resolve, reject) => {
          const outgoing = httpsRequest(
            {
              // Dial the RESOLVED address; servername + Host keep TLS and routing
              // bound to the hostname the user authorized (no re-lookup).
              hostname: address,
              servername: target.hostname,
              port: target.port,
              path: target.path,
              method: operation.toUpperCase(),
              headers: {
                ...options.protocolHeaders,
                host: target.host,
                authorization: `Bearer ${credential.token}`,
                ...(body ? { 'content-type': 'application/json' } : {})
              },
              timeout: timeoutMs
            },
            (response) => {
              const chunks: Buffer[] = [];
              let total = 0;
              let settled = false;
              response.on('data', (chunk: Buffer) => {
                total += chunk.byteLength;
                if (total > maxBytes) {
                  if (!settled) {
                    settled = true;
                    response.destroy();
                    reject(
                      new ConnectorInvokeError(
                        'http_request_response_too_large',
                        'response exceeded the size cap'
                      )
                    );
                  }
                  return;
                }
                chunks.push(chunk);
              });
              response.on('end', () => {
                if (settled) return;
                settled = true;
                const buffer = Buffer.concat(chunks);
                const contentType = String(response.headers['content-type'] ?? '');
                const headers: Record<string, unknown> = {};
                for (const [key, value] of Object.entries(response.headers))
                  headers[key] = Array.isArray(value) ? value : value;
                resolve({
                  status: response.statusCode ?? 0,
                  headers,
                  ...(contentType.includes('json')
                    ? { json: safeJson(buffer) }
                    : { text: buffer.toString('utf8').slice(0, 8192) })
                });
              });
              response.on('error', (error) => {
                if (settled) return;
                settled = true;
                reject(wireFailure(error));
              });
            }
          );
          outgoing.on('timeout', () => outgoing.destroy(new Error('http_request_timeout')));
          outgoing.on('error', (error) => reject(wireFailure(error)));
          const onOuterAbort = () =>
            outgoing.destroy(
              new Error(
                signal.reason?.name === 'TimeoutError'
                  ? 'http_request_timeout'
                  : 'http_request_canceled'
              )
            );
          if (signal.aborted) onOuterAbort();
          else signal.addEventListener('abort', onOuterAbort, { once: true });
          outgoing.once('close', () => signal.removeEventListener('abort', onOuterAbort));
          if (body) outgoing.write(body);
          outgoing.end();
        });
      }
    }
  };
}

function wireFailure(error: Error): ConnectorInvokeError {
  const message = error.message || '';
  if (message.includes('http_request_canceled'))
    return new ConnectorInvokeError('http_request_canceled', 'request was canceled');
  if (message.includes('http_request_timeout') || message.startsWith('timeout'))
    return new ConnectorInvokeError('http_request_timeout', 'request timed out');
  return new ConnectorInvokeError('http_request_failed', 'External service request failed');
}

function safeJson(buffer: Buffer): unknown {
  try {
    return JSON.parse(buffer.toString('utf8'));
  } catch {
    return null;
  }
}
