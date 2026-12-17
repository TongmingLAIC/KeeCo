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
  IdentityAuthorizationService,
  IdentityService,
  InMemoryIdentityStore,
  SqlIdentityAuditWriter,
  SqlIdentityTransactor,
  SqlRoleDirectoryStore
} from '@keeco/identity';
import {
  applyCurrentIdentityColumns,
  migrateBaselineBefore,
  migrationFile
} from './helpers/migration-baseline.js';
import { mirrorDirectorySubjects } from './helpers/directory-subjects.js';

/**
 * Round 23 directory-sync PostgreSQL rehearsal — WRITTEN by the coding
 * session, EXECUTED ONLY BY ROOT against an exclusive test database.
 *
 * Coding sessions never run this file: it is skipped unless
 * .local/test-database.yaml exists, and that file only root provides. The
 * suite applies the real migrations/ baseline 0001..0050, then the round-23
 * directory subject backfill (migration 0051 —
 * the future migrations/0051) by hand exactly like the integrator will, and
 * drives the real stacks: SqlIdentityStore.createUser (the provisioning path
 * that now maintains the tenant anchor and the bindings in its own
 * transaction), the governance replaceUserRoles, and the directory-backed
 * authorization service. The last test rehearses the app-test injection
 * topology end to end through tests/helpers/directory-subjects.ts.
 *
 * Everything lives in a throwaway p01s_<hex> schema created for this run
 * and dropped afterwards: no shared schema, no public, no TRUNCATE, no
 * migrations ledger outside the exclusive schema.
 */

const DATABASE = resolve('.local/test-database.yaml');
const describePg = existsSync(DATABASE) ? describe : describe.skip;

const TENANT = 't-sync';
const FIXED_NOW = new Date('2026-09-20T00:00:00Z');

async function candidateSql(): Promise<string> {
  return readFile(await migrationFile('0051'), 'utf8');
}

interface World {
  pool: Pool;
  scoped: DatabaseConfig;
  users: HistoricalIdentityStore;
  directory: SqlRoleDirectoryStore;
  judge: IdentityAuthorizationService;
}

describePg('round 23 directory-sync PostgreSQL rehearsal', () => {
  let schemaName = '';
  let admin: Pool | null = null;
  let world: World | null = null;

  beforeAll(async () => {
    const fileConfig = await loadConfig(DATABASE);
    if (!fileConfig.database) throw new Error('Integration database is not configured');
    schemaName = `p01s_${randomBytes(5).toString('hex')}`;
    const scoped: DatabaseConfig = {
      ...fileConfig.database,
      schema: schemaName,
      maxConnections: 8
    };
    admin = createPool({ ...scoped, maxConnections: 2 }, () => {});
    try {
      // Real baseline first: 0001..0050 (the 0051 candidate is applied by
      // hand below, exactly like the integrator will).
      await migrateBaselineBefore(admin, '0051', schemaName);
      const pool = createPool(scoped, () => {});
      // The current tenant anchor writes the kind 0073 adds, and the store
      // joins the account memberships 0079 creates.
      await pool.query(await readFile(await migrationFile('0073'), 'utf8'));
      // 0079 guards its membership table with the trigger function 0076 defines.
      await pool.query(await readFile(await migrationFile('0076'), 'utf8'));
      await pool.query(await readFile(await migrationFile('0079'), 'utf8'));
      await applyCurrentIdentityColumns(pool);
      const users = new HistoricalIdentityStore(pool);
      const directory = new SqlRoleDirectoryStore(postgresEngine(pool, { detached: true }));
      const judge = new IdentityAuthorizationService({
        users,
        directory,
        transactor: new SqlIdentityTransactor(postgresEngine(pool, { detached: true })),
        audit: new SqlIdentityAuditWriter(),
        now: () => FIXED_NOW
      });
      world = { pool, scoped, users, directory, judge };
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

  it('createUser in a brand-new tenant authorizes on the first call', async () => {
    const { pool, users, directory, judge } = world!;
    await users.createUser({
      id: 'sync-admin',
      tenantId: TENANT,
      email: 'sync-admin@p01s.example',
      displayName: 'sync-admin',
      roles: ['tenant_admin'],
      passwordHash: 'test-hash'
    });
    // The anchor landed in the same transaction — no lazy seeding exists.
    expect(await directory.getTenantStatus(TENANT)).toBe('active');
    expect(
      await judge.authorize({
        subjectId: 'sync-admin',
        scope: { kind: 'tenant', tenantId: TENANT },
        permission: 'model.manage'
      })
    ).toEqual({ allowed: true, reason: 'allow' });
    // Bindings exist and the projection equals them: a rewrite is a no-op.
    const row = (
      await pool.query<{ projected: string; bound: string }>(
        `SELECT u.roles::text AS projected,
                COALESCE((SELECT jsonb_agg(r.code ORDER BY r.code)
                            FROM identity_user_roles ur
                            JOIN identity_roles r ON r.id = ur.role_id
                           WHERE ur.user_id = u.id), '[]'::jsonb)::text AS bound
           FROM identity_users u WHERE u.id = 'sync-admin'`
      )
    ).rows[0]!;
    expect(JSON.parse(row.bound)).toEqual(['tenant_admin']);
    expect(JSON.parse(row.projected)).toEqual(JSON.parse(row.bound));
  });

  it('a member of the same fresh tenant is denied not_granted, not unknown_tenant', async () => {
    const { users, judge } = world!;
    await users.createUser({
      id: 'sync-member',
      tenantId: TENANT,
      email: 'sync-member@p01s.example',
      displayName: 'sync-member',
      roles: ['member'],
      passwordHash: 'test-hash'
    });
    expect(
      await judge.authorize({
        subjectId: 'sync-member',
        scope: { kind: 'tenant', tenantId: TENANT },
        permission: 'model.manage'
      })
    ).toEqual({ allowed: false, reason: 'not_granted' });
  });

  it('a suspended anchor survives createUser — ON CONFLICT DO NOTHING never flips it back', async () => {
    const { pool, users, directory, judge } = world!;
    await pool.query(
      `INSERT INTO identity_tenants (id, name, status) VALUES ('t-susp', 't-susp', 'suspended')`
    );
    await users.createUser({
      id: 'susp-admin',
      tenantId: 't-susp',
      email: 'susp-admin@p01s.example',
      displayName: 'susp-admin',
      roles: ['tenant_admin'],
      passwordHash: 'test-hash'
    });
    expect(await directory.getTenantStatus('t-susp')).toBe('suspended');
    expect(
      await judge.authorize({
        subjectId: 'susp-admin',
        scope: { kind: 'tenant', tenantId: 't-susp' },
        permission: 'model.manage'
      })
    ).toEqual({ allowed: false, reason: 'tenant_suspended' });
  });

  it('platform users never get a tenant row and judge through the platform anchor', async () => {
    const { pool, users, judge } = world!;
    await users.createUser({
      id: 'sync-sys',
      tenantId: '',
      email: 'sync-sys@p01s.example',
      displayName: 'sync-sys',
      roles: ['system_admin'],
      passwordHash: 'test-hash'
    });
    const anchored = await pool.query<{ count: string }>(
      `SELECT count(*) AS count FROM identity_tenants WHERE id = ''`
    );
    expect(anchored.rows[0]!.count).toBe('0');
    expect(
      await judge.authorize({
        subjectId: 'sync-sys',
        scope: { kind: 'platform' },
        permission: 'model.manage'
      })
    ).toEqual({ allowed: true, reason: 'allow' });
  });

  it('a directory revocation is not resurrected by later provisioning', async () => {
    const { users, judge } = world!;
    for (const [id, roles] of [
      ['sync-root', ['tenant_admin']],
      ['sync-victim', ['tenant_admin']]
    ] as const) {
      await users.createUser({
        id,
        tenantId: TENANT,
        email: `${id}@p01s.example`,
        displayName: id,
        roles: [...roles],
        passwordHash: 'test-hash'
      });
    }
    const ask = () =>
      judge.authorize({
        subjectId: 'sync-victim',
        scope: { kind: 'tenant', tenantId: TENANT },
        permission: 'model.manage'
      });
    expect(await ask()).toEqual({ allowed: true, reason: 'allow' });
    // Governance revocation: delete + insert + projection rewrite in one
    // caller transaction — the authority direction.
    await judge.replaceUserRoles({
      actor: { userId: 'sync-root', tenantId: TENANT },
      tenantId: TENANT,
      userId: 'sync-victim',
      roles: ['member']
    });
    expect(await ask()).toEqual({ allowed: false, reason: 'not_granted' });
    // A later provisioning create in the same tenant maintains only its own
    // row; the revocation holds.
    await users.createUser({
      id: 'sync-newcomer',
      tenantId: TENANT,
      email: 'sync-newcomer@p01s.example',
      displayName: 'sync-newcomer',
      roles: ['tenant_admin'],
      passwordHash: 'test-hash'
    });
    expect(await ask()).toEqual({ allowed: false, reason: 'not_granted' });
    const victim = await users.getUser('sync-victim');
    expect(victim?.roles).toEqual(['member']);
  });

  it('account suspension gates the next decision', async () => {
    const { users, judge } = world!;
    await users.createUser({
      id: 'suspend-me',
      tenantId: TENANT,
      email: 'suspend-me@p01s.example',
      displayName: 'suspend-me',
      roles: ['tenant_admin'],
      passwordHash: 'test-hash'
    });
    const ask = () =>
      judge.authorize({
        subjectId: 'suspend-me',
        scope: { kind: 'tenant', tenantId: TENANT },
        permission: 'model.manage'
      });
    expect(await ask()).toEqual({ allowed: true, reason: 'allow' });
    await users.setUserStatus('suspend-me', 'suspended', FIXED_NOW.toISOString());
    expect(await ask()).toEqual({ allowed: false, reason: 'subject_inactive' });
  });

  it('projection-only residue: the backfill candidate converges it, idempotently', async () => {
    const { pool, judge } = world!;
    // Pre-sync writes: projection jsonb only, no bindings, no tenant anchor
    // (what the preMigrationProjectionWrites fallback / raw fixture SQL /
    // pre-round-23 legacy import produced between 0040 and 0051).
    await pool.query(
      `INSERT INTO identity_users
         (id, tenant_id, email, display_name, status, roles, password_hash,
          password_change_required, created_at, updated_at)
       VALUES
         ('drift-admin', 't-drift', 'drift-admin@p01s.example', 'drift-admin', 'active',
          '["tenant_admin","not_a_role"]', 'raw', false, now(), now()),
         ('drift-legacy', 't-drift', 'drift-legacy@p01s.example', 'drift-legacy', 'active',
          '["employee"]', 'raw', false, now(), now())`
    );
    // The failure mode this round removes: unknown_tenant (no anchor), and
    // even with an anchor it would be a projection-only not_granted.
    expect(
      await judge.authorize({
        subjectId: 'drift-admin',
        scope: { kind: 'tenant', tenantId: 't-drift' },
        permission: 'model.manage'
      })
    ).toEqual({ allowed: false, reason: 'unknown_tenant' });
    // Apply the candidate by hand, exactly like the integrator will — twice,
    // proving idempotency.
    const sql = await candidateSql();
    for (let i = 0; i < 2; i += 1) {
      const client = await admin!.connect();
      try {
        await client.query(`SET search_path TO "${schemaName}"`);
        await client.query(sql);
      } finally {
        client.release();
      }
    }
    // Bindings materialized from the projection: known code bound, the
    // unknown 'not_a_role' skipped, 'employee' canonicalized onto 'member'.
    expect(
      await judge.authorize({
        subjectId: 'drift-admin',
        scope: { kind: 'tenant', tenantId: 't-drift' },
        permission: 'model.manage'
      })
    ).toEqual({ allowed: true, reason: 'allow' });
    expect(
      await judge.authorize({
        subjectId: 'drift-legacy',
        scope: { kind: 'tenant', tenantId: 't-drift' },
        permission: 'workflow.author'
      })
    ).toEqual({ allowed: true, reason: 'allow' });
    const bound = await pool.query<{ user_id: string; codes: string }>(
      `SELECT ur.user_id, jsonb_agg(r.code ORDER BY r.code)::text AS codes
         FROM identity_user_roles ur
         JOIN identity_roles r ON r.id = ur.role_id
        WHERE ur.user_id LIKE 'drift-%'
        GROUP BY ur.user_id`
    );
    expect(
      Object.fromEntries(bound.rows.map((row) => [row.user_id, JSON.parse(row.codes)]))
    ).toEqual({
      'drift-admin': ['tenant_admin'],
      'drift-legacy': ['member']
    });
    // The skipped unknown code stays reported, never granted.
    const drift = await pool.query<{ count: string }>(
      `SELECT count(*) AS count FROM identity_role_projection_reconciliation
        WHERE user_id IN ('drift-admin', 'drift-legacy')`
    );
    expect(drift.rows[0]!.count).toBe('2');
  });

  it('end to end: mirrorDirectorySubjects supplies the directory facts for an injected memory identity', async () => {
    // The app-test topology: buildApp's authentication plane gets the memory
    // service, its authorization plane reads this database. The helper
    // mirrors the memory users so the PG directory can judge them.
    const memoryStore = new InMemoryIdentityStore({ provisionTenantAnchors: true });
    const identity = new IdentityService({
      store: memoryStore,
      tenantId: 't-mirror'
    });
    await identity.createUser({
      email: 'mirror-admin@example.com',
      displayName: 'Mirror Admin',
      password: 'mirror-admin-password-1',
      roles: ['tenant_admin']
    });
    await identity.createUser({
      email: 'mirror-member@example.com',
      displayName: 'Mirror Member',
      password: 'mirror-member-password-1'
    });
    await mirrorDirectorySubjects(world!.scoped, memoryStore, 't-mirror');
    const { judge } = world!;
    const mirrored = await memoryStore.listUsers('t-mirror');
    const byEmail = new Map(mirrored.map((user) => [user.email, user.id]));
    const adminId = byEmail.get('mirror-admin@example.com')!;
    const memberId = byEmail.get('mirror-member@example.com')!;
    expect(
      await judge.authorize({
        subjectId: adminId,
        scope: { kind: 'tenant', tenantId: 't-mirror' },
        permission: 'model.manage'
      })
    ).toEqual({ allowed: true, reason: 'allow' });
    expect(
      await judge.authorize({
        subjectId: memberId,
        scope: { kind: 'tenant', tenantId: 't-mirror' },
        permission: 'model.manage'
      })
    ).toEqual({ allowed: false, reason: 'not_granted' });
  });
});
