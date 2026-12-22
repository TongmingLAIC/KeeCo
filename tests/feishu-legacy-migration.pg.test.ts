import { existsSync } from 'node:fs';
import { randomBytes } from 'node:crypto';
import { it } from 'vitest';
import { newEntityId } from '@keeco/ids';
import { loadConfig } from '@keeco/config';
import { createPool, postgresIsolatedEngine, postgresEngine } from '@keeco/storage';
import {
  AccountIdentityService,
  LoginThrottle,
  SqlIdentityStore,
  readResourceUserAccount
} from '@keeco/identity';
import { SqlConnectionCoreStore } from '@keeco/connections';
import { SqlCredentialStore } from '@keeco/credentials';
import { SecretsBox, generateMasterKey } from '@keeco/secrets';
import {
  boundedTestDatabase,
  dropTestSchema,
  migrateTestSchema
} from './helpers/bounded-test-database.js';
import { assertFeishuLegacyMigrationContract } from './helpers/feishu-legacy-migration-contract.js';
import { logPgFailures } from './helpers/log-pg-failures.js';

// The host reports a database failure by code only; name the statement behind it.
logPgFailures();

const configPath = process.env.KEECO_TEST_DATABASE_CONFIG ?? '.local/test-database.yaml';
(existsSync(configPath) ? it : it.skip)(
  'preserves Feishu migration, app rollback and reauthorization with actual PostgreSQL identity',
  async () => {
    const config = await loadConfig(configPath);
    if (!config.database) throw new Error('Isolated test database required');
    const schema = `feishu_migration_${randomBytes(6).toString('hex')}`;
    const pool = createPool(
      { ...boundedTestDatabase(config.database, schema), maxConnections: 3 },
      () => {}
    );
    try {
      await migrateTestSchema(pool, schema);
      const accounts = new AccountIdentityService(pool, {
        sessionTtlMs: 3_600_000,
        rememberMeTtlMs: 86_400_000,
        throttle: new LoginThrottle({ maxAttempts: 5, lockoutMs: 900_000 })
      });
      const registered = await accounts.register({
        email: 'migration-owner@example.test',
        password: 'Isolated-Password-123!',
        ip: null,
        userAgent: null
      });
      const authentication = registered.login.principal.authentication;
      const userId = await accounts.ensureOwnerContext(authentication);
      const user = await new SqlIdentityStore(postgresEngine(pool, { detached: true })).getUser(
        userId
      );
      if (!user) throw new Error('Expected registered owner');
      const engine = postgresIsolatedEngine(pool);
      await assertFeishuLegacyMigrationContract({
        core: new SqlConnectionCoreStore(engine),
        credentials: new SqlCredentialStore(
          engine,
          new SecretsBox({ masterKey: generateMasterKey() })
        ),
        principal: {
          kind: 'account',
          accountId: authentication.accountId,
          scope: { tenantId: user.tenantId, userId },
          proof: { kind: 'session', sessionId: newEntityId() }
        },
        resolveAccountId: async (tenantId, id, reader) =>
          (await readResourceUserAccount(reader ?? pool, { tenantId, id }))?.accountId ?? null,
        query: (sql, params = []) => {
          let i = 0;
          return pool.query(
            sql.replace(/\?/g, () => `$${++i}`),
            params
          );
        },
        rejectIndexInsert: async () => {
          await pool.query(
            "CREATE FUNCTION reject_feishu_migration() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'isolated_failure'; END $$"
          );
          await pool.query(
            'CREATE TRIGGER reject_feishu_migration BEFORE INSERT ON connections FOR EACH ROW EXECUTE FUNCTION reject_feishu_migration()'
          );
        },
        allowIndexInsert: async () => {
          await pool.query('DROP TRIGGER reject_feishu_migration ON connections');
        }
      });
    } finally {
      await dropTestSchema(pool, schema);
      await pool.end();
    }
  },
  30_000
);
