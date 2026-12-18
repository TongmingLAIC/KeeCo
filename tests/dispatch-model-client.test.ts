import { modelAuthorityOf } from '../packages/execution-plane/src/model-authority.js';
import { parameterProfileOf } from '@keeco/model-adapters/providers/parameters';
import { reasoningProfile } from './fixtures/model-parameters.js';
import { createServer, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { SecretsBox, generateMasterKey } from '@keeco/secrets';
import {
  InMemoryModelCatalogStore,
  ModelCatalogService,
  ProviderCredentialResolver,
  ProviderProbe,
  TenantScopeModelAccessPolicy,
  createDispatchModelClient,
  withModelInputValidation,
  createTracedModelClient,
  type GatewayTraceRecord,
  resolveAuthorizedModel,
  resolveAuthorizedModelById,
  type CatalogActor,
  type ModelCatalogStore
} from '@keeco/model-gateway';
import {
  modelSemanticDigest,
  createContextPackManifest,
  parameterProfileDigest,
  type InvocationContext,
  type ModelStreamDelta,
  type ModelGenerateRequest,
  type ModelClient
} from '@keeco/agent-runtime';

/**
 * E01 round-4 defect 3 (round-5 relocation): the dispatch model client
 * verifies the SEALED model semantics at its own — final,
 * post-revalidation — resolution, and quota, adapter and metering all
 * consume that ONE verified result. The client now lives in the
 * @keeco/model-gateway CORE package (imported here directly — an
 * independent worker reuses the same rule without the API assembly).
 * Verified against LOCAL loopback HTTP servers only (no shared PG, no real
 * provider):
 *
 * - positive: a sealed digest produces exactly one request on the sealed
 *   route, and onQuota/wrap see the SAME binding;
 * - interleaving: a route table change BETWEEN dispatch revalidation and the
 *   call (the TOCTOU window) refuses with ZERO requests to either loopback —
 *   proving the revalidator and the client can no longer disagree silently;
 * - a dispatched invocation without a sealed digest refuses (forged/legacy);
 * - legacy calls without an invocation context keep the worker principal and
 *   the default resolution, unchecked by sealed digests.
 */

interface Captured {
  url: string;
  auth: string | null;
  tier: string | undefined;
  body: Record<string, unknown>;
}

const servers: Server[] = [];

async function loopbackProvider(
  maximum?: number
): Promise<{ baseUrl: string; requests: Captured[] }> {
  const requests: Captured[] = [];
  const server = createServer((request, response) => {
    const chunks: Buffer[] = [];
    request.on('data', (chunk: Buffer) => chunks.push(chunk));
    request.on('end', () => {
      const raw = Buffer.concat(chunks).toString('utf8');
      requests.push({
        url: request.url ?? '',
        auth: request.headers.authorization ?? null,
        tier: request.headers['x-model-tier'] as string | undefined,
        body: raw ? (JSON.parse(raw) as Record<string, unknown>) : {}
      });
      if (maximum && Number(requests.at(-1)!.body.max_tokens) > maximum) {
        response.writeHead(400, { 'content-type': 'application/json' });
        response.end(
          JSON.stringify({
            error: { code: '1210', message: `max_tokens参数非法：限制数值范围[1,${maximum}]` }
          })
        );
        return;
      }
      respondJson(response, {
        choices: [
          {
            index: 0,
            message: { role: 'assistant', content: 'loopback says hi' },
            finish_reason: 'stop'
          }
        ],
        usage: { prompt_tokens: 3, completion_tokens: 2, total_tokens: 5 }
      });
    });
  });
  servers.push(server);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address() as AddressInfo;
  return { baseUrl: `http://127.0.0.1:${address.port}/v1`, requests };
}

function respondJson(response: ServerResponse, body: unknown): void {
  response.writeHead(200, { 'content-type': 'application/json' });
  response.end(JSON.stringify(body));
}

afterEach(async () => {
  await Promise.all(
    servers.splice(0).map(
      (server) =>
        new Promise<void>((resolve) => {
          server.closeAllConnections?.();
          server.close(() => resolve());
        })
    )
  );
});

const ADMIN: CatalogActor = {
  tenantId: 't1',
  userId: 'admin-1',
  admin: true,
  managementScope: 'platform'
};

async function makeCatalog(fetchImpl: typeof fetch = fetch): Promise<{
  store: ModelCatalogStore;
  service: ModelCatalogService;
  credentials: ProviderCredentialResolver;
}> {
  const store = new InMemoryModelCatalogStore();
  const credentials = new ProviderCredentialResolver(
    new SecretsBox({ masterKey: generateMasterKey() })
  );
  const service = new ModelCatalogService(
    store,
    credentials,
    new ProviderProbe({ store, credentials, fetchImpl }),
    new TenantScopeModelAccessPolicy(store)
  );
  return { store, service, credentials };
}

async function seed(
  service: ModelCatalogService,
  provider: { baseUrl: string; apiKey: string; providerKey?: string; upstreamModelId?: string }
): Promise<void> {
  const created = await service.createProvider(ADMIN, {
    providerKey: provider.providerKey ?? 'loopback-main',
    name: 'Loopback',
    baseUrl: provider.baseUrl,
    apiKey: provider.apiKey,
    rpmLimit: null,
    tpmLimit: null
  });
  await service.createModel(ADMIN, {
    providerId: created.id,
    modelId: 'gpt-loopback',
    legacyModelIds: [],
    upstreamModelId: provider.upstreamModelId ?? 'gpt-loopback-upstream',
    name: 'Loopback',
    protocol: 'openai.chat'
  });
}

const RUN_PRINCIPAL = {
  tenantId: 't1',
  workspaceId: 'default',
  subjectId: 'user-a',
  subjectKind: 'user',
  source: 'http-session'
} as const;

function invocation(
  sealedDigest: string | null,
  catalogId: string | null = null
): InvocationContext {
  return {
    runId: 'run_dispatchtest1',
    callId: 'call_dispatchtes1',
    attemptId: 'att_dispatchtes1',
    generation: 1,
    bindingDigest: `sha256:${'a'.repeat(64)}`,
    principal: RUN_PRINCIPAL,
    modelIdentifier: 'gpt-loopback',
    modelCatalogId: catalogId,
    modelSemanticDigest: sealedDigest,
    agentReleaseId: null,
    // A model call seals no tool fact (round-6: tool is for business targets).
    tool: null
  };
}

/** Seals the digest exactly the way the binding authority does at submission. */
async function sealCurrentDigest(
  store: ModelCatalogStore,
  catalogId?: string
): Promise<{ digest: string; modelCatalogId: string }> {
  const resolve = catalogId === undefined ? resolveAuthorizedModel : resolveAuthorizedModelById;
  const binding = await resolve(
    store,
    new TenantScopeModelAccessPolicy(store),
    { tenantId: 't1', userId: RUN_PRINCIPAL.subjectId },
    catalogId ?? 'gpt-loopback'
  );
  return {
    digest: modelSemanticDigest({
      identifier: 'gpt-loopback',
      modelCatalogId: binding.model.id,
      routeId: binding.route.id,
      providerId: binding.provider.id,
      routeProtocol: binding.route.protocol,
      upstreamModelId: binding.route.upstreamModelId,
      providerBaseUrl: binding.provider.baseUrl
    }),
    modelCatalogId: binding.model.id
  };
}

const resolveDefault = async (store: ModelCatalogStore): Promise<string> => {
  const models = await store.listModels('t1', { ownerUserId: null, status: 'enabled' });
  const first = models[0];
  if (!first) throw new Error('no enabled model in the harness catalog');
  return first.modelId;
};

it.each([
  ['https://api.sophnet.com/v1', 'DeepSeek-Flash', true],
  ['https://www.sophnet.com/api/open-apis/v1', 'sophnet/DeepSeek-Flash', true],
  ['https://api.deepseek.com/v1', 'deepseek-flash', true],
  ['https://keeco.tlaic.ac.cn/api/llm/v1', 'tlaic-infra/deepseek-v4.1-flash', true],
  ['https://keeco.tlaic.ac.cn/api/llm/v1', 'other/deepseek-v4.1-flash', false],
  ['https://proxy.example/v1', 'tlaic-infra/deepseek-v4.1-flash', false],
  ['https://proxy.example/v1', 'DeepSeek-Flash', false],
  ['https://api.sophnet.com/v1', 'other-model', false]
] as const)(
  'uses the actual Chat route to decide thinking visibility (%s, %s)',
  async (baseUrl, upstreamModelId, published) => {
    const { store, service, credentials } = await makeCatalog();
    await seed(service, { baseUrl, upstreamModelId, apiKey: 'fixture-key' });
    const complete = Promise.withResolvers<void>();
    const encode = (frame: object) =>
      new TextEncoder().encode(`data: ${JSON.stringify(frame)}\n\n`);
    const reasoning = '核对可用资料。';
    const content = '结论';
    const fetchImpl: typeof fetch = async (url, init) => {
      expect(String(url)).toBe(`${baseUrl}/chat/completions`);
      const body = JSON.parse(String(init?.body));
      expect(body.model).toBe(upstreamModelId);
      if (!body.stream)
        return Response.json({
          choices: [{ message: { content, reasoning_content: reasoning }, finish_reason: 'stop' }]
        });
      return new Response(
        new ReadableStream({
          async start(controller) {
            controller.enqueue(encode({ choices: [{ delta: { reasoning_content: reasoning } }] }));
            await complete.promise;
            controller.enqueue(
              encode({ choices: [{ delta: { content }, finish_reason: 'stop' }] })
            );
            controller.close();
          }
        }),
        { headers: { 'content-type': 'text/event-stream' } }
      );
    };
    const client = createDispatchModelClient({
      store,
      credentials,
      policy: new TenantScopeModelAccessPolicy(store),
      fallbackPrincipal: { tenantId: 't1', userId: 'user-a' },
      resolveDefaultIdentifier: resolveDefault,
      fetchImpl
    });
    const input = { transcript: [{ role: 'user' as const, content: '整理资料。' }], tools: [] };
    const deltas: ModelStreamDelta[] = [];
    const result = client.generate({
      ...input,
      stream: true,
      onDelta: (delta) => deltas.push(delta)
    });
    const thinking = { reasoning, ...(published ? { reasoningSummary: reasoning } : {}) };
    try {
      await vi.waitFor(() => expect(deltas).toEqual([thinking]));
    } finally {
      complete.resolve();
    }
    const expected = { content, finishReason: 'stop', toolCalls: [], ...thinking };
    expect(await result).toEqual(expected);
    expect(deltas).toEqual([thinking, { text: content }]);
    expect(await client.generate(input)).toEqual(expected);
  }
);

it('plans ordinary and Harness session output on the bound reasoning route', async () => {
  const { store, service, credentials } = await makeCatalog();
  const server = await loopbackProvider(98_304);
  await seed(service, {
    baseUrl: server.baseUrl,
    upstreamModelId: 'deepseek-v4.1-flash',
    apiKey: 'fixture'
  });
  const sealed = await sealCurrentDigest(store);
  const origin = invocation(sealed.digest, sealed.modelCatalogId);
  const session = { ...origin, sessionId: 'session' };
  const client = createDispatchModelClient({
    store,
    credentials,
    policy: new TenantScopeModelAccessPolicy(store),
    fallbackPrincipal: { tenantId: 't1', userId: 'user-a' },
    resolveDefaultIdentifier: resolveDefault
  });
  const input = { transcript: [{ role: 'user' as const, content: '检查文档' }], tools: [] };
  await client.generate(input);
  await client.generate({ ...input, invocation: session, diagnosticPurpose: 'session-title' });
  await client.generate({ ...input, invocation: session });
  await client.generate({ ...input, invocation: origin, acceptTruncatedOutput: true });
  await client.generate({ ...input, invocation: session, previousOutputTokens: 65_536 });
  await client.generate({ ...input, invocation: session, previousOutputTokens: 65_536 });
  await client.generate({
    ...input,
    invocation: { ...session, modelGenerationParameters: { maxOutputTokens: 2_048 } },
    previousOutputTokens: 65_536
  });
  await store.updateModel('t1', sealed.modelCatalogId, { maxOutputTokens: 8_192 });
  await client.generate({ ...input, invocation: session });
  expect(server.requests.map(({ body }) => body.max_tokens)).toEqual([
    25_600, 25_600, 65_536, 65_536, 131_072, 98_304, 98_304, 2_048, 8_192
  ]);
});

it('recognizes only prepared partial documents and leaves room for counted input', async () => {
  const { store, service, credentials } = await makeCatalog();
  const server = await loopbackProvider();
  await seed(service, { baseUrl: server.baseUrl, apiKey: 'fixture' });
  const sealed = await sealCurrentDigest(store);
  await store.updateModel('t1', sealed.modelCatalogId, { contextLength: 80_000 });
  let size = 1_000;
  const client = createDispatchModelClient({
    store,
    credentials,
    policy: new TenantScopeModelAccessPolicy(store),
    fallbackPrincipal: { tenantId: 't1', userId: 'user-a' },
    resolveDefaultIdentifier: resolveDefault,
    readMedia: async (_, source) => ({ kind: 'inline', mediaType: source.mediaType, data: 'eA==' }),
    contextBudget: {
      counter: {
        execution: 'local',
        count: async () => ({
          scope: 'provider-input',
          version: '1',
          method: 'fixture',
          lowerBound: size,
          upperBound: size
        })
      }
    }
  });
  const text = JSON.stringify({ coverage: 'partial', text: 'x'.repeat(96 * 1024 - 128) });
  const request: ModelGenerateRequest = {
    transcript: [{ role: 'user', content: text }],
    tools: [],
    invocation: { ...invocation(sealed.digest, sealed.modelCatalogId), sessionId: 'session' }
  };
  await client.generate(request);
  request.transcript[0]!.contentParts = [
    {
      type: 'text',
      text,
      source: { kind: 'attachment', mediaType: 'text/plain', attachmentId: 'doc' }
    }
  ];
  await client.generate(request);
  size = 60_000;
  await client.generate(request);
  expect(server.requests.map(({ body }) => body.max_tokens)).toEqual([25_600, 65_536, 20_000]);
});

describe('dispatch model client: sealed semantics verified at the final resolution (round-4 defect 3)', () => {
  it.each(['same', 'copied', 'changed-principal'] as const)(
    'coalesces only identical source authority for a %s invocation',
    async (mode) => {
      const { store, service, credentials } = await makeCatalog();
      const provider = await loopbackProvider();
      await seed(service, { baseUrl: provider.baseUrl, apiKey: 'isolated-input-fence' });
      const sealed = await sealCurrentDigest(store);
      const fallbackPrincipal = { tenantId: 't1', userId: 'worker-1' };
      const seen: string[] = [];
      let denied = false;
      const validateInput = async (who: typeof fallbackPrincipal) => {
        seen.push(who.userId);
        if (denied && who.userId === RUN_PRINCIPAL.subjectId)
          throw new Error('original_input_revoked');
      };
      const local = createDispatchModelClient({
        store,
        credentials,
        policy: new TenantScopeModelAccessPolicy(store),
        fallbackPrincipal,
        resolveDefaultIdentifier: resolveDefault,
        validateInput
      });
      const client = withModelInputValidation(
        {
          id: local.id,
          generate: (request) => {
            if (mode === 'copied')
              request = { ...request, invocation: structuredClone(request.invocation!) };
            if (mode === 'changed-principal')
              Object.assign(request.invocation!.principal, { subjectId: 'other-user' });
            return local.generate(request);
          }
        },
        { fallbackPrincipal, validateInput }
      );
      let dispatchChecks = 0;
      const request = (): ModelGenerateRequest => ({
        transcript: [{ role: 'user', content: 'source authority' }],
        tools: [],
        invocation: {
          ...invocation(sealed.digest, sealed.modelCatalogId),
          principal: { ...RUN_PRINCIPAL }
        },
        beforeDispatch: async () => {
          dispatchChecks++;
        }
      });
      await client.generate(request());
      expect(dispatchChecks).toBeGreaterThan(0);
      expect(seen).toHaveLength(dispatchChecks * (mode === 'same' ? 1 : 2));
      expect(seen).toContain(RUN_PRINCIPAL.subjectId);
      if (mode === 'changed-principal') expect(seen).toContain('other-user');
      denied = true;
      await expect(client.generate(request())).rejects.toThrow('original_input_revoked');
      expect(provider.requests).toHaveLength(1);
    }
  );

  it.each([false, true])(
    'does not substitute the budget guard for a missing source validator (counting=%s)',
    async (counting) => {
      const { store, service, credentials } = await makeCatalog();
      const provider = await loopbackProvider();
      await seed(service, { baseUrl: provider.baseUrl, apiKey: 'fixture' });
      const client = createDispatchModelClient({
        store,
        credentials,
        policy: new TenantScopeModelAccessPolicy(store),
        fallbackPrincipal: { tenantId: 't1', userId: 'user-a' },
        resolveDefaultIdentifier: resolveDefault,
        ...(counting
          ? { contextBudget: { counter: { execution: 'local' as const, count: async () => null } } }
          : {})
      });
      const request: ModelGenerateRequest = {
        transcript: [{ role: 'user', content: 'private material' }],
        tools: []
      };
      request.contextPack = createContextPackManifest(request, {
        strategyVersion: 'fixture',
        inputValidators: [{ id: 'required-source', version: '1' }]
      });
      await expect(client.generate(request)).rejects.toThrow(
        'context_adoption_validator_unavailable'
      );
      expect(provider.requests).toHaveLength(0);
    }
  );

  it('does not let a diagnostics callback rewrite an exceeded capacity decision', async () => {
    const { store, service, credentials } = await makeCatalog();
    const provider = await loopbackProvider();
    await seed(service, { baseUrl: provider.baseUrl, apiKey: 'fixture' });
    const [model] = await store.listModels('t1', { status: 'enabled' });
    await store.updateModel('t1', model!.id, { contextLength: 100, maxOutputTokens: 30 });
    const client = createDispatchModelClient({
      store,
      credentials,
      policy: new TenantScopeModelAccessPolicy(store),
      fallbackPrincipal: { tenantId: 't1', userId: 'user-a' },
      resolveDefaultIdentifier: resolveDefault,
      contextBudget: {
        reservedOutputTokens: 20,
        counter: {
          execution: 'local',
          count: async () => ({
            method: 'fixture',
            version: '1',
            scope: 'provider-input',
            lowerBound: 90,
            upperBound: 90
          })
        }
      }
    });
    await expect(
      client.generate({
        transcript: [{ role: 'user', content: 'complete required material' }],
        tools: [],
        onContextBudget: (assessment) => {
          Object.assign(assessment, { decision: 'fits', count: null });
        }
      })
    ).rejects.toMatchObject({
      code: 'context_capacity_exceeded',
      assessment: { decision: 'exceeded' }
    });
    expect(provider.requests).toHaveLength(0);
  });

  it.each([
    'counter-budget',
    'observer-budget',
    'observer-input',
    'dispatch-input',
    'dispatch-budget',
    'dispatch-capacity',
    'counter-capacity',
    'unchanged'
  ] as const)(
    'binds the capacity assessment through the last dispatch boundary: %s',
    async (mode) => {
      const { store, service, credentials } = await makeCatalog();
      const provider = await loopbackProvider();
      await seed(service, { baseUrl: provider.baseUrl, apiKey: 'fixture' });
      const [model] = await store.listModels('t1', { status: 'enabled' });
      await store.updateModel('t1', model!.id, { contextLength: 100, maxOutputTokens: 30 });
      let currentBinding: Parameters<
        NonNullable<Parameters<typeof createDispatchModelClient>[0]['wrap']>
      >[1];
      let checks = 0;
      const budget = { maxInputTokens: 70, maxOutputTokens: 20 };
      const request: ModelGenerateRequest = {
        transcript: [{ role: 'user', content: '完整内容 😀' }],
        tools: [],
        callBudget: budget,
        onContextBudget: () => {
          if (mode === 'observer-input') request.transcript[0]!.content = 'changed';
          if (mode === 'observer-budget') budget.maxOutputTokens = 25;
        },
        beforeDispatch: async (current) => {
          checks++;
          if (checks < 2) return;
          if (mode === 'dispatch-input') current.instructions = ['new instructions after counting'];
          if (mode === 'dispatch-budget')
            current.callBudget = { maxInputTokens: 80, maxOutputTokens: 25 };
          if (mode === 'dispatch-capacity')
            Object.assign(currentBinding.model, { contextLength: 60 });
        }
      };
      const client = createDispatchModelClient({
        store,
        credentials,
        policy: new TenantScopeModelAccessPolicy(store),
        fallbackPrincipal: { tenantId: 't1', userId: 'user-a' },
        resolveDefaultIdentifier: resolveDefault,
        wrap: (inner, binding) => {
          currentBinding = binding;
          return inner;
        },
        contextBudget: {
          counter: {
            execution: 'local',
            count: async () => {
              if (mode === 'counter-budget') budget.maxInputTokens = 80;
              if (mode === 'counter-capacity')
                Object.assign(currentBinding.model, { contextLength: 60 });
              return {
                method: 'fixture',
                version: '1',
                scope: 'provider-input',
                lowerBound: 60,
                upperBound: 60
              };
            }
          }
        }
      });
      if (mode === 'unchanged') {
        await expect(client.generate(request)).resolves.toHaveProperty(
          'content',
          'loopback says hi'
        );
        expect(provider.requests).toHaveLength(1);
        expect(provider.requests[0]!.body).toMatchObject({ max_tokens: 20 });
        expect(provider.requests[0]!.body).not.toHaveProperty('contextBudget');
      } else {
        await expect(client.generate(request)).rejects.toThrow(
          mode.endsWith('budget')
            ? 'model_call_budget_changed'
            : mode.endsWith('capacity')
              ? 'context_budget_capability_changed'
              : 'context_budget_input_changed'
        );
        expect(provider.requests).toHaveLength(0);
      }
    }
  );

  it.each(['timeout', 'cancel'] as const)(
    'ends a stalled capacity counter on %s without sending input',
    async (mode) => {
      const { store, service, credentials } = await makeCatalog();
      const provider = await loopbackProvider();
      await seed(service, { baseUrl: provider.baseUrl, apiKey: 'fixture' });
      const controller = new AbortController();
      const client = createDispatchModelClient({
        store,
        credentials,
        policy: new TenantScopeModelAccessPolicy(store),
        fallbackPrincipal: { tenantId: 't1', userId: 'user-a' },
        resolveDefaultIdentifier: resolveDefault,
        contextBudget: {
          countingTimeoutMs: 10,
          counter: {
            execution: 'local',
            count: async () => {
              if (mode === 'cancel') controller.abort(new Error('count-cancelled'));
              return new Promise(() => {});
            }
          }
        }
      });
      await expect(
        client.generate({
          transcript: [{ role: 'user', content: 'private' }],
          tools: [],
          signal: controller.signal
        })
      ).rejects.toThrow(mode === 'timeout' ? 'context_counter_timeout' : 'count-cancelled');
      expect(provider.requests).toHaveLength(0);
    }
  );

  it('assesses the current model capacity, traces refusals, and never maps reservations to wire limits', async () => {
    const { store, service, credentials } = await makeCatalog();
    const provider = await loopbackProvider();
    await seed(service, { baseUrl: provider.baseUrl, apiKey: 'fixture' });
    const [model] = await store.listModels('t1', { status: 'enabled' });
    await store.updateModel('t1', model!.id, { contextLength: 100, maxOutputTokens: 30 });
    const records: GatewayTraceRecord[] = [];
    let size = 81;
    const client = createDispatchModelClient({
      store,
      credentials,
      policy: new TenantScopeModelAccessPolicy(store),
      fallbackPrincipal: { tenantId: 't1', userId: 'user-a' },
      resolveDefaultIdentifier: resolveDefault,
      contextBudget: {
        reservedOutputTokens: 20,
        counter: {
          execution: 'local',
          count: async ({ input }) => {
            expect(input.instructions).toEqual(['fixed instruction']);
            return {
              method: 'fixture',
              version: '1',
              scope: 'provider-input',
              lowerBound: size,
              upperBound: size
            };
          }
        }
      },
      wrap: (inner, binding, principal) =>
        createTracedModelClient(
          inner,
          {
            ...principal,
            requestId: `capacity-${size}`,
            modelCatalogId: binding.model.id,
            modelId: binding.model.modelId,
            upstreamModel: binding.route.upstreamModelId,
            providerId: binding.provider.id,
            providerName: binding.provider.name,
            protocol: binding.route.protocol
          },
          {
            sink: {
              write: async (record) => {
                records.push(record);
              }
            }
          }
        )
    });
    const request = {
      transcript: [{ role: 'user' as const, content: 'keep full input' }],
      tools: [],
      instructions: ['fixed instruction']
    };
    await expect(client.generate(request)).rejects.toThrow('input-exceeds-capacity');
    expect(provider.requests).toHaveLength(0);
    expect(records.at(-1)).toMatchObject({
      status: 'refused',
      errorReason: 'context_capacity_exceeded',
      requestSummary: { contextBudget: { decision: 'exceeded', reservedOutputTokens: 20 } }
    });
    size = 80;
    await client.generate(request);
    expect(provider.requests).toHaveLength(1);
    // The negotiated output limit (30) is independent of the requested output.
    expect(provider.requests[0]!.body).toHaveProperty('max_tokens', 30);
    expect(provider.requests[0]!.body).not.toHaveProperty('contextBudget');
    expect(records.at(-1)?.requestSummary).toHaveProperty('contextBudget.decision', 'fits');
    await store.updateModel('t1', model!.id, { contextLength: 70 });
    await expect(client.generate(request)).rejects.toThrow('input-exceeds-capacity');
    expect(provider.requests).toHaveLength(1);
  });

  it('uses the chosen private model among shared names and never falls back after revocation', async () => {
    const { store, service, credentials } = await makeCatalog();
    const shared = await loopbackProvider();
    const personal = await loopbackProvider();
    await seed(service, { baseUrl: shared.baseUrl, apiKey: 'shared-fixture-key' });
    const own: CatalogActor = { ...ADMIN, userId: RUN_PRINCIPAL.subjectId, managementScope: 'own' };
    const provider = await service.createProvider(own, {
      providerKey: 'personal',
      name: 'Personal',
      baseUrl: personal.baseUrl,
      apiKey: 'personal-fixture-key',
      rpmLimit: null,
      tpmLimit: null
    });
    const model = await service.createModel(own, {
      providerId: provider.id,
      modelId: 'gpt-loopback',
      legacyModelIds: [],
      upstreamModelId: 'personal-upstream',
      name: 'Personal',
      protocol: 'openai.chat'
    });
    const sealed = await sealCurrentDigest(store, model.id);
    const seen: string[] = [];
    // No public-name or default lookup is permitted after a model is sealed.
    store.findModelsByIdentifier = async () => {
      throw new Error('Unexpected name lookup');
    };
    const client = createDispatchModelClient({
      store,
      policy: new TenantScopeModelAccessPolicy(store),
      credentials,
      fallbackPrincipal: { tenantId: 't1', userId: 'worker' },
      resolveDefaultIdentifier: async () => {
        throw new Error('Unexpected default lookup');
      },
      onQuota: async (binding) => {
        if (!binding.model.id) throw new Error('Expected catalog model identity');
        seen.push(binding.model.id);
      }
    });
    const request = {
      transcript: [{ role: 'user' as const, content: 'Use my chosen model' }],
      tools: [],
      invocation: invocation(sealed.digest, sealed.modelCatalogId)
    };
    await client.generate(request);
    expect(personal.requests).toHaveLength(1);
    expect(personal.requests[0]?.auth).toBe('Bearer personal-fixture-key');
    expect(personal.requests[0]?.body['model']).toBe('personal-upstream');
    expect(shared.requests).toHaveLength(0);
    expect(seen).toEqual([model.id]);
    await store.updateProvider('t1', provider.id, {
      credentialRef: credentials.seal('rotated-fixture-key')
    });
    await client.generate(request);
    expect(personal.requests[1]?.auth).toBe('Bearer rotated-fixture-key');
    await store.deleteModel('t1', model.id, RUN_PRINCIPAL.subjectId);
    await expect(client.generate(request)).rejects.toMatchObject({ code: 'modelhub_not_found' });
    expect(personal.requests).toHaveLength(2);
    expect(shared.requests).toHaveLength(0);
    expect(seen).toEqual([model.id, model.id]);
  });

  it.each(['modelIdentifier', 'modelCatalogId', 'modelSemanticDigest'] as const)(
    'refuses missing sealed %s before choosing a model',
    async (field) => {
      const { store, credentials } = await makeCatalog();
      let lookups = 0;
      store.getModel = async () => {
        lookups++;
        return null;
      };
      const client = createDispatchModelClient({
        store,
        credentials,
        policy: new TenantScopeModelAccessPolicy(store),
        fallbackPrincipal: { tenantId: 't1', userId: 'worker' },
        resolveDefaultIdentifier: async () => {
          lookups++;
          return 'fallback';
        }
      });
      await expect(
        client.generate({
          transcript: [],
          tools: [],
          invocation: {
            ...invocation(`sha256:${'a'.repeat(64)}`, 'catalog-id'),
            [field]: null
          }
        })
      ).rejects.toThrow('model_route_drift');
      expect(lookups).toBe(0);
    }
  );

  it('sealed digest → exactly one request on the sealed route; quota and metering see the same binding', async () => {
    const { store, service, credentials } = await makeCatalog();
    const providerA = await loopbackProvider();
    await seed(service, { baseUrl: providerA.baseUrl, apiKey: 'sk-dispatch-0001' });
    const sealed = await sealCurrentDigest(store);

    const quotaBindings: string[] = [];
    const wrappedBindings: string[] = [];
    const client: ModelClient = createDispatchModelClient({
      store,
      policy: new TenantScopeModelAccessPolicy(store),
      credentials,
      fallbackPrincipal: { tenantId: 't1', userId: 'worker-1' },
      resolveDefaultIdentifier: resolveDefault,
      onQuota: async (binding) => {
        if (!binding.model.id) throw new Error('Expected catalog model identity');
        quotaBindings.push(binding.model.id);
      },
      wrap: (inner, binding) => {
        if (!binding.model.id) throw new Error('Expected catalog model identity');
        wrappedBindings.push(binding.model.id);
        return inner;
      }
    });

    const response = await client.generate({
      transcript: [{ role: 'user', content: 'hello' }],
      tools: [],
      invocation: invocation(sealed.digest, sealed.modelCatalogId)
    });
    expect(response.content).toBe('loopback says hi');
    expect(providerA.requests).toHaveLength(1);
    expect(providerA.requests[0]!.body['model']).toBe('gpt-loopback-upstream');
    // Quota and the metering wrapper consumed the SAME verified resolution.
    expect(quotaBindings).toEqual([sealed.modelCatalogId]);
    expect(wrappedBindings).toEqual([sealed.modelCatalogId]);
  });

  it('route table rotated after sealing (the revalidation↔call window) → refusal with ZERO requests to either loopback', async () => {
    const { store, service, credentials } = await makeCatalog();
    const providerA = await loopbackProvider();
    const providerB = await loopbackProvider();
    await seed(service, { baseUrl: providerA.baseUrl, apiKey: 'sk-dispatch-0002' });
    const sealed = await sealCurrentDigest(store);

    // The interleaving: dispatch revalidation already compared digests against
    // route A; BEFORE the adapter opens its socket the catalog gains a
    // higher-priority route to provider B. The fresh resolution inside
    // generate() now disagrees with the sealed digest → refuse, zero requests.
    const failover = await service.createProvider(ADMIN, {
      providerKey: 'loopback-failover',
      name: 'Failover',
      baseUrl: providerB.baseUrl,
      apiKey: 'sk-fail-0003',
      rpmLimit: null,
      tpmLimit: null
    });
    const current = await resolveAuthorizedModel(
      store,
      new TenantScopeModelAccessPolicy(store),
      { tenantId: 't1', userId: RUN_PRINCIPAL.subjectId },
      'gpt-loopback'
    );
    await service.createManualRoute(ADMIN, {
      modelCatalogId: current.model.id,
      providerId: failover.id,
      upstreamModelId: 'failover-upstream',
      priority: 300,
      weight: 100,
      complianceTags: []
    });

    const quotaCalls: number[] = [];
    const client: ModelClient = createDispatchModelClient({
      store,
      policy: new TenantScopeModelAccessPolicy(store),
      credentials,
      fallbackPrincipal: { tenantId: 't1', userId: 'worker-1' },
      resolveDefaultIdentifier: resolveDefault,
      onQuota: async () => {
        quotaCalls.push(1);
      }
    });

    await expect(
      client.generate({
        transcript: [{ role: 'user', content: 'hello' }],
        tools: [],
        invocation: invocation(sealed.digest, sealed.modelCatalogId)
      })
    ).rejects.toThrow(/model_route_drift/);
    expect(providerA.requests).toHaveLength(0);
    expect(providerB.requests).toHaveLength(0);
    // Refusal precedes quota: nothing was consumed.
    expect(quotaCalls).toEqual([]);
  });

  it('does not replay HTTP failures and rechecks the sealed route on an explicit retry', async () => {
    const { store, service, credentials } = await makeCatalog();
    // An HTTP failure does not prove that the provider did not execute or bill.
    const requestsA: Captured[] = [];
    const failing = createServer((request, response) => {
      const chunks: Buffer[] = [];
      request.on('data', (chunk: Buffer) => chunks.push(chunk));
      request.on('end', () => {
        requestsA.push({
          url: request.url ?? '',
          auth: request.headers.authorization ?? null,
          tier: undefined,
          body: {}
        });
        response.writeHead(500, { 'content-type': 'application/json' });
        response.end(JSON.stringify({ error: { message: 'upstream exploded' } }));
      });
    });
    servers.push(failing);
    await new Promise<void>((resolve) => failing.listen(0, '127.0.0.1', resolve));
    const addressA = failing.address() as AddressInfo;
    const providerB = await loopbackProvider();
    await seed(service, {
      baseUrl: `http://127.0.0.1:${addressA.port}/v1`,
      apiKey: 'sk-retry-0005'
    });
    const sealed = await sealCurrentDigest(store);
    const client: ModelClient = createDispatchModelClient({
      store,
      policy: new TenantScopeModelAccessPolicy(store),
      credentials,
      fallbackPrincipal: { tenantId: 't1', userId: 'worker-1' },
      resolveDefaultIdentifier: resolveDefault
    });

    const request: ModelGenerateRequest = {
      transcript: [{ role: 'user', content: 'hello' }],
      tools: [],
      invocation: invocation(sealed.digest, sealed.modelCatalogId)
    };
    await expect(client.generate(request)).rejects.toMatchObject({
      code: 'provider_http_error',
      status: 500
    });
    expect(requestsA).toHaveLength(1);
    // A subsequent explicit attempt keeps its seal and cannot switch providers.
    const failover = await service.createProvider(ADMIN, {
      providerKey: 'loopback-retry-failover',
      name: 'Failover',
      baseUrl: providerB.baseUrl,
      apiKey: 'sk-retry-0006',
      rpmLimit: null,
      tpmLimit: null
    });
    const current = await resolveAuthorizedModel(
      store,
      new TenantScopeModelAccessPolicy(store),
      { tenantId: 't1', userId: RUN_PRINCIPAL.subjectId },
      'gpt-loopback'
    );
    await service.createManualRoute(ADMIN, {
      modelCatalogId: current.model.id,
      providerId: failover.id,
      upstreamModelId: 'failover-upstream',
      priority: 300,
      weight: 100,
      complianceTags: []
    });

    await expect(client.generate(request)).rejects.toThrow(/model_route_drift/);
    expect(requestsA).toHaveLength(1);
    expect(providerB.requests).toHaveLength(0);
  });

  it('dispatched invocation without a sealed digest refuses with zero requests', async () => {
    const { store, service, credentials } = await makeCatalog();
    const providerA = await loopbackProvider();
    await seed(service, { baseUrl: providerA.baseUrl, apiKey: 'sk-dispatch-0004' });

    const client: ModelClient = createDispatchModelClient({
      store,
      policy: new TenantScopeModelAccessPolicy(store),
      credentials,
      fallbackPrincipal: { tenantId: 't1', userId: 'worker-1' },
      resolveDefaultIdentifier: resolveDefault
    });

    await expect(
      client.generate({
        transcript: [{ role: 'user', content: 'hello' }],
        tools: [],
        invocation: invocation(null)
      })
    ).rejects.toThrow(/model_route_drift.*sealed model identity and digest/);
    expect(providerA.requests).toHaveLength(0);
  });

  it('legacy call without an invocation context keeps the worker principal and the default resolution', async () => {
    const { store, service, credentials } = await makeCatalog();
    const providerA = await loopbackProvider();
    await seed(service, { baseUrl: providerA.baseUrl, apiKey: 'sk-dispatch-0005' });

    const client: ModelClient = createDispatchModelClient({
      store,
      policy: new TenantScopeModelAccessPolicy(store),
      credentials,
      fallbackPrincipal: { tenantId: 't1', userId: 'worker-1' },
      resolveDefaultIdentifier: resolveDefault
    });

    const response = await client.generate({
      transcript: [{ role: 'user', content: 'hello' }],
      tools: []
    });
    expect(response.content).toBe('loopback says hi');
    expect(providerA.requests).toHaveLength(1);
  });
});

describe('dispatch parameter profile authority', () => {
  it.each(['controls', 'reasoning'] as const)(
    'compiles sealed values to HTTP and refuses same-revision %s profile drift before quota or credentials',
    async (changedField) => {
      const { store, service, credentials } = await makeCatalog();
      const server = await loopbackProvider();
      await seed(service, { baseUrl: server.baseUrl, apiKey: 'profile-fixture-key' });
      const sealed = await sealCurrentDigest(store);
      await service.updateModel(ADMIN, sealed.modelCatalogId, {
        protocolCapabilities: { 'openai.chat': { parameterProfile: reasoningProfile } }
      });
      let quota = 0;
      const client = createDispatchModelClient({
        store,
        credentials,
        policy: new TenantScopeModelAccessPolicy(store),
        fallbackPrincipal: { tenantId: 't1', userId: 'user-a' },
        resolveDefaultIdentifier: resolveDefault,
        onQuota: async () => {
          quota++;
        }
      });
      const request = {
        transcript: [],
        tools: [],
        invocation: {
          ...invocation(sealed.digest, sealed.modelCatalogId),
          modelParameterProfileDigest: parameterProfileDigest(reasoningProfile)!,
          modelParameters: { 'reasoning.effort': 'high' }
        }
      };
      await client.generate(request);
      expect(server.requests).toHaveLength(1);
      expect(server.requests[0]).toMatchObject({
        auth: 'Bearer profile-fixture-key',
        tier: 'premium',
        body: { model: 'gpt-loopback-upstream', reasoning_effort: 'high' }
      });
      expect(server.requests[0]!.url).toContain('service_tier=priority');
      expect(quota).toBe(1);
      await expect(
        client.generate({
          ...request,
          invocation: { ...request.invocation, modelParameters: { 'unknown.control': true } }
        })
      ).rejects.toThrow('model_parameters_invalid');
      expect(quota).toBe(1);
      const changed = structuredClone(reasoningProfile);
      if (changedField === 'reasoning') changed.assistantReasoning = 'omit';
      else changed.controls[0]!.bindings[0]!.path = 'verbosity';
      await service.updateModel(ADMIN, sealed.modelCatalogId, {
        protocolCapabilities: { 'openai.chat': { parameterProfile: changed } }
      });
      await expect(client.generate(request)).rejects.toThrow('model_parameter_profile_drift');
      expect(server.requests).toHaveLength(1);
      expect(quota).toBe(1);
      await expect(
        client.generate({
          ...request,
          invocation: invocation(sealed.digest, sealed.modelCatalogId)
        })
      ).rejects.toThrow('model_parameter_profile_drift');
    }
  );
});

describe('Model service parameter profiles', () => {
  it.each(['openai.chat', 'openai.responses'] as const)(
    'offers and sends only the controls of the active %s route',
    async (protocol) => {
      const { store, service, credentials } = await makeCatalog();
      await seed(service, {
        baseUrl: 'https://api.deepseek.com/v1',
        upstreamModelId: 'deepseek-flash',
        apiKey: 'fixture'
      });
      const { modelCatalogId } = await sealCurrentDigest(store);
      if (protocol === 'openai.responses') {
        const providerId = (await store.getModel('t1', modelCatalogId))!.providerId;
        await service.createManualRoute(ADMIN, {
          modelCatalogId,
          providerId,
          protocol,
          upstreamModelId: 'deepseek-flash',
          priority: 200
        });
      }
      const [row] = await service.listModelsForUser(ADMIN, 'execution');
      const { sessionParameterProfile: profile } = row!;
      expect(row!.sessionProtocol).toBe(protocol);
      expect(profile?.controls[0]?.options?.map((option) => option.value)).toEqual([
        'none',
        'low',
        'high',
        'max'
      ]);
      expect(row!.protocolCapabilities).toBeNull();
      const policy = new TenantScopeModelAccessPolicy(store);
      const principal = { tenantId: 't1', userId: 'user-a' };
      const resolved = await modelAuthorityOf(store, policy, credentials).resolveAuthorized(
        principal,
        modelCatalogId
      );
      expect(parameterProfileOf(protocol, resolved.protocolCapabilities)).toEqual(profile);
      const requests: Record<string, unknown>[] = [];
      const client = createDispatchModelClient({
        store,
        credentials,
        policy,
        fallbackPrincipal: principal,
        resolveDefaultIdentifier: resolveDefault,
        fetchImpl: async (url, init) => {
          requests.push(JSON.parse(String(init?.body)));
          return Response.json(
            String(url).endsWith('/responses')
              ? {
                  status: 'completed',
                  output: [{ type: 'message', content: [{ type: 'output_text', text: 'ok' }] }]
                }
              : { choices: [{ message: { content: 'ok' }, finish_reason: 'stop' }] }
          );
        }
      });
      const digest = modelSemanticDigest({ ...resolved, identifier: 'gpt-loopback' });
      const context = {
        ...invocation(digest, modelCatalogId),
        modelRouting: resolved.routing!,
        modelParameterProfileDigest: parameterProfileDigest(profile!)!
      };
      const unconfigured = await modelAuthorityOf(store, policy, credentials).resolveAuthorized(
        principal,
        modelCatalogId,
        undefined,
        undefined,
        false
      );
      expect(unconfigured.protocolCapabilities).toBeNull();
      await client.generate({
        transcript: [],
        tools: [],
        invocation: {
          ...invocation(digest, modelCatalogId),
          modelRouting: resolved.routing!
        }
      });
      expect(requests[0]).not.toHaveProperty('reasoning_effort');
      expect(requests[0]).not.toHaveProperty('reasoning');
      const selected = { ...context, modelParameters: { 'reasoning.effort': 'max' } };
      await client.generate({ transcript: [], tools: [], invocation: selected });
      const chat = protocol === 'openai.chat';
      expect(requests[1]).toMatchObject(
        chat ? { reasoning_effort: 'max' } : { reasoning: { effort: 'max' } }
      );
      expect(requests[1]).not.toHaveProperty(chat ? 'reasoning' : 'reasoning_effort');
      await service.updateModel(ADMIN, modelCatalogId, {
        protocolCapabilities: {
          [protocol]: { parameterProfile: { revision: 'off', controls: [] } }
        }
      });
      await expect(
        client.generate({ transcript: [], tools: [], invocation: selected })
      ).rejects.toThrow('model_parameter_profile_drift');
      expect(requests).toHaveLength(2);
    }
  );

  it('prefers an explicit model override over discovered effort, then uses the exact route preset', async () => {
    let levels = ['low', 'high'];
    const { store, service, credentials } = await makeCatalog(async () =>
      Response.json({
        data: ['deepseek-flash', 'new-model'].map((id) => ({
          id,
          effort: { supported_levels: levels, default_level: 'high' }
        }))
      })
    );
    await seed(service, {
      baseUrl: 'https://api.deepseek.com',
      upstreamModelId: 'deepseek-flash',
      apiKey: 'fixture'
    });
    const [record] = await store.listModels('t1', {});
    const { providerId, id } = record!;
    const other = await service.createModel(ADMIN, {
      providerId,
      modelId: 'new',
      upstreamModelId: 'new-model',
      name: 'New'
    });
    const view = async (modelId = id) =>
      (await service.listModels(ADMIN, 'platform')).find((row) => row.id === modelId)!;
    const efforts = async (modelId?: string) =>
      (await view(modelId)).sessionParameterProfile?.controls[0]?.options?.map(
        (option) => option.value
      );
    expect(await efforts(other.id)).toBeUndefined();
    await service.discoverModels(ADMIN, providerId);
    expect(await efforts()).toEqual(['none', 'low', 'high']);
    expect(await efforts(other.id)).toEqual(['low', 'high']);
    const authority = modelAuthorityOf(store, new TenantScopeModelAccessPolicy(store), credentials);
    const discovered = async () => {
      const resolved = await authority.resolveAuthorized(
        { tenantId: 't1', userId: 'user-a' },
        other.id
      );
      return parameterProfileOf('openai.chat', resolved.protocolCapabilities);
    };
    expect(await discovered()).toEqual((await view(other.id)).sessionParameterProfile);
    levels = ['high', 'max'];
    await service.discoverModels(ADMIN, providerId);
    expect(await efforts(other.id)).toEqual(['high', 'max']);
    expect(await discovered()).toEqual((await view(other.id)).sessionParameterProfile);
    const override = { 'openai.chat': { parameterProfile: reasoningProfile } };
    await service.updateModel(ADMIN, id, { protocolCapabilities: override });
    expect(await view()).toMatchObject({ protocolCapabilities: override });
    expect(await efforts()).toBeUndefined();
    await expect(
      service.updateModel(ADMIN, id, {
        protocolCapabilities: { 'openai.responses': { parameterProfile: reasoningProfile } }
      })
    ).rejects.toMatchObject({ code: 'modelhub_invalid_request' });
    await service.updateModel(ADMIN, id, { protocolCapabilities: {} });
    expect(await efforts()).toEqual(['none', 'high', 'max']);
    await service.updateModel(ADMIN, id, { protocol: 'openai.responses' });
    expect(await efforts()).toEqual(['none', 'low', 'high', 'max']);
    levels = ['bad/level'];
    await service.discoverModels(ADMIN, providerId);
    expect(await efforts(other.id)).toBeUndefined();
    expect(await discovered()).toBeNull();
    await service.updateModel(ADMIN, id, { protocol: 'openai.chat' });
    expect(await efforts()).toEqual(['none', 'low', 'high', 'max']);
    await service.updateProvider(ADMIN, providerId, {
      baseUrl: 'https://example.invalid/v1',
      apiKey: 'new-fixture'
    });
    expect(await efforts()).toBeUndefined();
  });
});
