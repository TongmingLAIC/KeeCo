import { randomBytes } from 'node:crypto';
import { existsSync } from 'node:fs';
import { resolve } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { Pool } from 'pg';
import { loadConfig, type DatabaseConfig } from '@keeco/config';
import { createPool } from '@keeco/storage';
import { restoreLegacyPasswordHashes } from '@keeco/identity';
import { migrateTestSchema } from './helpers/bounded-test-database.js';

/**
 * Legacy password-hash restore rehearsal — WRITTEN by the coding session,
 * EXECUTED ONLY BY ROOT against an exclusive test database.
 *
 * Everything lives in throwaway schemas created for this run and dropped
 * afterwards: the migrated baseline (pwd_res_<hex>) and a fake legacy source
 * (pwd_src_<hex>). No shared schema, no co-tenant old-database tables, no
 * public, no TRUNCATE.
 */

const DATABASE = resolve('.local/test-database.yaml');
const describePg = existsSync(DATABASE) ? describe : describe.skip;

const TENANT = 't-pwd-legacy';
const HASH_A = 'a'.repeat(64);
const HASH_B = 'b'.repeat(64);
const HASH_E = 'c'.repeat(64);
const THROWAWAY = 'f'.repeat(64);
// Valid PBKDF2 record (salt 16B, key 32B, 600k iterations): a user who
// already logged in through the legacy verifier and transparently upgraded.
const UPGRADED =
  '$pbkdf2-sha256$600000$AAECAwQFBgcICQoLDA0ODw$AoJv21PfwzN7jCmaEmbOk0_mPB3YUv2NLenvm26jaCw';

describePg('legacy password restore rehearsal (PostgreSQL)', () => {
  let schemaName = '';
  let sourceSchema = '';
  let admin: Pool;
  let setup: Pool;
  let pool: Pool;

  beforeAll(async () => {
    const fileConfig = await loadConfig(DATABASE);
    if (!fileConfig.database) throw new Error('Integration database is not configured');
    schemaName = `pwd_res_${randomBytes(5).toString('hex')}`;
    sourceSchema = `pwd_src_${randomBytes(5).toString('hex')}`;
    const scoped: DatabaseConfig = {
      ...fileConfig.database,
      schema: schemaName,
      maxConnections: 8
    };
    setup = createPool({ ...scoped, maxConnections: 2 }, () => {});
    admin = createPool({ ...fileConfig.database, maxConnections: 2 }, () => {});
    await admin.query(`CREATE SCHEMA ${sourceSchema}`);
    await migrateTestSchema(setup, schemaName);
    pool = createPool(scoped, () => {});

    // Identity world: five forced-reset mapped rows covering every outcome —
    // already restored, restore candidate, invalid legacy hash, missing legacy
    // row, and already upgraded to PBKDF2 by a first successful login.
    await pool.query(
      `INSERT INTO identity_users
         (id, tenant_id, email, display_name, status, roles, password_hash, password_change_required, created_at, updated_at)
       VALUES
         ('usr_kept', $1, 'kept@example.com', 'Kept', 'active', '[]', $2, false, now(), now()),
         ('usr_fix',  $1, 'fix@example.com',  'Fix',  'active', '[]', $3, true,  now(), now()),
         ('usr_bad',  $1, 'bad@example.com',  'Bad',  'active', '[]', $3, true,  now(), now()),
         ('usr_gone', $1, 'gone@example.com', 'Gone', 'active', '[]', $3, true,  now(), now()),
         ('usr_upg',  $1, 'upg@example.com',  'Upg',  'active', '[]', $4, false, now(), now())`,
      [TENANT, HASH_A, THROWAWAY, UPGRADED]
    );
    await pool.query(
      `INSERT INTO identity_migration_map
         (legacy_user_id, identity_user_id, email, action, reason)
       VALUES
         ('leg_a', 'usr_kept', 'kept@example.com', 'migrated', 'legacy hash format; forced password reset'),
         ('leg_b', 'usr_fix',  'fix@example.com',  'migrated', 'legacy hash format; forced password reset'),
         ('leg_c', 'usr_bad',  'bad@example.com',  'migrated', 'legacy hash format; forced password reset'),
         ('leg_d', 'usr_gone', 'gone@example.com', 'migrated', 'legacy hash format; forced password reset'),
         ('leg_e', 'usr_upg',  'upg@example.com',  'migrated', 'legacy hash format; forced password reset')`
    );

    // Legacy source: leg_a/leg_b/leg_e carry real 64-hex hashes, leg_c is
    // malformed, leg_d does not exist at all. Nothing is invented for the
    // missing rows.
    await admin.query(
      `CREATE TABLE ${sourceSchema}.users (id text PRIMARY KEY, email text, password_hash text)`
    );
    await admin.query(
      `INSERT INTO ${sourceSchema}.users (id, email, password_hash) VALUES
         ('leg_a', 'kept@example.com', $1),
         ('leg_b', 'fix@example.com',  $2),
         ('leg_c', 'bad@example.com',  'not-a-hash'),
         ('leg_e', 'upg@example.com',  $3)`,
      [HASH_A, HASH_B, HASH_E]
    );
  }, 120_000);

  afterAll(async () => {
    await admin?.query(`DROP SCHEMA IF EXISTS ${sourceSchema} CASCADE`).catch(() => {});
    await admin?.query(`DROP SCHEMA IF EXISTS ${schemaName} CASCADE`).catch(() => {});
    await pool?.end().catch(() => {});
    await setup?.end().catch(() => {});
    await admin?.end().catch(() => {});
  });

  it('dry-runs the repair and writes nothing', async () => {
    const report = await restoreLegacyPasswordHashes(pool, { sourceSchema });
    expect(report.apply).toBe(false);
    expect(report.sourceSchema).toBe(sourceSchema);
    expect(report.seedAnchor).toMatch(/^[0-9a-f]{64}$/);
    expect(report.scanned).toBe(5);
    expect(report.restored).toBe(1); // usr_fix would be restored
    expect(report.alreadyRestored).toBe(1); // usr_kept matches the legacy hash
    expect(report.alreadyUpgraded).toBe(1); // usr_upg holds a PBKDF2 record
    expect(report.skippedInvalidLegacyHash).toBe(1); // leg_c
    expect(report.skippedMissingLegacyRow).toBe(1); // leg_d
    expect(report.rows.map((row) => row.outcome).sort()).toEqual([
      'already-restored',
      'already-upgraded',
      'skipped-invalid-legacy-hash',
      'skipped-missing-legacy-row',
      'would-restore'
    ]);
    // Dry-run promise: nothing changed.
    const fix = await pool.query<{ password_hash: string }>(
      `SELECT password_hash FROM identity_users WHERE id = 'usr_fix'`
    );
    expect(fix.rows[0]!.password_hash).toBe(THROWAWAY);
  });

  it('applies the repair idempotently inside one transaction', async () => {
    const applied = await restoreLegacyPasswordHashes(pool, { sourceSchema, apply: true });
    expect(applied.restored).toBe(1);
    expect(applied.rows.find((row) => row.identityUserId === 'usr_fix')?.outcome).toBe('restored');

    const rows = (
      await pool.query<{ id: string; password_hash: string; password_change_required: boolean }>(
        `SELECT id, password_hash, password_change_required FROM identity_users ORDER BY id`
      )
    ).rows;
    const byId = new Map(rows.map((row) => [row.id, row]));
    expect(byId.get('usr_fix')?.password_hash).toBe(HASH_B);
    expect(byId.get('usr_fix')?.password_change_required).toBe(false);
    expect(byId.get('usr_kept')?.password_hash).toBe(HASH_A);
    expect(byId.get('usr_bad')?.password_hash).toBe(THROWAWAY);
    expect(byId.get('usr_gone')?.password_hash).toBe(THROWAWAY);
    // Never downgrade an account that already transparently upgraded.
    expect(byId.get('usr_upg')?.password_hash).toBe(UPGRADED);

    // Re-run converges: everything is already restored, no double-write.
    const rerun = await restoreLegacyPasswordHashes(pool, { sourceSchema, apply: true });
    expect(rerun.restored).toBe(0);
    expect(rerun.alreadyRestored).toBe(2);
    expect(rerun.alreadyUpgraded).toBe(1);
    expect(rerun.skippedInvalidLegacyHash).toBe(1);
    expect(rerun.skippedMissingLegacyRow).toBe(1);
  });
});
