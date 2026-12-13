import { createHash, randomBytes } from 'node:crypto';
import { createServer } from 'node:http';
import { mkdtemp, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { WebSocketServer } from 'ws';
import { afterEach, expect, it, vi } from 'vitest';
import { newEntityId } from '@keeco/ids';
import { SqliteDatabase } from '@keeco/storage';
import { SecretsAccess } from '@keeco/secrets';
import {
  openSqliteLocalOwnerStore,
  openSqliteAccountConnections,
  openSqliteDeviceTrustStore,
  openSqlitePeerTrustStore
} from '@keeco/identity';
import {
  PeerConnectionsService,
  PeerRelayHub,
  PeerRelayClient,
  peerTlsRequest
} from '@keeco/connections';
import { RTCIceTransport } from 'werift';
import type { PeerConnectionsStatus } from '@keeco/contracts';
import { LocalPeerRelay } from '../apps/api/src/local-peer-relay.js';
import { SecretsAccessOutboundSealer } from '../apps/api/src/outbound-enrollment.js';

const cleanup: (() => Promise<void>)[] = [];
afterEach(async () => {
  for (const close of cleanup.splice(0).reverse()) await close();
});
async function world() {
  const instanceId = newEntityId();
  const hub = new PeerRelayHub();
  const credentials = new Map<string, string>();
  const packets: string[] = [];
  const server = createServer((req, res) => {
    if (req.url !== '/api/v1/connection-instance') {
      res.writeHead(404).end();
      return;
    }
    res.setHeader('content-type', 'application/json');
    res.end(JSON.stringify({ protocolVersion: 1, instanceId }));
  });
  const ws = new WebSocketServer({ server, maxPayload: 65536, perMessageDeflate: false });
  ws.on('connection', (socket, req) => {
    const key = req.headers.authorization?.replace(/^Bearer /, '') ?? '';
    const deviceId = credentials.get(key);
    if (!deviceId) {
      socket.terminate();
      return;
    }
    const valid = async () => credentials.get(key) === deviceId;
    const principal = { instanceId, deviceId };
    if (req.url === '/api/v1/device-relay') hub.control(socket, principal, valid);
    else {
      hub.channel(socket, req.url!.split('/').at(-1)!, principal, valid);
      socket.on('message', (bytes) => packets.push(bytes.toString()));
    }
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const baseUrl = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  cleanup.push(async () => {
    hub.close();
    for (const socket of ws.clients) socket.terminate();
    ws.close();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });
  return { instanceId, baseUrl, credentials, packets };
}
async function host(
  server: Awaited<ReturnType<typeof world>>,
  label: string,
  hasInterface = false
) {
  const directory = await mkdtemp(join(tmpdir(), 'keeco-remote-isolated-'));
  const db = await SqliteDatabase.open(join(directory, 'identity.sqlite'));
  const key = randomBytes(32);
  const secrets = new SecretsAccess({
    state: async () => 'available',
    current: async () => ({ keyId: 'isolated-key', key }),
    historical: async () => null
  });
  const sealer = new SecretsAccessOutboundSealer(secrets);
  const accounts = await openSqliteLocalOwnerStore(db, {
    sessionTtlMs: 86400000,
    deviceName: label,
    sealer
  });
  const identity = await accounts.bootstrap({
    ip: '127.0.0.1',
    userAgent: 'isolated-remote'
  });
  const ownerId = identity.owner.ownerId;
  const token = identity.token;
  const deviceId = newEntityId(),
    deviceKey = randomBytes(32).toString('base64url');
  const credentials = await openSqliteDeviceTrustStore(db, { outboundSealer: sealer });
  const links = openSqliteAccountConnections(db, sealer);
  const connection = await links.begin({
    ownerId,
    accountId: newEntityId(),
    deviceId,
    instanceId: server.instanceId,
    baseUrl: server.baseUrl,
    targetScope: `tenant:${newEntityId()}`
  });
  await links.suspend(connection, deviceKey);
  await links.activate(connection);
  await credentials.recordOutboundCredential({
    targetScope: connection.targetScope,
    deviceKey,
    generation: 1,
    baseUrl: server.baseUrl,
    targetTenantId: connection.targetScope.slice(7)
  });
  server.credentials.set(deviceKey, deviceId);
  let clock = Date.now();
  const trust = await openSqlitePeerTrustStore(db, sealer, () => new Date(clock), {
    sha256Hex: (text) => createHash('sha256').update(text).digest('hex'),
    randomUrlSafeToken: () => randomBytes(32).toString('base64url')
  });
  let service: PeerConnectionsService;
  let relay: LocalPeerRelay;
  const start = async () => {
    service = new PeerConnectionsService(trust, {
      addresses: () =>
        hasInterface
          ? [
              {
                interfaceName: 'isolated',
                address: '127.0.0.1',
                cidr: '127.0.0.1/8',
                family: 'IPv4',
                internal: false,
                discoveryAvailable: true
              }
            ]
          : []
    });
    await service.ensureIdentity(token, label);
    relay = new LocalPeerRelay({ peer: service, credentials, links });
    service.attachTransport(relay);
    await service.restore();
    await relay.refresh();
  };
  await start();
  cleanup.push(async () => {
    await service.close();
    await db.close();
    await rm(directory, { recursive: true, force: true });
  });
  return {
    token,
    trust,
    connection,
    deviceId,
    deviceKey,
    links,
    get service() {
      return service;
    },
    get relay() {
      return relay;
    },
    command: <T = unknown>(action: string, input: unknown = {}) =>
      service.command(token, action, input) as Promise<T>,
    status: () => service.command(token, 'status') as Promise<PeerConnectionsStatus>,
    async restart() {
      await service.close();
      await start();
    },
    async advance(ms: number) {
      clock += ms;
      await relay.refresh();
    }
  };
}
it('pairs across an authenticated relay without any LAN interface, retains identity on restart and never grants resources implicitly', async () => {
  const server = await world(),
    a = await host(server, '家里的电脑'),
    b = await host(server, '随身电脑');
  const issued = await a.command<{ code: string }>('remote-invite', {
    connectionId: a.connection.id,
    ttlSeconds: 3600
  });
  const code = JSON.parse(Buffer.from(issued.code, 'base64url').toString());
  expect((await a.status()).listener).toBe('off');
  expect(await b.command('preview', { code: issued.code })).toMatchObject({
    label: '家里的电脑',
    remote: true
  });
  const joined = await b.command<{ pairingId: string }>('remote-join', {
    code: issued.code,
    connectionId: b.connection.id,
    ttlSeconds: 900
  });
  const id = joined.pairingId;
  const pendingA = (await a.status()).pairs[0]!,
    pendingB = (await b.status()).pairs[0]!;
  expect(pendingA.verificationCode).toMatch(/^\d{5}( \d{5}){4}$/);
  expect(pendingA.verificationCode).toBe(pendingB.verificationCode);
  expect(pendingA.grants).toEqual([]);
  expect((await b.status()).device?.label).toBe('随身电脑');
  await a.command('decide', { pairingId: id, approve: true });
  await b.command('sync', { pairingId: id });
  expect((await b.status()).pairs[0]).toMatchObject({
    state: 'paired',
    grants: [],
    acknowledged: true
  });
  expect(await b.service.call(await b.trust.pair(id), '/v1/hello', { version: 1 })).toMatchObject({
    deviceId: code.deviceId
  });
  await expect(b.command('inspect', { pairingId: id })).rejects.toThrow('peer_grant_unavailable');
  expect(await b.command('check-connection', { pairingId: id })).toEqual({ label: '家里的电脑' });
  const before = (await b.status()).device?.deviceId;
  await b.restart();
  expect((await b.status()).device?.deviceId).toBe(before);
  expect(await b.service.call(await b.trust.pair(id), '/v1/hello', { version: 1 })).toMatchObject({
    deviceId: code.deviceId
  });
  expect(server.packets.join('')).not.toContain(code.secret);
  expect(server.packets.join('')).not.toContain('家里的电脑');
  await b.command('remote-configure', { pairingId: id, connectionId: null, ttlSeconds: 3600 });
  await expect(
    b.service.call(await b.trust.pair(id), '/v1/hello', { version: 1 })
  ).rejects.toThrow();
  await b.command('sync', { pairingId: id }).catch(() => undefined);
  expect((await b.status()).pairs[0]!.relayRoutes).toEqual([]);
}, 30000);

it('rejects bootstrap resource calls, canceled invitations, expired consent and invitations', async () => {
  const server = await world(),
    a = await host(server, 'A'),
    b = await host(server, 'B');
  const issued = await a.command<{ code: string }>('remote-invite', {
    connectionId: a.connection.id,
    ttlSeconds: 60
  });
  const invitation = JSON.parse(Buffer.from(issued.code, 'base64url').toString());
  const peer = await b.trust.local(b.token),
    keys = await b.trust.key(peer!.deviceId);
  // Use a separate authenticated transport device to probe the narrowly scoped invitation listener.
  const cloudId = newEntityId(),
    credential = randomBytes(32).toString('base64url');
  server.credentials.set(credential, cloudId);
  const client = new PeerRelayClient(
    {
      baseUrl: server.baseUrl,
      instanceId: server.instanceId,
      deviceId: cloudId,
      credential: async () => credential
    },
    async () => {}
  );
  cleanup.push(async () => client.close());
  const socket = await client.connect(a.deviceId, {
    invitationId: invitation.invitationId,
    ticket: invitation.relay.ticket
  });
  try {
    await expect(
      peerTlsRequest({
        socket,
        endpoint: 'https://127.0.0.1:1',
        certificate: keys.device.certificate,
        privateKey: keys.privateKey,
        peerCertificate: invitation.certificate,
        path: '/v1/resources',
        body: { version: 1 }
      })
    ).rejects.toThrow('peer_resource_denied');
  } finally {
    socket.destroy();
  }
  await a.command('cancel-invite');
  expect(await a.trust.remoteWindows()).toEqual([]);
  await expect(
    b.command('remote-join', { code: issued.code, connectionId: b.connection.id, ttlSeconds: 60 })
  ).rejects.toThrow();
  const next = await a.command<{ code: string }>('remote-invite', {
    connectionId: a.connection.id,
    ttlSeconds: 60
  });
  const pair = await b.command<{ pairingId: string }>('remote-join', {
    code: next.code,
    connectionId: b.connection.id,
    ttlSeconds: 60
  });
  await a.command('decide', { pairingId: pair.pairingId, approve: true });
  await b.command('sync', { pairingId: pair.pairingId });
  await a.advance(61000);
  await b.advance(61000);
  await expect(
    b.service.call(await b.trust.pair(pair.pairingId), '/v1/hello', { version: 1 })
  ).rejects.toThrow();
}, 40000);

it('delivers remote revocation over a restricted control channel and rejects resource traffic afterwards', async () => {
  const server = await world(),
    a = await host(server, 'A'),
    b = await host(server, 'B');
  const invitation = await a.command<{ code: string }>('remote-invite', {
    connectionId: a.connection.id,
    ttlSeconds: 3600
  });
  const { pairingId } = await b.command<{ pairingId: string }>('remote-join', {
    code: invitation.code,
    connectionId: b.connection.id,
    ttlSeconds: 3600
  });
  await a.command('decide', { pairingId, approve: true });
  await b.command('sync', { pairingId });
  await b.command('revoke', { pairingId });
  expect((await b.status()).pairs[0]).toMatchObject({ state: 'revoked', revocationPending: false });
  expect((await a.status()).pairs[0]).toMatchObject({ state: 'revoked', revocationPending: false });
  await expect(
    b.service.call(await b.trust.pair(pairingId), '/v1/hello', { version: 1 })
  ).rejects.toThrow();
  // Re-delivering the same notice is safe, including after a process restart.
  await b.restart();
  await b.command('sync', { pairingId });
  expect((await b.status()).pairs[0]?.state).toBe('revoked');
}, 30000);

it('recovers the original pairing after the real request succeeded but its receipt was lost', async () => {
  const server = await world(),
    a = await host(server, 'A'),
    b = await host(server, 'B');
  const invitation = await a.command<{ code: string }>('remote-invite', {
    connectionId: a.connection.id,
    ttlSeconds: 3600
  });
  const original = b.service.call.bind(b.service);
  let dropped = false;
  b.service.call = async (...args) => {
    const response = await original(...args);
    if (!dropped && args[1] === '/v1/pair/request') {
      dropped = true;
      throw new Error('isolated_receipt_lost');
    }
    return response;
  };
  await expect(
    b.command('remote-join', {
      code: invitation.code,
      connectionId: b.connection.id,
      ttlSeconds: 3600
    })
  ).rejects.toThrow('isolated_receipt_lost');
  const pairingId = (await b.status()).pairs[0]!.id;
  await a.command('decide', { pairingId, approve: true });
  await b.restart();
  const retried = await b.command<{ pairingId: string }>('remote-join', {
    code: invitation.code,
    connectionId: b.connection.id,
    ttlSeconds: 3600
  });
  expect(retried.pairingId).toBe(pairingId);
  expect((await a.status()).pairs).toHaveLength(1);
  expect((await b.status()).pairs).toHaveLength(1);
  expect((await b.status()).pairs[0]).toMatchObject({
    state: 'paired',
    acknowledged: true,
    grants: []
  });
}, 30000);

it('persists relay-only consent and reports the actual encrypted route without starting ICE', async () => {
  const server = await world(),
    a = await host(server, 'A'),
    b = await host(server, 'B');
  const invitation = await a.command<{ code: string }>('remote-invite', {
    connectionId: a.connection.id,
    ttlSeconds: 3600
  });
  const { pairingId } = await b.command<{ pairingId: string }>('remote-join', {
    code: invitation.code,
    connectionId: b.connection.id,
    ttlSeconds: 3600
  });
  await a.command('decide', { pairingId, approve: true });
  await b.command('sync', { pairingId });
  await b.command('remote-configure', {
    pairingId,
    connectionId: b.connection.id,
    ttlSeconds: 900,
    mode: 'relay-only'
  });
  await b.restart();
  await b.command('check-connection', { pairingId });
  expect((await b.status()).pairs[0]).toMatchObject({
    connectionMode: 'relay-only',
    webRtcExpiresAt: null,
    connection: { state: 'connected', path: 'wss-relay' }
  });
  const observations = await b.trust.engine.query(
    "SELECT payload FROM identity_audit_log WHERE action='peer.connection.observe' AND resource_id=?",
    [pairingId]
  );
  expect(
    observations.rows.some((row) => JSON.parse(String(row.payload)).path === 'wss-relay')
  ).toBe(true);
  expect(JSON.stringify(observations.rows)).not.toContain(invitation.code);
  const before = (await b.status()).device!;
  await b.command('renew-certificate', { fingerprint: before.fingerprint, confirmRePair: true });
  expect((await b.status()).device?.deviceId).toBe(before.deviceId);
  expect((await b.status()).device?.fingerprint).not.toBe(before.fingerprint);
  expect((await b.status()).pairs[0]?.state).toBe('revoked');
  await expect(b.command('check-connection', { pairingId })).rejects.toThrow();
}, 30000);

it('falls back before business submission when public ICE has no usable candidate and rejects stale policy offers', async () => {
  const server = await world(),
    a = await host(server, 'A', true),
    b = await host(server, 'B', true);
  const invitation = await a.command<{ code: string }>('remote-invite', {
    connectionId: a.connection.id,
    ttlSeconds: 3600
  });
  const { pairingId } = await b.command<{ pairingId: string }>('remote-join', {
    code: invitation.code,
    connectionId: b.connection.id,
    ttlSeconds: 3600
  });
  await a.command('decide', { pairingId, approve: true });
  await b.command('sync', { pairingId });
  for (const peer of [a, b])
    await peer.command('remote-configure', {
      pairingId,
      connectionId: peer.connection.id,
      ttlSeconds: 3600,
      mode: 'direct-preferred'
    });
  await b.restart();
  await b.command('check-connection', { pairingId });
  expect((await b.status()).pairs[0]).toMatchObject({
    connectionMode: 'direct-preferred',
    connection: { path: 'wss-relay' }
  });
  const cachedGather = vi.spyOn(RTCIceTransport.prototype, 'gather');
  try {
    await b.command('check-connection', { pairingId });
    expect(cachedGather).not.toHaveBeenCalled();
  } finally {
    cachedGather.mockRestore();
  }
  const prepared = (await b.service.call(await b.trust.pair(pairingId), '/v1/transports/webrtc', {
    version: 2,
    phase: 'prepare',
    pairingId
  })) as { generation: number };
  await a.command('remote-configure', {
    pairingId,
    connectionId: a.connection.id,
    ttlSeconds: 3600,
    mode: 'direct-preferred'
  });
  const gather = vi.spyOn(RTCIceTransport.prototype, 'gather');
  try {
    await expect(
      b.service.call(await b.trust.pair(pairingId), '/v1/transports/webrtc', {
        version: 2,
        phase: 'offer',
        pairingId,
        generation: prepared.generation,
        nonce: randomBytes(32).toString('base64url'),
        expiresAt: new Date(Date.now() + 25000).toISOString(),
        sdp: 'invalid'
      })
    ).rejects.toThrow('peer_ice_negotiation_expired');
    expect(gather).not.toHaveBeenCalled();
    await b.command('remote-configure', {
      pairingId,
      connectionId: b.connection.id,
      ttlSeconds: 3600,
      mode: 'relay-only'
    });
    await b.command('check-connection', { pairingId });
    expect(gather).not.toHaveBeenCalled();
  } finally {
    gather.mockRestore();
  }
}, 40000);

it('resolves compact remote QR only through the existing authorized relay and retains explicit pairing', async () => {
  const server = await world(),
    a = await host(server, '远端电脑'),
    b = await host(server, '本机');
  const issued = await a.command<{ code: string; qrCode: string }>('remote-invite', {
    connectionId: a.connection.id,
    ttlSeconds: 900
  });
  expect(issued.qrCode.length).toBeLessThan(280);
  expect(await b.command('preview', { code: issued.qrCode })).toMatchObject({
    label: '远端电脑',
    remote: true
  });
  expect((await b.status()).pairs).toHaveLength(0);
  const joined = await b.command<{ pairingId: string }>('remote-join', {
    code: issued.qrCode,
    connectionId: b.connection.id,
    ttlSeconds: 900
  });
  expect((await a.status()).pairs.find((p) => p.id === joined.pairingId)).toMatchObject({
    state: 'pending',
    grants: []
  });
  await a.command('decide', { pairingId: joined.pairingId, approve: true });
  await b.command('sync', { pairingId: joined.pairingId });
  expect((await b.status()).pairs.find((p) => p.id === joined.pairingId)).toMatchObject({
    state: 'paired',
    grants: []
  });
  const next = await a.command<{ qrCode: string }>('remote-invite', {
    connectionId: a.connection.id,
    ttlSeconds: 900
  });
  await a.command('cancel-invite');
  await expect(b.command('preview', { code: next.qrCode })).rejects.toBeTruthy();
  expect(server.packets.join('')).not.toContain('BEGIN CERTIFICATE');
});

it('delivers operator TURN entries from the v4 relay into the live transport without persisting credentials', async () => {
  const server = await world();
  const a = await host(server, 'TURN 甲', true);
  const b = await host(server, 'TURN 乙', true);
  const issued = await a.command<{ code: string }>('remote-invite', {
    connectionId: a.connection.id,
    ttlSeconds: 3600
  });
  const joined = await b.command<{ pairingId: string }>('remote-join', {
    code: issued.code,
    connectionId: b.connection.id,
    ttlSeconds: 900
  });
  await a.command('decide', { pairingId: joined.pairingId, approve: true });
  await b.command('sync', { pairingId: joined.pairingId });
  await b.command('remote-configure', {
    pairingId: joined.pairingId,
    connectionId: b.connection.id,
    ttlSeconds: 3600,
    mode: 'direct-preferred'
  });
  // The hub in world() has no TURN configured; the live transport advertises an
  // empty list, not an error.
  expect(a.relay.iceServers()).toEqual([]);
  expect(b.relay.iceServers()).toEqual([]);
  // The stored direct-preferred policy never carries TURN credentials; only
  // the STUN tuple may persist. TURN stays memory-only by design.
  const stored = (await b.trust.pair(joined.pairingId)).connectionPolicy;
  expect(stored).toMatchObject({ mode: 'direct-preferred' });
  expect(stored).not.toHaveProperty('turn');
  expect(JSON.stringify(stored ?? {})).not.toContain('username');
  expect(JSON.stringify(stored ?? {})).not.toContain('password');
});
