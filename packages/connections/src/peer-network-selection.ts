import type { HostNetworkAddress } from '@keeco/contracts';
import type { HostNetworkPort } from './network-facilities.js';

// Only the trusted host chooses a binding. Never expand a QR target beyond a local subnet.
export function selectPeerNetwork(
  addresses: HostNetworkAddress[],
  options: {
    saved?: { interfaceName: string; address: string } | null | undefined;
    target?: string | undefined;
    isPersonalHotspot?: HostNetworkPort['isPersonalHotspot'];
    contains(cidr: string, address: string): boolean;
  }
): HostNetworkAddress | undefined {
  const virtual =
    /^(utun|tun|tap|ppp|ipsec|wg|tailscale|zt|docker|veth|virbr|vmnet|vboxnet|br-|bridge|awdl|llw|pdp_ip|rmnet|wwan)|vpn|virtual|hyper-v|vethernet|bluetooth/i;
  const candidates = addresses.filter(
    (address) =>
      address.family === 'IPv4' &&
      !address.internal &&
      address.cidr &&
      (!virtual.test(address.interfaceName) || options.isPersonalHotspot?.(address)) &&
      (!options.target || options.contains(address.cidr, options.target))
  );
  const rank = (address: HostNetworkAddress) => {
    const prefix = options.target ? Number(address.cidr!.split('/')[1]) * 10000 : 0;
    const saved =
      options.saved?.address === address.address &&
      options.saved.interfaceName === address.interfaceName
        ? 100
        : 0;
    const wifi = /^(en0|wlan\d*|wl[a-z0-9]+|wi[ -]?fi|airport)$/i.test(address.interfaceName)
      ? 20
      : 0;
    const routable = address.address.startsWith('169.254.') ? 0 : 1000;
    return prefix + saved + wifi + routable;
  };
  return candidates.sort(
    (a, b) =>
      rank(b) - rank(a) ||
      a.interfaceName.localeCompare(b.interfaceName) ||
      a.address.localeCompare(b.address)
  )[0];
}
