import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { SqliteDatabase } from '@keeco/storage';
import { newEntityId } from '@keeco/ids';
import { InMemoryModelCatalogStore } from '../packages/model-gateway/src/catalog/memory.js';
import { SqliteModelCatalogStore } from '../packages/model-gateway/src/catalog/sqlite.js';
import type { ModelCatalogStore } from '../packages/model-gateway/src/catalog/port.js';
import type { ModelRecord, ProviderRecord } from '../packages/model-gateway/src/catalog/types.js';

const cleanup: (() => Promise<unknown>)[] = [];
afterEach(async () => {
  for (const close of cleanup.splice(0).reverse()) await close();
});

async function createSqliteStore() {
  const root = await mkdtemp(join(tmpdir(), 'keeco-catalog-cascade-'));
  cleanup.push(() => rm(root, { recursive: true, force: true }));
  const db = await SqliteDatabase.open(join(root, 'isolated.sqlite'));
  cleanup.push(() => db.close());
  const store = new SqliteModelCatalogStore(db);
  await store.initialize();
  return { store, db };
}

function makeProvider(
  tenantId: string,
  providerKey: string,
  ownerUserId: string | null = null
): Omit<ProviderRecord, 'createdAt' | 'updatedAt'> {
  return {
    id: newEntityId(),
    tenantId,
    ownerUserId,
    providerKey,
    name: providerKey,
    baseUrl: 'https://api.example.com/v1',
    credentialRef: 'secret:test',
    rpmLimit: null,
    tpmLimit: null,
    spendLimitMicros: null,
    status: 'active'
  };
}

function makeModel(
  tenantId: string,
  providerId: string,
  modelId: string,
  ownerUserId: string | null = null
): Omit<ModelRecord, 'createdAt' | 'updatedAt'> {
  return {
    id: newEntityId(),
    tenantId,
    providerId,
    ownerUserId,
    modelId,
    legacyModelIds: [],
    upstreamModelId: modelId,
    upstreamModelName: modelId,
    baseModelName: modelId,
    name: modelId,
    modelVendor: 'openai',
    modelTypes: ['llm'],
    modelFeatures: [],
    protocolCapabilities: null,
    webSearchEnabled: false,
    contextLength: 128_000,
    maxOutputTokens: 4096,
    modelSource: 'manual',
    pricing: null,
    status: 'enabled',
    description: ''
  };
}

async function seedCatalog(store: ModelCatalogStore) {
  const tenantId = newEntityId();
  const p1 = makeProvider(tenantId, 'provider-1');
  const p2 = makeProvider(tenantId, 'provider-2');
  await store.createProvider(p1);
  await store.createProvider(p2);

  // m1 only routes through p1
  const m1 = makeModel(tenantId, p1.id, 'only-on-p1');
  await store.createModel(m1);
  await store.syncDefaultRoute({
    tenantId,
    modelCatalogId: m1.id,
    providerId: p1.id,
    upstreamModelId: 'only-on-p1',
    priority: 100,
    weight: 100,
    complianceTags: [],
    protocolCapabilities: null,
    protocol: 'openai.chat',
    status: 'enabled'
  });

  // m2 was created under p1, but also has a manual route on p2
  const m2 = makeModel(tenantId, p1.id, 'shared-p1-and-p2');
  await store.createModel(m2);
  await store.syncDefaultRoute({
    tenantId,
    modelCatalogId: m2.id,
    providerId: p1.id,
    upstreamModelId: 'shared-p1-and-p2',
    priority: 100,
    weight: 100,
    complianceTags: [],
    protocolCapabilities: null,
    protocol: 'openai.chat',
    status: 'enabled'
  });
  await store.createManualRoute({
    tenantId,
    modelCatalogId: m2.id,
    providerId: p2.id,
    upstreamModelId: 'shared-p1-and-p2-backup',
    priority: 200,
    weight: 100,
    complianceTags: [],
    protocolCapabilities: null,
    protocol: 'openai.chat',
    status: 'enabled'
  });

  // m3 only routes through p2
  const m3 = makeModel(tenantId, p2.id, 'only-on-p2');
  await store.createModel(m3);
  await store.syncDefaultRoute({
    tenantId,
    modelCatalogId: m3.id,
    providerId: p2.id,
    upstreamModelId: 'only-on-p2',
    priority: 100,
    weight: 100,
    complianceTags: [],
    protocolCapabilities: null,
    protocol: 'openai.chat',
    status: 'enabled'
  });

  return { tenantId, p1, p2, m1, m2, m3 };
}

describe.each([
  ['sqlite', async () => (await createSqliteStore()).store],
  ['memory', async () => new InMemoryModelCatalogStore()]
])('model catalog cascade delete (%s)', (_kind, makeStore) => {
  it('deletes routes and single-provider models on deleteProvider while preserving multi-provider models', async () => {
    const store = await makeStore();
    const { tenantId, p1, p2, m1, m2, m3 } = await seedCatalog(store);

    expect(await store.deleteProvider(tenantId, p1.id)).toBe('deleted');

    // m1 had only p1 routes -> removed along with its route
    expect(await store.getModel(tenantId, m1.id)).toBeNull();
    expect(await store.listRoutes(tenantId, m1.id)).toEqual([]);

    // m2 still has a route on p2 -> preserved, with only the p2 route remaining
    expect(await store.getModel(tenantId, m2.id)).not.toBeNull();
    const m2Routes = await store.listRoutes(tenantId, m2.id);
    expect(m2Routes).toHaveLength(1);
    expect(m2Routes[0]!.providerId).toBe(p2.id);

    // m3 on p2 is untouched
    expect(await store.getModel(tenantId, m3.id)).not.toBeNull();
    expect(await store.listRoutes(tenantId, m3.id)).toHaveLength(1);

    const listedIds = (await store.listModels(tenantId)).map((m) => m.id);
    expect(listedIds).not.toContain(m1.id);
    expect(listedIds).toContain(m2.id);
    expect(listedIds).toContain(m3.id);
  });

  it('deletes all routes belonging to a model on deleteModel', async () => {
    const store = await makeStore();
    const { tenantId, m2, m3 } = await seedCatalog(store);

    expect(await store.listRoutes(tenantId, m2.id)).toHaveLength(2);
    expect(await store.deleteModel(tenantId, m2.id)).toBe('deleted');

    expect(await store.getModel(tenantId, m2.id)).toBeNull();
    expect(await store.listRoutes(tenantId, m2.id)).toEqual([]);
    // Routes for other models remain intact
    expect(await store.listRoutes(tenantId, m3.id)).toHaveLength(1);
  });
});
