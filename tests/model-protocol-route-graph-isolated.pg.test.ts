import { SqlModelGraphStore } from '../apps/api/src/storage/model-graph-store.js';
import { randomBytes } from 'node:crypto';
import { existsSync } from 'node:fs';
import { resolve } from 'node:path';
import Fastify from 'fastify';
import { it, expect } from 'vitest';
import { loadConfig } from '@keeco/config';
import { newEntityId } from '@keeco/ids';
import { createPool, migrate, postgresEngine } from '@keeco/storage';
import { SecretsBox } from '@keeco/secrets';
import {
  ModelCatalogService,
  ProviderCredentialResolver,
  ProviderProbe,
  TenantScopeModelAccessPolicy,
  SqlModelCatalogStore
} from '@keeco/model-gateway';
import { registerModelCatalogRoutes } from '../apps/api/src/model-catalog.js';
import {
  boundedTestDatabase,
  dropTestSchema,
  migrateTestSchema
} from './helpers/bounded-test-database.js';

const databaseConfig = process.env['KEECO_TEST_DATABASE_CONFIG'] ?? '.local/test-database.yaml';
it.skipIf(!existsSync(databaseConfig))(
  'attributes old protocol graphs to exact models and enforces catalog and use scopes',
  async () => {
    const base = await loadConfig(databaseConfig);
    if (!base.database) throw new Error('Independent test database required');
    const schema = 'model_graph_' + randomBytes(8).toString('hex');
    const pool = createPool(boundedTestDatabase(base.database, schema), () => {});
    const app = Fastify();
    const tenant = newEntityId(),
      otherTenant = newEntityId(),
      user = newEntityId();
    try {
      await migrate(pool, resolve('migrations'), schema, { throughVersion: '0387' });
      const seedLegacyModel = async (
        tenantId: string,
        ownerUserId: string | null,
        name: string
      ) => {
        const providerId = newEntityId(),
          modelId = newEntityId();
        // Current catalog writes require columns added after the graph migration.
        await pool.query(
          `INSERT INTO model_providers(id,tenant_id,owner_user_id,provider_key,name,base_url,credential_ref,status,created_at,updated_at)
           VALUES($1,$2,$3,$4,$4,'https://example.invalid','','active',now(),now())`,
          [providerId, tenantId, ownerUserId, name]
        );
        await pool.query(
          `INSERT INTO models(id,tenant_id,owner_user_id,provider_id,model_id,upstream_model_id,name,status,created_at,updated_at)
           VALUES($1,$2,$3,$4,$5,$5,to_jsonb($5::text),'enabled',now(),now())`,
          [modelId, tenantId, ownerUserId, providerId, name]
        );
        await pool.query(
          `INSERT INTO model_routes(id,tenant_id,model_catalog_id,provider_id,upstream_model_id,route_kind,created_at,updated_at)
           VALUES($1,$2,$3,$4,$5,'catalog_default',now(),now())`,
          [newEntityId(), tenantId, modelId, providerId, name]
        );
        return modelId;
      };
      const first = await seedLegacyModel(tenant, null, 'first'),
        second = await seedLegacyModel(tenant, null, 'second'),
        personal = await seedLegacyModel(tenant, user, 'personal'),
        foreign = await seedLegacyModel(otherTenant, null, 'foreign');
      const graph = (id: string, strategy = 'native') => ({
        modelId: id,
        protocols: ['openai.chat'],
        edges: [{ ingressProtocol: 'openai.chat', upstreamProtocol: 'openai.chat', strategy }]
      });
      await pool.query(
        'INSERT INTO protocol_route_graphs(tenant_id,graph) VALUES ($1,$2),($3,$4),($5,$6)',
        [tenant, graph(first), otherTenant, graph(first), newEntityId(), { nodes: [], edges: [] }]
      );
      await migrateTestSchema(pool, schema);
      const store = new SqlModelCatalogStore(postgresEngine(pool, { detached: true }), {
        preferences: { owner: 'account' }
      });
      const credentials = new ProviderCredentialResolver(
        new SecretsBox({ masterKey: randomBytes(32).toString('base64') })
      );
      const service = new ModelCatalogService(
        store,
        credentials,
        new ProviderProbe({ store, credentials }),
        new TenantScopeModelAccessPolicy(store)
      );
      let actor = { tenantId: tenant, userId: user, admin: true };
      registerModelCatalogRoutes(app, {
        graphs: new SqlModelGraphStore(postgresEngine(pool, { detached: true })),
        service,
        resolveActor: () => actor
      });
      expect(
        (await pool.query('SELECT id FROM models WHERE protocol_route_graph IS NOT NULL')).rows
      ).toEqual([{ id: first }]);
      expect((await pool.query('SELECT count(*) FROM protocol_route_graphs')).rows[0].count).toBe(
        '3'
      );
      const path = '/api/v1/models/protocol-route-graph';
      const get = (id: string) => app.inject({ method: 'GET', url: path + '?id=' + id });
      const put = (id: string, body = graph(id)) =>
        app.inject({ method: 'POST', url: path + '/upsert?id=' + id, payload: body });
      expect((await get(first)).json()).toEqual(graph(first));
      expect((await put(second, graph(second, 'reject'))).statusCode).toBe(200);
      expect((await get(second)).json()).toMatchObject({
        ...graph(second, 'reject'),
        routing: { version: 1, maxAttempts: 1 }
      });
      expect(
        (
          await pool.query(
            "SELECT actor_user_id,action FROM identity_audit_log WHERE resource_id=$1 AND action='model.routing.update'",
            [second]
          )
        ).rows
      ).toEqual([{ actor_user_id: user, action: 'model.routing.update' }]);
      expect((await get(first)).json()).toEqual(graph(first));
      expect((await put(first, graph(second))).statusCode).toBe(400);
      expect((await put(foreign)).statusCode).toBe(404);
      expect((await put(personal)).statusCode).toBe(404);
      actor = { ...actor, admin: false };
      expect((await put(first)).statusCode).toBe(403);
      expect((await get(first)).statusCode).toBe(403);
      const self = (id: string) =>
        app.inject({
          method: 'GET',
          url: '/api/self/v1/models/protocol-route-graph?modelId=' + id
        });
      expect((await self(personal)).statusCode).toBe(200);
      expect((await self(foreign)).statusCode).toBe(404);
      actor = { ...actor, userId: newEntityId() };
      expect((await self(personal)).statusCode).toBe(404);
      const administrator = { tenantId: tenant, userId: user, admin: true };
      const grant = await service.createGrant(administrator, {
        modelCatalogId: personal,
        scope: 'user',
        subjectId: actor.userId
      });
      expect((await self(personal)).statusCode).toBe(200);
      expect((await put(personal)).statusCode).toBe(403);
      await service.deleteGrant(administrator, grant.id);
      expect((await self(personal)).statusCode).toBe(404);
    } finally {
      await app.close();
      try {
        await dropTestSchema(pool, schema);
      } finally {
        await pool.end();
      }
    }
  },
  120_000
);
