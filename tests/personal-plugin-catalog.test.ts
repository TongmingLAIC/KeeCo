import { mkdtemp, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import Fastify from 'fastify';
import { expect, it } from 'vitest';
import type { FastifyRequest } from 'fastify';
import { StandardPluginService, openSqliteStandardPluginStore } from '@keeco/plugin-platform';
import { registerStandardPluginRoutes } from '../apps/api/src/standard-plugin-import.js';
import { PLUGIN_SCHEMA, toBundlePackageSupply } from '@keeco/imports';
import { SqliteDatabase } from '@keeco/storage';
import { ArtifactService, FsBlobStore, openSqliteArtifactMetaStore } from '@keeco/artifacts';
import { newEntityId } from '@keeco/ids';
import { Context } from '@keeco/cordis';
import { ConnectionsHost } from '@keeco/connections';
import { InMemoryCredentialStore } from '@keeco/credentials';
import {
  HostBundleOwner,
  initializeHostBundle,
  openComposition,
  readHostBundle
} from '@keeco/plugins/composition';
import github from '@keeco/plugins/github';
import starmap, { starmapProjection } from '@keeco/plugins/starmap';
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
    const discovery = await app.inject('/api/v1/standard-plugins/runtime-capabilities');
    expect(discovery.statusCode, discovery.body).toBe(200);
    expect(discovery.headers['cache-control']).toBe('private, no-store');
    expect(discovery.json()).toEqual({ providers: [], dependencies: [] });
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

it('pins the reviewed GitHub bundle without approving its code on first install', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'keeco-builtin-review-'));
  const db = await SqliteDatabase.open(join(directory, 'test.sqlite'));
  const app = Fastify();
  try {
    const actor = {
      tenantId: newEntityId(),
      subjectId: newEntityId(),
      subjectKind: 'user' as const
    };
    const account = { kind: 'account' as const, id: newEntityId() };
    const bundle = await readHostBundle('github');
    const service = new StandardPluginService(
      await openSqliteStandardPluginStore(db, async () => account),
      {
        artifacts: new ArtifactService(
          await openSqliteArtifactMetaStore(db),
          new FsBlobStore(join(directory, 'bytes'))
        ),
        authority: { authorize: async () => true }
      }
    );
    let scope: 'tenant' | 'user' = 'tenant';
    registerStandardPluginRoutes(app, {
      service,
      builtins: [{ key: 'github', bundle, scope: async () => scope }],
      resolveActor: () => actor
    });
    const api = '/api/v1/standard-plugins';
    const install = (targetDigest: string) =>
      app.inject({
        method: 'POST',
        url: api + '/builtins/github/install',
        payload: { idempotencyKey: 'review', targetDigest }
      });
    const { builtins } = (await app.inject(api + '/packages')).json();
    expect(builtins).toMatchObject([
      {
        origin: 'builtin',
        components: [{ kind: 'bundle-host' }],
        declaredConnections: [{ id: 'github' }]
      }
    ]);
    expect((await install(builtins[0].digest)).statusCode).toBe(409);
    scope = 'user';
    expect((await install('invalid')).statusCode).toBe(400);
    const stale = await install('sha256:' + '0'.repeat(64));
    expect(stale.statusCode).toBe(409);
    expect(stale.json()).toMatchObject({ error: { code: 'package_changed' } });
    expect(await service.listRevisions(actor)).toHaveLength(0);
    const result = await install(builtins[0].digest);
    expect(result.statusCode, result.body).toBe(200);
    const { installations } = (await app.inject(api + '/packages?include=installations')).json();
    expect(installations).toMatchObject([
      {
        installation: {
          id: result.json().id,
          scopeKind: 'user',
          observedState: 'installed_disabled'
        },
        revision: { digest: bundle.supply.digest },
        control: { phase: 'idle' },
        codeApproved: false
      }
    ]);
  } finally {
    await app.close();
    await db.close();
    await rm(directory, { recursive: true, force: true });
  }
});

it('offers an imported update to a preinstalled plugin without transferring its native identity', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'keeco-plugin-upgrade-'));
  const db = await SqliteDatabase.open(join(directory, 'test.sqlite'));
  const app = Fastify();
  try {
    const actor = {
      tenantId: newEntityId(),
      subjectId: newEntityId(),
      subjectKind: 'user' as const
    };
    const account = { kind: 'account' as const, id: newEntityId() };
    const service = new StandardPluginService(
      await openSqliteStandardPluginStore(db, async () => account),
      {
        artifacts: new ArtifactService(
          await openSqliteArtifactMetaStore(db),
          new FsBlobStore(join(directory, 'bytes'))
        ),
        authority: { authorize: async () => true }
      }
    );
    const bundle = await readHostBundle('permission-control');
    const { packageKey, digest } = bundle.supply;
    let available = true;
    registerStandardPluginRoutes(app, {
      service,
      hostBundles: [bundle],
      builtins: [
        {
          key: 'permission-control',
          bundle,
          scope: async () => 'user',
          available: async () => available
        }
      ],
      resolveActor: () => actor
    });
    const api = '/api/v1/standard-plugins';
    const post = async (path: string, payload: Record<string, unknown>) => {
      const response = await app.inject({ method: 'POST', url: api + path, payload });
      expect(response.statusCode, response.body).toBe(200);
      return response.json();
    };
    const original = await post('/builtins/permission-control/install', {});
    expect((await app.inject(api + '/installations')).json()).toMatchObject([
      { codeApproved: true }
    ]);
    const { revision } = await post('/imports', {
      format: 'bundle',
      idempotencyKey: 'independent',
      expectedHeadDigest: digest,
      files: [
        ...bundle.supply.files,
        { path: 'release-note.txt', content: Buffer.from('independent') }
      ].map(({ path, content }) => ({
        path,
        contentBase64: Buffer.from(content).toString('base64')
      }))
    });
    for (available of [true, false]) {
      const catalog = (await app.inject(api + '/packages')).json();
      expect(catalog.builtins).toBeUndefined();
      expect(catalog.packages[0]).toMatchObject({
        packageKey,
        digest: revision.digest,
        origin: 'user'
      });
      expect(catalog.packages[0].hostRequirement).toBeUndefined();
      expect(catalog.packages[0].hostKey).toBeUndefined();
      expect((await app.inject(api + '/updates')).json()).toEqual({ packageKeys: [packageKey] });
    }
    available = true;
    const installed = await post('/installations/' + original.id + '/upgrade', {
      targetPackageId: revision.packageId,
      expectedControlVersion: original.controlVersion
    });
    expect(installed).toMatchObject({
      id: original.id,
      packageId: revision.packageId,
      desiredState: 'disabled'
    });
    const [row] = (await app.inject(api + '/installations')).json();
    expect(row.managedRevisionDigest).toBeUndefined();
    expect(row.codeApproved).toBe(false);
    expect((await app.inject(api + '/updates')).json()).toEqual({ packageKeys: [] });
  } finally {
    await app.close();
    await db.close();
    await rm(directory, { recursive: true, force: true });
  }
});

it.each([
  ['github', false],
  ['starmap', false],
  ['starmap', true]
] as const)(
  'upgrades and enables the owner’s reviewed %s bundle with initial activation %s',
  async (key, active) => {
    const bundle = await readHostBundle(key);
    const context = new Context();
    const composition = openComposition(
      context,
      bundle.entries.map((entry) => ({ ...entry, disabled: true })),
      [bundle]
    );
    const directory = await mkdtemp(join(tmpdir(), 'keeco-builtin-upgrade-'));
    const db = await SqliteDatabase.open(join(directory, 'test.sqlite'));
    const app = Fastify();
    try {
      if (key === 'github') new ConnectionsHost(context, { store: new InMemoryCredentialStore() });
      await composition.mountAll([
        {
          name: bundle.supply.packageKey,
          ...(key === 'github'
            ? { plugin: github }
            : { plugin: starmap, projection: starmapProjection })
        }
      ]);
      const actor = {
        tenantId: newEntityId(),
        subjectId: newEntityId(),
        subjectKind: 'user' as const
      };
      const account = { kind: 'account' as const, id: newEntityId() };
      const owner: HostBundleOwner = new HostBundleOwner({
        bundles: [bundle],
        composition,
        platform: 'desktop',
        service: () => service
      });
      const service: StandardPluginService = new StandardPluginService(
        await openSqliteStandardPluginStore(db, async () => account),
        {
          artifacts: new ArtifactService(
            await openSqliteArtifactMetaStore(db),
            new FsBlobStore(join(directory, 'bytes'))
          ),
          authority: { authorize: async () => true },
          owners: { 'bundle-host': owner }
        }
      );
      const previous = toBundlePackageSupply(
        bundle.supply.files.map(({ path, content }) => ({
          path,
          content: path === 'package.json' ? Buffer.concat([content, Buffer.from('\n')]) : content
        }))
      );
      const original = await initializeHostBundle(
        service,
        actor,
        { ...bundle, supply: previous },
        { enabled: active }
      );
      expect(original.observedState).toBe(active ? 'active' : 'installed_disabled');
      let subjectId = actor.subjectId;
      registerStandardPluginRoutes(app, {
        service,
        hostBundles: [bundle],
        builtins: [{ key, bundle, scope: async () => 'user' }],
        resolveActor: () => ({ ...actor, subjectId })
      });
      const api = '/api/v1/standard-plugins';
      const { builtins, packages } = (await app.inject(api + '/packages')).json();
      expect(packages).toMatchObject([{ packageId: original.packageId, digest: previous.digest }]);
      expect(builtins).toMatchObject([{ key, digest: bundle.supply.digest }]);
      expect(builtins[0].packageId).toBeUndefined();
      const install = await app.inject({
        method: 'POST',
        url: api + '/builtins/' + key + '/install',
        payload: { targetDigest: bundle.supply.digest }
      });
      expect(install.statusCode).toBe(409);
      const upgrade = (
        expectedControlVersion = original.controlVersion,
        targetDigest = bundle.supply.digest,
        replaceActive = active
      ) =>
        app.inject({
          method: 'POST',
          url: api + '/builtins/' + key + '/install',
          payload: {
            upgrade: {
              installationId: original.id,
              expectedControlVersion,
              targetDigest,
              ...(replaceActive && { replaceActive: true })
            }
          }
        });
      subjectId = newEntityId();
      expect((await upgrade()).statusCode).toBe(409);
      subjectId = actor.subjectId;
      expect((await upgrade(original.controlVersion, previous.digest)).statusCode).toBe(409);
      expect((await upgrade(original.controlVersion + 1)).statusCode).toBe(409);
      const mismatched = await upgrade(original.controlVersion, bundle.supply.digest, !active);
      expect(mismatched.statusCode).toBe(409);
      expect(mismatched.json()).toMatchObject({ error: { code: 'cas_conflict' } });
      expect((await service.inspect(actor, original.id)).installation).toEqual(original);
      expect(owner.lifetime(bundle.supply.packageKey, original.id).active).toBe(active);
      const updated = await upgrade();
      expect(updated.statusCode, updated.body).toBe(200);
      expect(owner.lifetime(bundle.supply.packageKey, original.id).active).toBe(false);
      const controlVersion = original.controlVersion + 1;
      expect(updated.json()).toMatchObject({
        id: original.id,
        controlVersion,
        observedState: 'installed_disabled'
      });
      const enable = (expectedControlVersion: number) =>
        app.inject({
          method: 'POST',
          url: api + '/installations/' + original.id + '/enable',
          payload: { expectedControlVersion, approvedDigest: bundle.supply.digest }
        });
      const stale = await enable(original.controlVersion);
      expect(stale.statusCode).toBe(409);
      expect(stale.json()).toMatchObject({ error: { code: 'cas_conflict' } });
      const expected = {
        installation: { id: original.id, controlVersion, desiredState: 'disabled' },
        revision: { digest: bundle.supply.digest },
        codeApproved: false
      };
      expect((await app.inject(api + '/installations')).json()).toMatchObject([expected]);
      const { installations } = (await app.inject(api + '/packages?include=installations')).json();
      expect(installations).toMatchObject([expected]);
      const [current] = installations;
      const enabled = await enable(current.installation.controlVersion);
      expect(enabled.statusCode, enabled.body).toBe(200);
      expect(enabled.json()).toMatchObject({ id: original.id, observedState: 'active' });
      expect(owner.lifetime(bundle.supply.packageKey, original.id).active).toBe(true);
      expect((await app.inject(api + '/installations')).json()).toMatchObject([
        { codeApproved: true }
      ]);
    } finally {
      await composition.dispose();
      await context.fiber.dispose();
      await app.close();
      await db.close();
      await rm(directory, { recursive: true, force: true });
    }
  }
);
