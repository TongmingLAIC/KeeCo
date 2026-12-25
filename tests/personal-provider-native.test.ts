import Fastify from 'fastify';
import { openIdentityDirectory } from './helpers/identity-directory.js';
import {
  configureLocalModelTransport,
  localDataGateway
} from '../apps/api/src/local-data-models.js';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { newEntityId } from '@keeco/ids';
import { SecretsBox, generateMasterKey } from '@keeco/secrets';
import { QuotaGuard, createInMemoryRateWindows } from '@keeco/quota';
import {
  InMemoryUsageStore,
  UsageMeter,
  MonthlyBudgetError,
  type MonthlyBudgetService
} from '@keeco/usage';
import {
  GatewayKeyService,
  InMemoryGatewayApiKeyStore,
  InMemoryModelCatalogStore,
  ModelCatalogService,
  ProviderCredentialResolver,
  ProviderProbe,
  TenantScopeModelAccessPolicy,
  createNativeModelCall,
  resolveNativeBinding,
  validateNativeBinding,
  type GatewayTraceRecord,
  type ModelPrincipal
} from '@keeco/model-gateway';
import { createGovernedNativeModelCall } from '@keeco/execution-plane';
import type { FairScheduler } from '@keeco/storage';
import { deferred } from './helpers/resource-deferred.js';
import { registerGatewayRoutes } from '../apps/api/src/gateway.js';

const closes: (() => Promise<unknown>)[] = [];
afterEach(async () => {
  vi.unstubAllGlobals();
  for (const close of closes.splice(0).reverse()) await close();
});

async function fixture(scheduler?: FairScheduler) {
  const actor = { tenantId: newEntityId(), userId: newEntityId(), admin: false };
  let subjects: ModelPrincipal[] = [actor];
  const store = new InMemoryModelCatalogStore();
  const credentials = new ProviderCredentialResolver(
    new SecretsBox({ masterKey: generateMasterKey() })
  );
  const policy = new TenantScopeModelAccessPolicy(store, async () => subjects);
  const service = new ModelCatalogService(
    store,
    credentials,
    new ProviderProbe({ store, credentials }),
    policy
  );
  const provider = await service.createProvider(actor, {
    providerKey: 'zai',
    name: 'Synthetic provider',
    baseUrl: 'https://provider.invalid/api/anthropic',
    apiKey: 'synthetic-secret'
  });
  const upstream = vi.fn(
    async (_url: unknown, _init: unknown) =>
      new Response(
        JSON.stringify({
          id: 'external-message',
          type: 'message',
          role: 'assistant',
          model: 'glm-5.3',
          content: [{ type: 'text', text: 'synthetic response' }],
          stop_reason: 'end_turn',
          usage: { input_tokens: 5, output_tokens: 3 }
        }),
        { headers: { 'content-type': 'application/json' } }
      )
  );
  vi.stubGlobal('fetch', upstream);
  const usage = new InMemoryUsageStore();
  const traces: GatewayTraceRecord[] = [];
  const quotaGuard = new QuotaGuard({
    ...createInMemoryRateWindows(),
    ...(scheduler ? { scheduler } : {})
  });
  const nativeCall = createGovernedNativeModelCall({
    fetchImpl: fetch,
    store,
    policy,
    credentials,
    quotaGuard,
    usageMeter: new UsageMeter(usage),
    traceSink: {
      write: async (trace) => {
        traces.push(trace);
      }
    }
  });
  const keys = new GatewayKeyService(new InMemoryGatewayApiKeyStore());
  const key = await keys.create({ ...actor, name: 'synthetic key' });
  const app = Fastify({ logger: false });
  closes.push(() => app.close());
  registerGatewayRoutes(app, {
    keys,
    nativeCall,
    modelCall: null,
    listAuthorizedModels: async () => []
  });
  const request = (model = 'zai/glm-5.3', token = key.token) =>
    app.inject({
      method: 'POST',
      url: '/api/llm/anthropic/v1/messages',
      headers: { 'x-api-key': token },
      payload: {
        model,
        max_tokens: 16,
        messages: [{ role: 'user', content: 'synthetic input' }],
        vendor_extension: true
      }
    });
  return {
    actor,
    store,
    credentials,
    policy,
    service,
    provider,
    upstream,
    usage,
    traces,
    nativeCall,
    keys,
    key,
    request,
    setSubjects: (next: ModelPrincipal[]) => {
      subjects = next;
    }
  };
}

it('retries only unbilled inference refusals with fresh authority checks and metered attempts', async () => {
  const { actor: principal, store, credentials, service, provider } = await fixture();
  const model = await service.createModel(principal, {
    providerId: provider.id,
    modelId: 'review',
    upstreamModelId: 'review',
    name: 'Review',
    protocol: 'openai.chat'
  });
  const directory = await openIdentityDirectory();
  closes.push(() => directory.close());
  await directory.seedUser({ id: principal.userId, tenantId: principal.tenantId });
  const db = directory.db;
  const validations: number[] = [];
  let checks = 0;
  const usage = { prompt_tokens: 2, completion_tokens: 2, total_tokens: 4 };
  configureLocalModelTransport(db, async () => {
    validations.push(checks);
    if (validations.length === 3)
      return Response.json({
        choices: [{ message: { role: 'assistant', content: 'ok' }, finish_reason: 'stop' }],
        usage
      });
    if (validations.length === 4) return Response.json({ usage }, { status: 529 });
    if (validations.length === 5)
      return Response.json({}, { status: 529, headers: { 'Retry-After': '600' } });
    return Response.json({}, { status: 529 });
  });
  const retry = await localDataGateway(db, store, credentials, 5000, {
    refusedInferenceUntil: performance.now() + 20_000
  });
  const review = () =>
    retry({
      ...principal,
      modelIdentifier: model.id,
      request: {
        protocol: 'openai.chat',
        signal: AbortSignal.timeout(5000),
        body: { messages: [{ role: 'user', content: 'check' }], max_tokens: 8 },
        validateInput: async () => {
          checks++;
        }
      }
    });
  const traceCount = async () =>
    Number(
      (await db.query('SELECT count(DISTINCT request_id) AS n FROM data_model_traces')).rows[0]?.n
    );
  const before = await traceCount();
  expect(await new Response((await review()).body).json()).toMatchObject({ usage });
  expect(await traceCount()).toBe(before + 3);
  expect(validations[2]).toBeGreaterThan(validations[1]!);
  await expect(review()).rejects.toMatchObject({ status: 529, retryable: false });
  await expect(review()).rejects.toMatchObject({ status: 529, retryAfterMs: 600_000 });
  expect(validations).toHaveLength(5);
  await expect(review()).rejects.toMatchObject({ status: 529 });
  expect(validations).toHaveLength(8);
});

async function messagesFixture(reuseProviderMetadata = true) {
  const f = await fixture();
  const nativeCall = createNativeModelCall({
    store: f.store,
    policy: f.policy,
    credentials: f.credentials,
    reuseProviderMetadata,
    fetchImpl: fetch
  });
  const metadata = vi.fn(async () => Response.json({ max_tokens: 8192 }));
  const messages = vi.fn(f.upstream.getMockImplementation()!);
  const validateInput = vi.fn(async () => {});
  const limits: number[] = [];
  f.upstream.mockImplementation((url, init) => {
    if (String(url).endsWith('/v1/models/glm-5.3')) return metadata();
    limits.push(JSON.parse((init as RequestInit).body as string).max_tokens);
    return messages(url, init);
  });
  const send = async (maxTokens?: number) => {
    const result = await nativeCall({
      ...f.actor,
      modelIdentifier: 'zai/glm-5.3',
      request: {
        protocol: 'anthropic.messages',
        validateInput,
        body: { model: 'zai/glm-5.3', messages: [], max_tokens: maxTokens }
      }
    });
    await new Response(result.body).text();
  };
  return { ...f, metadata, messages, validateInput, limits, send };
}

describe('personal provider native addresses', () => {
  it('correlates monthly admission errors with the real native trace and never sends upstream', async () => {
    const fixtureState = await fixture();
    const admin = { ...fixtureState.actor, admin: true, managementScope: 'platform' as const };
    const provider = await fixtureState.service.createProvider(admin, {
      providerKey: 'company',
      name: 'Company',
      baseUrl: 'https://provider.invalid/v1',
      apiKey: 'synthetic'
    });
    const model = await fixtureState.service.createModel(admin, {
      providerId: provider.id,
      modelId: 'shared-budget',
      upstreamModelId: 'synthetic',
      name: 'Budget',
      protocol: 'anthropic.messages'
    });
    const meter = new UsageMeter(new InMemoryUsageStore());
    vi.spyOn(meter, 'reserve').mockRejectedValue(new MonthlyBudgetError('monthly_quota_exceeded'));
    const traces: GatewayTraceRecord[] = [];
    const call = createGovernedNativeModelCall({
      fetchImpl: fetch,
      store: fixtureState.store,
      policy: fixtureState.policy,
      credentials: fixtureState.credentials,
      quotaGuard: new QuotaGuard(createInMemoryRateWindows()),
      usageMeter: meter,
      traceSink: {
        write: async (trace) => {
          traces.push(trace);
        }
      }
    });
    let failure: unknown;
    try {
      await call({
        ...fixtureState.actor,
        modelIdentifier: model.id,
        request: { protocol: 'anthropic.messages', body: { messages: [], max_tokens: 16 } }
      });
    } catch (error) {
      failure = error;
    }
    expect(failure).toMatchObject({
      code: 'monthly_quota_exceeded',
      httpStatus: 402,
      publicDetails: { requestId: traces[0]!.requestId }
    });
    expect(traces.at(-1)).toMatchObject({
      statusCode: 402,
      errorReason: 'monthly_quota_exceeded',
      responseSummary: { dispatched: false }
    });
    expect(fixtureState.upstream).not.toHaveBeenCalled();
  });
  it('admits 33 simultaneous native requests without the retired concurrency queue', async () => {
    const scheduler = {
      enqueue: vi.fn(async () => false),
      claim: vi.fn(async () => false),
      release: vi.fn(async () => {})
    };
    const f = await fixture(scheduler);
    const gate = deferred<void>();
    const response = f.upstream.getMockImplementation()!;
    f.upstream.mockImplementation(async (url, init) => {
      await gate.promise;
      return response(url, init);
    });
    const calls = Array.from({ length: 33 }, () => Promise.resolve(f.request()));
    const completed = Promise.all(calls);
    try {
      await vi.waitFor(() => expect(f.upstream).toHaveBeenCalledTimes(33));
      expect(scheduler.enqueue).not.toHaveBeenCalled();
    } finally {
      gate.resolve();
    }
    expect((await completed).every((r) => r.statusCode === 200)).toBe(true);
  });

  it('forwards an unregistered model, preserves nested upstream names and records honest identities/cost', async () => {
    const f = await fixture();
    const response = await f.request('zai/vendor/glm-5.3');
    expect(response.statusCode, response.body).toBe(200);
    const [url, init] = f.upstream.mock.calls[0]!;
    expect(String(url)).toBe('https://provider.invalid/api/anthropic/v1/messages');
    expect(JSON.parse((init as RequestInit).body as string)).toMatchObject({
      model: 'vendor/glm-5.3',
      vendor_extension: true
    });
    expect(await f.store.listModels(f.actor.tenantId, {})).toEqual([]);
    expect(await f.usage.list(f.actor.tenantId)).toEqual([
      expect.objectContaining({
        modelCatalogId: null,
        routeId: null,
        providerId: f.provider.id,
        modelId: 'zai/vendor/glm-5.3',
        costMicros: null,
        usage: { promptTokens: 5, completionTokens: 3, totalTokens: 8 }
      })
    ]);
    expect(f.traces.at(-1)).toMatchObject({
      modelCatalogId: null,
      providerId: f.provider.id,
      status: 'succeeded'
    });
  });

  it('keeps per-call Messages lookups when metadata reuse is disabled', async () => {
    const f = await messagesFixture(false);
    await f.send();
    await f.send();
    expect(f.metadata).toHaveBeenCalledTimes(2);
    expect(f.limits).toEqual([8192, 8192]);
  });

  it('reuses Messages metadata only for defaults and rechecks live membership on hits', async () => {
    const f = await messagesFixture();
    await f.send();
    const validations = f.validateInput.mock.calls.length;
    await f.send();
    expect(f.validateInput).toHaveBeenCalledTimes(2 * validations);
    await f.send(32768);
    f.validateInput.mockImplementationOnce(async () => f.setSubjects([]));
    await expect(f.send()).rejects.toMatchObject({ code: 'model_not_authorized' });
    expect(f.metadata).toHaveBeenCalledTimes(1);
    expect(f.limits).toEqual([8192, 8192, 32768]);
  });

  it('does not persist missing, invalid or failed capacity lookups', async () => {
    const f = await messagesFixture();
    f.metadata
      .mockResolvedValueOnce(new Response(null, { status: 404 }))
      .mockResolvedValueOnce(Response.json({ max_tokens: 0 }))
      .mockResolvedValueOnce(new Response(null, { status: 503 }));
    await f.send();
    await f.send();
    await expect(f.send()).rejects.toMatchObject({ status: 503 });
    await f.send();
    expect(f.metadata).toHaveBeenCalledTimes(4);
    expect(f.limits).toEqual([25_600, 25_600, 8192]);
  });

  it('refuses credential rotation during lookup and refreshes the new connection', async () => {
    const f = await messagesFixture();
    f.metadata.mockImplementationOnce(async () => {
      await f.service.updateProvider(f.actor, f.provider.id, { apiKey: 'rotated-secret' });
      return Response.json({ max_tokens: 1024 });
    });
    await expect(f.send()).rejects.toMatchObject({ code: 'model_revision_drift' });
    await f.send();
    expect(f.metadata).toHaveBeenCalledTimes(2);
    expect(f.limits).toEqual([8192]);
  });

  it.each([true, false])('retains a correction only after a successful retry (%s)', async (ok) => {
    const f = await messagesFixture();
    f.messages.mockResolvedValueOnce(
      Response.json(
        { error: { code: '1210', message: 'max_tokens参数非法：限制数值范围[1,4096]' } },
        { status: 400 }
      )
    );
    if (ok) await f.send();
    else {
      f.messages.mockResolvedValueOnce(new Response(null, { status: 503 }));
      await expect(f.send()).rejects.toMatchObject({ status: 503 });
      f.metadata.mockResolvedValueOnce(Response.json({ max_tokens: 6144 }));
    }
    await f.send();
    expect(f.metadata).toHaveBeenCalledTimes(ok ? 1 : 2);
    expect(f.limits).toEqual([8192, 4096, ok ? 4096 : 6144]);
  });

  it('enforces key model/endpoint scopes and revocation before transmission', async () => {
    const f = await fixture();
    for (const scopes of [{ models: ['other/model'] }, { endpoints: ['responses'] }]) {
      const restricted = await f.keys.create({ ...f.actor, name: 'restricted', scopes });
      expect((await f.request(undefined, restricted.token)).statusCode).toBe(403);
    }
    await f.keys.revoke(f.actor.tenantId, f.key.key.id);
    expect((await f.request()).statusCode).toBe(401);
    expect(f.upstream).not.toHaveBeenCalled();
  });

  it('only resolves owned providers, never a shared or another user provider', async () => {
    const f = await fixture();
    await f.store.deleteProvider(f.actor.tenantId, f.provider.id);
    for (const ownerUserId of [newEntityId(), null]) {
      await f.store.createProvider({
        id: newEntityId(),
        tenantId: f.actor.tenantId,
        providerKey: 'zai',
        name: 'Foreign',
        baseUrl: 'https://foreign.invalid',
        credentialRef: 'never-decrypt',
        status: 'active',
        rpmLimit: null,
        tpmLimit: null,
        spendLimitMicros: null,
        ownerUserId
      });
    }
    expect((await f.request()).statusCode).toBe(404);
    expect(f.upstream).not.toHaveBeenCalled();
  });

  it('refuses disabled, missing-credential, deleted providers and malformed addresses', async () => {
    const f = await fixture();
    expect((await f.request('zai/')).statusCode).toBe(400);
    await f.service.updateProvider(f.actor, f.provider.id, { status: 'disabled' });
    expect((await f.request()).statusCode).toBe(503);
    await f.store.updateProvider(f.actor.tenantId, f.provider.id, {
      status: 'active',
      credentialRef: ''
    });
    expect((await f.request()).statusCode).toBe(503);
    await f.store.deleteProvider(f.actor.tenantId, f.provider.id);
    expect((await f.request()).statusCode).toBe(404);
    expect(f.upstream).not.toHaveBeenCalled();
  });

  it('shares provider RPM across arbitrary model names and fails closed on unverifiable budgets', async () => {
    const f = await fixture();
    await f.service.updateProvider(f.actor, f.provider.id, { rpmLimit: 1 });
    expect((await f.request()).statusCode).toBe(200);
    const limited = await f.request('zai/another-model');
    expect(limited.statusCode).toBe(429);
    expect(limited.headers['retry-after']).toBeDefined();
    await f.service.updateProvider(f.actor, f.provider.id, { rpmLimit: null, tpmLimit: 100 });
    expect((await f.request()).json().error.code).toBe('provider_budget_operation_unverifiable');
    await f.service.updateProvider(f.actor, f.provider.id, {
      tpmLimit: null,
      spendLimitMicros: 100
    });
    expect((await f.request()).statusCode).toBe(503);
    expect(f.upstream).toHaveBeenCalledTimes(1);
  });

  it.each(
    (['disabled', 'credential', 'limits', 'address', 'membership'] as const).flatMap((change) =>
      (['resolution', 'admission'] as const).map((phase) => ({ change, phase }))
    )
  )('revalidates $change changes after $phase', async ({ change, phase }) => {
    const f = await fixture();
    const nativeCall = createNativeModelCall({
      store: f.store,
      policy: f.policy,
      credentials: f.credentials,
      onStart: async () => {
        const mutate = async () => {
          if (change === 'membership') f.setSubjects([]);
          else
            await f.service.updateProvider(f.actor, f.provider.id, {
              ...(change === 'disabled' ? { status: 'disabled' as const } : {}),
              ...(change === 'credential' ? { apiKey: 'rotated-secret' } : {}),
              ...(change === 'limits' ? { rpmLimit: 1 } : {}),
              ...(change === 'address'
                ? { baseUrl: 'https://changed.invalid', apiKey: 'changed-fixture' }
                : {})
            });
        };
        if (phase === 'resolution') await mutate();
        return {
          beforeDispatch: phase === 'admission' ? mutate : async () => {},
          settle: async () => {}
        };
      }
    });
    await expect(
      nativeCall({
        ...f.actor,
        modelIdentifier: 'zai/glm-5.3',
        request: {
          protocol: 'anthropic.messages',
          body: { model: 'zai/glm-5.3', max_tokens: 16, messages: [] }
        }
      })
    ).rejects.toThrow();
    expect(f.upstream).not.toHaveBeenCalled();
  });

  it('refuses ambiguous owned names, and verifies ownership again on pinned requests', async () => {
    const f = await fixture();
    const binding = await resolveNativeBinding(
      f.store,
      f.policy,
      f.actor,
      'zai/glm-5.3',
      'anthropic.messages'
    );
    f.setSubjects([{ ...f.actor, userId: newEntityId() }]);
    await expect(validateNativeBinding(f.store, f.policy, f.actor, binding)).rejects.toMatchObject({
      code: 'model_not_authorized'
    });
    const other = { tenantId: newEntityId(), userId: newEntityId(), admin: false };
    f.setSubjects([f.actor, other]);
    await f.service.createProvider(other, {
      providerKey: 'zai',
      name: 'Other owned',
      baseUrl: 'https://other.invalid',
      apiKey: 'test'
    });
    expect((await f.request()).statusCode).toBe(400);
    expect(f.upstream).not.toHaveBeenCalled();
  });

  it('keeps catalog UUID and alias resolution while owned prefixes win over shared aliases', async () => {
    const f = await fixture();
    const model = await f.service.createModel(f.actor, {
      providerId: f.provider.id,
      modelId: 'catalog-alias',
      upstreamModelId: 'registered-upstream',
      name: 'Registered',
      protocol: 'anthropic.messages'
    });
    for (const identifier of [model.id, model.modelId]) {
      expect((await f.request(identifier)).statusCode).toBe(200);
      expect(
        JSON.parse((f.upstream.mock.calls.at(-1)![1] as RequestInit).body as string).model
      ).toBe('registered-upstream');
    }
    const admin = { ...f.actor, admin: true, managementScope: 'platform' as const };
    const shared = await f.service.createProvider(admin, {
      providerKey: 'shared',
      name: 'Shared',
      baseUrl: 'https://shared.invalid',
      apiKey: 'shared-secret'
    });
    await f.service.createModel(admin, {
      providerId: shared.id,
      modelId: 'zai/glm-5.3',
      upstreamModelId: 'wrong',
      name: 'Collision',
      protocol: 'anthropic.messages'
    });
    expect((await f.request()).statusCode).toBe(200);
    expect(JSON.parse((f.upstream.mock.calls.at(-1)![1] as RequestInit).body as string).model).toBe(
      'glm-5.3'
    );
  });
  it('meters personal-provider calls without pricing or monthly billing, including registered models', async () => {
    const f = await fixture();
    const monthly = {
      isManaged: vi.fn(async () => true),
      reserve: vi.fn(),
      pricingForReceipt: vi.fn()
    };
    const pricing = {
      pricingFor: vi.fn(async () => ({ inputPer1k: 1, outputPer1k: 2, currency: 'CNY' }))
    };
    const usage = new InMemoryUsageStore();
    const meter = new UsageMeter(usage, pricing, monthly as unknown as MonthlyBudgetService);
    const call = createGovernedNativeModelCall({
      fetchImpl: fetch,
      store: f.store,
      policy: f.policy,
      credentials: f.credentials,
      quotaGuard: new QuotaGuard(createInMemoryRateWindows()),
      usageMeter: meter,
      traceSink: null
    });
    const model = await f.service.createModel(f.actor, {
      providerId: f.provider.id,
      modelId: 'priced-personal',
      upstreamModelId: 'glm-5.3',
      name: 'Personal',
      protocol: 'anthropic.messages'
    });
    for (const identifier of ['zai/glm-5.3', `personal/${f.provider.id}/glm-5.3`, model.id]) {
      const response = await call({
        ...f.actor,
        modelIdentifier: identifier,
        request: { protocol: 'anthropic.messages', body: { messages: [], max_tokens: 16 } }
      });
      await new Response(response.body).text();
    }
    expect(monthly.isManaged).not.toHaveBeenCalled();
    expect(monthly.reserve).not.toHaveBeenCalled();
    expect(monthly.pricingForReceipt).not.toHaveBeenCalled();
    expect(pricing.pricingFor).not.toHaveBeenCalled();
    const rows = await usage.list(f.actor.tenantId);
    expect(rows).toHaveLength(3);
    expect(
      rows.every(
        (row) => row.costMicros === null && row.currency === null && row.usage.totalTokens === 8
      )
    ).toBe(true);
    const admin = { ...f.actor, admin: true, managementScope: 'platform' as const };
    const shared = await f.service.createProvider(admin, {
      providerKey: 'company',
      name: 'Company',
      baseUrl: 'https://provider.invalid/api/anthropic',
      apiKey: 'synthetic'
    });
    const company = await f.service.createModel(admin, {
      providerId: shared.id,
      modelId: 'company-model',
      upstreamModelId: 'glm-5.3',
      name: 'Company',
      protocol: 'anthropic.messages'
    });
    await expect(
      call({
        ...f.actor,
        modelIdentifier: company.id,
        request: { protocol: 'anthropic.messages', body: { messages: [], max_tokens: 16 } }
      })
    ).rejects.toMatchObject({ code: 'billing_price_unavailable' });
    expect(monthly.isManaged).toHaveBeenCalled();
  });

  it('resolves exact personal provider IDs and refuses a foreign or removed provider without catalog fallback', async () => {
    const f = await fixture();
    const address = `personal/${f.provider.id}/vendor/glm-5.3`;
    const resolved = await resolveNativeBinding(f.store, f.policy, f.actor, address);
    expect(resolved.route).toEqual({
      id: null,
      upstreamModelId: 'vendor/glm-5.3',
      protocol: 'anthropic.messages'
    });
    f.setSubjects([]);
    await expect(resolveNativeBinding(f.store, f.policy, f.actor, address)).rejects.toMatchObject({
      code: 'model_not_authorized'
    });
    expect(f.upstream).not.toHaveBeenCalled();
  });
});
