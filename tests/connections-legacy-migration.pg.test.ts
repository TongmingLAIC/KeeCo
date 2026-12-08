import { existsSync } from 'node:fs';
import { randomBytes } from 'node:crypto';
import { resolve } from 'node:path';
import { expect, it } from 'vitest';
import { newEntityId } from '@keeco/ids';
import { loadConfig } from '@keeco/config';
import { createPool, migrate, postgresIsolatedEngine } from '@keeco/storage';
import { SqlConnectionCoreStore } from '@keeco/connections';
import { SqlCredentialStore } from '@keeco/credentials';
import { SecretsBox, generateMasterKey } from '@keeco/secrets';
import { boundedTestDatabase, dropTestSchema } from './helpers/bounded-test-database.js';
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
      await migrate(pool, resolve('migrations'), schema);
      await assertLegacyMigrationContract({
        core: new SqlConnectionCoreStore(postgresIsolatedEngine(pool)),
        credentials: new SqlCredentialStore(
          postgresIsolatedEngine(pool),
          new SecretsBox({ masterKey: generateMasterKey() })
        ),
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
      await expect(
        new SqlConnectionCoreStore(postgresIsolatedEngine(pool)).migrateLegacyConnection(
          {
            tenantId: newEntityId(),
            userId: newEntityId(),
            connectionId: newEntityId()
          },
          async () => {
            throw new Error('Preparation must not run with a different credential database scope');
          }
        )
      ).rejects.toThrow('legacy_migration_database_scope_mismatch');
    } finally {
      await dropTestSchema(pool, schema);
      await pool.end();
    }
  },
  30_000
);
