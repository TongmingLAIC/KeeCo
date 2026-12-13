import { existsSync } from 'node:fs';
import { postgresIsolatedEngine } from '@keeco/storage';
import { expect, it } from 'vitest';
import { ConnectionsService, createHttpRequestConnector } from '@keeco/connections';
import { SqlCredentialStore, credentialKey } from '@keeco/credentials';
import { readResourceUserAccount } from '@keeco/identity';
import { SecretsBox, generateMasterKey } from '@keeco/secrets';
import { accountCookie, accountWorld } from './helpers/account-world.js';

it.skipIf(!existsSync(process.env.KEECO_TEST_DATABASE_CONFIG ?? '.local/test-database.yaml'))(
  'actual Web composition refuses to migrate an unregistered historical HTTP provider and preserves the sealed grant',
  async () => {
    const cleanup: (() => Promise<unknown>)[] = [];
    const masterKey = generateMasterKey();
    try {
      const { app, pool, accounts, store } = await accountWorld(cleanup, 'connection_migrate_api', {
        secrets: { masterKey }
      });
      const registration = await app.inject({
        method: 'POST',
        url: '/api/v1/auth/register',
        payload: { email: 'connection-owner@example.test', password: 'Connection-password-123!' }
      });
      expect(registration.statusCode).toBe(201);
      const headers = { cookie: accountCookie(registration) };
      const account = await accounts.login({
        email: 'connection-owner@example.test',
        password: 'Connection-password-123!',
        ip: null,
        userAgent: null
      });
      if (!account) throw new Error('Expected registered account');
      const userId = await accounts.ensureOwnerContext(account.principal.authentication);
      const user = await store.getUser(userId);
      if (!user) throw new Error('Expected personal resource owner');
      const scope = { tenantId: user.tenantId, userId };
      const credentials = new SqlCredentialStore(
        postgresIsolatedEngine(pool),
        new SecretsBox({ masterKey })
      );
      const legacy = new ConnectionsService({
        store: credentials,
        adapters: [createHttpRequestConnector()],
        resolveAccountId: async (tenantId, id, reader) =>
          (await readResourceUserAccount(reader ?? pool, { tenantId, id }))?.accountId ?? null
      });
      const original = await legacy.connect({
        ...scope,
        connectorId: 'http-request',
        visibility: 'personal',
        account: {
          operations: ['get'],
          audience: 'https://service.example',
          accessToken: 'isolated-api-legacy-token',
          accountLabel: 'Historical service'
        }
      });
      legacy.close();
      const key = credentialKey('connection', original.connectionId);
      const sealedRecord = await credentials.readRecord(scope.tenantId, key);
      const url = `/api/v1/connections/${original.connectionId}/migrate`;
      expect((await app.inject({ method: 'POST', url })).statusCode).toBe(401);
      const otherRegistration = await app.inject({
        method: 'POST',
        url: '/api/v1/auth/register',
        payload: {
          email: 'other-connection-owner@example.test',
          password: 'Connection-password-123!'
        }
      });
      expect(otherRegistration.statusCode).toBe(201);
      expect(
        (
          await app.inject({
            method: 'POST',
            url,
            headers: { cookie: accountCookie(otherRegistration) }
          })
        ).statusCode
      ).toBe(404);
      const migration = await app.inject({ method: 'POST', url, headers });
      expect(migration.statusCode, migration.body).toBe(409);
      expect(migration.json()).toMatchObject({ error: { code: 'migration_unsupported' } });
      expect(migration.body).not.toContain('isolated-api-legacy-token');
      expect(sealedRecord).not.toBeNull();
      expect(await credentials.readRecord(scope.tenantId, key)).toEqual(sealedRecord);
      const attempt = await app.inject({
        method: 'POST',
        url: '/api/v1/connections/attempts',
        headers,
        payload: {
          providerId: 'http-request',
          connectionId: original.connectionId,
          requestedScopes: ['http.request']
        }
      });
      expect(attempt.statusCode, attempt.body).toBe(404);
      expect(attempt.json()).toMatchObject({ error: { code: 'connection_not_found' } });
      expect(
        (await pool.query('SELECT connection_id FROM connection_legacy_migrations')).rows
      ).toHaveLength(0);
      expect((await pool.query('SELECT id FROM connection_auth_attempts')).rows).toHaveLength(0);
    } finally {
      for (const close of cleanup.reverse()) await close();
    }
  }
);
