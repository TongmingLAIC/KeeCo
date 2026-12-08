import { appStoreItemInputSchema, appStoreVersionInputSchema } from '@keeco/contracts';
import { testHost, testReceipt, testScope } from './helpers/app-store-preparation.js';
import { mkdtemp, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { beforeEach, afterEach, it, expect } from 'vitest';
import Fastify, { type FastifyInstance, type FastifyRequest } from 'fastify';
import { SqliteDatabase } from '@keeco/storage';
import { newEntityId } from '@keeco/ids';
import {
  AppStoreManagementService,
  openSqliteAppStoreCatalog,
  SqlAppStoreCatalog,
  openSqliteAppStoreInstallations,
  type SqlAppStoreInstallations
} from '@keeco/plugin-platform/resources';
import {
  registerPluginResourceRoutes,
  resolvePluginResourcePrincipal,
  type PluginResourceRequestPrincipal
} from '../apps/api/dist/plugin-resources.js';
import { policyEvidence, publishFixtureVersion } from './helpers/app-store-admission.js';
let dir: string,
  db: SqliteDatabase,
  app: FastifyInstance,
  catalog: SqlAppStoreCatalog,
  service: AppStoreManagementService,
  store: SqlAppStoreInstallations;
const owner = { kind: 'account' as const, id: newEntityId() },
  other = { kind: 'account' as const, id: newEntityId() };
let principal: PluginResourceRequestPrincipal | null, enterpriseAllowed: boolean;
const path = '/api/v1/plugin-resources';
const itemInput = {
  kind: 'skill',
  name: 'Calendar',
  summary: 'Schedule',
  publisherName: 'KeeCo',
  visibility: 'public'
};
const versionInput = {
  label: '1',
  artifactDigest: `sha256:${'a'.repeat(64)}`,
  manifest: { schemaVersion: 1, hosts: ['desktop'], permissions: [], capabilities: [] }
};
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'store-http-'));
  db = await SqliteDatabase.open(join(dir, 'store.sqlite'));
  catalog = await openSqliteAppStoreCatalog(db);
  store = await openSqliteAppStoreInstallations(db);
  enterpriseAllowed = true;
  service = new AppStoreManagementService(catalog, store, {
    enterprise: { authorize: async () => enterpriseAllowed }
  });
  app = Fastify();
  principal = { owner };
  registerPluginResourceRoutes(app, {
    service,
    principal: () => principal,
    preparationTarget: async () => testHost
  });
});
afterEach(async () => {
  await app?.close();
  await db?.close();
  if (dir) await rm(dir, { recursive: true, force: true });
});
async function post(url: string, payload: Record<string, unknown>) {
  return app.inject({
    method: 'POST',
    url: path + url,
    headers: { origin: 'http://localhost' },
    payload
  });
}
const draft = (input = itemInput) =>
  catalog.createItem(owner, appStoreItemInputSchema.parse(input));
const append = (itemId: string, input: unknown = versionInput) =>
  catalog.appendVersion(owner, itemId, appStoreVersionInputSchema.parse(input));
async function publish(input = itemInput) {
  const item = await draft(input);
  const version = await append(item.id);
  expect(
    (await app.inject(path + '/items'))
      .json()
      .some((entry: { item: { id: string } }) => entry.item.id === item.id)
  ).toBe(false);
  await publishFixtureVersion(catalog, owner, item.id, version.id, 0);
  return { item, version };
}
it('filters publishers before cursor pagination and preserves the array response', async () => {
  const first = await publish({ ...itemInput, publisherName: 'KeeCo Team' });
  await publish({ ...itemInput, publisherName: 'Another Publisher' });
  const last = await publish({ ...itemInput, publisherName: 'KeeCo Team' });
  const response = await app.inject(path + '/items?publisher=keeco&category=skill&limit=1');
  expect(response.statusCode).toBe(200);
  expect(response.json().map((entry: { item: { id: string } }) => entry.item.id)).toEqual([
    first.item.id
  ]);
  const next = await app.inject(
    path + `/items?publisher=keeco&category=skill&limit=1&after=${first.item.id}`
  );
  expect(next.statusCode).toBe(200);
  expect(next.json().map((entry: { item: { id: string } }) => entry.item.id)).toEqual([
    last.item.id
  ]);
  expect((await app.inject(path + '/items?after=invalid')).statusCode).toBe(400);
});
it('filters user categories without reinterpreting legacy domain kinds or exposing them as OS apps', async () => {
  const domain = await publish({ ...itemInput, kind: 'system-app', name: '日程' });
  const external = await publish({ ...itemInput, kind: 'external-app', name: '飞书' });
  const before = (await app.inject(path + '/management/items/' + domain.item.id)).json();
  for (const query of [
    'category=builtin-app',
    'kind=system-app',
    'category=builtin-app&kind=system-app'
  ]) {
    const result = await app.inject(path + '/items?' + query + '&search=日程&limit=1');
    expect(result.statusCode).toBe(200);
    expect(result.json().map((entry: { item: { id: string } }) => entry.item.id)).toEqual([
      domain.item.id
    ]);
  }
  expect((await app.inject(path + '/items?category=external-app')).json()[0].item.id).toBe(
    external.item.id
  );
  expect((await app.inject(path + '/items?category=os-app')).json()).toEqual([]);
  expect((await app.inject(path + '/items?category=os-app&kind=system-app')).statusCode).toBe(400);
  expect(
    (await app.inject(path + '/items?category=builtin-app&kind=external-app')).statusCode
  ).toBe(400);
  expect((await app.inject(path + '/management/items/' + domain.item.id)).json()).toEqual(before);
  expect((await post('/management/items', { ...itemInput, kind: 'os-app' })).statusCode).toBe(404);
});
it('derives only canonical trusted principals, never member or tenant IDs', () => {
  const request = (v: unknown) => v as FastifyRequest;
  expect(
    resolvePluginResourcePrincipal(
      request({ sessionPrincipal: { user: { id: owner.id, tenantId: other.id } } })
    )
  ).toBeNull();
  expect(
    resolvePluginResourcePrincipal(request({ sessionPrincipal: { accountId: owner.id } }))?.owner
  ).toEqual(owner);
  expect(
    resolvePluginResourcePrincipal(
      request({
        accountPrincipal: { authentication: { accountId: other.id } },
        sessionPrincipal: { accountId: owner.id }
      })
    )?.owner
  ).toEqual(other);
  expect(
    resolvePluginResourcePrincipal(
      request({ localActor: { ownerId: owner.id }, sessionPrincipal: { accountId: other.id } })
    )?.owner
  ).toEqual({ ...owner, kind: 'local-owner' });
});
it('returns401 without identity and503 without service', async () => {
  principal = null;
  expect((await app.inject(path + '/items')).statusCode).toBe(401);
  expect((await app.inject(path + '/updates')).statusCode).toBe(401);
  const unavailable = Fastify();
  registerPluginResourceRoutes(unavailable, { principal: () => ({ owner }) });
  try {
    expect((await unavailable.inject(path + '/items')).statusCode).toBe(503);
    expect((await unavailable.inject(path + '/updates')).statusCode).toBe(503);
  } finally {
    await unavailable.close();
  }
});
it.each(['owner', 'ready', 'trust', 'admissionOpen'])(
  'rejects forged %s fields and unknown query',
  async (key) => {
    expect((await post('/management/items', { ...itemInput, [key]: true })).statusCode).toBe(404);
    expect((await app.inject(path + '/items?' + key + '=true')).statusCode).toBe(400);
    expect(await service.managedItems(owner)).toEqual([]);
  }
);
it('separates public browse from draft/version management and cross-owner mutations', async () => {
  const { item, version } = await publish();
  principal = { owner: other };
  expect((await app.inject(path + '/items')).json()).toHaveLength(1);
  expect((await app.inject(path + `/management/items/${item.id}`)).statusCode).toBe(404);
  expect(
    (
      await post(`/management/items/${item.id}/publish`, {
        versionId: version.id,
        expectedRevision: 1
      })
    ).statusCode
  ).toBe(404);
  expect(
    (await post(`/management/items/${item.id}/withdraw`, { expectedRevision: 1 })).statusCode
  ).toBe(404);
  principal = { owner: { ...owner, kind: 'local-owner' } };
  expect((await app.inject(path + `/management/items/${item.id}`)).statusCode).toBe(404);
});
it('keeps pending intent separate and guards plans, operations, installations and controls', async () => {
  const { item, version } = await publish();
  const plan = (
    await post('/plans', {
      itemId: item.id,
      versionId: version.id,
      host: 'desktop',
      versionPolicy: 'fixed',
      configuration: []
    })
  ).json();
  const accepted = (await post(`/plans/${plan.id}/commit`, { idempotencyKey: 'request1' })).json();
  expect(accepted.installation.realizationState).toBe('pending');
  expect(accepted.installation.effectiveRevisionId).toBeNull();
  principal = { owner: other };
  for (const url of [
    `/plans/${plan.id}`,
    `/installations/${accepted.installation.id}`,
    `/operations/${accepted.operation.id}`
  ])
    expect((await app.inject(path + url)).statusCode).toBe(404);
  expect((await post(`/plans/${plan.id}/commit`, { idempotencyKey: 'request1' })).statusCode).toBe(
    404
  );
  expect((await post(`/operations/${accepted.operation.id}/retry`, {})).statusCode).toBe(404);
  expect(
    (
      await post(`/installations/${accepted.installation.id}/control`, {
        action: 'disable',
        expectedRevision: 1,
        idempotencyKey: 'disable'
      })
    ).statusCode
  ).toBe(404);
  principal = { owner };
  expect(
    (
      await post(`/installations/${accepted.installation.id}/control`, {
        action: 'disable',
        expectedRevision: 99,
        idempotencyKey: 'disable'
      })
    ).statusCode
  ).toBe(409);
  expect(
    (await post(`/operations/${accepted.operation.id}/complete`, { ready: true })).statusCode
  ).toBe(404);
});
it('retains installed saved config after withdrawal without inventing effective state', async () => {
  const { item, version } = await publish();
  const plan = (
    await post('/plans', {
      itemId: item.id,
      versionId: version.id,
      host: 'desktop',
      versionPolicy: 'fixed',
      configuration: []
    })
  ).json();
  const accepted = (await post(`/plans/${plan.id}/commit`, { idempotencyKey: 'request1' })).json();
  await post(`/management/items/${item.id}/withdraw`, { expectedRevision: 1 });
  expect((await app.inject(path + `/items/${item.id}`)).statusCode).toBe(404);
  const detail = (await app.inject(path + `/installations/${accepted.installation.id}`)).json();
  expect(detail.candidate.graph[0].versionId).toBe(version.id);
  expect(detail.effective).toBeNull();
});
it('enterprise membership loss denies reads and writes; local identity cannot target enterprise', async () => {
  const enterpriseId = newEntityId(),
    url = `/management/items?enterpriseId=${enterpriseId}`;
  expect((await app.inject(path + url)).statusCode).toBe(200);
  enterpriseAllowed = false;
  expect((await app.inject(path + url)).statusCode).toBe(403);
  expect((await post(`/plans?enterpriseId=${enterpriseId}`, {})).statusCode).toBe(403);
  principal = { owner: { ...owner, kind: 'local-owner' } };
  enterpriseAllowed = true;
  expect((await app.inject(path + url)).statusCode).toBe(403);
});

import { publicationBinding } from '@keeco/plugin-platform/resources';
it('does not allow HTTP management to alter an accepted native item', async () => {
  const item = await draft();
  const version = await append(item.id);
  const catalog = await openSqliteAppStoreCatalog(db);
  const evidence = policyEvidence(await publicationBinding(catalog, owner, item.id, version.id));
  evidence.source = 'native-infrastructure';
  await catalog.publishAdmitted(owner, item.id, version.id, 0, {
    id: newEntityId(),
    acceptedAt: new Date().toISOString(),
    evidence
  });
  expect(
    (await post(`/management/items/${item.id}/versions`, { ...versionInput, label: '2' }))
      .statusCode
  ).toBe(404);
  expect(
    (
      await post(`/management/items/${item.id}/publish`, {
        versionId: version.id,
        expectedRevision: 1
      })
    ).statusCode
  ).toBe(404);
  expect(
    (await post(`/management/items/${item.id}/withdraw`, { expectedRevision: 1 })).statusCode
  ).toBe(403);
  expect(
    (
      await post(`/management/items/${item.id}/versions/${version.id}/revoke`, {
        expectedRevision: 1
      })
    ).statusCode
  ).toBe(403);
});
it('cannot submit publication receipts or preparation status through HTTP', async () => {
  const item = await draft();
  const version = await append(item.id);
  for (const field of ['evidence', 'ready', 'trusted', 'owner'])
    expect(
      (
        await post(`/management/items/${item.id}/publish`, {
          versionId: version.id,
          expectedRevision: 0,
          [field]: {}
        })
      ).statusCode
    ).toBe(404);
  expect((await post('/preparation/claim', {})).statusCode).toBe(404);
});
it('recovers all own draft versions from management detail', async () => {
  const item = await draft();
  const version = await append(item.id);
  const detail = (await app.inject(path + `/management/items/${item.id}`)).json();
  expect(detail.item.head.versionId).toBeNull();
  expect(detail.versions).toEqual([version]);
  principal = { owner: other };
  expect((await app.inject(path + `/management/items/${item.id}`)).statusCode).toBe(404);
});

it('reports an unpublished dependency version as a conflict without changing publication', async () => {
  const dep = await publish();
  const hidden = await append(dep.item.id, { ...versionInput, label: '2' });
  const root = await draft();
  const version = await append(root.id, {
    ...versionInput,
    manifest: {
      ...versionInput.manifest,
      dependencies: [{ itemId: dep.item.id, versionId: hidden.id }]
    }
  });
  await expect(publishFixtureVersion(catalog, owner, root.id, version.id, 0)).rejects.toMatchObject(
    { code: 'app_store_unpublished' }
  );
  expect((await service.managedItem(owner, root.id)).head).toEqual({
    versionId: null,
    revision: 0
  });
  expect(await service.admission(owner, root.id, 1)).toBeNull();
});

it.each([
  { sql: 'SELECT RAISE(IGNORE)', code: 'app_store_revision_conflict' },
  {
    sql: "SELECT RAISE(ABORT,'deliberate_test_storage_failure')",
    code: 'sqlite_query_failed'
  }
])('maps final SQL publication failures to $code without partial writes', async ({ sql, code }) => {
  const item = await draft();
  const version = await append(item.id);
  await db.transaction([
    {
      sql: `CREATE TRIGGER test_publication_failure BEFORE UPDATE ON plugin_resource_item_heads BEGIN ${sql}; END`
    }
  ]);
  await expect(publishFixtureVersion(catalog, owner, item.id, version.id, 0)).rejects.toMatchObject(
    { code }
  );
  expect((await service.managedItem(owner, item.id)).head).toEqual({
    versionId: null,
    revision: 0
  });
  expect(await service.admission(owner, item.id, 1)).toBeNull();
});

it('rejects missing/foreign origins before catalog writes or installation control and preserves GET', async () => {
  for (const headers of [{}, { origin: 'https://foreign.invalid' }]) {
    expect(
      (
        await app.inject({
          method: 'POST',
          url: path + '/plans',
          headers,
          payload: {}
        })
      ).statusCode
    ).toBe(403);
    expect(await service.managedItems(owner)).toEqual([]);
  }
  const { item, version } = await publish();
  const plan = (
    await post('/plans', {
      itemId: item.id,
      versionId: version.id,
      host: 'desktop',
      versionPolicy: 'fixed',
      configuration: []
    })
  ).json();
  const accepted = (
    await post(`/plans/${plan.id}/commit`, { idempotencyKey: 'origin-install' })
  ).json();
  const before = await store.get(owner, accepted.installation.id);
  for (const headers of [{}, { origin: 'https://foreign.invalid' }]) {
    expect(
      (
        await app.inject({
          method: 'POST',
          url: path + `/installations/${accepted.installation.id}/control`,
          headers,
          payload: { action: 'disable', expectedRevision: 1, idempotencyKey: 'origin-control' }
        })
      ).statusCode
    ).toBe(403);
    expect(await store.get(owner, accepted.installation.id)).toEqual(before);
    expect(
      (
        await app.inject({
          method: 'POST',
          url: path + `/management/items/${item.id}/withdraw`,
          headers,
          payload: { expectedRevision: 1 }
        })
      ).statusCode
    ).toBe(403);
    expect((await service.detail(owner, item.id)).item.head.versionId).toBe(version.id);
  }
  expect(
    (await app.inject({ url: path + '/items', headers: { origin: 'https://foreign.invalid' } }))
      .statusCode
  ).toBe(200);
});

it('scopes read-only usage and uninstall previews before host inspection, with strict cursor input', async () => {
  const { item, version } = await publish();
  const plan = (
    await post('/plans', {
      itemId: item.id,
      versionId: version.id,
      host: 'desktop',
      versionPolicy: 'fixed',
      configuration: []
    })
  ).json();
  const accepted = (await post(`/plans/${plan.id}/commit`, { idempotencyKey: 'insights' })).json();
  const base = `${path}/installations/${accepted.installation.id}`;
  const before = await store.get(owner, accepted.installation.id);
  expect((await app.inject(`${base}/usage?limit=1`)).json()).toEqual({
    available: false,
    records: [],
    nextCursor: null
  });
  expect((await app.inject(`${base}/uninstall-impact`)).json()).toMatchObject({
    available: false,
    effects: null,
    installationId: accepted.installation.id
  });
  expect((await app.inject(`${base}/usage?after=invalid`)).statusCode).toBe(400);
  expect((await app.inject(`${base}/usage?limit=101`)).statusCode).toBe(400);
  expect((await app.inject(`${base}/usage?callAfter=tool%3Acall`)).statusCode).toBe(400);
  expect((await app.inject(`${base}/usage?runId=${newEntityId()}&callLimit=101`)).statusCode).toBe(
    400
  );
  expect(
    (await app.inject(`${base}/usage?runId=${newEntityId()}&after=${newEntityId()}`)).statusCode
  ).toBe(400);
  expect((await app.inject(`${base}/usage?ownerId=${other.id}`)).statusCode).toBe(400);
  expect(await store.get(owner, accepted.installation.id)).toEqual(before);
  principal = { owner: other };
  expect((await app.inject(`${base}/usage`)).statusCode).toBe(404);
  expect((await app.inject(`${base}/uninstall-impact`)).statusCode).toBe(404);
});

it('serves advisory updates from persisted effective revisions and retains them after failed updates', async () => {
  const { item, version } = await publish();
  const plan = (
    await post('/plans', {
      itemId: item.id,
      versionId: version.id,
      host: 'desktop',
      versionPolicy: 'fixed',
      configuration: []
    })
  ).json();
  const accepted = (await post(`/plans/${plan.id}/commit`, { idempotencyKey: 'install' })).json();
  expect((await app.inject(path + '/updates')).json()).toEqual({ itemIds: [] });
  const scope = await testScope(store, owner);
  const claim = await store.claimPreparation(30000, scope);
  await store.completePreparation(
    claim!.id,
    claim!.attempt,
    testReceipt(claim, {
      kind: 'content',
      reference: versionInput.artifactDigest
    }),
    scope
  );
  const installed = await store.get(owner, accepted.installation.id);
  const next = await append(item.id, { ...versionInput, label: '2' });
  expect((await app.inject(path + '/updates')).json()).toEqual({ itemIds: [] });
  await publishFixtureVersion(catalog, owner, item.id, next.id, 1);
  expect((await app.inject(path + '/updates')).json()).toEqual({ itemIds: [item.id] });
  expect((await store.get(owner, accepted.installation.id))?.effectiveRevisionId).toBe(
    installed?.effectiveRevisionId
  );
  const updatePlan = (
    await post('/plans', {
      itemId: item.id,
      versionId: next.id,
      host: 'desktop',
      versionPolicy: 'fixed',
      configuration: []
    })
  ).json();
  await post(`/plans/${updatePlan.id}/commit`, { idempotencyKey: 'update' });
  const updateScope = await testScope(store, owner);
  const pending = await store.claimPreparation(30000, updateScope);
  await store.failPreparation(pending!.id, pending!.attempt, 'installation failed', updateScope);
  expect((await app.inject(path + '/updates')).json()).toEqual({ itemIds: [item.id] });
  expect((await store.get(owner, accepted.installation.id))?.effectiveRevisionId).toBe(
    installed?.effectiveRevisionId
  );
  principal = { owner: other };
  expect((await app.inject(path + '/updates')).json()).toEqual({ itemIds: [] });
  principal = { owner };
  await post(`/management/items/${item.id}/withdraw`, { expectedRevision: 2 });
  expect((await app.inject(path + '/updates')).json()).toEqual({ itemIds: [] });
  expect((await store.get(owner, accepted.installation.id))?.effectiveRevisionId).toBe(
    installed?.effectiveRevisionId
  );
});
