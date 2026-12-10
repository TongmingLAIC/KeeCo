import { migrateTestSchema } from './helpers/bounded-test-database.js';
import { randomBytes } from 'node:crypto';
import { existsSync } from 'node:fs';
import { resolve } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import type { Pool } from 'pg';
import { loadConfig } from '@keeco/config';
import { createPool, postgresEngine } from '@keeco/storage';
import { SqlIdentityStore } from '@keeco/identity';
import { migrateTestSchema } from './helpers/bounded-test-database.js';

/**
 * Tenant kind fractal (target design D7, migration 0073) against real
 * PostgreSQL: the kind column defaults to 'organization' for the
 * provisioning anchor upsert, accepts 'personal' only when written
 * explicitly (the D8 registration path's shape), rejects unknown kinds at
 * the database boundary, and the anchor upsert must never overwrite an
 * explicit kind (ON CONFLICT DO NOTHING).
 */

const databaseConfig = resolve('.local/test-database.yaml');
const describePg = existsSync(databaseConfig) ? describe : describe.skip;

const cleanup: (() => Promise<unknown>)[] = [];
afterEach(async () => {
  for (const close of cleanup.splice(0).reverse()) await close();
});

async function makePool(): Promise<Pool> {
  const fileConfig = await loadConfig(databaseConfig);
  if (!fileConfig.database) throw new Error('Integration database is not configured');
  const pool = createPool(fileConfig.database, () => {});
  cleanup.push(() => pool.end());
  await migrateTestSchema(pool, fileConfig.database.schema);
  return pool;
}

async function tenantKind(pool: Pool, tenantId: string): Promise<string | null> {
  const result = await pool.query<{ kind: string }>(
    'SELECT kind FROM identity_tenants WHERE id = $1',
    [tenantId]
  );
  return result.rows[0]?.kind ?? null;
}

describePg('tenant kind fractal (0073, PostgreSQL)', () => {
  it('defaults the provisioning anchor upsert to organization', async () => {
    const pool = await makePool();
    const runId = randomBytes(4).toString('hex');
    const tenantId = `tnt_it_org_${runId}`;
    const users = new SqlIdentityStore(postgresEngine(pool, { detached: true }));

    await users.createUser({
      id: `usr_it_${runId}`,
      tenantId,
      email: `it-${runId}@tenant-kind.example`,
      displayName: 'it',
      roles: [],
      passwordHash: 'test-hash'
    });

    expect(await tenantKind(pool, tenantId)).toBe('organization');
  });

  it('never lets the anchor upsert overwrite an explicit personal kind', async () => {
    const pool = await makePool();
    const runId = randomBytes(4).toString('hex');
    const tenantId = `tnt_it_personal_${runId}`;
    const users = new SqlIdentityStore(postgresEngine(pool, { detached: true }));

    // The D8 registration path writes the personal anchor explicitly.
    await pool.query(`INSERT INTO identity_tenants (id, name, kind) VALUES ($1, $1, 'personal')`, [
      tenantId
    ]);
    await users.createUser({
      id: `usr_it_${runId}`,
      tenantId,
      email: `it-${runId}@tenant-kind.example`,
      displayName: 'it',
      roles: [],
      passwordHash: 'test-hash'
    });

    expect(await tenantKind(pool, tenantId)).toBe('personal');
  });

  it('rejects unknown kinds at the database boundary', async () => {
    const pool = await makePool();
    const runId = randomBytes(4).toString('hex');
    await expect(
      pool.query(`INSERT INTO identity_tenants (id, name, kind) VALUES ($1, $1, 'bogus')`, [
        `tnt_it_bogus_${runId}`
      ])
    ).rejects.toMatchObject({ code: '23514' });
  });
});
