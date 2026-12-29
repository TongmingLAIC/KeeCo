import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterEach, describe, expect, it } from 'vitest';
import { configSchema } from '@keeco/config';
import { countProviderInput, OpenAIResponsesModelAdapter } from '@keeco/model-adapters';
import { SecretsBox, generateMasterKey } from '@keeco/secrets';
import {
  createBoundModelClient,
  createDispatchModelClient,
  InMemoryModelCatalogStore,
  ModelCatalogService,
  ProviderCredentialResolver,
  ProviderProbe,
  TenantScopeModelAccessPolicy,
  resolveAuthorizedModel,
  validateAuthorizedModelBinding,
  type ContextBudgetPolicy
} from '@keeco/model-gateway';
import {
  createContextPackManifest,
  type ContextBudgetAssessment,
  type ModelGenerateRequest
} from '@keeco/agent-protocol';

const servers: Server[] = [];
afterEach(async () => {
  await Promise.all(
    servers.splice(0).map(
      (server) =>
        new Promise<void>((resolve) => {
          server.closeAllConnections();
          server.close(() => resolve());
        })
    )
  );
});

async function fixture(
  protocol: 'openai.responses' | 'anthropic.messages' = 'openai.responses',
  maxOutputTokens: number | null = 30
) {
  const requests: { path: string; auth: unknown; body: Record<string, unknown> }[] = [];
  const state = {
    count: 17 as unknown,
    status: 200,
    hang: false,
    afterCount: async () => {},
    usage: { input_tokens: 17, output_tokens: 2, total_tokens: 19 } as unknown
  };
  const server = createServer(async (req, res) => {
    let raw = '';
    for await (const chunk of req) raw += String(chunk);
    const path = req.url!;
    requests.push({
      path,
      auth: req.headers.authorization ?? req.headers['x-api-key'],
      body: raw ? JSON.parse(raw) : {}
    });
    res.setHeader('content-type', 'application/json');
    if (path.endsWith('input_tokens') || path.endsWith('count_tokens')) {
      await state.afterCount();
      if (state.hang) return;
      res.statusCode = state.status;
      if (state.status === 302) res.setHeader('location', '/unexpected');
      res.end(
        JSON.stringify({
          input_tokens: state.count,
          object: 'response.input_tokens',
          secret: 'must-not-surface'
        })
      );
    } else if (path.includes('/models/')) res.end(JSON.stringify({ max_tokens: 30 }));
    else if (protocol === 'openai.responses')
      res.end(
        JSON.stringify({
          status: 'completed',
          output: [{ type: 'message', content: [{ type: 'output_text', text: 'done' }] }],
          usage: state.usage
        })
      );
    else
      res.end(
        JSON.stringify({
          content: [{ type: 'text', text: 'done' }],
          stop_reason: 'end_turn',
          usage: { input_tokens: 17, output_tokens: 2 }
        })
      );
  });
  servers.push(server);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1`;
  const store = new InMemoryModelCatalogStore();
  const credentials = new ProviderCredentialResolver(
    new SecretsBox({ masterKey: generateMasterKey() })
  );
  const policy = new TenantScopeModelAccessPolicy(store);
  const catalog = new ModelCatalogService(
    store,
    credentials,
    new ProviderProbe({ store, credentials, fetchImpl: fetch }),
    policy
  );
  const actor = {
    tenantId: 'count-tenant',
    userId: 'user',
    admin: true,
    managementScope: 'platform' as const
  };
  const provider = await catalog.createProvider(actor, {
    providerKey: 'fixture',
    name: 'Fixture',
    baseUrl,
    apiKey: 'key-before',
    rpmLimit: null
  });
  await catalog.createModel(actor, {
    providerId: provider.id,
    modelId: 'count-model',
    upstreamModelId: 'upstream-count-model',
    legacyModelIds: [],
    name: 'Fixture',
    protocol,
    contextLength: 100,
    maxOutputTokens
  });
  const binding = await resolveAuthorizedModel(store, policy, actor, 'count-model');
  const client = (contextBudget: ContextBudgetPolicy = {}) =>
    createBoundModelClient({
      binding,
      credentials,
      validateCurrentBinding: () => validateAuthorizedModelBinding(store, policy, actor, binding),
      currentProvider: (id) => store.getProvider(actor.tenantId, id),
      contextBudget: { reservedOutputTokens: 20, ...contextBudget }
    });
  const enabled = { providerCountingBaseUrls: [baseUrl], countingTimeoutMs: 1000 };
  return {
    requests,
    state,
    store,
    credentials,
    actor,
    provider,
    binding,
    client,
    enabled,
    baseUrl,
    dispatch: () =>
      createDispatchModelClient({
        store,
        policy,
        credentials,
        fallbackPrincipal: actor,
        resolveDefaultIdentifier: async () => 'count-model',
        contextBudget: { ...enabled, reservedOutputTokens: 20 }
      })
  };
}

function input(): ModelGenerateRequest {
  return {
    instructions: ['Keep every requirement 中文 😀'],
    transcript: [
      { role: 'user', content: 'Read the complete source.' },
      {
        role: 'assistant',
        content: '',
        toolCalls: [{ id: 'read-1', name: 'office.read', arguments: '{"id":"source"}' }]
      },
      {
        role: 'tool',
        toolCallId: 'read-1',
        toolName: 'office.read',
        content: 'Full result with exact facts.'
      },
      { role: 'user', content: 'Correction: keep the title unchanged.' }
    ],
    tools: [
      {
        id: 'office.read',
        description: 'Read the source',
        inputSchema: { type: 'object', properties: { id: { type: 'string' } }, required: ['id'] }
      }
    ]
  };
}

describe('authorized provider input counting', () => {
  it('requests native JSON output for host evaluators and freezes the format before dispatch', async () => {
    const f = await fixture();
    await f.client().generate({ ...input(), responseFormat: 'json_object' });
    expect(f.requests[0]?.body.text).toEqual({ format: { type: 'json_object' } });
    await expect(
      f.client().generate({
        ...input(),
        responseFormat: 'json_object',
        beforeDispatch: async (request) => {
          delete request.responseFormat;
        }
      })
    ).rejects.toThrow('context_budget_parameters_changed');
    expect(f.requests).toHaveLength(1);
  });
  it('counts structured output settings using the same generation parameter compiler', async () => {
    const f = await fixture();
    const options = {
      protocol: 'openai.responses',
      baseUrl: f.baseUrl,
      model: 'upstream-count-model',
      apiKey: 'fixture',
      generationParameters: { responseFormat: 'json_object' as const, temperatureMilli: 400 }
    };
    await countProviderInput(options, input());
    await new OpenAIResponsesModelAdapter(options).generate(input());
    expect(f.requests[0]!.body).toHaveProperty('text.format.type', 'json_object');
    const generation = { ...f.requests[1]!.body };
    expect(generation.temperature).toBe(0.4);
    delete generation.temperature;
    delete generation.stream;
    delete generation.max_output_tokens;
    expect(f.requests[0]!.body).not.toHaveProperty('max_output_tokens');
    expect(f.requests[0]!.body).toEqual(generation);
  });
  it.each(['openai.responses', 'anthropic.messages'] as const)(
    'counts the same %s input, instructions and tool schemas as generation',
    async (protocol) => {
      const f = await fixture(protocol);
      let assessment: ContextBudgetAssessment | undefined;
      const request = input();
      request.onContextBudget = (value) => {
        assessment = value;
      };
      await expect(f.client(f.enabled).generate(request)).resolves.toHaveProperty(
        'content',
        'done'
      );
      const count = f.requests[0]!;
      const generation = f.requests.at(-1)!;
      const comparable = { ...generation.body };
      delete comparable.stream;
      delete comparable.max_tokens;
      delete comparable.max_output_tokens;
      expect(count.body).not.toHaveProperty('max_tokens');
      expect(count.body).not.toHaveProperty('max_output_tokens');
      expect(count.body).toEqual(comparable);
      expect(count.body).not.toHaveProperty('contextPack');
      expect(count.body).not.toHaveProperty('callBudget');
      expect(count.path).toBe(
        protocol === 'openai.responses' ? '/v1/responses/input_tokens' : '/v1/messages/count_tokens'
      );
      expect(assessment).toMatchObject({
        counting: { execution: 'provider', durationMs: expect.any(Number) },
        decision: protocol === 'openai.responses' ? 'fits' : 'unknown',
        count: {
          lowerBound: 17,
          upperBound: 17,
          precision: protocol === 'openai.responses' ? 'bounded' : 'estimate'
        }
      });
    }
  );

  it.each(['disabled', 'wrong-base', 'local-priority'] as const)(
    'adds no remote count when %s',
    async (mode) => {
      const f = await fixture();
      const policy: ContextBudgetPolicy =
        mode === 'disabled'
          ? {}
          : mode === 'wrong-base'
            ? { providerCountingBaseUrls: [f.baseUrl + '/other'] }
            : { ...f.enabled, counter: { execution: 'local', count: async () => null } };
      await f.client(policy).generate(input());
      expect(f.requests.map((request) => request.path)).toEqual(['/v1/responses']);
    }
  );

  it.each([81, -1, 1.5, '17', null, 'redirect', 'unavailable'] as const)(
    'rejects count %s without generation or redirect following',
    async (value) => {
      const f = await fixture();
      f.state.count = value;
      if (value === 'redirect') f.state.status = 302;
      if (value === 'unavailable') f.state.status = 503;
      await expect(f.client(f.enabled).generate(input())).rejects.toThrow(
        value === 81 ? 'input-exceeds-capacity' : 'model_input_count_failed'
      );
      expect(f.requests).toHaveLength(1);
    }
  );

  it('preserves strict budgets and refuses estimated counts as budget proof', async () => {
    for (const protocol of ['openai.responses', 'anthropic.messages'] as const) {
      const f = await fixture(protocol);
      const request = { ...input(), callBudget: { maxInputTokens: 18, maxOutputTokens: 20 } };
      if (protocol === 'openai.responses') {
        await f.client(f.enabled).generate(request);
        expect(f.requests.at(-1)!.body.max_output_tokens).toBe(20);
      } else {
        await expect(f.client(f.enabled).generate(request)).rejects.toThrow(
          'model_call_budget_unverifiable'
        );
        expect(f.requests).toHaveLength(1);
      }
    }
  });

  it('reserves full provider capacity without claiming a count or making an extra request', async () => {
    const f = await fixture();
    const request: ModelGenerateRequest = {
      ...input(),
      callBudget: {
        maxInputTokens: 100,
        maxOutputTokens: 20,
        inputAccounting: 'capacity-reservation'
      }
    };
    const response = await f.client().generate(request);
    expect(response.usage).toMatchObject({
      promptTokens: 17,
      completionTokens: 2,
      totalTokens: 19
    });
    expect(request.contextBudget).toMatchObject({ decision: 'unknown', count: null });
    expect(f.requests.map((r) => r.path)).toEqual(['/v1/responses']);
    expect(f.requests[0]!.body.max_output_tokens).toBe(20);
  });

  it('refuses a reservation smaller than the full provider context before spending', async () => {
    const f = await fixture();
    await expect(
      f.client().generate({
        ...input(),
        callBudget: {
          maxInputTokens: 99,
          maxOutputTokens: 20,
          inputAccounting: 'capacity-reservation'
        }
      })
    ).rejects.toThrow('model_call_budget_unverifiable');
    expect(f.requests).toHaveLength(0);
  });

  it('reserves the pinned completion capacity separately from the requested output length', async () => {
    const f = await fixture();
    f.state.usage = { input_tokens: 17, output_tokens: 25, total_tokens: 42 };
    const response = await f.client().generate({
      ...input(),
      callBudget: {
        maxInputTokens: 100,
        maxOutputTokens: 20,
        outputReservationTokens: 30,
        inputAccounting: 'capacity-reservation'
      }
    });
    expect(response.usage?.totalTokens).toBe(42);
    expect(f.requests[0]?.body.max_output_tokens).toBe(20);
    await expect(
      f.client().generate({
        ...input(),
        callBudget: {
          maxInputTokens: 100,
          maxOutputTokens: 20,
          outputReservationTokens: 29,
          inputAccounting: 'capacity-reservation'
        }
      })
    ).rejects.toThrow('model_call_budget_unverifiable');
    expect(f.requests).toHaveLength(1);
  });

  it('uses the joint context ceiling when output capacity is unknown, without inventing a separate limit', async () => {
    const f = await fixture('openai.responses', null);
    f.state.usage = { input_tokens: 17, output_tokens: 25, total_tokens: 42 };
    const budget = {
      maxInputTokens: 100,
      maxOutputTokens: 20,
      outputReservationTokens: 100,
      inputAccounting: 'capacity-reservation' as const
    };
    expect((await f.client().generate({ ...input(), callBudget: budget })).usage?.totalTokens).toBe(
      42
    );
    f.state.usage = { input_tokens: 80, output_tokens: 25, total_tokens: 105 };
    await expect(f.client().generate({ ...input(), callBudget: budget })).rejects.toThrow(
      '超出预留用量'
    );
  });

  it.each([
    undefined,
    {},
    { total_tokens: 19 },
    { input_tokens: 101, output_tokens: 2, total_tokens: 103 },
    { input_tokens: 17, output_tokens: 21, total_tokens: 38 },
    { input_tokens: 17, output_tokens: 2, total_tokens: 18 }
  ])('rejects missing, partial, inconsistent or excessive usage %j', async (usage) => {
    const f = await fixture();
    f.state.usage = usage;
    await expect(
      f.client().generate({
        ...input(),
        callBudget: {
          maxInputTokens: 100,
          maxOutputTokens: 20,
          inputAccounting: 'capacity-reservation'
        }
      })
    ).rejects.toThrow('有界模型调用');
    expect(f.requests).toHaveLength(1);
  });

  it('does not retry or generate after a failed preflight in the real dispatch recovery wrapper', async () => {
    const f = await fixture();
    f.state.status = 503;
    await expect(f.dispatch().generate(input())).rejects.toThrow('model_input_count_failed');
    expect(f.requests).toHaveLength(1);
  });

  it('revalidates source authority after counting and before any generation', async () => {
    const f = await fixture();
    let allowed = true;
    f.state.afterCount = async () => {
      allowed = false;
    };
    const request = input();
    request.contextPack = createContextPackManifest(request, {
      strategyVersion: 'full',
      inputValidators: [{ id: 'source', version: '1' }]
    });
    request.beforeDispatch = async () => {
      if (!allowed) throw new Error('source_revoked');
    };
    await expect(f.client(f.enabled).generate(request)).rejects.toThrow('source_revoked');
    expect(f.requests).toHaveLength(1);
  });

  it('never sends a count for already withdrawn sources', async () => {
    const f = await fixture();
    await expect(
      f.client(f.enabled).generate({
        ...input(),
        beforeDispatch: async () => {
          throw new Error('source_revoked');
        }
      })
    ).rejects.toThrow('source_revoked');
    expect(f.requests).toHaveLength(0);
  });

  it.each(['disabled-model', 'changed-capacity', 'disabled-route'] as const)(
    'revalidates the selected catalog facts after counting: %s',
    async (mode) => {
      const f = await fixture();
      f.state.afterCount = async () => {
        if (mode === 'disabled-route')
          await f.store.updateRoute(f.actor.tenantId, f.binding.route.id, { status: 'disabled' });
        else
          await f.store.updateModel(
            f.actor.tenantId,
            f.binding.model.id,
            mode === 'disabled-model' ? { status: 'disabled' } : { contextLength: 80 }
          );
      };
      await expect(f.client(f.enabled).generate(input())).rejects.toThrow(
        mode === 'disabled-model'
          ? '授权已不可用'
          : mode === 'disabled-route'
            ? '路由已不可用'
            : '在输入计数期间已变更'
      );
      expect(f.requests).toHaveLength(1);
    }
  );

  it.each(['rotate', 'disable'] as const)(
    'rereads credential authority after count: %s',
    async (mode) => {
      const f = await fixture();
      f.state.afterCount = async () => {
        await f.store.updateProvider(
          f.actor.tenantId,
          f.provider.id,
          mode === 'rotate'
            ? { credentialRef: f.credentials.seal('key-after') }
            : { status: 'disabled' }
        );
      };
      if (mode === 'rotate') {
        await f.client(f.enabled).generate(input());
        expect(f.requests.map((request) => request.auth)).toEqual([
          'Bearer key-before',
          'Bearer key-after'
        ]);
      } else {
        await expect(f.client(f.enabled).generate(input())).rejects.toThrow('未启用');
        expect(f.requests).toHaveLength(1);
      }
    }
  );

  it.each(['timeout', 'cancel'] as const)('ends a provider count on %s', async (mode) => {
    const f = await fixture();
    const abort = new AbortController();
    f.state.hang = true;
    if (mode === 'cancel')
      f.state.afterCount = async () => {
        abort.abort(new Error('count_cancelled'));
      };
    await expect(
      f
        .client({ ...f.enabled, countingTimeoutMs: 250 })
        .generate({ ...input(), signal: abort.signal })
    ).rejects.toThrow(mode === 'timeout' ? 'context_counter_timeout' : 'count_cancelled');
    expect(f.requests).toHaveLength(1);
  });

  it('keeps counting opt-in and rejects ambiguous destination configuration', () => {
    expect(configSchema.parse({}).modelGateway).toBeUndefined();
    for (const url of [
      'https://user:secret@example.com',
      'https://example.com?key=secret',
      'https://example.com#fragment',
      'file:///tmp/input'
    ])
      expect(
        configSchema.safeParse({
          modelGateway: { contextBudget: { providerCountingBaseUrls: [url] } }
        }).success
      ).toBe(false);
    expect(
      configSchema.parse({ modelGateway: { contextBudget: {} } }).modelGateway?.contextBudget
        .providerCountingBaseUrls
    ).toEqual([]);
  });
});
