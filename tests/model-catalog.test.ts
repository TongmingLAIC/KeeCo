import { migrateTestSchema, dropTestSchema } from './helpers/bounded-test-database.js';
import { randomBytes } from 'node:crypto';
import { existsSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import type { Pool } from 'pg';
import { loadConfig } from '@keeco/config';
import { newEntityId } from '@keeco/ids';
import { SqliteDatabase, createPool, postgresEngine } from '@keeco/storage';
import { SecretsBox, generateMasterKey } from '@keeco/secrets';
import {
  applyModelServicePolicy,
  CatalogError,
  gatewaySecurityPolicySchema,
  InMemoryModelCatalogStore,
  ModelCatalogService,
  SqlModelCatalogStore,
  openSqliteModelCatalogStore,
  ProviderCredentialResolver,
  ProviderProbe,
  TenantScopeModelAccessPolicy,
  createDatabaseModelClient,
  maskApiKey,
  resolveAuthorizedModel,
  type CatalogActor,
  type ModelCatalogStore
} from '@keeco/model-gateway';
import { ensureTestLocalOwner } from './helpers/local-owner.js';
import { dropTestSchema, migrateTestSchema } from './helpers/bounded-test-database.js';

/**
 * P03 contract suite. Runs against the in-memory store, the SQLite store and, when
 * .local/test-database.yaml exists, the PostgreSQL store over all current migrations.
 * Plaintext key material must never appear in views, records, or error text —
 * the CANARY assertions enforce that end to end.
 */

const GO_KEY = 'AQIDBAUGBwgJCgsMDQ4PEBESExQVFhcYGRobHB0eHyA=';
// Sealed by the legacy Go box under GO_KEY (pinned vector from tests/secrets.test.ts).
const GO_LEGACY_PROVIDER_KEY = {
  ciphertext: 'yMnKy8zNzs/Q0dLT9LT4tMPi6f23SFJ0BMQMQ5s7DzBveyDV2jAoKxGiy8QWNsFtgkt9',
  plaintext: 'linkeedeck-compat-probe'
};
const CANARY = 'sk-live-do-not-leak-1234';

const TENANT_A = newEntityId();
const TENANT_B = newEntityId();
const USER_A_ID = newEntityId();
const USER_B_ID = newEntityId();
const ADMIN_A_ID = newEntityId();
const ADMIN_B_ID = newEntityId();

const ADMIN_T1: CatalogActor = {
  tenantId: TENANT_A,
  userId: ADMIN_A_ID,
  admin: true,
  managementScope: 'platform'
};
const USER_A: CatalogActor = { tenantId: TENANT_A, userId: USER_A_ID, admin: false };
const USER_B: CatalogActor = { tenantId: TENANT_A, userId: USER_B_ID, admin: false };
const ADMIN_T2: CatalogActor = {
  tenantId: TENANT_B,
  userId: ADMIN_B_ID,
  admin: true,
  managementScope: 'platform'
};

interface Harness {
  store: ModelCatalogStore;
  service: ModelCatalogService;
  credentials: ProviderCredentialResolver;
  box: SecretsBox;
  fakeFetch: { impl: typeof fetch };
}

function harness(store: ModelCatalogStore, box = new SecretsBox({ masterKey: GO_KEY })): Harness {
  const credentials = new ProviderCredentialResolver(box);
  const fakeFetch = { impl: fetch as typeof fetch };
  const probe = new ProviderProbe({
    store,
    credentials,
    fetchImpl: ((input: string | URL | Request, init?: RequestInit) =>
      fakeFetch.impl(input, init)) as typeof fetch
  });
  const policy = new TenantScopeModelAccessPolicy(store);
  const service = new ModelCatalogService(store, credentials, probe, policy);
  return { store, service, credentials, box, fakeFetch };
}

const json = (status: number, body: unknown): Response =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });

async function seedPlatformModel(
  service: ModelCatalogService,
  overrides: { modelId?: string; legacyModelIds?: string[]; apiKey?: string } = {}
): Promise<{ providerId: string; modelId: string }> {
  const provider = await service.createProvider(ADMIN_T1, {
    providerKey: 'openai-main',
    name: 'OpenAI',
    baseUrl: 'https://provider.example.com/v1',
    apiKey: overrides.apiKey ?? 'sk-test-abcdef1234',
    rpmLimit: null,
    tpmLimit: null
  });
  const model = await service.createModel(ADMIN_T1, {
    providerId: provider.id,
    modelId: overrides.modelId ?? 'gpt-pro',
    legacyModelIds: overrides.legacyModelIds ?? ['gpt-4-legacy'],
    upstreamModelId: 'gpt-pro-upstream',
    name: 'GPT Pro',
    protocol: 'openai.chat'
  });
  return { providerId: provider.id, modelId: model.id };
}

function catalogContract(
  name: string,
  makeStore: () => Promise<ModelCatalogStore>,
  cleanup?: () => Promise<void>
): void {
  describe(name, () => {
    let h: Harness;
    beforeEach(async () => {
      await cleanup?.();
      h = harness(await makeStore());
    });

    it('clears explicitly unknown capacities while preserving omitted fields and pricing', async () => {
      const { modelId } = await seedPlatformModel(h.service);
      await h.service.updateModel(ADMIN_T1, modelId, {
        contextLength: 1000000,
        maxOutputTokens: 48000
      });
      const before = await h.store.getModel(TENANT_A, modelId);
      await h.service.updateModel(ADMIN_T1, modelId, { maxOutputTokens: null });
      const outputUnknown = await h.store.getModel(TENANT_A, modelId);
      expect(outputUnknown).toMatchObject({ contextLength: 1000000, maxOutputTokens: null });
      expect(outputUnknown?.pricing).toEqual(before?.pricing);
      expect(outputUnknown?.providerId).toBe(before?.providerId);
      await h.service.updateModel(ADMIN_T1, modelId, { contextLength: null });
      expect(await h.store.getModel(TENANT_A, modelId)).toMatchObject({
        contextLength: null,
        maxOutputTokens: null
      });
    });

    it('masks credentials in every provider view (plaintext and ciphertext absent)', async () => {
      const provider = await h.service.createProvider(ADMIN_T1, {
        providerKey: 'openai-main',
        name: 'OpenAI',
        baseUrl: 'https://provider.example.com/v1',
        apiKey: CANARY,
        rpmLimit: 600,
        tpmLimit: null
      });
      expect(provider.hasCredential).toBe(true);
      expect(provider.credentialStatus).toBe('ok');
      expect(provider.apiKeyPreview).toBe('sk***34');
      const serialized = JSON.stringify(provider);
      expect(serialized).not.toContain(CANARY);
      expect(serialized).not.toContain('credentialRef');
      const listed = await h.service.listProviders(ADMIN_T1, 'platform');
      expect(JSON.stringify(listed)).not.toContain(CANARY);
      expect(maskApiKey('ab')).toBe('**');
      expect(maskApiKey('abcd')).toBe('****');
      expect(maskApiKey('abcde')).toBe('ab***de');
    });

    it('keeps the stored credential when an update omits apiKey, reseals when present', async () => {
      const provider = await h.service.createProvider(ADMIN_T1, {
        providerKey: 'openai-main',
        name: 'OpenAI',
        baseUrl: 'https://provider.example.com/v1',
        apiKey: 'sk-first-key-0001',
        rpmLimit: null,
        tpmLimit: null
      });
      const renamed = await h.service.updateProvider(ADMIN_T1, provider.id, { name: 'Renamed' });
      expect(renamed.apiKeyPreview).toBe('sk***01');
      const rotated = await h.service.updateProvider(ADMIN_T1, provider.id, {
        apiKey: 'sk-second-key-0002'
      });
      expect(rotated.apiKeyPreview).toBe('sk***02');
      const stored = (await h.store.getProvider(TENANT_A, provider.id))!;
      for (const change of [
        { id: 'other' },
        { tenantId: 'other' },
        { baseUrl: 'https://other.invalid' }
      ]) {
        expect(() => h.credentials.resolve({ ...stored, ...change })).toThrow();
      }
      await expect(
        h.service.updateProvider(ADMIN_T1, provider.id, { baseUrl: 'https://other.invalid' })
      ).rejects.toMatchObject({ httpStatus: 400 });
      expect(
        (
          await h.service.updateProvider(ADMIN_T1, provider.id, {
            baseUrl: 'https://other.invalid',
            apiKey: 'new-destination-03'
          })
        ).apiKeyPreview
      ).toBe('ne***03');
    });

    it('rejects duplicate provider keys per scope but allows them across scopes', async () => {
      await seedPlatformModel(h.service);
      await expect(
        h.service.createProvider(ADMIN_T1, {
          providerKey: 'openai-main',
          name: 'Duplicate',
          baseUrl: 'https://other.example.com/v1',
          apiKey: 'sk-other',
          rpmLimit: null,
          tpmLimit: null
        })
      ).rejects.toMatchObject({ code: 'modelhub_conflict' });
      // Same key is fine for a different owner (MaaS) and a different tenant.
      const own = await h.service.createProvider(USER_A, {
        providerKey: 'openai-main',
        name: 'My own',
        baseUrl: 'https://mine.example.com/v1',
        apiKey: 'sk-mine',
        rpmLimit: null,
        tpmLimit: null
      });
      expect(own.ownerUserId).toBe(USER_A_ID);
      await expect(
        h.service.createProvider(ADMIN_T2, {
          providerKey: 'openai-main',
          name: 'T2',
          baseUrl: 'https://t2.example.com/v1',
          apiKey: 'sk-t2',
          rpmLimit: null,
          tpmLimit: null
        })
      ).resolves.toMatchObject({ ownerUserId: null });
    });

    it('isolates tenants: t2 cannot read, update, or delete t1 rows', async () => {
      const seeded = await seedPlatformModel(h.service);
      await expect(h.service.getProvider(ADMIN_T2, seeded.providerId)).rejects.toMatchObject({
        code: 'modelhub_not_found'
      });
      await expect(
        h.service.updateProvider(ADMIN_T2, seeded.providerId, { name: 'Hijack' })
      ).rejects.toMatchObject({ code: 'modelhub_not_found' });
      await expect(h.service.deleteProvider(ADMIN_T2, seeded.providerId)).rejects.toMatchObject({
        code: 'modelhub_not_found'
      });
      await expect(h.service.listModels(ADMIN_T2, 'platform')).resolves.toHaveLength(0);
    });

    it('scopes ownership: other users and platform scope cannot touch a private provider', async () => {
      const own = await h.service.createProvider(USER_A, {
        providerKey: 'mine',
        name: 'Mine',
        baseUrl: 'https://mine.example.com/v1',
        apiKey: 'sk-mine',
        rpmLimit: null,
        tpmLimit: null
      });
      await expect(h.service.getProvider(USER_B, own.id)).rejects.toMatchObject({
        code: 'modelhub_not_found'
      });
      await expect(h.service.deleteProvider(USER_B, own.id)).rejects.toMatchObject({
        code: 'modelhub_not_found'
      });
      // Explicit platform scope addresses owner IS NULL rows only.
      await expect(
        h.service.updateProvider(ADMIN_T1, own.id, { name: 'Nope' })
      ).rejects.toMatchObject({ code: 'modelhub_not_found' });
    });

    it('defaults to personal ownership even for administrators and confines route mutations', async () => {
      const person: CatalogActor = { tenantId: TENANT_A, userId: ADMIN_A_ID, admin: true };
      const own = await h.service.createProvider(person, {
        providerKey: 'own-admin',
        name: 'Own',
        baseUrl: 'https://example.invalid/v1',
        apiKey: 'fixture'
      });
      expect(own.ownerUserId).toBe(person.userId);
      const model = await h.service.createModel(person, {
        providerId: own.id,
        modelId: 'own-admin',
        upstreamModelId: 'upstream',
        name: 'Own'
      });
      const route = (await h.service.listRoutes(person, model.id))[0]!;
      await expect(
        h.service.updateRoute(ADMIN_T1, route.id, { priority: 200 })
      ).rejects.toMatchObject({ code: 'modelhub_not_found' });
      await expect(h.service.deleteRoute(ADMIN_T1, route.id)).rejects.toMatchObject({
        code: 'modelhub_not_found'
      });
      const shared = await seedPlatformModel(h.service);
      await expect(
        h.service.createManualRoute(ADMIN_T1, {
          modelCatalogId: shared.modelId,
          providerId: own.id,
          upstreamModelId: 'stolen'
        })
      ).rejects.toMatchObject({ code: 'modelhub_not_found' });
      await expect(
        h.service.updateRoute(person, route.id, { providerId: shared.providerId })
      ).rejects.toMatchObject({ code: 'modelhub_not_found' });
      expect((await h.service.listRoutes(person, model.id))[0]).toMatchObject({
        id: route.id,
        priority: 100,
        providerId: own.id
      });
      // Role changes leave the personal resource and its access intact.
      const member = { ...person, admin: false };
      expect(
        (await h.service.updateProvider(member, own.id, { name: 'Still mine' })).ownerUserId
      ).toBe(person.userId);
      await expect(h.service.getAvailableModel(USER_B, shared.modelId)).resolves.toMatchObject({
        id: shared.modelId
      });
      await expect(h.service.getAvailableModel(USER_B, model.id)).rejects.toMatchObject({
        code: 'modelhub_not_found'
      });
    });

    it('resolves identifiers case-insensitively through model_id and legacy ids', async () => {
      const seeded = await seedPlatformModel(h.service);
      const policy = new TenantScopeModelAccessPolicy(h.store);
      const byPublic = await resolveAuthorizedModel(
        h.store,
        policy,
        { tenantId: TENANT_A, userId: USER_A_ID },
        'GPT-PRO'
      );
      expect(byPublic.model.id).toBe(seeded.modelId);
      const byLegacy = await resolveAuthorizedModel(
        h.store,
        policy,
        { tenantId: TENANT_A, userId: USER_B_ID },
        'gpt-4-legacy'
      );
      expect(byLegacy.model.id).toBe(seeded.modelId);
      const byCatalogId = await resolveAuthorizedModel(
        h.store,
        policy,
        { tenantId: TENANT_A, userId: USER_A_ID },
        seeded.modelId
      );
      expect(byCatalogId.model.id).toBe(seeded.modelId);
      await expect(
        resolveAuthorizedModel(
          h.store,
          policy,
          { tenantId: TENANT_A, userId: USER_A_ID },
          'missing'
        )
      ).rejects.toMatchObject({ code: 'modelhub_not_found' });
      await expect(
        resolveAuthorizedModel(
          h.store,
          policy,
          { tenantId: TENANT_B, userId: USER_A_ID },
          'gpt-pro'
        )
      ).rejects.toMatchObject({ code: 'modelhub_not_found' });
      await expect(
        resolveAuthorizedModel(
          h.store,
          policy,
          { tenantId: TENANT_B, userId: USER_A_ID },
          seeded.modelId
        )
      ).rejects.toMatchObject({ code: 'modelhub_not_found' });
    });

    it('prefers the highest-priority enabled route and falls back when it is disabled', async () => {
      const seeded = await seedPlatformModel(h.service);
      const failover = await h.service.createProvider(ADMIN_T1, {
        providerKey: 'failover',
        name: 'Failover',
        baseUrl: 'https://failover.example.com/v1',
        apiKey: 'sk-failover-99',
        rpmLimit: null,
        tpmLimit: null
      });
      const manual = await h.service.createManualRoute(ADMIN_T1, {
        modelCatalogId: seeded.modelId,
        providerId: failover.id,
        upstreamModelId: 'failover-upstream',
        priority: 200,
        weight: 100,
        complianceTags: ['eu']
      });
      const policy = new TenantScopeModelAccessPolicy(h.store);
      const first = await resolveAuthorizedModel(
        h.store,
        policy,
        {
          tenantId: TENANT_A,
          userId: USER_A_ID
        },
        'gpt-pro'
      );
      expect(first.route.id).toBe(manual.id);
      expect(first.provider.providerKey).toBe('failover');
      await h.service.updateRoute(ADMIN_T1, manual.id, { status: 'disabled' });
      const fallback = await resolveAuthorizedModel(
        h.store,
        policy,
        {
          tenantId: TENANT_A,
          userId: USER_A_ID
        },
        'gpt-pro'
      );
      expect(fallback.route.routeKind).toBe('catalog_default');
    });

    it('fails closed with typed errors when no usable route exists', async () => {
      const seeded = await seedPlatformModel(h.service);
      const provider = await h.store.getProvider(TENANT_A, seeded.providerId);
      await h.store.updateProvider(TENANT_A, seeded.providerId, { status: 'disabled' });
      const policy = new TenantScopeModelAccessPolicy(h.store);
      await expect(
        resolveAuthorizedModel(
          h.store,
          policy,
          { tenantId: TENANT_A, userId: USER_A_ID },
          'gpt-pro'
        )
      ).rejects.toMatchObject({ code: 'model_route_unavailable' });
      await h.store.updateProvider(TENANT_A, seeded.providerId, { status: 'active' });
      await h.store.deleteRoute(
        TENANT_A,
        (await h.store.listRoutes(TENANT_A, seeded.modelId))[0]!.id
      );
      await expect(
        resolveAuthorizedModel(
          h.store,
          policy,
          { tenantId: TENANT_A, userId: USER_A_ID },
          'gpt-pro'
        )
      ).rejects.toMatchObject({ code: 'model_route_unavailable' });
      expect(provider?.credentialRef).toBeTruthy();
    });

    it('gates private models to their owner, opens them via grants, recloses on revoke', async () => {
      const ownProvider = await h.service.createProvider(USER_A, {
        providerKey: 'mine',
        name: 'Mine',
        baseUrl: 'https://mine.example.com/v1',
        apiKey: 'sk-mine-0009',
        rpmLimit: null,
        tpmLimit: null
      });
      const ownModel = await h.service.createModel(USER_A, {
        providerId: ownProvider.id,
        modelId: 'private-pro',
        legacyModelIds: [],
        upstreamModelId: 'private-pro-upstream',
        name: 'Private Pro',
        protocol: 'openai.chat'
      });
      const policy = new TenantScopeModelAccessPolicy(h.store);
      const principalB = { tenantId: TENANT_A, userId: USER_B_ID };
      await expect(
        resolveAuthorizedModel(h.store, policy, principalB, 'private-pro')
      ).rejects.toMatchObject({ code: 'model_not_authorized' });
      await expect(
        resolveAuthorizedModel(h.store, policy, principalB, ownModel.id)
      ).rejects.toMatchObject({ code: 'model_not_authorized' });
      const grant = await h.service.createGrant(ADMIN_T1, {
        modelCatalogId: ownModel.id,
        scope: 'user',
        subjectId: USER_B_ID
      });
      const granted = await resolveAuthorizedModel(h.store, policy, principalB, 'private-pro');
      expect(granted.model.ownerUserId).toBe(USER_A_ID);
      await expect(h.service.listGrants(USER_A)).rejects.toMatchObject({
        code: 'modelhub_unauthorized'
      });
      await h.service.deleteGrant(ADMIN_T1, grant.id);
      await expect(
        resolveAuthorizedModel(h.store, policy, principalB, 'private-pro')
      ).rejects.toMatchObject({ code: 'model_not_authorized' });
    });

    it('does not treat a mismatched tenant grant subject as tenant-wide authority', async () => {
      const provider = await h.service.createProvider(USER_A, {
        providerKey: 'private-grant',
        name: 'Private grant',
        baseUrl: 'https://private-grant.example.com/v1',
        apiKey: 'sk-private-grant',
        rpmLimit: null,
        tpmLimit: null
      });
      const model = await h.service.createModel(USER_A, {
        providerId: provider.id,
        modelId: 'private-tenant-grant',
        legacyModelIds: [],
        upstreamModelId: 'private-tenant-grant',
        name: 'Private tenant grant',
        protocol: 'openai.chat'
      });
      const storedModel = await h.store.getModel(TENANT_A, model.id);
      expect(storedModel).not.toBeNull();
      const policy = new TenantScopeModelAccessPolicy(h.store);
      const principal = { tenantId: TENANT_A, userId: USER_B_ID };
      await expect(
        h.service.createGrant(ADMIN_T1, {
          modelCatalogId: model.id,
          scope: 'tenant',
          subjectId: 'old-tenant-id'
        })
      ).rejects.toMatchObject({ code: 'modelhub_invalid_request' });
      await h.store.createGrant({
        id: 'legacy-mismatched-tenant-grant',
        tenantId: TENANT_A,
        modelCatalogId: model.id,
        scope: 'tenant',
        subjectId: 'old-tenant-id',
        status: 'active'
      });
      expect(await policy.canUse(principal, storedModel!)).toBe(false);
      const valid = await h.service.createGrant(ADMIN_T1, {
        modelCatalogId: model.id,
        scope: 'tenant',
        subjectId: TENANT_A
      });
      expect(await policy.canUse(principal, storedModel!)).toBe(true);
      await h.service.deleteGrant(ADMIN_T1, valid.id);
      expect(await policy.canUse(principal, storedModel!)).toBe(false);
    });

    it('filters the self-facing views: authoring own, execution authorized', async () => {
      await seedPlatformModel(h.service);
      const ownProvider = await h.service.createProvider(USER_A, {
        providerKey: 'mine',
        name: 'Mine',
        baseUrl: 'https://mine.example.com/v1',
        apiKey: 'sk-mine',
        rpmLimit: null,
        tpmLimit: null
      });
      const ownModel = await h.service.createModel(USER_A, {
        providerId: ownProvider.id,
        modelId: 'private-a',
        legacyModelIds: [],
        upstreamModelId: 'private-a-upstream',
        name: 'Private A',
        protocol: 'openai.chat'
      });
      // User B cannot see A's provider, so B brings their own.
      const bProvider = await h.service.createProvider(USER_B, {
        providerKey: 'theirs',
        name: 'Theirs',
        baseUrl: 'https://theirs.example.com/v1',
        apiKey: 'sk-theirs',
        rpmLimit: null,
        tpmLimit: null
      });
      await h.service.createModel(USER_B, {
        providerId: bProvider.id,
        modelId: 'private-b',
        legacyModelIds: [],
        upstreamModelId: 'private-b-upstream',
        name: 'Private B',
        protocol: 'openai.chat'
      });
      const authoring = await h.service.listModelsForUser(USER_A, 'authoring');
      expect(authoring.map((m) => m.modelId)).toEqual(['private-a']);
      const execution = await h.service.listModelsForUser(USER_A, 'execution');
      expect(execution.map((m) => m.modelId).sort()).toEqual(['gpt-pro', 'private-a']);
      expect(execution.every((model) => model.nativeProtocols?.includes('openai.chat'))).toBe(true);
      const full = await h.service.listModelsForUser(USER_A, 'full');
      expect(full.map((m) => m.modelId).sort()).toEqual(['gpt-pro', 'private-a']);
      expect(ownModel.ownerUserId).toBe(USER_A_ID);
    });

    it('records protocol-check evidence with sanitized failures', async () => {
      const seeded = await seedPlatformModel(h.service, { apiKey: 'sk-probe-key-0007' });
      h.fakeFetch.impl = (async () =>
        json(200, {
          id: 'cmpl-probe',
          choices: [
            { index: 0, message: { role: 'assistant', content: 'pong' }, finish_reason: 'stop' }
          ]
        })) as typeof fetch;
      const passed = await h.service.checkProtocol(ADMIN_T1, seeded.providerId, 'openai.chat');
      expect(passed.status).toBe('passed');
      expect(passed.endpointExists).toBe(true);
      expect(passed.statusCode).toBe(200);
      expect(passed.failureKind).toBeNull();
      expect(passed.endpointPath).toBe('/v1/chat/completions');

      const canaryBody = `{"error":"internal ${CANARY} details"}`;
      h.fakeFetch.impl = (async () =>
        new Response(canaryBody, {
          status: 500,
          headers: { 'content-type': 'application/json' }
        })) as typeof fetch;
      const upstream = await h.service.checkProtocol(ADMIN_T1, seeded.providerId, 'openai.chat');
      expect(upstream.status).toBe('failed');
      expect(upstream.failureKind).toBe('upstream_error');
      expect(upstream.endpointExists).toBe(true);
      expect(JSON.stringify(upstream)).not.toContain(CANARY);

      h.fakeFetch.impl = (async () =>
        new Response('{"error":"no auth"}', { status: 401 })) as typeof fetch;
      const auth = await h.service.checkProtocol(ADMIN_T1, seeded.providerId, 'openai.chat');
      expect(auth.failureKind).toBe('auth_rejected');

      h.fakeFetch.impl = (async () => new Response('', { status: 404 })) as typeof fetch;
      const missing = await h.service.checkProtocol(ADMIN_T1, seeded.providerId, 'openai.chat');
      expect(missing.failureKind).toBe('endpoint_missing');
      expect(missing.endpointExists).toBe(false);

      h.fakeFetch.impl = (async () => {
        throw new Error(`socket hangup after ${CANARY}`);
      }) as typeof fetch;
      const network = await h.service.checkProtocol(ADMIN_T1, seeded.providerId, 'openai.chat');
      expect(network.failureKind).toBe('network_error');
      expect(network.statusCode).toBeNull();
      expect(JSON.stringify(network)).not.toContain(CANARY);

      const history = await h.service.listProtocolChecks(ADMIN_T1, seeded.providerId, 10);
      expect(history).toHaveLength(5);
      await expect(
        h.service.checkProtocol(ADMIN_T1, seeded.providerId, 'mqtt.raw')
      ).rejects.toMatchObject({ code: 'modelhub_protocol_unsupported' });
    });

    it('discovers upstream models without leaking response bodies on failure', async () => {
      const seeded = await seedPlatformModel(h.service, { apiKey: 'sk-disco-0008' });
      h.fakeFetch.impl = (async () =>
        json(200, {
          data: [
            { id: 'm-1', owned_by: 'org', context_length: 1000000, max_output_tokens: 48000 },
            { id: 'm-2', context_length: -1, max_output_tokens: 'unknown' },
            { nope: true },
            'junk'
          ]
        })) as typeof fetch;
      const found = await h.service.discoverModels(ADMIN_T1, seeded.providerId);
      expect(found).toEqual([
        { upstreamModelId: 'm-1', ownedBy: 'org', contextLength: 1000000, maxOutputTokens: 48000 },
        { upstreamModelId: 'm-2', ownedBy: null }
      ]);
      h.fakeFetch.impl = (async () =>
        json(200, {
          data: [
            {
              id: 'glm-5.3-flash',
              display_name: 'GLM-5.3 Flash',
              context_length: null,
              max_output_tokens: 0,
              max_input_tokens: 200000,
              max_tokens: 128000,
              capabilities: {
                image_input: { supported: true },
                thinking: { supported: false }
              }
            },
            {
              id: 'glm-5.4',
              max_input_tokens: 1000000,
              capabilities: { thinking: { supported: true }, image_input: { supported: false } }
            }
          ]
        })) as typeof fetch;
      expect(await h.service.discoverModels(ADMIN_T1, seeded.providerId)).toEqual([
        {
          upstreamModelId: 'glm-5.3-flash',
          ownedBy: null,
          contextLength: 200000,
          maxOutputTokens: 128000,
          vision: true,
          providerCapabilities: ['image-input']
        },
        {
          upstreamModelId: 'glm-5.4',
          ownedBy: null,
          contextLength: 1000000,
          reasoning: true,
          providerCapabilities: ['reasoning']
        }
      ]);
      h.fakeFetch.impl = (async () =>
        new Response(`{"oops":"${CANARY}"}`, { status: 503 })) as typeof fetch;
      const failure = await h.service.discoverModels(ADMIN_T1, seeded.providerId).catch((e) => e);
      expect(failure).toBeInstanceOf(CatalogError);
      expect(failure.code).toBe('modelhub_unavailable');
      expect(String(failure.message)).not.toContain(CANARY);

      h.fakeFetch.impl = (async () => new Response('', { status: 404 })) as typeof fetch;
      const missing = await h.service.discoverModels(ADMIN_T1, seeded.providerId).catch((e) => e);
      expect(missing).toBeInstanceOf(CatalogError);
      expect(missing.code).toBe('modelhub_unavailable');
      expect(String(missing.message)).toContain('endpoint_missing');
      expect(String(missing.message)).toContain(
        'Check the base URL does not include extra path segments'
      );
    });

    it('projects only provider-reported capabilities for the configured model and protocol', async () => {
      const { providerId, modelId } = await seedPlatformModel(h.service);
      await h.service.updateModel(ADMIN_T1, modelId, {
        modelFeatures: ['reasoning'],
        protocolCapabilities: { 'openai.chat': { inputModalities: ['video'] } }
      });
      await h.service.createGrant(ADMIN_T1, {
        modelCatalogId: modelId,
        scope: 'tenant',
        subjectId: TENANT_A
      });
      const view = async () => (await h.service.listModelsForUser(USER_A, 'execution'))[0];
      expect(await view()).not.toHaveProperty('providerCapabilities');
      h.fakeFetch.impl = async () =>
        json(200, {
          data: [
            {
              id: 'gpt-pro-upstream',
              architecture: { input_modalities: ['text', 'image'], output_modalities: ['text'] },
              supported_parameters: ['tools']
            }
          ]
        });
      await h.service.discoverModels(ADMIN_T1, providerId, 'openai.responses');
      expect(await view()).not.toHaveProperty('providerCapabilities');
      await h.service.discoverModels(ADMIN_T1, providerId, 'openai.chat');
      expect((await view())?.providerCapabilities).toEqual([
        'text-input',
        'image-input',
        'text-output',
        'tools'
      ]);
      await h.service.updateModel(ADMIN_T1, modelId, { upstreamModelId: 'another-model' });
      expect(await view()).not.toHaveProperty('providerCapabilities');
      await h.service.updateModel(ADMIN_T1, modelId, { upstreamModelId: 'gpt-pro-upstream' });
      await h.service.updateProvider(ADMIN_T1, providerId, { apiKey: 'replacement-key' });
      expect(await view()).not.toHaveProperty('providerCapabilities');
      await h.service.discoverModels(ADMIN_T1, providerId, 'openai.chat');
      expect((await view())?.providerCapabilities).toContain('tools');
      h.fakeFetch.impl = async () => json(200, { data: [{ id: 'gpt-pro-upstream' }] });
      await h.service.discoverModels(ADMIN_T1, providerId, 'openai.chat');
      expect(await view()).not.toHaveProperty('providerCapabilities');
    });

    it('discovers Gemini generation models with the same base and authentication as inference', async () => {
      const seeded = await seedPlatformModel(h.service, { apiKey: CANARY });
      h.fakeFetch.impl = async (input, init) => {
        expect(String(input)).toBe('https://provider.example.com/v1beta/models');
        const headers = new Headers(init?.headers);
        expect(headers.get('x-goog-api-key')).toBe(CANARY);
        expect(headers.has('authorization')).toBe(false);
        return json(200, {
          models: [
            {
              name: 'models/gemini',
              supportedGenerationMethods: ['generateContent'],
              inputTokenLimit: 100,
              outputTokenLimit: 20
            },
            { name: 'models/embedding', supportedGenerationMethods: ['embedContent'] }
          ]
        });
      };
      expect(
        await h.service.discoverModels(ADMIN_T1, seeded.providerId, 'gemini.generate_content')
      ).toEqual([
        { upstreamModelId: 'gemini', ownedBy: null, contextLength: 100, maxOutputTokens: 20 }
      ]);
    });

    it('opens legacy Go-sealed credentials and fails tampered ones without leaking plaintext', async () => {
      const provider = await h.service.createProvider(ADMIN_T1, {
        providerKey: 'legacy',
        name: 'Legacy row',
        baseUrl: 'https://legacy.example.com/v1',
        apiKey: 'sk-fresh-0003',
        rpmLimit: null,
        tpmLimit: null
      });
      // Swap the stored credential for one sealed by the old Go deployment.
      await h.store.updateProvider(TENANT_A, provider.id, {
        credentialRef: GO_LEGACY_PROVIDER_KEY.ciphertext
      });
      const restored = await h.service.getProvider(ADMIN_T1, provider.id);
      expect(restored.credentialStatus).toBe('ok');
      expect(restored.apiKeyPreview).toBe('li***be');

      const blob = Buffer.from(GO_LEGACY_PROVIDER_KEY.ciphertext, 'base64');
      blob[blob.length - 1]! ^= 0xff;
      await h.store.updateProvider(TENANT_A, provider.id, {
        credentialRef: blob.toString('base64')
      });
      const tampered = await h.service.getProvider(ADMIN_T1, provider.id);
      expect(tampered.credentialStatus).toBe('unavailable');
      expect(tampered.apiKeyPreview).toBeNull();
      const stored = await h.store.getProvider(TENANT_A, provider.id);
      // resolve() throws synchronously on a sealed-but-unopenable row — capture both paths.
      const error: unknown = await Promise.resolve()
        .then(() => h.credentials.resolve(stored!))
        .catch((e: unknown) => e);
      expect(error).toBeInstanceOf(CatalogError);
      expect((error as CatalogError).code).toBe('modelhub_credential_unavailable');
      expect(String((error as Error).message)).not.toContain(GO_LEGACY_PROVIDER_KEY.plaintext);
    });

    it('re-encrypts under rotation without losing old rows', async () => {
      const oldKey = generateMasterKey();
      // Same store, credentials sealed by a box keyed with the outgoing key.
      const sealedH = harness(h.store, new SecretsBox({ masterKey: oldKey }));
      const provider = await sealedH.service.createProvider(ADMIN_T1, {
        providerKey: 'rotate',
        name: 'Rotate',
        baseUrl: 'https://rotate.example.com/v1',
        apiKey: CANARY,
        rpmLimit: null,
        tpmLimit: null
      });
      const record = await h.store.getProvider(TENANT_A, provider.id);
      // Rotation window: new active key, old key kept as previous.
      const rotated = new SecretsBox({
        masterKey: generateMasterKey(),
        previousMasterKeys: [oldKey]
      });

      const rotatedCredentials = new ProviderCredentialResolver(rotated);
      expect(rotatedCredentials.describe(record!)).toMatchObject({
        hasCredential: true,
        credentialStatus: 'ok'
      });
      expect(rotatedCredentials.needsReencryption(record!)).toBe(true);
      const reencrypted = rotatedCredentials.reencrypt(record!);
      expect(reencrypted).not.toBe(record!.credentialRef);
      expect(rotatedCredentials.needsReencryption({ ...record!, credentialRef: reencrypted })).toBe(
        false
      );
      // The re-encrypted value decrypts to the same plaintext under the new box.
      expect(rotatedCredentials.resolve({ ...record!, credentialRef: reencrypted })).toBe(CANARY);
    });

    it('binds DatabaseModelClient to authorized bindings with per-call credential resolution', async () => {
      const seeded = await seedPlatformModel(h.service, { apiKey: 'sk-call-0005' });
      const calls: { url: string; auth: string | null; body: unknown }[] = [];
      h.fakeFetch.impl = (async (_input: string | URL | Request, init?: RequestInit) => {
        const headers = new Headers(init?.headers);
        calls.push({
          url: String(_input),
          auth: headers.get('authorization'),
          body: init?.body ? JSON.parse(String(init.body)) : null
        });
        return json(200, {
          id: 'cmpl-db',
          choices: [
            {
              index: 0,
              message: { role: 'assistant', content: 'db model says hi' },
              finish_reason: 'stop'
            }
          ]
        });
      }) as typeof fetch;
      // Runtime adapters speak to the global fetch, not the probe's injected one.
      const originalFetch = globalThis.fetch;
      globalThis.fetch = h.fakeFetch.impl;
      try {
        const client = createDatabaseModelClient({
          store: h.store,
          policy: new TenantScopeModelAccessPolicy(h.store),
          credentials: h.credentials,
          principal: { tenantId: TENANT_A, userId: USER_A_ID },
          identifier: 'gpt-pro'
        });
        const response = await client.generate({
          transcript: [{ role: 'user', content: 'hello' }],
          tools: []
        });
        expect(response.content).toBe('db model says hi');
        expect(calls).toHaveLength(1);
        expect(calls[0]!.url).toBe('https://provider.example.com/v1/chat/completions');
        expect(calls[0]!.auth).toBe('Bearer sk-call-0005');
        expect((calls[0]!.body as { model: string }).model).toBe('gpt-pro-upstream');

        // A credential rotation between calls is picked up without rebuilding.
        await h.service.updateProvider(ADMIN_T1, seeded.providerId, { apiKey: 'sk-call-0006' });
        await client.generate({ transcript: [{ role: 'user', content: 'again' }], tools: [] });
        expect(calls[1]!.auth).toBe('Bearer sk-call-0006');

        // Route flips apply on the next call too.
        const failover = await h.service.createProvider(ADMIN_T1, {
          providerKey: 'failover',
          name: 'Failover',
          baseUrl: 'https://failover.example.com/v1',
          apiKey: 'sk-fail-0007',
          rpmLimit: null,
          tpmLimit: null
        });
        await h.service.createManualRoute(ADMIN_T1, {
          modelCatalogId: seeded.modelId,
          providerId: failover.id,
          upstreamModelId: 'failover-upstream',
          priority: 300,
          weight: 100,
          complianceTags: []
        });
        await client.generate({ transcript: [{ role: 'user', content: 'third' }], tools: [] });
        expect(calls[2]!.url).toBe('https://failover.example.com/v1/chat/completions');
        expect((calls[2]!.body as { model: string }).model).toBe('failover-upstream');

        // Authorization is enforced per call: another user's private model fails closed.
        const ownProvider = await h.service.createProvider(USER_A, {
          providerKey: 'mine',
          name: 'Mine',
          baseUrl: 'https://mine.example.com/v1',
          apiKey: 'sk-mine',
          rpmLimit: null,
          tpmLimit: null
        });
        await h.service.createModel(USER_A, {
          providerId: ownProvider.id,
          modelId: 'private-a',
          legacyModelIds: [],
          upstreamModelId: 'private-a-upstream',
          name: 'Private A',
          protocol: 'openai.chat'
        });
        const denied = createDatabaseModelClient({
          store: h.store,
          policy: new TenantScopeModelAccessPolicy(h.store),
          credentials: h.credentials,
          principal: { tenantId: TENANT_A, userId: USER_B_ID },
          identifier: 'private-a'
        });
        await expect(
          denied.generate({ transcript: [{ role: 'user', content: 'nope' }], tools: [] })
        ).rejects.toMatchObject({ code: 'model_not_authorized' });
        // And nothing sensitive leaked into the outgoing call log surface.
        expect(JSON.stringify(calls)).not.toContain(CANARY);
      } finally {
        globalThis.fetch = originalFetch;
      }
    });

    it('validates preferences against authorization and round-trips them', async () => {
      await seedPlatformModel(h.service);
      const saved = await h.service.savePreference(USER_A, {
        modelScope: 'personal',
        defaultModelId: 'gpt-pro'
      });
      expect(saved.defaultModelId).toBe('gpt-pro');
      const read = await h.service.getPreference(USER_A, 'personal');
      expect(read?.defaultModelName).toBe('GPT Pro');

      const ownProvider = await h.service.createProvider(USER_A, {
        providerKey: 'mine',
        name: 'Mine',
        baseUrl: 'https://mine.example.com/v1',
        apiKey: 'sk-mine',
        rpmLimit: null,
        tpmLimit: null
      });
      const ownModel = await h.service.createModel(USER_A, {
        providerId: ownProvider.id,
        modelId: 'private-a',
        legacyModelIds: [],
        upstreamModelId: 'private-a-upstream',
        name: 'Private A',
        protocol: 'openai.chat'
      });
      await expect(
        h.service.savePreference(USER_B, { modelScope: 'personal', defaultModelId: 'private-a' })
      ).rejects.toMatchObject({ code: 'model_not_authorized' });
      await h.service.savePreference(USER_A, {
        modelScope: 'tenant',
        defaultModelId: 'private-a',
        defaultModelName: 'Untrusted client label'
      });
      // Legacy scope input still saves this person's preference, not enterprise policy.
      // Names come from the authorized catalog model, never a client-supplied label.
      expect(await h.service.getPreference(USER_A, 'personal')).toMatchObject({
        modelScope: 'personal',
        defaultModelId: 'private-a',
        defaultModelName: 'Private A'
      });
      expect(await h.store.getCatalogDefault(TENANT_A)).toBeNull();
      expect(await h.service.getPreference(USER_B, 'personal')).toBeNull();
      expect(ownModel.ownerUserId).toBe(USER_A_ID);

      await h.service.savePreference(USER_A, {
        modelScope: 'personal',
        defaultModelId: 'auto',
        defaultModelName: 'Untrusted client label'
      });
      expect(await h.service.getPreference(USER_A, 'personal')).toMatchObject({
        defaultModelId: 'auto',
        defaultModelName: null
      });
    });
  });
}

catalogContract('model catalog (in-memory)', async () => new InMemoryModelCatalogStore());

const sqliteRoots: string[] = [];
let sqliteCatalog: SqliteDatabase | undefined;
afterAll(async () => {
  await sqliteCatalog?.close();
  await Promise.all(sqliteRoots.map((root) => rm(root, { recursive: true, force: true })));
});
catalogContract(
  'model catalog (SQLite)',
  async () => {
    const root = await mkdtemp(join(tmpdir(), 'keeco-model-catalog-contract-'));
    sqliteRoots.push(root);
    sqliteCatalog = await SqliteDatabase.open(join(root, 'catalog.db'));
    await ensureTestLocalOwner(sqliteCatalog);
    return openSqliteModelCatalogStore(sqliteCatalog, {
      resolveOwnerId: async (tenantId, userId) => `${tenantId}:${userId}`
    });
  },
  async () => {
    await sqliteCatalog?.close();
    sqliteCatalog = undefined;
  }
);

const databaseConfig = resolve('.local/test-database.yaml');
if (existsSync(databaseConfig)) {
  const schema = `model_catalog_${randomBytes(8).toString('hex')}`;
  let pool: Pool | undefined;
  let migrated = false;
  const isolatedPool = async () => {
    if (pool) return pool;
    const config = await loadConfig(databaseConfig);
    if (!config.database) throw new Error('Integration database is not configured');
    pool = createPool({ ...config.database, schema }, () => {});
    return pool;
  };
  afterAll(async () => {
    if (pool) {
      try {
        await dropTestSchema(pool, schema);
      } finally {
        await pool.end();
      }
    }
  });
  catalogContract(
    'model catalog (PostgreSQL isolated schema)',
    async () => {
      const db = await isolatedPool();
      if (!migrated) {
        await migrateTestSchema(db, schema);
        migrated = true;
        // Current preference storage belongs to a verified account. Seed explicit
        // memberships; member creation no longer provisions a person's account.
        for (const tenantId of [TENANT_A, TENANT_B]) {
          await db.query(
            "INSERT INTO identity_tenants(id,name,kind,status) VALUES($1,'Catalog test','organization','active')",
            [tenantId]
          );
        }
        for (const actor of [ADMIN_T1, ADMIN_T2, USER_A, USER_B]) {
          const accountId = newEntityId();
          await db.query(
            `INSERT INTO identity_users(id,tenant_id,email,display_name,status,roles,password_hash,created_at,updated_at)
             VALUES($1,$2,$3,'Catalog test','active','[]','!',now(),now())`,
            [actor.userId, actor.tenantId, `${actor.userId}@example.test`]
          );
          await db.query('INSERT INTO identity_accounts(id,owner_user_id) VALUES($1,$2)', [
            accountId,
            actor.userId
          ]);
          await db.query(
            'INSERT INTO identity_account_memberships(user_id,account_id,tenant_id) VALUES($1,$2,$3)',
            [actor.userId, accountId, actor.tenantId]
          );
        }
      }
      return new SqlModelCatalogStore(postgresEngine(db, { detached: true }), {
        preferences: { owner: 'account' }
      });
    },
    async () => {
      // Include dependent tables explicitly to keep cleanup inside this test schema.
      if (pool && migrated)
        await pool.query(
          `TRUNCATE ${[
            'enterprise_speech_model_bindings',
            'model_catalog_defaults',
            'model_providers',
            'models',
            'model_routes',
            'model_grants',
            'model_list_values',
            'model_route_compliance_tags',
            'provider_protocol_checks',
            'provider_model_capabilities',
            'model_preferences',
            'account_model_preferences'
          ]
            .map((table) => `"${schema}"."${table}"`)
            .join(', ')}`
        );
    }
  );
}

it('refuses a custom connection to the address of a service the organization disabled', async () => {
  const tenantId = newEntityId();
  const actor: CatalogActor = { ...ADMIN_T1, tenantId };
  const h = harness(new InMemoryModelCatalogStore());
  applyModelServicePolicy(
    tenantId,
    gatewaySecurityPolicySchema.parse({ disabledModelServices: ['Model/keeco/deepseek'] })
  );
  const custom = { providerKey: 'setup-custom', name: 'Custom', apiKey: CANARY };
  await expect(
    h.service.createProvider(actor, { ...custom, baseUrl: 'https://api.deepseek.com/v1' })
  ).rejects.toMatchObject({ code: 'model_not_authorized', httpStatus: 403 });
  const provider = await h.service.createProvider(actor, {
    ...custom,
    baseUrl: 'https://llm.internal.example/v1'
  });
  expect(provider.modelService).toBeNull();
  await expect(
    h.service.updateProvider(actor, provider.id, {
      baseUrl: 'https://api.deepseek.com',
      apiKey: CANARY
    })
  ).rejects.toMatchObject({ code: 'model_not_authorized', httpStatus: 403 });
  applyModelServicePolicy(tenantId, gatewaySecurityPolicySchema.parse({}));
});
