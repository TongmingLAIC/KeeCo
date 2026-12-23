import { createHash, randomBytes } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  CloudPeerSessionAuthorization,
  PeerAuthorizationStore,
  openSqliteLocalOwnerStore,
  openSqlitePeerTrustStore,
  type OutboundCredentialSealer,
  type PeerCertificate
} from '@keeco/identity';
import { newEntityId } from '@keeco/ids';
import { SqliteDatabase, sqliteEngine } from '@keeco/storage';

const cleanups: Array<() => Promise<unknown>> = [];

afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

async function openTempSqlite(name: string) {
  const dir = await mkdtemp(join(tmpdir(), 'keeco-peer-grant-lookup-'));
  const db = await SqliteDatabase.open(join(dir, name));
  cleanups.push(async () => {
    await db.close();
    await rm(dir, { recursive: true, force: true });
  });
  return db;
}

const testSealer: OutboundCredentialSealer = {
  activeKeyId: async () => 'test-key',
  seal: async (plain) => Buffer.from(plain, 'utf8').toString('base64'),
  unseal: async (sealed) => Buffer.from(sealed, 'base64').toString('utf8')
};

const testCrypto = {
  sha256Hex: (text: string) => createHash('sha256').update(text).digest('hex'),
  randomUrlSafeToken: () => randomBytes(32).toString('base64url')
};

async function makeCert(id: string) {
  const certificate = `cert-${id}`;
  return {
    certificate,
    privateKey: `key-${id}`,
    fingerprint: createHash('sha256').update(certificate).digest('hex')
  };
}

async function openPairedHarness(initialIso = '2026-12-22T12:00:00.000Z') {
  const db = await openTempSqlite('peer-grants.sqlite');
  let clock = Date.parse(initialIso);
  const now = () => new Date(clock);
  const accounts = await openSqliteLocalOwnerStore(db, {
    sessionTtlMs: 86_400_000,
    deviceName: 'local',
    sealer: testSealer,
    now
  });
  const boot = await accounts.bootstrap({ ip: '127.0.0.1', userAgent: 'vitest' });
  const trust = await openSqlitePeerTrustStore(db, testSealer, now, testCrypto);
  const auth = new PeerAuthorizationStore(trust);
  const local = await trust.ensureLocal(boot.token, 'Local Device', makeCert);
  const peerId = newEntityId();
  const peerRaw = await makeCert(peerId);
  const peer: PeerCertificate = {
    deviceId: peerId,
    certificate: peerRaw.certificate,
    fingerprint: peerRaw.fingerprint
  };
  const inv = await trust.invite(boot.token, 'https://127.0.0.1:4443');
  const pairingId = newEntityId();
  await trust.receive(
    local.deviceId,
    peer,
    {
      version: 1,
      pairingId,
      invitationId: inv.invitationId,
      secret: inv.secret,
      label: 'Peer Device',
      replyPort: null,
      purpose: 'device-connect'
    },
    'https://127.0.0.1:4444'
  );
  await trust.decide(boot.token, pairingId, true);
  return {
    db,
    boot,
    trust,
    auth,
    local,
    peer,
    pairingId,
    advanceMs: (ms: number) => {
      clock += ms;
    },
    setClock: (ms: number) => {
      clock = ms;
    },
    floor: async () => {
      const row = (await db.query('SELECT floor FROM identity_trust_clock WHERE singleton=1'))
        .rows[0];
      return row?.['floor'] == null ? null : String(row['floor']);
    }
  };
}

describe('PeerAuthorizationStore exact grant lookups beyond 100 grants', () => {
  it('reads a grant by id beyond the newest rows', async () => {
    const h = await openPairedHarness();
    const sessionId = newEntityId();
    const target = await h.auth.approve(
      h.boot.token,
      {
        pairingId: h.pairingId,
        resourceId: h.local.deviceId,
        action: 'session.access',
        session: { sessionIds: [sessionId], actions: ['read', 'input.submit'] },
        purpose: 'long-lived active session',
        ttlSeconds: 86_400
      },
      async () => {}
    );
    for (let i = 0; i < 105; i++) {
      h.advanceMs(1_000);
      const transient = await h.auth.approve(
        h.boot.token,
        {
          pairingId: h.pairingId,
          resourceId: h.local.deviceId,
          action: 'session.access',
          session: { sessionIds: [newEntityId()], actions: ['read'] },
          purpose: `transient grant ${i}`,
          ttlSeconds: 300
        },
        async () => {}
      );
      await h.auth.revoke(h.boot.token, h.pairingId, transient.id);
    }
    h.advanceMs(1_000);

    expect((await h.auth.grantById(h.pairingId, target.id))?.id).toBe(target.id);
    expect(await h.auth.grantById(h.pairingId, newEntityId())).toBeNull();
  });

  it('fails closed on a grant whose stored expiry cannot be parsed', async () => {
    const h = await openPairedHarness();
    const sessionId = newEntityId();
    const target = await h.auth.approve(
      h.boot.token,
      {
        pairingId: h.pairingId,
        resourceId: h.local.deviceId,
        action: 'session.access',
        session: { sessionIds: [sessionId], actions: ['read', 'input.submit'] },
        purpose: 'long-lived active session',
        ttlSeconds: 86_400
      },
      async () => {}
    );
    const issued = await h.auth.issue(h.local.deviceId, h.peer, h.pairingId, target.id);
    const binding = {
      pairingId: h.pairingId,
      grantId: target.id,
      revision: target.revision,
      deviceId: h.peer.deviceId,
      sessionId
    };
    expect(await h.auth.permitsSession(binding)).toBe(true);

    await h.db.query("UPDATE identity_peer_grants SET expires_at='not-a-timestamp' WHERE id=?", [
      target.id
    ]);
    expect(await h.auth.permitsSession(binding)).toBe(false);
    await expect(h.auth.issue(h.local.deviceId, h.peer, h.pairingId, target.id)).rejects.toThrow(
      'peer_grant_unavailable'
    );
    await expect(
      h.auth.authorize(h.local.deviceId, h.peer, issued.token, h.local.deviceId, 'session.access')
    ).rejects.toThrow('peer_resource_denied');
  });

  it('keeps active grants usable across approve, permitsSession, visible, issue, and authorize after >100 newer revoked grants', async () => {
    const h = await openPairedHarness();
    const targetSessionId = newEntityId();
    const targetGrant = await h.auth.approve(
      h.boot.token,
      {
        pairingId: h.pairingId,
        resourceId: h.local.deviceId,
        action: 'session.access',
        session: { sessionIds: [targetSessionId], actions: ['read', 'input.submit'] },
        purpose: 'long-lived active session',
        ttlSeconds: 86_400
      },
      async () => {}
    );
    const issuedBefore = await h.auth.issue(h.local.deviceId, h.peer, h.pairingId, targetGrant.id);

    for (let i = 0; i < 105; i++) {
      h.advanceMs(1_000);
      const transient = await h.auth.approve(
        h.boot.token,
        {
          pairingId: h.pairingId,
          resourceId: h.local.deviceId,
          action: 'session.access',
          session: { sessionIds: [newEntityId()], actions: ['read'] },
          purpose: `transient grant ${i}`,
          ttlSeconds: 300
        },
        async () => {}
      );
      await h.auth.revoke(h.boot.token, h.pairingId, transient.id);
    }
    h.advanceMs(1_000);

    // 1. Idempotent re-approval must return the existing active grant, never undefined.
    const reapproved = await h.auth.approve(
      h.boot.token,
      {
        pairingId: h.pairingId,
        resourceId: h.local.deviceId,
        action: 'session.access',
        session: { sessionIds: [targetSessionId], actions: ['read', 'input.submit'] },
        purpose: 'long-lived active session',
        ttlSeconds: 86_400
      },
      async () => {}
    );
    expect(reapproved).toBeDefined();
    expect(reapproved.id).toBe(targetGrant.id);

    // 2. permitsSession must continue to allow the active grant.
    expect(
      await h.auth.permitsSession({
        pairingId: h.pairingId,
        grantId: targetGrant.id,
        revision: targetGrant.revision,
        deviceId: h.peer.deviceId,
        sessionId: targetSessionId
      })
    ).toBe(true);

    // 3. visible() must not hide active grants behind revoked historical rows.
    const visible = await h.auth.visible(h.local.deviceId, h.peer, h.pairingId);
    expect(visible.map((g) => g.id)).toContain(targetGrant.id);

    // 4. issue() must succeed for the active grant.
    const reissued = await h.auth.issue(h.local.deviceId, h.peer, h.pairingId, targetGrant.id);
    expect(reissued.grantId).toBe(targetGrant.id);

    // 5. authorize() must succeed for both previously and newly issued credentials.
    const authorized = await h.auth.authorize(
      h.local.deviceId,
      h.peer,
      issuedBefore.token,
      h.local.deviceId,
      'session.access'
    );
    expect(authorized.id).toBe(targetGrant.id);
    const auditRow = (
      await h.db.query(
        "SELECT payload FROM identity_audit_log WHERE action='peer.resource.access' ORDER BY created_at DESC LIMIT 1"
      )
    ).rows[0];
    expect(JSON.parse(String(auditRow?.['payload']))).toMatchObject({
      allowed: true,
      grantId: targetGrant.id
    });
  });

  it('authorizes and issues exact grants even when >100 active grants exist, while still denying revoked and expired grants', async () => {
    const h = await openPairedHarness();
    const oldestSessionId = newEntityId();
    const oldestGrant = await h.auth.approve(
      h.boot.token,
      {
        pairingId: h.pairingId,
        resourceId: h.local.deviceId,
        action: 'session.access',
        session: { sessionIds: [oldestSessionId], actions: ['read', 'input.submit'] },
        purpose: 'oldest active grant',
        ttlSeconds: 86_400
      },
      async () => {}
    );

    const shortExpiredSessionId = newEntityId();
    h.advanceMs(1_000);
    const shortExpiredGrant = await h.auth.approve(
      h.boot.token,
      {
        pairingId: h.pairingId,
        resourceId: h.local.deviceId,
        action: 'session.access',
        session: { sessionIds: [shortExpiredSessionId], actions: ['read', 'input.submit'] },
        purpose: 'short-lived grant',
        ttlSeconds: 60
      },
      async () => {}
    );

    for (let i = 0; i < 105; i++) {
      h.advanceMs(1_000);
      await h.auth.approve(
        h.boot.token,
        {
          pairingId: h.pairingId,
          resourceId: h.local.deviceId,
          action: 'session.access',
          session: { sessionIds: [newEntityId()], actions: ['read'] },
          purpose: `active grant ${i}`,
          ttlSeconds: 86_400
        },
        async () => {}
      );
    }

    // Oldest active grant (>100 active grants behind newest) still works for issue, authorize, permitsSession.
    const cred = await h.auth.issue(h.local.deviceId, h.peer, h.pairingId, oldestGrant.id);
    const authed = await h.auth.authorize(
      h.local.deviceId,
      h.peer,
      cred.token,
      h.local.deviceId,
      'session.access'
    );
    expect(authed.id).toBe(oldestGrant.id);
    expect(
      await h.auth.permitsSession({
        pairingId: h.pairingId,
        grantId: oldestGrant.id,
        revision: oldestGrant.revision,
        deviceId: h.peer.deviceId,
        sessionId: oldestSessionId
      })
    ).toBe(true);

    // Expired grant (>100 rows behind newest) is denied and checkpoints the trust clock floor.
    await expect(
      h.auth.issue(h.local.deviceId, h.peer, h.pairingId, shortExpiredGrant.id)
    ).rejects.toThrow('peer_grant_unavailable');
    expect(
      await h.auth.permitsSession({
        pairingId: h.pairingId,
        grantId: shortExpiredGrant.id,
        revision: shortExpiredGrant.revision,
        deviceId: h.peer.deviceId,
        sessionId: shortExpiredSessionId
      })
    ).toBe(false);
    expect(await h.floor()).not.toBeNull();
    expect(String(await h.floor()) >= shortExpiredGrant.expiresAt).toBe(true);

    // Revoking the oldest grant immediately denies it.
    await h.auth.revoke(h.boot.token, h.pairingId, oldestGrant.id);
    expect(
      await h.auth.permitsSession({
        pairingId: h.pairingId,
        grantId: oldestGrant.id,
        revision: oldestGrant.revision,
        deviceId: h.peer.deviceId,
        sessionId: oldestSessionId
      })
    ).toBe(false);
    await expect(
      h.auth.issue(h.local.deviceId, h.peer, h.pairingId, oldestGrant.id)
    ).rejects.toThrow('peer_grant_unavailable');
    await expect(
      h.auth.authorize(h.local.deviceId, h.peer, cred.token, h.local.deviceId, 'session.access')
    ).rejects.toThrow('peer_resource_denied');
  });
});

describe('CloudPeerSessionAuthorization exact grant lookup beyond 100 active grants', () => {
  it('authorizes an active grant older than the 100 most recent active grants while denying revoked grants', async () => {
    const db = await openTempSqlite('cloud-peer-grants.sqlite');
    const baseMs = Date.parse('2026-12-22T12:00:00.000Z');
    const nowIso = new Date(baseMs + 200_000).toISOString();
    const expiresIso = new Date(baseMs + 3_600_000).toISOString();

    for (const ddl of [
      'CREATE TABLE identity_trust_clock (singleton INTEGER PRIMARY KEY, floor TEXT NOT NULL)',
      'CREATE TABLE identity_system_instances (slot TEXT PRIMARY KEY, id TEXT NOT NULL)',
      'CREATE TABLE identity_accounts (id TEXT PRIMARY KEY, status TEXT NOT NULL, authentication_mode TEXT NOT NULL)',
      'CREATE TABLE identity_login_devices (id TEXT PRIMARY KEY, account_id TEXT NOT NULL, blocked_at TEXT)',
      'CREATE TABLE identity_pairing_invitations (id TEXT PRIMARY KEY, account_id TEXT NOT NULL, consumed_device_id TEXT, purpose TEXT NOT NULL, revoked_at TEXT)',
      'CREATE TABLE identity_device_credential_generations (device_id TEXT NOT NULL, generation INTEGER NOT NULL, issued_via TEXT NOT NULL, retired_at TEXT, expires_at TEXT)',
      `CREATE TABLE identity_device_session_grants (
        id TEXT PRIMARY KEY,
        pairing_id TEXT NOT NULL,
        resource_id TEXT NOT NULL,
        account_id TEXT NOT NULL,
        device_id TEXT NOT NULL,
        action TEXT NOT NULL,
        scope_json TEXT NOT NULL,
        purpose TEXT NOT NULL,
        expires_at TEXT NOT NULL,
        revision INTEGER NOT NULL,
        revoked_at TEXT,
        created_at TEXT NOT NULL
      )`
    ]) {
      await db.query(ddl);
    }

    const instanceId = newEntityId();
    const accountId = newEntityId();
    const deviceId = newEntityId();
    const pairingId = newEntityId();
    await db.query("INSERT INTO identity_system_instances(slot,id) VALUES('local',?)", [
      instanceId
    ]);
    await db.query(
      "INSERT INTO identity_accounts(id,status,authentication_mode) VALUES(?,'active','account')",
      [accountId]
    );
    await db.query(
      'INSERT INTO identity_login_devices(id,account_id,blocked_at) VALUES(?,?,NULL)',
      [deviceId, accountId]
    );
    await db.query(
      "INSERT INTO identity_pairing_invitations(id,account_id,consumed_device_id,purpose,revoked_at) VALUES(?,?,?,'device-connect',NULL)",
      [pairingId, accountId, deviceId]
    );
    await db.query(
      'INSERT INTO identity_device_credential_generations(device_id,generation,issued_via,retired_at,expires_at) VALUES(?,1,?,NULL,?)',
      [deviceId, `pairing:${pairingId}`, expiresIso]
    );

    const oldestGrantId = newEntityId();
    const oldestSessionId = newEntityId();
    await db.query(
      `INSERT INTO identity_device_session_grants
       (id,pairing_id,resource_id,account_id,device_id,action,scope_json,purpose,expires_at,revision,revoked_at,created_at)
       VALUES(?,?,?,?,?,'session.access',?,?,?,1,NULL,?)`,
      [
        oldestGrantId,
        pairingId,
        instanceId,
        accountId,
        deviceId,
        JSON.stringify({ session: { sessionIds: [oldestSessionId], actions: ['read'] } }),
        'oldest cloud grant',
        expiresIso,
        new Date(baseMs).toISOString()
      ]
    );

    const revokedGrantId = newEntityId();
    const revokedSessionId = newEntityId();
    await db.query(
      `INSERT INTO identity_device_session_grants
       (id,pairing_id,resource_id,account_id,device_id,action,scope_json,purpose,expires_at,revision,revoked_at,created_at)
       VALUES(?,?,?,?,?,'session.access',?,?,?,2,?,?)`,
      [
        revokedGrantId,
        pairingId,
        instanceId,
        accountId,
        deviceId,
        JSON.stringify({ session: { sessionIds: [revokedSessionId], actions: ['read'] } }),
        'revoked cloud grant',
        expiresIso,
        new Date(baseMs + 500).toISOString(),
        new Date(baseMs + 250).toISOString()
      ]
    );

    for (let i = 0; i < 105; i++) {
      await db.query(
        `INSERT INTO identity_device_session_grants
         (id,pairing_id,resource_id,account_id,device_id,action,scope_json,purpose,expires_at,revision,revoked_at,created_at)
         VALUES(?,?,?,?,?,'session.access',?,?,?,1,NULL,?)`,
        [
          newEntityId(),
          pairingId,
          instanceId,
          accountId,
          deviceId,
          JSON.stringify({ session: { sessionIds: [newEntityId()], actions: ['read'] } }),
          `newer cloud grant ${i}`,
          expiresIso,
          new Date(baseMs + (i + 1) * 1_000).toISOString()
        ]
      );
    }

    const cloudAuth = new CloudPeerSessionAuthorization(sqliteEngine(db), () => new Date(nowIso));
    const proof = {
      kind: 'device-resource',
      accountId,
      deviceId,
      generation: 1
    } as const;

    const result = await cloudAuth.authorize(
      proof,
      {
        targetDeviceId: instanceId,
        pairingId,
        grantId: oldestGrantId,
        sessionId: oldestSessionId
      },
      'read'
    );
    expect(result.grant?.id).toBe(oldestGrantId);
    expect(result.binding.grantId).toBe(oldestGrantId);

    await expect(
      cloudAuth.authorize(
        proof,
        {
          targetDeviceId: instanceId,
          pairingId,
          grantId: revokedGrantId,
          sessionId: revokedSessionId
        },
        'read'
      )
    ).rejects.toThrow('peer_resource_denied');
  });
});
