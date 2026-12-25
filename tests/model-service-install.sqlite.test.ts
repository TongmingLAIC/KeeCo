import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import Fastify from 'fastify';
import { expect, it } from 'vitest';
import { newEntityId } from '@keeco/ids';
import { manifestPackageSupply } from '@keeco/imports/local-preview';
import { modelAdapterSource } from '@keeco/model-adapters/model-services/compile';
import { generateMasterKey, SecretsBox } from '@keeco/secrets';
import { SqliteDatabase } from '@keeco/storage';
import { ArtifactService, InMemoryArtifactMetaStore, InMemoryBlobStore } from '@keeco/artifacts';
import { openSqliteStandardPluginStore, StandardPluginService } from '@keeco/plugin-platform';
import {
  createNativeModelCall,
  gatewaySecurityPolicySchema,
  InMemoryModelCatalogStore,
  ModelCatalogService,
  ModelServiceOwner,
  ProviderCredentialResolver,
  ProviderProbe,
  readInstalledModelServicesFrom,
  syncModelServicePolicy,
  TenantScopeModelAccessPolicy
} from '@keeco/model-gateway';
import {
  matchModelServiceEndpoint,
  matchModelServiceRoute,
  modelServiceDirectory
} from '@keeco/contracts/omniroute/model-service-setup';
import { registerNativeMediaRoutes } from '../apps/api/src/gateway-native.js';
import { registerModelCatalogRoutes } from '../apps/api/src/model-catalog.js';
import { registerStandardPluginRoutes } from '../apps/api/src/standard-plugin-import.js';

const manifest = `apiVersion: keeco.dev/v1alpha1
kind: Model
metadata:
  namespace: acme
  name: inference
  version: 1.0.0
  title: Acme
  icon: icon.svg
  i18n: {zh-CN: {title: 艾克米}}
spec:
  credentials:
    key: {label: Acme Key, secret: true}
  endpoints:
    main:
      title: Acme
      baseUrl: 'https://inference.acme.example/v1'
      credentialOptions: [key]
      connection: {credentialUrl: 'https://console.acme.example/keys', modelIdHelp: 填写部署名称。}
  services:
    language:
      routes:
        acme-chat:
          endpoint: main
          protocol: openai.chat
          operations: {model.language.generate: 1.0.0}
          discovery: {mode: manual}
          parameterProfiles:
            - models: [acme-pro]
              profile:
                revision: acme-chat-1
                controls:
                  - id: thinking.enabled
                    label: Thinking
                    widget: toggle
                    bindings: [{target: body, path: enable_thinking}]
`;

const icon = '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 1 1"/>';
const policies = { getSecurityPolicy: async () => gatewaySecurityPolicySchema.parse({}) };

async function pluginHost() {
  const temporary = await mkdtemp(join(tmpdir(), 'keeco-model-service-install-'));
  const actor = { tenantId: newEntityId(), subjectId: newEntityId(), subjectKind: 'user' as const };
  const db = await SqliteDatabase.open(join(temporary, 'test.sqlite'));
  const owner = { kind: 'local-owner' as const, id: newEntityId() };
  const store = await openSqliteStandardPluginStore(db, async () => owner);
  const permissions = { trust: true, upgrade: true, disable: true };
  const service = new StandardPluginService(store, {
    artifacts: new ArtifactService(new InMemoryArtifactMetaStore(), new InMemoryBlobStore()),
    authority: {
      authorize: async (_, action) =>
        (action !== 'trust' || permissions.trust) &&
        (action !== 'upgrade' || permissions.upgrade) &&
        (action !== 'disable' || permissions.disable)
    },
    owners: { 'model-service': new ModelServiceOwner() }
  });
  const app = Fastify();
  registerStandardPluginRoutes(app, { service, resolveActor: () => actor });
  const post = (path: string, payload: Record<string, unknown>) =>
    app.inject({ method: 'POST', url: '/api/v1/standard-plugins' + path, payload });
  let release: (() => void) | undefined;
  const register = () => {
    const previous = release;
    release = readInstalledModelServicesFrom(service);
    previous?.();
    return release;
  };
  async function close() {
    release?.();
    modelServiceDirectory.configure(actor.tenantId, { installed: [], disabled: [] });
    await app.close();
    await db.close();
    await rm(temporary, { recursive: true, force: true });
  }
  return { app, actor, service, permissions, post, register, close };
}

it('installs a Model service for the organization and registers it only while enabled after review', async () => {
  const { actor, register, post, close } = await pluginHost();
  const address = 'https://inference.acme.example/v1';
  try {
    const imported = await post('/imports', {
      format: 'keeco-manifest',
      idempotencyKey: newEntityId(),
      files: [
        { path: 'keeco.yaml', contentBase64: Buffer.from(manifest).toString('base64') },
        { path: 'icon.svg', contentBase64: Buffer.from(icon).toString('base64') }
      ]
    });
    expect(imported.statusCode, imported.body).toBe(200);
    const revision = imported.json().revision;
    expect(revision.components).toMatchObject([{ kind: 'model-service' }]);

    const personal = await post('/installations', {
      packageId: revision.packageId,
      scopeKind: 'user',
      scopeId: actor.subjectId,
      idempotencyKey: newEntityId()
    });
    expect(personal.statusCode).not.toBe(200);
    const installed = await post('/installations', {
      packageId: revision.packageId,
      scopeKind: 'tenant',
      idempotencyKey: newEntityId()
    });
    expect(installed.statusCode, installed.body).toBe(200);
    const installation = installed.json();

    const unreviewed = await post(`/installations/${installation.id}/enable`, {
      expectedControlVersion: installation.controlVersion
    });
    expect(unreviewed.statusCode).toBe(409);
    expect(matchModelServiceEndpoint(address, actor.tenantId)).toBeUndefined();

    const enabled = await post(`/installations/${installation.id}/enable`, {
      expectedControlVersion: installation.controlVersion,
      approvedDigest: revision.digest
    });
    expect(enabled.statusCode, enabled.body).toBe(200);
    expect(matchModelServiceEndpoint(address, actor.tenantId)?.service).toMatchObject({
      id: 'Model/acme/inference',
      source: 'installed'
    });
    expect(matchModelServiceEndpoint(address)).toBeUndefined();
    expect(matchModelServiceEndpoint(address, actor.tenantId)?.service).toMatchObject({
      titles: { 'zh-CN': '艾克米' },
      presentation: { icon: 'data:image/svg+xml;base64,' + Buffer.from(icon).toString('base64') }
    });
    expect(matchModelServiceEndpoint(address, actor.tenantId)?.endpoint.connection).toEqual({
      credentialUrl: 'https://console.acme.example/keys',
      modelIdHelp: '填写部署名称。'
    });

    // Another process of the same host learns of the installation from the platform.
    modelServiceDirectory.configure(actor.tenantId, { installed: [] });
    const detach = register();
    await syncModelServicePolicy(policies, actor.tenantId);
    expect(matchModelServiceEndpoint(address, actor.tenantId)?.service.id).toBe(
      'Model/acme/inference'
    );
    expect(
      matchModelServiceRoute(address, 'openai.chat', actor.tenantId)?.parameterProfiles
    ).toMatchObject([{ models: ['acme-pro'], profile: { revision: 'acme-chat-1' } }]);
    const held = modelServiceDirectory.installed(actor.tenantId);
    detach();
    expect(matchModelServiceEndpoint(address, actor.tenantId)).toBeUndefined();
    register();
    await syncModelServicePolicy(policies, actor.tenantId);
    expect(modelServiceDirectory.installed(actor.tenantId)).toEqual(held);

    const disabled = await post(`/installations/${installation.id}/disable`, {
      expectedControlVersion: enabled.json().controlVersion
    });
    expect(disabled.statusCode, disabled.body).toBe(200);
    expect(matchModelServiceEndpoint(address, actor.tenantId)).toBeUndefined();

    // A process still holding the registration drops it once it reads the platform again.
    modelServiceDirectory.configure(actor.tenantId, { installed: held });
    register();
    await syncModelServicePolicy(policies, actor.tenantId);
    expect(matchModelServiceEndpoint(address, actor.tenantId)).toBeUndefined();
  } finally {
    await close();
  }
  await expect(syncModelServicePolicy(policies, actor.tenantId, true)).resolves.toBeUndefined();
});

it('keeps a replacement source authoritative until it closes', async () => {
  const tenant = newEntityId();
  const source = {
    async activeComponents(): Promise<never> {
      throw Error('plugin storage unavailable');
    }
  };
  const previous = readInstalledModelServicesFrom(source);
  const current = readInstalledModelServicesFrom(source);
  previous();
  try {
    await expect(syncModelServicePolicy(policies, tenant)).rejects.toThrow(
      'plugin storage unavailable'
    );
  } finally {
    current();
  }
  await expect(syncModelServicePolicy(policies, tenant, true)).resolves.toBeUndefined();
});

it('approves the exact Atlas script and restores its executable routes without publishing code', async () => {
  const files = await Promise.all(
    ['keeco.yaml', 'adapter.js'].map(async (path) => ({
      path,
      content: await readFile(join('examples/model-provider', path))
    }))
  );
  const preview = manifestPackageSupply(files);
  const changed = manifestPackageSupply(
    files.map((file) =>
      file.path === 'adapter.js'
        ? { ...file, content: Buffer.concat([file.content, Buffer.from('\n')]) }
        : file
    )
  );
  expect(changed.digest).not.toBe(preview.digest);
  const { app, actor, service, register, permissions, post, close } = await pluginHost();
  const address = 'https://api.atlas.example/v1';
  const current = () => matchModelServiceRoute(address, 'model.extension', actor.tenantId);
  const safe = (body: string) => {
    expect(body).not.toMatch(/adapterModules|globalThis\.request/);
    expect(body).not.toContain(files[1]!.content.toString('base64'));
  };
  const get = async (url: string) => {
    const response = await app.inject({ method: 'GET', url });
    expect(response.statusCode, response.body).toBe(200);
    safe(response.body);
    return response.json();
  };
  try {
    const store = new InMemoryModelCatalogStore();
    const credentials = new ProviderCredentialResolver(
      new SecretsBox({ masterKey: generateMasterKey() })
    );
    const policy = new TenantScopeModelAccessPolicy(store);
    const catalog = new ModelCatalogService(
      store,
      credentials,
      new ProviderProbe({
        store,
        credentials,
        fetchImpl: async () => {
          throw Error('Unexpected request');
        }
      }),
      policy
    );
    const member = { tenantId: actor.tenantId, userId: actor.subjectId, admin: false };
    registerModelCatalogRoutes(app, { service: catalog, resolveActor: () => member });
    const requests: string[] = [];
    registerNativeMediaRoutes(app, '/api/self/v1/gateway', async () => member, {
      nativeCall: createNativeModelCall({
        store,
        policy,
        credentials,
        fetchImpl: async (url) => {
          requests.push(String(url));
          return Response.json({ category: 'news' });
        }
      })
    });
    const upload = {
      format: 'keeco-manifest',
      checkForReplacement: true,
      files: files.map(({ path, content }) => ({ path, contentBase64: content.toString('base64') }))
    };
    const importAtlas = () => post('/imports', { ...upload, idempotencyKey: newEntityId() });
    const imported = await importAtlas();
    expect(imported.statusCode, imported.body).toBe(200);
    safe(imported.body);
    const { revision } = imported.json();
    expect(revision).toMatchObject({
      digest: preview.digest,
      components: [{ kind: 'model-service', assetPaths: ['keeco.yaml', 'adapter.js'] }]
    });
    const installed = await post('/installations', {
      packageId: revision.packageId,
      scopeKind: 'tenant',
      idempotencyKey: newEntityId()
    });
    expect(installed.statusCode, installed.body).toBe(200);
    const { id, controlVersion } = installed.json();
    permissions.upgrade = false;
    const hidden = await importAtlas();
    expect(hidden.statusCode, hidden.body).toBe(409);
    expect(hidden.json().error).not.toHaveProperty('installation');
    permissions.upgrade = true;
    const duplicate = await importAtlas();
    expect(duplicate.statusCode, duplicate.body).toBe(409);
    expect(duplicate.json().error).toMatchObject({
      alreadyInstalled: true,
      installation: { id, controlVersion, packageId: revision.packageId }
    });
    const enable = (approvedDigest: string) =>
      post(`/installations/${id}/enable`, {
        expectedControlVersion: controlVersion,
        approvedDigest
      });
    expect((await enable(changed.digest)).statusCode).toBe(409);
    permissions.trust = false;
    expect((await enable(preview.digest)).statusCode).toBe(403);
    expect(current()).toBeUndefined();
    permissions.trust = true;
    const enabled = await enable(preview.digest);
    expect(enabled.statusCode, enabled.body).toBe(200);
    expect(current()?.adapter?.protocol).toBe('atlas.classify');
    expect(matchModelServiceEndpoint(address, newEntityId())).toBeUndefined();

    modelServiceDirectory.configure(actor.tenantId, { installed: [] });
    register();
    const services = await get('/api/self/v1/maas/model-services');
    expect(services.data.installed).toMatchObject([{ service: { id: 'Model/example/atlas' } }]);
    const route = current()!;
    expect(route.operationSchemas?.['model.topic']?.input.type).toBe('object');
    expect(modelAdapterSource(route)).toBe(files[1]!.content.toString());
    for (const path of ['packages', 'installations', `installations/${id}`])
      await get('/api/v1/standard-plugins/' + path);
    const create = async (path: string, payload: Record<string, unknown>) => {
      const res = await app.inject({ method: 'POST', url: '/api/self/v1/maas/' + path, payload });
      expect(res.statusCode, res.body).toBe(201);
      safe(res.body);
      return res.json().data;
    };
    const provider = await create('providers', {
      providerKey: 'atlas',
      name: 'Atlas',
      baseUrl: address,
      apiKey: 'test-only'
    });
    const model = await create('models', {
      providerId: provider.id,
      name: 'Atlas',
      modelId: 'atlas-topic',
      upstreamModelId: 'atlas',
      protocol: 'model.extension'
    });
    const call = () =>
      app.inject({
        method: 'POST',
        url: '/api/self/v1/gateway/operations',
        payload: {
          model: model.id,
          operation: 'model.topic',
          version: '1.0.0',
          input: { text: 'hello' }
        }
      });
    const result = await call();
    expect(result.statusCode, result.body).toBe(200);
    expect(result.json()).toEqual({ label: 'news' });
    const interfaces = '/api/self/v1/maas/providers/interfaces?id=' + provider.id;
    expect((await get(interfaces)).data.routes).toContainEqual(
      expect.objectContaining({
        adapterProtocol: 'atlas.classify',
        contracts: { 'model.topic': '1.0.0' },
        wireOperations: [expect.objectContaining({ path: '/classify', method: 'POST' })]
      })
    );
    permissions.disable = false;
    await expect(
      service.setCodeApproval(actor, revision.packageId, revision.digest, false)
    ).rejects.toMatchObject({ code: 'unauthorized' });
    expect((await call()).statusCode).toBe(503);
    expect(requests).toEqual([address + '/classify']);
    permissions.disable = true;
    const disabled = await post(`/installations/${id}/disable`, {
      expectedControlVersion: enabled.json().controlVersion
    });
    expect(disabled.statusCode, disabled.body).toBe(200);
    expect(current()).toBeUndefined();
    expect((await call()).statusCode).toBe(503);
    expect(requests).toEqual([address + '/classify']);
    expect((await get(interfaces)).data).toMatchObject({
      identity: { match: 'unavailable' },
      routes: []
    });
  } finally {
    await close();
  }
});

it.each([
  'function bad(',
  'globalThis.response = 42',
  'globalThis.request = class {}',
  'delete globalThis.event',
  'delete globalThis.directory',
  'delete globalThis.poll'
])('keeps Atlas inactive when an approved module is invalid or incomplete (%s)', async (change) => {
  const { actor, service, close } = await pluginHost();
  try {
    const yaml = (await readFile('examples/model-provider/keeco.yaml', 'utf8')).replace(
      'path: /classify',
      'path: /classify\n            poll: {path: /status, intervalMs: 500, maxAttempts: 2}'
    );
    const original = await readFile('examples/model-provider/adapter.js', 'utf8');
    const source = original + '\nglobalThis.poll = function () {};\n' + change;
    const preview = manifestPackageSupply([
      { path: 'keeco.yaml', content: Buffer.from(yaml) },
      { path: 'adapter.js', content: Buffer.from(source) }
    ]);
    const { packageId, digest } = await service.importPackage(actor, preview, newEntityId());
    const row = await service.install(actor, { packageId, idempotencyKey: newEntityId() });
    const result = await service.enable(actor, row.id, row.controlVersion, digest);
    expect(result.observedState).toBe('failed');
    expect(await service.activeComponents(actor.tenantId, 'model-service')).toEqual([]);
    expect(
      matchModelServiceEndpoint('https://api.atlas.example/v1', actor.tenantId)
    ).toBeUndefined();
  } finally {
    await close();
  }
});
