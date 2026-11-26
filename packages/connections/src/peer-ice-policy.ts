import { isIPv4, BlockList } from 'node:net';
import { lookup } from 'node:dns/promises';
import { PeerTrustError } from '@keeco/identity';

const reserved = new BlockList();
for (const [address, bits] of [
  ['0.0.0.0', 8],
  ['10.0.0.0', 8],
  ['100.64.0.0', 10],
  ['127.0.0.0', 8],
  ['169.254.0.0', 16],
  ['168.63.129.16', 32],
  ['172.16.0.0', 12],
  ['192.0.0.0', 24],
  ['192.0.2.0', 24],
  ['192.168.0.0', 16],
  ['198.18.0.0', 15],
  ['198.51.100.0', 24],
  ['203.0.113.0', 24],
  ['224.0.0.0', 4],
  ['240.0.0.0', 4]
] as const)
  reserved.addSubnet(address, bits, 'ipv4');
export const publicPeerAddress = (address: string) =>
  isIPv4(address) && !reserved.check(address, 'ipv4');

export interface PeerIcePolicy {
  address: string;
  /** Public mode never probes private hosts, even if they appear in authenticated SDP. */
  publicOnly: boolean;
  subnet?: string;
  stun?: readonly [string, number];
  /** Runtime-resolved TURN relay; never persisted. Relayed candidates are only
   * accepted while this is set, and only when they sit on this server. */
  turn?: { address: readonly [string, number]; username: string; password: string };
  signal?: AbortSignal;
  valid?: () => Promise<boolean>;
}
export function allowedIceAddress(address: string, policy: PeerIcePolicy): boolean {
  if (policy.publicOnly) return publicPeerAddress(address);
  if (!isIPv4(address)) return false;
  if (policy.subnet) {
    const [ip, bits] = policy.subnet.split('/');
    const allowed = new BlockList();
    allowed.addSubnet(ip!, Number(bits), 'ipv4');
    return allowed.check(address, 'ipv4');
  }
  return address === policy.address;
}
/** A relayed transport address always lives on the configured TURN server. */
export function allowedRelayAddress(address: string, policy: PeerIcePolicy): boolean {
  return Boolean(policy.turn) && address === policy.turn!.address[0] && isIPv4(address);
}
/** Resolve once; only this pinned numeric destination is passed into ICE. No mDNS or redirects. */
export async function resolvePeerStun(server: string): Promise<readonly [string, number]> {
  const match = /^stun:([a-zA-Z0-9.-]+):(\d{1,5})$/.exec(server);
  if (!match || Number(match[2]) < 1024 || Number(match[2]) > 65535)
    throw new PeerTrustError('peer_ice_server_invalid', 400);
  const hosts = isIPv4(match[1]!)
    ? [{ address: match[1]! }]
    : await lookup(match[1]!, { family: 4, all: true });
  if (!hosts.length || hosts.some((host) => !publicPeerAddress(host.address)))
    throw new PeerTrustError('peer_ice_server_invalid', 400);
  return [hosts[0]!.address, Number(match[2])];
}
export interface PeerIceServer {
  url: string;
  username?: string | undefined;
  credential?: string | undefined;
}
/** TURN credentials ride the authenticated relay control channel and stay in memory. */
export async function resolvePeerIceServer(
  server: PeerIceServer
): Promise<{ address: readonly [string, number]; username: string; password: string }> {
  const match = /^turn:([a-zA-Z0-9.-]+):(\d{1,5})$/.exec(server.url);
  if (!match || Number(match[2]) < 1024 || Number(match[2]) > 65535)
    throw new PeerTrustError('peer_ice_server_invalid', 400);
  if (!server.username || !server.credential)
    throw new PeerTrustError('peer_ice_server_invalid', 400);
  const hosts = isIPv4(match[1]!)
    ? [{ address: match[1]! }]
    : await lookup(match[1]!, { family: 4, all: true });
  if (!hosts.length || hosts.some((host) => !publicPeerAddress(host.address)))
    throw new PeerTrustError('peer_ice_server_invalid', 400);
  return {
    address: [hosts[0]!.address, Number(match[2])],
    username: server.username,
    password: server.credential
  };
}
function candidate(line: string, policy: PeerIcePolicy) {
  const parts = line.slice('a=candidate:'.length).trim().split(/\s+/);
  if (
    parts.length < 8 ||
    parts[1] !== '1' ||
    parts[2]?.toLowerCase() !== 'udp' ||
    !/^\d+$/.test(parts[3]!) ||
    Number(parts[3]) > 2147483647 ||
    Number(parts[3]) < 1 ||
    !/^\d+$/.test(parts[5]!) ||
    Number(parts[5]) < 1024 ||
    Number(parts[5]) > 65535 ||
    parts[6] !== 'typ'
  )
    throw new PeerTrustError('peer_ice_candidate_denied', 403);
  // A relay candidate is accepted only when TURN is explicitly configured and
  // its transport address is the configured TURN server itself.
  if (parts[7] === 'relay') {
    if (!allowedRelayAddress(parts[4]!, policy))
      throw new PeerTrustError('peer_ice_candidate_denied', 403);
    return;
  }
  if (!['host', 'srflx', 'prflx'].includes(parts[7]!) || !allowedIceAddress(parts[4]!, policy))
    throw new PeerTrustError('peer_ice_candidate_denied', 403);
}
export function validatePeerSdp(sdp: string, policy: PeerIcePolicy): void {
  const lines = sdp.split(/\r?\n/);
  const media = lines.filter((line) => line.startsWith('m='));
  const candidates = lines.filter((line) => line.startsWith('a=candidate:'));
  if (
    sdp.length > 24000 ||
    sdp.includes('\0') ||
    media.length !== 1 ||
    !/^m=application \d+ UDP\/DTLS\/SCTP webrtc-datachannel$/.test(media[0]!) ||
    candidates.length > 16 ||
    !candidates.length ||
    lines.some(
      (line) =>
        /^a=(ice-lite|remote-candidates)(:|$)/.test(line) ||
        (line.startsWith('a=ice-options:') && line !== 'a=ice-options:trickle')
    )
  )
    throw new PeerTrustError('peer_webrtc_invalid', 400);
  for (const line of candidates) candidate(line, policy);
}
/** Public offers disclose only routable candidates; private bases never leave the host. */
export function publicPeerSdp(sdp: string, policy: PeerIcePolicy): string {
  if (!policy.publicOnly) return sdp;
  return sdp
    .split(/\r?\n/)
    .filter(
      (line) =>
        !line.startsWith('a=candidate:') || allowedIceAddress(line.split(/\s+/)[4] ?? '', policy)
    )
    .map((line) => {
      if (line.startsWith('c=')) return 'c=IN IP4 0.0.0.0';
      if (line.startsWith('a=candidate:'))
        return line.replace(/ raddr \S+ rport \d+/, ' raddr 0.0.0.0 rport 0');
      return line;
    })
    .join('\r\n');
}
