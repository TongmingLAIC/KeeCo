import { describe, expect, it } from 'vitest';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { newEntityId } from '@keeco/ids';
import { SqliteDatabase } from '@keeco/storage';
import { sqliteEngine } from '@keeco/storage/driver';
import {
  AccountIdentityError,
  DuplicateEmailError,
  LoginDeviceError,
  NotPersonalSpaceError,
  PersonalSpaceProvisionError,
  ROLE_DEFINITIONS,
  ROLE_PERMISSION_GRANTS,
  openSqliteAccountIdentityStore,
  SqlIdentityAuditWriter,
  openSqliteIdentityStore,
  SqlIdentityTransactor,
  SqlRoleDirectoryStore,
  hashSessionToken,
  verifyPersistentIdentityCapability,
  IDENTITY_SQLITE_SCHEMA_VERSION,
  type AccountUseCaseMetadata,
  type IdentityAuditEntry,
  type SqliteOwnerDatabase
} from '@keeco/identity';

/**
 * T04 local identity authority — sources only, never executed during
 * development. One temporary owner database per test; nothing touches the
 * shared PostgreSQL schema or any real account.
 */

const metadata = (deviceKey?: string): AccountUseCaseMetadata => ({
  ip: '127.0.0.1',
  userAgent: 'keeco-local-test',
  deviceKey
});

async function openAuthority() {
  const directory = await mkdtemp(join(tmpdir(), 'keeco-local-identity-'));
  const db = await SqliteDatabase.open(join(directory, 'keeco.sqlite3'));
  const accounts = await openSqliteAccountIdentityStore(db, {
    sessionTtlMs: 60_000,
    rememberMeTtlMs: 600_000
  });
  // A second domain consumer of the same owner: migrate must be idempotent.
  const users = await openSqliteIdentityStore(db);
  const roleDirectory = new SqlRoleDirectoryStore(sqliteEngine(db));
  const transactor = new SqlIdentityTransactor(sqliteEngine(db));
  const audit = new SqlIdentityAuditWriter();
  const cleanup = async () => {
    try {
      await db.close();
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  };
  return { db, accounts, users, roles: roleDirectory, transactor, audit, cleanup };
}

const adminPermissions = ROLE_PERMISSION_GRANTS['tenant_admin'];
if (!adminPermissions) throw new Error('Tenant administrator permissions are missing');
// A later identity migration retires websearch.manage from the seeded grants.
const TENANT_ADMIN_PERMISSIONS = adminPermissions
  .filter((code) => code !== 'websearch.manage')
  .sort();

describe('data: personal local identity catalog seeds', () => {
  it('seeds the full role/permission catalog deterministically', async () => {
    const ctx = await openAuthority();
    try {
      const roles = await ctx.roles.listRoles();
      expect(roles.map((role) => role.code)).toEqual(
        ROLE_DEFINITIONS.map((role) => role.code).sort()
      );
      const permissions = await ctx.roles.listPermissions();
      expect(permissions.length).toBeGreaterThanOrEqual(40);
      // The one catalog entry with an authoritative id keeps it verbatim.
      const policy = await ctx.roles.getPermissionByCode('capability.policy.manage');
      expect(policy?.id).toBe('01a1482b-d783-72b8-9012-f7e88f209547');
    } finally {
      await ctx.cleanup();
    }
  });
});

describe('data: personal local identity default actor', () => {
  it('bootstraps exactly one default account and keeps minting sessions for it', async () => {
    const ctx = await openAuthority();
    try {
      const first = await ctx.accounts.localDefault(metadata());
      expect(first.login.token.startsWith('acs_')).toBe(true);
      const second = await ctx.accounts.localDefault(metadata());
      expect(second.login.principal.authentication.accountId).toBe(
        first.login.principal.authentication.accountId
      );
      expect(second.tenantId).toBe(first.tenantId);

      const resolved = await ctx.accounts.resolve(second.login.token);
      expect(resolved?.authentication.accountId).toBe(
        first.login.principal.authentication.accountId
      );
      expect(resolved?.email).toBe(first.login.principal.email);

      await ctx.accounts.logout(second.login.token);
      expect(await ctx.accounts.resolve(second.login.token)).toBeNull();
      // Logging out one session must not revoke another device/session.
      expect(await ctx.accounts.resolve(first.login.token)).not.toBeNull();
    } finally {
      await ctx.cleanup();
    }
  });

  it('refuses a blocked device key with the typed DEVICE_BLOCKED error', async () => {
    const ctx = await openAuthority();
    try {
      const first = await ctx.accounts.localDefault(metadata('trusted-device'));
      const accountId = first.login.principal.authentication.accountId;
      await ctx.db.transaction([
        {
          sql: 'UPDATE identity_login_devices SET blocked_at=? WHERE account_id=? AND key_hash=?',
          params: [new Date().toISOString(), accountId, hashSessionToken('trusted-device')]
        }
      ]);
      const failure = await ctx.accounts.localDefault(metadata('trusted-device')).then(
        () => undefined,
        (error: unknown) => error
      );
      expect(failure).toBeInstanceOf(LoginDeviceError);
      expect((failure as LoginDeviceError).code).toBe('DEVICE_BLOCKED');
    } finally {
      await ctx.cleanup();
    }
  });

  it('gives the default owner exactly the tenant_admin permission set', async () => {
    const ctx = await openAuthority();
    try {
      const login = await ctx.accounts.localDefault(metadata());
      const owner = (
        await ctx.db.query('SELECT owner_user_id FROM identity_accounts WHERE id=?', [
          login.login.principal.authentication.accountId
        ])
      ).rows[0];
      const access = await ctx.roles.effectiveAccess(
        login.tenantId,
        String(owner?.['owner_user_id'])
      );
      expect(access.roles).toEqual(['tenant_admin']);
      // Cross-adapter equivalence: the local authority resolves the same
      // expanded matrix the PG catalog seeds (S24-style contract assertion).
      expect([...access.permissions].sort()).toEqual(TENANT_ADMIN_PERMISSIONS);
    } finally {
      await ctx.cleanup();
    }
  });
});

describe('data: personal local identity session expiry parsing', () => {
  it('refuses a session whose stored expiry cannot be parsed', async () => {
    const ctx = await openAuthority();
    try {
      const issued = await ctx.accounts.localDefault(metadata());
      expect(await ctx.accounts.resolve(issued.login.token)).not.toBeNull();
      await ctx.db.query(
        "UPDATE identity_account_sessions SET expires_at='not-a-timestamp' WHERE id=?",
        [issued.login.principal.authentication.sessionId]
      );
      expect(await ctx.accounts.resolve(issued.login.token)).toBeNull();
    } finally {
      await ctx.cleanup();
    }
  });
});

describe('data: personal local identity store', () => {
  it('creates users with canonicalized bindings and rejects duplicate emails', async () => {
    const ctx = await openAuthority();
    try {
      const tenantId = newEntityId();
      const user = await ctx.users.createUser({
        id: newEntityId(),
        tenantId,
        email: 'Member@Example.test ',
        displayName: 'Member',
        roles: ['employee', 'member'],
        passwordHash: 'unusable:test'
      });
      expect(user.email).toBe('member@example.test');
      // employee canonicalized away; projection derived from bindings.
      expect(user.roles).toEqual(['member']);
      await expect(
        ctx.users.createUser({
          id: newEntityId(),
          tenantId,
          email: 'member@example.test',
          displayName: 'Other',
          roles: [],
          passwordHash: 'unusable:test'
        })
      ).rejects.toBeInstanceOf(DuplicateEmailError);
    } finally {
      await ctx.cleanup();
    }
  });

  it('provisions personal spaces only under a verified account session', async () => {
    const ctx = await openAuthority();
    try {
      const login = await ctx.accounts.localDefault(metadata());
      const authentication = login.login.principal.authentication;
      // localDefault already owns a personal space. Rebuilding follows an
      // explicit purge while preserving the authenticated account identity.
      const owner = (
        await ctx.db.query('SELECT owner_user_id FROM identity_accounts WHERE id=?', [
          authentication.accountId
        ])
      ).rows[0]!;
      await ctx.users.purgePersonalSpace({
        tenantId: login.tenantId,
        userId: String(owner['owner_user_id']),
        purgedAt: new Date().toISOString()
      });
      const user = await ctx.users.createPersonalAccount({
        tenantId: newEntityId(),
        tenantName: 'personal',
        userId: newEntityId(),
        email: login.login.principal.email,
        displayName: login.login.principal.displayName,
        passwordHash: 'unusable:account',
        accountAuthentication: authentication
      });
      expect(user.roles).toEqual(['tenant_admin']);
      await expect(
        ctx.users.createPersonalAccount({
          tenantId: newEntityId(),
          tenantName: 'personal',
          userId: newEntityId(),
          email: login.login.principal.email,
          displayName: login.login.principal.displayName,
          passwordHash: 'unusable:account',
          accountAuthentication: authentication
        })
      ).rejects.toMatchObject({ code: 'personal_space_exists' });
      // participation is not supported on this path.
      await expect(
        ctx.users.createPersonalAccount({
          tenantId: newEntityId(),
          tenantName: 'personal',
          userId: newEntityId(),
          email: 'fresh@example.test',
          displayName: 'Fresh',
          passwordHash: 'unusable:account',
          accountAuthentication: authentication,
          participation: { sourceUserId: 'nobody', verifiedPasswordHash: 'x' }
        })
      ).rejects.toBeInstanceOf(PersonalSpaceProvisionError);
    } finally {
      await ctx.cleanup();
    }
  });

  it('purges personal spaces atomically and refuses non-personal tenants', async () => {
    const ctx = await openAuthority();
    try {
      const login = await ctx.accounts.localDefault(metadata());
      const authentication = login.login.principal.authentication;
      const owner = (
        await ctx.db.query('SELECT owner_user_id FROM identity_accounts WHERE id=?', [
          authentication.accountId
        ])
      ).rows[0]!;
      const user = (await ctx.users.getUser(String(owner['owner_user_id'])))!;
      const deletion = await ctx.users.purgePersonalSpace({
        tenantId: user.tenantId,
        userId: user.id,
        purgedAt: new Date().toISOString()
      });
      expect(deletion.status).toBe('completed');
      expect(await ctx.users.getUser(user.id)).toBeNull();
      const tenantGone = (
        await ctx.db.query('SELECT count(*) AS n FROM identity_tenants WHERE id=?', [user.tenantId])
      ).rows[0];
      expect(Number(tenantGone?.['n'])).toBe(0);
      // The platform-anchor audit row survives the purged space.
      const platformAudit = (
        await ctx.db.query(
          "SELECT count(*) AS n FROM identity_audit_log WHERE tenant_id='' AND action='personal_space.purged'"
        )
      ).rows[0];
      expect(Number(platformAudit?.['n'])).toBe(1);

      // An organization tenant is a category error for this path.
      const orgTenantId = newEntityId();
      await ctx.db.transaction([
        {
          sql: "INSERT INTO identity_tenants(id,name,kind,status,created_at) VALUES (?,?,'organization','active',?)",
          params: [orgTenantId, 'org', new Date().toISOString()]
        }
      ]);
      await expect(
        ctx.users.purgePersonalSpace({
          tenantId: orgTenantId,
          userId: newEntityId(),
          purgedAt: new Date().toISOString()
        })
      ).rejects.toBeInstanceOf(NotPersonalSpaceError);
    } finally {
      await ctx.cleanup();
    }
  });
});

describe('data: personal local identity governance', () => {
  it('replaces roles atomically with legacy guards and projection rewrite', async () => {
    const ctx = await openAuthority();
    try {
      const login = await ctx.accounts.localDefault(metadata());
      const ownerRow = (
        await ctx.db.query('SELECT owner_user_id FROM identity_accounts WHERE id=?', [
          login.login.principal.authentication.accountId
        ])
      ).rows[0];
      const userId = String(ownerRow?.['owner_user_id']);
      const member = (await ctx.roles.getRolesByCodes(['member']))[0]!;

      await ctx.transactor.within(async (tx) => {
        await ctx.roles.replaceUserRoles({
          tenantId: login.tenantId,
          userId,
          roleIds: [member.id],
          tx
        });
      });
      expect((await ctx.roles.effectiveAccess(login.tenantId, userId)).roles).toEqual(['member']);

      // Unknown role id aborts the whole batch; nothing changes.
      await expect(
        ctx.transactor.within(async (tx) => {
          await ctx.roles.replaceUserRoles({
            tenantId: login.tenantId,
            userId,
            roleIds: ['not-a-role-id'],
            tx
          });
        })
      ).rejects.toThrow();
      expect((await ctx.roles.effectiveAccess(login.tenantId, userId)).roles).toEqual(['member']);

      // Empty set on existing bindings removes them (audited upstream).
      await ctx.transactor.within(async (tx) => {
        await ctx.roles.replaceUserRoles({ tenantId: login.tenantId, userId, roleIds: [], tx });
      });
      expect((await ctx.roles.effectiveAccess(login.tenantId, userId)).roles).toEqual([]);
      const projection = (
        await ctx.db.query('SELECT roles FROM identity_users WHERE id=?', [userId])
      ).rows[0];
      expect(String(projection?.['roles'])).toBe('[]');

      // Empty set with no bindings is the legacy no-op error.
      await expect(
        ctx.transactor.within(async (tx) => {
          await ctx.roles.replaceUserRoles({ tenantId: login.tenantId, userId, roleIds: [], tx });
        })
      ).rejects.toThrow();
    } finally {
      await ctx.cleanup();
    }
  });

  it('commits audit with the mutation and nothing when the work throws', async () => {
    const ctx = await openAuthority();
    try {
      const login = await ctx.accounts.localDefault(metadata());
      const ownerRow = (
        await ctx.db.query('SELECT owner_user_id FROM identity_accounts WHERE id=?', [
          login.login.principal.authentication.accountId
        ])
      ).rows[0];
      const userId = String(ownerRow?.['owner_user_id']);
      const member = (await ctx.roles.getRolesByCodes(['member']))[0]!;
      const entry: IdentityAuditEntry = {
        tenantId: login.tenantId,
        actorUserId: userId,
        action: 'user.roles.replace',
        resourceType: 'user',
        resourceId: userId,
        payload: { roleIds: [member.id] },
        at: new Date().toISOString()
      };
      const auditCount = async () =>
        Number(
          (
            await ctx.db.query(
              "SELECT count(*) AS n FROM identity_audit_log WHERE action='user.roles.replace'"
            )
          ).rows[0]?.['n'] ?? 0
        );

      await ctx.transactor.within(async (tx) => {
        await ctx.audit.record(entry, tx);
        await ctx.roles.replaceUserRoles({
          tenantId: login.tenantId,
          userId,
          roleIds: [member.id],
          tx
        });
      });
      expect(await auditCount()).toBe(1);
      expect((await ctx.roles.effectiveAccess(login.tenantId, userId)).roles).toEqual(['member']);

      // Thrown work commits neither the mutation nor its audit.
      await expect(
        ctx.transactor.within(async (tx) => {
          await ctx.audit.record({ ...entry, payload: { doomed: true } }, tx);
          await ctx.roles.replaceUserRoles({
            tenantId: login.tenantId,
            userId,
            roleIds: [],
            tx
          });
          throw new Error('abort the governance transaction');
        })
      ).rejects.toThrow('abort the governance transaction');
      expect(await auditCount()).toBe(1);
      expect((await ctx.roles.effectiveAccess(login.tenantId, userId)).roles).toEqual(['member']);
    } finally {
      await ctx.cleanup();
    }
  });

  it('answers unknown tenants as null status/kind and never escalates', async () => {
    const ctx = await openAuthority();
    try {
      expect(await ctx.roles.getTenantStatus('no-such-tenant')).toBeNull();
      expect(await ctx.roles.getTenantKind('no-such-tenant')).toBeNull();
      // The no-backend service error is fail-closed 503, not a silent pass.
      expect(new AccountIdentityError('account_backend_unavailable').statusCode).toBe(503);
    } finally {
      await ctx.cleanup();
    }
  });
});

describe('data: personal local identity crash recovery (I18)', () => {
  const COUNTS = `SELECT
     (SELECT count(*) FROM identity_accounts) AS accounts,
     (SELECT count(*) FROM identity_account_credentials) AS credentials,
     (SELECT count(*) FROM identity_tenants) AS tenants,
     (SELECT count(*) FROM identity_users) AS users,
     (SELECT count(*) FROM identity_account_memberships) AS memberships,
     (SELECT count(*) FROM identity_login_devices) AS devices,
     (SELECT count(*) FROM identity_account_sessions) AS sessions,
     (SELECT count(*) FROM identity_local_defaults) AS defaults`;

  const empty = (row: Record<string, import('@keeco/storage').SqliteValue>) =>
    [
      'accounts',
      'credentials',
      'tenants',
      'users',
      'memberships',
      'devices',
      'sessions',
      'defaults'
    ].every((key) => Number(row[key]) === 0);

  it('a bootstrap batch that fails midway leaves no loginable account and no default', async () => {
    const ctx = await openAuthority();
    try {
      // Deterministic mid-batch failure: the role lookup feeding statement 7
      // of the bootstrap batch returns NULL → NOT NULL violation → the whole
      // single transaction must roll back.
      const admin = ROLE_DEFINITIONS.find((role) => role.code === 'tenant_admin')!;
      await ctx.db.transaction([
        {
          sql: 'DELETE FROM identity_role_permissions WHERE role_id=(SELECT id FROM identity_roles WHERE code=?)',
          params: ['tenant_admin']
        },
        {
          sql: 'DELETE FROM identity_user_roles WHERE role_id=(SELECT id FROM identity_roles WHERE code=?)',
          params: ['tenant_admin']
        },
        { sql: 'DELETE FROM identity_roles WHERE code=?', params: ['tenant_admin'] }
      ]);
      await expect(ctx.accounts.localDefault(metadata())).rejects.toThrow();
      expect(empty((await ctx.db.query(COUNTS)).rows[0]!)).toBe(true);

      // Restart with the catalog repaired: exactly one default materializes.
      const seededAt = new Date().toISOString();
      await ctx.db.transaction([
        {
          sql: 'INSERT INTO identity_roles(id,code,name,scope,deleted,created_at) VALUES (?,?,?,?,0,?)',
          params: [newEntityId(), admin.code, admin.name, admin.scope, seededAt]
        }
      ]);
      const login = await ctx.accounts.localDefault(metadata());
      const again = await ctx.accounts.localDefault(metadata());
      expect(again.login.principal.authentication.accountId).toBe(
        login.login.principal.authentication.accountId
      );
      const counts = (await ctx.db.query(COUNTS)).rows[0]!;
      expect(Number(counts['defaults'])).toBe(1);
      expect(Number(counts['accounts'])).toBe(1);
    } finally {
      await ctx.cleanup();
    }
  });

  it('process restart keeps the authoritative accountId, single default and consistent references', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'keeco-local-identity-restart-'));
    const path = join(directory, 'keeco.sqlite3');
    let db = await SqliteDatabase.open(path);
    let accounts = await openSqliteAccountIdentityStore(db, {
      sessionTtlMs: 60_000,
      rememberMeTtlMs: 600_000
    });
    const first = await accounts.localDefault(metadata('crash-device'));
    const accountId = first.login.principal.authentication.accountId;
    const preCrashToken = first.login.token;
    // Process death: close without ceremony, then a fresh process reopens.
    await db.close();
    db = await SqliteDatabase.open(path);
    accounts = await openSqliteAccountIdentityStore(db, {
      sessionTtlMs: 60_000,
      rememberMeTtlMs: 600_000
    });
    try {
      const second = await accounts.localDefault(metadata('crash-device'));
      // Authoritative accountId preserved; no duplicate default was created.
      expect(second.login.principal.authentication.accountId).toBe(accountId);
      const counts = (await db.query(COUNTS)).rows[0]!;
      expect(Number(counts['defaults'])).toBe(1);
      expect(Number(counts['accounts'])).toBe(1);
      // The pre-crash session still resolves — credential_version and device
      // references survived the restart intact.
      const resolved = await accounts.resolve(preCrashToken);
      expect(resolved?.authentication.accountId).toBe(accountId);
      // No orphaned sessions: every row joins its credential version and device.
      const orphans = (
        await db.query(
          `SELECT count(*) AS n FROM identity_account_sessions s
           LEFT JOIN identity_account_credentials c ON c.account_id=s.account_id AND c.version=s.credential_version
           LEFT JOIN identity_login_devices d ON d.id=s.device_id
           WHERE c.account_id IS NULL OR d.id IS NULL`
        )
      ).rows[0];
      expect(Number(orphans?.['n'])).toBe(0);
      // One device identity per key, one active generation — the restart bind
      // neither duplicated the device nor minted a second generation.
      const devices = (
        await db.query('SELECT count(*) AS n FROM identity_login_devices WHERE key_hash=?', [
          hashSessionToken('crash-device')
        ])
      ).rows[0];
      expect(Number(devices?.['n'])).toBe(1);
      const generations = (
        await db.query(
          'SELECT count(*) AS n FROM identity_device_credential_generations WHERE key_hash=?',
          [hashSessionToken('crash-device')]
        )
      ).rows[0];
      expect(Number(generations?.['n'])).toBe(1);
    } finally {
      try {
        await db.close();
      } finally {
        await rm(directory, { recursive: true, force: true });
      }
    }
  });

  it('a crafted half-committed account is not loginable and cannot fork the default', async () => {
    const ctx = await openAuthority();
    try {
      // What a leaked (hypothetically non-transactional) bootstrap would look
      // like: singleton already pointing at an account with a credential but
      // no tenant/user/membership chain.
      const now = new Date().toISOString();
      await ctx.db.transaction([
        {
          sql: "INSERT INTO identity_accounts(id,authentication_mode,status,created_at) VALUES ('orphan-account','account','active',?)",
          params: [now]
        },
        {
          sql: "INSERT INTO identity_account_credentials(account_id,email,display_name,password_hash,version,created_at,updated_at) VALUES ('orphan-account','orphan@accounts.invalid','orphan','unusable:local-default',1,?,?)",
          params: [now, now]
        },
        {
          sql: "INSERT INTO identity_local_defaults(singleton,account_id,created_at) VALUES (1,'orphan-account',?)",
          params: [now]
        }
      ]);
      // loginExisting cannot join the tenant chain → account_unavailable; the
      // singleton UNIQUE also blocks a second bootstrap. Fail-closed, no fork.
      const failure = await ctx.accounts.localDefault(metadata()).then(
        () => undefined,
        (error: unknown) => error
      );
      expect(failure).toBeInstanceOf(AccountIdentityError);
      expect((failure as AccountIdentityError).code).toBe('account_unavailable');
      const counts = (await ctx.db.query(COUNTS)).rows[0]!;
      expect(Number(counts['accounts'])).toBe(1);
      expect(Number(counts['defaults'])).toBe(1);
      // Operator repair: remove the unusable partial state, bootstrap cleanly.
      await ctx.db.transaction([
        { sql: 'DELETE FROM identity_local_defaults' },
        {
          sql: 'DELETE FROM identity_account_credentials WHERE account_id=?',
          params: ['orphan-account']
        },
        { sql: 'DELETE FROM identity_accounts WHERE id=?', params: ['orphan-account'] }
      ]);
      const repaired = await ctx.accounts.localDefault(metadata());
      expect(repaired.login.principal.authentication.accountId).not.toBe('orphan-account');
      expect(Number((await ctx.db.query(COUNTS)).rows[0]!['accounts'])).toBe(1);
    } finally {
      await ctx.cleanup();
    }
  });

  it('a refused bind writes no session and kills the old token coherently', async () => {
    const ctx = await openAuthority();
    try {
      const first = await ctx.accounts.localDefault(metadata('doomed-key'));
      const accountId = first.login.principal.authentication.accountId;
      const before = Number(
        (await ctx.db.query('SELECT count(*) AS n FROM identity_account_sessions')).rows[0]!['n']
      );
      await ctx.db.transaction([
        {
          sql: 'UPDATE identity_login_devices SET blocked_at=? WHERE account_id=? AND key_hash=?',
          params: [new Date().toISOString(), accountId, hashSessionToken('doomed-key')]
        }
      ]);
      await expect(ctx.accounts.localDefault(metadata('doomed-key'))).rejects.toMatchObject({
        code: 'DEVICE_BLOCKED'
      });
      // The refused bind batch left nothing behind: session count unchanged.
      const after = Number(
        (await ctx.db.query('SELECT count(*) AS n FROM identity_account_sessions')).rows[0]!['n']
      );
      expect(after).toBe(before);
      // The pre-block session row exists but is coherently unusable: the
      // blocked-device join in resolve() explains the miss.
      expect(await ctx.accounts.resolve(first.login.token)).toBeNull();
    } finally {
      await ctx.cleanup();
    }
  });
});

describe('data: personal local identity persistent capability (startup gate)', () => {
  it('reports not_configured without an owner and never throws', async () => {
    const result = await verifyPersistentIdentityCapability(null);
    expect(result).toMatchObject({ ok: false, reason: 'not_configured', schemaVersion: 0 });
    const undefinedResult = await verifyPersistentIdentityCapability(undefined);
    expect(undefinedResult.ok).toBe(false);
  });

  it('verifies a fresh owner end to end with zero account residue', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'keeco-local-capability-'));
    const db = await SqliteDatabase.open(join(directory, 'keeco.sqlite3'));
    try {
      const result = await verifyPersistentIdentityCapability(db);
      expect(result.ok).toBe(true);
      expect(result.schemaVersion).toBe(IDENTITY_SQLITE_SCHEMA_VERSION);
      expect(result.detail).toBeUndefined();
      // The probe created no accounts, defaults or sessions — only the H14
      // clock floor it legitimately committed.
      const rows = (
        await db.query(
          'SELECT (SELECT count(*) FROM identity_accounts) AS accounts,' +
            ' (SELECT count(*) FROM identity_local_defaults) AS defaults,' +
            ' (SELECT count(*) FROM identity_account_sessions) AS sessions,' +
            ' (SELECT count(*) FROM identity_trust_clock) AS clock'
        )
      ).rows[0]!;
      expect(Number(rows['accounts'])).toBe(0);
      expect(Number(rows['defaults'])).toBe(0);
      expect(Number(rows['sessions'])).toBe(0);
      expect(Number(rows['clock'])).toBe(1);
      // Idempotent: a second startup check stays ok.
      expect((await verifyPersistentIdentityCapability(db)).ok).toBe(true);
    } finally {
      try {
        await db.close();
      } finally {
        await rm(directory, { recursive: true, force: true });
      }
    }
  });

  it('stays ok after bootstrap and reports probe/schema failures structurally', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'keeco-local-capability-fail-'));
    const path = join(directory, 'keeco.sqlite3');
    const db = await SqliteDatabase.open(path);
    try {
      const accounts = await openSqliteAccountIdentityStore(db, {
        sessionTtlMs: 60_000,
        rememberMeTtlMs: 600_000
      });
      await accounts.localDefault(metadata());
      expect((await verifyPersistentIdentityCapability(db)).ok).toBe(true);

      // An owner whose transaction queue refuses writes → probe_failed.
      const frozen: SqliteOwnerDatabase = {
        path: db.path,
        query: db.query.bind(db),
        transaction: async () => {
          throw new Error('database is locked');
        },
        transact: db.transact.bind(db),
        coordinate: db.coordinate.bind(db),
        migrate: db.migrate.bind(db)
      };
      expect(await verifyPersistentIdentityCapability(frozen)).toMatchObject({
        ok: false,
        reason: 'probe_failed'
      });

      // An owner that cannot even apply the domain → schema_failed.
      const unmigratable: SqliteOwnerDatabase = {
        path: db.path,
        query: db.query.bind(db),
        transaction: db.transaction.bind(db),
        transact: db.transact.bind(db),
        coordinate: db.coordinate.bind(db),
        migrate: async () => {
          throw new Error('readonly media');
        }
      };
      expect(await verifyPersistentIdentityCapability(unmigratable)).toMatchObject({
        ok: false,
        reason: 'schema_failed',
        schemaVersion: 0
      });
    } finally {
      try {
        await db.close();
      } finally {
        await rm(directory, { recursive: true, force: true });
      }
    }
  });

  it('rejects cross-tenant defineTenantRole overwrites on SQLite (tenant_role_scope_mismatch)', async () => {
    const { db, roles, transactor, cleanup } = await openAuthority();
    try {
      const now = new Date().toISOString();
      await db.transaction([
        {
          sql: "INSERT INTO identity_tenants(id,name,kind,status,created_at) VALUES ('org-a','Org A','organization','active',?)",
          params: [now]
        },
        {
          sql: "INSERT INTO identity_tenants(id,name,kind,status,created_at) VALUES ('org-b','Org B','organization','active',?)",
          params: [now]
        }
      ]);

      await transactor.within((tx) =>
        roles.defineTenantRole(
          {
            id: 'role-owned-by-b',
            tenantId: 'org-b',
            name: 'Org B API Admin',
            permissionTemplate: 'api_admin',
            status: 'active'
          },
          tx
        )
      );

      await expect(
        transactor.within((tx) =>
          roles.defineTenantRole(
            {
              id: 'role-owned-by-b',
              tenantId: 'org-a',
              name: 'Hijacked Role',
              permissionTemplate: 'member',
              status: 'active'
            },
            tx
          )
        )
      ).rejects.toThrow('tenant_role_scope_mismatch');

      const row = (
        await db.query(
          'SELECT tenant_id, name, permission_template FROM identity_tenant_roles WHERE id=?',
          ['role-owned-by-b']
        )
      ).rows[0];
      expect(row).toEqual({
        tenant_id: 'org-b',
        name: 'Org B API Admin',
        permission_template: 'api_admin'
      });

      // Same-tenant update still succeeds.
      await transactor.within((tx) =>
        roles.defineTenantRole(
          {
            id: 'role-owned-by-b',
            tenantId: 'org-b',
            name: 'Org B API Admin v2',
            permissionTemplate: 'api_admin',
            status: 'active'
          },
          tx
        )
      );
      const updated = (
        await db.query('SELECT tenant_id, name FROM identity_tenant_roles WHERE id=?', [
          'role-owned-by-b'
        ])
      ).rows[0];
      expect(updated).toEqual({ tenant_id: 'org-b', name: 'Org B API Admin v2' });
    } finally {
      await cleanup();
    }
  });
});
