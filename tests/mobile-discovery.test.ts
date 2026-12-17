import { afterEach, describe, expect, it, vi } from 'vitest';
import { selectPeerNetwork } from '@keeco/connections';
import { mobileDiscovery } from '../apps/mobile/host/mobile-discovery.js';
import { mobilePeerPlatform } from '../apps/mobile/host/peer-platform.js';
import type { TrustedPeerFacility } from '../apps/mobile/src/trusted-peer.js';
import type { HostNetworkAddress } from '@keeco/contracts';

const interfaceAddress: HostNetworkAddress = {
  interfaceName: 'wlan0',
  address: '192.0.2.30',
  family: 'IPv4',
  cidr: '192.0.2.0/24',
  internal: false,
  discoveryAvailable: true
};

/** Scripted native facility: discovery events are queued and drained via poll,
 * exactly as the Kotlin/Swift hosts deliver them. */
function native(script: {
  candidates?: Array<{
    interfaceName?: string;
    serviceName: string;
    address: string;
    port: number;
    version: string;
  }>;
  endAfterPolls?: number;
  startFails?: string;
  endError?: string;
}) {
  const events: Array<Record<string, unknown>> = [];
  const calls: Array<{ operation: string; payload: Record<string, unknown> }> = [];
  let scans = 0;
  let pendingEnd: number | undefined;
  const facility: TrustedPeerFacility = {
    call(operation, json) {
      const payload = JSON.parse(json) as Record<string, unknown>;
      calls.push({ operation, payload });
      if (operation === 'addresses') return JSON.stringify({ value: [interfaceAddress] });
      if (operation === 'discovery-start') {
        scans++;
        if (script.startFails)
          return JSON.stringify({ error: { code: script.startFails, status: 503 } });
        if (scans > 1) return JSON.stringify({ error: { code: 'discovery_busy', status: 409 } });
        for (const candidate of script.candidates ?? [])
          events.push({ kind: 'discovery', interfaceName: 'wlan0', ...candidate });
        if (script.endAfterPolls === 0)
          events.push({ kind: 'discovery-end', code: script.endError });
        else if (script.endAfterPolls !== undefined)
          // Terminate after the given number of poll drains.
          pendingEnd = script.endAfterPolls;
        return JSON.stringify({ value: { scanId: 7 } });
      }
      if (operation === 'poll') {
        const drained = events.splice(0, 16);
        if (pendingEnd !== undefined && drained.length === 0 && --pendingEnd <= 0) {
          pendingEnd = undefined;
          drained.push({ kind: 'discovery-end', scanId: 7 });
        }
        return JSON.stringify({ value: drained });
      }
      if (operation === 'discovery-stop') {
        events.push({ kind: 'discovery-end' });
        return JSON.stringify({ value: true });
      }
      return JSON.stringify({ value: null });
    }
  };
  // Tag queued events with the scan id once started.
  const original = events.push.bind(events);
  events.push = (...items: Array<Record<string, unknown>>) => {
    for (const item of items) if (!('scanId' in item)) item['scanId'] = 7;
    return original(...items);
  };
  return { facility, calls };
}

afterEach(() => vi.useRealTimers());
describe('mobile mDNS discovery adapter', () => {
  it.each(['ios', 'android'] as const)(
    'limits personal hotspot routing on %s to its own subnet',
    (os) => {
      const transport = mobilePeerPlatform(native({}).facility, os);
      const hotspot = {
        ...interfaceAddress,
        interfaceName: 'bridge100',
        address: '172.20.10.1',
        cidr: '172.20.10.1/28'
      };
      const options = {
        contains: transport.platform.containsAddress,
        isPersonalHotspot: transport.network.isPersonalHotspot
      };
      try {
        const local = { ...options, target: '172.20.10.2' };
        expect(selectPeerNetwork([hotspot], local)).toBe(os === 'ios' ? hotspot : undefined);
        expect(selectPeerNetwork([hotspot], options)).toBe(os === 'ios' ? hotspot : undefined);
        expect(
          selectPeerNetwork([hotspot], { ...options, target: '172.20.10.16' })
        ).toBeUndefined();
        expect(selectPeerNetwork([hotspot], { contains: options.contains })).toBeUndefined();
        expect(
          selectPeerNetwork(
            [
              { ...hotspot, interfaceName: 'bridge0' },
              { ...hotspot, interfaceName: 'utun0' },
              { ...hotspot, cidr: '172.20.10.1/24' },
              { ...hotspot, internal: true }
            ],
            local
          )
        ).toBeUndefined();
      } finally {
        transport.close();
      }
    }
  );
  it('reports native scan failures instead of returning an empty successful result', async () => {
    vi.useFakeTimers();
    const host = native({ endAfterPolls: 0, endError: 'discovery_network_failed' });
    const transport = mobilePeerPlatform(host.facility);
    try {
      const scanning = mobileDiscovery(transport).scan({
        interfaceName: 'wlan0',
        address: '192.0.2.30'
      });
      const rejected = expect(scanning).rejects.toMatchObject({ code: 'discovery_network_failed' });
      await vi.advanceTimersByTimeAsync(100);
      await rejected;
      expect(host.calls.some((call) => call.operation === 'discovery-stop')).toBe(true);
    } finally {
      transport.close();
    }
  });
  it.each([undefined, false, true])(
    'advertises relay only with native TLS support=%s',
    (relayTls) => {
      const host = native({});
      const original = host.facility.call.bind(host.facility);
      host.facility.call = (operation, payload) =>
        operation === 'capabilities'
          ? relayTls === undefined
            ? JSON.stringify({ error: { code: 'peer_request_invalid', status: 400 } })
            : JSON.stringify({ value: { relayTls } })
          : original(operation, payload);
      const transport = mobilePeerPlatform(host.facility);
      try {
        expect(transport.relayAvailable()).toBe(relayTls === true);
      } finally {
        transport.close();
      }
    }
  );
  it('assembles candidates from poll events and stops the native scan on completion', async () => {
    vi.useFakeTimers();
    const host = native({
      candidates: [
        { serviceName: 'KeeCo-a1b2c3', address: '192.0.2.20', port: 4311, version: '1' },
        { serviceName: 'KeeCo-old', address: '192.0.2.40', port: 4311, version: '9' }
      ],
      endAfterPolls: 1
    });
    const transport = mobilePeerPlatform(host.facility);
    const discovery = mobileDiscovery(transport);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(host.calls).toHaveLength(0);
    const scanning = discovery.scan({ interfaceName: 'wlan0', address: '192.0.2.30' });
    await vi.advanceTimersByTimeAsync(100);
    const result = await scanning;
    expect(result.candidates).toHaveLength(2);
    const first = result.candidates.find((c) => c.serviceName === 'KeeCo-a1b2c3')!;
    expect(first).toMatchObject({
      address: '192.0.2.20',
      port: 4311,
      supportedDiscoveryVersion: true,
      verified: false,
      interfaceName: 'wlan0',
      localAddress: '192.0.2.30'
    });
    expect(
      result.candidates.find((c) => c.serviceName === 'KeeCo-old')!.supportedDiscoveryVersion
    ).toBe(false);
    expect(host.calls.some((call) => call.operation === 'discovery-stop')).toBe(true);
    const count = host.calls.length;
    await vi.advanceTimersByTimeAsync(60_000);
    expect(host.calls).toHaveLength(count);
    transport.close();
  });
  it('keeps only IPv4 candidates from the selected interface and subnet', async () => {
    vi.useFakeTimers();
    const peer = { serviceName: 'KeeCo', address: '192.0.2.12', port: 5000, version: '1' };
    const host = native({
      endAfterPolls: 0,
      candidates: [
        peer,
        { ...peer, interfaceName: 'eth0', serviceName: 'other-interface' },
        { ...peer, address: '198.51.100.8' },
        { ...peer, address: '::1' }
      ]
    });
    const transport = mobilePeerPlatform(host.facility);
    try {
      const scan = mobileDiscovery(transport).scan({
        interfaceName: 'wlan0',
        address: '192.0.2.30'
      });
      await vi.advanceTimersByTimeAsync(100);
      expect((await scan).candidates.map((item) => item.serviceName)).toEqual(['KeeCo']);
    } finally {
      transport.close();
    }
  });

  it('enforces the single-flight scan from the portable service', async () => {
    vi.useFakeTimers();
    const host = native({ candidates: [], endAfterPolls: 1 });
    const transport = mobilePeerPlatform(host.facility);
    const discovery = mobileDiscovery(transport);
    const first = discovery.scan({ interfaceName: 'wlan0', address: '192.0.2.30' });
    await expect(
      discovery.scan({ interfaceName: 'wlan0', address: '192.0.2.30' })
    ).rejects.toMatchObject({ code: 'discovery_busy' });
    await vi.advanceTimersByTimeAsync(100);
    await first;
    transport.close();
  });
  it('rejects an interface that is not discovery-available and aborts on signal', async () => {
    vi.useFakeTimers();
    const host = native({ candidates: [] });
    const transport = mobilePeerPlatform(host.facility);
    const discovery = mobileDiscovery(transport);
    await expect(
      discovery.scan({ interfaceName: 'wlan0', address: '192.0.2.99' })
    ).rejects.toMatchObject({ code: 'discovery_interface_unavailable' });
    const controller = new AbortController();
    const scanning = discovery.scan(
      { interfaceName: 'wlan0', address: '192.0.2.30' },
      controller.signal
    );
    controller.abort();
    await expect(scanning).rejects.toMatchObject({ code: 'peer_transport_cancelled' });
    transport.close();
  });
  it('returns the same result when the native window closes without an explicit end event', async () => {
    vi.useFakeTimers();
    const host = native({
      candidates: [{ serviceName: 'KeeCo-x', address: '192.0.2.50', port: 5000, version: '1' }]
    });
    const transport = mobilePeerPlatform(host.facility);
    const discovery = mobileDiscovery(transport);
    const scanning = discovery.scan({ interfaceName: 'wlan0', address: '192.0.2.30' });
    await vi.advanceTimersByTimeAsync(3100);
    const result = await scanning;
    expect(result.candidates.map((c) => c.serviceName)).toEqual(['KeeCo-x']);
    transport.close();
  });
});
