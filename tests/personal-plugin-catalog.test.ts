import { mkdtemp, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import Fastify from 'fastify';
import { expect, it } from 'vitest';
import type { FastifyRequest } from 'fastify';
import { StandardPluginService, openSqliteStandardPluginStore } from '@keeco/plugin-platform';
import { registerStandardPluginRoutes } from '../apps/api/src/standard-plugin-import.js';
import { PLUGIN_SCHEMA } from '@keeco/imports';
import { SqliteDatabase } from '@keeco/storage';
import { ArtifactService, FsBlobStore, openSqliteArtifactMetaStore } from '@keeco/artifacts';
import { newEntityId } from '@keeco/ids';
import { readHostBundle } from '@keeco/plugins/composition';
it('refuses personal plugin imports into an enterprise or a different personal catalog before staging bytes', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'keeco-personal-plugin-scope-'));
  const db = await SqliteDatabase.open(join(directory, 'test.sqlite'));
  const app = Fastify();
  try {
    const accountId = newEntityId();
    const personalTenant = newEntityId(),
      enterpriseTenant = newEntityId();
    let tenantId = enterpriseTenant;
    const store = await openSqliteStandardPluginStore(db, async (id) =>
      id === personalTenant
        ? { kind: 'account', id: accountId }
        : id === enterpriseTenant
          ? { kind: 'enterprise', id }
          : { kind: 'account', id: newEntityId() }
    );
    const meta = await openSqliteArtifactMetaStore(db);
    const artifacts = new ArtifactService(meta, new FsBlobStore(join(directory, 'bytes')));
    const service = new StandardPluginService(store, {
      artifacts,
      authority: { authorize: async () => true }
    });
    const userId = newEntityId();
    app.addHook('onRequest', async (request) => {
      // The Web session has authenticated the account already, but its active resource tenant can differ.
      request.sessionPrincipal = { accountId, user: { id: userId, tenantId } } as NonNullable<
        FastifyRequest['sessionPrincipal']
      >;
    });
    const routingBundle = await readHostBundle('model-routing');
    registerStandardPluginRoutes(app, {
      service,
      builtins: [{ key: 'model-routing', bundle: routingBundle, scope: async () => 'user' }],
      platformEntries: () => [
        {
          id: 'keeco-model-routing',
          name: '@keeco/plugins/model-routing',
          registered: true,
          active: false
        }
      ],
      resolveActor: () => ({ tenantId, subjectId: userId, subjectKind: 'user' })
    });
    const capabilitiesRoute = '/api/v1/standard-plugins/capabilities?scope=own';
    const catalogRoute = '/api/v1/standard-plugins/packages';
    const route = '/api/v1/standard-plugins/imports?scope=own';
    const connectorRoute = '/api/v1/standard-plugins/mcp-registrations?scope=own';
    const connector = {
      idempotencyKey: 'restore-mcp',
      mcpServers: {
        'Recovered MCP': { type: 'streamable-http', url: 'https://mcp.example.test/api' }
      }
    };
    const payload = {
      format: 'agent-plugins',
      idempotencyKey: 'restore-test',
      files: [
        {
          path: 'plugin.json',
          contentBase64: Buffer.from(
            JSON.stringify({ $schema: PLUGIN_SCHEMA, name: 'archived' })
          ).toString('base64')
        }
      ]
    };
    for (const id of [enterpriseTenant, newEntityId()]) {
      tenantId = id;
      expect((await app.inject(capabilitiesRoute)).json()).toMatchObject({
        error: { code: 'personal_plugin_catalog_required' }
      });
      expect((await app.inject({ method: 'POST', url: route, payload })).statusCode).toBe(403);
      expect(
        (await app.inject({ method: 'POST', url: connectorRoute, payload: connector })).statusCode
      ).toBe(403);
      expect(await artifacts.list(id)).toHaveLength(0);
    }
    tenantId = personalTenant;
    const modelRouting = {
      key: 'model-routing',
      packageKey: '@keeco/plugins/model-routing',
      version: '0.1.0',
      name: { 'zh-CN': 'KeeCo 模型路由', en: 'KeeCo Model Routing' },
      localizedTags: { 'zh-CN': ['模型'], en: ['Models'] }
    };
    const catalog = (await app.inject(catalogRoute)).json();
    expect(catalog.platformPlugins).toBeUndefined();
    expect(catalog.builtins).toEqual([expect.objectContaining(modelRouting)]);
    expect(catalog.builtins[0].platformState).toBeUndefined();
    const imported = await app.inject({ method: 'POST', url: route, payload });
    expect(imported.statusCode, imported.body).toBe(200);
    expect(imported.json()).toMatchObject({
      revision: { owner: { kind: 'account', id: accountId } },
      executable: false
    });
    const created = await app.inject({ method: 'POST', url: connectorRoute, payload: connector });
    expect(created.statusCode, created.body).toBe(200);
    expect(created.json().plugin).toMatchObject({ status: 'installed_disabled' });
  } finally {
    await app.close();
    await db.close();
    await rm(directory, { recursive: true, force: true });
  }
});
