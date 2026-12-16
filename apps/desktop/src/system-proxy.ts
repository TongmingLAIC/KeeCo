import {
  hostNetworkRoute,
  hostNetworkTarget,
  type HostNetworkResolver
} from '@keeco/contracts/desktop-host';

/** Preserve the OS's first route; unsupported routes must not silently become DIRECT. */
export function createSystemProxyResolver(
  resolve: (url: string) => Promise<string>
): HostNetworkResolver {
  return async (target) => {
    const url = hostNetworkTarget.parse(target);
    const result = await resolve(url);
    if (result.length > 8192) throw new Error('system_proxy_result_invalid');
    const first = result.split(';')[0]?.trim();
    if (first === 'DIRECT') return { proxyUrl: null };
    const match = /^(PROXY|HTTPS) ([A-Za-z0-9.\-[\]:]+):(\d{1,5})$/.exec(first ?? '');
    if (!match || Number(match[3]) < 1 || Number(match[3]) > 65535)
      throw new Error('system_proxy_route_unsupported');
    return hostNetworkRoute.parse({
      proxyUrl: `${match[1] === 'HTTPS' ? 'https' : 'http'}://${match[2]}:${match[3]}`
    });
  };
}
