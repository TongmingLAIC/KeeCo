import { existsSync } from 'node:fs';
import { randomBytes } from 'node:crypto';
import { expect, it, vi } from 'vitest';
import { newEntityId } from '@keeco/ids';
import { loadConfig } from '@keeco/config';
import { createPool, postgresIsolatedEngine } from '@keeco/storage';
import { SqlConnectionCoreStore } from '@keeco/connections';
import { credentialKey, SqlCredentialStore } from '@keeco/credentials';
import { SecretsBox, generateMasterKey } from '@keeco/secrets';
import {
  boundedTestDatabase,
  dropTestSchema,
  migrateTestSchema
} from './helpers/bounded-test-database.js';
import { assertLegacyMigrationContract } from './helpers/connection-legacy-migration-contract.js';

const configPath = process.env.KEECO_TEST_DATABASE_CONFIG ?? '.local/test-database.yaml';
(existsSync(configPath) ? it : it.skip)(
  'PostgreSQL legacy migration preserves the same atomic recovery contract',
  async () => {
    const config = await loadConfig(configPath);
    if (!config.database) throw new Error('Isolated database required');
    const schema = `connection_migration_${randomBytes(6).toString('hex')}`;
    const pool = createPool(
      { ...boundedTestDatabase(config.database, schema), maxConnections: 2 },
      () => {}
    );
    try {
      await migrateTestSchema(pool, schema);
      const engine = postgresIsolatedEngine(pool);
      const core = new SqlConnectionCoreStore(engine);
      const credentials = new SqlCredentialStore(
        engine,
        new SecretsBox({ masterKey: generateMasterKey() })
      );
      const { scope, connectionId } = await assertLegacyMigrationContract({
        core,
        credentials,
        query: (sql, params = []) => {
          let index = 0;
          return pool.query(
            sql.replace(/\?/g, () => `$${++index}`),
            params
          );
        },
        rejectIndexInsert: async () => {
          await pool.query(
            "CREATE FUNCTION reject_migration() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'isolated_failure'; END $$"
          );
          await pool.query(
            'CREATE TRIGGER reject_migration BEFORE INSERT ON connections FOR EACH ROW EXECUTE FUNCTION reject_migration()'
          );
        },
        allowIndexInsert: async () => {
          await pool.query('DROP TRIGGER reject_migration ON connections');
        }
      });
      const tenantId = newEntityId();
      const prepare = vi.fn(async () => {
        throw new Error('Preparation must not run for another tenant');
      });
      await expect(
        credentials.readRecord(tenantId, credentialKey('connection', connectionId))
      ).resolves.toBeUndefined();
      await expect(
        core.migrateLegacyConnection({ ...scope, tenantId, connectionId }, prepare)
      ).rejects.toThrow('legacy_migration_conflict');
      expect(prepare).not.toHaveBeenCalled();
    } finally {
      await dropTestSchema(pool, schema);
      await pool.end();
    }
  },
  30_000
);
