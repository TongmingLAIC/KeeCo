import { expect, it, vi } from 'vitest';
import Fastify from 'fastify';
import { ArtifactService, InMemoryArtifactMetaStore, InMemoryBlobStore } from '@keeco/artifacts';
import {
  InMemoryPluginPlatformStore,
  StandardPluginError,
  StandardPluginService
} from '@keeco/plugin-platform';
import { toBundlePackageSupply } from '@keeco/imports';
import { registerUIPluginState } from '../apps/api/src/ui-plugin-state.js';
import { PluginClientAssets } from '../apps/api/src/plugin-client-assets.js';

it('serves only approved, active, digest-verified Client bytes and closes reads on disable or trust withdrawal', async () => {
  const artifacts = new ArtifactService(new InMemoryArtifactMetaStore(), new InMemoryBlobStore());
  const store = new InMemoryPluginPlatformStore();
  const actor = { tenantId: 'owner', subjectId: 'reviewer', subjectKind: 'user' as const };
  let approved = false;
  let authenticated = true;
  let aliasAuthorized = false;
  const client: PluginClientAssets = new PluginClientAssets({
    service: () => service,
    ownsAlias: () => aliasAuthorized,
    artifacts,
    approved: async () => approved
  });
  const service: StandardPluginService = new StandardPluginService(store, {
    artifacts,
    authority: { authorize: async () => authenticated },
    owners: { 'client-module': client }
  });
  const app = Fastify();
  registerUIPluginState(app, {
    snapshot: () => [
      {
        name: '@test/client',
        id: 'client',
        active: true,
        runtime: {
          key: 'test.client',
          version: '0.1.0',
          ui: { active: true, generation: 1 }
        }
      }
    ],
    authenticated: () => authenticated,
    clientModules: () => client.snapshot(actor)
  });
  const bindings = async () => (await app.inject('/api/v1/ui-plugins')).json().bindings;
  client.register(app, () => (authenticated ? actor : null));
  try {
    const supply = toBundlePackageSupply([
      {
        path: 'package.json',
        content: Buffer.from(
          JSON.stringify({
            name: '@test/client',
            version: '1.0.0',
            exports: { './client': './client.js' },
            keeco: {
              runtime: {
                schemaVersion: 1,
                bundle: { patch: 'cordis.patch.yml' },
                client: { platform: 'web' }
              }
            }
          })
        )
      },
      {
        path: 'cordis.patch.yml',
        content: Buffer.from(
          JSON.stringify([
            {
              keeco: {
                specVersion: '1.1',
                displayName: 'Client',
                summary: 'Client assets',
                purpose: 'platform',
                capabilities: [],
                mcps: ['records'],
                agents: [{ id: 'review', title: 'Reviewer', description: 'Review records' }],
                workflows: [{ id: 'close', title: 'Close', description: 'Close a period' }]
              }
            }
          ])
        )
      },
      {
        path: 'mcp.json',
        content: Buffer.from(
          JSON.stringify({
            $schema: 'https://agent-plugins.org/schemas/1.0.0/mcp.schema.json',
            mcpServers: { records: { type: 'streamable-http', url: 'https://example.invalid/mcp' } }
          })
        )
      },
      {
        path: 'client.js',
        content: Buffer.from(
          'window.__ModuleLoader__.load({id:"@test/client",factory(){return {apply(){},members:{review(){return "Reviewer"},close(){return "Close"}}}}})'
        )
      }
    ]);
    const revision = await service.importPackage(actor, supply, 'upload');
    let installation = await service.install(actor, {
      packageId: revision.packageId,
      idempotencyKey: 'install'
    });
    installation = await service.enable(actor, installation.id, installation.controlVersion);
    expect(installation.observedState).toBe('failed');
    expect((await client.snapshot(actor)).modules).toEqual([]);
    installation = await service.disable(actor, installation.id, installation.controlVersion);
    approved = true;
    installation = await service.enable(actor, installation.id, installation.controlVersion);
    // Host is independently unavailable; that does not hide a verified browser contribution.
    expect(installation.observedState).toBe('partially_active');
    const {
      modules: [module]
    } = await client.snapshot(actor);
    expect(module).toMatchObject({
      moduleId: '@test/client',
      installationId: installation.id,
      generation: revision.packageId + ':' + installation.controlVersion,
      members: [
        { id: 'review', kind: 'agent' },
        { id: 'close', kind: 'workflow' }
      ]
    });
    expect(await bindings()).toMatchObject([{ pluginKey: 'test.client', version: '0.1.0' }]);
    aliasAuthorized = true;
    expect(await bindings()).toEqual([
      {
        pluginKey: 'test.client',
        moduleId: module!.moduleId,
        installationId: installation.id,
        generation: module!.generation,
        version: module!.version,
        active: true
      }
    ]);
    const url = module!.assets.find((asset) => asset.path === 'client.js')!.url;
    expect(module!.assets.map((asset) => asset.path)).not.toContain('mcp.json');
    const served = await app.inject({ url });
    expect(served.statusCode).toBe(200);
    expect(served.headers['content-type']).toContain('text/javascript');
    expect(served.body).toContain('__ModuleLoader__');
    const other = await service.install(actor, {
      packageId: revision.packageId,
      idempotencyKey: 'install-user',
      scopeKind: 'user',
      scopeId: actor.subjectId
    });
    const active = await service.enable(actor, other.id, other.controlVersion);
    const authorize = vi.spyOn(service, 'authorizeComponent');
    for (const code of ['cas_conflict', 'asset_unavailable'] as const) {
      authorize.mockRejectedValueOnce(new StandardPluginError(code, code));
      expect((await client.snapshot(actor)).modules.map((row) => row.installationId)).toEqual([
        active.id
      ]);
    }
    authorize.mockRejectedValueOnce(new StandardPluginError('unauthorized', 'actor changed'));
    await expect(client.snapshot(actor)).rejects.toMatchObject({ code: 'unauthorized' });
    authorize.mockRestore();
    await service.disable(actor, active.id, active.controlVersion);
    authenticated = false;
    expect((await app.inject({ url })).statusCode).toBe(401);
    authenticated = true;
    approved = false;
    expect((await app.inject({ url })).statusCode).toBe(404);
    approved = true;
    await service.disable(actor, installation.id, installation.controlVersion);
    expect((await client.snapshot(actor)).modules).toEqual([]);
    expect((await app.inject({ url })).statusCode).toBe(404);
  } finally {
    await app.close();
  }
});
