import { SafeWebTransport, DNSAddressResolver, WebSearchError } from '@keeco/websearch';
import type { PublicNetworkProvider } from '../../../composition/slots/web.public-network.js';

const value: PublicNetworkProvider = {
  open: ({ proxyMode, proxyUrl, noProxy, dnsServers }) =>
    new SafeWebTransport({
      proxyMode,
      proxyUrl,
      noProxy,
      resolver: new DNSAddressResolver(dnsServers)
    }),
  classify: (error) => (error instanceof WebSearchError ? error : undefined)
};
export default { order: 0, value };
