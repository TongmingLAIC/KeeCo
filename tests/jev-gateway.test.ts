import { createGovernedNativeModelCall } from '@keeco/execution-plane';
import Fastify from 'fastify';
import { mkdtemp, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { Context } from '@keeco/cordis';
import { openComposition, personalLocalProfile } from '@keeco/plugins/composition';
import { mountModelRouting, modelRoutingStore } from '../apps/api/src/model-routing.js';
import { SqliteDatabase } from '@keeco/storage';
import { ensureTestLocalOwner } from './helpers/local-owner.js';
import { HarnessHost, ModuleResolver } from '@keeco/harness';
import { SessionId } from '@keeco/harness/runtime/session';
import { createUserMessage } from '@keeco/harness/runtime/types';
import { newEntityId } from '@keeco/ids';
import {
  InMemoryModelCatalogStore,
  ModelCatalogService,
  ProviderCredentialResolver,
  ProviderProbe,
  TenantScopeModelAccessPolicy
} from '@keeco/model-gateway';
import { createInMemoryRateWindows, QuotaGuard } from '@keeco/quota';
import { generateMasterKey, SecretsBox } from '@keeco/secrets';
import { InMemoryUsageStore, UsageMeter } from '@keeco/usage';
import { expect, it, onTestFinished, vi } from 'vitest';
import { readSourceDecisionPlugin } from '../packages/execution-plane/src/harness/read-source-decision.js';

const text = '查一下上次聊过的项目进度。';
const upstream = 'autotrust/jev-27b-vl';
const endpoint = 'https://api.novita.ai/v3/autotrust/v1';
const positive = {
  options: ['false', 'true'],
  choice: 'true',
  choice_index: 1,
  probabilities: [0.05, 0.95],
  usage: { prompt_tokens: 4, completion_tokens: 1, total_tokens: 5 }
};

async function fixture() {
  const actor = {
    tenantId: newEntityId(),
    userId: newEntityId(),
    admin: false,
    managementScope: 'own' as const
  };
  const store = new InMemoryModelCatalogStore();
  const policy = new TenantScopeModelAccessPolicy(store);
  const credentials = new ProviderCredentialResolver(
    new SecretsBox({ masterKey: generateMasterKey() })
  );
  const requests: Request[] = [];
  const respond = vi.fn(() => Response.json(positive));
  const fetchImpl: typeof fetch = async (url, init) => {
    requests.push(new Request(url, init));
    return respond();
  };
  const catalog = new ModelCatalogService(
    store,
    credentials,
    new ProviderProbe({ store, credentials, fetchImpl }),
    policy
  );
  const provider = await catalog.createProvider(actor, {
    providerKey: 'novita',
    name: 'Novita',
    baseUrl: endpoint,
    apiKey: 'fixture-only'
  });
  const register = (modelId: string, upstreamModelId: string) =>
    catalog.createModel(actor, {
      providerId: provider.id,
      modelId,
      name: modelId,
      protocol: 'model.extension',
      upstreamModelId
    });
  const model = await register('discovery', upstream);
  const resolve = vi.fn(async (): Promise<string | undefined> => model.id);
  const usage = new InMemoryUsageStore();
  const call = createGovernedNativeModelCall({
    store,
    policy,
    credentials,
    fetchImpl,
    quotaGuard: new QuotaGuard(createInMemoryRateWindows()),
    usageMeter: new UsageMeter(usage, { pricingFor: async () => null }),
    traceSink: null
  });
  const host = new HarnessHost();
  onTestFinished(async () => {
    await host.close();
  });
  const generation = await host.prepare({
    publicationId: newEntityId(),
    entries: [],
    moduleResolver: new ModuleResolver({ mode: 'release' }),
    decisionPlugins: [readSourceDecisionPlugin({ call, resolve })]
  });
  const ctx = generation.internalContext();
  const select = async (userId = actor.userId) => {
    const { agent } = await ctx.agents.create({
      sessionId: SessionId(newEntityId()),
      agentOptions: { provider: 'fixture', model: 'fixture' }
    });
    agent.session.append('turn/start', { turn: 1 });
    agent.session.append(
      'user/message',
      createUserMessage({
        source: { kind: 'user' },
        content: [{ type: 'text', text }]
      }),
      { surfaceOp: 'append' }
    );
    return ctx.readSourceSelection.select(
      agent,
      {
        tenantId: actor.tenantId,
        workspaceId: newEntityId(),
        subject: { kind: 'user', id: userId },
        source: 'http-session',
        delegatedBy: null
      },
      agent.session.workingEvents(),
      new AbortController().signal,
      async (names) => new Set(names)
    );
  };
  return { actor, usage, call, requests, respond, select, resolve, register, model, catalog };
}

it('offers only authorized Jev operations and clears the independent opt-in without a default chat model', async () => {
  const { actor, catalog, register, model, requests } = await fixture();
  const other = await register('not-jev', 'other-model');
  const dir = await mkdtemp(join(tmpdir(), 'keeco-jev-'));
  const db = await SqliteDatabase.open(join(dir, 'test.sqlite'));
  const app = Fastify();
  const context = new Context();
  const composition = openComposition(
    context,
    personalLocalProfile.filter((e) => e.id === 'keeco-model-routing')
  );
  onTestFinished(async () => {
    await app.close();
    await composition.dispose();
    await db.close();
    await rm(dir, { recursive: true, force: true });
  });
  const { ownerId } = await ensureTestLocalOwner(db);
  const storage = await modelRoutingStore({ sqlite: db });
  const identity = async () => ({ ...actor, ownerId });
  await mountModelRouting({
    app,
    context,
    composition,
    store: storage,
    actor: identity,
    executionActor: identity,
    enabled: async () => true,
    models: async () => [],
    decisionCatalog: catalog,
    defaultModel: async () => ({ effectiveModelId: null })
  });
  const url = '/api/self/v1/models/routing';
  const view = (await app.inject({ url })).json();
  expect(view.decisionModels).toEqual([expect.objectContaining({ value: model.id })]);
  expect(view.settings.readSourceModel).toBeUndefined();
  const save = (
    revision: number,
    readSourceModel?: string,
    strategyModels?: Record<string, string>
  ) =>
    app.inject({
      url,
      method: 'POST',
      payload: { revision, mode: 'off', readSourceModel, strategyModels }
    });
  expect((await save(0, other.id)).statusCode).toBe(409);
  expect((await save(0, model.id)).statusCode).toBe(200);
  expect((await storage.read(ownerId)).readSourceModel).toBe(model.id);
  expect((await storage.read(ownerId)).strategyModels).toBeUndefined();
  const uses = {
    capabilities: model.id,
    context: model.id,
    workflow: model.id,
    delegation: model.id
  };
  expect((await save(1, model.id, { ...uses, context: other.id })).statusCode).toBe(409);
  expect((await save(1, model.id, { unknown: model.id })).statusCode).toBe(409);
  expect((await save(1, undefined, uses)).statusCode).toBe(200);
  expect((await storage.read(ownerId)).readSourceModel).toBeUndefined();
  expect((await storage.read(ownerId)).strategyModels).toEqual(uses);
  const saved = await storage.save(ownerId, {
    ...(await storage.read(ownerId)),
    mode: 'auto',
    candidates: ['saved'],
    strategyModels: { capabilities: other.id, context: model.id }
  });
  const change = (strategyModels: Record<string, string>) =>
    app.inject({ url, method: 'POST', payload: { ...saved, strategyModels } });
  expect((await change({ workflow: other.id })).statusCode).toBe(409);
  expect((await change({ context: model.id })).statusCode).toBe(200);
  expect((await storage.read(ownerId)).strategyModels).toEqual({ context: model.id });
  expect(requests).toHaveLength(0);
});

it('dispatches each source through the authorized Novita adapter and accounts for each response', async () => {
  const { actor, usage, requests, respond, select } = await fixture();
  respond
    .mockImplementationOnce(() => Response.json(positive))
    .mockImplementationOnce(() =>
      Response.json({ ...positive, choice: 'false', choice_index: 0, probabilities: [0.95, 0.05] })
    );
  expect(await select()).toEqual(['session.search']);
  expect(requests).toHaveLength(2);
  for (const request of requests) {
    expect(request.url).toBe(endpoint + '/decide');
    expect(request.method).toBe('POST');
    expect(request.headers.get('authorization')).toBe('Bearer fixture-only');
    expect(await request.json()).toEqual({
      model: upstream,
      state: JSON.stringify({ request: text }),
      kind: 'noul',
      question: expect.any(String),
      thinking: 'off'
    });
  }
  const receipt = { protocol: 'model.extension', status: 'succeeded', usage: { totalTokens: 5 } };
  expect(await usage.list(actor.tenantId)).toMatchObject([receipt, receipt]);
});

it('prevents dispatch for missing bindings, aliases, a different upstream model or an ungranted user', async () => {
  const { resolve, requests, select, register, model } = await fixture();
  const other = await register('unrelated', 'another-model');
  for (const id of [undefined, model.modelId, other.id]) {
    resolve.mockResolvedValue(id);
    expect(await select()).toEqual([]);
  }
  resolve.mockResolvedValue(model.id);
  expect(await select(newEntityId())).toEqual([]);
  expect(requests).toHaveLength(0);
});

it('requires both the authorized service and endpoint even when the model identifiers match', async () => {
  const { actor, model, call, requests } = await fixture();
  const expected = {
    catalogId: model.id,
    upstreamModelId: upstream,
    serviceId: 'Model/keeco/novita',
    endpoint: 'decision'
  };
  for (const change of [{ serviceId: 'Model/example/other' }, { endpoint: 'other' }]) {
    await expect(
      call({
        ...actor,
        modelIdentifier: model.id,
        request: {
          protocol: 'model.extension',
          expectedModel: { ...expected, ...change },
          body: {
            operation: 'model.novita.decide',
            version: '1.0.0',
            input: { kind: 'noul', question: 'Needs prior conversations?', state: text }
          }
        }
      })
    ).rejects.toMatchObject({ code: 'model_route_unavailable' });
  }
  expect(requests).toHaveLength(0);
});

it('discards the whole suggestion when the second answer is invalid or the binding is revoked in flight', async () => {
  const { respond, resolve, select, requests } = await fixture();
  respond
    .mockImplementationOnce(() => Response.json(positive))
    .mockImplementationOnce(() => Response.json({ ...positive, probabilities: [0.5, 0.95] }));
  expect(await select()).toEqual([]);
  expect(requests).toHaveLength(2);
  respond.mockImplementationOnce(() => {
    resolve.mockResolvedValue(undefined);
    return Response.json(positive);
  });
  expect(await select()).toEqual([]);
  expect(requests).toHaveLength(3);
});
