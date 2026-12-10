import { dropTestSchema } from './helpers/bounded-test-database.js';
import { randomBytes } from 'node:crypto';
import { existsSync } from 'node:fs';
import { resolve } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { loadConfig } from '@keeco/config';
import { newEntityId } from '@keeco/ids';
import { createPool, migrate, postgresEngine } from '@keeco/storage';
import { IdentityExitFacts } from '@keeco/identity';

type Pool = ReturnType<typeof createPool>;

/**
 * Cloud twin of the SQLite exit-policy facts (EC-05c/EC-08): A01's cloud
 * CloudExitFacts composition consumes `IdentityExitFacts.tenantExitPolicy`
 * for the governance half. PG-backed, sources only — never executed during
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
  const schema = `identity_exit_facts_${randomBytes(8).toString('hex')}`;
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
    `INSERT INTO identity_tenants (id, name, kind, status) VALUES ($1, 'exit-facts-test', $2, $3)`,
    [tenantId, kind, status]
  );
}

async function seedUser(pool: Pool, userId: string, tenantId: string): Promise<void> {
  await pool.query(
    `INSERT INTO identity_users
       (id, tenant_id, email, display_name, status, roles, password_hash,
        created_at, updated_at)
     VALUES ($1, $2, $3, 'seed', 'active', '[]'::jsonb, '', now(), now())`,
    [userId, tenantId, `${userId}@exit-facts.test`]
  );
}

async function seedAccount(
  pool: Pool,
  accountId: string,
  status: 'active' | 'disabled' = 'active'
): Promise<void> {
  await pool.query(`INSERT INTO identity_accounts (id, status) VALUES ($1, $2)`, [
    accountId,
    status
  ]);
}

async function seedMembership(
  pool: Pool,
  userId: string,
  accountId: string,
  tenantId: string,
  status: 'linked' | 'left' = 'linked'
): Promise<void> {
  // `0079` enforces the biconditional (status='left') = (left_at IS NOT NULL):
  // a left membership without its departure timestamp is refused by the
  // database itself, so the fixture must carry the fact it is modelling
  // (T′ C6). The shape decision stays the product's: the fixture never
  // relaxes the constraint or the assertion.
  await pool.query(
    `INSERT INTO identity_account_memberships (user_id, account_id, tenant_id, status, left_at)
     VALUES ($1, $2, $3, $4, CASE WHEN $4 = 'left' THEN now() ELSE NULL END)`,
    [userId, accountId, tenantId, status]
  );
}

describePg('data: identity exit facts cloud twin (PG)', () => {
  it('derives governance from tenant kind on the PG authority (personal=none, full facts shape)', async () => {
    const { pool } = await world();
    const tenantId = 't_exit_personal';
    await seedTenant(pool, tenantId, 'personal');
    await seedUser(pool, 'u_one', tenantId);
    await seedUser(pool, 'u_two', tenantId);
    // identity_accounts enforces lowercase UUID v7 on INSERT (0253 trigger);
    // only the account IDs are constrained, so the fixture generates real ones
    // and carries them into the membership rows and the assertion (T1259 I08).
    const acctOne = newEntityId();
    const acctTwo = newEntityId();
    await seedAccount(pool, acctOne);
    await seedAccount(pool, acctTwo);
    await seedMembership(pool, 'u_one', acctOne, tenantId);
    await seedMembership(pool, 'u_two', acctTwo, tenantId);

    const facts = await new IdentityExitFacts(postgresEngine(pool)).tenantExitPolicy(tenantId);
    expect(facts).toMatchObject({
      tenantId,
      tenantKind: 'personal',
      governance: 'none',
      tenantStatus: 'active',
      accountsActive: true
    });
    // SELECT DISTINCT carries no ORDER BY guarantee — compare as a set.
    expect([...(facts?.accountIds ?? [])].sort()).toEqual([acctOne, acctTwo].sort());
  });

  it('coerces every non-personal kind to restricted (organization and team fail-closed)', async () => {
    const { pool } = await world();
    await seedTenant(pool, 't_exit_org', 'organization');
    await seedTenant(pool, 't_exit_team', 'team');

    const org = await new IdentityExitFacts(postgresEngine(pool)).tenantExitPolicy('t_exit_org');
    expect(org?.tenantKind).toBe('organization');
    expect(org?.governance).toBe('restricted');

    // team is not an exit-policy kind: the twin must fail closed exactly like
    // the SQLite decision table (non-personal → organization/restricted),
    // never widen governance for a kind it cannot classify.
    const team = await new IdentityExitFacts(postgresEngine(pool)).tenantExitPolicy('t_exit_team');
    expect(team?.tenantKind).toBe('organization');
    expect(team?.governance).toBe('restricted');

    // zero linked memberships: accountsActive is vacuously true (an empty
    // account set is "no inactive account", not "accounts inactive").
    expect(team?.accountIds).toEqual([]);
    expect(team?.accountsActive).toBe(true);
  });

  it('returns null for an unknown tenant so the exit plan blocks instead of guessing', async () => {
    const { pool } = await world();
    const facts = await new IdentityExitFacts(postgresEngine(pool)).tenantExitPolicy(
      't_never_seeded'
    );
    expect(facts).toBeNull();
  });

  it('reports linked accounts only and flips accountsActive on a disabled linked account', async () => {
    const { pool } = await world();
    const tenantId = 't_exit_mixed';
    await seedTenant(pool, tenantId, 'organization');
    await seedUser(pool, 'u_keep', tenantId);
    await seedUser(pool, 'u_drop', tenantId);
    await seedUser(pool, 'u_left', tenantId);
    const acctKeep = newEntityId();
    const acctDisabled = newEntityId();
    const acctLeft = newEntityId();
    await seedAccount(pool, acctKeep);
    await seedAccount(pool, acctDisabled, 'disabled');
    await seedAccount(pool, acctLeft);
    await seedMembership(pool, 'u_keep', acctKeep, tenantId);
    await seedMembership(pool, 'u_drop', acctDisabled, tenantId);
    await seedMembership(pool, 'u_left', acctLeft, tenantId, 'left');

    const facts = await new IdentityExitFacts(postgresEngine(pool)).tenantExitPolicy(tenantId);
    expect([...(facts?.accountIds ?? [])].sort()).toEqual([acctDisabled, acctKeep].sort());
    expect(facts?.accountsActive).toBe(false);
    expect(facts?.governance).toBe('restricted');
  });

  it('keeps governance derived from kind regardless of tenant status (suspended personal still none)', async () => {
    const { pool } = await world();
    const tenantId = 't_exit_suspended';
    await seedTenant(pool, tenantId, 'personal', 'suspended');

    const facts = await new IdentityExitFacts(postgresEngine(pool)).tenantExitPolicy(tenantId);
    // Status is reported verbatim; governance never depends on it — the
    // caller decides what a suspended tenant may do, identity only classifies.
    expect(facts?.governance).toBe('none');
    expect(facts?.tenantStatus).toBe('suspended');
  });
});
