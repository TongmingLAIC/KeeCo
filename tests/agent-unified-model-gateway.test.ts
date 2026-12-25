import { describe, expect, it, vi } from 'vitest';
import { newEntityId } from '@keeco/ids';
import { SecretsBox, generateMasterKey } from '@keeco/secrets';
import {
  createModelProviderFetch,
  InMemoryModelCatalogStore,
  ModelCatalogService,
  ProviderCredentialResolver,
  ProviderProbe,
  TenantScopeModelAccessPolicy,
  ModelPublicationRevisionService,
  modelPublicationRevisionOf,
  protocolRouteGraphSchema,
  gatewaySecurityPolicySchema,
  type ModelPublicationRevision,
  type GatewayTraceRecord
} from '@keeco/model-gateway';
import {
  createGovernedDispatchModelClient,
  createGovernedNativeModelCall,
  createGovernedAdHocModelCall,
  modelAuthorityOf
} from '@keeco/execution-plane';
import {
  invocationOf,
  withModelInvocationOrigin,
  modelSemanticDigest,
  bindingClosureDigest,
  isBindingIntact
} from '@keeco/agent-runtime';
import { QuotaGuard, createInMemoryRateWindows } from '@keeco/quota';
import { InMemoryUsageStore, UsageMeter } from '@keeco/usage';
import { dispatchWithModelRetry } from '../packages/execution-plane/src/harness/model-retry.js';
import {
  AGENT_IDS,
  PRINCIPAL,
  PLATFORM_REQUIREMENTS,
  claimRun,
  makeAuthority,
  releaseView
} from './execution-binding/fixtures.js';

// Protocol and storage fixtures only: no claim about real model quality.
const response = () =>
  Response.json({
    choices: [{ message: { role: 'assistant', content: 'ok' }, finish_reason: 'stop' }],
    usage: { prompt_tokens: 3, completion_tokens: 2, total_tokens: 5 }
  });
async function setup(
  legacy = false,
  secondaryProtocol:
    'openai.chat' | 'anthropic.messages' | 'gemini.generate_content' = 'openai.chat',
  primaryProtocol: 'openai.chat' | 'anthropic.messages' = 'openai.chat'
) {
  const actor = {
    tenantId: PRINCIPAL.tenantId,
    userId: PRINCIPAL.subject.id,
    admin: true,
    managementScope: 'platform' as const
  };
  const store = new InMemoryModelCatalogStore();
  const credentials = new ProviderCredentialResolver(
    new SecretsBox({ masterKey: generateMasterKey() })
  );
  const policy = new TenantScopeModelAccessPolicy(store);
  const service = new ModelCatalogService(
    store,
    credentials,
    new ProviderProbe({ store, credentials, fetchImpl: fetch }),
    policy
  );
  const primary = await service.createProvider(actor, {
    providerKey: 'custom-primary',
    name: 'Custom primary',
    baseUrl: 'https://primary.example.test/v1',
    apiKey: 'primary-fixture'
  });
  const model = await service.createModel(actor, {
    providerId: primary.id,
    modelId: 'logical-agent-model',
    name: 'Agent model',
    upstreamModelId: 'primary-model',
    protocol: primaryProtocol,
    contextLength: 4096,
    maxOutputTokens: 128
  });
  const revisions = new Map<string, ModelPublicationRevision>();
  const publication = new ModelPublicationRevisionService(store, policy, {
    async save(_tenant, revision) {
      revisions.set(revision.revisionDigest, structuredClone(revision));
    },
    async read(_tenant, digest) {
      return structuredClone(revisions.get(digest) ?? null);
    }
  });
  let pin = await publication.capture(actor, model.id);
  if (legacy) {
    const { routing: _routing, revisionDigest: _digest, ...historical } = pin;
    pin = modelPublicationRevisionOf(actor.tenantId, historical);
    revisions.set(pin.revisionDigest, structuredClone(pin));
  }
  const historical = JSON.stringify(pin);
  const authority = makeAuthority({
    release: releaseView({
      spec: {
        executionRequirements: PLATFORM_REQUIREMENTS,
        pluginBindings: [],
        dependencyRequirements: [{ id: 'model', kind: 'model', revisionDigest: pin.revisionDigest }]
      },
      configuration: {
        models: [
          {
            dependencyId: 'model',
            modelId: pin.modelId,
            revisionDigest: pin.revisionDigest,
            modelCatalogId: pin.catalogId,
            routeId: pin.providerRouteId,
            providerId: pin.providerId,
            routeProtocol: pin.upstreamProtocol,
            upstreamModelId: pin.upstreamModelId,
            providerBaseUrl: pin.baseUrl,
            ...(pin.routing ? { routing: pin.routing } : {})
          }
        ],
        skills: [],
        plugins: []
      }
    }),
    deps: () => ({ model: modelAuthorityOf(store, policy, credentials) })
  });
  const claim = await claimRun(authority, {
    agent: { agentId: AGENT_IDS.agentId, installationId: AGENT_IDS.installationId }
  });
  const secondary = await service.createProvider(actor, {
    providerKey: 'custom-secondary',
    name: 'Custom secondary',
    baseUrl: 'https://secondary.example.test/v1',
    apiKey: 'secondary-fixture'
  });
  await service.createManualRoute(actor, {
    modelCatalogId: model.id,
    providerId: secondary.id,
    protocol: secondaryProtocol,
    upstreamModelId: 'secondary-model',
    priority: 50
  });
  const protocols = [...new Set([primaryProtocol, secondaryProtocol])];
  const graph = protocolRouteGraphSchema.parse({
    modelId: model.id,
    protocols,
    edges: protocols.flatMap((ingressProtocol) =>
      protocols.map((upstreamProtocol) => ({
        ingressProtocol,
        upstreamProtocol,
        strategy: ingressProtocol === upstreamProtocol ? 'native' : 'pass'
      }))
    ),
    routing: { version: 1, maxAttempts: 2, cooldownMs: 0 }
  });
  const usage = new InMemoryUsageStore(),
    traces: GatewayTraceRecord[] = [];
  const deps = {
    store,
    credentials,
    policy,
    graphs: { get: async () => ({ graph }) },
    quotaGuard: new QuotaGuard(createInMemoryRateWindows()),
    usageMeter: new UsageMeter(usage, { pricingFor: async () => null }),
    traceSink: {
      write: async (record: GatewayTraceRecord) => {
        traces.push(record);
      }
    }
  };
  const request = {
    invocation: invocationOf(claim, { id: newEntityId(), generation: 1 }),
    transcript: [{ role: 'user' as const, content: 'hello' }],
    tools: [],
    stream: false
  };
  const client = (
    fetchImpl: typeof fetch,
    extra: Partial<Parameters<typeof createGovernedDispatchModelClient>[0]> = {}
  ) =>
    createGovernedDispatchModelClient({
      ...deps,
      fetchImpl,
      fallbackPrincipal: actor,
      requireInvocation: true,
      resolveDefaultIdentifier: async () => model.id,
      ...extra
    });
  return {
    actor,
    store,
    service,
    model,
    primary,
    secondary,
    pin,
    historical,
    publication,
    authority,
    claim,
    usage,
    traces,
    deps,
    request,
    client
  };
}

describe('Agent uses one routed model gateway', () => {
  it.each([true, false])(
    'runs a published Agent (historical=%s) through live routes and preserves its snapshot',
    async (legacy) => {
      const f = await setup(legacy),
        calls: { url: string; model: string; auth: string | null }[] = [];
      const client = f.client(async (url, init) => {
        calls.push({
          url: String(url),
          model: JSON.parse(String(init?.body)).model,
          auth: new Headers(init?.headers).get('authorization')
        });
        return calls.length === 1 ? new Response('', { status: 429 }) : response();
      });
      expect(await f.authority.authority.revalidateForDispatch(f.claim)).toEqual({ ok: true });
      expect((await client.generate(f.request)).content).toBe('ok');
      expect(calls.map((c) => c.model)).toEqual(['primary-model', 'secondary-model']);
      expect(calls.map((c) => c.auth)).toEqual([
        'Bearer primary-fixture',
        'Bearer secondary-fixture'
      ]);
      const rows = await f.usage.list(f.actor.tenantId);
      expect(rows.map((r) => r.status)).toEqual(['failed', 'succeeded']);
      expect(rows.map((r) => r.attemptIndex)).toEqual([1, 2]);
      expect(new Set(rows.map((r) => r.requestId)).size).toBe(2);
      expect(new Set(rows.map((r) => r.logicalRequestId))).toEqual(
        new Set([`attempt:${f.request.invocation.attemptId}`])
      );
      expect(rows[1]?.usage.totalTokens).toBe(5);
      expect((await f.usage.totals(f.actor.tenantId)).requests).toBe(1);
      expect(f.traces.filter((t) => t.status === 'succeeded')[0]).toMatchObject({
        agentId: AGENT_IDS.agentId,
        traceId: f.claim.run.id,
        providerId: f.secondary.id
      });
      await f.store.updateProvider(f.actor.tenantId, f.primary.id, { status: 'disabled' });
      expect(JSON.stringify(await f.publication.resolve(f.actor, f.pin.revisionDigest))).toBe(
        f.historical
      );
      expect(await f.authority.authority.revalidateForDispatch(f.claim)).toEqual({ ok: true });
    }
  );

  it('recovers an intact historical physical binding without rewriting its stored digest', async () => {
    const f = await setup(true);
    const binding = structuredClone(f.claim.run.binding!);
    const { routing: _routing, ...oldModel } = binding.model!;
    const model = { ...oldModel, semanticDigest: modelSemanticDigest(oldModel) };
    const { closureDigest: _closure, ...base } = binding;
    const historical = { ...base, model, closureDigest: bindingClosureDigest({ ...base, model }) };
    const snapshot = JSON.stringify(historical);
    expect(isBindingIntact(historical)).toBe(true);
    const claim = { ...f.claim, run: { ...f.claim.run, binding: historical } };
    await f.store.updateProvider(f.actor.tenantId, f.primary.id, { status: 'disabled' });
    expect(await f.authority.authority.revalidateForDispatch(claim)).toEqual({ ok: true });
    const invocation = invocationOf(claim, { id: newEntityId(), generation: 2 });
    expect(invocation.modelRouting).toEqual({ version: 1, protocol: 'openai.chat' });
    const result = await f
      .client(async (_url, init) => {
        expect(JSON.parse(String(init?.body)).model).toBe('secondary-model');
        return response();
      })
      .generate({ ...f.request, invocation });
    expect(result.content).toBe('ok');
    expect(JSON.stringify(historical)).toBe(snapshot);
  });

  it('preserves structured tools across a custom Claude fallback', async () => {
    const f = await setup(false, 'anthropic.messages');
    let calls = 0;
    const client = f.client(async (_url, init) => {
      const body = JSON.parse(String(init?.body));
      if (++calls === 1) return new Response('', { status: 429 });
      expect(new Headers(init?.headers).get('x-api-key')).toBe('secondary-fixture');
      expect(body.model).toBe('secondary-model');
      expect(body.tools[0]).toMatchObject({ name: 'weather', input_schema: { type: 'object' } });
      return Response.json({
        id: 'msg-fixture',
        type: 'message',
        role: 'assistant',
        model: 'secondary-model',
        stop_reason: 'tool_use',
        content: [
          { type: 'tool_use', id: 'tool-fixture', name: 'weather', input: { city: 'Shanghai' } }
        ],
        usage: { input_tokens: 3, output_tokens: 2 }
      });
    });
    const result = await client.generate({
      ...f.request,
      tools: [
        {
          id: 'weather',
          description: 'Weather',
          inputSchema: { type: 'object', properties: { city: { type: 'string' } } }
        }
      ]
    });
    expect(result.toolCalls).toMatchObject([
      { id: 'tool-fixture', name: 'weather', arguments: '{"city":"Shanghai"}' }
    ]);
    expect((await f.usage.list(f.actor.tenantId)).at(-1)).toMatchObject({
      protocol: 'anthropic.messages',
      providerId: f.secondary.id,
      usage: { totalTokens: 5 }
    });
  });

  it('reserves a capped Gemini fallback with function declarations', async () => {
    const f = await setup(false, 'gemini.generate_content');
    let calls = 0;
    await f.service.updateProvider(f.actor, f.secondary.id, { tpmLimit: 10000 });
    const result = await f
      .client(async (_url, init) => {
        if (++calls === 1) return new Response('', { status: 429 });
        expect(JSON.parse(String(init?.body)).tools[0].functionDeclarations[0].name).toBe(
          'weather'
        );
        return Response.json({
          candidates: [
            { content: { role: 'model', parts: [{ text: 'ok' }] }, finishReason: 'STOP' }
          ],
          usageMetadata: { promptTokenCount: 3, candidatesTokenCount: 2, totalTokenCount: 5 }
        });
      })
      .generate({ ...f.request, tools: [{ id: 'weather', inputSchema: { type: 'object' } }] });
    expect(result.content).toBe('ok');
    expect((await f.usage.list(f.actor.tenantId)).at(-1)).toMatchObject({
      status: 'succeeded',
      protocol: 'gemini.generate_content',
      usage: { totalTokens: 5 }
    });
  });

  it('settles a translated Claude stream after its structured parser completes', async () => {
    const f = await setup(false, 'anthropic.messages');
    const frame = (value: unknown) => `data: ${JSON.stringify(value)}\n\n`;
    let calls = 0;
    const result = await f
      .client(async () => {
        if (++calls === 1) return new Response('', { status: 429 });
        return new Response(
          [
            {
              type: 'message_start',
              message: {
                id: 'message-fixture',
                role: 'assistant',
                content: [],
                usage: { input_tokens: 3, output_tokens: 0 }
              }
            },
            { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } },
            { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'ok' } },
            { type: 'content_block_stop', index: 0 },
            {
              type: 'message_delta',
              delta: { stop_reason: 'end_turn' },
              usage: { output_tokens: 2 }
            },
            { type: 'message_stop' }
          ]
            .map(frame)
            .join(''),
          { headers: { 'content-type': 'text/event-stream' } }
        );
      })
      .generate({ ...f.request, stream: true });
    expect(result.content).toBe('ok');
    expect((await f.usage.list(f.actor.tenantId)).at(-1)).toMatchObject({
      status: 'succeeded',
      usage: { totalTokens: 5 }
    });
  });

  it.each(['live', 'dlp', 'bounded'])(
    'releases a completed Anthropic call before the response only on a live policy path (%s)',
    async (path) => {
      const dlpEnabled = path === 'dlp';
      const f = await setup(false, 'anthropic.messages', 'anthropic.messages');
      if (dlpEnabled)
        vi.spyOn(f.store, 'getSecurityPolicy').mockResolvedValue(
          gatewaySecurityPolicySchema.parse({
            dlpEnabled: true,
            dlpRules: [{ name: 'test', kind: 'contains', pattern: 'SECRET' }]
          })
        );
      const deltas: import('@keeco/agent-protocol').ModelStreamDelta[] = [];
      const body = new TransformStream<Uint8Array>();
      const writer = body.writable.getWriter();
      const frame = (value: unknown) =>
        writer.write(new TextEncoder().encode('data: ' + JSON.stringify(value) + '\n\n'));
      const call = { id: 'lookup-1', name: 'lookup', arguments: '{"query":"A"}' };
      const response = f
        .client(
          async () =>
            new Response(body.readable, { headers: { 'content-type': 'text/event-stream' } })
        )
        .generate({
          ...f.request,
          ...(path === 'bounded'
            ? {
                callBudget: {
                  maxInputTokens: 4096,
                  maxOutputTokens: 128,
                  inputAccounting: 'capacity-reservation' as const
                }
              }
            : {}),
          tools: [{ id: call.name, inputSchema: { type: 'object' } }],
          stream: true,
          streamToolArguments: true,
          streamToolDeclarations: true,
          onDelta: (delta) => deltas.push(delta)
        });
      try {
        await frame({
          type: 'message_start',
          message: { usage: { input_tokens: 3, output_tokens: 0 } }
        });
        await frame({
          type: 'content_block_start',
          index: 0,
          content_block: { type: 'tool_use', id: call.id, name: call.name, input: {} }
        });
        await frame({
          type: 'content_block_delta',
          index: 0,
          delta: { type: 'input_json_delta', partial_json: call.arguments }
        });
        if (!dlpEnabled)
          await expect
            .poll(() => deltas.some((delta) => delta.toolCall?.arguments === call.arguments))
            .toBe(true);
        expect(deltas.some((delta) => delta.toolCallComplete)).toBe(false);
        await frame({ type: 'content_block_stop', index: 0 });
        if (path === 'live')
          await expect
            .poll(() => deltas.flatMap((delta) => delta.toolCallComplete ?? []))
            .toEqual([{ index: 0, ...call }]);
        else if (dlpEnabled) expect(deltas).toEqual([]);
      } finally {
        await frame({
          type: 'message_delta',
          delta: { stop_reason: 'tool_use' },
          usage: { output_tokens: 2 }
        });
        await frame({ type: 'message_stop' });
        await writer.close();
      }
      expect((await response).toolCalls).toEqual([call]);
      expect(deltas.filter((delta) => delta.toolCallComplete)).toHaveLength(
        path === 'live' ? 1 : 0
      );
    }
  );

  it('keeps a synthesized item stop on a translated fallback on the final-response path', async () => {
    const f = await setup(false, 'openai.chat', 'anthropic.messages');
    const deltas: import('@keeco/agent-protocol').ModelStreamDelta[] = [];
    const call = { id: 'lookup-1', name: 'lookup', arguments: '{}' };
    let attempts = 0;
    const result = await f
      .client(async () => {
        if (++attempts === 1) return new Response('', { status: 429 });
        const data = {
          id: 'chat',
          model: 'model',
          choices: [
            {
              index: 0,
              delta: {
                role: 'assistant',
                tool_calls: [
                  {
                    index: 0,
                    id: call.id,
                    type: 'function',
                    function: { name: call.name, arguments: call.arguments }
                  }
                ]
              },
              finish_reason: 'tool_calls'
            }
          ],
          usage: { prompt_tokens: 3, completion_tokens: 2, total_tokens: 5 }
        };
        return new Response('data: ' + JSON.stringify(data) + '\n\ndata: [DONE]\n\n', {
          headers: { 'content-type': 'text/event-stream' }
        });
      })
      .generate({
        ...f.request,
        tools: [{ id: call.name, inputSchema: { type: 'object' } }],
        stream: true,
        streamToolArguments: true,
        streamToolDeclarations: true,
        onDelta: (delta) => deltas.push(delta)
      });
    expect(result.toolCalls).toEqual([call]);
    expect(deltas.some((delta) => delta.toolCallComplete)).toBe(false);
    expect(attempts).toBe(2);
  });

  it('settles a valid stream once and meters an incomplete one before its replacement', async () => {
    const f = await setup();
    const frame = (data: unknown) => `data: ${JSON.stringify(data)}\n\n`;
    const valid =
      frame({
        choices: [{ delta: { content: 'ok' }, finish_reason: 'stop' }],
        usage: { prompt_tokens: 3, completion_tokens: 2, total_tokens: 5 }
      }) + 'data: [DONE]\n\n';
    await f
      .client(async () => new Response(valid, { headers: { 'content-type': 'text/event-stream' } }))
      .generate({ ...f.request, stream: true });
    const completed = f.traces.find((record) => record.status === 'succeeded')!;
    expect(completed.responseSummary.timing).toEqual({
      firstChunkLatencyMs: completed.firstChunkLatencyMs,
      firstTextLatencyMs: expect.any(Number),
      firstReasoningLatencyMs: null,
      firstToolCallLatencyMs: null
    });
    expect(await f.usage.list(f.actor.tenantId)).toMatchObject([
      { status: 'succeeded', usage: { totalTokens: 5 } }
    ]);
    let sent = 0;
    const client = f.client(
      async () =>
        new Response(
          ++sent === 1 ? frame({ choices: [{ delta: { content: 'partial' } }] }) : valid,
          {
            headers: { 'content-type': 'text/event-stream' }
          }
        )
    );
    await expect(
      dispatchWithModelRetry(client, { ...f.request, stream: true }, vi.fn(), vi.fn())
    ).resolves.toMatchObject({ content: 'ok' });
    expect(sent).toBe(2);
    expect((await f.usage.list(f.actor.tenantId)).slice(1)).toMatchObject([
      { status: 'failed' },
      { status: 'succeeded', usage: { totalTokens: 5 } }
    ]);
  });

  it('preserves confirmed truncation usage for the Agent continuation owner', async () => {
    const f = await setup();
    const result = await f
      .client(async () =>
        Response.json({
          choices: [
            { message: { role: 'assistant', content: 'partial' }, finish_reason: 'length' }
          ],
          usage: { prompt_tokens: 3, completion_tokens: 2, total_tokens: 5 }
        })
      )
      .generate({ ...f.request, acceptTruncatedOutput: true });
    expect(result.termination).toBe('max-tokens');
    expect(await f.usage.list(f.actor.tenantId)).toMatchObject([
      { status: 'truncated', errorCode: 'provider_truncated', usage: { totalTokens: 5 } }
    ]);
  });

  it('counts a continuation separately while grouping its gateway fallbacks', async () => {
    const f = await setup();
    let calls = 0;
    const client = f.client(async () =>
      ++calls % 2 ? new Response('', { status: 429 }) : response()
    );
    await client.generate(f.request);
    await client.generate({ ...f.request, recoveryAttempt: 1 });
    const rows = await f.usage.list(f.actor.tenantId);
    expect(rows).toHaveLength(4);
    expect(new Set(rows.map((row) => row.logicalRequestId))).toEqual(
      new Set([
        `attempt:${f.request.invocation.attemptId}`,
        `attempt:${f.request.invocation.attemptId}:recovery:1`
      ])
    );
    expect((await f.usage.totals(f.actor.tenantId)).requests).toBe(2);
    expect(rows.reduce((sum, row) => sum + row.usage.totalTokens, 0)).toBe(10);
  });

  it.each(['succeeded', 'limited', 'revoked', 'correction'])(
    'shares the inference limit across route fallback and governed retries (%s)',
    async (outcome) => {
      const f = await setup();
      const waits = vi.fn();
      const sent: (string | null)[] = [];
      const client = f.client(async (_url, init) => {
        sent.push(new Headers(init?.headers).get('authorization'));
        if (outcome === 'revoked' && sent.length === 2)
          await f.store.updateModel(f.actor.tenantId, f.model.id, { status: 'disabled' });
        if (outcome === 'correction' && sent.length === 11)
          return Response.json(
            { error: { code: '1210', message: 'max_tokens参数非法：限制数值范围[1,64]' } },
            { status: 400 }
          );
        return outcome === 'succeeded' && sent.length === 11
          ? response()
          : new Response('', { status: 429 });
      });
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
      try {
        const pending = dispatchWithModelRetry(client, f.request, vi.fn(), waits);
        const check =
          outcome === 'succeeded'
            ? expect(pending).resolves.toMatchObject({ content: 'ok' })
            : expect(pending).rejects.toMatchObject({
                code:
                  outcome === 'revoked'
                    ? 'modelhub_not_found'
                    : outcome === 'correction'
                      ? 'provider_output_limit_exceeded'
                      : 'provider_rate_limited'
              });
        await Promise.all([check, vi.runAllTimersAsync()]);
      } finally {
        vi.useRealTimers();
      }
      const attempts = outcome === 'revoked' ? 2 : 11;
      expect(waits).toHaveBeenCalledTimes(outcome === 'revoked' ? 1 : 5);
      expect(sent).toEqual(
        Array.from({ length: attempts }, (_, i) =>
          i % 2 ? 'Bearer secondary-fixture' : 'Bearer primary-fixture'
        )
      );
      const rows = await f.usage.list(f.actor.tenantId);
      expect(rows).toHaveLength(attempts);
      expect(new Set(rows.map((row) => row.requestId)).size).toBe(attempts);
      expect(rows.filter((row) => row.status === 'succeeded')).toHaveLength(
        outcome === 'succeeded' ? 1 : 0
      );
    }
  );

  it('resumes on the first eligible provider without bypassing the other Retry-After', async () => {
    const f = await setup();
    const sent: string[] = [];
    const client = f.client(async (url) => {
      sent.push(new URL(String(url)).hostname);
      if (sent.length === 4) return response();
      return new Response(null, {
        status: 429,
        headers: { 'retry-after': sent.length === 1 ? '12' : '2' }
      });
    });
    vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'] });
    try {
      const result = dispatchWithModelRetry(client, f.request, vi.fn(), vi.fn());
      await vi.advanceTimersByTimeAsync(1999);
      expect(sent).toEqual(['primary.example.test', 'secondary.example.test']);
      await vi.advanceTimersByTimeAsync(2001);
      expect(await result).toMatchObject({ content: 'ok' });
      expect(sent.slice(2)).toEqual(['secondary.example.test', 'secondary.example.test']);
    } finally {
      vi.useRealTimers();
    }
  });

  it('recovers a DNS failure before dispatch without charging an unknown inference', async () => {
    const f = await setup();
    const transport = createModelProviderFetch({
      allowPrivate: false,
      resolve: async () => {
        throw new Error('lookup failed');
      }
    });
    let attempts = 0;
    const client = f.client(async (url, init) =>
      ++attempts === 1 ? transport(url, init) : response()
    );
    vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'] });
    try {
      const pending = dispatchWithModelRetry(client, f.request, vi.fn(), vi.fn());
      await vi.advanceTimersByTimeAsync(5_000);
      expect(await pending).toMatchObject({ content: 'ok' });
    } finally {
      vi.useRealTimers();
    }
    expect(attempts).toBe(2);
    expect(await f.usage.list(f.actor.tenantId)).toMatchObject([
      { status: 'failed', errorCode: 'admission_refused' },
      { status: 'succeeded', usage: { totalTokens: 5 } }
    ]);
  });

  it('repeats an unconfirmed send under its own usage record', async () => {
    const f = await setup();
    let sent = 0;
    const client = f.client(async () => {
      if (++sent === 1) throw new TypeError('connection lost');
      return response();
    });
    await expect(
      dispatchWithModelRetry(client, f.request, vi.fn(), vi.fn())
    ).resolves.toMatchObject({ content: 'ok' });
    expect(await f.usage.list(f.actor.tenantId)).toMatchObject([
      { status: 'failed', errorCode: 'usage_unavailable' },
      { status: 'succeeded', usage: { totalTokens: 5 } }
    ]);
  });

  it('does not retry or switch routes after a refusal reports spend', async () => {
    const f = await setup();
    const send = vi.fn(async () =>
      Response.json({ usage: { prompt_tokens: 5, completion_tokens: 1 } }, { status: 503 })
    );
    await expect(
      dispatchWithModelRetry(f.client(send), f.request, vi.fn(), vi.fn())
    ).rejects.toMatchObject({ code: 'provider_http_error', retryable: false });
    expect(send).toHaveBeenCalledTimes(1);
    expect(await f.usage.list(f.actor.tenantId)).toMatchObject([
      { status: 'failed', usage: { totalTokens: 6 } }
    ]);
  });

  it('keeps a cooling route eligible when the other provider refuses past the deadline', async () => {
    const f = await setup();
    const { graph } = await f.deps.graphs.get();
    Object.assign(graph.routing!, { maxAttempts: 1, cooldownMs: 30_000 });
    const sent: string[] = [];
    const client = f.client(async (url) => {
      sent.push(new URL(String(url)).hostname);
      if (sent.length === 3) return response();
      return new Response(null, {
        status: 429,
        headers: { 'retry-after': sent.length === 1 ? '1' : '3600' }
      });
    });
    vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'] });
    try {
      const pending = dispatchWithModelRetry(client, f.request, vi.fn(), vi.fn());
      await vi.advanceTimersByTimeAsync(29_999);
      expect(sent).toEqual(['primary.example.test', 'secondary.example.test']);
      await vi.advanceTimersByTimeAsync(1);
      expect(await pending).toMatchObject({ content: 'ok' });
      expect(sent.at(-1)).toBe('primary.example.test');
    } finally {
      vi.useRealTimers();
    }
  });

  it('blocks DLP output without previews and settles the actual attempt once', async () => {
    const f = await setup();
    vi.spyOn(f.store, 'getSecurityPolicy').mockResolvedValue(
      gatewaySecurityPolicySchema.parse({
        dlpEnabled: true,
        dlpRules: [{ name: 'fixture', kind: 'contains', pattern: 'SECRET' }]
      })
    );
    const onDelta = vi.fn();
    const writeOutput = vi.fn<
      NonNullable<Parameters<typeof createGovernedDispatchModelClient>[0]['writeOutput']>
    >(async (_principal, value) => value);
    await expect(
      f
        .client(
          async () =>
            Response.json({
              choices: [
                { message: { role: 'assistant', content: 'SECRET' }, finish_reason: 'stop' }
              ],
              usage: { prompt_tokens: 3, completion_tokens: 2, total_tokens: 5 }
            }),
          { writeOutput }
        )
        .generate({ ...f.request, onDelta })
    ).rejects.toMatchObject({ code: 'model_dlp_output_denied', usage: { totalTokens: 5 } });
    expect(onDelta).not.toHaveBeenCalled();
    expect(writeOutput).not.toHaveBeenCalled();
    expect(await f.usage.list(f.actor.tenantId)).toMatchObject([
      { status: 'failed', errorCode: 'model_dlp_output_denied', usage: { totalTokens: 5 } }
    ]);
    expect(f.traces.filter((record) => record.status !== 'started')).toHaveLength(1);
  });

  it('keeps actual usage when decoded output or attachment storage fails', async () => {
    const f = await setup();
    await expect(
      f
        .client(async () => response(), {
          writeOutput: async () => {
            throw new Error('fixture-storage-failed');
          }
        })
        .generate(f.request)
    ).rejects.toMatchObject({ code: 'provider_invalid_response' });
    expect(await f.usage.list(f.actor.tenantId)).toMatchObject([
      { status: 'failed', errorCode: 'provider_invalid_response', usage: { totalTokens: 5 } }
    ]);
  });

  it('sends nothing when the provider spend window is exhausted locally', async () => {
    const f = await setup();
    await f.store.updateProvider(f.actor.tenantId, f.primary.id, { spendLimitMicros: 1 });
    await f.deps.quotaGuard.enforceRequest({
      tenantId: f.actor.tenantId,
      subject: `provider:${f.primary.id}:spend`,
      limit: 1,
      windowMs: 86_400_000
    });
    const send = vi.fn(async () => response());
    await expect(f.client(send).generate(f.request)).rejects.toMatchObject({
      code: 'quota_exceeded'
    });
    expect(send).not.toHaveBeenCalled();
    expect(await f.usage.list(f.actor.tenantId)).toHaveLength(0);
  });

  it('records one refused send without switching routes on explicit quota exhaustion', async () => {
    const f = await setup();
    const send = vi.fn(async () =>
      Response.json({ error: { code: 'insufficient_quota' } }, { status: 429 })
    );
    await expect(f.client(send).generate(f.request)).rejects.toMatchObject({
      code: 'provider_quota_exceeded',
      status: 429
    });
    expect(send).toHaveBeenCalledTimes(1);
    expect(await f.usage.list(f.actor.tenantId)).toMatchObject([
      { status: 'failed', attemptIndex: 1 }
    ]);
  });

  it('rechecks permissions before fallback and sends no request after revocation', async () => {
    const f = await setup();
    let calls = 0;
    await expect(
      f
        .client(async () => {
          calls++;
          await f.store.updateModel(f.actor.tenantId, f.model.id, { status: 'disabled' });
          return new Response('', { status: 429 });
        })
        .generate(f.request)
    ).rejects.toMatchObject({ code: 'model_not_authorized' });
    expect(calls).toBe(1);
    expect(
      (await f.usage.list(f.actor.tenantId)).filter((row) => row.status === 'succeeded')
    ).toHaveLength(0);
  });

  it('reserves the goal budget for every attempt and refuses an unfunded fallback', async () => {
    const f = await setup();
    let calls = 0;
    await expect(
      f
        .client(
          async () => {
            calls++;
            return new Response('', { status: 429 });
          },
          {
            goalBudget: async () => ({
              tenantId: f.actor.tenantId,
              goalId: 'goal-fixture',
              maxTokens: 5000
            })
          }
        )
        .generate(f.request)
    ).rejects.toMatchObject({ code: 'goal_token_budget_exhausted' });
    expect(calls).toBe(1);
    const usage = await f.deps.quotaGuard.reservations!.usage!(
      f.actor.tenantId,
      'goal:goal-fixture:tokens'
    );
    expect(usage).toMatchObject({ charged: 0, reserved: 4224 });
  });

  it('charges native and ad hoc tools against one root and protects the last main request', async () => {
    const f = await setup();
    const origin = f.request.invocation;
    const root = { runId: origin.runId, maxModelCalls: 3, maxModelTokens: 5000 };
    const goalBudget = async () => ({ tenantId: f.actor.tenantId, root });
    const fetchImpl = vi.fn(async () => response());
    const native = createGovernedNativeModelCall({ ...f.deps, fetchImpl, goalBudget });
    const ask = () =>
      withModelInvocationOrigin(origin, async () => {
        const res = await native({
          ...f.actor,
          modelIdentifier: f.model.id,
          request: { protocol: 'openai.chat', body: { messages: f.request.transcript } }
        });
        await new Response(res.body).text();
      });
    const main = f.client(fetchImpl, { goalBudget });
    const call = createGovernedAdHocModelCall({ ...f.deps, fetchImpl, goalBudget });
    await ask();
    expect(f.traces.at(-1)).toMatchObject({
      traceId: root.runId,
      requestSummary: { invocation: { callId: origin.callId } }
    });
    await expect(
      call({
        ...f.actor,
        modelIdentifier: f.model.id,
        modelOrigin: origin,
        generate: { transcript: f.request.transcript, tools: [], stream: false }
      })
    ).rejects.toMatchObject({ code: 'auxiliary_model_calls_exhausted' });
    await main.generate(f.request);
    await main.generate(f.request);
    await expect(main.generate(f.request)).rejects.toMatchObject({
      code: 'run_model_calls_exhausted'
    });
    expect(fetchImpl).toHaveBeenCalledTimes(3);
    const usage = (kind: string) =>
      f.deps.quotaGuard.reservations!.usage!(f.actor.tenantId, `run:${root.runId}:${kind}`);
    expect(await usage('calls')).toEqual({ charged: 3, reserved: 0 });
    expect(await usage('tokens')).toEqual({ charged: 15, reserved: 0 });
    expect(await usage('calls:auxiliary')).toEqual({ charged: 1, reserved: 0 });
  });

  it('charges a root and its auxiliary call by actual route receipts and rolls back when spend is exhausted', async () => {
    const f = await setup();
    await f.store.updateModel(f.actor.tenantId, f.model.id, {
      pricing: { currency: 'USD', inputPer1k: '0.001', outputPer1k: '0.002' }
    });
    const { runId } = f.request.invocation;
    const goalBudget = async () => ({
      tenantId: f.actor.tenantId,
      root: { runId, maxModelTokens: 9000, modelSpend: { currency: 'USD', maxMicros: 8455 } }
    });
    const fetchImpl = vi.fn(async () => response());
    const client = f.client(fetchImpl, { goalBudget });
    const reservations = f.deps.quotaGuard.reservations!;
    const reserve = vi.spyOn(reservations, 'reserve');
    await client.generate(f.request);
    const call = createGovernedAdHocModelCall({ ...f.deps, fetchImpl, goalBudget });
    await call({
      ...f.actor,
      modelIdentifier: f.model.id,
      modelOrigin: f.request.invocation,
      generate: { transcript: f.request.transcript, tools: [], stream: false }
    });
    await expect(
      client.generate({
        ...f.request,
        invocation: { ...f.request.invocation, attemptId: newEntityId() }
      })
    ).rejects.toMatchObject({ code: 'run_spend_budget_exhausted' });
    expect(fetchImpl).toHaveBeenCalledTimes(2);
    expect(await reservations.usage!(f.actor.tenantId, `run:${runId}:tokens`)).toEqual({
      charged: 10,
      reserved: 0
    });
    expect(await reservations.usage!(f.actor.tenantId, `run:${runId}:spend:USD`)).toEqual({
      charged: 14,
      reserved: 0
    });
    const successful = (await f.usage.list(f.actor.tenantId)).filter(
      (row) => row.status === 'succeeded'
    );
    expect(successful).toHaveLength(2);
    for (const { requestId } of successful)
      expect(reserve).toHaveBeenCalledWith(
        expect.objectContaining({
          bucket: `run:${runId}:spend:USD`,
          requestId
        })
      );
  });

  it('bills a spend-only goal across runs and releases the last root hold on goal exhaustion', async () => {
    const f = await setup();
    const goalId = newEntityId();
    const exhausted = vi.fn(async () => {});
    const fetchImpl = vi.fn(async () => response());
    const client = f.client(fetchImpl, {
      goalBudget: async ({ runId }) => ({
        tenantId: f.actor.tenantId,
        goalId,
        exhausted,
        modelSpend: { currency: 'USD', maxMicros: 8455 },
        root: { runId, maxModelTokens: 5000 }
      })
    });
    const generate = (runId = newEntityId()) =>
      client.generate({
        ...f.request,
        invocation: { ...f.request.invocation, runId, attemptId: newEntityId() }
      });
    await expect(generate()).rejects.toMatchObject({ code: 'goal_spend_budget_unverifiable' });
    await f.store.updateModel(f.actor.tenantId, f.model.id, {
      pricing: { currency: 'USD', inputPer1k: '0.001', outputPer1k: '0.002' }
    });
    await generate();
    await generate();
    const lastRunId = newEntityId();
    await expect(generate(lastRunId)).rejects.toMatchObject({
      code: 'goal_spend_budget_exhausted'
    });
    expect(exhausted).toHaveBeenCalledWith('spend');
    expect(fetchImpl).toHaveBeenCalledTimes(2);
    const reservations = f.deps.quotaGuard.reservations!;
    expect(await reservations.usage!(f.actor.tenantId, `goal:${goalId}:spend:USD`)).toEqual({
      charged: 14,
      reserved: 0
    });
    expect(await reservations.usage!(f.actor.tenantId, `run:${lastRunId}:tokens`)).toEqual({
      charged: 0,
      reserved: 0
    });
  });

  it('blocks a capped run before sending when the model lacks prices in the required currency', async () => {
    const f = await setup();
    const sent = vi.fn(async () => response());
    const client = f.client(sent, {
      goalBudget: async () => ({
        tenantId: f.actor.tenantId,
        root: { runId: f.request.invocation.runId, modelSpend: { currency: 'USD', maxMicros: 100 } }
      })
    });
    await expect(client.generate(f.request)).rejects.toMatchObject({
      code: 'run_spend_budget_unverifiable'
    });
    await f.store.updateModel(f.actor.tenantId, f.model.id, {
      pricing: { currency: 'CNY', inputPer1k: '0.001', outputPer1k: '0.002' }
    });
    await expect(client.generate(f.request)).rejects.toMatchObject({
      code: 'run_spend_budget_unverifiable'
    });
    expect(sent).not.toHaveBeenCalled();
  });

  it('does not send a provider file reference to a fallback provider', async () => {
    const f = await setup();
    let calls = 0;
    await expect(
      f
        .client(async () => {
          calls++;
          return new Response('', { status: 429 });
        })
        .generate({
          ...f.request,
          transcript: [
            {
              role: 'user',
              content: '',
              contentParts: [
                {
                  type: 'file',
                  source: {
                    kind: 'provider-file',
                    id: 'file-fixture',
                    protocol: 'openai.chat',
                    providerId: f.primary.id,
                    mediaType: 'application/pdf'
                  }
                }
              ]
            }
          ]
        })
    ).rejects.toMatchObject({ code: 'provider_http_error', status: 429 });
    expect(calls).toBe(1);
  });

  it('uses the same router for Agent authoring and debugging calls', async () => {
    const f = await setup();
    let calls = 0;
    const call = createGovernedAdHocModelCall({
      ...f.deps,
      fetchImpl: async () => (++calls === 1 ? new Response('', { status: 503 }) : response())
    });
    expect(
      (
        await call({
          ...f.actor,
          modelIdentifier: f.model.id,
          generate: { transcript: f.request.transcript, tools: [], stream: false }
        })
      ).content
    ).toBe('ok');
    expect(calls).toBe(2);
    expect(await f.usage.list(f.actor.tenantId)).toMatchObject([
      { status: 'failed' },
      { status: 'succeeded' }
    ]);
  });
});
