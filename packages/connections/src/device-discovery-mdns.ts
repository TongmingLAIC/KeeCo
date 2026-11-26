import { BlockList, isIP } from 'node:net';
import multicastDns from 'multicast-dns';
import type { DeviceDiscoveryCandidate, HostNetworkAddress } from '@keeco/contracts';
import { DeviceDiscoveryError, type DeviceDiscoveryDriver } from './device-discovery.js';

export const DEVICE_DISCOVERY_SERVICE = '_keeco._tcp.local';
export const DEVICE_DISCOVERY_VERSION = '1';
const scanMilliseconds = 3000;
const maxRecords = 256;
const maxPackets = 4096;
// Use the library's public packet type; no proprietary DNS wire codec.
type Response = multicastDns.ResponsePacket;
type Answer = NonNullable<Response['answers']>[number];
type Entry = { answer: Answer; source: string; expires: number };
const normalize = (name: string) => name.toLowerCase().replace(/\.$/, '');
const localName = (name: string) =>
  Buffer.byteLength(name) <= 253 &&
  !Array.from(name).some(
    (character) => character.charCodeAt(0) < 32 || character.charCodeAt(0) === 127
  ) &&
  normalize(name).endsWith('.local');
const instanceName = (name: string) =>
  localName(name) && normalize(name).endsWith(`.${DEVICE_DISCOVERY_SERVICE}`);

/** Finite, source-scoped observations. DNS names and addresses never establish trust. */
export class DeviceDiscoveryRecords {
  private readonly records = new Map<string, Entry>();
  private readonly queries = new Set<string>();
  private readonly subnet = new BlockList();
  private packets = 0;

  constructor(private readonly selected: HostNetworkAddress) {
    const [address, prefix] = selected.cidr?.split('/') ?? [];
    if (
      selected.internal ||
      selected.family !== 'IPv4' ||
      !selected.discoveryAvailable ||
      !address ||
      isIP(address) !== 4 ||
      !prefix ||
      !/^\d+$/.test(prefix) ||
      Number(prefix) < 1 ||
      Number(prefix) > 32
    ) {
      throw new DeviceDiscoveryError('discovery_interface_unavailable');
    }
    this.subnet.addSubnet(address, Number(prefix), 'ipv4');
  }

  accept(
    packet: Response,
    source: string,
    now: number
  ): { name: string; type: 'SRV' | 'TXT' | 'A' }[] {
    if (++this.packets > maxPackets) throw new DeviceDiscoveryError('discovery_limit_exceeded');
    if (
      isIP(source) !== 4 ||
      source === this.selected.address ||
      !this.subnet.check(source, 'ipv4') ||
      /^(0|127|22[4-9]|23\d|24\d|25[0-5])\./.test(source)
    )
      return [];
    const records = [...(packet.answers ?? []), ...(packet.additionals ?? [])];
    if (records.length > 128) throw new DeviceDiscoveryError('discovery_limit_exceeded');
    for (const answer of records) {
      if (answer.type === 'OPT') continue;
      if (
        answer.class !== 'IN' ||
        !Number.isInteger(answer.ttl) ||
        answer.ttl! < 0 ||
        !localName(answer.name)
      )
        continue;
      const name = normalize(answer.name);
      const relevant =
        (answer.type === 'PTR' && name === DEVICE_DISCOVERY_SERVICE && instanceName(answer.data)) ||
        (answer.type === 'SRV' &&
          instanceName(name) &&
          localName(answer.data.target) &&
          Number.isInteger(answer.data.port) &&
          answer.data.port > 0 &&
          answer.data.port <= 65535) ||
        (answer.type === 'TXT' &&
          instanceName(name) &&
          Array.isArray(answer.data) &&
          answer.data.length <= 16 &&
          answer.data.every((item) => Buffer.isBuffer(item) && item.length <= 255)) ||
        (answer.type === 'A' && answer.data === source);
      if (!relevant) continue;
      const key = JSON.stringify([
        source,
        name,
        answer.type,
        answer.type === 'PTR' ? normalize(answer.data) : ''
      ]);
      if (answer.ttl === 0) {
        this.records.delete(key);
        continue;
      }
      if (!this.records.has(key) && this.records.size >= maxRecords)
        throw new DeviceDiscoveryError('discovery_limit_exceeded');
      this.records.set(key, { answer, source, expires: now + Math.min(answer.ttl!, 120) * 1000 });
    }
    const questions: { name: string; type: 'SRV' | 'TXT' | 'A' }[] = [];
    const query = (name: string, type: 'SRV' | 'TXT' | 'A') => {
      const key = JSON.stringify([normalize(name), type]);
      if (this.queries.has(key)) return;
      if (this.queries.size >= maxRecords)
        throw new DeviceDiscoveryError('discovery_limit_exceeded');
      this.queries.add(key);
      questions.push({ name, type });
    };
    for (const entry of this.records.values()) {
      if (entry.expires <= now) continue;
      if (entry.answer.type !== 'PTR') continue;
      const name = entry.answer.data;
      query(name, 'SRV');
      query(name, 'TXT');
      const srv = this.get(entry.source, name, 'SRV', now);
      if (srv?.answer.type === 'SRV') query(srv.answer.data.target, 'A');
    }
    return questions;
  }

  private get(source: string, name: string, type: string, now: number) {
    const entry = this.records.get(JSON.stringify([source, normalize(name), type, '']));
    return entry && entry.expires > now ? entry : undefined;
  }

  candidates(now: number): DeviceDiscoveryCandidate[] {
    const result: DeviceDiscoveryCandidate[] = [];
    for (const ptr of this.records.values()) {
      if (ptr.answer.type !== 'PTR' || ptr.expires <= now) continue;
      const name = ptr.answer.data;
      const srv = this.get(ptr.source, name, 'SRV', now);
      const txt = this.get(ptr.source, name, 'TXT', now);
      if (
        srv?.answer.type !== 'SRV' ||
        txt?.answer.type !== 'TXT' ||
        !Array.isArray(txt.answer.data)
      )
        continue;
      const a = this.get(ptr.source, srv.answer.data.target, 'A', now);
      if (!a) continue;
      const versions = txt.answer.data
        .map((item) => item.toString())
        .filter((item) => /^v=/i.test(item));
      if (versions.length !== 1 || !/^v=\d{1,8}$/i.test(versions[0]!)) continue;
      const version = versions[0]!.slice(2);
      result.push({
        serviceName: normalize(name),
        interfaceName: this.selected.interfaceName,
        localAddress: this.selected.address,
        address: ptr.source,
        port: srv.answer.data.port,
        discoveryVersion: version,
        supportedDiscoveryVersion: version === DEVICE_DISCOVERY_VERSION,
        verified: false,
        expiresAt: new Date(
          Math.min(ptr.expires, srv.expires, txt.expires, a.expires)
        ).toISOString()
      });
    }
    return result;
  }
}

/** Browser only. Publishing is deferred until a restricted authenticated TLS listener exists. */
export function createMdnsDeviceDiscoveryDriver(
  factory: typeof multicastDns = multicastDns
): DeviceDiscoveryDriver {
  return {
    async scan(selected, signal) {
      if (signal.aborted) throw signal.reason;
      const records = new DeviceDiscoveryRecords(selected);
      return new Promise((resolve, reject) => {
        let settled = false;
        const mdns = factory({
          interface: selected.address,
          bind: '0.0.0.0',
          type: 'udp4',
          loopback: false
        });
        const finish = (error?: unknown) => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          signal.removeEventListener('abort', abort);
          const now = Date.now();
          const complete = () =>
            error
              ? reject(error)
              : resolve({
                  candidates: records.candidates(now),
                  completedAt: new Date(now).toISOString()
                });
          // A warning can originate inside the library's listening callback,
          // before it creates its membership timer. Let that callback finish
          // so destroy can clear the timer and avoid closing a socket mid-setup.
          // Keep error handlers installed until the socket has actually closed.
          queueMicrotask(() => {
            try {
              mdns.destroy(complete);
            } catch {
              reject(new DeviceDiscoveryError('discovery_network_failed'));
            }
          });
        };
        const abort = () =>
          finish(signal.reason ?? new DeviceDiscoveryError('discovery_cancelled'));
        const timer = setTimeout(() => finish(), scanMilliseconds);
        const networkFailure = () => finish(new DeviceDiscoveryError('discovery_network_failed'));
        const send = (questions: { name: string; type: 'PTR' | 'SRV' | 'TXT' | 'A' }[]) => {
          try {
            mdns.query({ questions }, (error) => {
              if (error) networkFailure();
            });
          } catch {
            networkFailure();
          }
        };
        mdns.on('error', networkFailure);
        mdns.on('warning', networkFailure);
        mdns.on('response', (packet, remote) => {
          if (settled || remote.port !== 5353) return;
          try {
            const questions = records.accept(packet, remote.address, Date.now());
            if (questions.length) send(questions);
          } catch (error) {
            finish(
              error instanceof DeviceDiscoveryError
                ? error
                : new DeviceDiscoveryError('discovery_network_failed')
            );
          }
        });
        mdns.once('ready', () => {
          if (!settled) send([{ name: DEVICE_DISCOVERY_SERVICE, type: 'PTR' }]);
        });
        signal.addEventListener('abort', abort, { once: true });
        if (signal.aborted) abort();
      });
    }
  };
}
