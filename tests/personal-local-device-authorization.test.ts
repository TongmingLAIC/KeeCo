import { describe, expect, it } from 'vitest';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { SqliteDatabase } from '@keeco/storage';
import { sqliteEngine } from '@keeco/storage/driver';
import {
  AuthorizationUnavailableError,
  DeviceSubjectAuthorizer,
  IdentityAuthorizationService,
  openSqliteAccountIdentityStore,
  openSqliteDeviceAuthorizationStore,
  openSqliteDeviceTrustStore,
  SqlIdentityAuditWriter,
  openSqliteIdentityStore,
  SqlIdentityTransactor,
  SqlRoleDirectoryStore,
  hashSessionToken,
  type AccountUseCaseMetadata,
  type DeviceAuthorizationPort
} from '@keeco/identity';

/**
 * Cross-device authorization plane (EC-03/EC-06 identity side) — device
 * principals from presented credentials and the offline authorization cache
 * with a hard deadline. Sources only, never executed during development; one
 * temporary owner database per test.
 *
 * Acceptance anchors: I07 (identity derives from the presented credential,
 * never self-report), I05/I15 (rotation/revocation retire the old credential;
 * cached authority dies with it), H14 (clock rollback never extends the
 * offline hard deadline), R06 (expired authorization is an explainable miss,
 * never a silent widening).
 */

const metadata = (deviceKey?: string): AccountUseCaseMetadata => ({
  ip: '127.0.0.1',
  userAgent: 'keeco-device-auth-test',
  deviceKey
});

async function openAuthority() {
  const directory = await mkdtemp(join(tmpdir(), 'keeco-device-auth-'));
  const db = await SqliteDatabase.open(join(directory, 'keeco.sqlite3'));
  let clock = new Date('2026-10-17T10:00:00.000Z');
  const accounts = await openSqliteAccountIdentityStore(db, {
    sessionTtlMs: 30 * 60_000,
    rememberMeTtlMs: 30 * 60_000,
    now: () => clock
  });
  const trust = await openSqliteDeviceTrustStore(db, { now: () => clock });
  const authorization = await openSqliteDeviceAuthorizationStore(db, {
    now: () => clock,
    cacheTtlMs: 10 * 60_000
  });
  // The same owner database backs the directory authority the device-subject
  // face delegates to (second/third domain consumers of the identity owner).
  const users = await openSqliteIdentityStore(db);
  const roles = new SqlRoleDirectoryStore(sqliteEngine(db));
  const judge = new IdentityAuthorizationService({
    users,
    directory: roles,
    transactor: new SqlIdentityTransactor(sqliteEngine(db)),
    audit: new SqlIdentityAuditWriter()
  });
  const subjects = new DeviceSubjectAuthorizer({ devices: authorization, authorization: judge });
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
    authorization,
    subjects,
    cleanup,
    advance(ms: number) {
      clock = new Date(clock.getTime() + ms);
    }
  };
}

describe('data: personal local device authorization principals', () => {
  it('derives the principal from the presented credential only (I07)', async () => {
    const ctx = await openAuthority();
    try {
      const login = await ctx.accounts.localDefault(metadata('principal-key'));
      const accountId = login.login.principal.authentication.accountId;
      const principal = await ctx.authorization.resolveDevicePrincipal({
        deviceKey: 'principal-key'
      });
      expect(principal).toMatchObject({ accountId, generation: 1 });
      expect(principal?.deviceId).toBeDefined();
      // The owner user is the directory subject for this device's queries.
      expect(principal?.ownerUserId).toEqual(expect.any(String));
      // Unknown or forged keys name no principal — no existence leak.
      expect(
        await ctx.authorization.resolveDevicePrincipal({ deviceKey: 'no-such-key' })
      ).toBeNull();
      expect(await ctx.authorization.resolveDevicePrincipal({ deviceKey: '' })).toBeNull();
    } finally {
      await ctx.cleanup();
    }
  });

  it('retired credentials name no principal after rotation (I05/I15)', async () => {
    const ctx = await openAuthority();
    try {
      const login = await ctx.accounts.localDefault(metadata('rotate-principal-key'));
      const rotated = await ctx.trust.rotateDeviceCredential({
        token: login.login.token,
        nextDeviceKey: 'rotate-principal-key-2'
      });
      expect(rotated.generation).toBe(2);
      expect(
        await ctx.authorization.resolveDevicePrincipal({ deviceKey: 'rotate-principal-key' })
      ).toBeNull();
      expect(
        await ctx.authorization.resolveDevicePrincipal({ deviceKey: 'rotate-principal-key-2' })
      ).toMatchObject({ generation: 2 });
    } finally {
      await ctx.cleanup();
    }
  });

  it('blocked and expired credentials name no principal', async () => {
    const ctx = await openAuthority();
    try {
      await ctx.accounts.localDefault(metadata('blocked-principal-key'));
      await ctx.db.transaction([
        {
          sql: 'UPDATE identity_login_devices SET blocked_at=? WHERE key_hash=?',
          params: ['2026-10-17T10:00:00.000Z', hashSessionToken('blocked-principal-key')]
        }
      ]);
      expect(
        await ctx.authorization.resolveDevicePrincipal({ deviceKey: 'blocked-principal-key' })
      ).toBeNull();

      await ctx.accounts.localDefault(metadata('expired-principal-key'));
      await ctx.db.transaction([
        {
          sql: "UPDATE identity_device_credential_generations SET expires_at='2026-10-17T09:59:00.000Z' WHERE key_hash=?",
          params: [hashSessionToken('expired-principal-key')]
        }
      ]);
      expect(
        await ctx.authorization.resolveDevicePrincipal({ deviceKey: 'expired-principal-key' })
      ).toBeNull();
    } finally {
      await ctx.cleanup();
    }
  });
});

describe('data: personal local offline authorization cache', () => {
  it('seeds only from an eligible credential and replays until the deadline', async () => {
    const ctx = await openAuthority();
    try {
      const login = await ctx.accounts.localDefault(metadata('cache-key'));
      const accountId = login.login.principal.authentication.accountId;

      const seeded = await ctx.authorization.cacheAuthorization({
        deviceKey: 'cache-key',
        scopeKey: 'session:s1:artifact.write',
        decision: { allowed: true, reason: 'allow' }
      });
      expect(seeded).toMatchObject({
        stored: true,
        expiresAt: '2026-10-17T10:10:00.000Z' // effective 10:00 + 10min cacheTtl
      });
      expect(
        await ctx.authorization.cachedAuthorization({
          deviceKey: 'cache-key',
          scopeKey: 'session:s1:artifact.write'
        })
      ).toMatchObject({
        hit: true,
        decision: { allowed: true, reason: 'allow' },
        accountId
      });
      // A different scope key is a different decision — no cross-key bleed.
      expect(
        await ctx.authorization.cachedAuthorization({
          deviceKey: 'cache-key',
          scopeKey: 'session:s2:artifact.write'
        })
      ).toMatchObject({ hit: false, cause: 'no_entry' });

      // Dying credentials cannot buy offline grace.
      expect(
        await ctx.authorization.cacheAuthorization({
          deviceKey: 'unknown-key',
          scopeKey: 'session:s1:artifact.write',
          decision: { allowed: true, reason: 'allow' }
        })
      ).toMatchObject({ stored: false, cause: 'unknown_credential' });
    } finally {
      await ctx.cleanup();
    }
  });

  it('expires entries as explainable misses and deletes the stale rows (R06)', async () => {
    const ctx = await openAuthority();
    try {
      await ctx.accounts.localDefault(metadata('expiry-cache-key'));
      await ctx.authorization.cacheAuthorization({
        deviceKey: 'expiry-cache-key',
        scopeKey: 'session:s1:document.read',
        decision: { allowed: true, reason: 'allow' },
        authorityTtlMs: 60_000 // tighter than the cache default
      });
      ctx.advance(2 * 60_000); // past the authority bound, before cacheTtl
      expect(
        await ctx.authorization.cachedAuthorization({
          deviceKey: 'expiry-cache-key',
          scopeKey: 'session:s1:document.read'
        })
      ).toMatchObject({ hit: false, cause: 'entry_expired' });
      const rows = (
        await ctx.db.query(
          "SELECT count(*) AS n FROM identity_device_authorization_cache WHERE scope_key='session:s1:document.read'"
        )
      ).rows[0];
      expect(Number(rows?.['n'])).toBe(0);
    } finally {
      await ctx.cleanup();
    }
  });

  it('a rolled-back clock cannot extend the hard deadline (H14)', async () => {
    const ctx = await openAuthority();
    try {
      await ctx.accounts.localDefault(metadata('rollback-cache-key'));
      await ctx.authorization.cacheAuthorization({
        deviceKey: 'rollback-cache-key',
        scopeKey: 'session:s1:model.invoke',
        decision: { allowed: true, reason: 'allow' }
      }); // expires 10:10, floor 10:00
      ctx.advance(20 * 60_000); // 10:20 — a later trust write ratchets the floor
      await ctx.authorization.cacheAuthorization({
        deviceKey: 'rollback-cache-key',
        scopeKey: 'session:s2:model.invoke',
        decision: { allowed: true, reason: 'allow' }
      }); // floor 10:20
      ctx.advance(-15 * 60_000); // wall clock back to 10:05, before the 10:10 deadline
      expect(
        await ctx.authorization.cachedAuthorization({
          deviceKey: 'rollback-cache-key',
          scopeKey: 'session:s1:model.invoke'
        })
      ).toMatchObject({ hit: false, cause: 'entry_expired' });
    } finally {
      await ctx.cleanup();
    }
  });

  it('revocation and rotation beat the cache (I05/I15)', async () => {
    const ctx = await openAuthority();
    try {
      // Bootstrap the account whose device the cache was just populated for.
      await ctx.accounts.localDefault(metadata('revoke-cache-key'));
      await ctx.authorization.cacheAuthorization({
        deviceKey: 'revoke-cache-key',
        scopeKey: 'session:s1:artifact.write',
        decision: { allowed: true, reason: 'allow' }
      });
      // Enterprise/owner blocks the device while offline authority persists.
      await ctx.db.transaction([
        {
          sql: 'UPDATE identity_login_devices SET blocked_at=? WHERE key_hash=?',
          params: ['2026-10-17T10:01:00.000Z', hashSessionToken('revoke-cache-key')]
        }
      ]);
      expect(
        await ctx.authorization.cachedAuthorization({
          deviceKey: 'revoke-cache-key',
          scopeKey: 'session:s1:artifact.write'
        })
      ).toMatchObject({ hit: false, cause: 'credential_blocked' });

      // Rotation retires the old generation: the old key cannot even seed.
      const second = await ctx.accounts.localDefault(metadata('rotate-cache-key'));
      await ctx.authorization.cacheAuthorization({
        deviceKey: 'rotate-cache-key',
        scopeKey: 'session:s1:artifact.write',
        decision: { allowed: true, reason: 'allow' }
      });
      await ctx.trust.rotateDeviceCredential({
        token: second.login.token,
        nextDeviceKey: 'rotate-cache-key-2'
      });
      expect(
        await ctx.authorization.cachedAuthorization({
          deviceKey: 'rotate-cache-key',
          scopeKey: 'session:s1:artifact.write'
        })
      ).toMatchObject({ hit: false, cause: 'unknown_credential' });
      expect(
        await ctx.authorization.cacheAuthorization({
          deviceKey: 'rotate-cache-key',
          scopeKey: 'session:s1:artifact.write',
          decision: { allowed: true, reason: 'allow' }
        })
      ).toMatchObject({ stored: false, cause: 'unknown_credential' });
    } finally {
      await ctx.cleanup();
    }
  });

  it('shrinks the deadline to the credential hard deadline when sooner (I05)', async () => {
    const ctx = await openAuthority();
    try {
      await ctx.accounts.localDefault(metadata('short-cache-key'));
      await ctx.db.transaction([
        {
          sql: "UPDATE identity_device_credential_generations SET expires_at='2026-10-17T10:02:00.000Z' WHERE key_hash=?",
          params: [hashSessionToken('short-cache-key')]
        }
      ]);
      const seeded = await ctx.authorization.cacheAuthorization({
        deviceKey: 'short-cache-key',
        scopeKey: 'session:s1:memory.read',
        decision: { allowed: true, reason: 'allow' }
      });
      expect(seeded).toMatchObject({ stored: true, expiresAt: '2026-10-17T10:02:00.000Z' });
      ctx.advance(3 * 60_000); // 10:03 — credential deadline passed
      expect(
        await ctx.authorization.cachedAuthorization({
          deviceKey: 'short-cache-key',
          scopeKey: 'session:s1:memory.read'
        })
      ).toMatchObject({ hit: false, cause: 'credential_expired' });
    } finally {
      await ctx.cleanup();
    }
  });
});

/**
 * One-call device-subject authorization (EC-06a/I11 identity half): a gate
 * that authenticated a device credential judges under the OWNER user — the
 * channel itself grants nothing — with typed, explainable denials and
 * the credential facts attached for the caller's deadline math.
 */
describe('data: personal local device-subject authorization face', () => {
  it('judges the owner user behind the credential and attaches device facts (I11)', async () => {
    const ctx = await openAuthority();
    try {
      const login = await ctx.accounts.localDefault(metadata('subject-granted-key'));
      // Granted to tenant_admin, so the default owner's device is allowed.
      const allowed = await ctx.subjects.authorize({
        deviceKey: 'subject-granted-key',
        scope: { kind: 'tenant', tenantId: login.tenantId },
        permission: 'workspace.access'
      });
      expect(allowed).toMatchObject({
        allowed: true,
        reason: 'allow',
        accountId: login.login.principal.authentication.accountId,
        generation: 1
      });
      expect(allowed.deviceId).toEqual(expect.any(String));
      // The platform-tier code is outside tenant_admin: same owner, same
      // credential, denied — the device channel widens nothing.
      const denied = await ctx.subjects.authorize({
        deviceKey: 'subject-granted-key',
        scope: { kind: 'tenant', tenantId: login.tenantId },
        permission: 'tenant.manage'
      });
      expect(denied).toMatchObject({ allowed: false, reason: 'not_granted' });
      expect(denied.generation).toBe(1);
      // Unknown code is the directory's typed answer, facts still attached.
      const unknown = await ctx.subjects.authorize({
        deviceKey: 'subject-granted-key',
        scope: { kind: 'tenant', tenantId: login.tenantId },
        permission: 'no.such.permission'
      });
      expect(unknown).toMatchObject({ allowed: false, reason: 'unknown_permission' });
    } finally {
      await ctx.cleanup();
    }
  });

  it('classifies dead credentials as typed denials before any directory read (R06/I07)', async () => {
    const ctx = await openAuthority();
    try {
      const login = await ctx.accounts.localDefault(metadata('subject-denials-key'));
      const scope = { kind: 'tenant' as const, tenantId: login.tenantId };
      // Unknown key: no existence leak, generic cause.
      expect(
        await ctx.subjects.authorize({
          deviceKey: 'no-such-key',
          scope,
          permission: 'workspace.access'
        })
      ).toMatchObject({ allowed: false, reason: 'unknown_credential' });
      // Blocked: revocation is an explainable typed deny...
      await ctx.db.transaction([
        {
          sql: 'UPDATE identity_login_devices SET blocked_at=? WHERE key_hash=?',
          params: ['2026-10-17T10:00:00.000Z', hashSessionToken('subject-denials-key')]
        }
      ]);
      expect(
        await ctx.subjects.authorize({
          deviceKey: 'subject-denials-key',
          scope,
          permission: 'workspace.access'
        })
      ).toMatchObject({ allowed: false, reason: 'credential_blocked' });
      // ...and it flips a previously-allowed decision on the very next call.
      expect(
        await ctx.subjects.authorize({
          deviceKey: 'subject-denials-key',
          scope,
          permission: 'agent.runtime.start' // granted to tenant_admin
        })
      ).toMatchObject({ allowed: false, reason: 'credential_blocked' });

      // Expired credential: the same typed vocabulary, distinct cause.
      const expiredLogin = await ctx.accounts.localDefault(metadata('subject-expired-key'));
      await ctx.db.transaction([
        {
          sql: "UPDATE identity_device_credential_generations SET expires_at='2026-10-17T09:59:00.000Z' WHERE key_hash=?",
          params: [hashSessionToken('subject-expired-key')]
        }
      ]);
      expect(
        await ctx.subjects.authorize({
          deviceKey: 'subject-expired-key',
          scope: { kind: 'tenant', tenantId: expiredLogin.tenantId },
          permission: 'workspace.access'
        })
      ).toMatchObject({ allowed: false, reason: 'credential_expired' });
    } finally {
      await ctx.cleanup();
    }
  });

  it('an account without an owner user is an explainable deny, never a forged subject', async () => {
    const ctx = await openAuthority();
    try {
      const login = await ctx.accounts.localDefault(metadata('no-owner-key'));
      await ctx.db.transaction([
        {
          sql: 'UPDATE identity_accounts SET owner_user_id=NULL WHERE id=?',
          params: [login.login.principal.authentication.accountId]
        }
      ]);
      const decision = await ctx.subjects.authorize({
        deviceKey: 'no-owner-key',
        scope: { kind: 'tenant', tenantId: login.tenantId },
        permission: 'workspace.access'
      });
      expect(decision).toMatchObject({
        allowed: false,
        reason: 'no_owner_user',
        accountId: login.login.principal.authentication.accountId
      });
    } finally {
      await ctx.cleanup();
    }
  });

  it('fails closed on an unavailable authority and tolerates a port without the explainer', async () => {
    const ctx = await openAuthority();
    try {
      await ctx.accounts.localDefault(metadata('subject-unavailable-key'));
      const brokenJudge = new IdentityAuthorizationService({
        users: null,
        directory: null,
        transactor: null,
        audit: null
      });
      const face = new DeviceSubjectAuthorizer({
        devices: ctx.authorization,
        authorization: brokenJudge
      });
      await expect(
        face.authorize({
          deviceKey: 'subject-unavailable-key',
          scope: { kind: 'tenant', tenantId: 't-any' },
          permission: 'workspace.access'
        })
      ).rejects.toBeInstanceOf(AuthorizationUnavailableError); // never a deny-as-allow

      // A minimal port (no optional explainDeviceCredential) still yields the
      // generic fail-closed cause instead of throwing — and wiring the broken
      // judge doubles as an ordering canary: the credential deny must happen
      // BEFORE any authority read, or this would throw instead of deny.
      const stubDevices: DeviceAuthorizationPort = {
        resolveDevicePrincipal: async () => null,
        cacheAuthorization: async () => {
          throw new Error('Unknown device must not cache authority');
        },
        cachedAuthorization: async () => ({ hit: false, cause: 'unknown_credential' })
      };
      const bareFace = new DeviceSubjectAuthorizer({
        devices: stubDevices,
        authorization: brokenJudge
      });
      expect(
        await bareFace.authorize({
          deviceKey: 'also-unknown-key',
          scope: { kind: 'tenant', tenantId: 't-any' },
          permission: 'workspace.access'
        })
      ).toMatchObject({ allowed: false, reason: 'unknown_credential' });
    } finally {
      await ctx.cleanup();
    }
  });
});

describe('data: device authorization expiry parsing and H14 rollback checkpoints', () => {
  it('fails closed on corrupted or expired non-UTC credential and cache timestamps across both stores', async () => {
    const ctx = await openAuthority();
    try {
      await ctx.accounts.localDefault(metadata('corrupt-cred-key'));
      await ctx.db.transaction([
        {
          sql: "UPDATE identity_device_credential_generations SET expires_at='not-a-timestamp' WHERE key_hash=?",
          params: [hashSessionToken('corrupt-cred-key')]
        }
      ]);

      for (const store of [ctx.authorization, ctx.trust]) {
        expect(await store.resolveDevicePrincipal({ deviceKey: 'corrupt-cred-key' })).toBeNull();
        expect(await store.explainDeviceCredential({ deviceKey: 'corrupt-cred-key' })).toBe(
          'credential_expired'
        );
        expect(
          await store.cacheAuthorization({
            deviceKey: 'corrupt-cred-key',
            scopeKey: 'session:s1:write',
            decision: { allowed: true, reason: 'allow' }
          })
        ).toEqual({ stored: false, cause: 'credential_expired' });
        expect(
          await store.cachedAuthorization({
            deviceKey: 'corrupt-cred-key',
            scopeKey: 'session:s1:write'
          })
        ).toEqual({ hit: false, cause: 'credential_expired' });
      }

      // Expired non-UTC ISO offset (11:30+02:00 === 09:30Z < 10:00Z) must fail closed.
      await ctx.accounts.localDefault(metadata('offset-cred-key'));
      await ctx.db.transaction([
        {
          sql: "UPDATE identity_device_credential_generations SET expires_at='2026-10-17T11:30:00+02:00' WHERE key_hash=?",
          params: [hashSessionToken('offset-cred-key')]
        }
      ]);
      for (const store of [ctx.authorization, ctx.trust]) {
        expect(await store.resolveDevicePrincipal({ deviceKey: 'offset-cred-key' })).toBeNull();
        expect(await store.explainDeviceCredential({ deviceKey: 'offset-cred-key' })).toBe(
          'credential_expired'
        );
      }

      // Corrupted and expired non-UTC cache entry timestamps must fail closed and delete the stale row.
      await ctx.accounts.localDefault(metadata('cache-expiry-guard-key'));
      for (const [scopeKey, badExpiry, store] of [
        ['session:offset:read', '2026-10-17T11:30:00+02:00', ctx.authorization] as const,
        ['session:corrupt:read', 'corrupt-expiry', ctx.trust] as const
      ]) {
        await ctx.authorization.cacheAuthorization({
          deviceKey: 'cache-expiry-guard-key',
          scopeKey,
          decision: { allowed: true, reason: 'allow' }
        });
        await ctx.db.transaction([
          {
            sql: 'UPDATE identity_device_authorization_cache SET expires_at=? WHERE scope_key=?',
            params: [badExpiry, scopeKey]
          }
        ]);
        expect(
          await store.cachedAuthorization({
            deviceKey: 'cache-expiry-guard-key',
            scopeKey
          })
        ).toEqual({ hit: false, cause: 'entry_expired' });
        const remaining = (
          await ctx.db.query(
            'SELECT count(*) AS n FROM identity_device_authorization_cache WHERE scope_key=?',
            [scopeKey]
          )
        ).rows[0];
        expect(Number(remaining?.['n'])).toBe(0);
      }

      // Future non-UTC offset (14:00+02:00 === 12:00Z > 10:00Z) remains valid.
      await ctx.accounts.localDefault(metadata('future-offset-key'));
      await ctx.db.transaction([
        {
          sql: "UPDATE identity_device_credential_generations SET expires_at='2026-10-17T14:00:00+02:00' WHERE key_hash=?",
          params: [hashSessionToken('future-offset-key')]
        }
      ]);
      expect(
        await ctx.authorization.resolveDevicePrincipal({ deviceKey: 'future-offset-key' })
      ).not.toBeNull();
      expect(
        await ctx.trust.resolveDevicePrincipal({ deviceKey: 'future-offset-key' })
      ).not.toBeNull();
    } finally {
      await ctx.cleanup();
    }
  });

  it('checkpoints observed expired credentials so a rolled-back clock cannot resurrect them across restarts (H14)', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'keeco-device-auth-h14-'));
    const dbPath = join(directory, 'keeco.sqlite3');
    try {
      let clock = new Date('2026-10-17T10:00:00.000Z');
      const db1 = await SqliteDatabase.open(dbPath);
      const accounts1 = await openSqliteAccountIdentityStore(db1, {
        sessionTtlMs: 30 * 60_000,
        rememberMeTtlMs: 30 * 60_000,
        now: () => clock
      });
      const auth1 = await openSqliteDeviceAuthorizationStore(db1, {
        now: () => clock,
        cacheTtlMs: 10 * 60_000
      });
      const trust1 = await openSqliteDeviceTrustStore(db1, {
        now: () => clock,
        cacheTtlMs: 10 * 60_000
      });

      await accounts1.localDefault(metadata('h14-auth-key'));
      await accounts1.localDefault(metadata('h14-trust-key'));
      await db1.transaction([
        {
          sql: "UPDATE identity_device_credential_generations SET expires_at='2026-10-17T10:05:00.000Z' WHERE key_hash IN (?,?)",
          params: [hashSessionToken('h14-auth-key'), hashSessionToken('h14-trust-key')]
        }
      ]);

      // Advance past expiry and observe via both stores.
      clock = new Date('2026-10-17T10:06:00.000Z');
      expect(await auth1.resolveDevicePrincipal({ deviceKey: 'h14-auth-key' })).toBeNull();
      expect(await trust1.explainDeviceCredential({ deviceKey: 'h14-trust-key' })).toBe(
        'credential_expired'
      );
      await db1.close();

      // Reopen on a fresh handle with the wall clock rolled back before 10:05:00Z.
      const rolledBack = new Date('2026-10-17T10:02:00.000Z');
      const db2 = await SqliteDatabase.open(dbPath);
      try {
        const auth2 = await openSqliteDeviceAuthorizationStore(db2, {
          now: () => rolledBack,
          cacheTtlMs: 10 * 60_000
        });
        const trust2 = await openSqliteDeviceTrustStore(db2, {
          now: () => rolledBack,
          cacheTtlMs: 10 * 60_000
        });
        expect(await auth2.resolveDevicePrincipal({ deviceKey: 'h14-auth-key' })).toBeNull();
        expect(await auth2.explainDeviceCredential({ deviceKey: 'h14-auth-key' })).toBe(
          'credential_expired'
        );
        expect(await trust2.resolveDevicePrincipal({ deviceKey: 'h14-trust-key' })).toBeNull();
        expect(await trust2.explainDeviceCredential({ deviceKey: 'h14-trust-key' })).toBe(
          'credential_expired'
        );
      } finally {
        await db2.close();
      }
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });

  it('fails closed on empty expiries and on rotation and status reads of corrupted credentials', async () => {
    const ctx = await openAuthority();
    try {
      // An empty expiry is a corrupt deadline, never "never expires".
      await ctx.accounts.localDefault(metadata('empty-expiry-key'));
      await ctx.db.transaction([
        {
          sql: "UPDATE identity_device_credential_generations SET expires_at='' WHERE key_hash=?",
          params: [hashSessionToken('empty-expiry-key')]
        }
      ]);
      for (const store of [ctx.authorization, ctx.trust]) {
        expect(await store.resolveDevicePrincipal({ deviceKey: 'empty-expiry-key' })).toBeNull();
        expect(await store.explainDeviceCredential({ deviceKey: 'empty-expiry-key' })).toBe(
          'credential_expired'
        );
      }
      expect(
        await ctx.trust.deviceCredentialStatus({ deviceKey: 'empty-expiry-key' })
      ).toMatchObject({ state: 'expired' });

      // Rotation and status reads judge a corrupted deadline as expired.
      await ctx.accounts.localDefault(metadata('rotate-corrupt-key'));
      await ctx.db.transaction([
        {
          sql: "UPDATE identity_device_credential_generations SET expires_at='not-a-timestamp' WHERE key_hash=?",
          params: [hashSessionToken('rotate-corrupt-key')]
        }
      ]);
      expect(
        await ctx.trust.deviceCredentialStatus({ deviceKey: 'rotate-corrupt-key' })
      ).toMatchObject({ state: 'expired' });
      await expect(
        ctx.trust.rotateDeviceCredentialWithKey({
          currentDeviceKey: 'rotate-corrupt-key',
          nextDeviceKey: 'must-not-be-issued'
        })
      ).rejects.toMatchObject({ code: 'DEVICE_CREDENTIAL_EXPIRED', statusCode: 401 });
      expect(
        await ctx.trust.deviceCredentialStatus({ deviceKey: 'must-not-be-issued' })
      ).toBeNull();
    } finally {
      await ctx.cleanup();
    }
  });
});
