import { HistoricalIdentityStore } from './helpers/historical-identity-store.js';
import { randomBytes } from 'node:crypto';
import { existsSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { Pool } from 'pg';
import { loadConfig, type DatabaseConfig } from '@keeco/config';
import { createPool, postgresEngine } from '@keeco/storage';
import {
  migrateBaselineBefore,
  migrateIdentityStoreDependencies,
  migrationFile
} from './helpers/migration-baseline.js';
import { applyCurrentIdentityColumns } from './helpers/migration-baseline.js';
import {
  IdentityAuthorizationService,
  InvalidRolesError,
  SqlIdentityAuditWriter,
  SqlIdentityTransactor,
  SqlRoleDirectoryStore,
  RoleAdministrationError,
  type DirectoryTx,
  type IdentityAuditEntry,
  type IdentityAuditWriter
} from '@keeco/identity';

/**
 * P01b PostgreSQL authority rehearsal — WRITTEN by the coding session,
 * EXECUTED ONLY BY ROOT against an exclusive test database.
 *
 * Coding sessions never run this file: it is skipped unless
 * .local/test-database.yaml exists, and that file only root provides. The
 * suite applies the REAL migrations/ baseline first, seeds a legacy-shaped
 * world (projection-only users, a tenants.memory row, a live session), then
 * applies the candidate docs/verification/P01b-schema.sql on top — proving
 * the migration story (preservation, backfill, isolation) — and finally
 * drives the real service stack (SqlIdentityStore + SqlRoleDirectoryStore +
 * SqlIdentityTransactor + SqlIdentityAuditWriter) through the review-round
 * boundaries.
 *
 * Everything lives in a throwaway p01b_<hex> schema created for this run and
 * dropped afterwards: no shared schema, no co-tenant old-database tables, no
 * public, no TRUNCATE, no migrations ledger outside the exclusive schema.
 */

const DATABASE = resolve('.local/test-database.yaml');
const describePg = existsSync(DATABASE) ? describe : describe.skip;

const TENANT = 't-legacy';
const FIXED_NOW = new Date('2026-09-19T00:00:00Z');

interface World {
  pool: Pool;
  users: HistoricalIdentityStore;
  directory: SqlRoleDirectoryStore;
  transactor: SqlIdentityTransactor;
  audit: SqlIdentityAuditWriter;
  service: IdentityAuthorizationService;
}

describePg('P01b PostgreSQL authority rehearsal', () => {
  let schemaName = '';
  let admin: Pool;
  let world: World;

  beforeAll(async () => {
    const fileConfig = await loadConfig(DATABASE);
    if (!fileConfig.database) throw new Error('Integration database is not configured');
    schemaName = `p01b_${randomBytes(5).toString('hex')}`;
    const scoped: DatabaseConfig = {
      ...fileConfig.database,
      schema: schemaName,
      maxConnections: 8
    };
    admin = createPool({ ...scoped, maxConnections: 2 }, () => {});
    try {
      // The real baseline first: every numbered migration in the exclusive schema.
      // Root promoted the candidate to migrations/0040 (round 19); the
      // rehearsal still starts from the pre-promotion baseline 0001..0039.
      await migrateBaselineBefore(admin, '0040', schemaName);
      const pool = createPool(scoped, () => {});

      // --- the LEGACY world, before the candidate schema exists -----------
      // createUser here hits the controlled 42P01 window (identity_user_roles
      // does not exist yet): projection-only writes with canonical codes.
      await pool.query(
        `INSERT INTO identity_tenants (id, name, memory)
         VALUES ('${TENANT}', 'Legacy Co', '{"text":"keep-me","revision":7}')`
      );
      // The migration rehearsal IS the reviewed entrypoint: projection
      // writes require the explicit narrow mode. A default-constructed
      // store in the same pre-migration world FAILS LOUDLY instead.
      const strictBeforeMigration = new HistoricalIdentityStore(pool);
      const strictFailure = await strictBeforeMigration
        .createUser({
          id: 'legacy-strict',
          tenantId: TENANT,
          email: 'strict@legacy.example',
          displayName: 'Strict',
          roles: ['member'],
          passwordHash: 'legacy-hash'
        })
        .then(
          () => null,
          (error: unknown) => error
        );
      expect(strictFailure).toBeInstanceOf(Error);
      // Round 23: the tenant-anchor upsert runs before the bindings, so on the
      // pre-0040 baseline the first failure is undefined_column (status is a
      // 0040 addition), not undefined_table. The strict path still fails loudly.
      expect((strictFailure as { code?: string }).code).toBe('42703');
      const legacyUsers = new HistoricalIdentityStore(pool, { preMigrationProjectionWrites: true });
      await legacyUsers.createUser({
        id: 'legacy-employee',
        tenantId: TENANT,
        email: 'employee@legacy.example',
        displayName: 'Legacy Employee',
        roles: ['employee'],
        passwordHash: 'legacy-hash'
      });
      await legacyUsers.createUser({
        id: 'legacy-admin',
        tenantId: TENANT,
        email: 'admin@legacy.example',
        displayName: 'Legacy Admin',
        roles: ['tenant_admin'],
        passwordHash: 'legacy-hash'
      });
      await pool.query(
        `INSERT INTO identity_sessions
        (id,user_id,tenant_id,token_hash,remember_me,expires_at,ip,user_agent,created_at)
        VALUES ('sess-legacy','legacy-employee',$1,'tok-p01b-legacy',false,'2030-01-01T00:00:00Z','127.0.0.1','p01b',now())`,
        [TENANT]
      );
      // Historical projection drift the strict create path can no longer
      // produce: an unknown code plus a platform role name on a tenant user.
      await pool.query(
        `INSERT INTO identity_users
           (id, tenant_id, email, display_name, status, roles, password_hash,
            created_at, updated_at)
         VALUES ('legacy-drift', '${TENANT}', 'drift@legacy.example', 'Drift', 'active',
                 '["bogus_role","system_admin"]', 'legacy-hash', now(), now())`
      );

      // --- the candidate schema, applied by hand like the integrator will -
      const client = await admin.connect();
      try {
        await client.query(`SET search_path TO "${schemaName}"`);
        // Multi-statement candidate DDL through the simple query protocol.
        await client.query(await readFile(await migrationFile('0040'), 'utf8'));
        // The current tenant anchor writes the kind 0073 adds, and the store
        // joins the account memberships 0079 creates, whose trigger needs the
        // function 0076 defines.
        await client.query(await readFile(await migrationFile('0073'), 'utf8'));
        await client.query(await readFile(await migrationFile('0076'), 'utf8'));
        await client.query(await readFile(await migrationFile('0079'), 'utf8'));
        await applyCurrentIdentityColumns(client);
      } finally {
        client.release();
      }

      // --- post-migration users take the strict binding path --------------
      await migrateIdentityStoreDependencies(pool, '0040', [
        '0073',
        '0076',
        '0079',
        '0110',
        '0368'
      ]);
      const users = new HistoricalIdentityStore(pool);
      const mkUser = (id: string, tenantId: string, roles: readonly string[]) =>
        users.createUser({
          id,
          tenantId,
          email: `${id}@p01b.example`,
          displayName: id,
          roles: [...roles],
          passwordHash: 'test-hash'
        });
      await mkUser('gov', TENANT, ['system_admin']);
      await mkUser('target', TENANT, ['model_admin']);
      await mkUser('peer', TENANT, ['member']);
      await mkUser('sysop', '', ['system_admin']);
      await mkUser('gov-susp', 't-susp', ['system_admin']);
      await mkUser('target-susp', 't-susp', ['member']);
      await mkUser('gov-ghost', 't-ghost', ['system_admin']);
      await mkUser('target-ghost', 't-ghost', ['tenant_admin']);
      // Round 23: createUser anchor-upserts the tenant row. t-susp only needs
      // its display name; t-ghost must stay rowless to rehearse the
      // unknown_tenant denial, so its auto-created anchor is removed again.
      await pool.query(`UPDATE identity_tenants SET name = 'Suspended' WHERE id = 't-susp'`);
      await pool.query(`DELETE FROM identity_tenants WHERE id = 't-ghost'`);

      const directory = new SqlRoleDirectoryStore(postgresEngine(pool, { detached: true }));
      const transactor = new SqlIdentityTransactor(postgresEngine(pool, { detached: true }));
      const audit = new SqlIdentityAuditWriter();
      const service = new IdentityAuthorizationService({
        users,
        directory,
        transactor,
        audit,
        now: () => FIXED_NOW
      });
      world = { pool, users, directory, transactor, audit, service };
    } catch (error) {
      await admin.query(`DROP SCHEMA IF EXISTS "${schemaName}" CASCADE`).catch(() => undefined);
      await admin.end().catch(() => undefined);
      throw error;
    }
  }, 180_000);

  afterAll(async () => {
    if (world) await world.pool.end().catch(() => undefined);
    if (admin) {
      await admin.query(`DROP SCHEMA IF EXISTS "${schemaName}" CASCADE`).catch(() => undefined);
      await admin.end().catch(() => undefined);
    }
  }, 60_000);

  async function boundCodes(userId: string): Promise<string[]> {
    const result = await world.pool.query(
      `SELECT r.code
         FROM identity_user_roles ur
         JOIN identity_roles r ON r.id = ur.role_id
        WHERE ur.user_id = $1
        ORDER BY r.code`,
      [userId]
    );
    return result.rows.map((row: { code: string }) => row.code);
  }

  async function projectedCodes(userId: string): Promise<string[]> {
    const result = await world.pool.query<{ roles: unknown }>(
      'SELECT roles FROM identity_users WHERE id = $1',
      [userId]
    );
    const roles = result.rows[0]?.roles;
    return Array.isArray(roles) ? (roles as string[]).slice().sort() : [];
  }

  async function auditCount(): Promise<number> {
    const result = await world.pool.query<{ count: string }>(
      "SELECT count(*) AS count FROM identity_audit_log WHERE action = 'identity.roles.replace'"
    );
    return Number(result.rows[0]!.count);
  }

  describe('candidate DDL over the real migrations', () => {
    it('preserves the legacy tenant memory, users and sessions', async () => {
      const tenant = await world.pool.query(
        'SELECT name, memory, status FROM identity_tenants WHERE id = $1',
        [TENANT]
      );
      expect(tenant.rows[0]).toMatchObject({ name: 'Legacy Co', status: 'active' });
      expect(tenant.rows[0].memory).toEqual({ text: 'keep-me', revision: 7 });
      const employee = await world.users.getUser('legacy-employee');
      expect(employee).toMatchObject({
        tenantId: TENANT,
        status: 'active',
        roles: ['member'],
        passwordHash: 'legacy-hash'
      });
      const session = (
        await world.pool.query('SELECT id,revoked_at FROM identity_sessions WHERE token_hash=$1', [
          'tok-p01b-legacy'
        ])
      ).rows[0];
      expect(session).toMatchObject({ id: 'sess-legacy', revoked_at: null });
    });

    it('seeds the exact frozen matrix', async () => {
      const counts = await world.pool.query(
        `SELECT (SELECT count(*) FROM identity_roles) AS roles,
                (SELECT count(*) FROM identity_permissions) AS permissions,
                (SELECT count(*) FROM identity_role_permissions) AS grants`
      );
      expect(counts.rows[0]).toEqual({ roles: '10', permissions: '43', grants: '107' });
      const holders = await world.pool.query(
        `SELECT r.code
           FROM identity_role_permissions rp
           JOIN identity_roles r ON r.id = rp.role_id
          WHERE rp.permission_id = 'platform.catalog.manage'`
      );
      expect(holders.rows.map((row: { code: string }) => row.code)).toEqual(['system_admin']);
      const matrix = await world.pool.query(
        `SELECT r.code AS role, count(*) AS codes
           FROM identity_role_permissions rp
           JOIN identity_roles r ON r.id = rp.role_id
          GROUP BY r.code ORDER BY r.code`
      );
      const byRole = Object.fromEntries(
        matrix.rows.map((row: { role: string; codes: string }) => [row.role, Number(row.codes)])
      );
      expect(byRole['system_admin']).toBe(42);
      expect(byRole['tenant_admin']).toBe(37);
      expect(byRole['member']).toBe(2);
    });

    it('backfills projections into bindings: alias canonicalized, unknown codes skipped, drift reported', async () => {
      expect(await boundCodes('legacy-employee')).toEqual(['member']);
      expect(await boundCodes('legacy-admin')).toEqual(['tenant_admin']);
      // bogus_role matched no catalog row and is NOT a binding; system_admin
      // IS materialized as a tenant-anchor binding (legacy matrix parity).
      expect(await boundCodes('legacy-drift')).toEqual(['system_admin']);
      const reconciliation = await world.pool.query(
        'SELECT user_id FROM identity_role_projection_reconciliation'
      );
      const reported = reconciliation.rows.map((row: { user_id: string }) => row.user_id);
      expect(reported).toContain('legacy-drift');
      expect(reported).not.toContain('legacy-employee');
      expect(reported).not.toContain('legacy-admin');
    });

    it('isolates tenant-bound platform-role bindings instead of inheriting them', async () => {
      const isolation = await world.pool.query(
        'SELECT user_id, platform_role_bindings FROM identity_platform_authority_isolation'
      );
      const rows = Object.fromEntries(
        isolation.rows.map((row: { user_id: string; platform_role_bindings: string[] }) => [
          row.user_id,
          row.platform_role_bindings
        ])
      );
      expect(rows['legacy-drift']).toEqual(['system_admin']);
      expect(rows['gov']).toEqual(['system_admin']);
      // The ''-anchor principal is not isolation residue, and pure tenant
      // roles never appear here.
      expect(rows['sysop']).toBeUndefined();
      expect(rows['target']).toBeUndefined();
      // Read-side proof: the platform anchor ('') sees NOTHING of the tenant
      // user's platform-name bindings — a role name is not platform authority.
      const throughPlatformAnchor = await world.directory.effectiveAccess('', 'legacy-drift');
      expect(throughPlatformAnchor.permissions).not.toContain('platform.catalog.manage');
      expect(throughPlatformAnchor.roles).toEqual([]);
    });
  });

  describe('strict user creation on the binding path', () => {
    it('writes bindings first and derives the projection from them', async () => {
      const created = await world.users.createUser({
        id: 'new-hire',
        tenantId: TENANT,
        email: 'new-hire@p01b.example',
        displayName: 'New Hire',
        roles: ['employee', 'member', 'team_owner'],
        passwordHash: 'test-hash'
      });
      expect(created.roles).toEqual(['member', 'team_owner']);
      expect(await boundCodes('new-hire')).toEqual(['member', 'team_owner']);
      expect(await projectedCodes('new-hire')).toEqual(['member', 'team_owner']);
    });

    it('rejects unknown role codes with InvalidRolesError before any write', async () => {
      const failure = await world.users
        .createUser({
          id: 'bad-hire',
          tenantId: TENANT,
          email: 'bad-hire@p01b.example',
          displayName: 'Bad Hire',
          roles: ['member', 'nope'],
          passwordHash: 'test-hash'
        })
        .then(
          () => null,
          (error: unknown) => error
        );
      expect(failure).toBeInstanceOf(InvalidRolesError);
      expect((failure as InvalidRolesError).unknownRoles).toEqual(['nope']);
      expect(await world.users.getUser('bad-hire')).toBeNull();
    });
  });

  describe('role governance through the real PG authority', () => {
    it('replaces roles atomically: bindings, projection and audit in one transaction', async () => {
      const before = await auditCount();
      await world.service.replaceUserRoles({
        actor: { userId: 'gov', tenantId: TENANT },
        tenantId: TENANT,
        userId: 'target',
        roles: ['api_admin', 'member']
      });
      expect(await boundCodes('target')).toEqual(['api_admin', 'member']);
      expect(await projectedCodes('target')).toEqual(['api_admin', 'member']);
      expect(await auditCount()).toBe(before + 1);
      const audited = await world.pool.query(
        `SELECT actor_user_id, resource_id, payload
           FROM identity_audit_log
          WHERE action = 'identity.roles.replace'
          ORDER BY id DESC LIMIT 1`
      );
      expect(audited.rows[0]).toMatchObject({
        actor_user_id: 'gov',
        resource_id: 'target',
        payload: { roles: ['api_admin', 'member'] }
      });
      expect(
        await world.service.authorize({
          subjectId: 'target',
          scope: { kind: 'tenant', tenantId: TENANT },
          permission: 'api.manage'
        })
      ).toEqual({ allowed: true, reason: 'allow' });
    });

    it('strict path: the employee alias and unknown codes are rejected before writing', async () => {
      const before = await auditCount();
      const alias = await world.service
        .replaceUserRoles({
          actor: { userId: 'gov', tenantId: TENANT },
          tenantId: TENANT,
          userId: 'target',
          roles: ['employee']
        })
        .then(
          () => null,
          (error: unknown) => error
        );
      expect(alias).toBeInstanceOf(RoleAdministrationError);
      expect(alias).toMatchObject({ kind: 'invalid', code: 'invalid_roles' });
      expect(await boundCodes('target')).toEqual(['api_admin', 'member']);
      expect(await auditCount()).toBe(before);
    });

    it('an audit failure rolls the entire replacement back', async () => {
      const broken: IdentityAuditWriter = {
        record: async () => {
          throw new Error('audit sink down');
        }
      };
      const failing = new IdentityAuthorizationService({
        users: world.users,
        directory: world.directory,
        transactor: world.transactor,
        audit: broken,
        now: () => FIXED_NOW
      });
      const before = await auditCount();
      await expect(
        failing.replaceUserRoles({
          actor: { userId: 'gov', tenantId: TENANT },
          tenantId: TENANT,
          userId: 'target',
          roles: ['usage_admin']
        })
      ).rejects.toThrow('audit sink down');
      // Nothing moved: bindings, projection and audit are all unchanged.
      expect(await boundCodes('target')).toEqual(['api_admin', 'member']);
      expect(await projectedCodes('target')).toEqual(['api_admin', 'member']);
      expect(await auditCount()).toBe(before);
    });

    it('rejects null, undefined and foreign transaction handles at every write port', async () => {
      const badHandles = [
        ['undefined', undefined as unknown as DirectoryTx],
        ['null', null as unknown as DirectoryTx],
        ['foreign', { directoryTx: 'identity-directory-tx' } as unknown as DirectoryTx]
      ] as const;
      for (const [label, tx] of badHandles) {
        // Every mutating directory port rejects BEFORE any SQL runs — a
        // native TypeError here would disguise a mis-wired caller as a crash.
        await expect(
          world.directory.replaceUserRoles({ tenantId: TENANT, userId: 'target', roleIds: [], tx })
        ).rejects.toThrow('transaction handle required by SqlRoleDirectoryStore');
        await expect(
          world.directory.defineTenantRole(
            {
              id: `bad-${label}`,
              tenantId: TENANT,
              name: 'Bad',
              permissionTemplate: 'member',
              status: 'active'
            },
            tx
          )
        ).rejects.toThrow('transaction handle required by SqlRoleDirectoryStore');
        await expect(
          world.directory.assignTenantRole(
            {
              tenantId: TENANT,
              userId: 'peer',
              roleId: 'custom-api',
              scope: 'tenant',
              status: 'active'
            },
            tx
          )
        ).rejects.toThrow('transaction handle required by SqlRoleDirectoryStore');
      }
      // The audit writer constructs with NO pool and only rides transactions.
      const entry: IdentityAuditEntry = {
        tenantId: TENANT,
        actorUserId: 'gov',
        action: 'identity.roles.replace',
        resourceType: 'user',
        resourceId: 'target',
        payload: {},
        at: FIXED_NOW.toISOString()
      };
      for (const [, tx] of badHandles) {
        await expect(new SqlIdentityAuditWriter().record(entry, tx)).rejects.toThrow(
          'transaction handle required by SqlIdentityAuditWriter'
        );
      }
      expect(await boundCodes('target')).toEqual(['api_admin', 'member']);
    });

    it('concurrent replacements serialize to exactly one request, never a union', async () => {
      const before = await auditCount();
      await Promise.all([
        world.service.replaceUserRoles({
          actor: { userId: 'gov', tenantId: TENANT },
          tenantId: TENANT,
          userId: 'peer',
          roles: ['member']
        }),
        world.service.replaceUserRoles({
          actor: { userId: 'gov', tenantId: TENANT },
          tenantId: TENANT,
          userId: 'peer',
          roles: ['api_admin', 'model_admin']
        })
      ]);
      const final = await boundCodes('peer');
      // The row lock orders delete+insert: the visible set is exactly one of
      // the two requests — never [api_admin, member, model_admin] unioned.
      const isMemberOnly = final.length === 1 && final[0] === 'member';
      const isAdminPair =
        final.length === 2 && final[0] === 'api_admin' && final[1] === 'model_admin';
      expect(isMemberOnly || isAdminPair).toBe(true);
      expect(await projectedCodes('peer')).toEqual(final);
      expect(await auditCount()).toBe(before + 2);
    });

    it('revocation changes the very next judgment', async () => {
      expect(
        await world.service.authorize({
          subjectId: 'target',
          scope: { kind: 'tenant', tenantId: TENANT },
          permission: 'api.manage'
        })
      ).toEqual({ allowed: true, reason: 'allow' });
      await world.service.replaceUserRoles({
        actor: { userId: 'gov', tenantId: TENANT },
        tenantId: TENANT,
        userId: 'target',
        roles: ['member']
      });
      expect(
        await world.service.authorize({
          subjectId: 'target',
          scope: { kind: 'tenant', tenantId: TENANT },
          permission: 'api.manage'
        })
      ).toEqual({ allowed: false, reason: 'not_granted' });
      expect(
        await world.service.authorize({
          subjectId: 'target',
          scope: { kind: 'tenant', tenantId: TENANT },
          permission: 'usage.view_self'
        })
      ).toEqual({ allowed: true, reason: 'allow' });
    });

    it('cross-scope negatives: tenant subjects never reach platform scope; the platform anchor serves platform principals', async () => {
      // A tenant-bound system_admin NAME is not platform authority.
      expect(
        await world.service.authorize({
          subjectId: 'gov',
          scope: { kind: 'platform' },
          permission: 'platform.catalog.manage'
        })
      ).toEqual({ allowed: false, reason: 'scope_mismatch' });
      // The ''-anchor principal reads its set through the platform anchor...
      expect(
        await world.service.authorize({
          subjectId: 'sysop',
          scope: { kind: 'platform' },
          permission: 'platform.catalog.manage'
        })
      ).toEqual({ allowed: true, reason: 'allow' });
      // ...and a tenant-scope query naming a REAL tenant resolves through the
      // same platform anchor (legacy system-user SQL never filtered by tenant).
      expect(
        await world.service.authorize({
          subjectId: 'sysop',
          scope: { kind: 'tenant', tenantId: TENANT },
          permission: 'workspace.access'
        })
      ).toEqual({ allowed: true, reason: 'allow' });
      // Tenant scope naming '' is malformed, not a platform bypass.
      expect(
        await world.service.authorize({
          subjectId: 'sysop',
          scope: { kind: 'tenant', tenantId: '' },
          permission: 'workspace.access'
        })
      ).toEqual({ allowed: false, reason: 'scope_mismatch' });
      // Cross-tenant for an ordinary tenant subject.
      expect(
        await world.service.authorize({
          subjectId: 'target',
          scope: { kind: 'tenant', tenantId: 't-other' },
          permission: 'usage.view_self'
        })
      ).toEqual({ allowed: false, reason: 'scope_mismatch' });
    });

    it('a suspended tenant gates both governance and authorization', async () => {
      await world.pool.query(
        `UPDATE identity_tenants SET status = 'suspended' WHERE id = 't-susp'`
      );
      const before = await auditCount();
      try {
        const denial = await world.service
          .replaceUserRoles({
            actor: { userId: 'gov-susp', tenantId: 't-susp' },
            tenantId: 't-susp',
            userId: 'target-susp',
            roles: ['usage_admin']
          })
          .then(
            () => null,
            (error: unknown) => error
          );
        expect(denial).toBeInstanceOf(RoleAdministrationError);
        expect(denial).toMatchObject({ kind: 'forbidden', code: 'tenant_suspended' });
        expect(await boundCodes('target-susp')).toEqual(['member']);
        expect(await auditCount()).toBe(before);
        expect(
          await world.service.authorize({
            subjectId: 'target-susp',
            scope: { kind: 'tenant', tenantId: 't-susp' },
            permission: 'usage.view_self'
          })
        ).toEqual({ allowed: false, reason: 'tenant_suspended' });
      } finally {
        await world.pool.query(`UPDATE identity_tenants SET status = 'active' WHERE id = 't-susp'`);
      }
      expect(
        await world.service.authorize({
          subjectId: 'target-susp',
          scope: { kind: 'tenant', tenantId: 't-susp' },
          permission: 'usage.view_self'
        })
      ).toEqual({ allowed: true, reason: 'allow' });
    });

    it('an unregistered tenant is unknown, not active', async () => {
      const before = await auditCount();
      const denial = await world.service
        .replaceUserRoles({
          actor: { userId: 'gov-ghost', tenantId: 't-ghost' },
          tenantId: 't-ghost',
          userId: 'target-ghost',
          roles: ['member']
        })
        .then(
          () => null,
          (error: unknown) => error
        );
      expect(denial).toBeInstanceOf(RoleAdministrationError);
      expect(denial).toMatchObject({ kind: 'forbidden', code: 'unknown_tenant' });
      expect(await boundCodes('target-ghost')).toEqual(['tenant_admin']);
      expect(await auditCount()).toBe(before);
      expect(
        await world.service.authorize({
          subjectId: 'target-ghost',
          scope: { kind: 'tenant', tenantId: 't-ghost' },
          permission: 'workspace.access'
        })
      ).toEqual({ allowed: false, reason: 'unknown_tenant' });
    });

    it('invalid tenant-role templates are rejected by the store and by the DB CHECK; valid ones grant', async () => {
      const invalid = await world.transactor
        .within((tx) =>
          world.directory.defineTenantRole(
            {
              id: 'bad-custom',
              tenantId: TENANT,
              name: 'Bad Custom',
              permissionTemplate: 'system_admin',
              status: 'active'
            },
            tx
          )
        )
        .then(
          () => null,
          (error: unknown) => error
        );
      expect(invalid).toBeInstanceOf(Error);
      expect((invalid as Error).message).toBe('invalid permission template: system_admin');
      // Complete valid baseline row; permission_template is the ONLY invalid
      // field, so the violation is the 0279 CHECK itself (23514), not a
      // 23502 not-null miss.
      const rawFailure = await world.pool
        .query(
          `INSERT INTO identity_tenant_roles (id, tenant_id, name, permission_template, status)
           VALUES ('raw-bad', '${TENANT}', 'Raw Bad', 'wizard', 'active')`
        )
        .then(
          () => null,
          (error: unknown) => error
        );
      expect(rawFailure).toBeInstanceOf(Error);
      expect((rawFailure as { code?: string }).code).toBe('23514');
      // The legal template path works end to end: define, assign, read merged.
      await world.transactor.within((tx) =>
        world.directory.defineTenantRole(
          {
            id: 'custom-api',
            tenantId: TENANT,
            name: 'Custom API Role',
            permissionTemplate: 'api_admin',
            status: 'active'
          },
          tx
        )
      );
      await world.transactor.within((tx) =>
        world.directory.assignTenantRole(
          {
            tenantId: TENANT,
            userId: 'peer',
            roleId: 'custom-api',
            scope: 'tenant',
            status: 'active'
          },
          tx
        )
      );
      expect(
        await world.service.authorize({
          subjectId: 'peer',
          scope: { kind: 'tenant', tenantId: TENANT },
          permission: 'api.manage'
        })
      ).toEqual({ allowed: true, reason: 'allow' });
      // ...while a platform-only permission stays out of the tenant template.
      expect(
        await world.service.authorize({
          subjectId: 'peer',
          scope: { kind: 'tenant', tenantId: TENANT },
          permission: 'platform.catalog.manage'
        })
      ).toEqual({ allowed: false, reason: 'not_granted' });
    });
  });
});
