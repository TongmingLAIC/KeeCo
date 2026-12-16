import type { Duplex } from 'node:stream';
import { PeerTrustError, type PeerCertificate } from '@keeco/identity/portable';
import type { HostNetworkAddress } from '@keeco/contracts';
import type { PeerPlatform } from '@keeco/connections/portable';
import type { TrustedPeerFacility } from '../src/trusted-peer.js';

/** No pairing, identity, authorization or session state lives in this adapter. */
export function mobilePeerPlatform(facility: TrustedPeerFacility, os?: 'ios' | 'android') {
  let closed = false;
  const pending = new Map<
    number,
    { resolve(value: unknown): void; reject(error: unknown): void }
  >();
  const listeners = new Map<number, Parameters<PeerPlatform['listen']>[0]['handle']>();
  /** Shared poll subscribers (e.g. the mDNS discovery driver). Events with an
   * unknown kind and no pending request id are delivered to every tap. */
  const eventTaps = new Set<(event: Record<string, unknown>) => void>();
  function call<T>(
    operation: Parameters<TrustedPeerFacility['call']>[0],
    payload: unknown = {}
  ): T {
    const response = JSON.parse(facility.call(operation, JSON.stringify(payload))) as {
      value: T;
      error?: { code: string; status: number };
    };
    if (response.error) throw new PeerTrustError(response.error.code, response.error.status);
    return response.value;
  }
  let timer: ReturnType<typeof setInterval> | undefined;
  function startPolling() {
    if (!closed) timer ??= setInterval(poll, 50);
  }
  function stopIfIdle() {
    if (timer === undefined || pending.size || listeners.size || eventTaps.size) return;
    clearInterval(timer);
    timer = undefined;
  }
  function poll() {
    if (closed) return;
    let events: Array<{
      kind: string;
      id?: number;
      scanId?: number;
      serviceName?: string;
      address?: string;
      port?: number;
      version?: string;
      listenerId?: number;
      value?: unknown;
      code?: string;
      status?: number;
      path?: string;
      body?: unknown;
      peer?: PeerCertificate;
      remoteAddress?: string;
      token?: string | null;
    }>;
    try {
      events = call('poll');
    } catch (error) {
      for (const work of pending.values()) work.reject(error);
      pending.clear();
      stopIfIdle();
      return;
    }
    for (const event of events) {
      if (event.kind === 'discovery' || event.kind === 'discovery-end') {
        for (const tap of eventTaps) tap(event as Record<string, unknown>);
        continue;
      }
      if (typeof event.id !== 'number') continue;
      if (event.kind === 'incoming') {
        const handle = listeners.get(event.listenerId!);
        void Promise.resolve()
          .then(async () => {
            if (!handle || closed) throw new PeerTrustError('peer_listener_stopped', 503);
            return handle(
              event.path!,
              event.body,
              event.peer!,
              event.remoteAddress!,
              event.token ?? null
            );
          })
          .then(
            (value) => {
              if (!closed) call('respond', { id: event.id, status: 200, value });
            },
            (error) => {
              if (!closed)
                call('respond', {
                  id: event.id,
                  status: error instanceof PeerTrustError ? error.statusCode : 503,
                  value: {
                    error: {
                      code:
                        error instanceof PeerTrustError ? error.code : 'peer_service_unavailable'
                    }
                  }
                });
            }
          )
          .catch(() => {});
      } else {
        const work = pending.get(event.id);
        if (!work) continue;
        pending.delete(event.id);
        if (event.kind === 'error')
          work.reject(
            new PeerTrustError(event.code ?? 'peer_transport_unavailable', event.status ?? 503)
          );
        else work.resolve(event.value);
      }
    }
    stopIfIdle();
  }
  const ipv4 = (value: string) => {
    if (!/^(0|[1-9]\d{0,2})(\.(0|[1-9]\d{0,2})){3}$/.test(value))
      throw new PeerTrustError('peer_endpoint_invalid', 400);
    const parts = value.split('.').map(Number);
    if (parts.some((n) => n > 255)) throw new PeerTrustError('peer_endpoint_invalid', 400);
    return parts.reduce((n, part) => n * 256 + part, 0);
  };
  const platform: PeerPlatform = {
    defaultDeviceLabel: '我的手机',
    sessionResponseBytes: 196608,
    generateCertificate: async (deviceId) => call('certificate-create', { deviceId }),
    readCertificate: (certificate, now = Date.now()) =>
      call('certificate-read', { certificate, now }),
    endpoint(endpoint) {
      const url = new URL(endpoint);
      ipv4(url.hostname);
      if (
        url.protocol !== 'https:' ||
        url.origin !== endpoint ||
        !url.port ||
        url.username ||
        url.password ||
        url.search ||
        url.hash
      )
        throw new PeerTrustError('peer_endpoint_invalid', 400);
      return url;
    },
    containsAddress(cidr, address) {
      try {
        const [network, prefix] = cidr.split('/');
        if (!/^(\d|[12]\d|3[0-2])$/.test(prefix ?? '')) return false;
        const size = 2 ** (32 - Number(prefix));
        return Math.floor(ipv4(network!) / size) === Math.floor(ipv4(address) / size);
      } catch {
        return false;
      }
    },
    async request(input) {
      if (closed || input.binaryResponse)
        throw new PeerTrustError('peer_transport_unavailable', 503);
      if (input.signal?.aborted) throw new PeerTrustError('peer_transport_cancelled', 499);
      if (pending.size >= 16) throw new PeerTrustError('peer_rate_limited', 429);
      const { socket, signal: _signal, ...request } = input;
      let id: number;
      const abort = () => {
        const work = pending.get(id);
        pending.delete(id);
        work?.reject(new PeerTrustError('peer_transport_cancelled', 499));
        call('cancel', { id });
      };
      startPolling();
      try {
        if (socket) {
          if (socket.destroyed || !('socketId' in socket) || typeof socket.socketId !== 'number')
            throw new PeerTrustError('peer_transport_unavailable', 503);
          id = call<number>('request-channel', { ...request, socketId: socket.socketId });
        } else {
          id = call<number>('request', request);
        }
        return await new Promise((resolve, reject) => {
          pending.set(id, { resolve, reject });
          input.signal?.addEventListener('abort', abort, { once: true });
          if (input.signal?.aborted) abort();
        });
      } finally {
        input.signal?.removeEventListener('abort', abort);
        stopIfIdle();
      }
    },
    async listen(input) {
      if (closed) throw new PeerTrustError('peer_service_closed', 503);
      startPolling();
      let value: { id: number; port: number; pending?: boolean };
      try {
        value = call('listen', { ...input, handle: undefined });
        listeners.set(value.id, input.handle);
      } finally {
        stopIfIdle();
      }
      if (value.pending) {
        try {
          const ready = await new Promise<unknown>((resolve, reject) =>
            pending.set(value.id, { resolve, reject })
          );
          value.port = (ready as { port: number }).port;
          if (!Number.isInteger(value.port) || value.port < 1 || value.port > 65535)
            throw new PeerTrustError('peer_listener_unavailable', 503);
        } catch (error) {
          listeners.delete(value.id);
          stopIfIdle();
          call('stop', { id: value.id });
          throw error;
        }
      }
      return {
        port: value.port,
        accept(channel: Duplex) {
          // A relay channel attaches natively: server-side TLS runs over the
          // socket-facility job exactly as a LAN connection would.
          if (channel && 'socketId' in channel && typeof channel.socketId === 'number') {
            call('accept-channel', { socketId: channel.socketId, listenerId: value.id });
            return;
          }
          throw new PeerTrustError('peer_transport_unavailable', 503);
        },
        async close() {
          listeners.delete(value.id);
          stopIfIdle();
          call('stop', { id: value.id });
        }
      };
    }
  };
  return {
    platform,
    relayAvailable() {
      if (closed) return false;
      try {
        return call<{ relayTls?: boolean } | null>('capabilities')?.relayTls === true;
      } catch {
        // Older hosts expose no capability query and cannot carry relay TLS.
        return false;
      }
    },
    network: {
      addresses: () => call<HostNetworkAddress[]>('addresses'),
      // iOS exposes Personal Hotspot as a bridge, separate from the cellular uplink.
      isPersonalHotspot: (address: HostNetworkAddress) =>
        os === 'ios' &&
        address.interfaceName === 'bridge100' &&
        address.address === '172.20.10.1' &&
        address.cidr === '172.20.10.1/28'
    },
    /** Register a subscriber for non-request events (discovery candidates). */
    onEvent(tap: (event: Record<string, unknown>) => void): () => void {
      startPolling();
      eventTaps.add(tap);
      return () => {
        eventTaps.delete(tap);
        stopIfIdle();
      };
    },
    /** Direct facility call for sibling adapters sharing this transport. */
    facilityCall<T>(operation: Parameters<TrustedPeerFacility['call']>[0], payload: unknown): T {
      return call<T>(operation, payload);
    },
    close() {
      if (closed) return;
      closed = true;
      for (const work of pending.values())
        work.reject(new PeerTrustError('peer_service_closed', 503));
      pending.clear();
      listeners.clear();
      eventTaps.clear();
      stopIfIdle();
      call('close');
    }
  };
}
