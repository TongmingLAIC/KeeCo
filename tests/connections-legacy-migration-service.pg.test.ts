import { existsSync } from 'node:fs';
import { randomBytes } from 'node:crypto';
import { resolve } from 'node:path';
import { expect, it } from 'vitest';
import { Context } from '@keeco/cordis';
import { newEntityId } from '@keeco/ids';
import type { Principal } from '@keeco/contracts';
import { loadConfig } from '@keeco/config';
import { createPool, migrate, postgresIsolatedEngine, postgresEngine } from '@keeco/storage';
import {
  AccountIdentityService,
  LoginThrottle,
  SqlIdentityStore,
  readResourceUserAccount
} from '@keeco/identity';
import {
  ConnectionsHost,
  SqlConnectionCoreStore,
  EgressService,
  createHttpRequestConnector
} from '@keeco/connections';
import { SqlCredentialStore } from '@keeco/credentials';
import { SecretsBox, generateMasterKey } from '@keeco/secrets';
import {
  httpRequestProviderDefinition,
  httpRequestConnectorDefinition
} from './helpers/http-request-connector.js';
import { boundedTestDatabase, dropTestSchema } from './helpers/bounded-test-database.js';

const configPath = process.env.KEECO_TEST_DATABASE_CONFIG ?? '.local/test-database.yaml';
(existsSync(configPath) ? it : it.skip)(
  'migrates concurrently using actual account identity through held PostgreSQL readers and refuses a disabled identity',
  async () => {
    const config = await loadConfig(configPath);
    if (!config.database) throw new Error('Isolated test database required');
    const schema = `connection_owner_mig_${randomBytes(6).toString('hex')}`;
    const pool = createPool(
      { ...boundedTestDatabase(config.database, schema), maxConnections: 2 },
      () => {}
    );
    const accounts = new AccountIdentityService(pool, {
      sessionTtlMs: 3_600_000,
      rememberMeTtlMs: 86_400_000,
      throttle: new LoginThrottle({ maxAttempts: 5, lockoutMs: 900_000 })
    });
    const context = new Context();
    try {
      await migrate(pool, resolve('migrations'), schema);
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
      const scope = { tenantId: user.tenantId, userId };
      const principal: Principal = {
        kind: 'account',
        accountId: authentication.accountId,
        scope,
        proof: { kind: 'session', sessionId: newEntityId() }
      };
      // Both pool slots are held: the identity reader must query these clients,
      // not try to acquire a third pool connection.
      const clients = await Promise.all([pool.connect(), pool.connect()]);
      try {
        const identities = await Promise.all(
          clients.map((client) =>
            readResourceUserAccount(
              { query: (sql, params) => client.query(sql, params) },
              { id: userId, tenantId: user.tenantId }
            )
          )
        );
        expect(identities.map((row) => row?.accountId)).toEqual([
          authentication.accountId,
          authentication.accountId
        ]);
      } finally {
        clients.forEach((client) => client.release());
      }
      let entered = 0;
      let migrationPhase = false;
      let release!: () => void;
      const bothEntered = new Promise<void>((resolve) => {
        release = resolve;
      });
      const core = new SqlConnectionCoreStore(postgresIsolatedEngine(pool));
      const host = new ConnectionsHost(context, {
        coreStore: core,
        store: new SqlCredentialStore(
          postgresIsolatedEngine(pool),
          new SecretsBox({ masterKey: generateMasterKey() })
        ),
        egress: new EgressService(context),
        adapters: [createHttpRequestConnector()],
        resolveAccountId: async (tenantId, id, reader) => {
          if (reader && migrationPhase) {
            entered++;
            if (entered === 2) release();
            await bothEntered;
          }
          return (
            (await readResourceUserAccount(reader ?? pool, { tenantId, id }))?.accountId ?? null
          );
        },
        authorization: {
          authorize: async () => ({
            effect: 'allow',
            decisionId: newEntityId(),
            policyVersion: 'isolated',
            expiresAt: null,
            obligations: []
          })
        }
      });
      host.registry.provider(httpRequestProviderDefinition());
      host.registry.connector(httpRequestConnectorDefinition());
      const old = await Promise.all(
        [0, 1].map(() =>
          host.service.connect({
            ...scope,
            connectorId: 'http-request',
            visibility: 'personal',
            account: {
              operations: ['get'],
              audience: 'https://service.example',
              accessToken: 'isolated-original-token'
            }
          })
        )
      );
      migrationPhase = true;
      const results = await Promise.allSettled(
        old.map((row) => host.legacyMigration!.migrate(principal, row.connectionId))
      );
      expect(results.map((row) => row.status)).toEqual(['fulfilled', 'fulfilled']);
      expect(entered).toBe(2);
      expect((await core.connectionOf(old[0]!.connectionId))?.status).toBe('reauth_required');
      await pool.query("UPDATE identity_accounts SET status='disabled' WHERE id=$1", [
        authentication.accountId
      ]);
      await expect(
        host.legacyMigration!.migrate(principal, old[0]!.connectionId)
      ).rejects.toMatchObject({ code: 'migration_forbidden', status: 403 });
      expect(
        (await pool.query('SELECT connection_id FROM connection_legacy_migrations')).rows
      ).toHaveLength(2);
    } finally {
      await context.fiber.dispose();
      await accounts.close();
      try {
        await dropTestSchema(pool, schema);
      } finally {
        await pool.end();
      }
    }
  }
);
