import { randomBytes } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { SqliteDatabase } from '@keeco/storage';
import { newEntityId } from '@keeco/ids';
import {
  openSqliteAccountIdentityStore,
  openSqliteDeviceTrustStore,
  openSqliteIdentityExitFacts,
  applyIdentitySqliteMigrations,
  hashSessionToken,
  type AccountUseCaseMetadata
} from '@keeco/identity';

/**
 * B batch (EC-03b) device trust — pairing invitations and credential
 * generations. Sources only, never executed during development; one temporary
 * owner database per test, nothing touches the shared PostgreSQL schema.
 *
 * Acceptance anchors: I03 (new device joins the same accountId with an
 * independent revocable credential), I15 (binding/rotating never disturbs
 * other devices or sessions), H07 (expired/revoked invitations and duplicate
 * confirmations are refused; attempts are burned even when binding fails),
 * I07 (identity always derives from presented proof, never self-report).
 */

const metadata = (deviceKey?: string): AccountUseCaseMetadata => ({
  ip: '127.0.0.1',
  userAgent: 'keeco-device-trust-test',
  deviceKey
});

async function openAuthority() {
  const directory = await mkdtemp(join(tmpdir(), 'keeco-device-trust-'));
  const db = await SqliteDatabase.open(join(directory, 'keeco.sqlite3'));
  let clock = new Date('2026-10-17T10:00:00.000Z');
  const accounts = await openSqliteAccountIdentityStore(db, {
    sessionTtlMs: 10 * 60_000,
    rememberMeTtlMs: 60 * 60_000,
    // The account authority shares the scriptable clock so sessions stay
    // comparable against the trust store's view of time.
    now: () => clock
  });
  const trust = await openSqliteDeviceTrustStore(db, { now: () => clock });
  const cleanup = async () => {
    try {
      await db.close();
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  };
  return {
    db,
    accounts,
    trust,
    cleanup,
    advance(ms: number) {
      clock = new Date(clock.getTime() + ms);
    }
  };
}

/** A second, fully independent account assembled through direct rows — the
 * SQLite personal face has exactly one localDefault, so a foreign account
 * (to prove view scoping) is materialized the way the schema defines it. */
async function secondAccount(ctx: Pick<Awaited<ReturnType<typeof openAuthority>>, 'db'>) {
  const now = '2026-10-17T10:00:00.000Z';
  const tenantId = newEntityId();
  const accountId = newEntityId();
  const userId = newEntityId();
  const deviceId = newEntityId();
  const token = 'acs_view-other-token';
  await ctx.db.transaction([
    {
      sql: "INSERT INTO identity_tenants(id,name,kind,status,created_at) VALUES (?,'view-other','personal','active',?)",
      params: [tenantId, now]
    },
    {
      sql: "INSERT INTO identity_users(id,tenant_id,email,display_name,status,created_at,updated_at) VALUES (?,?,?,?,'active',?,?)",
      params: [userId, tenantId, 'other@view.invalid', 'other', now, now]
    },
    {
      sql: "INSERT INTO identity_accounts(id,authentication_mode,owner_user_id,status,created_at) VALUES (?,'account',?,'active',?)",
      params: [accountId, userId, now]
    },
    {
      sql: "INSERT INTO identity_account_credentials(account_id,email,display_name,password_hash,version,created_at,updated_at) VALUES (?,?,?,'unusable:account',1,?,?)",
      params: [accountId, `other.${accountId}@accounts.invalid`, 'other', now, now]
    },
    {
      sql: "INSERT INTO identity_account_memberships(id,user_id,account_id,tenant_id,status,created_at) VALUES (?,?,?,?, 'linked',?)",
      params: [newEntityId(), userId, accountId, tenantId, now]
    },
    {
      sql: "INSERT INTO identity_login_devices(id,account_id,key_hash,user_agent,first_ip,last_ip,first_login_at,last_login_at,last_seen_at,is_primary) VALUES (?,?,?, 'OtherAgent/1.0',NULL,NULL,?,?,?,0)",
      params: [deviceId, accountId, hashSessionToken('view-other-key'), now, now, now]
    },
    {
      sql: "INSERT INTO identity_account_sessions(id,account_id,credential_version,token_hash,remember_me,expires_at,revoked_at,ip,user_agent,device_id,authenticated_by,created_at) VALUES (?,?,1,?,0,?,NULL,NULL,NULL,?,'password',?)",
      params: [
        newEntityId(),
        accountId,
        hashSessionToken(token),
        new Date(Date.parse(now) + 60 * 60_000).toISOString(),
        deviceId,
        now
      ]
    }
  ]);
  return { token, deviceId };
}

describe('data: personal local device trust pairing invitations', () => {
  it('binds a new device to the inviting account with an independent credential (I03)', async () => {
    const ctx = await openAuthority();
    try {
      const issuer = await ctx.accounts.localDefault(metadata('issuer-key'));
      const token = issuer.login.token;
      const accountId = issuer.login.principal.authentication.accountId;

      const issued = await ctx.trust.createPairingInvitation({ token, purpose: 'device-connect' });
      expect(issued.code.startsWith('pair_')).toBe(true);
      expect(issued.purpose).toBe('device-connect');
      // Storage keeps only the hash — the raw code never persists.
      const stored = (
        await ctx.db.query('SELECT code_hash FROM identity_pairing_invitations WHERE id=?', [
          issued.invitationId
        ])
      ).rows[0];
      expect(String(stored?.['code_hash'])).toBe(hashSessionToken(issued.code));
      expect(String(stored?.['code_hash'])).not.toContain(issued.code);

      const consumed = await ctx.trust.consumePairingInvitation({
        code: issued.code,
        deviceKey: 'new-device-key',
        metadata: metadata('new-device-key')
      });
      expect(consumed.accountId).toBe(accountId);
      expect(consumed.generation).toBe(1);

      const status = await ctx.trust.deviceCredentialStatus({ deviceKey: 'new-device-key' });
      expect(status).toMatchObject({
        state: 'eligible',
        accountId,
        generation: 1,
        expiresAt: null
      });
      // The issuer keeps its own credential and its live session.
      expect(await ctx.trust.deviceCredentialStatus({ deviceKey: 'issuer-key' })).toMatchObject({
        state: 'eligible',
        accountId
      });
      expect((await ctx.accounts.resolve(token))?.authentication.accountId).toBe(accountId);
    } finally {
      await ctx.cleanup();
    }
  });

  it('refuses a second confirmation, expired, and revoked invitations (H07)', async () => {
    const ctx = await openAuthority();
    try {
      const issuer = await ctx.accounts.localDefault(metadata('issuer-key'));
      const token = issuer.login.token;

      const singleUse = await ctx.trust.createPairingInvitation({
        token,
        purpose: 'device-connect'
      });
      await ctx.trust.consumePairingInvitation({
        code: singleUse.code,
        deviceKey: 'first-taker',
        metadata: metadata('first-taker')
      });
      await expect(
        ctx.trust.consumePairingInvitation({
          code: singleUse.code,
          deviceKey: 'second-taker',
          metadata: metadata('second-taker')
        })
      ).rejects.toMatchObject({ code: 'PAIRING_ALREADY_USED' });

      const shortLived = await ctx.trust.createPairingInvitation({
        token,
        purpose: 'device-connect',
        ttlMs: 1_000
      });
      ctx.advance(1_500);
      await expect(
        ctx.trust.consumePairingInvitation({
          code: shortLived.code,
          deviceKey: 'late-taker',
          metadata: metadata('late-taker')
        })
      ).rejects.toMatchObject({ code: 'PAIRING_EXPIRED' });

      const revoked = await ctx.trust.createPairingInvitation({ token, purpose: 'device-connect' });
      await ctx.trust.revokePairingInvitation({ token, invitationId: revoked.invitationId });
      // Revoking again is idempotent, not an error.
      await ctx.trust.revokePairingInvitation({ token, invitationId: revoked.invitationId });
      await expect(
        ctx.trust.consumePairingInvitation({
          code: revoked.code,
          deviceKey: 'never-taker',
          metadata: metadata('never-taker')
        })
      ).rejects.toMatchObject({ code: 'PAIRING_REVOKED' });

      await expect(
        ctx.trust.revokePairingInvitation({ token, invitationId: 'no-such-invitation' })
      ).rejects.toMatchObject({ code: 'PAIRING_NOT_FOUND' });
    } finally {
      await ctx.cleanup();
    }
  });

  it('burns attempts even when the bind fails, then exhausts the invitation (H07)', async () => {
    const ctx = await openAuthority();
    try {
      const issuer = await ctx.accounts.localDefault(metadata('issuer-key'));
      const token = issuer.login.token;
      const oneShot = await ctx.trust.createPairingInvitation({
        token,
        purpose: 'device-connect',
        maxAttempts: 1
      });
      // The issuer's own key is already bound to a device identity on this
      // account — the bind must fail, but the attempt is spent.
      await expect(
        ctx.trust.consumePairingInvitation({
          code: oneShot.code,
          deviceKey: 'issuer-key',
          metadata: metadata('issuer-key')
        })
      ).rejects.toMatchObject({ code: 'DEVICE_KEY_ALREADY_BOUND' });
      await expect(
        ctx.trust.consumePairingInvitation({
          code: oneShot.code,
          deviceKey: 'honest-latecomer',
          metadata: metadata('honest-latecomer')
        })
      ).rejects.toMatchObject({ code: 'PAIRING_TOO_MANY_ATTEMPTS' });
      const stored = (
        await ctx.db.query(
          'SELECT attempts,max_attempts,consumed_at FROM identity_pairing_invitations WHERE id=?',
          [oneShot.invitationId]
        )
      ).rows[0];
      expect(Number(stored?.['attempts'])).toBe(1);
      expect(stored?.['consumed_at']).toBeNull();
    } finally {
      await ctx.cleanup();
    }
  });

  it('separates pairing purposes from collaboration invitations (I12) and rejects unknown codes', async () => {
    const ctx = await openAuthority();
    try {
      const issuer = await ctx.accounts.localDefault(metadata('issuer-key'));
      await expect(
        ctx.trust.createPairingInvitation({
          token: issuer.login.token,
          // Collaboration invitations are session participants, never a
          // pairing purpose on this port.
          purpose: 'collaboration-invite' as never
        })
      ).rejects.toMatchObject({ code: 'PAIRING_PURPOSE_UNSUPPORTED' });
      await expect(
        ctx.trust.consumePairingInvitation({
          code: '',
          deviceKey: 'some-key',
          metadata: metadata()
        })
      ).rejects.toMatchObject({ code: 'PAIRING_NOT_FOUND' });
      await expect(
        ctx.trust.consumePairingInvitation({
          code: 'pair_not_issued',
          deviceKey: 'some-key',
          metadata: metadata()
        })
      ).rejects.toMatchObject({ code: 'PAIRING_NOT_FOUND' });
      // Authentication for issuance always comes from a presented session.
      await expect(
        ctx.trust.createPairingInvitation({ token: 'acs_forged', purpose: 'device-connect' })
      ).rejects.toMatchObject({ code: 'DEVICE_AUTH_REQUIRED' });
    } finally {
      await ctx.cleanup();
    }
  });
});

describe('data: personal local device credential generations', () => {
  it('rotates the active generation without touching sessions or other devices (I15)', async () => {
    const ctx = await openAuthority();
    try {
      const issuer = await ctx.accounts.localDefault(metadata('old-key'));
      const token = issuer.login.token;
      const rotated = await ctx.trust.rotateDeviceCredential({ token, nextDeviceKey: 'new-key' });
      expect(rotated.generation).toBe(2);
      expect(rotated.retiredGeneration).toBe(1);

      // The retired credential never authenticates again...
      expect(await ctx.trust.deviceCredentialStatus({ deviceKey: 'old-key' })).toBeNull();
      // ...and cannot be re-registered under any account or device.
      const issued = await ctx.trust.createPairingInvitation({ token, purpose: 'device-connect' });
      await expect(
        ctx.trust.consumePairingInvitation({
          code: issued.code,
          deviceKey: 'old-key',
          metadata: metadata('old-key')
        })
      ).rejects.toMatchObject({ code: 'DEVICE_KEY_ALREADY_BOUND' });
      await expect(
        ctx.trust.rotateDeviceCredential({ token, nextDeviceKey: 'old-key' })
      ).rejects.toMatchObject({ code: 'DEVICE_KEY_ALREADY_BOUND' });

      // The new generation is the active credential; the session survived.
      const accountId = issuer.login.principal.authentication.accountId;
      expect(await ctx.trust.deviceCredentialStatus({ deviceKey: 'new-key' })).toMatchObject({
        state: 'eligible',
        accountId,
        generation: 2
      });
      expect((await ctx.accounts.resolve(token))?.authentication.accountId).toBe(accountId);
    } finally {
      await ctx.cleanup();
    }
  });

  it('reports blocked devices and offline hard deadlines, null for unknown keys (I07)', async () => {
    const ctx = await openAuthority();
    try {
      const issuer = await ctx.accounts.localDefault(metadata('blocked-key'));
      const accountId = issuer.login.principal.authentication.accountId;
      await ctx.db.transaction([
        {
          sql: "UPDATE identity_login_devices SET blocked_at='2026-10-17T10:00:01.000Z' WHERE account_id=? AND key_hash=?",
          params: [accountId, hashSessionToken('blocked-key')]
        }
      ]);
      expect(await ctx.trust.deviceCredentialStatus({ deviceKey: 'blocked-key' })).toMatchObject({
        state: 'blocked',
        accountId
      });
      expect(await ctx.trust.deviceCredentialStatus({ deviceKey: 'never-issued' })).toBeNull();
    } finally {
      await ctx.cleanup();
    }
  });

  it('enforces the offline hard deadline on short-term credentials', async () => {
    const ctx = await openAuthority();
    try {
      const issuer = await ctx.accounts.localDefault(metadata('issuer-key'));
      const accountId = issuer.login.principal.authentication.accountId;
      const issued = await ctx.trust.createPairingInvitation({
        token: issuer.login.token,
        purpose: 'device-connect'
      });
      await ctx.trust.consumePairingInvitation({
        code: issued.code,
        deviceKey: 'short-term-key',
        metadata: metadata('short-term-key')
      });
      // A generation-level expires_at in the past is a hard deadline: no
      // amount of restored connectivity forgives it.
      await ctx.db.transaction([
        {
          sql: "UPDATE identity_device_credential_generations SET expires_at='2026-10-17T09:59:00.000Z' WHERE key_hash=?",
          params: [hashSessionToken('short-term-key')]
        }
      ]);
      expect(await ctx.trust.deviceCredentialStatus({ deviceKey: 'short-term-key' })).toMatchObject(
        {
          state: 'expired',
          accountId,
          generation: 1
        }
      );
    } finally {
      await ctx.cleanup();
    }
  });

  it('refuses rotation for keyless placeholder devices', async () => {
    const ctx = await openAuthority();
    try {
      const login = await ctx.accounts.localDefault(metadata());
      await expect(
        ctx.trust.rotateDeviceCredential({ token: login.login.token, nextDeviceKey: 'any-key' })
      ).rejects.toMatchObject({ code: 'DEVICE_CREDENTIAL_MISSING' });
    } finally {
      await ctx.cleanup();
    }
  });

  it('rotates from the presented device key alone — the initiator has no session (03b)', async () => {
    const ctx = await openAuthority();
    try {
      const issuer = await ctx.accounts.localDefault(metadata('with-key-current'));
      const accountId = issuer.login.principal.authentication.accountId;
      const before = await ctx.trust.deviceCredentialStatus({ deviceKey: 'with-key-current' });
      if (before?.state !== 'eligible') throw new Error('expected an eligible presented key');

      // No token, no cookie: the CURRENT generation key is the whole proof.
      const rotated = await ctx.trust.rotateDeviceCredentialWithKey({
        currentDeviceKey: 'with-key-current',
        nextDeviceKey: 'with-key-next'
      });
      expect(rotated).toMatchObject({
        deviceId: before.deviceId,
        generation: 2,
        retiredGeneration: 1,
        expiresAt: null
      });

      // The old generation is retired for authentication too, not just status.
      expect(await ctx.trust.deviceCredentialStatus({ deviceKey: 'with-key-current' })).toBeNull();
      expect(await ctx.trust.deviceCredentialStatus({ deviceKey: 'with-key-next' })).toMatchObject({
        state: 'eligible',
        deviceId: before.deviceId,
        accountId,
        generation: 2
      });
      // The devices row moved with the active generation (session/bind reads).
      const deviceRow = (
        await ctx.db.query('SELECT key_hash FROM identity_login_devices WHERE id=?', [
          before.deviceId
        ])
      ).rows[0];
      expect(String(deviceRow?.['key_hash'])).toBe(hashSessionToken('with-key-next'));
      // The account session this device was bound to is untouched.
      expect((await ctx.accounts.resolve(issuer.login.token))?.authentication.accountId).toBe(
        accountId
      );
      // Audited with the same action the session twin writes.
      const audits = (
        await ctx.db.query(
          "SELECT payload FROM identity_audit_log WHERE action='account.device.credential.rotate'"
        )
      ).rows;
      expect(audits).toHaveLength(1);
      expect(JSON.parse(String(audits[0]?.['payload']))).toMatchObject({
        retiredGeneration: 1,
        generation: 2
      });
      // The spent key cannot walk back in, and the fresh key cannot be reused.
      await expect(
        ctx.trust.rotateDeviceCredentialWithKey({
          currentDeviceKey: 'with-key-current',
          nextDeviceKey: 'with-key-next-2'
        })
      ).rejects.toMatchObject({ code: 'DEVICE_AUTH_REQUIRED', statusCode: 401 });
      await expect(
        ctx.trust.rotateDeviceCredentialWithKey({
          currentDeviceKey: 'with-key-next',
          nextDeviceKey: 'with-key-next'
        })
      ).rejects.toMatchObject({ code: 'DEVICE_KEY_ALREADY_BOUND' });
      // A refused rotation leaves the live generation exactly where it was.
      expect(await ctx.trust.deviceCredentialStatus({ deviceKey: 'with-key-next' })).toMatchObject({
        state: 'eligible',
        generation: 2
      });
    } finally {
      await ctx.cleanup();
    }
  });

  it('fails the key-authenticated rotation closed for dead, weak and expired credentials', async () => {
    const ctx = await openAuthority();
    try {
      const issuer = await ctx.accounts.localDefault(metadata('fail-closed-key'));
      const accountId = issuer.login.principal.authentication.accountId;

      // Unknown key and an empty next key never reach a write.
      await expect(
        ctx.trust.rotateDeviceCredentialWithKey({
          currentDeviceKey: 'never-issued',
          nextDeviceKey: 'irrelevant'
        })
      ).rejects.toMatchObject({ code: 'DEVICE_AUTH_REQUIRED', statusCode: 401 });
      await expect(
        ctx.trust.rotateDeviceCredentialWithKey({
          currentDeviceKey: 'fail-closed-key',
          nextDeviceKey: ''
        })
      ).rejects.toMatchObject({ code: 'DEVICE_CREDENTIAL_MISSING' });

      // Expiry is a typed, non-retryable state: re-pairing is the recovery.
      await ctx.db.transaction([
        {
          sql: "UPDATE identity_device_credential_generations SET expires_at='2026-10-17T09:59:00.000Z' WHERE key_hash=?",
          params: [hashSessionToken('fail-closed-key')]
        }
      ]);
      await expect(
        ctx.trust.rotateDeviceCredentialWithKey({
          currentDeviceKey: 'fail-closed-key',
          nextDeviceKey: 'after-expiry'
        })
      ).rejects.toMatchObject({ code: 'DEVICE_CREDENTIAL_EXPIRED', statusCode: 401 });
      await ctx.db.transaction([
        {
          sql: 'UPDATE identity_device_credential_generations SET expires_at=NULL WHERE key_hash=?',
          params: [hashSessionToken('fail-closed-key')]
        }
      ]);

      // A blocked device stops vouching for its own credential.
      await ctx.db.transaction([
        {
          sql: 'UPDATE identity_login_devices SET blocked_at=? WHERE account_id=? AND key_hash=?',
          params: ['2026-10-17T10:00:01.000Z', accountId, hashSessionToken('fail-closed-key')]
        }
      ]);
      await expect(
        ctx.trust.rotateDeviceCredentialWithKey({
          currentDeviceKey: 'fail-closed-key',
          nextDeviceKey: 'after-block'
        })
      ).rejects.toMatchObject({ code: 'DEVICE_AUTH_REQUIRED' });
      await ctx.db.transaction([
        {
          sql: 'UPDATE identity_login_devices SET blocked_at=NULL WHERE account_id=?',
          params: [accountId]
        }
      ]);

      // A disabled account vouches for nothing, whatever the credential says.
      await ctx.db.transaction([
        { sql: "UPDATE identity_accounts SET status='disabled' WHERE id=?", params: [accountId] }
      ]);
      await expect(
        ctx.trust.rotateDeviceCredentialWithKey({
          currentDeviceKey: 'fail-closed-key',
          nextDeviceKey: 'after-disable'
        })
      ).rejects.toMatchObject({ code: 'DEVICE_AUTH_REQUIRED' });

      // None of the refusals wrote anything: no next generation, no audit.
      const generations = (
        await ctx.db.query(
          'SELECT COUNT(*) AS n FROM identity_device_credential_generations WHERE device_id=(SELECT device_id FROM identity_device_credential_generations WHERE key_hash=?)',
          [hashSessionToken('fail-closed-key')]
        )
      ).rows[0];
      expect(Number(generations?.['n'])).toBe(1);
      const audits = (
        await ctx.db.query(
          "SELECT COUNT(*) AS n FROM identity_audit_log WHERE action='account.device.credential.rotate'"
        )
      ).rows[0];
      expect(Number(audits?.['n'])).toBe(0);
    } finally {
      await ctx.cleanup();
    }
  });
});

describe('data: personal local device connection leases', () => {
  it('leases only for presented sessions and releases explicitly', async () => {
    const ctx = await openAuthority();
    try {
      const issuer = await ctx.accounts.localDefault(metadata('lease-key'));
      expect(
        await ctx.trust.leaseDeviceConnection({
          token: issuer.login.token,
          connectionId: 'conn-1'
        })
      ).toBe(true);
      const leased = (
        await ctx.db.query("SELECT device_id FROM identity_device_connections WHERE id='conn-1'")
      ).rows[0];
      expect(leased).toBeDefined();
      expect(
        await ctx.trust.leaseDeviceConnection({ token: 'acs_garbage', connectionId: 'conn-2' })
      ).toBe(false);
      await ctx.trust.releaseDeviceConnection('conn-1');
      expect(
        (
          await ctx.db.query(
            "SELECT count(*) AS n FROM identity_device_connections WHERE id='conn-1'"
          )
        ).rows[0]?.['n']
      ).toBe(0);
    } finally {
      await ctx.cleanup();
    }
  });
});

describe('data: personal local device trust clock hardening (H14)', () => {
  // The trust clock floor is the highest timestamp any trust write committed.
  // A device that rolls its wall clock back mid-offline must not un-expire a
  // credential, revive an invitation, or mint a longer deadline. The
  // lease writes below double as floor ratchets; the short invitation TTL and
  // the ±few-minute jumps keep the 10-minute session TTL intact.

  it('a rolled-back clock cannot revive an expired invitation', async () => {
    const ctx = await openAuthority();
    try {
      const issuer = await ctx.accounts.localDefault(metadata('h14-invite-key'));
      const issued = await ctx.trust.createPairingInvitation({
        token: issuer.login.token,
        purpose: 'device-connect',
        ttlMs: 60_000 // expires 10:01
      });
      ctx.advance(5 * 60_000); // 10:05 — past expiry; the lease ratchets the floor.
      expect(
        await ctx.trust.leaseDeviceConnection({ token: issuer.login.token, connectionId: 'h14-a' })
      ).toBe(true);
      ctx.advance(-4 * 60_000 - 30_000); // wall clock back to 10:00:30, before expiry
      await expect(
        ctx.trust.consumePairingInvitation({
          code: issued.code,
          deviceKey: 'rollback-key',
          metadata: metadata('rollback-key')
        })
      ).rejects.toMatchObject({ code: 'PAIRING_EXPIRED' });
    } finally {
      await ctx.cleanup();
    }
  });

  it('a rolled-back clock cannot un-expire a credential hard deadline', async () => {
    const ctx = await openAuthority();
    try {
      const issuer = await ctx.accounts.localDefault(metadata('h14-deadline-key'));
      const keyHash = hashSessionToken('h14-deadline-key');
      await ctx.db.transaction([
        {
          sql: "UPDATE identity_device_credential_generations SET expires_at='2026-10-17T10:02:00.000Z' WHERE key_hash=?",
          params: [keyHash]
        }
      ]);
      expect(
        await ctx.trust.deviceCredentialStatus({ deviceKey: 'h14-deadline-key' })
      ).toMatchObject({ state: 'eligible' });
      ctx.advance(5 * 60_000); // 10:05 — past the deadline
      expect(
        await ctx.trust.leaseDeviceConnection({ token: issuer.login.token, connectionId: 'h14-b' })
      ).toBe(true);
      expect(
        await ctx.trust.deviceCredentialStatus({ deviceKey: 'h14-deadline-key' })
      ).toMatchObject({ state: 'expired' });
      ctx.advance(-4 * 60_000); // back to 10:01, before the deadline
      expect(
        await ctx.trust.deviceCredentialStatus({ deviceKey: 'h14-deadline-key' })
      ).toMatchObject({ state: 'expired' });
    } finally {
      await ctx.cleanup();
    }
  });

  it('computes new deadlines from effective time; reads never move the floor', async () => {
    const ctx = await openAuthority();
    try {
      const issuer = await ctx.accounts.localDefault(metadata('h14-effective-key'));
      await ctx.trust.createPairingInvitation({
        token: issuer.login.token,
        purpose: 'device-connect',
        ttlMs: 60_000
      });
      ctx.advance(5 * 60_000); // 10:05
      expect(
        await ctx.trust.leaseDeviceConnection({ token: issuer.login.token, connectionId: 'h14-c' })
      ).toBe(true);
      ctx.advance(-3 * 60_000); // wall clock 10:02, floor 10:05
      const issued = await ctx.trust.createPairingInvitation({
        token: issuer.login.token,
        purpose: 'device-connect'
      });
      // Deadline from the effective time (10:05 + 10min), not the rolled-back
      // wall clock (10:02 + 10min would extend the invitation's life).
      expect(issued.expiresAt).toBe('2026-10-17T10:15:00.000Z');
      // A pure read resolves unknown keys without touching the floor.
      expect(await ctx.trust.deviceCredentialStatus({ deviceKey: 'never-seen' })).toBeNull();
      const floor = (await ctx.db.query('SELECT floor FROM identity_trust_clock WHERE singleton=1'))
        .rows[0];
      expect(String(floor?.['floor'])).toBe('2026-10-17T10:05:00.000Z');
    } finally {
      await ctx.cleanup();
    }
  });

  it('the persisted floor alone keeps a lagging handle from reviving expired trust', async () => {
    const ctx = await openAuthority();
    try {
      const issuer = await ctx.accounts.localDefault(metadata('h14-lagging-key'));
      const issued = await ctx.trust.createPairingInvitation({
        token: issuer.login.token,
        purpose: 'device-connect',
        ttlMs: 60_000
      });
      const seeded = await ctx.trust.cacheAuthorization({
        deviceKey: 'h14-lagging-key',
        scopeKey: 'scope:lagging',
        decision: { allowed: true, reason: 'granted' },
        authorityTtlMs: 60_000
      });
      expect(seeded).toMatchObject({ stored: true, expiresAt: '2026-10-17T10:01:00.000Z' });
      ctx.advance(5 * 60_000);
      expect(
        await ctx.trust.leaseDeviceConnection({ token: issuer.login.token, connectionId: 'h14-d' })
      ).toBe(true);
      // A new handle has no in-memory samples: only the persisted floor stands between it and 10:00:30.
      const lagging = await openSqliteDeviceTrustStore(ctx.db, {
        now: () => new Date('2026-10-17T10:00:30.000Z')
      });
      await expect(
        lagging.consumePairingInvitation({
          code: issued.code,
          deviceKey: 'lagging-key',
          metadata: metadata('lagging-key')
        })
      ).rejects.toMatchObject({ code: 'PAIRING_EXPIRED' });
      expect(
        await lagging.cachedAuthorization({
          deviceKey: 'h14-lagging-key',
          scopeKey: 'scope:lagging'
        })
      ).toEqual({ hit: false, cause: 'entry_expired' });
    } finally {
      await ctx.cleanup();
    }
  });

  it('a write from a lagging handle never moves the floor backward', async () => {
    const ctx = await openAuthority();
    try {
      const issuer = await ctx.accounts.localDefault(metadata('h14-forward-key'));
      ctx.advance(5 * 60_000);
      expect(
        await ctx.trust.leaseDeviceConnection({ token: issuer.login.token, connectionId: 'h14-e' })
      ).toBe(true);
      const lagging = await openSqliteDeviceTrustStore(ctx.db, {
        now: () => new Date('2026-10-17T10:01:00.000Z')
      });
      const issued = await lagging.createPairingInvitation({
        token: issuer.login.token,
        purpose: 'device-connect',
        ttlMs: 60_000
      });
      expect(issued.expiresAt).toBe('2026-10-17T10:06:00.000Z');
      expect(
        await lagging.leaseDeviceConnection({ token: issuer.login.token, connectionId: 'h14-f' })
      ).toBe(true);
      const floor = (await ctx.db.query('SELECT floor FROM identity_trust_clock WHERE singleton=1'))
        .rows[0];
      expect(String(floor?.['floor'])).toBe('2026-10-17T10:05:00.000Z');
    } finally {
      await ctx.cleanup();
    }
  });

  it('refuses an expired device session after observing expiry, even if the wall clock rolls back', async () => {
    const ctx = await openAuthority();
    try {
      const issuer = await ctx.accounts.localDefault(metadata('h14-session-key'));
      const tokenHash = hashSessionToken(issuer.login.token);
      await ctx.db.transaction([
        {
          sql: 'UPDATE identity_account_sessions SET expires_at=? WHERE token_hash=?',
          params: ['2026-10-17T10:02:00.000Z', tokenHash]
        }
      ]);

      // A live session is a read and does not advance the floor.
      ctx.advance(60_000);
      expect(await ctx.trust.listDevices({ token: issuer.login.token })).toHaveLength(1);
      expect(
        (await ctx.db.query('SELECT floor FROM identity_trust_clock WHERE singleton=1')).rows
      ).toHaveLength(0);

      // Observe expiry, then create a lagging handle as if after a restart.
      ctx.advance(4 * 60_000);
      await expect(ctx.trust.listDevices({ token: issuer.login.token })).rejects.toMatchObject({
        code: 'DEVICE_AUTH_REQUIRED',
        statusCode: 401
      });
      expect(
        (await ctx.db.query('SELECT floor FROM identity_trust_clock WHERE singleton=1')).rows[0]
      ).toMatchObject({ floor: '2026-10-17T10:02:00.000Z' });

      const lagging = await openSqliteDeviceTrustStore(ctx.db, {
        now: () => new Date('2026-10-17T10:01:00.000Z')
      });
      await expect(
        lagging.createPairingInvitation({ token: issuer.login.token, purpose: 'device-connect' })
      ).rejects.toMatchObject({ code: 'DEVICE_AUTH_REQUIRED', statusCode: 401 });
      await expect(lagging.listDevices({ token: issuer.login.token })).rejects.toMatchObject({
        code: 'DEVICE_AUTH_REQUIRED',
        statusCode: 401
      });

      // A fresh session above the persisted floor remains usable without moving it.
      ctx.advance(-4 * 60_000);
      const fresh = await ctx.accounts.localDefault(metadata('h14-session-key'));
      expect(await lagging.listDevices({ token: fresh.login.token })).toHaveLength(1);
      expect(
        (await ctx.db.query('SELECT floor FROM identity_trust_clock WHERE singleton=1')).rows[0]
      ).toMatchObject({ floor: '2026-10-17T10:02:00.000Z' });
    } finally {
      await ctx.cleanup();
    }
  });
});

describe('data: personal local identity exit facts (EC-05c/EC-08, I08)', () => {
  it('derives governance from tenant kind, follows enterprise exit, keeps personal data alive', async () => {
    const ctx = await openAuthority();
    const facts = await openSqliteIdentityExitFacts(ctx.db);
    try {
      const issuer = await ctx.accounts.localDefault(metadata('exit-key'));
      const accountId = issuer.login.principal.authentication.accountId;

      // Personal tenant: the account owner exits freely — governance 'none'.
      const personal = await facts.tenantExitPolicy(issuer.tenantId);
      expect(personal).toMatchObject({
        tenantId: issuer.tenantId,
        tenantKind: 'personal',
        governance: 'none',
        tenantStatus: 'active',
        accountsActive: true
      });
      expect(personal?.accountIds).toEqual([accountId]);

      // An enterprise tenant the account joined: policy stays at the
      // organization's authority — governance 'restricted'.
      const orgTenantId = newEntityId();
      const orgUserId = newEntityId();
      const now = '2026-10-17T10:00:00.000Z';
      await ctx.db.transaction([
        {
          sql: "INSERT INTO identity_tenants(id,name,kind,status,created_at) VALUES (?,'exit-org','organization','active',?)",
          params: [orgTenantId, now]
        },
        {
          sql: "INSERT INTO identity_users(id,tenant_id,email,display_name,status,created_at,updated_at) VALUES (?,?,?,?,'active',?,?)",
          params: [orgUserId, orgTenantId, 'org.member@exit.invalid', 'org member', now, now]
        },
        {
          sql: "INSERT INTO identity_account_memberships(id,user_id,account_id,tenant_id,status,created_at) VALUES (?,?,?,?, 'linked',?)",
          params: [newEntityId(), orgUserId, accountId, orgTenantId, now]
        }
      ]);
      const org = await facts.tenantExitPolicy(orgTenantId);
      expect(org).toMatchObject({
        tenantKind: 'organization',
        governance: 'restricted',
        accountsActive: true
      });
      expect(org?.accountIds).toEqual([accountId]);

      // Enterprise exit (membership left): the account leaves the org tenant's
      // facts — the organization keeps its resources — while the PERSONAL side
      // is untouched: same tenant policy, session still resolves.
      await ctx.db.transaction([
        {
          sql: "UPDATE identity_account_memberships SET status='left' WHERE tenant_id=? AND account_id=?",
          params: [orgTenantId, accountId]
        }
      ]);
      expect((await facts.tenantExitPolicy(orgTenantId))?.accountIds).toEqual([]);
      expect(await facts.tenantExitPolicy(issuer.tenantId)).toMatchObject({
        tenantKind: 'personal',
        governance: 'none',
        accountsActive: true
      });
      expect((await ctx.accounts.resolve(issuer.login.token))?.authentication.accountId).toBe(
        accountId
      );

      // Unknown tenant: unreadable facts block the exit plan, never "none".
      expect(await facts.tenantExitPolicy(newEntityId())).toBeNull();
    } finally {
      await ctx.cleanup();
    }
  });
});

describe('data: personal local device connection view (A05 read-only listDevices)', () => {
  // Read-only face for the connection status view: the account comes from
  // the presented session token, never a caller-supplied id; the rows
  // carry presentation facts only — no key hashes, no addresses. Status
  // precedence: blocked ⇒ revoked, live lease ⇒ active, recent presence ⇒
  // pending, otherwise expired; `degraded` stays a serving-side policy the
  // identity authority never guesses.

  const mobileUa =
    'Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.0 Mobile/15E148 Safari/604.1';

  async function openView() {
    const directory = await mkdtemp(join(tmpdir(), 'keeco-device-view-'));
    const db = await SqliteDatabase.open(join(directory, 'keeco.sqlite3'));
    let clock = new Date('2026-10-17T10:00:00.000Z');
    const accounts = await openSqliteAccountIdentityStore(db, {
      sessionTtlMs: 10 * 60_000,
      rememberMeTtlMs: 60 * 60_000,
      now: () => clock
    });
    const trust = await openSqliteDeviceTrustStore(db, {
      now: () => clock,
      presenceWindowMs: 5_000
    });
    const cleanup = async () => {
      try {
        await db.close();
      } finally {
        await rm(directory, { recursive: true, force: true });
      }
    };
    return {
      db,
      accounts,
      trust,
      cleanup,
      advance(ms: number) {
        clock = new Date(clock.getTime() + ms);
      }
    };
  }

  const pair = async (
    ctx: Awaited<ReturnType<typeof openView>>,
    token: string,
    userAgent: string | null,
    deviceKey: string
  ) => {
    const issued = await ctx.trust.createPairingInvitation({ token, purpose: 'device-connect' });
    return ctx.trust.consumePairingInvitation({
      code: issued.code,
      deviceKey,
      metadata: { ip: '127.0.0.1', userAgent, deviceKey }
    });
  };

  it('scopes to the presenting account and exposes presentation facts only (I07)', async () => {
    const ctx = await openView();
    try {
      const issuer = await ctx.accounts.localDefault(metadata('view-issuer-key'));
      const other = await secondAccount(ctx);
      ctx.advance(1_000); // distinct first_login_at ⇒ deterministic view order
      const paired = await pair(ctx, issuer.login.token, mobileUa, 'view-paired-key');
      expect(paired.generation).toBe(1);

      const mine = await ctx.trust.listDevices({ token: issuer.login.token });
      expect(mine).toHaveLength(2);
      // The other account sees only its own device — no cross-account leak.
      const theirs = await ctx.trust.listDevices({ token: other.token });
      expect(theirs).toHaveLength(1);
      expect(theirs[0]?.id).toBe(other.deviceId);

      const [primary, mobile] = mine;
      if (!primary || !mobile) throw new Error('Expected both paired devices');
      expect(primary.status).toBe('pending'); // paired, seen now, no lease yet
      expect(primary.credentialGeneration).toBe(1);
      expect(primary.peer).toEqual({ kind: 'desktop', label: 'keeco-device-trust-test' });
      expect(primary.expiresAt).toBeNull();
      expect(primary.establishedAt).toBe('2026-10-17T10:00:00.000Z');
      expect(primary.lastSeenAt).toBe('2026-10-17T10:00:00.000Z');

      expect(mobile.peer.kind).toBe('mobile');
      expect(mobile.peer.label).toBe(mobileUa.slice(0, 40));
      expect(mobile.id).toBe(paired.deviceId);

      // Presentation facts only: no key hashes, no addresses, no device keys.
      const json = JSON.stringify(mine);
      for (const secret of [
        'key_hash',
        'first_ip',
        'last_ip',
        '127.0.0.1',
        'view-issuer-key',
        'view-paired-key',
        'view-other-key'
      ]) {
        expect(json).not.toContain(secret);
      }
    } finally {
      await ctx.cleanup();
    }
  });

  it('derives revoked > active > pending > expired on the effective clock (H14 discipline)', async () => {
    const ctx = await openView();
    try {
      const issuer = await ctx.accounts.localDefault(metadata('view-status-key'));
      const token = issuer.login.token;
      const paired = await pair(ctx, token, 'KeeCo Desktop Electron/1.0', 'view-status-paired');
      const primaryId = String(
        (
          await ctx.db.query('SELECT device_id FROM identity_account_sessions WHERE token_hash=?', [
            hashSessionToken(token)
          ])
        ).rows[0]?.['device_id']
      );
      const primaryView = async () =>
        (await ctx.trust.listDevices({ token })).find((view) => view.id === primaryId);

      // Live lease ⇒ active, carrying the lease row's own expiry (45s default).
      expect(await ctx.trust.leaseDeviceConnection({ token, connectionId: 'view-conn-a' })).toBe(
        true
      );
      expect(await primaryView()).toMatchObject({
        status: 'active',
        expiresAt: '2026-10-17T10:00:45.000Z'
      });

      // Blocked wins over a live lease row; a revoked row carries no lease promise.
      ctx.advance(1_000); // 10:00:01
      await ctx.db.transaction([
        {
          sql: "INSERT INTO identity_device_connections(id,device_id,expires_at) VALUES ('view-conn-b',?,'2026-10-17T10:01:00.000Z')",
          params: [paired.deviceId]
        },
        {
          sql: "UPDATE identity_login_devices SET blocked_at='2026-10-17T10:00:01.000Z' WHERE id=?",
          params: [paired.deviceId]
        }
      ]);
      const views = await ctx.trust.listDevices({ token });
      expect(views.find((view) => view.id === paired.deviceId)).toMatchObject({
        status: 'revoked', // precedence over the live lease
        expiresAt: null
      });

      // Touch last_seen at 10:00:18, let the lease lapse past the 5s presence
      // window, then ratchet the floor with a pairing write at 10:01:12.
      ctx.advance(17_000); // 10:00:18
      expect(await ctx.trust.leaseDeviceConnection({ token, connectionId: 'view-conn-c' })).toBe(
        true
      );
      expect(await primaryView()).toMatchObject({
        status: 'active',
        expiresAt: '2026-10-17T10:01:03.000Z'
      });
      ctx.advance(54_000); // 10:01:12 — lease-c (10:01:03) gone, presence window exceeded
      await ctx.trust.createPairingInvitation({ token, purpose: 'device-connect' }); // floor ratchet, no touch
      expect((await primaryView())?.status).toBe('expired');

      // Roll the wall clock back before everything: the read must use the
      // effective floor (10:01:12 ⇒ expired), not the raw clock (10:00:20
      // would show the 10:01:03 lease as live) — no time travel.
      ctx.advance(-52_000); // wall 10:00:20, floor 10:01:12
      expect((await primaryView())?.status).toBe('expired');
    } finally {
      await ctx.cleanup();
    }
  });

  it('tracks the active credential generation and classifies peers from the pairing user agent', async () => {
    const ctx = await openView();
    try {
      const issuer = await ctx.accounts.localDefault(metadata('view-gen-key'));
      const token = issuer.login.token;
      const web = await pair(
        ctx,
        token,
        'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36',
        'view-web-key'
      );
      const unnamed = await pair(ctx, token, null, 'view-unnamed-key');

      // Rotation retires generation 1 and issues 2 for the primary device.
      const rotated = await ctx.trust.rotateDeviceCredential({
        token,
        nextDeviceKey: 'view-gen-key-2'
      });
      expect(rotated.generation).toBe(2);

      // Retiring the web device's only generation leaves zero active.
      await ctx.db.transaction([
        {
          sql: "UPDATE identity_device_credential_generations SET retired_at='2026-10-17T10:00:00.000Z' WHERE device_id=?",
          params: [web.deviceId]
        }
      ]);

      const views = await ctx.trust.listDevices({ token });
      const byId = new Map(views.map((view) => [view.id, view]));
      expect(views).toHaveLength(3);
      expect(byId.get(rotated.deviceId)?.credentialGeneration).toBe(2);
      expect(byId.get(web.deviceId)?.credentialGeneration).toBe(0);
      expect(byId.get(web.deviceId)?.peer.kind).toBe('web');
      expect(byId.get(unnamed.deviceId)?.peer).toEqual({
        kind: 'desktop',
        label: `Device ${unnamed.deviceId.slice(0, 8)}`
      });
    } finally {
      await ctx.cleanup();
    }
  });
});

describe('data: personal local device endpoint registry (delegation routing facts)', () => {
  // A04 initiator request (2026-10-18): endpointOf(deviceId) is the routing
  // fact behind the `device:<id>` delegation scope. Null is TOTAL — unpaired,
  // blocked, fully expired, unlearned — because the liveness join lives in
  // the authority, never in an adapter. cloud:/local: scopes never arrive
  // here. Anchors: I07 (foreign device indistinguishable from missing),
  // H07 (a malformed hint must not burn a pairing attempt), I15 (rotation
  // never disturbs the endpoint of the same device).

  const HINT = 'http://192.168.1.42:8443/edge';

  async function pairedWithHint(ctx: Awaited<ReturnType<typeof openAuthority>>, hint?: string) {
    const issuer = await ctx.accounts.localDefault(metadata('registry-issuer-key'));
    const issued = await ctx.trust.createPairingInvitation({
      token: issuer.login.token,
      purpose: 'device-connect'
    });
    const deviceKey = randomBytes(32).toString('base64url');
    const consumed = await ctx.trust.consumePairingInvitation({
      code: issued.code,
      deviceKey,
      metadata: metadata(deviceKey),
      ...(hint === undefined ? {} : { endpointHint: hint })
    });
    return { issuer, consumed };
  }

  it('learns the endpoint at pairing consume and reads it back for routing (device scope)', async () => {
    const ctx = await openAuthority();
    try {
      const { consumed } = await pairedWithHint(ctx, HINT);
      const endpoint = await ctx.trust.endpointOf(consumed.deviceId);
      expect(endpoint).toEqual({
        // Normalized absolute base — one spelling per device in the registry.
        baseUrl: 'http://192.168.1.42:8443/edge',
        learnedAt: Date.parse('2026-10-17T10:00:00.000Z'),
        source: 'pairing'
      });

      // Without a hint nothing is learned — null means unlearned, not error.
      const { consumed: bare } = await pairedWithHint(ctx);
      expect(await ctx.trust.endpointOf(bare.deviceId)).toBeNull();
      // Unknown device ids are null, never a guess.
      expect(await ctx.trust.endpointOf(newEntityId())).toBeNull();
    } finally {
      await ctx.cleanup();
    }
  });

  it('refuses malformed hints before burning a pairing attempt (H07) and never stores them', async () => {
    const ctx = await openAuthority();
    try {
      const issuer = await ctx.accounts.localDefault(metadata('bad-hint-issuer'));
      const issued = await ctx.trust.createPairingInvitation({
        token: issuer.login.token,
        purpose: 'device-connect'
      });
      for (const hint of [
        'javascript:alert(1)',
        'not a url',
        'http://user:pass@host', // embedded credentials — §9.3-adjacent refusal
        'http://host/edge?token=x', // a request URL, not a base
        'ftp://host'
      ]) {
        await expect(
          ctx.trust.consumePairingInvitation({
            code: issued.code,
            deviceKey: 'never-bound',
            metadata: metadata('never-bound'),
            endpointHint: hint
          })
        ).rejects.toMatchObject({ code: 'ENDPOINT_INVALID' });
      }
      // Refusal happened BEFORE the attempt-burning batch: the invitation is
      // intact for a legitimate confirmation.
      const row = (
        await ctx.db.query('SELECT attempts FROM identity_pairing_invitations WHERE id=?', [
          issued.invitationId
        ])
      ).rows[0];
      expect(Number(row?.['attempts'])).toBe(0);
      expect(
        Number(
          (await ctx.db.query('SELECT count(*) AS n FROM identity_device_endpoints')).rows[0]?.['n']
        )
      ).toBe(0);
    } finally {
      await ctx.cleanup();
    }
  });

  it('keeps null for untrusted devices — blocked, fully expired, foreign writes refused (I07)', async () => {
    const ctx = await openAuthority();
    try {
      const { consumed } = await pairedWithHint(ctx, HINT);
      // Blocked (revoked): the row stays but steers nothing.
      await ctx.db.transaction([
        {
          sql: "UPDATE identity_login_devices SET blocked_at='2026-10-17T10:01:00.000Z' WHERE id=?",
          params: [consumed.deviceId]
        }
      ]);
      expect(await ctx.trust.endpointOf(consumed.deviceId)).toBeNull();
      await ctx.db.transaction([
        {
          sql: 'UPDATE identity_login_devices SET blocked_at=NULL WHERE id=?',
          params: [consumed.deviceId]
        }
      ]);

      // Every generation past its offline hard deadline: untrusted again.
      await ctx.db.transaction([
        {
          sql: "UPDATE identity_device_credential_generations SET expires_at='2026-10-17T10:00:00.000Z' WHERE device_id=?",
          params: [consumed.deviceId]
        }
      ]);
      expect(await ctx.trust.endpointOf(consumed.deviceId)).toBeNull();
      await ctx.db.transaction([
        {
          sql: 'UPDATE identity_device_credential_generations SET expires_at=NULL WHERE device_id=?',
          params: [consumed.deviceId]
        }
      ]);
      expect((await ctx.trust.endpointOf(consumed.deviceId))?.source).toBe('pairing');

      // A foreign account's operator cannot aim traffic at that device — and
      // cannot even learn whether it exists.
      const stranger = await secondAccount(ctx);
      await expect(
        ctx.trust.setDeviceEndpoint({
          token: stranger.token,
          deviceId: consumed.deviceId,
          baseUrl: 'http://attacker.example/steer'
        })
      ).rejects.toMatchObject({ code: 'DEVICE_NOT_FOUND' });
      expect((await ctx.trust.endpointOf(consumed.deviceId))?.baseUrl).toBe(
        'http://192.168.1.42:8443/edge'
      );
    } finally {
      await ctx.cleanup();
    }
  });

  it('learns from lease and operator set, rotation preserves, operator null forgets', async () => {
    const ctx = await openAuthority();
    try {
      const { issuer, consumed } = await pairedWithHint(ctx, HINT);

      // Lease-time learning records the fact for the device PRESENTING the
      // lease — the issuer's own login device, not the paired edge device.
      expect(
        await ctx.trust.leaseDeviceConnection({
          token: issuer.login.token,
          connectionId: 'conn-endpoint-1',
          observedBaseUrl: 'http://10.0.0.7:4310'
        })
      ).toBe(true);
      const issuerDevice = String(
        (
          await ctx.db.query(
            'SELECT id FROM identity_login_devices WHERE account_id=? AND is_primary=1',
            [issuer.login.principal.authentication.accountId]
          )
        ).rows[0]!['id']
      );
      expect(await ctx.trust.endpointOf(issuerDevice)).toMatchObject({
        baseUrl: 'http://10.0.0.7:4310/',
        source: 'lease'
      });
      // Learning is per-device: the paired device's pairing-time fact is
      // untouched by another device's lease.
      expect(await ctx.trust.endpointOf(consumed.deviceId)).toMatchObject({
        baseUrl: 'http://192.168.1.42:8443/edge',
        source: 'pairing'
      });

      // Rotation is the SAME device continuing: the endpoint survives untouched.
      const rotated = await ctx.trust.rotateDeviceCredential({
        token: issuer.login.token,
        nextDeviceKey: 'registry-issuer-key-2'
      });
      expect(rotated.generation).toBeGreaterThanOrEqual(2);
      expect(await ctx.trust.endpointOf(issuerDevice)).toMatchObject({
        baseUrl: 'http://10.0.0.7:4310/',
        source: 'lease'
      });

      // Operator set wins as the newest learn, and is audited.
      await ctx.trust.setDeviceEndpoint({
        token: issuer.login.token,
        deviceId: consumed.deviceId,
        baseUrl: 'https://edge.example.com/api'
      });
      expect(await ctx.trust.endpointOf(consumed.deviceId)).toMatchObject({
        baseUrl: 'https://edge.example.com/api',
        source: 'operator'
      });
      const audits = (
        await ctx.db.query(
          "SELECT payload FROM identity_audit_log WHERE action='account.device.endpoint'"
        )
      ).rows;
      // Order-independent: same trust-clock instant, so insertion order is
      // not a contract — the vocabulary of learn sources is.
      const payloads = audits.map((a) => String(a['payload'])).join('\n');
      expect(audits.length).toBeGreaterThanOrEqual(3); // pairing + lease + operator
      expect(payloads).toContain('operator');
      expect(payloads).toContain('pairing');
      expect(payloads).toContain('lease');

      // Operator null forgets — the routing fact, not the device.
      await ctx.trust.setDeviceEndpoint({
        token: issuer.login.token,
        deviceId: consumed.deviceId,
        baseUrl: null
      });
      expect(await ctx.trust.endpointOf(consumed.deviceId)).toBeNull();
      const clearedPayloads = (
        (
          await ctx.db.query(
            "SELECT payload FROM identity_audit_log WHERE action='account.device.endpoint'"
          )
        ).rows as { payload: string }[]
      ).map((r) => String(r['payload']));
      expect(clearedPayloads.filter((p) => p.includes('"cleared":true')).length).toBe(1);
    } finally {
      await ctx.cleanup();
    }
  });
});

describe('data: personal local identity migration re-entrancy (owner double-open)', () => {
  it('refuses to open identity data written by a newer runtime', async () => {
    const ctx = await openAuthority();
    try {
      const version = await ctx.db.query(
        "SELECT version FROM keeco_schema_versions WHERE domain='identity'"
      );
      const next = Number(version.rows[0]?.version) + 1;
      await ctx.db.migrate('identity', next, [{ sql: 'CREATE TABLE future_identity(id INTEGER)' }]);
      await expect(openSqliteDeviceTrustStore(ctx.db)).rejects.toMatchObject({
        code: 'sqlite_domain_schema_newer_than_runtime'
      });
      expect(
        (await ctx.db.query("SELECT version FROM keeco_schema_versions WHERE domain='identity'"))
          .rows[0]?.version
      ).toBe(next);
    } finally {
      await ctx.cleanup();
    }
  });

  // A05 static finding + A01 ruling 2026-10-18: applyIdentitySqliteMigrations
  // used to re-run migrate(1..N) unconditionally, and the owner driver
  // refuses downgrades — every second store open over one owner database
  // (the accounts→trust shape every suite here uses) died at step 1. It now
  // routes through the ONE shared applyDomainMigrations helper
  // (@keeco/storage/driver), which skips strictly-older steps and RE-RUNS
  // the recorded version so the driver re-verifies its checksum on every
  // open. This case pins both halves explicitly; the double-open shape
  // itself is exercised by every other test in this file via
  // openAuthority().

  it('re-opens stores over one owner and refuses a tampered recorded checksum', async () => {
    const ctx = await openAuthority();
    try {
      const issuer = await ctx.accounts.localDefault(metadata('reentry-key'));
      expect(issuer.login.token.startsWith('acs_')).toBe(true);

      // Direct second invocation: resolves instead of throwing
      // sqlite_domain_schema_newer_than_runtime, and advances nothing.
      const before = (
        await ctx.db.query("SELECT version FROM keeco_schema_versions WHERE domain='identity'")
      ).rows[0];
      await applyIdentitySqliteMigrations(ctx.db);
      const after = (
        await ctx.db.query("SELECT version FROM keeco_schema_versions WHERE domain='identity'")
      ).rows[0];
      expect(Number(after?.['version'])).toBe(Number(before?.['version']));
      expect(Number(after?.['version'])).toBeGreaterThanOrEqual(6);

      // A second STORE open over the same owner (the shape local-entry and
      // desktop-lite use) keeps working after the direct re-run.
      const trustAgain = await openSqliteDeviceTrustStore(ctx.db, {
        now: () => new Date('2026-10-17T10:00:00.000Z')
      });
      expect(await trustAgain.listDevices({ token: issuer.login.token })).toHaveLength(1);

      // Tampering with the recorded checksum of the CURRENT version is
      // detected on the next migration pass (equivalent to editing the
      // historical script): the recorded-version re-run compares checksums.
      await ctx.db.transaction([
        {
          sql: "UPDATE keeco_domain_migrations SET checksum='deadbeef' WHERE domain='identity' AND version=(SELECT version FROM keeco_schema_versions WHERE domain='identity')",
          params: []
        }
      ]);
      await expect(applyIdentitySqliteMigrations(ctx.db)).rejects.toMatchObject({
        code: 'sqlite_migration_checksum_mismatch'
      });
    } finally {
      await ctx.cleanup();
    }
  });
});
