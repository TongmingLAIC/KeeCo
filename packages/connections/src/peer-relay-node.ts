import { createWebSocketStream, WebSocket } from 'ws';
import type { Duplex } from 'node:stream';
import { setDefaultPeerRelaySocketFactory } from './peer-relay.js';

/** Node default socket factory. Importing this module registers it; the mobile
 * trusted bundle never imports this file and injects its own facility-backed
 * factory instead. */
setDefaultPeerRelaySocketFactory({
  connect: (url, protocols, headers) =>
    new WebSocket(url, protocols, {
      headers,
      maxPayload: 65536,
      handshakeTimeout: 5000,
      perMessageDeflate: false,
      followRedirects: false
    }),
  stream: (socket) => createWebSocketStream(socket, { highWaterMark: 32768 }) as Duplex
});

export { WebSocket as nodePeerRelayWebSocket };
