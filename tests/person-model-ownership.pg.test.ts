import {
  boundedTestDatabase,
  dropTestSchema,
  migrateTestSchema
} from './helpers/bounded-test-database.js';
import { randomBytes } from 'node:crypto';
import { existsSync } from 'node:fs';
import { resolve } from 'node:path';
import type { FastifyInstance } from 'fastify';
import { describe, expect, it } from 'vitest';
import { configSchema, loadConfig } from '@keeco/config';
import { createPool } from '@keeco/storage';
import { buildApp } from '../apps/api/src/app.js';

const databaseConfig = resolve('.local/test-database.yaml');
const describePg = existsSync(databaseConfig) ? describe : describe.skip;

describePg('personal model ownership through authenticated application (PostgreSQL)', () => {
  it('registers, configures and retains private models when management permission changes', async () => {
    const loaded = await loadConfig(databaseConfig);
    if (!loaded.database) throw new Error('Integration database is not configured');
    // Every assertion and cleanup is confined to this test's own schema.
    const schema = `person_models_${randomBytes(8).toString('hex')}`;
    const database = boundedTestDatabase(loaded.database, schema);
    const pool = createPool(database, () => {});
    let app: FastifyInstance | undefined;
    try {
      await migrateTestSchema(pool, schema);
      const config = configSchema.parse({
        database,
        logging: { level: 'silent' },
        secrets: { masterKey: 'AQIDBAUGBwgJCgsMDQ4PEBESExQVFhcYGRobHB0eHyA=' }
      });
      app = (await buildApp(config)).app;
      const anonymous = await app.inject({ url: '/api/v1/models/available' });
      expect(anonymous.statusCode).toBe(401);
      const registered = await app.inject({
        method: 'POST',
        url: '/api/v1/auth/register',
        payload: { email: 'person@example.test', password: 'person-password-123' }
      });
      expect(registered.statusCode).toBe(201);
      const rawCookie = registered.headers['set-cookie'];
      const cookie = (Array.isArray(rawCookie) ? rawCookie[0] : rawCookie)?.split(';')[0];
      if (!cookie) throw new Error('Registration did not create a session');
      const headers = { cookie };
      const me = await app.inject({ url: '/api/v1/me', headers });
      expect(me.statusCode).toBe(200);
      const userId = me.json().id as string;
      const tenantId = registered.json().tenantId as string;
      const created = await app.inject({
        method: 'POST',
        url: '/api/self/v1/maas/providers',
        headers,
        payload: {
          providerKey: 'own',
          name: 'Own model connection',
          baseUrl: 'https://example.invalid/v1',
          apiKey: 'fixture-key-not-a-real-secret'
        }
      });
      expect(created.statusCode).toBe(201);
      const provider = created.json().data;
      expect(provider.ownerUserId).toBe(userId);
      expect(JSON.stringify(provider)).not.toContain('fixture-key-not-a-real-secret');
      expect(
        (await app.inject({ url: '/api/v1/model-providers?scope=own', headers })).json().data
      ).toMatchObject([{ id: provider.id, ownerUserId: userId }]);
      const modelResponse = await app.inject({
        method: 'POST',
        url: '/api/v1/models?scope=own',
        headers,
        payload: {
          providerId: provider.id,
          modelId: 'person-model',
          upstreamModelId: 'upstream',
          name: 'My model'
        }
      });
      expect(modelResponse.statusCode).toBe(201);
      const model = modelResponse.json().data;
      expect(model.ownerUserId).toBe(userId);
      const preference = await app.inject({
        method: 'POST',
        url: '/api/v1/models/preference/update',
        headers,
        payload: { modelScope: 'personal', defaultModelId: 'person-model' }
      });
      // Resolution verifies the stored credential and default route; no mock
      // completion is represented as a real provider execution.
      expect(preference.statusCode).toBe(200);
      const persisted = await pool.query(
        'SELECT owner_user_id FROM models WHERE tenant_id=$1 AND id=$2',
        [tenantId, model.id]
      );
      expect(persisted.rows[0]?.owner_user_id).toBe(userId);
      const routes = await pool.query(
        'SELECT provider_id FROM model_routes WHERE tenant_id=$1 AND model_catalog_id=$2 AND NOT deleted',
        [tenantId, model.id]
      );
      expect(routes.rows).toEqual([{ provider_id: provider.id }]);

      await pool.query('DELETE FROM identity_user_roles WHERE user_id=$1', [userId]);
      await pool.query(
        "INSERT INTO identity_user_roles (user_id, role_id) SELECT $1, id FROM identity_roles WHERE code='member' AND NOT deleted",
        [userId]
      );
      await pool.query('UPDATE identity_users SET roles=\'["member"]\'::jsonb WHERE id=$1', [
        userId
      ]);
      expect((await app.inject({ url: '/api/v1/model-providers', headers })).statusCode).toBe(403);
      const updated = await app.inject({
        method: 'POST',
        url: `/api/v1/model-providers/update?scope=own&id=${provider.id}`,
        headers,
        payload: { name: 'Still mine' }
      });
      expect(updated.statusCode).toBe(200);
      expect(updated.json().data.ownerUserId).toBe(userId);
      const available = await app.inject({
        url: '/api/v1/models/available?view=execution',
        headers
      });
      expect(available.json().data).toMatchObject([{ id: model.id }]);
      const detail = await app.inject({ url: `/api/v1/models/detail?id=${model.id}`, headers });
      expect(detail.statusCode).toBe(200);
      const removed = await app.inject({
        method: 'POST',
        url: `/api/self/v1/maas/models/delete?id=${model.id}`,
        headers
      });
      expect(removed.statusCode).toBe(200);
      expect((await app.inject({ url: '/api/v1/models?scope=own', headers })).json().data).toEqual(
        []
      );
    } finally {
      try {
        await app?.close();
      } finally {
        try {
          await dropTestSchema(pool, schema);
        } finally {
          await pool.end();
        }
      }
    }
  }, 60_000);
});
