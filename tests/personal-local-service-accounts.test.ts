import { describe, expect, it } from 'vitest';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { newEntityId } from '@keeco/ids';
import { SqliteDatabase } from '@keeco/storage';
import { sqliteEngine } from '@keeco/storage/driver';
import {
  AuthorizationUnavailableError,
  IdentityAuthorizationService,
  SqlIdentityAuditWriter,
  SqlIdentityTransactor,
  SqlRoleDirectoryStore,
  SqlServiceAccountStore,
  openSqliteIdentityStore,
  serviceAccountAuthorityOf,
  type ServiceAccountWriteInput
} from '@keeco/identity';

/**
 * The service-account store on a throwaway SQLite database: owner-checked
 * writes, fail-closed authorize, composite principal read, and its role as
 * the `subjectKind:'service'` facts dependency of the authorization service.
 */

async function openAuthority() {
  const directory = await mkdtemp(join(tmpdir(), 'keeco-local-service-accounts-'));
  const db = await SqliteDatabase.open(join(directory, 'keeco.sqlite3'));
  const users = await openSqliteIdentityStore(db);
  const engine = sqliteEngine(db);
  const store = new SqlServiceAccountStore(engine);
  const transactor = new SqlIdentityTransactor(engine);
  const roles = new SqlRoleDirectoryStore(engine);
  const now = new Date().toISOString();
  const seedTenant = async (id: string, name: string) => {
    await db.transaction([
      {
        sql: "INSERT INTO identity_tenants(id,name,kind,status,created_at) VALUES (?,?,'personal','active',?)",
        params: [id, name, now]
      }
    ]);
  };
  const seedUser = async (tenantId: string, status: string) => {
    const id = newEntityId();
    await db.transaction([
      {
        sql: "INSERT INTO identity_users(id,tenant_id,email,display_name,status,password_hash,password_change_required,created_at,updated_at) VALUES (?,?,?,?,?,'unusable:account',0,?,?)",
        params: [id, tenantId, `${id}@accounts.invalid`, id, status, now, now]
      }
    ]);
    return id;
  };
  const cleanup = async () => {
    try {
      await db.close();
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  };
  return {
    db,
    store,
    transactor,
    users,
    roles,
    audit: new SqlIdentityAuditWriter(),
    seedTenant,
    seedUser,
    cleanup
  };
}

const write = (
  tenantId: string,
  name: string,
  ownerUserId: string,
  extra: Partial<ServiceAccountWriteInput> = {}
): ServiceAccountWriteInput => ({
  tenantId,
  name,
  ownerUserId,
  ...extra
});

describe('data: personal local service accounts store', () => {
  it('create validates the owner join and a rejected owner commits nothing', async () => {
    const ctx = await openAuthority();
    try {
      await ctx.seedTenant('tenant-a', 'a');
      const owner = await ctx.seedUser('tenant-a', 'active');
      const suspended = await ctx.seedUser('tenant-a', 'suspended');
      const foreign = await ctx.seedUser('tenant-a', 'active');

      const created = await ctx.transactor.within((tx) =>
        ctx.store.create(write('tenant-a', 'runner', owner), tx)
      );
      expect(created.revision).toBe(1);
      expect(created.status).toBe('active');
      expect(await ctx.store.get('tenant-a', created.id)).not.toBeNull();

      // Suspended owner: the error aborts within() — nothing commits.
      await expect(
        ctx.transactor.within((tx) =>
          ctx.store.create(write('tenant-a', 'bad-owner', suspended, { scopes: ['x'] }), tx)
        )
      ).rejects.toMatchObject({ kind: 'invalid', code: 'invalid_owner' });
      expect((await ctx.store.list('tenant-a')).map((item) => item.name)).toEqual(['runner']);

      // Cross-tenant owner is equally invalid: seed a real second tenant.
      await ctx.seedTenant('tenant-b', 'b');
      await expect(
        ctx.transactor.within((tx) =>
          ctx.store.create(write('tenant-b', 'cross-tenant', foreign), tx)
        )
      ).rejects.toMatchObject({ code: 'invalid_owner' });
      expect(await ctx.store.list('tenant-b')).toEqual([]);
    } finally {
      await ctx.cleanup();
    }
  });

  it('mutations require a directory transaction', async () => {
    const ctx = await openAuthority();
    try {
      await ctx.seedTenant('tenant-a', 'a');
      const owner = await ctx.seedUser('tenant-a', 'active');
      await expect(
        ctx.store.create(write('tenant-a', 'no-tx', owner), {
          directoryTx: 'identity-directory-tx'
        } as never)
      ).rejects.toThrow('SqlServiceAccountStore 需要事务句柄。');
    } finally {
      await ctx.cleanup();
    }
  });

  it('update bumps the revision, revalidates the owner and fail-closes authorize', async () => {
    const ctx = await openAuthority();
    try {
      await ctx.seedTenant('tenant-a', 'a');
      const owner = await ctx.seedUser('tenant-a', 'active');
      const other = await ctx.seedUser('tenant-a', 'active');
      const created = await ctx.transactor.within((tx) =>
        ctx.store.create(
          write('tenant-a', 'runner', owner, { scopes: ['api.manage'], workspaceScope: ['ws-1'] }),
          tx
        )
      );

      const updated = await ctx.transactor.within((tx) =>
        ctx.store.update(
          created.id,
          write('tenant-a', 'runner-v2', other, { status: 'disabled' }),
          tx
        )
      );
      expect(updated.revision).toBe(2);
      expect(updated.status).toBe('disabled');
      expect(updated.ownerUserId).toBe(other);
      const row = await ctx.store.get('tenant-a', created.id);
      expect(row?.name).toBe('runner-v2');

      // Unknown owner / unknown id keep the typed contract.
      await expect(
        ctx.transactor.within((tx) =>
          ctx.store.update(created.id, write('tenant-a', 'x', 'no-such-user'), tx)
        )
      ).rejects.toMatchObject({ code: 'invalid_owner' });
      await expect(
        ctx.transactor.within((tx) =>
          ctx.store.update('no-such-account', write('tenant-a', 'x', owner), tx)
        )
      ).rejects.toMatchObject({ code: 'service_account_not_found' });

      // authorize: disabled account has no grant; the active one carries scopes.
      expect(await ctx.store.authorize('tenant-a', created.id)).toBeNull();
      const second = await ctx.transactor.within((tx) =>
        ctx.store.create(write('tenant-a', 'live', owner, { scopes: ['api.manage'] }), tx)
      );
      expect(await ctx.store.authorize('tenant-a', second.id)).toMatchObject({
        ownerUserId: owner,
        scopes: ['api.manage']
      });
      expect(await ctx.store.authorize('tenant-b', second.id)).toBeNull();
    } finally {
      await ctx.cleanup();
    }
  });

  it('readPrincipal is composite with owner liveness and the workspace verdict', async () => {
    const ctx = await openAuthority();
    try {
      await ctx.seedTenant('tenant-a', 'a');
      const owner = await ctx.seedUser('tenant-a', 'active');
      const created = await ctx.transactor.within((tx) =>
        ctx.store.create(
          write('tenant-a', 'scoped', owner, { scopes: ['api.manage'], workspaceScope: ['ws-1'] }),
          tx
        )
      );
      const base = await ctx.store.readPrincipal({ tenantId: 'tenant-a', subjectId: created.id });
      expect(base).toMatchObject({
        kind: 'service',
        status: 'active',
        ownerUserId: owner,
        revision: 1,
        workspaceAllowed: null
      });
      expect(base?.owner.status).toBe('active');
      // Empty scope = no restriction recorded; explicit scope gates.
      expect(
        (
          await ctx.store.readPrincipal({
            tenantId: 'tenant-a',
            subjectId: created.id,
            workspaceId: 'ws-1'
          })
        )?.workspaceAllowed
      ).toBe(true);
      expect(
        (
          await ctx.store.readPrincipal({
            tenantId: 'tenant-a',
            subjectId: created.id,
            workspaceId: 'ws-2'
          })
        )?.workspaceAllowed
      ).toBe(false);

      // Owner suspended → liveness fact flips; owner gone → 'missing'.
      await ctx.db.transaction([
        { sql: 'UPDATE identity_users SET status=? WHERE id=?', params: ['suspended', owner] }
      ]);
      expect(
        (await ctx.store.readPrincipal({ tenantId: 'tenant-a', subjectId: created.id }))?.owner
          .status
      ).toBe('suspended');
      await ctx.db.transaction([
        { sql: 'DELETE FROM identity_service_accounts WHERE id=?', params: [created.id] }
      ]);
      // Recreate under a to-be-deleted owner, then delete the owner row.
      const tempOwner = await ctx.seedUser('tenant-a', 'active');
      const second = await ctx.transactor.within((tx) =>
        ctx.store.create(write('tenant-a', 'orphan', tempOwner), tx)
      );
      await ctx.db.transaction([
        { sql: 'DELETE FROM identity_users WHERE id=?', params: [tempOwner] }
      ]);
      expect(
        (await ctx.store.readPrincipal({ tenantId: 'tenant-a', subjectId: second.id }))?.owner
          .status
      ).toBe('missing');

      // Composite isolation: a foreign tenant never resolves the id.
      expect(
        await ctx.store.readPrincipal({ tenantId: 'tenant-b', subjectId: created.id })
      ).toBeNull();
    } finally {
      await ctx.cleanup();
    }
  });
});

describe('data: personal local service subject authorization (workload gate)', () => {
  it('judges subjectKind service from account facts re-read each call', async () => {
    const ctx = await openAuthority();
    try {
      await ctx.seedTenant('tenant-a', 'a');
      const owner = await ctx.seedUser('tenant-a', 'active');
      const permission = String(
        (await ctx.db.query('SELECT code FROM identity_permissions ORDER BY code LIMIT 1'))
          .rows[0]!['code']
      );
      const created = await ctx.transactor.within((tx) =>
        ctx.store.create(write('tenant-a', 'gate', owner, { scopes: [permission] }), tx)
      );
      const service = new IdentityAuthorizationService({
        users: ctx.users,
        directory: ctx.roles,
        serviceAccounts: serviceAccountAuthorityOf(ctx.store),
        transactor: ctx.transactor,
        audit: ctx.audit
      });
      // Unwired remains unavailable (fail-closed), user queries unaffected.
      const unwired = new IdentityAuthorizationService({
        users: ctx.users,
        directory: ctx.roles,
        transactor: ctx.transactor,
        audit: ctx.audit
      });
      await expect(
        unwired.authorize({
          subjectId: created.id,
          subjectKind: 'service',
          scope: { kind: 'tenant', tenantId: 'tenant-a' },
          permission
        })
      ).rejects.toBeInstanceOf(AuthorizationUnavailableError);

      const query = {
        subjectId: created.id,
        subjectKind: 'service' as const,
        scope: { kind: 'tenant' as const, tenantId: 'tenant-a' },
        permission
      };
      await expect(service.authorize(query)).resolves.toMatchObject({ allowed: true });
      // Unknown permission code → explicit deny.
      await expect(
        service.authorize({ ...query, permission: `${permission}-absent` })
      ).resolves.toMatchObject({ allowed: false, reason: 'unknown_permission' });
      // Platform scope never applies to a machine subject.
      await expect(
        service.authorize({ ...query, scope: { kind: 'platform' } })
      ).resolves.toMatchObject({ allowed: false, reason: 'scope_mismatch' });
      // Disabling the account flips the very next decision (kill switch).
      await ctx.transactor.within((tx) =>
        ctx.store.update(
          created.id,
          write('tenant-a', 'gate', owner, { status: 'disabled', scopes: [permission] }),
          tx
        )
      );
      await expect(service.authorize(query)).resolves.toMatchObject({
        allowed: false,
        reason: 'subject_inactive'
      });
      // Re-enable, then suspend the OWNER: liveness re-read denies too.
      await ctx.transactor.within((tx) =>
        ctx.store.update(created.id, write('tenant-a', 'gate', owner, { scopes: [permission] }), tx)
      );
      await ctx.db.transaction([
        { sql: 'UPDATE identity_users SET status=? WHERE id=?', params: ['suspended', owner] }
      ]);
      await expect(service.authorize(query)).resolves.toMatchObject({
        allowed: false,
        reason: 'subject_inactive'
      });
    } finally {
      await ctx.cleanup();
    }
  });
});
