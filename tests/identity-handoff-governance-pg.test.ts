import { dropTestSchema } from './helpers/bounded-test-database.js';
import { newEntityId } from '@keeco/ids';
import { randomBytes } from 'node:crypto';
import { existsSync } from 'node:fs';
import { resolve } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { loadConfig } from '@keeco/config';
import { createPool, migrate, postgresEngine } from '@keeco/storage';
import { SqlHandoffGovernance } from '@keeco/identity';

type Pool = ReturnType<typeof createPool>;

/**
 * Cloud twin of the SQLite handoff-activation governance gate (A01 §10 gap:
 * 云端激活现在无治理门). PG-backed, sources only — never executed during
 * development; runs in A05's isolated verification against a throwaway schema
 * (the shared `keeco` schema is never touched). Skips silently without
 * `.local/test-database.yaml`, like every *.pg.test.ts in this repo.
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
  const schema = `identity_handoff_gov_${randomBytes(8).toString('hex')}`;
  const pool = createPool({ ...config.database, schema }, () => {});
  cleanup.push(async () => {
    try {
      await dropTestSchema(pool, schema);
    } finally {
      await pool.end();
    }
  });
  await migrate(pool, resolve('migrations'), schema);
  return { pool, schema };
}

async function seedTenant(
  pool: Pool,
  tenantId: string,
  kind: 'personal' | 'organization' | 'team',
  status: 'active' | 'suspended' = 'active'
): Promise<void> {
  await pool.query(
    `INSERT INTO identity_tenants (id, name, kind, status) VALUES ($1, 'gov-test', $2, $3)`,
    [tenantId, kind, status]
  );
}

async function seedAudit(pool: Pool, tenantId: string, rows: number): Promise<void> {
  for (let i = 0; i < rows; i += 1) {
    await pool.query(
      `INSERT INTO identity_audit_log (tenant_id, actor_user_id, action, resource_type, resource_id, created_at)
       VALUES ($1, '', 'gov.seed', 'test', $2, now())`,
      [tenantId, `${tenantId}:${i}`]
    );
  }
}

const input = (tenantId: string) => ({
  tenantId,
  resourceKind: 'session',
  resourceId: 'res-1',
  target: { nodeId: 'node-b', epoch: 1 },
  manifest: { governance: { policyRevision: 1, source: 'identity' } }
});

describePg('data: identity handoff governance cloud twin (PG)', () => {
  it('allows activation only for proven active personal tenants and reports the audit revision (PostgreSQL)', async () => {
    const { pool } = await world();
    const governance = new SqlHandoffGovernance(postgresEngine(pool));
    const tenantId = newEntityId();
    await seedTenant(pool, tenantId, 'personal');
    await seedAudit(pool, tenantId, 3);
    // Before any audit rows a personal tenant is allowed at revision 0.
    const freshTenant = newEntityId();
    await seedTenant(pool, freshTenant, 'personal');
    await expect(governance.verify(input(freshTenant))).resolves.toMatchObject({
      allowed: true,
      policyRevision: 0
    });
    await expect(governance.verify(input(tenantId))).resolves.toMatchObject({
      allowed: true,
      policyRevision: 3
    });
  });

  it('denies organization, team, non-active and unknown tenants fail-closed (PostgreSQL)', async () => {
    const { pool } = await world();
    const governance = new SqlHandoffGovernance(postgresEngine(pool));
    const org = newEntityId();
    await seedTenant(pool, org, 'organization');
    await seedAudit(pool, org, 2);
    await expect(governance.verify(input(org))).resolves.toMatchObject({
      allowed: false,
      reason: 'enterprise_authority',
      policyRevision: 2
    });
    // 'team' is a live kind (migration 0083) — not a proven personal tenant.
    const team = newEntityId();
    await seedTenant(pool, team, 'team');
    await expect(governance.verify(input(team))).resolves.toMatchObject({
      allowed: false,
      reason: 'tenant_kind_not_governed'
    });
    // PG statuses are the active/suspended pair (0061 CHECK); the twin is
    // written as "only 'active' allows" so any future widening stays closed.
    const suspended = newEntityId();
    await seedTenant(pool, suspended, 'personal', 'suspended');
    await expect(governance.verify(input(suspended))).resolves.toMatchObject({
      allowed: false,
      reason: 'tenant_suspended'
    });
    await expect(governance.verify(input(newEntityId()))).resolves.toMatchObject({
      allowed: false,
      reason: 'unknown_tenant',
      policyRevision: 0
    });
  });

  it('re-verifies live facts at every activation — a suspended or audited tenant changes verdict with no cache (PostgreSQL)', async () => {
    const { pool } = await world();
    const governance = new SqlHandoffGovernance(postgresEngine(pool));
    const tenantId = newEntityId();
    await seedTenant(pool, tenantId, 'personal');
    await expect(governance.verify(input(tenantId))).resolves.toMatchObject({
      allowed: true,
      policyRevision: 0
    });
    await seedAudit(pool, tenantId, 1);
    await expect(governance.verify(input(tenantId))).resolves.toMatchObject({
      allowed: true,
      policyRevision: 1
    });
    await pool.query(`UPDATE identity_tenants SET status='suspended' WHERE id=$1`, [tenantId]);
    await expect(governance.verify(input(tenantId))).resolves.toMatchObject({
      allowed: false,
      reason: 'tenant_suspended',
      policyRevision: 1
    });
  });
});
