import { randomBytes } from 'node:crypto';
import multicastDns from 'multicast-dns';
import type { PeerAdvertisementPort } from './peer-connections.js';
import { DEVICE_DISCOVERY_SERVICE } from './device-discovery-mdns.js';

/** Advertise only the restricted TLS port and the explicitly approved address. */
export function createPeerAdvertisement(
  factory: typeof multicastDns = multicastDns
): PeerAdvertisementPort {
  return {
    async start(address, port, unavailable) {
      const marker = randomBytes(6).toString('hex'); // transient DNS label, not an entity ID
      const instance = `KeeCo-${marker}.${DEVICE_DISCOVERY_SERVICE}`;
      const host = `keeco-${marker}.local`;
      const records = (ttl: number): multicastDns.ResponseOutgoingPacket => ({
        answers: [
          { name: DEVICE_DISCOVERY_SERVICE, type: 'PTR', class: 'IN', ttl, data: instance },
          {
            name: instance,
            type: 'SRV',
            class: 'IN',
            ttl,
            data: { port, target: host, priority: 0, weight: 0 }
          },
          { name: instance, type: 'TXT', class: 'IN', ttl, data: [Buffer.from('v=1')] },
          { name: host, type: 'A', class: 'IN', ttl, data: address }
        ]
      });
      const mdns = factory({
        interface: address,
        bind: '0.0.0.0',
        type: 'udp4',
        loopback: false
      });
      let stopped = false;
      let ready = false;
      let timer: ReturnType<typeof setInterval> | undefined;
      let closePromise: Promise<void> | undefined;
      const close = () =>
        (closePromise ??= new Promise<void>((resolve) => {
          stopped = true;
          clearInterval(timer);
          const destroy = () =>
            queueMicrotask(() => {
              try {
                mdns.destroy(resolve);
              } catch {
                resolve();
              }
            });
          if (!ready) {
            destroy();
            return;
          }
          let ended = false;
          const finish = () => {
            if (!ended) {
              ended = true;
              clearTimeout(timeout);
              destroy();
            }
          };
          const timeout = setTimeout(finish, 500);
          try {
            mdns.respond(records(0), finish);
          } catch {
            finish();
          }
        }));
      await new Promise<void>((resolve, reject) => {
        const timeout = setTimeout(() => failed(), 3000);
        const failed = () => {
          clearTimeout(timeout);
          unavailable?.();
          void close();
          if (!ready) reject(new Error('peer_discovery_unavailable'));
        };
        mdns.on('error', failed);
        mdns.on('warning', failed);
        let lastResponse = 0;
        const announce = () => {
          if (stopped) return;
          try {
            mdns.respond(records(120), (error) => {
              if (error) failed();
            });
          } catch {
            failed();
          }
        };
        mdns.on('query', (packet) => {
          if (stopped || Date.now() - lastResponse < 100 || (packet.questions?.length ?? 0) > 64)
            return;
          if (
            packet.questions?.some((q) =>
              [DEVICE_DISCOVERY_SERVICE, instance.toLowerCase(), host].includes(
                q.name.toLowerCase().replace(/\.$/, '')
              )
            )
          ) {
            lastResponse = Date.now();
            announce();
          }
        });
        mdns.once('ready', () => {
          if (stopped) return;
          clearTimeout(timeout);
          ready = true;
          announce();
          if (!stopped) {
            timer = setInterval(announce, 60_000);
            resolve();
          } else reject(new Error('peer_discovery_unavailable'));
        });
      });
      return { close };
    }
  };
}
