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
  AuthorizationUnavailableError,
  IdentityAuthorizationService,
  SqlIdentityAuditWriter,
  SqlIdentityTransactor,
  SqlRoleDirectoryStore,
  SqlServiceAccountStore,
  ServiceAccountService,
  RESOURCE_PERMISSION_CODES,
  type AuthorizationActor
} from '@keeco/identity';

/**
 * Round 22 resource-authorization PostgreSQL rehearsal — WRITTEN by the
 * coding session, EXECUTED ONLY BY ROOT against an exclusive test database.
 *
 * Coding sessions never run this file: it is skipped unless
 * .local/test-database.yaml exists, and that file only root provides. The
 * suite applies the real migrations/ baseline 0001..0049, then the round-22
 * seed candidate (docs/verification/P01-authz-seed.sql — the future
 * migrations/0050) by hand exactly like the integrator will, and drives the
 * REAL service stacks: user subjects through SqlRoleDirectoryStore grants,
 * service subjects through a SqlServiceAccountStore-backed authority wired
 * into IdentityAuthorizationService.
 *
 * Everything lives in a throwaway p01r_<hex> schema created for this run and
 * dropped afterwards: no shared schema, no public, no TRUNCATE, no
 * migrations ledger outside the exclusive schema.
 */

const DATABASE = resolve('.local/test-database.yaml');
const describePg = existsSync(DATABASE) ? describe : describe.skip;

const TENANT = 't-res';
const GATE_TENANT = 't-gate';
const FIXED_NOW = new Date('2026-09-20T00:00:00Z');
const ADMIN: AuthorizationActor = { tenantId: TENANT, userId: 'res-admin' };

interface World {
  pool: Pool;
  users: HistoricalIdentityStore;
  directory: SqlRoleDirectoryStore;
  judge: IdentityAuthorizationService;
  accounts: ServiceAccountService;
}

describePg('round 22 resource-authorization PostgreSQL rehearsal', () => {
  let schemaName = '';
  let admin: Pool | null = null;
  let world: World | null = null;

  beforeAll(async () => {
    const fileConfig = await loadConfig(DATABASE);
    if (!fileConfig.database) throw new Error('Integration database is not configured');
    schemaName = `p01r_${randomBytes(5).toString('hex')}`;
    const scoped: DatabaseConfig = {
      ...fileConfig.database,
      schema: schemaName,
      maxConnections: 8
    };
    admin = createPool({ ...scoped, maxConnections: 2 }, () => {});
    try {
      // Real baseline first: 0001..0049 (the 0050 candidate is applied by
      // hand below, exactly like the integrator will).
      await migrateBaselineBefore(admin, '0050', schemaName);
      const pool = createPool(scoped, () => {});
      // The current tenant anchor writes the kind 0073 adds, the store joins the
      // account memberships 0079 creates and reads the scope lists 0730 projects.
      await pool.query(await readFile(await migrationFile('0073'), 'utf8'));
      // 0079 guards its membership table with the trigger function 0076 defines.
      await pool.query(await readFile(await migrationFile('0076'), 'utf8'));
      await pool.query(await readFile(await migrationFile('0079'), 'utf8'));
      await applyCurrentIdentityColumns(pool);

      for (const [id, label] of [
        [TENANT, 'Resource Co'],
        [GATE_TENANT, 'Gate Co']
      ] as const) {
        await pool.query(`INSERT INTO identity_tenants (id, name) VALUES ('${id}', '${label}')`);
      }
      await migrateIdentityStoreDependencies(pool, '0049', [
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
          email: `${id}@p01r.example`,
          displayName: id,
          roles: [...roles],
          passwordHash: 'test-hash'
        });
      await mkUser('res-admin', TENANT, ['tenant_admin']);
      await mkUser('res-member', TENANT, ['member']);
      await mkUser('res-apiadmin', TENANT, ['api_admin']);
      await mkUser('res-owner', TENANT, ['member']);
      await mkUser('res-owner2', TENANT, ['member']);
      await mkUser('gate-admin', GATE_TENANT, ['tenant_admin']);
      await mkUser('gate-owner', GATE_TENANT, ['member']);

      // The round-22 seed, applied by hand like the integrator will; 0055
      // (a2a.manage, the P25b closeout code) joins the hand-applied set the
      // same way once it exists as a real migration.
      const client = await admin.connect();
      try {
        await client.query(`SET search_path TO "${schemaName}"`);
        for (const id of ['0050', '0055']) {
          await client.query(await readFile(await migrationFile(id), 'utf8'));
        }
        // The historical baseline accepts only 12-character service-account IDs.
        // Exercise current writers with the forward-compatible 0112 constraint.
        await client.query(`
          ALTER TABLE identity_service_accounts DROP CONSTRAINT identity_service_accounts_id_check;
          ALTER TABLE identity_service_accounts ADD CONSTRAINT identity_service_accounts_id_check
            CHECK (id ~ '^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$'
              OR id ~ '^[A-Za-z0-9]{12}$');
        `);
      } finally {
        client.release();
      }

      // Two authorization instances break the create/judge cycle: the
      // service-account service gates itself through the user-subject
      // instance, while resource judgments run on the service-wired one.
      const directory = new SqlRoleDirectoryStore(postgresEngine(pool, { detached: true }));
      const transactor = new SqlIdentityTransactor(postgresEngine(pool, { detached: true }));
      const audit = new SqlIdentityAuditWriter();
      const base = new IdentityAuthorizationService({
        users,
        directory,
        transactor,
        audit,
        now: () => FIXED_NOW
      });
      const accounts = new ServiceAccountService({
        store: new SqlServiceAccountStore(postgresEngine(pool, { detached: true })),
        authorization: base,
        transactor,
        audit,
        now: () => FIXED_NOW
      });
      const judge = new IdentityAuthorizationService({
        users,
        directory,
        serviceAccounts: accounts.authority,
        transactor,
        audit,
        now: () => FIXED_NOW
      });
      world = { pool, users, directory, judge, accounts };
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

  it('seeds exactly the resource matrix on top of the frozen legacy 107', async () => {
    const { pool } = world!;
    const counts = await pool.query(
      `SELECT (SELECT count(*) FROM identity_permissions) AS permissions,
              (SELECT count(*) FROM identity_role_permissions) AS grants`
    );
    // This rehearsal stops after the hand-applied resource seeds by
    // construction (baseline-before '0050' + 0050/0055 by hand); the 0052
    // widening (+10 grants) is outside its scope and carries its own
    // DO-block assertion in the migration. 0055 adds one permission and two
    // grants (a2a.manage → system_admin/tenant_admin).
    expect(counts.rows[0]).toEqual({ permissions: '54', grants: '131' });
    const byRole = await pool.query<{ role: string; codes: string }>(
      `SELECT r.code AS role, count(*) AS codes
         FROM identity_role_permissions rp
         JOIN identity_roles r ON r.id = rp.role_id
        WHERE rp.permission_id LIKE 'plugin.%' OR rp.permission_id LIKE 'mcp.%'
           OR rp.permission_id LIKE 'a2a.%'
        GROUP BY r.code ORDER BY r.code`
    );
    expect(Object.fromEntries(byRole.rows.map((row) => [row.role, Number(row.codes)]))).toEqual({
      member: 2,
      system_admin: 11,
      tenant_admin: 11
    });
    for (const code of RESOURCE_PERMISSION_CODES) {
      const holders = await pool.query<{ role: string }>(
        `SELECT r.code AS role
           FROM identity_role_permissions rp
           JOIN identity_roles r ON r.id = rp.role_id
          WHERE rp.permission_id = $1
          ORDER BY r.code`,
        [code]
      );
      const expected =
        code === 'plugin.read' || code === 'plugin.invoke'
          ? ['member', 'system_admin', 'tenant_admin']
          : ['system_admin', 'tenant_admin'];
      expect(
        holders.rows.map((row) => row.role),
        code
      ).toEqual(expected);
    }
  });

  it('user subjects: the matrix decides through the real PG directory', async () => {
    const { judge } = world!;
    const ask = (subjectId: string, permission: string) =>
      judge.authorize({ subjectId, scope: { kind: 'tenant', tenantId: TENANT }, permission });
    // tenant_admin holds the whole resource slice; the denial is not_granted
    // (the code exists — the seed proved it), never unknown_permission.
    for (const code of RESOURCE_PERMISSION_CODES) {
      expect(await ask('res-admin', code), `tenant_admin × ${code}`).toEqual({
        allowed: true,
        reason: 'allow'
      });
    }
    // member: the narrow pair only, mcp.* denied.
    expect(await ask('res-member', 'plugin.read')).toEqual({ allowed: true, reason: 'allow' });
    expect(await ask('res-member', 'plugin.invoke')).toEqual({ allowed: true, reason: 'allow' });
    for (const code of RESOURCE_PERMISSION_CODES.filter(
      (code) => code !== 'plugin.read' && code !== 'plugin.invoke'
    )) {
      expect(await ask('res-member', code), `member × ${code}`).toEqual({
        allowed: false,
        reason: 'not_granted'
      });
    }
    // api_admin holds nothing in the resource slice.
    expect(await ask('res-apiadmin', 'plugin.read')).toEqual({
      allowed: false,
      reason: 'not_granted'
    });
  });

  it('service subjects: the account scopes decide, composite tenant+subject reads miss', async () => {
    const { judge, accounts } = world!;
    const created = await accounts.create(ADMIN, {
      tenantId: TENANT,
      name: 'res-judge',
      ownerUserId: 'res-owner',
      scopes: ['mcp.call', 'plugin.read']
    });
    const ask = (tenantId: string, permission: string) =>
      judge.authorize({
        subjectId: created.id,
        subjectKind: 'service',
        scope: { kind: 'tenant', tenantId },
        permission
      });
    expect(await ask(TENANT, 'mcp.call')).toEqual({ allowed: true, reason: 'allow' });
    expect(await ask(TENANT, 'plugin.read')).toEqual({ allowed: true, reason: 'allow' });
    expect(await ask(TENANT, 'plugin.manage')).toEqual({ allowed: false, reason: 'not_granted' });
    expect(await ask(TENANT, 'mcp.list')).toEqual({ allowed: false, reason: 'not_granted' });
    // A colliding id under another tenant's scope reads as unknown.
    expect(await ask('t-elsewhere', 'mcp.call')).toEqual({
      allowed: false,
      reason: 'unknown_subject'
    });
    // Platform scope is structurally unreachable for machine principals.
    expect(
      await judge.authorize({
        subjectId: created.id,
        subjectKind: 'service',
        scope: { kind: 'platform' },
        permission: 'mcp.call'
      })
    ).toEqual({ allowed: false, reason: 'scope_mismatch' });
  });

  it('disabling and re-enabling the account flips the very next decision', async () => {
    const { judge, accounts } = world!;
    const created = await accounts.create(ADMIN, {
      tenantId: TENANT,
      name: 'res-toggle',
      ownerUserId: 'res-owner',
      scopes: ['mcp.call']
    });
    const ask = () =>
      judge.authorize({
        subjectId: created.id,
        subjectKind: 'service',
        scope: { kind: 'tenant', tenantId: TENANT },
        permission: 'mcp.call'
      });
    expect(await ask()).toEqual({ allowed: true, reason: 'allow' });
    const disabled = await accounts.update(ADMIN, created.id, {
      tenantId: TENANT,
      name: 'res-toggle',
      ownerUserId: 'res-owner',
      status: 'disabled',
      scopes: ['mcp.call']
    });
    expect(disabled.status).toBe('disabled');
    expect(await ask()).toEqual({ allowed: false, reason: 'subject_inactive' });
    const reEnabled = await accounts.update(ADMIN, created.id, {
      tenantId: TENANT,
      name: 'res-toggle',
      ownerUserId: 'res-owner',
      status: 'active',
      scopes: ['mcp.call']
    });
    expect(reEnabled.status).toBe('active');
    expect(await ask()).toEqual({ allowed: true, reason: 'allow' });
  });

  it('suspending the owner user flips the next service decision', async () => {
    const { pool, judge, accounts } = world!;
    const created = await accounts.create(ADMIN, {
      tenantId: TENANT,
      name: 'res-owned',
      ownerUserId: 'res-owner2',
      scopes: ['mcp.call']
    });
    await pool.query(`UPDATE identity_users SET status = 'suspended' WHERE id = 'res-owner2'`);
    expect(
      await judge.authorize({
        subjectId: created.id,
        subjectKind: 'service',
        scope: { kind: 'tenant', tenantId: TENANT },
        permission: 'mcp.call'
      })
    ).toEqual({ allowed: false, reason: 'subject_inactive' });
  });

  it('suspending the tenant gates both populations, unknown tenants stay unknown', async () => {
    const { pool, judge, accounts } = world!;
    const created = await accounts.create(
      { tenantId: GATE_TENANT, userId: 'gate-admin' },
      { tenantId: GATE_TENANT, name: 'gate-svc', ownerUserId: 'gate-owner', scopes: ['mcp.call'] }
    );
    await pool.query(
      `UPDATE identity_tenants SET status = 'suspended' WHERE id = '${GATE_TENANT}'`
    );
    expect(
      await judge.authorize({
        subjectId: 'gate-admin',
        scope: { kind: 'tenant', tenantId: GATE_TENANT },
        permission: 'plugin.manage'
      })
    ).toEqual({ allowed: false, reason: 'tenant_suspended' });
    expect(
      await judge.authorize({
        subjectId: created.id,
        subjectKind: 'service',
        scope: { kind: 'tenant', tenantId: GATE_TENANT },
        permission: 'mcp.call'
      })
    ).toEqual({ allowed: false, reason: 'tenant_suspended' });
  });

  it('an unwired service-account dependency throws, never answers', async () => {
    const { pool, users, directory } = world!;
    const unwired = new IdentityAuthorizationService({
      users,
      directory,
      transactor: new SqlIdentityTransactor(postgresEngine(pool, { detached: true })),
      audit: new SqlIdentityAuditWriter(),
      now: () => FIXED_NOW
    });
    await expect(
      unwired.authorize({
        subjectId: 'anyone',
        subjectKind: 'service',
        scope: { kind: 'tenant', tenantId: TENANT },
        permission: 'mcp.call'
      })
    ).rejects.toBeInstanceOf(AuthorizationUnavailableError);
  });
});
