import { createServer } from 'node:http';
import { WebSocketServer } from 'ws';
import { nativeSockets } from './helpers/mobile-relay-sockets.js';
import { afterEach, expect, it, vi } from 'vitest';
import { newEntityId } from '@keeco/ids';
import { PeerRelayClient, PeerRelayHub } from '@keeco/connections';
import { mobileRelaySocketFactory } from '../apps/mobile/host/mobile-relay.js';
import type { TrustedSocketFacility } from '../apps/mobile/src/trusted-socket.js';

const cleanup: (() => Promise<void> | void)[] = [];
afterEach(async () => {
  for (const close of cleanup.splice(0).reverse()) await close();
  vi.useRealTimers();
});

it('delivers text and binary frames in wire order before a batched close', async () => {
  vi.useFakeTimers();
  const frames = [
    { kind: 'ready', protocol: 'keeco.device-relay.v4' },
    { kind: 'message', binary: true, data: Buffer.from('first').toString('base64') },
    { kind: 'message', binary: false, data: 'last' },
    { kind: 'closed' }
  ];
  const facility: TrustedSocketFacility = {
    call(operation) {
      return JSON.stringify({
        value: operation === 'open' ? 1 : operation === 'poll' ? frames.splice(0) : null
      });
    }
  };
  const socket = mobileRelaySocketFactory(facility).connect(
    new URL('wss://relay.example.test'),
    [],
    {}
  );
  cleanup.push(() => socket.terminate());
  const received: unknown[] = [];
  socket.on('message', (data, binary) =>
    received.push([binary ? Buffer.from(data as Uint8Array).toString() : data, binary])
  );
  socket.once('close', () => received.push('closed'));
  await vi.advanceTimersByTimeAsync(1);
  expect(received).toEqual([['first', true], ['last', false], 'closed']);
});

it('tracks pending byte writes until native acknowledgement', async () => {
  vi.useFakeTimers();
  const events: Record<string, unknown>[] = [{ kind: 'ready' }];
  const facility: TrustedSocketFacility = {
    call(operation, payload) {
      const input = JSON.parse(payload);
      if (operation === 'send') events.push({ kind: 'written', writeId: input.writeId });
      return JSON.stringify({
        value: operation === 'open' ? 1 : operation === 'poll' ? events.splice(0) : null
      });
    }
  };
  const socket = mobileRelaySocketFactory(facility).connect(
    new URL('wss://relay.example.test'),
    [],
    {}
  );
  cleanup.push(() => socket.terminate());
  await vi.advanceTimersByTimeAsync(1);
  socket.send('字');
  expect(socket.bufferedAmount).toBe(3);
  await vi.advanceTimersByTimeAsync(20);
  expect(socket.bufferedAmount).toBe(0);
});

it('reopens the phone control connection after a network change and releases it while idle', async () => {
  vi.useFakeTimers();
  const instanceId = newEntityId();
  const deviceId = newEntityId();
  const targetDeviceId = newEntityId();
  let sequence = 0;
  let controls = 0;
  const jobs = new Map<number, unknown[]>();
  const facility: TrustedSocketFacility = {
    call(operation, json) {
      const input = JSON.parse(json);
      if (operation === 'open') {
        const id = ++sequence;
        const control = input.url.endsWith('/device-relay');
        if (control) controls++;
        const message = control
          ? { version: 1, type: 'ready', instanceId, deviceId }
          : { version: 1, type: 'channel-ready' };
        jobs.set(id, [
          { kind: 'ready', protocol: input.protocols[0] },
          { kind: 'message', data: JSON.stringify(message) }
        ]);
        return JSON.stringify({ value: id });
      }
      if (operation === 'poll') return JSON.stringify({ value: jobs.get(input.id)!.splice(0) });
      if (operation === 'close') jobs.delete(input.id);
      if (operation === 'send' && controls > 1) {
        const { requestId } = JSON.parse(input.data);
        const reply = { version: 1, type: 'opened', requestId, channelId: newEntityId() };
        jobs.get(input.id)!.push({ kind: 'message', data: JSON.stringify(reply) });
      }
      return '{"value":null}';
    }
  };
  const client = new PeerRelayClient(
    {
      baseUrl: 'https://relay.example.test',
      instanceId,
      deviceId,
      outboundOnly: true,
      credential: async () => 'key'
    },
    async () => {},
    mobileRelaySocketFactory(facility)
  );
  cleanup.push(() => client.close());
  const started = client.start();
  await vi.advanceTimersByTimeAsync(1);
  await started;
  const channel = client.connect(targetDeviceId);
  await vi.advanceTimersByTimeAsync(5100);
  const stream = await channel;
  expect(controls).toBe(2);
  await vi.advanceTimersByTimeAsync(31000);
  expect(jobs.size).toBe(2);
  stream.destroy();
  await vi.advanceTimersByTimeAsync(31000);
  expect(jobs.size).toBe(0);
});

it('runs the relay client over the facility-backed socket factory against a real hub', async () => {
  const instanceId = newEntityId();
  const hub = new PeerRelayHub(
    ['stun:stun.example.test:3478'],
    [{ urls: 'turn:turn.example.test:3478', username: 'relay', credential: 'secret' }]
  );
  const server = createServer();
  const wss = new WebSocketServer({
    server,
    maxPayload: 65536,
    perMessageDeflate: false,
    handleProtocols: (protocols) =>
      protocols.has('keeco.device-relay.v4')
        ? 'keeco.device-relay.v4'
        : protocols.has('keeco.device-relay.v3')
          ? 'keeco.device-relay.v3'
          : false
  });
  const deviceId = newEntityId();
  wss.on('connection', (socket, req) => {
    if (req.headers.authorization !== 'Bearer key') {
      socket.terminate();
      return;
    }
    hub.control(socket, { instanceId, deviceId }, async () => true);
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  cleanup.push(async () => {
    hub.close();
    wss.close();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });
  const port = (server.address() as { port: number }).port;
  const native = nativeSockets();
  const factory = mobileRelaySocketFactory(native.facility);
  const client = new PeerRelayClient(
    {
      baseUrl: `http://127.0.0.1:${port}`,
      instanceId,
      deviceId,
      credential: async () => 'key'
    },
    async () => {},
    factory
  );
  cleanup.push(() => client.close());
  // The pump is timer based; wait for start to settle.
  await new Promise((resolve) => setTimeout(resolve, 100));
  await client.start();
  expect(client.controlSupported).toBe(true);
  expect(client.stunServers).toEqual(['stun:stun.example.test:3478']);
  expect(client.iceServers).toEqual([
    { urls: 'stun:stun.example.test:3478' },
    { urls: 'turn:turn.example.test:3478', username: 'relay', credential: 'secret' }
  ]);
  // The facility saw the v4 subprotocol offer and the bearer credential header.
  expect(native.opened[0]!.protocols).toContain('keeco.device-relay.v4');
  expect(native.opened[0]!.headers['authorization']).toBe('Bearer key');
}, 15000);
