import { request as httpRequest } from 'node:http';
import { request as httpsRequest } from 'node:https';
import { connect, isIP, type Socket } from 'node:net';
import {
  DNSAddressResolver,
  blockedMetadata,
  nonPublicAddress,
  normalizeHost,
  resolveWebProxyForUrl,
  type WebProxyOptions
} from '@keeco/websearch';

export interface ShellNetworkOptions extends WebProxyOptions {
  dnsServers?: readonly string[];
}
export async function openShellTunnel(
  host: string,
  options: ShellNetworkOptions,
  lifetime: AbortSignal
): Promise<Socket> {
  const signal = AbortSignal.any([lifetime, AbortSignal.timeout(10_000)]);
  const normalized = normalizeHost(host);
  if (
    blockedMetadata(normalized) ||
    /(?:^|\.)(localhost|internal|local|corp|intranet)$/i.test(normalized.replace(/\.+$/, '')) ||
    (isIP(normalized) !== 0 && nonPublicAddress(normalized))
  )
    throw Error('internal_address_refused');
  const authority = isIP(normalized) === 6 ? `[${normalized}]` : normalized;
  const proxy = await resolveWebProxyForUrl(new URL('https://' + authority), options, signal);
  if (!proxy) {
    const addresses =
      isIP(normalized) !== 0
        ? [normalized]
        : await new DNSAddressResolver(options.dnsServers).resolve(normalized, signal);
    if (!addresses.length || addresses.some(nonPublicAddress))
      throw Error('internal_address_refused');
    return new Promise((resolve, reject) => {
      const socket = connect({ host: addresses[0]!, port: 443 });
      const abort = () => socket.destroy(new Error('shell_tunnel_aborted'));
      signal.addEventListener('abort', abort, { once: true });
      socket.once('error', reject);
      socket.once('close', () => signal.removeEventListener('abort', abort));
      socket.once('connect', () => {
        signal.removeEventListener('abort', abort);
        resolve(socket);
      });
      if (signal.aborted) abort();
    });
  }
  // A trusted deployment/system proxy owns DNS for this hop, as in SafeWebTransport.
  // Its address and credentials never enter the project's environment.
  const url = new URL(proxy);
  return new Promise((resolve, reject) => {
    const headers: Record<string, string> = { host: authority + ':443' };
    if (url.username || url.password)
      headers['Proxy-Authorization'] =
        'Basic ' +
        Buffer.from(
          decodeURIComponent(url.username) + ':' + decodeURIComponent(url.password)
        ).toString('base64');
    const req = (url.protocol === 'https:' ? httpsRequest : httpRequest)({
      hostname: url.hostname,
      port: url.port || (url.protocol === 'https:' ? 443 : 80),
      method: 'CONNECT',
      path: authority + ':443',
      headers,
      agent: false,
      signal
    });
    req.once('error', reject);
    req.once('connect', (res, socket, head) => {
      if (res.statusCode !== 200 || lifetime.aborted) {
        socket.destroy();
        reject(Error('shell_upstream_proxy_refused'));
        return;
      }
      if (head.length) socket.unshift(head);
      resolve(socket);
    });
    req.end();
  });
}
