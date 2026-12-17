import { ensureTestLocalOwner } from './helpers/local-owner.js';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect, it } from 'vitest';
import { Context } from '@keeco/cordis';
import { SqliteDatabase } from '@keeco/storage';
import { newEntityId } from '@keeco/ids';
import { memoryOrganizationPlugin } from '@keeco/plugins/memory';
import { modelSelectionPlugin, sealModelDispatchInput } from '@keeco/harness';
import { createModelRoutingPlugin, type ModelSelectionRequest } from '@keeco/execution-plane';
import { openSqliteAutomationStore, createAutomationPlugin } from '@keeco/automation';
import Fastify from 'fastify';
import {
  openComposition,
  personalLocalProfile,
  readHostBundle,
  HostBundleOwner,
  initializeHostBundle
} from '@keeco/plugins/composition';
import { InMemoryPluginPlatformStore, StandardPluginService } from '@keeco/plugin-platform';
import { ArtifactService, InMemoryArtifactMetaStore, InMemoryBlobStore } from '@keeco/artifacts';
import type { ModelView } from '@keeco/model-gateway';
import { mountModelRouting, modelRoutingStore } from '../apps/api/src/model-routing.js';
import { openSqliteCoreMemory } from './helpers/local-stores.js';

const cleanup: (() => Promise<unknown>)[] = [];
afterEach(async () => {
  for (const close of cleanup.splice(0).reverse()) await close();
});
async function fixture() {
  const root = await mkdtemp(join(tmpdir(), 'keeco-runtime-user-paths-'));
  cleanup.push(() => rm(root, { recursive: true, force: true }));
  const db = await SqliteDatabase.open(join(root, 'isolated.sqlite'));
  cleanup.push(() => db.close());
  await ensureTestLocalOwner(db);
  return db;
}
it('reviews organization without writing; CAS protects drafts and history survives', async () => {
  const db = await fixture();
  const scope = { kind: 'personal' as const, id: newEntityId() };
  let authorized = true;
  const core = await openSqliteCoreMemory(db, async () =>
    authorized ? [{ ...scope, label: 'Personal', writable: true }] : []
  );
  const ctx = new Context();
  const fiber = ctx.plugin(memoryOrganizationPlugin);
  await fiber;
  cleanup.push(() => fiber.dispose());
  const text = 'Prefer concise answers.\n\nPrefer concise answers.\n\n```js\nx()\nx()\n```';
  await core.saveDocument(
    {},
    { scope, commandId: 'initial', expectedRevision: 0, memory: { text }, enabled: true }
  );
  const proposal = await ctx.get('memoryOrganization')!.propose(text, AbortSignal.timeout(1000));
  expect(proposal.changed).toBe(true);
  expect(proposal.proposed.text).toContain('x()\nx()');
  expect((await core.document({}, scope)).memory.text).toBe(text);
  await core.saveDocument(
    {},
    {
      scope,
      commandId: 'concurrent',
      expectedRevision: 1,
      memory: { text: 'New user fact' },
      enabled: true
    }
  );
  await expect(
    core.saveDocument(
      {},
      {
        scope,
        commandId: 'apply-stale',
        expectedRevision: 1,
        memory: proposal.proposed,
        enabled: true
      }
    )
  ).rejects.toMatchObject({ code: 'memory_conflict' });
  expect((await core.history({}, scope)).map((r) => r.revision)).toEqual([2, 1]);
  authorized = false;
  await expect(core.history({}, scope)).rejects.toMatchObject({ code: 'memory_denied' });
});

it('routes authorized enterprise models by scoped identity, saved order and advertised limits', async () => {
  const db = await fixture();
  const { ownerId } = await ensureTestLocalOwner(db);
  const actor = { ownerId, admin: false, tenantId: newEntityId(), userId: newEntityId() };
  const ctx = new Context();
  const composition = openComposition(
    ctx,
    personalLocalProfile.filter((entry) => entry.id === 'keeco-model-routing')
  );
  cleanup.push(() => composition.dispose());
  const app = Fastify();
  cleanup.push(() => app.close());
  const bundle = await readHostBundle('model-routing');
  const pluginActor = {
    tenantId: actor.tenantId,
    subjectId: actor.userId,
    subjectKind: 'user' as const
  };
  const host: HostBundleOwner = new HostBundleOwner({
    bundles: [bundle],
    composition,
    platform: 'desktop',
    service: (): StandardPluginService => platform
  });
  const platform = new StandardPluginService(new InMemoryPluginPlatformStore(), {
    artifacts: new ArtifactService(new InMemoryArtifactMetaStore(), new InMemoryBlobStore()),
    authority: { authorize: async () => true },
    owners: { 'bundle-host': host }
  });
  const remote = (connection: string, capacity: number | null): ModelView => ({
    id: 'shared-remote-id',
    modelId: 'connected/' + connection + '/device/tenant/shared-remote-id',
    modelOrigin: 'cloud-enterprise',
    modelSource: 'enterprise',
    status: 'enabled',
    modelVendor: null,
    legacyModelIds: [],
    tenantId: 'tenant',
    providerId: 'provider',
    providerName: 'Enterprise',
    ownerUserId: null,
    name: 'Chat',
    upstreamModelId: 'chat',
    upstreamModelName: null,
    baseModelName: null,
    modelTypes: ['text'],
    modelFeatures: ['tools'],
    protocolCapabilities: {},
    webSearchEnabled: false,
    contextLength: capacity,
    maxOutputTokens: capacity === null ? null : 1024,
    pricing: null,
    createdAt: '',
    updatedAt: ''
  });
  const baseline = {
      ...remote('baseline', 16000),
      name: 'Default chat',
      protocolCapabilities: { parameterProfile: 'baseline' }
    },
    partial = { ...remote('partial', null), name: 'Candidate chat' },
    tooSmall = remote('small', 64);
  let rows = [baseline, partial, tooSmall];
  let authenticated = true;
  const routingStore = await modelRoutingStore({ sqlite: db });
  const router = await mountModelRouting({
    app,
    context: ctx,
    composition,
    enabled: async () => host.lifetime(bundle.supply.packageKey).active,
    store: routingStore,
    actor: async () => {
      if (!authenticated) throw new Error('authentication_required');
      return actor;
    },
    executionActor: async () => actor,
    models: async () => rows,
    defaultModel: async () => ({ effectiveModelId: baseline.modelId })
  });
  const url = '/api/self/v1/models/routing';
  const installed = await initializeHostBundle(platform, pluginActor, bundle, { enabled: false });
  expect(installed.observedState).toBe('installed_disabled');
  expect((await app.inject({ url })).statusCode).toBe(200);
  const view = (await app.inject({ url })).json();
  expect(view.defaultKey).toBe(baseline.modelId);
  expect(view.models.map((m: { value: string }) => m.value)).toEqual(rows.map((m) => m.modelId));
  const candidates = [tooSmall.modelId, partial.modelId, baseline.modelId];
  const save = (revision: number, mode: string, choices = candidates) =>
    app.inject({
      method: 'POST',
      url,
      payload: { revision, mode, strategy: 'priority', candidates: choices }
    });
  expect((await save(0, 'auto', ['shared-remote-id'])).statusCode).toBe(409);
  expect((await save(0, 'observe')).statusCode).toBe(200);
  const choice = (await app.inject({ url: url + '?view=choice' })).json();
  expect(Object.keys(choice).sort()).toEqual(['defaultKey', 'models', 'settings']);
  expect(choice.settings).toEqual({ mode: 'observe', candidates });
  expect(choice.models).toContainEqual({ value: partial.modelId, missingFeatures: [] });
  const decide = (
    idempotencyKey: string,
    explicitKey = 'auto',
    requireMatchingParameterProfile = false
  ) =>
    router.select(
      {
        role: 'main',
        prompt: 'x'.repeat(100),
        explicitKey,
        requireMatchingParameterProfile,
        idempotencyKey,
        principal: {
          tenantId: actor.tenantId,
          workspaceId: 'test',
          subject: { kind: 'user', id: actor.userId },
          source: 'http-session',
          delegatedBy: null
        }
      },
      AbortSignal.timeout(2000)
    );
  expect(await decide('configured-before-enabling')).toBeNull();
  expect(host.lifetime(bundle.supply.packageKey).active).toBe(false);
  const enabled = await platform.enable(pluginActor, installed.id, installed.controlVersion);
  const observed = await decide('observe');
  expect(observed?.key).toBe(baseline.modelId);
  expect(observed).not.toHaveProperty('modelRoute');
  expect((await app.inject({ url })).json().recent[0].selected.key).toBe(partial.modelId);
  expect((await save(1, 'auto')).statusCode).toBe(200);
  const modelRoute = {
    defaultModel: 'Default chat',
    selectedModel: 'Candidate chat',
    reason: 'priority'
  };
  expect(await decide('auto')).toMatchObject({ key: partial.modelId, modelRoute });
  const captured = (await routingStore.find(ownerId, 'auto'))!;
  expect(captured.snapshot).toMatchObject({
    settingsRevision: 2,
    defaultKey: baseline.modelId,
    modelNames: { [baseline.modelId]: 'Default chat', [partial.modelId]: 'Candidate chat' },
    role: 'main',
    inputTokens: 100,
    outputTokens: 1,
    inputEstimateMethod: 'utf8-bytes',
    defaultEstimatedCostMicros: null,
    orderedKeys: candidates,
    requiredCapabilities: ['tools']
  });
  expect(captured.snapshot?.candidates).toEqual(
    rows.map((row) => ({
      key: row.modelId,
      capabilities: row.modelFeatures,
      contextWindowTokens: row.contextLength,
      maxOutputTokens: row.maxOutputTokens
    }))
  );
  rows = [baseline, { ...partial, contextLength: 2048, maxOutputTokens: 128 }, tooSmall];
  expect((await decide('short-output'))?.key).toBe(partial.modelId);
  rows = [baseline, { ...partial, name: 'Renamed chat' }, tooSmall];
  expect(await decide('auto')).toHaveProperty('modelRoute', modelRoute);
  expect(await routingStore.find(ownerId, 'auto')).toEqual(captured);
  expect((await app.inject({ url: url + '/records' })).json().records).toContainEqual(captured);
  expect(await decide('explicit', baseline.modelId)).toBeNull();
  const retained = await decide('with-controls', 'auto', true);
  expect(retained?.key).toBe(baseline.modelId);
  expect(retained).not.toHaveProperty('modelRoute');
  rows = [baseline, tooSmall];
  await expect(decide('auto')).rejects.toThrow();
  expect((await decide('after-revocation'))?.key).toBe(baseline.modelId);
  expect((await save(2, 'auto', [baseline.modelId, partial.modelId])).statusCode).toBe(200);
  expect((await decide('saved-with-retired-candidate'))?.key).toBe(baseline.modelId);
  expect((await save(3, 'auto', ['unrelated-revoked-key'])).statusCode).toBe(409);
  expect((await save(3, 'off', [partial.modelId])).statusCode).toBe(200);
  const stopped = await platform.disable(pluginActor, enabled.id, enabled.controlVersion);
  expect((await app.inject({ url })).json().settings).toMatchObject({ revision: 4, mode: 'off' });
  expect((await save(4, 'auto', [partial.modelId])).statusCode).toBe(200);
  expect(await decide('stopped')).toBeNull();
  expect(await initializeHostBundle(platform, pluginActor, bundle, { enabled: false })).toEqual(
    stopped
  );
  await platform.enable(pluginActor, stopped.id, stopped.controlVersion);
  expect((await app.inject({ url })).json().settings).toMatchObject({
    revision: 5,
    mode: 'auto',
    candidates: [partial.modelId]
  });
  authenticated = false;
  expect((await app.inject({ url })).statusCode).toBe(401);
  expect((await app.inject({ url: url + '/records' })).statusCode).toBe(401);
  expect((await save(5, 'off')).statusCode).toBe(401);
});

it('persists model routing, honors observation/explicit modes, deduplicates and rechecks revocation', async () => {
  const db = await fixture();
  const store = await modelRoutingStore({ sqlite: db });
  const accountId = (await ensureTestLocalOwner(db)).ownerId;
  const ctx = new Context();
  const core = ctx.plugin(modelSelectionPlugin);
  await core;
  cleanup.push(() => core.dispose());
  let available = true;
  const fiber = ctx.plugin(
    createModelRoutingPlugin({
      store,
      account: async () => accountId,
      candidates: async () => ({
        role: 'main',
        defaultKey: 'default',
        inputTokens: 100,
        outputTokens: 100,
        requiredCapabilities: [],
        candidates: [
          {
            key: 'default',
            capabilities: [],
            contextWindowTokens: 10000,
            maxOutputTokens: 1000,
            price: { input: 10, output: 10 }
          },
          ...(available
            ? [
                {
                  key: 'candidate',
                  capabilities: [],
                  contextWindowTokens: 10000,
                  maxOutputTokens: 1000,
                  price: { input: 1, output: 1 }
                }
              ]
            : [])
        ]
      })
    })
  );
  await fiber;
  cleanup.push(() => fiber.dispose());
  const service = ctx.get('modelRouting')!;
  const request: ModelSelectionRequest = {
    principal: {
      tenantId: newEntityId(),
      workspaceId: 'test',
      subject: { kind: 'user', id: newEntityId() },
      source: 'http-session',
      delegatedBy: null
    },
    prompt: 'hello',
    role: 'main',
    idempotencyKey: 'first'
  };
  const signal = () => AbortSignal.timeout(2000);
  expect(await service.select(request, signal())).toBeNull();
  await store.save(accountId, {
    mode: 'observe',
    candidates: ['candidate'],
    minimumSavingsRatio: 0.1,
    revision: 0
  });
  expect((await service.select(request, signal()))?.key).toBe('default');
  const observation = (await store.recent(accountId))[0]!;
  expect(observation.selected.key).toBe('candidate');
  expect(observation.selected.estimatedCostMicros).toBeCloseTo(0.0002, 8);
  expect(observation.applied.estimatedCostMicros).toBeCloseTo(0.002, 8);
  expect(observation.snapshot).toMatchObject({
    settingsRevision: 1,
    defaultKey: 'default',
    defaultEstimatedCostMicros: 0.002,
    minimumSavingsRatio: 0.1,
    inputTokens: 100,
    outputTokens: 100
  });
  await expect(
    store.save(accountId, { mode: 'off', candidates: [], minimumSavingsRatio: 0.1, revision: 0 })
  ).rejects.toThrow('conflict');
  await store.save(accountId, {
    mode: 'auto',
    candidates: ['candidate'],
    minimumSavingsRatio: 0.1,
    revision: 1
  });
  const next = { ...request, idempotencyKey: 'second' };
  const [a, b] = await Promise.all([
    service.select(next, signal()),
    service.select(next, signal())
  ]);
  expect(a).toEqual(b);
  expect(a?.key).toBe('candidate');
  expect(await service.select({ ...next, explicitKey: 'default' }, signal())).toBeNull();
  await expect(service.select({ ...next, prompt: 'different' }, signal())).rejects.toThrow(
    'idempotency'
  );
  // A migrated row keeps its original receipt bytes, including the digest under its historical account.
  const legacy = newEntityId();
  await db.query('INSERT INTO identity_accounts(id,created_at) VALUES(?,?)', [
    legacy,
    new Date().toISOString()
  ]);
  await db.query(
    'INSERT INTO host_owner_legacy_accounts(account_id,owner_id,migrated_at) VALUES(?,?,?)',
    [legacy, accountId, new Date().toISOString()]
  );
  const prior = (await store.find(accountId, next.idempotencyKey))!;
  const oldReceipt = {
    ...prior,
    digest: sealModelDispatchInput({
      strategyInput: {
        account: legacy,
        tenant: next.principal.tenantId,
        subject: next.principal.subject,
        prompt: next.prompt,
        session: next.sessionId ?? null,
        role: next.role
      }
    }).requestDigest
  };
  delete oldReceipt.snapshot;
  await store.retain(accountId, 'historical', oldReceipt);
  const replay = { ...next, idempotencyKey: 'historical' };
  expect(await service.select(replay, signal())).toEqual(prior.applied);
  expect(await store.find(accountId, 'historical')).toEqual(oldReceipt);
  expect((await store.find(accountId, 'historical'))?.snapshot).toBeUndefined();
  await expect(service.select({ ...replay, prompt: 'different' }, signal())).rejects.toThrow(
    'idempotency'
  );
  available = false;
  await expect(service.select(next, signal())).rejects.toThrow();
  await expect(service.select(replay, signal())).rejects.toThrow();
  const reopened = await modelRoutingStore({ sqlite: db });
  expect((await reopened.read(accountId)).mode).toBe('auto');
  expect(await reopened.recent(newEntityId())).toEqual([]);
});

it('persists change cursors, coalesces while running, pauses and resumes without duplicate occurrences', async () => {
  const db = await fixture();
  const store = await openSqliteAutomationStore(db);
  const actor = { tenantId: newEntityId(), userId: newEntityId() };
  const task = await store.write(actor, {
    name: 'Watch',
    prompt: 'Review changed memory',
    agentId: newEntityId(),
    enabled: true,
    schedule: {
      kind: 'change',
      source: 'memory.document@1',
      resource: 'authorized',
      initialCursor: '1'
    }
  });
  expect(task.enabled).toBe(true);
  expect(task.nextDueAt).toBeNull();
  expect(await store.materializeDue()).toBe(0);
  expect(await store.observeChange(task, '1')).toBe(false);
  expect(
    (await Promise.all([store.observeChange(task, '2'), store.observeChange(task, '2')])).filter(
      Boolean
    )
  ).toHaveLength(1);
  expect(await store.observeChange(task, '3')).toBe(false);
  const restarted = await openSqliteAutomationStore(db);
  expect(await restarted.observeChange(task, '2')).toBe(false);
  const paused = await store.setEnabled(actor, task.id, false);
  expect(await restarted.observeChange(paused, '3')).toBe(false);
  const resumed = await store.setEnabled(actor, task.id, true);
  expect(await restarted.observeChange(resumed, '3')).toBe(true);
  expect((await store.listRuns(actor)).map((r) => r.status).sort()).toEqual(['pending', 'skipped']);
  expect(await store.listRuns({ ...actor, userId: newEntityId() })).toEqual([]);
});

it('unloads change sources and still permits pausing a task whose source was revoked', async () => {
  const db = await fixture();
  const store = await openSqliteAutomationStore(db);
  const ctx = new Context();
  const fiber = ctx.plugin(
    createAutomationPlugin({
      store,
      autoPoll: false,
      execution: {
        prepare: async () => ({}),
        find: async () => null,
        start: async () => newEntityId(),
        outcome: async () => ({ status: 'succeeded' })
      }
    })
  );
  await fiber;
  cleanup.push(() => fiber.dispose());
  const source = ctx.plugin({
    name: 'test-change-source',
    inject: ['automation'],
    apply(scope) {
      scope.automation.registerChangeSource({ key: 'test@1', read: async () => '1' });
    }
  });
  await source;
  const actor = { tenantId: newEntityId(), userId: newEntityId() };
  const task = await ctx.automation.write(actor, {
    name: 'Watch',
    prompt: 'Read',
    agentId: newEntityId(),
    enabled: true,
    schedule: { kind: 'change', source: 'test@1', resource: 'resource' }
  });
  await source.dispose();
  expect((await ctx.automation.setEnabled(actor, task.id, false)).enabled).toBe(false);
  await expect(ctx.automation.setEnabled(actor, task.id, true)).rejects.toMatchObject({
    code: 'automation_source_unavailable'
  });
});
