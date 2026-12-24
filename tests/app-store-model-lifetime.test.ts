import { testHost } from './helpers/app-store-preparation.js';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import { Context } from '@keeco/cordis';
import { newEntityId } from '@keeco/ids';
import {
  ModelCatalogService,
  ModelDescriptorRevisionService,
  ProviderCredentialResolver,
  ProviderProbe,
  TenantScopeModelAccessPolicy,
  openSqliteModelCatalogStore
} from '@keeco/model-gateway';
import { SecretsBox, generateMasterKey } from '@keeco/secrets';
import { ModelPublicationSource } from '@keeco/plugins/composition/bindings/model.publication';
import {
  pluginResourceRegistration,
  openComposition,
  sqliteOwnerRegistration
} from '@keeco/plugins/composition';
it('dispatches only the known model descriptor producer and refuses captured source calls after provider replacement', async () => {
  const root = await mkdtemp(join(tmpdir(), 'keeco-model-provider-'));
  const ctx = new Context();
  const composition = openComposition(ctx, [
    { id: 'db', name: '@keeco/storage-sqlite' },
    { id: 'store', name: '@keeco/plugin-platform/resources' }
  ]);
  try {
    await composition.mount(sqliteOwnerRegistration(join(root, 'isolated.sqlite')));
    const fiber = await composition.mount(pluginResourceRegistration({ sqlite: true }));
    const services = ctx.pluginResources,
      db = ctx.sqliteDatabase;
    const store = await openSqliteModelCatalogStore(db);
    const credentials = new ProviderCredentialResolver(
      new SecretsBox({ masterKey: generateMasterKey() })
    );
    const service = new ModelCatalogService(
      store,
      credentials,
      new ProviderProbe({ store, credentials }),
      new TenantScopeModelAccessPolicy(store)
    );
    const descriptors = new ModelDescriptorRevisionService(store);
    const owner = { kind: 'local-owner' as const, id: newEntityId() },
      scope = { tenantId: newEntityId(), userId: newEntityId() };
    const principal = {
      kind: 'local-owner' as const,
      ownerId: owner.id,
      deviceId: newEntityId(),
      scope,
      proof: {
        kind: 'loopback' as const,
        channel: 'trusted-host' as const,
        verifiedAt: new Date().toISOString()
      }
    };
    const source = new ModelPublicationSource(services.catalog, descriptors, {
      authorize: async () => true,
      ownerAvailable: async () => true
    });
    services.attachModelSource!(source);
    const sourceAuthor = { owner, author: owner, scope },
      actor = { ...scope, admin: false, sourceAuthor };
    const provider = await service.createProvider(actor, {
      providerKey: 'main',
      name: 'Provider',
      baseUrl: 'https://private.example.test/v1',
      apiKey: null
    });
    const model = await service.createModel(actor, {
      providerId: provider.id,
      modelId: 'lifetime',
      upstreamModelId: 'upstream',
      name: 'Lifecycle'
    });
    const revision = await descriptors.capture(sourceAuthor, model.id);
    const command = {
      principal,
      owner,
      tenantId: scope.tenantId,
      modelId: model.id,
      descriptorRevisionId: revision.id,
      idempotencyKey: 'first',
      visibility: 'owner' as const
    };
    const receipt = await source.publish(command);
    const input = {
      itemId: receipt.item.id,
      versionId: receipt.version.id,
      host: 'desktop' as const,
      versionPolicy: 'fixed' as const,
      configuration: [
        { itemId: receipt.item.id, values: { modelBinding: 'requires-authorization' } }
      ]
    };
    await expect(services.management.createPlan(owner, input, testHost)).rejects.toMatchObject({
      code: 'app_store_host_unavailable'
    });
    // Storage-only plan fixture: exercise source revalidation without claiming a host exists.
    const plan = await services.installations.createPlan(owner, input, testHost);
    await services.management.commit(owner, plan.id, 'initial');
    const mapped = await services.catalog.getSource(owner, receipt.item.id, receipt.version.id);
    const { itemId: _item, versionId: _version, ...definition } = mapped!;
    const corrupt = () =>
      db.query('UPDATE plugin_resource_source_revisions SET definition_json=? WHERE version_id=?', [
        JSON.stringify({ ...definition, sourceIdentity: 'unrecognized.producer' }),
        receipt.version.id
      ]);
    await expect(corrupt()).rejects.toThrow('app_store_source_immutable');
    // Deliberate stored-record corruption in this throwaway database exercises
    // producer dispatch independently of the immutable storage guard above.
    await db.query('DROP TRIGGER store_source_revision_immutable');
    await corrupt();
    await expect(services.management.commit(owner, plan.id, 'corrupt')).rejects.toMatchObject({
      code: 'app_store_admission_denied'
    });
    await db.query(
      'UPDATE plugin_resource_source_revisions SET definition_json=? WHERE version_id=?',
      [JSON.stringify(definition), receipt.version.id]
    );
    await fiber.dispose();
    await expect(source.publish(command)).rejects.toMatchObject({ code: 'app_store_unavailable' });
    const replacement = ctx.plugin(pluginResourceRegistration({ sqlite: true }).plugin);
    await replacement;
    await expect(source.publish(command)).rejects.toMatchObject({ code: 'app_store_unavailable' });
    await expect(
      ctx.pluginResources.management.commit(owner, plan.id, 'replacement')
    ).rejects.toMatchObject({
      code: 'app_store_unavailable'
    });
    expect((await db.query('SELECT COUNT(*) AS n FROM plugin_resource_versions')).rows[0]?.n).toBe(
      1
    );
    await replacement.dispose();
    expect((await db.query('SELECT 1 AS alive')).rows).toEqual([{ alive: 1 }]);
  } finally {
    await composition.dispose();
    await rm(root, { recursive: true, force: true });
  }
});
