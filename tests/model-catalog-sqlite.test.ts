import { ensureTestLocalOwner } from './helpers/local-owner.js';
import { mkdtemp, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { SqliteDatabase } from '@keeco/storage';
import {
  CatalogError,
  SqlModelCatalogStore,
  openSqliteModelCatalogStore,
  type CatalogOwnerResolver,
  type ModelRecord,
  type ProviderRecord,
  type RouteRecord
} from '@keeco/model-gateway';

/**
 * Desktop model catalog (Stage A local persistence). The database is the
 * authority: rows are soft-deleted, identities are partial-unique per
 * (tenant, key, owner), reads are tenant-scoped, and a personal preference
 * fails closed without the A02 account resolver. Asserted here because every
 * routing/publication read above this store assumes exactly these semantics.
 */

const tenant = 'tenant-a';

let directory: string;
let database: SqliteDatabase;
let store: SqlModelCatalogStore;

const provider = (overrides: Partial<Omit<ProviderRecord, 'createdAt' | 'updatedAt'>> = {}) =>
  store.createProvider({
    id: 'p1',
    tenantId: tenant,
    providerKey: 'acme',
    name: 'Acme',
    baseUrl: 'https://api.acme.test/v1',
    credentialRef: 'sealed',
    rpmLimit: null,
    tpmLimit: null,
    spendLimitMicros: null,
    status: 'active',
    ownerUserId: null,
    ...overrides
  });

const model = (overrides: Partial<Omit<ModelRecord, 'createdAt' | 'updatedAt'>> = {}) =>
  store.createModel({
    id: 'm1',
    tenantId: tenant,
    providerId: 'p1',
    ownerUserId: null,
    modelId: 'acme/large',
    legacyModelIds: ['acme-legacy'],
    upstreamModelId: 'acme-large',
    upstreamModelName: null,
    baseModelName: null,
    name: 'Acme Large',
    modelVendor: 'acme',
    modelTypes: ['chat'],
    modelFeatures: [],
    protocolCapabilities: {},
    webSearchEnabled: false,
    contextLength: 128_000,
    maxOutputTokens: 8_192,
    modelSource: null,
    pricing: null,
    status: 'enabled',
    ...overrides
  });

const route = (
  overrides: Partial<Omit<RouteRecord, 'id' | 'createdAt' | 'updatedAt' | 'routeKind'>> = {}
) =>
  store.syncDefaultRoute({
    tenantId: tenant,
    modelCatalogId: 'm1',
    providerId: 'p1',
    upstreamModelId: 'acme-large',
    priority: 10,
    weight: 100,
    complianceTags: ['internal'],
    protocolCapabilities: {},
    protocol: 'openai.chat',
    status: 'enabled',
    ...overrides
  });

beforeEach(async () => {
  directory = await mkdtemp(join(tmpdir(), 'keeco-model-catalog-'));
  database = await SqliteDatabase.open(join(directory, 'catalog.db'));
  await ensureTestLocalOwner(database);
  store = await openSqliteModelCatalogStore(database);
});

afterEach(async () => {
  await database.close();
  await rm(directory, { recursive: true, force: true });
});

describe('providers', () => {
  it('stores directory capabilities across catalog instances and rejects stale connections', async () => {
    const created = await provider();
    if (created.outcome !== 'created') throw new Error('provider fixture was not created');
    const snapshot = {
      protocol: 'openai.chat',
      models: {
        'acme-large': ['image-input'],
        'acme-next': { capabilities: ['reasoning'], effort: { levels: ['low', 'max'] } }
      }
    } as const;
    await store.saveProviderCapabilities(created.provider, snapshot);
    const reopened = await openSqliteModelCatalogStore(database);
    expect(await reopened.listProviderCapabilities(created.provider)).toEqual([snapshot]);
    const current = await reopened.updateProvider(tenant, 'p1', { credentialRef: 'new-sealed' });
    expect(current).toBeTruthy();
    expect(await reopened.listProviderCapabilities(current!)).toEqual([]);
    await reopened.saveProviderCapabilities(current!, snapshot);
    await reopened.saveProviderCapabilities(created.provider, { ...snapshot, models: {} });
    expect(await reopened.listProviderCapabilities(current!)).toEqual([snapshot]);
  });

  it('persists provider aliases alongside existing connection data and supports clearing them', async () => {
    await provider();
    expect(await store.getProvider(tenant, 'p1')).not.toHaveProperty('alias');
    await store.updateProvider(tenant, 'p1', { alias: 'Primary' });
    const reopened = await openSqliteModelCatalogStore(database);
    expect(await reopened.getProvider(tenant, 'p1')).toMatchObject({
      name: 'Acme',
      alias: 'Primary',
      credentialRef: 'sealed'
    });
    await reopened.updateProvider(tenant, 'p1', { alias: null });
    expect(await store.getProvider(tenant, 'p1')).not.toHaveProperty('alias');
  });

  it('records the registration of connections saved before registrations were recorded', async () => {
    await provider({ baseUrl: 'https://api.deepseek.com/v1' });
    await provider({ id: 'p2', providerKey: 'custom', modelService: null });
    await database.query(
      `UPDATE model_providers SET model_service_pinned=0, model_service_id=NULL,
         model_service_endpoint=NULL, model_service_version=NULL, model_service_digest=NULL
         WHERE id='p1'`
    );
    expect(await store.getProvider(tenant, 'p1')).not.toHaveProperty('modelService');
    const reopened = await openSqliteModelCatalogStore(database);
    expect((await reopened.getProvider(tenant, 'p1'))?.modelService).toEqual({
      id: 'Model/keeco/deepseek',
      endpoint: 'deepseek',
      version: expect.any(String),
      digest: expect.stringMatching(/^sha256:/)
    });
    expect((await reopened.getProvider(tenant, 'p2'))?.modelService).toBeNull();
  });

  it('reads only the model resource owner content policy and retains it across catalog recreation', async () => {
    const policy = {
      dlpEnabled: true,
      dlpRules: [{ name: 'isolated', kind: 'contains', pattern: 'SECRET' }]
    };
    await database.query('INSERT INTO gateway_security_policies (tenant_id, policy) VALUES(?,?)', [
      tenant,
      JSON.stringify(policy)
    ]);
    expect((await store.getSecurityPolicy(tenant)).dlpEnabled).toBe(true);
    expect((await store.getSecurityPolicy('other')).dlpEnabled).toBe(false);
    const reopened = await openSqliteModelCatalogStore(database);
    expect(await reopened.getSecurityPolicy(tenant)).toMatchObject(policy);
    await database.query('UPDATE gateway_security_policies SET policy=? WHERE tenant_id=?', [
      'invalid-json',
      tenant
    ]);
    await expect(store.getSecurityPolicy(tenant)).rejects.toThrow();
  });
  it('is partial-unique per (tenant, providerKey, owner) and frees the key on delete', async () => {
    expect((await provider()).outcome).toBe('created');
    expect(await provider({ id: 'p2' })).toEqual({ outcome: 'conflict' });
    // A personal provider may reuse a platform key: identity includes the owner.
    expect((await provider({ id: 'p3', ownerUserId: 'user-1' })).outcome).toBe('created');

    expect(await store.deleteProvider(tenant, 'p1')).toBe('deleted');
    expect(await store.getProvider(tenant, 'p1')).toBeNull();
    expect(await provider({ id: 'p4' })).toMatchObject({ outcome: 'created' });
  });

  it('scopes every read and delete by tenant and owner', async () => {
    await provider({ id: 'p1', ownerUserId: 'user-1' });
    await provider({ id: 'p2' });
    expect(await store.getProvider('tenant-b', 'p1')).toBeNull();
    // An owner-scoped delete cannot touch another user's row.
    expect(await store.deleteProvider(tenant, 'p1', 'user-2')).toBe('missing');
    expect(await store.deleteProvider(tenant, 'p1', 'user-1')).toBe('deleted');
    expect(
      (
        await database.query(
          'SELECT credential_ref AS key FROM model_providers WHERE id=? AND deleted=1',
          ['p1']
        )
      ).rows[0]?.['key']
    ).toBe('');
    expect(await store.deleteProvider(tenant, 'p1', 'user-1')).toBe('missing');

    await provider({ id: 'p3', providerKey: 'beta' });
    expect((await store.listProviders(tenant, {})).map((row) => row.id).sort()).toEqual([
      'p2',
      'p3'
    ]);
    expect((await store.listProviders(tenant, { ownerUserId: null })).map((row) => row.id)).toEqual(
      ['p2', 'p3']
    );
  });
});

describe('models', () => {
  it('keeps one live model per (tenant, modelId, owner) and resolves identifiers', async () => {
    await provider();
    expect((await model()).outcome).toBe('created');
    expect(await model({ id: 'm2' })).toEqual({ outcome: 'conflict' });

    // Public id and legacy ids both resolve, case-insensitively.
    expect((await store.findModelsByIdentifier(tenant, 'ACME/LARGE')).map((row) => row.id)).toEqual(
      ['m1']
    );
    expect(
      (await store.findModelsByIdentifier(tenant, 'acme-legacy')).map((row) => row.id)
    ).toEqual(['m1']);
    expect(await store.findModelsByIdentifier(tenant, 'nope')).toEqual([]);

    await store.deleteModel(tenant, 'm1');
    expect(await store.findModelsByIdentifier(tenant, 'acme/large')).toEqual([]);
    expect((await model({ id: 'm3' })).outcome).toBe('created');
  });

  it('lists by provider/status and pages deterministically', async () => {
    await provider();
    await model({ id: 'm1', modelId: 'a/one' });
    await model({ id: 'm2', modelId: 'a/two', status: 'disabled' });
    await model({ id: 'm3', modelId: 'a/three' });
    expect((await store.listModels(tenant, { status: 'enabled' })).map((row) => row.id)).toEqual([
      'm1',
      'm3'
    ]);
    expect(
      (await store.listModels(tenant, { providerId: 'p1' })).map((row) => row.id)
    ).toHaveLength(3);
    expect(
      (await store.listModels(tenant, { page: { limit: 1, offset: 1 } })).map((row) => row.id)
    ).toEqual(['m2']);
  });

  it('applies a patch without changing omitted fields and keeps capacity explicit-null', async () => {
    await provider();
    await model();
    const updated = await store.updateModel(tenant, 'm1', {
      name: 'Renamed',
      contextLength: null
    });
    expect(updated).toMatchObject({
      name: 'Renamed',
      contextLength: null,
      maxOutputTokens: 8_192,
      modelId: 'acme/large'
    });
    expect(await store.updateModel('tenant-b', 'm1', { name: 'x' })).toBeNull();
  });
});

describe('routes', () => {
  it('keeps one default route per model and updates it in place', async () => {
    await provider();
    await model();
    const first = await route();
    expect(first).toMatchObject({ routeKind: 'catalog_default', priority: 10, weight: 100 });
    const second = await route({ priority: 5, protocol: 'anthropic.messages' });
    expect(second.id).toBe(first.id);
    expect(second).toMatchObject({ priority: 5, protocol: 'anthropic.messages' });
    expect(await store.listRoutes(tenant, 'm1')).toHaveLength(1);
  });

  it('refuses a manual route for an unknown model and orders by priority', async () => {
    await provider();
    await model();
    expect(
      await store.createManualRoute({
        tenantId: tenant,
        modelCatalogId: 'missing',
        providerId: 'p1',
        upstreamModelId: 'acme-large',
        priority: 1,
        weight: 1,
        complianceTags: [],
        protocolCapabilities: {},
        protocol: 'openai.chat',
        status: 'enabled'
      })
    ).toEqual({ outcome: 'not-found' });

    await route({ priority: 1 });
    const manual = await store.createManualRoute({
      tenantId: tenant,
      modelCatalogId: 'm1',
      providerId: 'p1',
      upstreamModelId: 'acme-large-alt',
      priority: 20,
      weight: 50,
      complianceTags: [],
      protocolCapabilities: {},
      protocol: 'openai.chat',
      status: 'enabled'
    });
    expect(manual.outcome).toBe('created');
    const routes = await store.listRoutes(tenant, 'm1');
    expect(routes.map((row) => [row.routeKind, row.priority])).toEqual([
      ['manual', 20],
      ['catalog_default', 1]
    ]);
    expect(await store.deleteRoute(tenant, routes[0]!.id)).toBe('deleted');
    expect(await store.listRoutes(tenant, 'm1')).toHaveLength(1);
  });
});

describe('grants and protocol checks', () => {
  it('deduplicates grants by (model, scope, subject)', async () => {
    const grant = (
      overrides: Partial<Omit<Parameters<typeof store.createGrant>[0], 'createdAt'>> = {}
    ) =>
      store.createGrant({
        id: 'g1',
        tenantId: tenant,
        modelCatalogId: 'm1',
        scope: 'team',
        subjectId: 'team-1',
        status: 'active',
        ...overrides
      });
    expect((await grant()).outcome).toBe('created');
    expect(await grant({ id: 'g2' })).toEqual({ outcome: 'conflict' });
    expect((await grant({ id: 'g3', scope: 'user' })).outcome).toBe('created');
    expect((await store.listGrants(tenant)).map((row) => row.id).sort()).toEqual(['g1', 'g3']);
    expect(await store.deleteGrant(tenant, 'g1')).toBe('deleted');
    expect((await grant({ id: 'g4' })).outcome).toBe('created');
  });

  it('lists protocol checks newest first up to the limit', async () => {
    const stored = [] as { id: string; upstreamRequestId: string | null }[];
    for (const [id, status] of [
      ['r1', 'passed'],
      ['r2', 'failed'],
      ['r3', 'passed']
    ] as const)
      stored.push(
        await store.appendProtocolCheck({
          tenantId: tenant,
          providerId: 'p1',
          actorUserId: 'user-1',
          protocol: 'probe',
          status,
          endpointPath: '/models',
          endpointExists: true,
          statusCode: 200,
          latencyMs: 12,
          upstreamRequestId: id,
          failureKind: null
        })
      );
    // Pin the clocks: three appends in one millisecond would tie on created_at.
    for (const [index, row] of stored.entries())
      await database.query('UPDATE provider_protocol_checks SET created_at=? WHERE id=?', [
        new Date(index + 1).toISOString(),
        row.id
      ]);
    const listed = await store.listProtocolChecks(tenant, 'p1', 2);
    expect(listed.map((row) => row.upstreamRequestId)).toEqual(['r3', 'r2']);
    expect(await store.listProtocolChecks(tenant, 'p1', 10)).toHaveLength(3);
    expect(await store.listProtocolChecks('tenant-b', 'p1', 2)).toEqual([]);
  });
});

describe('tenant catalog default', () => {
  it('accepts only an enabled platform model', async () => {
    await provider();
    await model();
    await model({ id: 'm_personal', modelId: 'acme/personal', ownerUserId: 'user-1' });
    await model({ id: 'm_disabled', modelId: 'acme/disabled', status: 'disabled' });

    for (const id of ['m_personal', 'm_disabled', 'missing']) {
      const failure = await store
        .setCatalogDefault(tenant, id, 'user-1')
        .catch((error: unknown) => error);
      expect(failure).toBeInstanceOf(CatalogError);
      expect((failure as CatalogError).httpStatus).toBe(409);
    }
    expect(await store.getCatalogDefault(tenant)).toBeNull();

    await store.setCatalogDefault(tenant, 'm1', 'user-1');
    expect(await store.getCatalogDefault(tenant)).toBe('m1');
    expect(await store.getCatalogDefault('tenant-b')).toBeNull();
  });
});

describe('personal preferences', () => {
  it('fails closed without the A02 account resolver', async () => {
    const failure = await store
      .savePreference({
        tenantId: tenant,
        userId: 'user-1',
        modelScope: 'personal',
        defaultModelId: 'm1',
        defaultModelName: null
      })
      .catch((error: unknown) => error);
    expect(failure).toBeInstanceOf(CatalogError);
    expect((failure as CatalogError).code).toBe('modelhub_unauthorized');
    expect(await store.getPreference(tenant, 'user-1', 'personal')).toBeNull();
  });

  it('stores preferences by the verified owner, not the raw user id', async () => {
    const accounts: CatalogOwnerResolver = {
      resolveOwnerId: async (_tenantId, userId) =>
        userId === 'user-1' ? 'owner-1' : userId === 'user-1-alt' ? 'owner-1' : null
    };
    const resolved = await openSqliteModelCatalogStore(database, accounts);
    const saved = await resolved.savePreference({
      tenantId: tenant,
      userId: 'user-1',
      modelScope: 'personal',
      defaultModelId: 'm1',
      defaultModelName: 'Acme Large'
    });
    expect(saved).toMatchObject({ modelScope: 'personal', defaultModelId: 'm1' });
    // An explicitly resolved alias reads the same local owner preference.
    expect(await resolved.getPreference(tenant, 'user-1-alt', 'personal')).toMatchObject({
      defaultModelId: 'm1',
      defaultModelName: 'Acme Large'
    });
    // An unresolvable identity gets nothing, never another owner's row.
    expect(await resolved.getPreference(tenant, 'ghost', 'personal')).toBeNull();
    const failure = await resolved
      .savePreference({
        tenantId: tenant,
        userId: 'ghost',
        modelScope: 'personal',
        defaultModelId: 'm2',
        defaultModelName: null
      })
      .catch((error: unknown) => error);
    expect((failure as CatalogError).httpStatus).toBe(403);
  });
});

it('retains bilingual model metadata through partial updates and database reopen', async () => {
  await provider();
  await model({
    name: 'general-model',
    description: 'Handle common tasks',
    i18n: {
      defaultLocale: 'zh-CN',
      translations: {
        'zh-CN': { name: '通用模型', description: '处理常见任务' },
        en: { name: 'General model', description: 'Handle common tasks' }
      }
    }
  });
  await store.updateModel(tenant, 'm1', {
    i18n: {
      defaultLocale: 'zh-CN',
      translations: { en: { name: 'Updated model', description: '' } }
    }
  });
  await database.close();
  database = await SqliteDatabase.open(join(directory, 'catalog.db'));
  store = await openSqliteModelCatalogStore(database);
  expect(await store.getModel(tenant, 'm1')).toMatchObject({
    name: 'general-model',
    description: 'Handle common tasks',
    i18n: {
      translations: {
        'zh-CN': { name: '通用模型', description: '处理常见任务' },
        en: { name: 'Updated model', description: '' }
      }
    },
    modelId: 'acme/large'
  });
});
