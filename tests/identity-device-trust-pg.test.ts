import { dropTestSchema, migrateTestSchema } from './helpers/bounded-test-database.js';
import { createHash, randomBytes } from 'node:crypto';
import { existsSync } from 'node:fs';
import { resolve } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { loadConfig } from '@keeco/config';
import { newEntityId } from '@keeco/ids';
import { createPool, postgresEngine } from '@keeco/storage';
import { DeviceTrustStore, type OutboundCredentialSealer } from '@keeco/identity';

type Pool = ReturnType<typeof createPool>;

/**
 * W5-N1 / EC-06b cloud half: PostgreSQL twin of the device trust plane.
 * Sources only — never executed during development. Runs in A05's isolated
 * verification against a throwaway schema (the shared `keeco` schema is never
 * touched) and skips silently without `.local/test-database.yaml`.
 *
 * PRE-CONDITION: this suite exercises A01's migration 0278 (the DDL proposal
 * at `.local/edge-cloud-agents/acceptance-evidence/2026-10-18/
 * a02-w5n1-device-trust-ddl-proposal.sql`). It must not be run before that
 * migration is landed — `migrate()` applies migrations/ as-is and the five
 * device-trust tables do not exist yet.
 *
 * Semantics asserted here mirror `personal-local-device-trust.test.ts`
 * (SQLite): presented-proof derivation, single-use attempt-burning
 * invitations, atomic generation swap, floored deadlines,
 * total-null endpoint liveness, and the sealed outbound registry.
 */
const configPath = resolve('.local/test-database.yaml');
const describePg = existsSync(configPath) ? describe : describe.skip;
const cleanup: (() => Promise<unknown>)[] = [];
afterEach(async () => {
  for (const close of cleanup.splice(0).reverse()) await close();
});

async function world(): Promise<{ pool: Pool; schema: string }> {
  const config = await loadConfig(configPath);
  if (!config.database) throw new Error('Missing test database');
  const schema = `identity_device_trust_${randomBytes(8).toString('hex')}`;
  const pool = createPool({ ...config.database, schema }, () => {});
  cleanup.push(async () => {
    try {
      await dropTestSchema(pool, schema);
    } finally {
      await pool.end();
    }
  });
  await migrateTestSchema(pool, schema);
  return { pool, schema };
}

const sha256Hex = (value: string): string =>
  createHash('sha256').update(value, 'utf8').digest('hex');
const iso = (ms: number): string => new Date(ms).toISOString();

async function seedTenant(pool: Pool, tenantId: string): Promise<void> {
  await pool.query(
    `INSERT INTO identity_tenants (id, name, kind, status) VALUES ($1, 'device-trust-test', 'personal', 'active')`,
    [tenantId]
  );
}

async function seedUser(pool: Pool, userId: string, tenantId: string): Promise<void> {
  await pool.query(
    `INSERT INTO identity_users
       (id, tenant_id, email, display_name, status, roles, password_hash, created_at, updated_at)
     VALUES ($1, $2, $3, 'seed', 'active', '[]'::jsonb, '', now(), now())`,
    [userId, tenantId, `${userId}@device-trust.test`]
  );
}

async function seedAccount(
  pool: Pool,
  accountId: string,
  ownerUserId: string | null
): Promise<void> {
  await pool.query(
    `INSERT INTO identity_accounts (id, status, authentication_mode, owner_user_id)
     VALUES ($1, 'active', 'account', $2)`,
    [accountId, ownerUserId]
  );
  // identity_account_sessions references identity_account_credentials, and the
  // session join pins credential_version — the credential row is the account's
  // authentication anchor.
  await pool.query(
    `INSERT INTO identity_account_credentials
       (account_id, email, display_name, password_hash, version)
     VALUES ($1, $2, 'seed', '', 1)`,
    [accountId, `${accountId}@device-trust.test`]
  );
}

async function seedMembership(
  pool: Pool,
  userId: string,
  accountId: string,
  tenantId: string
): Promise<void> {
  await pool.query(
    `INSERT INTO identity_account_memberships (user_id, account_id, tenant_id, status)
     VALUES ($1, $2, $3, 'linked')`,
    [userId, accountId, tenantId]
  );
}

async function seedDevice(
  pool: Pool,
  accountId: string,
  deviceKey: string,
  primary: boolean
): Promise<string> {
  const deviceId = newEntityId();
  const keyHash = sha256Hex(deviceKey);
  const now = iso(Date.now());
  await pool.query(
    `INSERT INTO identity_login_devices
       (id, account_id, key_hash, user_agent, first_ip, last_ip,
        first_login_at, last_login_at, last_seen_at, is_primary)
     VALUES ($1, $2, $3, 'Vitest Device', '127.0.0.1', '127.0.0.1', $4, $4, $4, $5)`,
    [deviceId, accountId, keyHash, now, primary]
  );
  await seedGeneration(pool, deviceId, keyHash, 1, null, 'seed');
  return deviceId;
}

async function seedGeneration(
  pool: Pool,
  deviceId: string,
  keyHash: string,
  generation: number,
  expiresAt: string | null,
  issuedVia: string
): Promise<void> {
  await pool.query(
    `INSERT INTO identity_device_credential_generations
       (id, device_id, generation, key_hash, issued_at, expires_at, issued_via, retired_at)
     VALUES ($1, $2, $3, $4, $5, $6, $7, NULL)`,
    [newEntityId(), deviceId, generation, keyHash, iso(Date.now()), expiresAt, issuedVia]
  );
}

async function seedSession(
  pool: Pool,
  accountId: string,
  deviceId: string,
  token: string
): Promise<void> {
  await pool.query(
    `INSERT INTO identity_account_sessions
       (id, account_id, credential_version, token_hash, remember_me, created_at, expires_at, device_id)
     VALUES ($1, $2, 1, $3, false, now(), now() + interval '1 hour', $4)`,
    [newEntityId(), accountId, sha256Hex(token), deviceId]
  );
}

/** One account with a primary device and a live account session. */
async function seedAccountWorld(
  pool: Pool,
  suffix: string
): Promise<{
  tenantId: string;
  userId: string;
  accountId: string;
  deviceId: string;
  deviceKey: string;
  token: string;
}> {
  const tenantId = `t_device_${suffix}`;
  const userId = `u_device_${suffix}`;
  const accountId = newEntityId();
  const deviceKey = `devkey_${suffix}_primary`;
  const token = `acs_device_${suffix}_token`;
  await seedTenant(pool, tenantId);
  await seedUser(pool, userId, tenantId);
  await seedAccount(pool, accountId, userId);
  await seedMembership(pool, userId, accountId, tenantId);
  const deviceId = await seedDevice(pool, accountId, deviceKey, true);
  await seedSession(pool, accountId, deviceId, token);
  return { tenantId, userId, accountId, deviceId, deviceKey, token };
}

/** In-memory stand-in for the host keyring: records the slot id with the blob
 * and rejects blobs it cannot parse (the store's typed refusal path). */
class FakeOutboundSealer implements OutboundCredentialSealer {
  active = 'key-1';
  async activeKeyId(): Promise<string> {
    return this.active;
  }
  async seal(plaintext: string): Promise<string> {
    return `${this.active}:${Buffer.from(plaintext, 'utf8').toString('base64')}`;
  }
  async unseal(ciphertext: string): Promise<string> {
    const separator = ciphertext.indexOf(':');
    if (separator <= 0) {
      throw Object.assign(new Error('malformed'), { code: 'secret_ciphertext_malformed' });
    }
    return Buffer.from(ciphertext.slice(separator + 1), 'base64').toString('utf8');
  }
  async sealedByActiveKey(ciphertext: string): Promise<boolean> {
    return ciphertext.startsWith(`${this.active}:`);
  }
}

describePg('data: identity device trust cloud twin (PG)', () => {
  it('consumes one invitation, binds the device to the inviting account, learns the endpoint, and refuses replay', async () => {
    const { pool } = await world();
    const worldFacts = await seedAccountWorld(pool, 'consume');
    const store = new DeviceTrustStore(postgresEngine(pool, { detached: true }));

    const invitation = await store.createPairingInvitation({
      token: worldFacts.token,
      purpose: 'device-connect'
    });
    const nextDeviceKey = 'devkey_consume_next';
    const consumed = await store.consumePairingInvitation({
      code: invitation.code,
      deviceKey: nextDeviceKey,
      metadata: { ip: '10.0.0.7', userAgent: 'Edge Host/1.0' },
      endpointHint: 'https://edge.example.test:8443/base'
    });

    expect(consumed).toMatchObject({
      accountId: worldFacts.accountId,
      tenantId: worldFacts.tenantId,
      generation: 1,
      expiresAt: null
    });
    expect(typeof consumed.deviceId).toBe('string');
    // The hint was validated and stored in its normalized spelling, source
    // 'pairing', in the same atomic batch as the device identity.
    await expect(store.endpointOf(consumed.deviceId)).resolves.toMatchObject({
      baseUrl: 'https://edge.example.test:8443/base',
      source: 'pairing'
    });
    // Credential is immediately usable; the invitation is single-use.
    await expect(store.deviceCredentialStatus({ deviceKey: nextDeviceKey })).resolves.toMatchObject(
      {
        state: 'eligible',
        deviceId: consumed.deviceId,
        generation: 1
      }
    );
    // The new device belongs to the inviting account, visible to its session.
    const views = await store.listDevices({ token: worldFacts.token });
    expect(views.map((view) => view.id)).toContain(consumed.deviceId);
    await expect(
      store.consumePairingInvitation({
        code: invitation.code,
        deviceKey: 'devkey_consume_replay',
        metadata: { ip: null, userAgent: null }
      })
    ).rejects.toMatchObject({ code: 'PAIRING_ALREADY_USED' });
  });

  it('burns one attempt on a failed bind and exhausts attempts across hostile confirmations (H07)', async () => {
    const { pool } = await world();
    const worldFacts = await seedAccountWorld(pool, 'burn');
    const store = new DeviceTrustStore(postgresEngine(pool, { detached: true }));

    const invitation = await store.createPairingInvitation({
      token: worldFacts.token,
      purpose: 'device-connect',
      maxAttempts: 2
    });
    // The primary device's key is already bound to this account: the bind is
    // refused while the independently committed attempt burn stays spent.
    await expect(
      store.consumePairingInvitation({
        code: invitation.code,
        deviceKey: worldFacts.deviceKey,
        metadata: { ip: null, userAgent: null }
      })
    ).rejects.toMatchObject({ code: 'DEVICE_KEY_ALREADY_BOUND' });
    const afterFirst = await pool.query<{ attempts: number }>(
      'SELECT attempts FROM identity_pairing_invitations WHERE id=$1',
      [invitation.invitationId]
    );
    expect(afterFirst.rows[0]?.attempts).toBe(1);

    await expect(
      store.consumePairingInvitation({
        code: invitation.code,
        deviceKey: worldFacts.deviceKey,
        metadata: { ip: null, userAgent: null }
      })
    ).rejects.toMatchObject({ code: 'DEVICE_KEY_ALREADY_BOUND' });
    await expect(
      store.consumePairingInvitation({
        code: invitation.code,
        deviceKey: 'devkey_burn_third',
        metadata: { ip: null, userAgent: null }
      })
    ).rejects.toMatchObject({ code: 'PAIRING_TOO_MANY_ATTEMPTS' });
  });

  it('validates the endpoint hint before the attempt burn (a malformed hint costs nothing)', async () => {
    const { pool } = await world();
    const worldFacts = await seedAccountWorld(pool, 'hint');
    const store = new DeviceTrustStore(postgresEngine(pool, { detached: true }));
    const invitation = await store.createPairingInvitation({
      token: worldFacts.token,
      purpose: 'device-connect'
    });

    await expect(
      store.consumePairingInvitation({
        code: invitation.code,
        deviceKey: 'devkey_hint_invalid',
        metadata: { ip: null, userAgent: null },
        endpointHint: 'ftp://edge.example.test'
      })
    ).rejects.toMatchObject({ code: 'ENDPOINT_INVALID', statusCode: 400 });
    const row = await pool.query<{ attempts: number }>(
      'SELECT attempts FROM identity_pairing_invitations WHERE id=$1',
      [invitation.invitationId]
    );
    expect(row.rows[0]?.attempts).toBe(0);
  });

  it('rotates atomically: the old generation is retired, the new one is eligible, and sessions survive (I15)', async () => {
    const { pool } = await world();
    const worldFacts = await seedAccountWorld(pool, 'rotate');
    const store = new DeviceTrustStore(postgresEngine(pool, { detached: true }));

    const rotated = await store.rotateDeviceCredential({
      token: worldFacts.token,
      nextDeviceKey: 'devkey_rotate_next'
    });
    expect(rotated).toMatchObject({
      deviceId: worldFacts.deviceId,
      generation: 2,
      retiredGeneration: 1,
      expiresAt: null
    });
    // Retired key: no principal, no status, no rotation proof.
    await expect(
      store.deviceCredentialStatus({ deviceKey: worldFacts.deviceKey })
    ).resolves.toBeNull();
    await expect(
      store.deviceCredentialStatus({ deviceKey: 'devkey_never_issued' })
    ).resolves.toBeNull();
    await expect(
      store.rotateDeviceCredentialWithKey({
        currentDeviceKey: worldFacts.deviceKey,
        nextDeviceKey: 'devkey_rotate_stale'
      })
    ).rejects.toMatchObject({ code: 'DEVICE_AUTH_REQUIRED', statusCode: 401 });
    // The new generation is the proof for the credential-authenticated twin.
    const byKey = await store.rotateDeviceCredentialWithKey({
      currentDeviceKey: 'devkey_rotate_next',
      nextDeviceKey: 'devkey_rotate_third'
    });
    expect(byKey).toMatchObject({ generation: 3, retiredGeneration: 2 });
    // Sessions are untouched by rotation: the same token still lists devices.
    await expect(store.listDevices({ token: worldFacts.token })).resolves.toHaveLength(1);
  });

  it('leases and releases a connection, learns the lease-time endpoint, and refuses a blocked device', async () => {
    const { pool } = await world();
    const worldFacts = await seedAccountWorld(pool, 'lease');
    // The blocked-device case needs a NON-primary device (0242 CHECK: a
    // primary device cannot carry blocked_at) with its own account session.
    const secondaryId = await seedDevice(
      pool,
      worldFacts.accountId,
      'devkey_lease_secondary',
      false
    );
    const secondaryToken = 'acs_device_lease_secondary';
    await seedSession(pool, worldFacts.accountId, secondaryId, secondaryToken);
    const store = new DeviceTrustStore(postgresEngine(pool, { detached: true }));
    const connectionId = newEntityId();

    await expect(
      store.leaseDeviceConnection({
        token: secondaryToken,
        connectionId,
        observedBaseUrl: 'http://127.0.0.1:4311'
      })
    ).resolves.toBe(true);
    const active = await store.listDevices({ token: secondaryToken });
    const leasedView = active.find((view) => view.id === secondaryId);
    expect(leasedView).toMatchObject({ status: 'active' });
    expect(leasedView?.expiresAt).not.toBeNull();
    await expect(store.endpointOf(secondaryId)).resolves.toMatchObject({
      baseUrl: 'http://127.0.0.1:4311/',
      source: 'lease'
    });

    await store.releaseDeviceConnection(connectionId, secondaryToken);
    const released = await store.listDevices({ token: secondaryToken });
    expect(released.find((view) => view.id === secondaryId)?.status).toBe('pending');

    // A blocked device cannot authenticate a lease; the store answers false
    // only for that refusal (storage failures still propagate).
    await pool.query('UPDATE identity_login_devices SET blocked_at=now() WHERE id=$1', [
      secondaryId
    ]);
    await expect(
      store.leaseDeviceConnection({
        token: secondaryToken,
        connectionId: newEntityId()
      })
    ).resolves.toBe(false);
  });

  it('validates endpoint ownership and never leaks a foreign device', async () => {
    const { pool } = await world();
    const accountA = await seedAccountWorld(pool, 'owner_a');
    const accountB = await seedAccountWorld(pool, 'owner_b');
    const store = new DeviceTrustStore(postgresEngine(pool, { detached: true }));

    await expect(
      store.setDeviceEndpoint({
        token: accountB.token,
        deviceId: accountA.deviceId,
        baseUrl: 'https://stolen.example.test'
      })
    ).rejects.toMatchObject({ code: 'DEVICE_NOT_FOUND', statusCode: 404 });
    await expect(store.endpointOf(accountA.deviceId)).resolves.toBeNull();

    await store.setDeviceEndpoint({
      token: accountA.token,
      deviceId: accountA.deviceId,
      baseUrl: 'https://own.example.test'
    });
    await expect(store.endpointOf(accountA.deviceId)).resolves.toMatchObject({
      baseUrl: 'https://own.example.test/',
      source: 'operator'
    });
    // Clearing forgets the routing fact entirely.
    await store.setDeviceEndpoint({
      token: accountA.token,
      deviceId: accountA.deviceId,
      baseUrl: null
    });
    await expect(store.endpointOf(accountA.deviceId)).resolves.toBeNull();

    // Cross-account invisibility: listDevices derives the account from proof.
    const viewB = await store.listDevices({ token: accountB.token });
    expect(viewB.map((view) => view.id)).toEqual([accountB.deviceId]);
  });

  it('returns a total null from endpointOf for blocked devices and devices whose generations all expired', async () => {
    const { pool } = await world();
    const worldFacts = await seedAccountWorld(pool, 'dead_endpoint');
    const store = new DeviceTrustStore(postgresEngine(pool, { detached: true }));

    const blockedDevice = await seedDevice(pool, worldFacts.accountId, 'devkey_blocked', false);
    const expiredDevice = await seedDevice(pool, worldFacts.accountId, 'devkey_expired', false);
    // The expired device's only live generation carries a past hard deadline.
    await pool.query(
      'UPDATE identity_device_credential_generations SET expires_at=$1 WHERE device_id=$2 AND generation=1',
      [iso(Date.now() - 60 * 60_000), expiredDevice]
    );
    await pool.query(
      "INSERT INTO identity_device_endpoints (device_id, base_url, learned_at, source) VALUES ($1, 'https://blocked.example.test/', now(), 'operator')",
      [blockedDevice]
    );
    await pool.query(
      "INSERT INTO identity_device_endpoints (device_id, base_url, learned_at, source) VALUES ($1, 'https://expired.example.test/', now(), 'operator')",
      [expiredDevice]
    );
    await expect(store.endpointOf(blockedDevice)).resolves.toMatchObject({
      baseUrl: 'https://blocked.example.test/'
    });
    await expect(store.endpointOf(expiredDevice)).resolves.toBeNull();

    // Blocking is non-primary-only in this schema; the device becomes dead
    // for routing even though its endpoint row still exists.
    await pool.query('UPDATE identity_login_devices SET blocked_at=now() WHERE id=$1', [
      blockedDevice
    ]);
    await expect(store.endpointOf(blockedDevice)).resolves.toBeNull();
  });

  it('resolves device principals from the presented credential and explains refusals', async () => {
    const { pool } = await world();
    const worldFacts = await seedAccountWorld(pool, 'principal');
    const store = new DeviceTrustStore(postgresEngine(pool, { detached: true }));

    await expect(
      store.resolveDevicePrincipal({ deviceKey: worldFacts.deviceKey })
    ).resolves.toMatchObject({
      deviceId: worldFacts.deviceId,
      accountId: worldFacts.accountId,
      ownerUserId: worldFacts.userId,
      generation: 1,
      expiresAt: null
    });
    await expect(store.resolveDevicePrincipal({ deviceKey: 'devkey_unknown' })).resolves.toBeNull();
    await expect(store.explainDeviceCredential({ deviceKey: 'devkey_unknown' })).resolves.toBe(
      'unknown_credential'
    );
    await expect(
      store.explainDeviceCredential({ deviceKey: worldFacts.deviceKey })
    ).resolves.toBeNull();

    const blockedDevice = await seedDevice(
      pool,
      worldFacts.accountId,
      'devkey_principal_blocked',
      false
    );
    await pool.query('UPDATE identity_login_devices SET blocked_at=now() WHERE id=$1', [
      blockedDevice
    ]);
    await expect(
      store.resolveDevicePrincipal({ deviceKey: 'devkey_principal_blocked' })
    ).resolves.toBeNull();
    await expect(
      store.explainDeviceCredential({ deviceKey: 'devkey_principal_blocked' })
    ).resolves.toBe('credential_blocked');
  });

  it('caches decisions only behind an eligible credential, and revocation beats the cache', async () => {
    const { pool } = await world();
    const worldFacts = await seedAccountWorld(pool, 'cache');
    const store = new DeviceTrustStore(postgresEngine(pool, { detached: true }));

    const seeded = await store.cacheAuthorization({
      deviceKey: worldFacts.deviceKey,
      scopeKey: 'session:1:artifact.write',
      decision: { allowed: true, reason: 'granted' }
    });
    expect(seeded.stored).toBe(true);
    await expect(
      store.cachedAuthorization({
        deviceKey: worldFacts.deviceKey,
        scopeKey: 'session:1:artifact.write'
      })
    ).resolves.toMatchObject({
      hit: true,
      decision: { allowed: true, reason: 'granted' },
      accountId: worldFacts.accountId
    });

    // Rotation retires the seeding generation: the next lookup is a miss with
    // an explainable cause, without any cache-coherence write.
    await store.rotateDeviceCredential({
      token: worldFacts.token,
      nextDeviceKey: 'devkey_cache_rotated'
    });
    await expect(
      store.cachedAuthorization({
        deviceKey: worldFacts.deviceKey,
        scopeKey: 'session:1:artifact.write'
      })
    ).resolves.toMatchObject({ hit: false, cause: 'unknown_credential' });

    // Invalid credentials cannot seed offline grace at all.
    await expect(
      store.cacheAuthorization({
        deviceKey: 'devkey_cache_unknown',
        scopeKey: 'session:1:artifact.write',
        decision: { allowed: true, reason: 'granted' }
      })
    ).resolves.toEqual({ stored: false, cause: 'unknown_credential' });

    // A deadline already behind effective time is deleted and reported.
    await store.cacheAuthorization({
      deviceKey: 'devkey_cache_rotated',
      scopeKey: 'session:1:read',
      decision: { allowed: false, reason: 'denied' },
      authorityTtlMs: -1
    });
    await expect(
      store.cachedAuthorization({
        deviceKey: 'devkey_cache_rotated',
        scopeKey: 'session:1:read'
      })
    ).resolves.toEqual({ hit: false, cause: 'entry_expired' });
  });

  it('refuses outbound reads and writes without a host keyring, and never falls back to plaintext', async () => {
    const { pool } = await world();
    const store = new DeviceTrustStore(postgresEngine(pool, { detached: true }));

    await expect(
      store.recordOutboundCredential({
        targetScope: 'cloud:t_noseal',
        deviceKey: 'outbound-secret',
        generation: 1,
        baseUrl: 'https://target.example.test',
        targetTenantId: 't_noseal'
      })
    ).rejects.toMatchObject({ code: 'OUTBOUND_SECRETS_UNAVAILABLE', statusCode: 409 });
    // No durable trace survived the refused write.
    const rows = await pool.query('SELECT target_scope FROM identity_outbound_target_credentials');
    expect(rows.rowCount).toBe(0);
  });

  it('records, reads, rotates and forgets a sealed outbound credential, preserving enrollment facts', async () => {
    const { pool } = await world();
    const sealer = new FakeOutboundSealer();
    const store = new DeviceTrustStore(postgresEngine(pool, { detached: true }), {
      outboundSealer: sealer
    });

    const recorded = await store.recordOutboundCredential({
      targetScope: 'cloud:t_target',
      deviceKey: 'outbound-secret-v1',
      generation: 1,
      expiresAt: iso(Date.now() + 60 * 60_000),
      baseUrl: 'https://target.example.test',
      targetTenantId: 't_target'
    });
    expect(recorded).toMatchObject({
      targetScope: 'cloud:t_target',
      deviceKey: 'outbound-secret-v1',
      generation: 1,
      baseUrl: 'https://target.example.test/'
    });
    // At rest the row holds a sealed blob plus its keyring slot id — never the
    // plaintext.
    const stored = await pool.query<{ device_key: string; key_key_id: string | null }>(
      'SELECT device_key,key_key_id FROM identity_outbound_target_credentials WHERE target_scope=$1',
      ['cloud:t_target']
    );
    expect(stored.rows[0]?.device_key).toBe('key-1:b3V0Ym91bmQtc2VjcmV0LXYx');
    expect(stored.rows[0]?.key_key_id).toBe('key-1');

    await expect(store.outboundCredentialOf('cloud:t_target')).resolves.toMatchObject({
      kind: 'ok',
      deviceKey: 'outbound-secret-v1',
      generation: 1
    });
    await expect(store.endpointFor('cloud:t_target')).resolves.toEqual({
      baseUrl: 'https://target.example.test/',
      tenantId: 't_target'
    });

    const rotated = await store.rotateOutboundCredential({
      expected: recorded,
      targetScope: 'cloud:t_target',
      deviceKey: 'outbound-secret-v2',
      generation: 2
    });
    // Rotation advances the credential only; the enrollment facts stay.
    expect(rotated).toMatchObject({
      deviceKey: 'outbound-secret-v2',
      generation: 2,
      baseUrl: 'https://target.example.test/',
      targetTenantId: 't_target'
    });
    await expect(
      store.rotateOutboundCredential({
        expected: recorded,
        targetScope: 'cloud:t_unregistered',
        deviceKey: 'x',
        generation: 1
      })
    ).rejects.toMatchObject({ code: 'OUTBOUND_NOT_REGISTERED', statusCode: 404 });

    await store.forgetOutboundCredential('cloud:t_target');
    await expect(store.outboundCredentialOf('cloud:t_target')).resolves.toBeNull();
    await expect(store.endpointFor('cloud:t_target')).resolves.toBeNull();
    // Forgetting is idempotent by contract.
    await store.forgetOutboundCredential('cloud:t_target');
  });

  it('reports an expired outbound enrollment as unavailable while keeping the row on disk (H14)', async () => {
    const { pool } = await world();
    const store = new DeviceTrustStore(postgresEngine(pool, { detached: true }), {
      outboundSealer: new FakeOutboundSealer()
    });
    const expected = await store.recordOutboundCredential({
      targetScope: 'cloud:t_expired',
      deviceKey: 'outbound-expired',
      generation: 1,
      expiresAt: iso(Date.now() - 60_000),
      baseUrl: 'https://expired-target.example.test',
      targetTenantId: 't_expired'
    });

    await expect(store.outboundCredentialOf('cloud:t_expired')).resolves.toMatchObject({
      kind: 'unavailable'
    });
    // The enrollment fact still resolves: expiry refuses at the credentials
    // seam, not at routing.
    await expect(store.endpointFor('cloud:t_expired')).resolves.toMatchObject({
      tenantId: 't_expired'
    });
    // A rotation recovers it in place.
    await store.rotateOutboundCredential({
      expected,
      targetScope: 'cloud:t_expired',
      deviceKey: 'outbound-expired-next',
      generation: 2,
      expiresAt: null
    });
    await expect(store.outboundCredentialOf('cloud:t_expired')).resolves.toMatchObject({
      kind: 'ok',
      generation: 2
    });
  });

  it('refuses legacy plaintext rows, then seals them idempotently and re-seals on keyring rotation', async () => {
    const { pool } = await world();
    const sealer = new FakeOutboundSealer();
    const store = new DeviceTrustStore(postgresEngine(pool, { detached: true }), {
      outboundSealer: sealer
    });
    await pool.query(
      `INSERT INTO identity_outbound_target_credentials
         (target_scope, device_key, key_key_id, generation, expires_at, base_url, target_tenant_id, learned_at, updated_at)
       VALUES ('cloud:t_legacy', 'legacy-plaintext-key', NULL, 1, NULL, 'https://legacy.example.test/', 't_legacy', now(), now())`,
      []
    );

    await expect(store.outboundCredentialOf('cloud:t_legacy')).rejects.toMatchObject({
      code: 'OUTBOUND_CREDENTIAL_UNSEALED',
      statusCode: 409
    });
    await expect(store.sealLegacyOutboundCredentials()).resolves.toEqual({
      sealed: 1,
      alreadySealed: 0
    });
    await expect(store.outboundCredentialOf('cloud:t_legacy')).resolves.toMatchObject({
      kind: 'ok',
      deviceKey: 'legacy-plaintext-key'
    });
    // Idempotent: nothing left to rewrite.
    await expect(store.sealLegacyOutboundCredentials()).resolves.toEqual({
      sealed: 0,
      alreadySealed: 1
    });

    // Keyring rotation: rows under the retired slot re-seal under the active
    // one, and the secret still reads back unchanged.
    sealer.active = 'key-2';
    await expect(store.resealOutboundCredentials()).resolves.toEqual({
      resealed: 1,
      alreadyActive: 0
    });
    const row = await pool.query<{ key_key_id: string }>(
      'SELECT key_key_id FROM identity_outbound_target_credentials WHERE target_scope=$1',
      ['cloud:t_legacy']
    );
    expect(row.rows[0]?.key_key_id).toBe('key-2');
    await expect(store.outboundCredentialOf('cloud:t_legacy')).resolves.toMatchObject({
      kind: 'ok',
      deviceKey: 'legacy-plaintext-key'
    });
  });

  it('refuses an expired device session when the wall clock rolls back behind the trust clock floor (H14)', async () => {
    const { pool } = await world();
    const worldFacts = await seedAccountWorld(pool, 'session-h14');
    await pool.query(
      `UPDATE identity_account_sessions SET expires_at='2026-10-17T10:02:00.000Z' WHERE account_id=$1`,
      [worldFacts.accountId]
    );
    await pool.query(
      `INSERT INTO identity_trust_clock(singleton,floor) VALUES (1,'2026-10-17T10:05:00.000Z')
       ON CONFLICT (singleton) DO UPDATE SET floor=GREATEST(identity_trust_clock.floor,EXCLUDED.floor)`
    );
    const rolledBack = new DeviceTrustStore(postgresEngine(pool, { detached: true }), {
      now: () => new Date('2026-10-17T10:01:00.000Z')
    });
    await expect(
      rolledBack.createPairingInvitation({
        token: worldFacts.token,
        purpose: 'device-connect'
      })
    ).rejects.toMatchObject({ code: 'DEVICE_AUTH_REQUIRED', statusCode: 401 });
    await expect(rolledBack.listDevices({ token: worldFacts.token })).rejects.toMatchObject({
      code: 'DEVICE_AUTH_REQUIRED',
      statusCode: 401
    });
  });
});
