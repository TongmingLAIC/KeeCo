/**
 * Network egress policy — the URL-level boundary a
 * launched browser context enforces on every request, including main-frame
 * navigations, subresources, redirects and WebSocket handshakes.
 *
 * Rules, in evaluation order:
 *   1. scheme must be http/https/ws/wss (no file:, chrome-extension:, data:
 *      navigation, about: is allowed only as the initial blank page);
 *   2. loopback (127.0.0.0/8, 0.0.0.0/8, ::1, `localhost`, `*.localhost`) is
 *      allowed ONLY on ports explicitly mapped as project dev services — never
 *      port-wildcarded;
 *   3. private/link-local/unique-local addresses (RFC1918, 169.254/16,
 *      fc00::/7, fe80::/10, IPv4-mapped/compatible IPv6 equivalents, and any
 *      literal that resolves into those ranges) are denied unless covered by
 *      an explicit dev-service mapping;
 *   4. everything else (public internet) is allowed.
 *
 * Honest limitation (recorded in the status ledger): this is an
 * application-layer check on URL literals. DNS names that resolve to private
 * ranges are not IP-verified here — a runner-level network namespace is the
 * full boundary per §10.1; this policy is the local-runner enforcement and
 * the contract both layers share.
 */

export interface DevServiceMapping {
  /** Host the project dev service is reachable on (loopback by default). */
  readonly host: string;
  /** Explicitly allowed port. No wildcards: each service is named. */
  readonly port: number;
  readonly label: string;
}

export interface EgressPolicyOptions {
  /** Authoring fixtures can prohibit every public destination. */
  readonly allowPublicNetwork?: boolean;
  /** Loopback/private services allowed per project binding. */
  readonly devServices?: readonly DevServiceMapping[];
  /** Extra public hosts always allowed regardless of other rules. */
  readonly allowedPublicHosts?: readonly string[];
}

export type EgressVerdict =
  | { allowed: true; matched?: DevServiceMapping }
  | { allowed: false; reason: 'scheme_forbidden' | 'loopback_unmapped' | 'private_address' };

const PRIVATE_V4_CIDRS: ReadonlyArray<{ net: number; bits: number }> = [
  { net: 0x0a000000, bits: 8 }, // 10.0.0.0/8
  { net: 0x64400000, bits: 10 }, // 100.64.0.0/10 (CGNAT / Alibaba Cloud IMDS)
  { net: 0xa83f8110, bits: 32 }, // 168.63.129.16/32 (Azure WireServer / IMDS)
  { net: 0xa9fe0000, bits: 16 }, // 169.254.0.0/16
  { net: 0xac100000, bits: 12 }, // 172.16.0.0/12
  { net: 0xc0a80000, bits: 16 }, // 192.168.0.0/16
  { net: 0xc0586300, bits: 24 }, // 192.88.99.0/24 (deprecated 6to4 relay anycast)
  { net: 0xc6120000, bits: 15 }, // 198.18.0.0/15 (benchmarking)
  { net: 0xe0000000, bits: 3 } // 224.0.0.0/3 (multicast, reserved, broadcast)
];

function ipv4ToLong(host: string): number | null {
  const parts = host.split('.');
  if (parts.length !== 4) return null;
  let value = 0;
  for (const part of parts) {
    if (!/^\d{1,3}$/.test(part)) return null;
    const octet = Number(part);
    if (octet > 255) return null;
    value = value * 256 + octet;
  }
  return value;
}

function inCidr(value: number, net: number, bits: number): boolean {
  const mask = bits === 0 ? 0 : (0xffffffff << (32 - bits)) >>> 0;
  return (value & mask) >>> 0 === (net & mask) >>> 0;
}

function classifyIpv4(v4: number): 'loopback' | 'private' | 'public' {
  if (inCidr(v4, 0x7f000000, 8) || inCidr(v4, 0x00000000, 8)) return 'loopback';
  for (const cidr of PRIVATE_V4_CIDRS) if (inCidr(v4, cidr.net, cidr.bits)) return 'private';
  return 'public';
}

function parseHextetGroup(group: string, allowEmbeddedV4: boolean): number[] | null {
  if (group === '') return [];
  const parts = group.split(':');
  const out: number[] = [];
  for (let i = 0; i < parts.length; i++) {
    const part = parts[i]!;
    if (allowEmbeddedV4 && i === parts.length - 1 && part.includes('.')) {
      const v4 = ipv4ToLong(part);
      if (v4 === null) return null;
      out.push((v4 >>> 16) & 0xffff, v4 & 0xffff);
      continue;
    }
    if (!/^[0-9a-f]{1,4}$/.test(part)) return null;
    out.push(Number.parseInt(part, 16));
  }
  return out;
}

function parseIpv6(host: string): number[] | null {
  const zoneIdx = host.indexOf('%');
  const addr = zoneIdx >= 0 ? host.slice(0, zoneIdx) : host;
  if (!addr.includes(':')) return null;
  const halves = addr.split('::');
  if (halves.length > 2) return null;
  if (halves.length === 2) {
    const left = parseHextetGroup(halves[0]!, false);
    const right = parseHextetGroup(halves[1]!, true);
    if (!left || !right) return null;
    const missing = 8 - left.length - right.length;
    if (missing < 1) return null;
    return [...left, ...Array<number>(missing).fill(0), ...right];
  }
  const groups = parseHextetGroup(halves[0]!, true);
  if (!groups || groups.length !== 8) return null;
  return groups;
}

/** Literal host classification — no DNS resolution (see the limitation note). */
export function classifyHost(host: string): 'loopback' | 'private' | 'public' {
  const bare = host.replace(/^\[|\]$/g, '').toLowerCase();
  const normalizedName = bare.replace(/\.$/, '');
  if (normalizedName === 'localhost' || normalizedName.endsWith('.localhost')) return 'loopback';
  const v4 = ipv4ToLong(bare);
  if (v4 !== null) return classifyIpv4(v4);
  const v6 = parseIpv6(bare);
  if (v6 !== null) {
    const firstFiveZero = v6[0] === 0 && v6[1] === 0 && v6[2] === 0 && v6[3] === 0 && v6[4] === 0;
    if (firstFiveZero && v6[5] === 0) {
      if (v6[6] === 0 && (v6[7] === 0 || v6[7] === 1)) return 'loopback';
      return classifyIpv4(((v6[6]! << 16) | v6[7]!) >>> 0);
    }
    if (firstFiveZero && v6[5] === 0xffff) {
      return classifyIpv4(((v6[6]! << 16) | v6[7]!) >>> 0);
    }
    // RFC 2765 IPv4-translated (::ffff:0:0/96) and RFC 6052 well-known NAT64 (64:ff9b::/96).
    if (
      v6[0] === 0 &&
      v6[1] === 0 &&
      v6[2] === 0 &&
      v6[3] === 0 &&
      v6[4] === 0xffff &&
      v6[5] === 0
    ) {
      return classifyIpv4(((v6[6]! << 16) | v6[7]!) >>> 0);
    }
    if (
      v6[0] === 0x0064 &&
      v6[1] === 0xff9b &&
      v6[2] === 0 &&
      v6[3] === 0 &&
      v6[4] === 0 &&
      v6[5] === 0
    ) {
      return classifyIpv4(((v6[6]! << 16) | v6[7]!) >>> 0);
    }
    // Local-use NAT64 (64:ff9b:1::/48), discard (100::/64), Teredo (2001::/32), 6to4 (2002::/16).
    if (v6[0] === 0x0064 && v6[1] === 0xff9b && v6[2] === 0x0001) return 'private';
    if (v6[0] === 0x0100 && v6[1] === 0 && v6[2] === 0 && v6[3] === 0) return 'private';
    if (v6[0] === 0x2001 && v6[1] === 0x0000) return 'private';
    if (v6[0] === 0x2002) return 'private';
    // IPv6 literal: ULA (fc00::/7), link-local (fe80::/10), site-local (fec0::/10), multicast (ff00::/8).
    if ((v6[0]! & 0xfe00) === 0xfc00) return 'private';
    if ((v6[0]! & 0xffc0) === 0xfe80) return 'private';
    if ((v6[0]! & 0xffc0) === 0xfec0) return 'private';
    if ((v6[0]! & 0xff00) === 0xff00) return 'private';
    return 'public';
  }
  return 'public';
}

export class BrowserNetworkPolicy {
  protected readonly allowPublicNetwork: boolean;
  private readonly devServices: readonly DevServiceMapping[];
  private readonly allowedPublicHosts: ReadonlySet<string>;

  constructor(options: EgressPolicyOptions = {}) {
    this.allowPublicNetwork = options.allowPublicNetwork !== false;
    this.devServices = options.devServices ?? [];
    this.allowedPublicHosts = new Set(
      (options.allowedPublicHosts ?? []).map((host) => host.toLowerCase())
    );
  }

  /** The one entry point a context route handler calls for every request URL. */
  check(rawUrl: string): EgressVerdict {
    let url: URL;
    try {
      url = new URL(rawUrl);
    } catch {
      return { allowed: false, reason: 'scheme_forbidden' };
    }
    const scheme = url.protocol.replace(':', '');
    if (scheme !== 'http' && scheme !== 'https' && scheme !== 'ws' && scheme !== 'wss')
      return { allowed: false, reason: 'scheme_forbidden' };
    const host = url.hostname.toLowerCase();
    const kind = classifyHost(host);
    if (kind === 'public') {
      if (!this.allowPublicNetwork) return { allowed: false, reason: 'private_address' };
      if (this.allowedPublicHosts.size === 0 || this.allowedPublicHosts.has(host))
        return { allowed: true };
      // With an allowlist configured, unmapped public hosts are denied too.
      return { allowed: false, reason: 'private_address' };
    }
    const port = Number(url.port) || (scheme === 'https' || scheme === 'wss' ? 443 : 80);
    const mapped = this.devServices.find(
      (service) => service.host.toLowerCase() === host && service.port === port
    );
    if (mapped) return { allowed: true, matched: mapped };
    return {
      allowed: false,
      reason: kind === 'loopback' ? 'loopback_unmapped' : 'private_address'
    };
  }
}
