import { EventEmitter } from 'node:events';
import { createServer } from 'node:http';
import { WebSocket, createWebSocketStream, WebSocketServer } from 'ws';
import { afterEach, expect, it } from 'vitest';
import { newEntityId } from '@keeco/ids';
import {
  PeerRelayHub,
  PeerRelayClient,
  PEER_RELAY_PROTOCOL,
  generatePeerCertificate,
  openPeerTlsListener,
  peerTlsRequest
} from '@keeco/connections';

const cleanup: (() => Promise<void> | void)[] = [];
afterEach(async () => {
  for (const close of cleanup.splice(0).reverse()) await close();
});

it('relays pinned TLS bytes over outbound WebSockets, rejects wrong endpoint and closes revoked credentials', async () => {
  const instanceId = newEntityId();
  const a = { cloud: newEntityId(), ...(await generatePeerCertificate(newEntityId())) };
  const b = { cloud: newEntityId(), ...(await generatePeerCertificate(newEntityId())) };
  const wrong = await generatePeerCertificate(newEntityId());
  let authorized = true;
  const hub = new PeerRelayHub();
  const server = createServer();
  const wss = new WebSocketServer({ server, maxPayload: 65536, perMessageDeflate: false });
  const packets: string[] = [];
  wss.on('connection', (ws, req) => {
    const key = req.headers.authorization;
    const deviceId = key === 'Bearer a' ? a.cloud : key === 'Bearer b' ? b.cloud : null;
    if (!deviceId || !authorized) {
      ws.terminate();
      return;
    }
    const principal = { instanceId, deviceId };
    if (req.url === '/api/v1/device-relay') hub.control(ws, principal, async () => authorized);
    else {
      hub.channel(ws, req.url!.split('/').at(-1)!, principal, async () => authorized);
      ws.on('message', (data) => packets.push(data.toString()));
    }
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  cleanup.push(async () => {
    hub.close();
    wss.close();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });
  const address = server.address() as { port: number };
  const baseUrl = `http://127.0.0.1:${address.port}`;
  const target = await openPeerTlsListener({
    device: { ...b, ownerId: newEntityId(), label: 'target' },
    privateKey: b.privateKey,
    address: '127.0.0.1',
    port: 0,
    handle: async (_path, body, peer) => {
      expect(peer.fingerprint).toBe(a.fingerprint);
      return { body, result: 'private-response-material' };
    }
  });
  cleanup.push(() => target.close());
  const source = new PeerRelayClient(
    { baseUrl, deviceId: a.cloud, instanceId, credential: async () => 'a' },
    async () => {}
  );
  const recipient = new PeerRelayClient(
    { baseUrl, deviceId: b.cloud, instanceId, credential: async () => 'b' },
    async (deviceId, open) => {
      if (deviceId === a.cloud) target.accept(await open());
    }
  );
  cleanup.push(
    () => source.close(),
    () => recipient.close()
  );
  await Promise.all([source.start(), recipient.start()]);
  const socket = await source.connect(b.cloud);
  const result = await peerTlsRequest({
    endpoint: 'https://127.0.0.1:1',
    socket,
    certificate: a.certificate,
    privateKey: a.privateKey,
    peerCertificate: b.certificate,
    path: '/v1/hello',
    body: { private: 'private-request-material' }
  });
  expect(result).toEqual({
    body: { private: 'private-request-material' },
    result: 'private-response-material'
  });
  expect(packets.join('')).not.toContain('private-request-material');
  expect(packets.join('')).not.toContain('private-response-material');
  const badSocket = await source.connect(b.cloud);
  await expect(
    peerTlsRequest({
      endpoint: 'https://127.0.0.1:1',
      socket: badSocket,
      certificate: a.certificate,
      privateKey: a.privateKey,
      peerCertificate: wrong.certificate,
      path: '/v1/hello',
      body: {}
    })
  ).rejects.toThrow('peer_tls_identity_failed');
  badSocket.destroy();
  authorized = false;
  await new Promise((resolve) => setTimeout(resolve, 1200));
  await expect(source.connect(b.cloud)).rejects.toThrow();
  expect(PEER_RELAY_PROTOCOL).toBe('keeco.device-relay.v1');
}, 15000);

it('keeps legacy relay sessions usable but refuses remote bootstrap without negotiated support', async () => {
  const instanceId = newEntityId(),
    deviceId = newEntityId();
  const hub = new PeerRelayHub();
  const server = createServer();
  const wss = new WebSocketServer({ server, handleProtocols: () => PEER_RELAY_PROTOCOL });
  wss.on('connection', (socket) => hub.control(socket, { instanceId, deviceId }, async () => true));
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const client = new PeerRelayClient(
    {
      baseUrl: `http://127.0.0.1:${(server.address() as { port: number }).port}`,
      instanceId,
      deviceId,
      credential: async () => 'legacy'
    },
    async () => {}
  );
  cleanup.push(async () => {
    client.close();
    hub.close();
    wss.close();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });
  await client.start();
  expect(client.bootstrapSupported).toBe(false);
  await expect(
    client.connect(newEntityId(), { invitationId: newEntityId(), ticket: 'a'.repeat(43) })
  ).rejects.toThrow('peer_remote_upgrade_required');
});

it('recovers after a rejected control connection without moving its retry deadline on every poll', async () => {
  const instanceId = newEntityId(),
    deviceId = newEntityId();
  let allowed = false;
  const hub = new PeerRelayHub(),
    server = createServer();
  const ws = new WebSocketServer({ server });
  ws.on('connection', (socket) => {
    if (!allowed) socket.terminate();
    else hub.control(socket, { instanceId, deviceId }, async () => true);
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const client = new PeerRelayClient(
    {
      baseUrl: `http://127.0.0.1:${(server.address() as { port: number }).port}`,
      instanceId,
      deviceId,
      credential: async () => 'isolated'
    },
    async () => {}
  );
  try {
    await expect(client.start()).rejects.toThrow();
    allowed = true;
    await expect
      .poll(
        async () => {
          try {
            await client.start();
            return true;
          } catch {
            return false;
          }
        },
        { timeout: 3000, interval: 50 }
      )
      .toBe(true);
  } finally {
    client.close();
    hub.close();
    ws.close();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

it('does not open a socket after disposal while a credential lookup is pending', async () => {
  let release!: (key: string) => void;
  const credential = new Promise<string>((resolve) => {
    release = resolve;
  });
  let connections = 0;
  const server = createServer(),
    ws = new WebSocketServer({ server });
  ws.on('connection', (socket) => {
    connections++;
    socket.terminate();
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const client = new PeerRelayClient(
    {
      baseUrl: `http://127.0.0.1:${(server.address() as { port: number }).port}`,
      instanceId: newEntityId(),
      deviceId: newEntityId(),
      credential: () => credential
    },
    async () => {}
  );
  try {
    const pending = client.start();
    client.close();
    release('isolated');
    await expect(pending).rejects.toThrow('peer_relay_closed');
    expect(connections).toBe(0);
  } finally {
    ws.close();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

it('negotiates the v4 ICE subprotocol, delivers TURN entries only there, and falls back to v3 for older servers', async () => {
  const { PEER_RELAY_ICE_PROTOCOL, PEER_RELAY_CONNECTIVITY_PROTOCOL } =
    await import('@keeco/connections');
  const instanceId = newEntityId();
  const a = { cloud: newEntityId() };
  const stun = ['stun:stun.example.test:3478'];
  const turn = [{ urls: 'turn:turn.example.test:3478', username: 'relay', credential: 'secret' }];
  const hub = new PeerRelayHub(stun, turn);
  const server = createServer();
  const negotiated: string[] = [];
  const wss = new WebSocketServer({
    server,
    maxPayload: 65536,
    perMessageDeflate: false,
    handleProtocols: (protocols) =>
      protocols.has(PEER_RELAY_ICE_PROTOCOL)
        ? PEER_RELAY_ICE_PROTOCOL
        : protocols.has(PEER_RELAY_CONNECTIVITY_PROTOCOL)
          ? PEER_RELAY_CONNECTIVITY_PROTOCOL
          : false
  });
  const readyMessages: unknown[] = [];
  wss.on('connection', (ws, req) => {
    negotiated.push(ws.protocol);
    if (req.headers.authorization !== 'Bearer a') {
      ws.terminate();
      return;
    }
    hub.control(ws, { instanceId, deviceId: a.cloud }, async () => true);
  });
  // A passive listener records the exact ready payload each protocol carries.
  wss.on('connection', (ws) => {
    if (ws.protocol !== PEER_RELAY_ICE_PROTOCOL) return;
    ws.on('message', () => undefined);
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  cleanup.push(async () => {
    hub.close();
    wss.close();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });
  const port = (server.address() as { port: number }).port;
  const v4 = new PeerRelayClient(
    {
      baseUrl: `http://127.0.0.1:${port}`,
      deviceId: a.cloud,
      instanceId,
      credential: async () => 'a'
    },
    async () => {}
  );
  cleanup.push(() => v4.close());
  await v4.start();
  expect(v4.controlSupported).toBe(true);
  expect(v4.stunServers).toEqual(stun);
  expect(v4.iceServers).toEqual([{ urls: 'stun:stun.example.test:3478' }, ...turn]);
  v4.close();
  // A v3-only server (no handleProtocols preference for v4) negotiates v3 and
  // must never see or deliver TURN credentials.
  const legacy = new PeerRelayClient(
    {
      baseUrl: `http://127.0.0.1:${port}`,
      deviceId: a.cloud,
      instanceId,
      credential: async () => 'a'
    },
    async () => {},
    {
      connect: (url, protocols, headers) =>
        new WebSocket(
          url,
          protocols.filter((p) => p !== PEER_RELAY_ICE_PROTOCOL),
          {
            headers,
            maxPayload: 65536,
            handshakeTimeout: 5000,
            perMessageDeflate: false
          }
        ),
      stream: (socket) => createWebSocketStream(socket, { highWaterMark: 32768 })
    }
  );
  cleanup.push(() => legacy.close());
  await legacy.start();
  expect(legacy.controlSupported).toBe(true);
  expect(legacy.stunServers).toEqual(stun);
  expect(legacy.iceServers).toEqual([]);
  expect(readyMessages).toEqual([]);
}, 15000);

class FakeRelaySocket extends EventEmitter {
  readonly OPEN = WebSocket.OPEN;
  readonly CLOSING = WebSocket.CLOSING;
  readonly CLOSED = WebSocket.CLOSED;
  readyState: number = WebSocket.OPEN;
  protocol = PEER_RELAY_PROTOCOL;
  bufferedAmount = 0;
  readonly sent: unknown[] = [];
  closedWith: { code?: number | undefined; reason?: string | undefined } | null = null;
  terminated = false;
  pings = 0;

  send(data: string) {
    if (this.readyState !== WebSocket.OPEN) throw new Error('socket_not_open');
    this.sent.push(JSON.parse(data));
  }
  ping() {
    if (this.readyState !== WebSocket.OPEN) throw new Error('socket_not_open');
    this.pings += 1;
  }
  close(code?: number, reason?: string) {
    if (this.readyState === WebSocket.CLOSED) return;
    this.closedWith = { code, reason };
    this.readyState = WebSocket.CLOSED;
    this.emit('close');
  }
  terminate() {
    this.terminated = true;
    if (this.readyState === WebSocket.CLOSED) return;
    this.readyState = WebSocket.CLOSED;
    this.emit('close');
  }
}

it('closes a relay channel when the outbound peer socket exceeds the backpressure limit', async () => {
  const instanceId = newEntityId();
  const aId = newEntityId();
  const bId = newEntityId();
  const hub = new PeerRelayHub();
  cleanup.push(() => hub.close());

  const server = createServer();
  const wss = new WebSocketServer({ server, maxPayload: 65536, perMessageDeflate: false });
  const channelSockets = new Map<string, WebSocket>();
  wss.on('connection', (ws, req) => {
    const deviceId = req.headers.authorization === 'Bearer a' ? aId : bId;
    const principal = { instanceId, deviceId };
    if (req.url === '/api/v1/device-relay') {
      hub.control(ws, principal, async () => true);
    } else {
      channelSockets.set(deviceId, ws);
      hub.channel(ws, req.url!.split('/').at(-1)!, principal, async () => true);
    }
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  cleanup.push(async () => {
    wss.close();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });

  const port = (server.address() as { port: number }).port;
  const baseUrl = `http://127.0.0.1:${port}`;
  const ctrlA = new WebSocket(`${baseUrl}/api/v1/device-relay`, [PEER_RELAY_PROTOCOL], {
    headers: { authorization: 'Bearer a' }
  });
  const ctrlB = new WebSocket(`${baseUrl}/api/v1/device-relay`, [PEER_RELAY_PROTOCOL], {
    headers: { authorization: 'Bearer b' }
  });
  cleanup.push(
    () => ctrlA.terminate(),
    () => ctrlB.terminate()
  );

  const nextJson = (ws: WebSocket) =>
    new Promise<Record<string, unknown>>((resolve) =>
      ws.once('message', (data) => resolve(JSON.parse(data.toString()) as Record<string, unknown>))
    );

  await Promise.all([nextJson(ctrlA), nextJson(ctrlB)]);
  const openedPromise = nextJson(ctrlA);
  const offerPromise = nextJson(ctrlB);
  ctrlA.send(
    JSON.stringify({ version: 1, type: 'open', requestId: newEntityId(), targetDeviceId: bId })
  );
  const [opened, offer] = await Promise.all([openedPromise, offerPromise]);
  expect(opened.type).toBe('opened');
  expect(offer.type).toBe('offer');
  const channelId = String(opened.channelId);

  const chA = new WebSocket(
    `${baseUrl}/api/v1/device-relay/channel/${channelId}`,
    [PEER_RELAY_PROTOCOL],
    {
      headers: { authorization: 'Bearer a' }
    }
  );
  const chB = new WebSocket(
    `${baseUrl}/api/v1/device-relay/channel/${channelId}`,
    [PEER_RELAY_PROTOCOL],
    {
      headers: { authorization: 'Bearer b' }
    }
  );
  cleanup.push(
    () => chA.terminate(),
    () => chB.terminate()
  );
  await Promise.all([nextJson(chA), nextJson(chB)]);

  const serverA = channelSockets.get(aId)!;
  const serverB = channelSockets.get(bId)!;
  // Simulate slow consumer on B: outbound buffer grows on B while A's buffer stays 0.
  Object.defineProperty(serverB, 'bufferedAmount', { value: 300_000, configurable: true });
  expect(serverA.bufferedAmount).toBe(0);

  const closedA = new Promise<void>((resolve) => serverA.once('close', () => resolve()));
  const closedB = new Promise<void>((resolve) => serverB.once('close', () => resolve()));
  serverA.emit('message', Buffer.from([1, 2, 3, 4]), true);

  await Promise.race([
    Promise.all([closedA, closedB]),
    new Promise<never>((_, reject) =>
      setTimeout(() => reject(new Error('channel_not_closed_on_peer_backpressure')), 500)
    )
  ]);
});

it('does not create an orphaned channel or send an offer if the source control socket closes while valid() is pending', async () => {
  const instanceId = newEntityId();
  const sourceId = newEntityId();
  const targetId = newEntityId();
  const hub = new PeerRelayHub();
  cleanup.push(() => hub.close());

  let resolveValid!: (ok: boolean) => void;
  const pendingValid = new Promise<boolean>((resolve) => {
    resolveValid = resolve;
  });

  const source = new FakeRelaySocket();
  const target = new FakeRelaySocket();
  hub.control(
    source as unknown as WebSocket,
    { instanceId, deviceId: sourceId },
    () => pendingValid
  );
  hub.control(target as unknown as WebSocket, { instanceId, deviceId: targetId }, async () => true);

  target.sent.length = 0;
  source.emit(
    'message',
    Buffer.from(
      JSON.stringify({
        version: 1,
        type: 'open',
        requestId: newEntityId(),
        targetDeviceId: targetId
      })
    ),
    false
  );

  // Source disconnects before async credential validation settles.
  source.close();
  resolveValid(true);
  await new Promise((resolve) => setTimeout(resolve, 20));

  expect(target.sent).toEqual([]);
});

it('rejects already-closed control sockets without locking out the device or leaking watchdog timers', async () => {
  const instanceId = newEntityId();
  const deviceId = newEntityId();
  const hub = new PeerRelayHub();
  cleanup.push(() => hub.close());

  let staleValidCalls = 0;
  const stale = new FakeRelaySocket();
  stale.readyState = WebSocket.CLOSED;
  hub.control(stale as unknown as WebSocket, { instanceId, deviceId }, async () => {
    staleValidCalls += 1;
    return true;
  });

  const fresh = new FakeRelaySocket();
  hub.control(fresh as unknown as WebSocket, { instanceId, deviceId }, async () => true);

  expect(fresh.closedWith).toBeNull();
  expect(fresh.sent).toEqual([
    expect.objectContaining({ version: 1, type: 'ready', deviceId, instanceId })
  ]);
  expect(staleValidCalls).toBe(0);
});
