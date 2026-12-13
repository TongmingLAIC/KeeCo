import type { FastifyInstance } from 'fastify';
import type { IncomingMessage } from 'node:http';
import type { Duplex } from 'node:stream';
import { WebSocketServer } from 'ws';
import type { DeviceAccess } from '@keeco/identity';
import {
  PeerRelayHub,
  PEER_RELAY_PATH,
  PEER_RELAY_PROTOCOL,
  PEER_RELAY_BOOTSTRAP_PROTOCOL,
  PEER_RELAY_CONNECTIVITY_PROTOCOL,
  PEER_RELAY_ICE_PROTOCOL,
  type PeerRelayIceServer
} from '@keeco/connections';

export function isPeerRelayPath(path: string): boolean {
  return path === PEER_RELAY_PATH || /^\/api\/v1\/device-relay\/channel\/[a-f0-9-]{36}$/.test(path);
}

/** Isolated bounded WS receiver; original cloud device credentials authorize every connection. */
export function registerPeerRelayRoutes(
  app: FastifyInstance,
  access: DeviceAccess,
  stunServers: string[] = [],
  iceServers: PeerRelayIceServer[] = []
) {
  const hub = new PeerRelayHub(stunServers, iceServers);
  const server = new WebSocketServer({
    noServer: true,
    maxPayload: 65536,
    perMessageDeflate: false,
    handleProtocols: (protocols) =>
      protocols.has(PEER_RELAY_ICE_PROTOCOL)
        ? PEER_RELAY_ICE_PROTOCOL
        : protocols.has(PEER_RELAY_CONNECTIVITY_PROTOCOL)
          ? PEER_RELAY_CONNECTIVITY_PROTOCOL
          : protocols.has(PEER_RELAY_BOOTSTRAP_PROTOCOL)
            ? PEER_RELAY_BOOTSTRAP_PROTOCOL
            : protocols.has(PEER_RELAY_PROTOCOL)
              ? PEER_RELAY_PROTOCOL
              : false
  });
  let closed = false;
  app.addHook('preClose', async () => {
    closed = true;
    hub.close();
    for (const client of server.clients) client.terminate();
    server.close();
  });
  return {
    upgrade(request: IncomingMessage, socket: Duplex, head: Buffer) {
      const key = /^Bearer ([A-Za-z0-9_-]+)$/.exec(request.headers.authorization ?? '')?.[1];
      const path = request.url ?? '';
      if (closed || !key || request.headers.origin || !isPeerRelayPath(path)) {
        socket.destroy();
        return;
      }
      const timeout = setTimeout(() => socket.destroy(), 5000);
      void access
        .identity(key)
        .then((identity) => {
          clearTimeout(timeout);
          if (closed || !identity || socket.destroyed) {
            socket.destroy();
            return;
          }
          server.handleUpgrade(request, socket, head, (ws) => {
            const principal = { deviceId: identity.deviceId, instanceId: identity.instanceId };
            const valid = async () => {
              const live = await access.identity(key);
              return (
                live?.deviceId === principal.deviceId && live.instanceId === principal.instanceId
              );
            };
            if (path === PEER_RELAY_PATH) hub.control(ws, principal, valid);
            else hub.channel(ws, path.split('/').at(-1)!, principal, valid);
          });
        })
        .catch(() => {
          clearTimeout(timeout);
          socket.destroy();
        });
    }
  };
}
