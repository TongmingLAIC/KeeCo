import {
  deviceConnectionCard,
  readConnectionCode,
  readPeerConnectionReference,
  peerConnectionReference
} from '@keeco/contracts';
import { newEntityId } from '@keeco/ids';
import { createHash, randomBytes } from 'node:crypto';
import { mkdtemp, rm, mkdir, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { request } from 'node:https';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { SqliteDatabase } from '@keeco/storage';
import {
  PeerTrustError,
  openSqliteLocalOwnerStore,
  openSqlitePeerTrustStore,
  type PeerInvitation,
  type PeerGrant,
  type PeerPairReceipt
} from '@keeco/identity';
import { SecretsAccess } from '@keeco/secrets';
import { SecretsAccessOutboundSealer } from '../apps/api/src/outbound-enrollment.js';
import {
  PeerConnectionsService,
  PeerConnectionsCore,
  nodePeerPlatform,
  peerTlsRequest,
  readPeerCertificate
} from '@keeco/connections';
import type { HostNetworkAddress, PeerConnectionsStatus } from '@keeco/contracts';

const fixtures: { close(): Promise<void> }[] = [];
async function host(
  label: string,
  portable: boolean | 'client-only' = false,
  automatic = portable === 'client-only'
) {
  let cryptoCalls = 0;
  const crypto = {
    sha256Hex: (text: string) => {
      cryptoCalls++;
      return createHash('sha256').update(text).digest('hex');
    },
    randomUrlSafeToken: () => {
      cryptoCalls++;
      return randomBytes(32).toString('base64url');
    }
  };
  const directory = await mkdtemp(join(tmpdir(), 'keeco-peer-lan-'));
  await mkdir(join(directory, 'attachments'));
  const key = randomBytes(32);
  let locked = false;
  let clock = Date.now();
  const secrets = new SecretsAccess({
    state: async () => (locked ? 'locked' : 'available'),
    current: async () => ({
      keyId: createHash('sha256').update(key).digest('hex').slice(0, 16),
      key
    }),
    historical: async () => null
  });
  let db = await SqliteDatabase.open(join(directory, 'local.sqlite'));
  const accounts = await openSqliteLocalOwnerStore(db, {
    sessionTtlMs: 86400_000,
    deviceName: label,
    sealer: new SecretsAccessOutboundSealer(secrets),
    now: () => new Date(clock)
  });
  const bootstrap = await accounts.bootstrap({
    ip: '127.0.0.1',
    userAgent: 'isolated-peer-lan'
  });
  const token = bootstrap.token;
  const ownerId = bootstrap.owner.ownerId;
  let trust = await openSqlitePeerTrustStore(
    db,
    new SecretsAccessOutboundSealer(secrets),
    () => new Date(clock),
    crypto
  );
  // Only host interface enumeration is substituted. All TLS, crypto, HTTP and SQLite are real.
  let addresses: HostNetworkAddress[] = [
    {
      interfaceName: 'isolated-loopback',
      address: '127.0.0.1',
      family: 'IPv4',
      cidr: '127.0.0.1/8',
      internal: false,
      discoveryAvailable: true
    }
  ];
  const network = { addresses: () => addresses };
  let discoveryEndpoints: string[] = [];
  const discovery = {
    scan: async () => ({
      completedAt: new Date().toISOString(),
      candidates: discoveryEndpoints.map((endpoint) => {
        const url = new URL(endpoint);
        return {
          serviceName: 'isolated._keeco._tcp.local',
          interfaceName: 'isolated-loopback',
          localAddress: '127.0.0.1',
          address: url.hostname,
          port: Number(url.port),
          discoveryVersion: '1',
          supportedDiscoveryVersion: true,
          verified: false as const,
          expiresAt: new Date(Date.now() + 60000).toISOString()
        };
      })
    })
  };
  const platform = { ...nodePeerPlatform };
  delete platform.webRtc;
  const create = () =>
    portable
      ? new PeerConnectionsCore(platform, trust, network, undefined, discovery, {
          clientOnly: portable === 'client-only'
        })
      : new PeerConnectionsService(trust, network, undefined, discovery);
  let service = create();
  if (automatic) await service.command(token, 'prepare', {});
  else if (portable !== 'client-only')
    await service.command(token, 'configure', {
      label,
      interfaceName: 'isolated-loopback',
      address: '127.0.0.1',
      port: 0,
      enabled: true
    });
  const fixture = {
    directory,
    get cryptoCalls() {
      return cryptoCalls;
    },
    ownerId,
    token,
    get db() {
      return db;
    },
    get trust() {
      return trust;
    },
    get service() {
      return service;
    },
    command: <T>(action: string, input: unknown = {}) =>
      service.command(token, action, input) as Promise<T>,
    status: () => service.command(token, 'status') as Promise<PeerConnectionsStatus>,
    lock: (value: boolean) => {
      locked = value;
    },
    advance: (ms: number) => {
      clock += ms;
    },
    discover: (endpoints: string[]) => {
      discoveryEndpoints = endpoints;
    },
    disconnectInterface: () => {
      addresses = [];
    },
    async restart() {
      await service.close();
      await db.close();
      db = await SqliteDatabase.open(join(directory, 'local.sqlite'));
      trust = await openSqlitePeerTrustStore(
        db,
        new SecretsAccessOutboundSealer(secrets),
        () => new Date(clock),
        crypto
      );
      service = create();
      await service.restore();
    },
    async close() {
      await service.close();
      await db.close();
      await rm(directory, { recursive: true, force: true });
    }
  };
  fixtures.push(fixture);
  return fixture;
}
type Host = Awaited<ReturnType<typeof host>>;
afterEach(async () => {
  while (fixtures.length) await fixtures.pop()!.close();
});

async function pair(a: Host, b: Host) {
  const issued = await a.command<{ code: string }>('invite');
  const invitation = JSON.parse(Buffer.from(issued.code, 'base64url').toString()) as PeerInvitation;
  const card = readConnectionCode(deviceConnectionCard(issued.code, 'https://enterprise.example'));
  if (card.kind !== 'device') throw new Error('Expected device card');
  const result = await b.command<{ pairingId: string }>('join', { code: card.code });
  return { pairingId: result.pairingId, invitation, code: issued.code };
}
async function connected(a: Host, b: Host) {
  const result = await pair(a, b);
  await a.command('decide', { pairingId: result.pairingId, approve: true });
  await b.command('sync', { pairingId: result.pairingId });
  return result;
}
async function grant(a: Host, pairingId: string, ttlSeconds = 3600) {
  return a.command<PeerGrant>('grant', {
    pairingId,
    resourceId: (await a.status()).device!.deviceId,
    action: 'device.status.read',
    purpose: '设备状态',
    ttlSeconds
  });
}
async function wire(from: Host, to: Host, path: string, body: unknown, token?: string) {
  const fromLocal = (await from.status()).device!;
  const toLocal = (await to.status()).device!;
  const keys = await from.trust.key(fromLocal.deviceId);
  const target = await to.trust.key(toLocal.deviceId);
  return peerTlsRequest({
    endpoint: (await to.status()).endpoint!,
    localAddress: '127.0.0.1',
    certificate: keys.device.certificate,
    privateKey: keys.privateKey,
    peerCertificate: target.device.certificate,
    path,
    body,
    ...(token ? { token } : {})
  });
}

describe('isolated cloud-free peer pairing and authorization over real TLS', () => {
  it('renews the certificate without reallocating identity and requires a new verified pairing', async () => {
    const a = await host('renew-owner');
    const b = await host('renew-peer');
    const old = await connected(a, b);
    const permission = await grant(a, old.pairingId);
    const before = (await a.status()).device!;
    expect(before.certificate?.state).toBe('valid');
    await expect(
      a.command('renew-certificate', { fingerprint: before.fingerprint })
    ).rejects.toThrow('peer_request_invalid');
    const after = await a.command<PeerConnectionsStatus>('renew-certificate', {
      fingerprint: before.fingerprint,
      confirmRePair: true
    });
    expect(after.device!.deviceId).toBe(before.deviceId);
    expect(after.device!.fingerprint).not.toBe(before.fingerprint);
    expect(after.listener).toBe('listening');
    expect(after.pairs.find((item) => item.id === old.pairingId)?.state).toBe('revoked');
    expect(
      (await a.db.query('SELECT revoked_at FROM identity_peer_grants WHERE id=?', [permission.id]))
        .rows[0]?.revoked_at
    ).toBeTruthy();
    await expect(b.command('inspect', { pairingId: old.pairingId })).rejects.toThrow();
    await expect(
      a.command('renew-certificate', { fingerprint: before.fingerprint, confirmRePair: true })
    ).rejects.toThrow('peer_certificate_changed');
    await b.command('revoke', { pairingId: old.pairingId });
    const repaired = await connected(a, b);
    await grant(a, repaired.pairingId);
    await expect(b.command('inspect', { pairingId: repaired.pairingId })).resolves.toBeTruthy();
    await a.restart();
    expect((await a.status()).device?.fingerprint).toBe(after.device!.fingerprint);
  });
  it('requires local confirmation, preserves independent accounts, and grants one direction only', async () => {
    const a = await host('电脑');
    const b = await host('另一设备');
    const { pairingId } = await pair(a, b);
    expect((await a.status()).pairs[0]?.state).toBe('pending');
    expect((await b.status()).pairs[0]?.state).toBe('pending');
    await expect(b.command('inspect', { pairingId })).rejects.toThrow('peer_not_authorized');
    await expect(b.command('resource-grants', { pairingId })).rejects.toThrow(
      'peer_not_authorized'
    );
    // An incoming sync cannot substitute for this owner's local confirmation.
    await a.command('sync', { pairingId });
    expect((await a.status()).pairs[0]?.state).toBe('pending');
    await a.command('decide', { pairingId, approve: true });
    await b.command('sync', { pairingId });
    expect((await a.status()).pairs[0]?.acknowledged).toBe(true);
    expect((await b.status()).pairs[0]?.acknowledged).toBe(true);
    await expect(b.command('inspect', { pairingId })).rejects.toThrow('peer_grant_unavailable');
    const issued = await grant(a, pairingId);
    await expect(b.command('resource-grants', { pairingId })).resolves.toMatchObject({
      grants: [{ id: issued.id, pairingId, action: 'device.status.read' }]
    });
    await expect(a.command('resource-grants', { pairingId })).resolves.toEqual({ grants: [] });
    expect(await b.command('inspect', { pairingId })).toMatchObject({
      label: '电脑',
      transport: 'TLSv1.3'
    });
    await expect(a.command('inspect', { pairingId })).rejects.toThrow('peer_grant_unavailable');
    expect(a.ownerId).not.toBe(b.ownerId);
    for (const h of [a, b]) {
      const accounts = (await h.db.query('SELECT id FROM identity_accounts')).rows;
      expect(accounts).toEqual([]);
      expect((await h.db.query('SELECT owner_id FROM host_owners')).rows[0]?.owner_id).toBe(
        h.ownerId
      );
    }
  });

  it('preserves grant discovery when an older peer refuses the directory capability', async () => {
    const a = await host('Legacy peer');
    const b = await host('Directory viewer');
    const { pairingId } = await connected(a, b);
    const permission = await grant(a, pairingId);
    const request = b.service.call.bind(b.service);
    vi.spyOn(b.service, 'call').mockImplementation((...args) => {
      const [, path, body] = args;
      if (
        path === '/v1/hello' &&
        (body as { capabilities?: string[] }).capabilities?.includes('agent-groups.read')
      )
        return Promise.reject(new PeerTrustError('peer_request_invalid', 400));
      return request(...args);
    });
    expect(await b.command('agent-groups', { pairingId })).toEqual({
      state: 'unsupported',
      groups: []
    });
    expect(await b.command('resource-grants', { pairingId })).toMatchObject({
      grants: [{ id: permission.id }]
    });
  });

  it('shares a named group directory only with the approved peer and fences an in-flight read', async () => {
    const a = await host('Group host');
    const b = await host('Group viewer');
    const { pairingId } = await connected(a, b);
    const directory = () => b.command('agent-groups', { pairingId });
    expect(await directory()).toEqual({ state: 'unsupported', groups: [] });
    const group = {
      id: newEntityId(),
      name: 'Research',
      version: 1,
      members: Array.from({ length: 400 }, () => ({ id: newEntityId(), name: '分析'.repeat(64) }))
    };
    const read = vi.fn(async (ownerId: string) => {
      expect(ownerId).toBe(a.ownerId);
      return [group];
    });
    a.service.attachAgentGroups(read);
    await grant(a, pairingId);
    expect(await directory()).toEqual({ state: 'not-shared', groups: [] });
    expect(read).not.toHaveBeenCalled();
    const granted = await a.command<PeerGrant>('grant', {
      pairingId,
      resourceId: (await a.status()).device!.deviceId,
      action: 'agent-groups.read',
      purpose: 'Group discovery',
      ttlSeconds: 3600
    });
    expect(await directory()).toEqual({ state: 'ready', groups: [group] });
    expect(read.mock.calls.length).toBeGreaterThan(1);
    expect(await a.command('agent-groups', { pairingId })).toEqual({
      state: 'unsupported',
      groups: []
    });
    read.mockImplementationOnce(async () => {
      await a.service.authorization.revoke(a.token, pairingId, granted.id);
      return [group];
    });
    await expect(directory()).rejects.toThrow('peer_resource_denied');
    expect(await directory()).toEqual({ state: 'not-shared', groups: [] });
  });

  it('binds opaque usage credentials to the TLS device, exact resource and live grant', async () => {
    const a = await host('A');
    const b = await host('B');
    const outsider = await host('C');
    const { pairingId } = await connected(a, b);
    const g = await grant(a, pairingId);
    await expect(outsider.command('resource-grants', { pairingId })).rejects.toThrow(
      'peer_pair_not_found'
    );
    const issued = (await wire(b, a, '/v1/credentials', {
      version: 1,
      pairingId,
      grantId: g.id
    })) as { token: string };
    const operation = { version: 1, resourceId: g.resourceId, action: 'device.status.read' };
    expect(await wire(b, a, '/v1/resources/status', operation, issued.token)).toMatchObject({
      deviceId: g.resourceId
    });
    await expect(
      wire(outsider, a, '/v1/resources/status', operation, issued.token)
    ).rejects.toThrow('peer_resource_denied');
    await expect(
      wire(
        b,
        a,
        '/v1/resources/status',
        { ...operation, resourceId: (await b.status()).device!.deviceId },
        issued.token
      )
    ).rejects.toThrow('peer_resource_denied');
    await expect(
      wire(b, a, '/v1/resources/status', { ...operation, action: 'files.write' }, issued.token)
    ).rejects.toThrow('peer_request_invalid');
    const persisted = JSON.stringify(
      (await a.db.query('SELECT * FROM identity_peer_use_credentials')).rows
    );
    expect(persisted).not.toContain(issued.token);
    await a.command('revoke-grant', { pairingId, grantId: g.id });
    await expect(b.command('resource-grants', { pairingId })).resolves.toEqual({ grants: [] });
    await expect(wire(b, a, '/v1/resources/status', operation, issued.token)).rejects.toThrow(
      'peer_resource_denied'
    );
    expect((await a.status()).pairs[0]?.state).toBe('paired');
  });

  it('recovers the original pairing receipt and does not consume one invitation twice', async () => {
    const a = await host('A');
    const b = await host('B');
    const c = await host('C');
    const { code, pairingId } = await pair(a, b);
    await a.command('decide', { pairingId, approve: true });
    await b.restart(); // issuer already accepted; requester has not saved that receipt yet
    await b.command('sync', { pairingId });
    expect((await b.status()).pairs).toHaveLength(1);
    expect((await b.status()).pairs[0]?.id).toBe(pairingId);
    await expect(c.command('join', { code })).rejects.toThrow('peer_invitation_unavailable');
    expect((await a.status()).pairs).toHaveLength(1);
  });

  it('does not revive rejected, expired or cancelled invitations', async () => {
    const a = await host('A');
    const b = await host('B');
    const first = await pair(a, b);
    await a.command('decide', { pairingId: first.pairingId, approve: false });
    await b.command('sync', { pairingId: first.pairingId });
    await expect(
      a.command('decide', { pairingId: first.pairingId, approve: true })
    ).rejects.toThrow('peer_pair_not_pending');
    const expired = await a.command<{ code: string }>('invite');
    a.advance(11 * 60_000);
    b.advance(11 * 60_000);
    await expect(b.command('join', { code: expired.code })).rejects.toThrow(
      'peer_invitation_expired'
    );
    const cancelled = await a.command<{ code: string }>('invite');
    await a.command('cancel-invite');
    await expect(b.command('join', { code: cancelled.code })).rejects.toThrow(
      'peer_invitation_unavailable'
    );
  });

  it('persists stable device keys, configured listener, relationships and grants across full database reopen', async () => {
    const a = await host('A');
    const b = await host('B');
    const { pairingId } = await connected(a, b);
    await grant(a, pairingId);
    const before = await a.status();
    await a.restart();
    const after = await a.status();
    expect(after.device).toEqual(before.device);
    expect(after.endpoint).toBe(before.endpoint);
    expect(await b.command('inspect', { pairingId })).toMatchObject({ label: 'A' });
    const dbText = (await readFile(join(a.directory, 'local.sqlite'))).toString();
    expect(dbText).not.toContain('BEGIN PRIVATE KEY');
    expect(
      (await a.db.query("SELECT action FROM identity_audit_log WHERE action LIKE 'peer.%'")).rows
        .length
    ).toBeGreaterThan(4);
  });

  it('revokes locally while offline and records delivery only after the peer confirms', async () => {
    const a = await host('A');
    const b = await host('B');
    const { pairingId } = await connected(a, b);
    await grant(a, pairingId);
    await b.service.close();
    await a.command('revoke', { pairingId });
    expect((await a.status()).pairs[0]).toMatchObject({
      state: 'revoked',
      revocationPending: true
    });
    await b.restart();
    await expect(b.command('inspect', { pairingId })).rejects.toThrow('peer_not_authorized');
    await a.command('sync', { pairingId });
    expect((await a.status()).pairs[0]?.revocationPending).toBe(false);
    expect((await b.status()).pairs[0]?.state).toBe('revoked');
    const fakeReceipt: PeerPairReceipt = {
      version: 1,
      pairingId,
      deviceId: (await a.status()).device!.deviceId,
      peerDeviceId: (await b.status()).device!.deviceId,
      state: 'paired',
      acknowledged: true
    };
    await b.trust.applyReceipt(b.token, pairingId, fakeReceipt);
    expect((await b.status()).pairs[0]?.state).toBe('revoked');
  });

  it('enforces usage expiry and grant expiry even after a clock rollback', async () => {
    const a = await host('A');
    const b = await host('B');
    const { pairingId } = await connected(a, b);
    const g = await grant(a, pairingId, 3600);
    const issued = (await wire(b, a, '/v1/credentials', {
      version: 1,
      pairingId,
      grantId: g.id
    })) as { token: string };
    a.advance(6 * 60_000);
    const op = { version: 1, resourceId: g.resourceId, action: 'device.status.read' };
    await expect(wire(b, a, '/v1/resources/status', op, issued.token)).rejects.toThrow(
      'peer_resource_denied'
    );
    a.advance(-6 * 60_000);
    await expect(wire(b, a, '/v1/resources/status', op, issued.token)).rejects.toThrow(
      'peer_resource_denied'
    );
    a.advance(61 * 60_000);
    await expect(b.command('inspect', { pairingId })).rejects.toThrow('peer_grant_unavailable');
  });

  it('does not extend or duplicate a repeated grant approval', async () => {
    const a = await host('A');
    const b = await host('B');
    const { pairingId } = await connected(a, b);
    const g = await grant(a, pairingId);
    a.advance(1000);
    expect(await grant(a, pairingId)).toEqual(g);
    await expect(grant(a, pairingId, 7200)).rejects.toThrow('peer_grant_exists');
    expect((await a.status()).pairs[0]?.grants).toHaveLength(1);
  });

  it('fails closed on vault lock and a changed certificate pin', async () => {
    const a = await host('A');
    const b = await host('B');
    const c = await host('C');
    const { pairingId } = await connected(a, b);
    await grant(a, pairingId);
    a.lock(true);
    await expect(b.command('inspect', { pairingId })).rejects.toThrow('peer_service_unavailable');
    a.lock(false);
    const bKey = await b.trust.key((await b.status()).device!.deviceId);
    const wrong = await c.trust.key((await c.status()).device!.deviceId);
    await expect(
      peerTlsRequest({
        endpoint: (await a.status()).endpoint!,
        localAddress: '127.0.0.1',
        certificate: bKey.device.certificate,
        privateKey: bKey.privateKey,
        peerCertificate: wrong.device.certificate,
        path: '/v1/pair/receipt',
        body: { version: 1, pairingId }
      })
    ).rejects.toThrow('peer_tls_identity_failed');
  });

  it('exposes no local API and rejects clients without a certificate', async () => {
    const a = await host('A');
    const b = await host('B');
    await expect(wire(b, a, '/v1/execute', {})).rejects.toThrow('peer_operation_unavailable');
    const key = await a.trust.key((await a.status()).device!.deviceId);
    const endpoint = (await a.status()).endpoint;
    const response = await new Promise<number>((resolve, reject) => {
      const r = request(
        `${endpoint}/v1/pair/receipt`,
        {
          method: 'POST',
          ca: key.device.certificate,
          checkServerIdentity: () => undefined,
          headers: { 'content-type': 'application/json' }
        },
        (res) => {
          res.resume();
          resolve(res.statusCode!);
        }
      );
      r.on('error', reject);
      r.end('{}');
    });
    expect(response).toBe(401);
    expect(readPeerCertificate(key.device.certificate).deviceId).toBe(
      (await a.status()).device!.deviceId
    );
  });
  it('previews without consuming an invitation and rejects a foreign local account token', async () => {
    const a = await host('A');
    const b = await host('B');
    const invitation = await a.command<{ code: string }>('invite');
    expect(await b.command('preview', { code: invitation.code })).toMatchObject({ label: 'A' });
    expect((await b.status()).pairs).toHaveLength(0);
    await expect(b.service.command(a.token, 'invite')).rejects.toThrow('peer_local_auth_required');
    await expect(b.command('status', { accountId: a.ownerId })).rejects.toThrow(
      'peer_request_invalid'
    );
    await expect(wire(b, a, '/v1/hello', { version: 2 })).rejects.toThrow(
      'peer_version_unsupported'
    );
    expect(await wire(b, a, '/v1/hello', { version: 1 })).toMatchObject({
      capabilities: ['device.status.read'],
      limits: { requestBytes: 32768 }
    });
  });

  it('persists a renamed device and stops instead of switching to another interface', async () => {
    const a = await host('A');
    const b = await host('B');
    const { pairingId } = await connected(a, b);
    await grant(a, pairingId);
    const before = await a.status();
    await a.command('configure', { ...before.settings, label: '新名称', enabled: true });
    await a.restart();
    expect((await a.status()).device).toEqual({ ...before.device, label: '新名称' });
    expect(await b.command('inspect', { pairingId })).toMatchObject({ label: '新名称' });
    a.disconnectInterface();
    await expect
      .poll(async () => (await a.status()).listener, { timeout: 3000 })
      .toBe('unavailable');
    expect((await a.status()).pairs[0]?.state).toBe('paired');
    await expect(b.command('inspect', { pairingId })).rejects.toThrow('peer_tls_connection_failed');
  });

  it('keeps both pairings and their original grants when a phone receives a fresh code after a port change', async () => {
    const phone = await host('手机'),
      pc = await host('电脑'),
      second = await host('鸿蒙');
    const first = await connected(pc, phone);
    const other = await connected(second, phone);
    const originalGrant = await grant(pc, first.pairingId);
    const before = await pc.status();
    await pc.command('configure', { ...before.settings, label: '电脑', port: 0, enabled: true });
    const after = await pc.status();
    expect(after.endpoint).not.toBe(before.endpoint);
    const { qrCode } = await pc.command<{ qrCode: string }>('invite');
    for (let i = 0; i < 2; i++) {
      expect(await phone.command('join', { code: qrCode })).toEqual({ pairingId: first.pairingId });
    }
    expect((await phone.status()).pairs.map((p) => p.id).sort()).toEqual(
      [first.pairingId, other.pairingId].sort()
    );
    expect((await phone.trust.pair(first.pairingId)).endpoint).toBe(after.endpoint);
    expect((await pc.status()).pairs[0]?.grants.map((g) => g.id)).toEqual([originalGrant.id]);
    await expect(phone.command('inspect', { pairingId: first.pairingId })).resolves.toMatchObject({
      label: '电脑'
    });
    await expect(
      phone.command('check-connection', { pairingId: other.pairingId })
    ).resolves.toMatchObject({ label: '鸿蒙' });
  });

  it.each([false, 'client-only'] as const)(
    'updates a changed peer endpoint after authenticating the original device (client mode %s)',
    async (mode) => {
      const a = await host('A'),
        b = await host('B', mode),
        unrelated = await host('unrelated');
      const { pairingId } = await connected(a, b);
      await grant(a, pairingId);
      const before = await a.status();
      await a.command('configure', { ...before.settings, label: 'A', enabled: true, port: 0 });
      const after = await a.status();
      expect(after.endpoint).not.toBe(before.endpoint);
      const other = await unrelated.status();
      await unrelated.command('configure', {
        ...other.settings,
        label: 'unrelated',
        enabled: true,
        port: Number(new URL(before.endpoint!).port)
      });
      expect((await unrelated.status()).endpoint).toBe(before.endpoint);
      // A stale address can now belong to another device. Discovery may recover
      // the original pin without first requiring that unrelated listener to stop.
      b.discover([(await unrelated.status()).endpoint!, after.endpoint!]);
      const simultaneous = await Promise.all([
        b.command('inspect', { pairingId }),
        b.command('inspect', { pairingId })
      ]);
      for (const view of simultaneous)
        expect(view).toMatchObject({ deviceId: after.device!.deviceId });
      expect((await b.trust.pair(pairingId)).endpoint).toBe(after.endpoint);
      await b.restart();
      expect((await b.trust.pair(pairingId)).endpoint).toBe(after.endpoint);
      expect(await b.command('inspect', { pairingId })).toMatchObject({
        deviceId: after.device!.deviceId
      });
    }
  );

  it('rejects TLS 1.2 downgrade before receiving an application request', async () => {
    const a = await host('A');
    const b = await host('B');
    const keys = await b.trust.key((await b.status()).device!.deviceId);
    const server = await a.trust.key((await a.status()).device!.deviceId);
    const endpoint = (await a.status()).endpoint!;
    await expect(
      new Promise((resolve, reject) => {
        const req = request(
          endpoint + '/v1/hello',
          {
            method: 'POST',
            cert: keys.device.certificate,
            key: keys.privateKey,
            ca: server.device.certificate,
            minVersion: 'TLSv1.2',
            maxVersion: 'TLSv1.2',
            checkServerIdentity: () => undefined
          },
          (res) => {
            res.resume();
            resolve(res.statusCode);
          }
        );
        req.on('error', reject);
        req.end('{}');
      })
    ).rejects.toThrow();
  });
  it('keeps the original request snapshot after interruption before delivery', async () => {
    const a = await host('A');
    const b = await host('B');
    const issued = await a.command<{ code: string }>('invite');
    await a.service.close();
    await expect(b.command('join', { code: issued.code })).rejects.toThrow(
      'peer_tls_connection_failed'
    );
    const before = await b.status();
    const original = before.pairs[0]!;
    await b.command('configure', { ...before.settings, label: 'B renamed', enabled: true });
    await b.restart();
    await a.restart();
    await b.command('sync', { pairingId: original.id });
    expect((await a.status()).pairs[0]).toMatchObject({
      id: original.id,
      label: 'B',
      state: 'pending'
    });
    expect((await b.status()).pairs).toHaveLength(1);
    await b.command('configure', { ...before.settings, label: 'B renamed', enabled: false });
    await expect(b.command('sync', { pairingId: original.id })).rejects.toThrow(
      'peer_listener_required'
    );
  });
});

it('runs the same pairing and grant owners through injected host facilities without requiring WebRTC', async () => {
  const a = await host('portable-a', true),
    b = await host('portable-b', true);
  const { pairingId } = await connected(a, b);
  expect(a.ownerId).not.toBe(b.ownerId);
  const approved = await grant(a, pairingId);
  await expect(
    b.command('webrtc', { pairingId, expiresAt: new Date(Date.now() + 60000).toISOString() })
  ).rejects.toThrow('peer_webrtc_unavailable');
  expect((await b.trust.pair(pairingId)).webRtcExpiresAt).toBeNull();
  const response = await b.command('inspect', { pairingId });
  expect(response).toBeTruthy();
  expect(a.cryptoCalls).toBeGreaterThan(3);
  await b.restart();
  await b.command('inspect', { pairingId });
  await a.command('revoke-grant', { pairingId, grantId: approved.id });
  await expect(b.command('inspect', { pairingId })).rejects.toThrow();
});

it('prepares a first-use network and pairs over real TLS without UI network configuration', async () => {
  const computer = await host('computer', false, true);
  const phone = await host('phone', true, true);
  const first = await computer.status();
  const invitation = await computer.command<{ code: string }>('invite');
  await phone.command('prepare', { code: invitation.code });
  const preview = await phone.command<{ fingerprint: string }>('preview', {
    code: invitation.code
  });
  expect(preview.fingerprint).toBeTruthy();
  const { pairingId } = await phone.command<{ pairingId: string }>('join', {
    code: invitation.code
  });
  const incoming = (await computer.status()).pairs.find((pair) => pair.state === 'pending')!;
  expect(incoming).toBeTruthy();
  await computer.command('decide', { pairingId: incoming.id, approve: true });
  await phone.command('sync', { pairingId });
  expect((await phone.status()).pairs.find((pair) => pair.id === pairingId)?.state).toBe('paired');
  await computer.command('prepare');
  expect((await computer.status()).endpoint).toBe(first.endpoint);
  expect((await computer.status()).device?.deviceId).toBe(first.device?.deviceId);
  await computer.command('prepare', { label: 'Mac Studio' });
  const renamed = await computer.status();
  expect(renamed.device?.label).toBe('Mac Studio');
  expect(renamed.device?.deviceId).toBe(first.device?.deviceId);
  expect(renamed.device?.fingerprint).toBe(first.device?.fingerprint);
  expect(renamed.endpoint).toBe(first.endpoint);
  expect(renamed.pairs.find((pair) => pair.id === pairingId)?.state).toBe('paired');
  await phone.command('sync', { pairingId });
  const namedInvitation = await computer.command<{ code: string }>('invite');
  expect(JSON.parse(Buffer.from(namedInvitation.code, 'base64url').toString()).label).toBe(
    'Mac Studio'
  );
  await computer.restart();
  expect((await computer.status()).device?.label).toBe('Mac Studio');
  expect((await computer.status()).device?.deviceId).toBe(first.device?.deviceId);
  await phone.command('sync', { pairingId });
  const remote = JSON.parse(Buffer.from(invitation.code, 'base64url').toString());
  remote.endpoint = 'https://203.0.113.5:9000';
  await expect(
    phone.command('prepare', { code: Buffer.from(JSON.stringify(remote)).toString('base64url') })
  ).rejects.toMatchObject({ code: 'peer_same_network_required' });
  await expect(phone.service.command('invalid-session', 'prepare', {})).rejects.toThrow();
  computer.disconnectInterface();
  await expect(computer.command('prepare')).rejects.toMatchObject({
    code: 'peer_network_unavailable'
  });
});

it('resolves a compact QR over pinned TLS, rejects a wrong pin before sending the secret, and keeps consent explicit', async () => {
  const a = await host('二维码电脑', true),
    b = await host('扫码设备', true);
  const issued = await a.command<{ code: string; qrCode: string }>('invite');
  expect(issued.qrCode.length).toBeLessThan(160);
  expect(issued.qrCode).not.toContain('CERTIFICATE');
  const reference = readPeerConnectionReference(issued.qrCode)!;
  const resolve = vi.spyOn(a.trust, 'resolveInvitation');
  await expect(
    b.command('preview', {
      code: peerConnectionReference({ ...reference, fingerprint: '0'.repeat(64) })
    })
  ).rejects.toMatchObject({ code: 'peer_tls_identity_failed' });
  expect(resolve).not.toHaveBeenCalled();
  expect(await b.command('preview', { code: issued.qrCode })).toMatchObject({
    label: '二维码电脑',
    deviceId: (await a.status()).device!.deviceId
  });
  expect(resolve).toHaveBeenCalledTimes(1);
  expect((await b.status()).pairs).toHaveLength(0);
  const joined = await b.command<{ pairingId: string }>('join', { code: issued.qrCode });
  const incoming = (await a.status()).pairs.find((p) => p.id === joined.pairingId)!;
  expect(incoming.state).toBe('pending');
  expect(incoming.grants).toHaveLength(0);
  await a.command('decide', { pairingId: joined.pairingId, approve: true });
  await b.command('sync', { pairingId: joined.pairingId });
  expect((await b.status()).pairs.find((p) => p.id === joined.pairingId)).toMatchObject({
    state: 'paired',
    grants: []
  });
  expect(await b.command('preview', { code: issued.qrCode })).toMatchObject({
    label: '二维码电脑'
  });
  const outsider = await host('其他设备', true);
  await expect(outsider.command('preview', { code: issued.qrCode })).rejects.toMatchObject({
    code: 'peer_invitation_unavailable'
  });
});

it('checks compact QR expiry, revocation, secret and local network scope at the trusted issuer', async () => {
  const a = await host('电脑', true),
    b = await host('手机', true);
  const issued = await a.command<{ qrCode: string }>('invite');
  const reference = readPeerConnectionReference(issued.qrCode)!;
  await expect(
    b.command('preview', {
      code: peerConnectionReference({ ...reference, secret: randomBytes(32).toString('base64url') })
    })
  ).rejects.toMatchObject({ code: 'peer_invitation_unavailable' });
  await expect(
    b.command('preview', {
      code: peerConnectionReference({ ...reference, endpoint: 'https://192.0.2.1:1234' })
    })
  ).rejects.toMatchObject({ code: 'peer_same_network_required' });
  await a.command('cancel-invite');
  await expect(b.command('preview', { code: issued.qrCode })).rejects.toMatchObject({
    code: 'peer_invitation_unavailable'
  });
  const next = await a.command<{ qrCode: string }>('invite');
  a.advance(601000);
  await expect(b.command('preview', { code: next.qrCode })).rejects.toMatchObject({
    code: 'peer_invitation_unavailable'
  });
});

it('finds no prior pairings before a signed-in phone has a peer identity', async () => {
  const phone = await host('手机', 'client-only', false);
  const scan = { candidates: [{ address: '127.0.0.1', port: 4311 }] };
  await expect(phone.command('nearby-verify', scan)).resolves.toEqual({ identified: [] });
  expect(await phone.trust.local(phone.token)).toBeNull();
  await expect(phone.service.command('invalid', 'nearby-verify', scan)).rejects.toMatchObject({
    statusCode: 401,
    code: 'peer_local_auth_required'
  });
});

it.each([false, true])(
  'rechecks a nearby address on a phone during scan cooldown (reassigned %s)',
  async (reassigned) => {
    const phone = await host('手机', 'client-only');
    const pc = await host('电脑');
    const { pairingId } = await connected(pc, phone);
    const before = await pc.status();
    const move = () =>
      pc.command('configure', { ...before.settings, label: '电脑', port: 0, enabled: true });
    await move();
    const endpoint = (await pc.status()).endpoint!;
    const port = Number(new URL(endpoint).port);
    await expect(phone.command('check-connection', { pairingId })).rejects.toThrow();
    await expect(
      phone.command('nearby-verify', { candidates: [{ address: '127.0.0.1', port }] })
    ).resolves.toMatchObject({ identified: [{ pairingId, endpoint }] });
    expect((await phone.trust.pair(pairingId)).endpoint).toBe(before.endpoint);
    if (reassigned) {
      await move();
      const other = await host('其他设备');
      await other.command('configure', {
        ...(await other.status()).settings,
        label: '其他设备',
        port,
        enabled: true
      });
      await expect(phone.command('check-connection', { pairingId })).rejects.toThrow();
      expect((await phone.trust.pair(pairingId)).endpoint).toBe(before.endpoint);
    } else {
      await expect(phone.command('check-connection', { pairingId })).resolves.toEqual({
        label: '电脑'
      });
      expect((await phone.trust.pair(pairingId)).endpoint).toBe(endpoint);
    }
  }
);

it('identifies a nearby candidate only when the already-paired pinned certificate answers hello', async () => {
  const a = await host('发起方'),
    b = await host('已配对方');
  const { pairingId } = await connected(a, b);
  const bStatus = await b.status();
  const bPort = Number(new URL(bStatus.endpoint!).port);
  // An unpaired third host on the same link never gets identified.
  const c = await host('陌生设备');
  const cStatus = await c.status();
  const cPort = Number(new URL(cStatus.endpoint!).port);
  const result = await a.command<{
    identified: { pairingId: string; deviceId: string; endpoint: string }[];
  }>('nearby-verify', {
    candidates: [
      { address: '127.0.0.1', port: bPort },
      { address: '127.0.0.1', port: cPort }
    ]
  });
  expect(result.identified).toHaveLength(1);
  expect(result.identified[0]!.pairingId).toBe(pairingId);
  expect(result.identified[0]!.endpoint).toBe(`https://127.0.0.1:${bPort}`);
  // The paired device is identified even before its endpoint changed; a second
  // immediate call is rate-limited to bound probe traffic.
  await expect(
    a.command('nearby-verify', { candidates: [{ address: '127.0.0.1', port: bPort }] })
  ).rejects.toMatchObject({ code: 'peer_rate_limited' });
  a.advance(6000);
  await expect(
    a.command('nearby-verify', { candidates: [{ address: '127.0.0.1', port: cPort }] })
  ).resolves.toEqual({ identified: [] });
  // Extra input fields are rejected like every other peer command.
  await expect(
    a.command('nearby-verify', {
      candidates: [{ address: '127.0.0.1', port: bPort }],
      deviceId: 'forged'
    })
  ).rejects.toMatchObject({ code: 'peer_request_invalid' });
});
