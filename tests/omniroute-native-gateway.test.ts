import { createServer, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { newEntityId } from '@keeco/ids';
import { SecretsBox, generateMasterKey } from '@keeco/secrets';
import {
  createNativeModelCall,
  createModelProviderFetch,
  modelProviderAddressAllowed,
  InMemoryModelCatalogStore,
  ModelCatalogService,
  ProviderCredentialResolver,
  ProviderProbe,
  TenantScopeModelAccessPolicy,
  protocolRouteGraphSchema,
  type NativeAttemptContext,
  type ProtocolRouteGraph
} from '@keeco/model-gateway';
import {
  translateProtocolRequest,
  translateProtocolResult,
  type NativeReceipt
} from '@keeco/model-adapters';
import { InMemoryUsageStore, UsageMeter, computeUnitCostPicos } from '@keeco/usage';
import { createGovernedNativeModelCall } from '@keeco/execution-plane';
import { QuotaGuard, createInMemoryRateWindows } from '@keeco/quota';

const cleanups: (() => Promise<void>)[] = [];
afterEach(async () => {
  vi.restoreAllMocks();
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});
const actor = {
  tenantId: 'fixture-tenant',
  userId: 'fixture-owner',
  admin: false,
  managementScope: 'own' as const
};
const chatResponse = {
  choices: [{ message: { role: 'assistant', content: 'ok' }, finish_reason: 'stop' }],
  usage: { prompt_tokens: 3, completion_tokens: 2, total_tokens: 5 }
};
const encode = (value: unknown) => `data: ${JSON.stringify(value)}\n\n`;

async function fixture(
  reply: (path: string, body: Record<string, unknown>, response: ServerResponse) => void,
  upstream: 'openai.chat' | 'anthropic.messages' = 'openai.chat',
  connection?: { baseUrl: string; model: string }
) {
  const captured: { path: string; body: Record<string, unknown>; authorization?: string }[] = [];
  const server = createServer((request, response) => {
    const chunks: Buffer[] = [];
    request.on('data', (chunk) => chunks.push(chunk));
    request.on('end', () => {
      const body = request.method === 'GET' ? {} : JSON.parse(Buffer.concat(chunks).toString());
      captured.push({
        path: request.url!,
        body,
        ...(request.headers.authorization ? { authorization: request.headers.authorization } : {})
      });
      reply(request.url!, body, response);
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  cleanups.push(
    () =>
      new Promise<void>((resolve) => {
        server.closeAllConnections();
        server.close(() => resolve());
      })
  );
  const baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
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
  const provider = await service.createProvider(actor, {
    providerKey: 'primary',
    name: 'Primary',
    baseUrl: connection?.baseUrl ?? `${baseUrl}/primary/v1`,
    apiKey: 'fixture-primary'
  });
  const model = await service.createModel(actor, {
    providerId: provider.id,
    modelId: 'logical-model',
    name: 'Logical model',
    upstreamModelId: connection?.model ?? 'primary-model',
    protocol: upstream
  });
  const protocols = ['openai.chat', 'anthropic.messages'];
  let graph: ProtocolRouteGraph = protocolRouteGraphSchema.parse({
    modelId: model.id,
    protocols,
    edges: protocols.flatMap((ingressProtocol) =>
      protocols.map((upstreamProtocol) => ({
        ingressProtocol,
        upstreamProtocol,
        strategy:
          upstreamProtocol === upstream
            ? ingressProtocol === upstreamProtocol
              ? 'native'
              : 'pass'
            : 'reject'
      }))
    ),
    routing: { version: 1, maxAttempts: 2 }
  });
  const graphs = { get: async () => ({ graph }) };
  const receipts: { context: NativeAttemptContext; receipt: NativeReceipt }[] = [];
  const deps = { store, credentials, policy, graphs };
  const call = createNativeModelCall({
    ...deps,
    onStart: async (_binding, _principal, _request, context) => ({
      settle: async (receipt) => {
        receipts.push({ context, receipt });
      }
    })
  });
  const input = {
    ...actor,
    modelIdentifier: model.id,
    request: {
      protocol: 'anthropic.messages',
      body: { max_tokens: 100, messages: [{ role: 'user', content: 'Hello' }] }
    }
  };
  return {
    baseUrl,
    store,
    service,
    model,
    provider,
    captured,
    deps,
    call,
    input,
    receipts,
    setGraph: (next: ProtocolRouteGraph) => {
      graph = next;
    },
    graph
  };
}

describe('native OmniRoute core integration', () => {
  it('uses the current Chat Completions limit field on the OpenAI endpoint', async () => {
    const f = await fixture(() => {}, 'openai.chat', {
      baseUrl: 'https://api.openai.com/v1',
      model: 'fixture'
    });
    const fetchImpl = vi
      .fn<typeof fetch>()
      .mockImplementation(async () => Response.json(chatResponse));
    const call = createNativeModelCall({ ...f.deps, fetchImpl });
    for (const tokens of [undefined, 31]) {
      const result = await call({
        ...f.input,
        request: {
          protocol: 'openai.chat',
          body: { messages: [{ role: 'user', content: 'hello' }], max_tokens: tokens }
        }
      });
      await new Response(result.body).json();
    }
    const body = (index: number) => JSON.parse(String(fetchImpl.mock.calls[index]?.[1]?.body));
    expect(body(0)).toHaveProperty('max_completion_tokens', 25_600);
    expect(body(0)).not.toHaveProperty('max_tokens');
    expect(body(1)).toHaveProperty('max_tokens', 31);
    expect(body(1)).not.toHaveProperty('max_completion_tokens');
  });

  it.each([true, false])(
    'uses the same Messages default for a translated request (structured=%s)',
    async (structuredGeneration) => {
      const f = await fixture((_path, _body, res) => {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(
          JSON.stringify({
            type: 'message',
            role: 'assistant',
            content: [{ type: 'text', text: 'OK' }],
            stop_reason: 'end_turn',
            usage: { input_tokens: 3, output_tokens: 1 }
          })
        );
      }, 'anthropic.messages');
      const call = createNativeModelCall({ ...f.deps, structuredGeneration });
      const result = await call({
        ...f.input,
        responseModelId: 'primary/primary-model',
        request: { protocol: 'openai.chat', body: { messages: [{ role: 'user', content: 'OK' }] } }
      });
      expect(result.status).toBe(200);
      expect(await new Response(result.body).json()).toMatchObject({
        model: 'primary/primary-model'
      });
      expect(f.captured.map((item) => item.path)).toEqual([
        '/primary/v1/models/primary-model',
        '/primary/v1/messages'
      ]);
      expect(f.captured[1]?.body.max_tokens).toBe(25_600);
    }
  );

  it.each([429, 503])(
    'falls back after HTTP %i on the primary Messages endpoint',
    async (status) => {
      const f = await fixture((path, _body, res) => {
        const rejected = path === '/primary/v1/messages';
        res.writeHead(rejected ? status : 200, { 'content-type': 'application/json' });
        res.end(
          JSON.stringify(
            rejected
              ? { error: 'busy' }
              : {
                  type: 'message',
                  role: 'assistant',
                  content: [{ type: 'text', text: 'backup OK' }],
                  stop_reason: 'end_turn',
                  usage: { input_tokens: 2, output_tokens: 1 }
                }
          )
        );
      }, 'anthropic.messages');
      const backup = await f.service.createProvider(actor, {
        providerKey: 'backup',
        name: 'Backup',
        baseUrl: f.baseUrl + '/backup/v1',
        apiKey: 'fixture-backup'
      });
      await f.service.createManualRoute(actor, {
        modelCatalogId: f.model.id,
        providerId: backup.id,
        upstreamModelId: 'backup-model',
        protocol: 'anthropic.messages',
        priority: 50
      });
      const call = createNativeModelCall({ ...f.deps, structuredGeneration: true });
      const result = await call({
        ...f.input,
        request: { protocol: 'openai.chat', body: { messages: [{ role: 'user', content: 'OK' }] } }
      });
      expect(await new Response(result.body).json()).toMatchObject({
        choices: [{ message: { content: 'backup OK' } }]
      });
      expect(f.captured.map((c) => c.path)).toEqual([
        '/primary/v1/models/primary-model',
        '/primary/v1/messages',
        '/backup/v1/models/backup-model',
        '/backup/v1/messages'
      ]);
      expect(
        f.captured.filter((c) => c.path.endsWith('/messages')).map((c) => c.body.max_tokens)
      ).toEqual([25_600, 25_600]);
    }
  );

  it('keeps historical display-only graph edges inactive until a versioned policy is saved', async () => {
    const f = await fixture((_path, _body, response) => {
      response.writeHead(200, { 'content-type': 'application/json' });
      response.end(JSON.stringify(chatResponse));
    });
    f.setGraph({
      modelId: f.model.id,
      protocols: ['openai.chat', 'openai.images.generations'],
      edges: [
        {
          ingressProtocol: 'openai.chat',
          upstreamProtocol: 'openai.images.generations',
          strategy: 'pass'
        }
      ]
    });
    const result = await f.call({
      ...actor,
      modelIdentifier: f.model.id,
      request: { protocol: 'openai.chat', body: { messages: [{ role: 'user', content: 'hello' }] } }
    });
    expect(await new Response(result.body).json()).toMatchObject(chatResponse);
    expect(f.captured).toHaveLength(1);
  });
  it('cancels a pending DNS lookup before opening a provider connection', async () => {
    const controller = new AbortController();
    const transport = createModelProviderFetch({
      allowPrivate: false,
      resolve: (() => new Promise(() => {})) as never
    });
    const pending = transport('https://provider.example/v1', { signal: controller.signal });
    controller.abort();
    await expect(pending).rejects.toMatchObject({ name: 'AbortError' });
  });
  it('keeps token-priced image usage unknown when the provider returns images without token usage', async () => {
    const f = await fixture((_path, _body, response) => {
      response.writeHead(200, { 'content-type': 'application/json' });
      response.end(JSON.stringify({ data: [{ b64_json: 'fixture' }] }));
    });
    const admin = { ...actor, admin: true, managementScope: 'platform' as const };
    const provider = await f.service.createProvider(admin, {
      providerKey: 'images',
      name: 'Images',
      baseUrl: f.baseUrl + '/v1',
      apiKey: 'fixture'
    });
    const pricing = {
      currency: 'CNY',
      inputPer1k: '1',
      outputPer1k: '2',
      inferencePricing: { 'openai.images.generations': { unit: 'token', reserveQuantity: '100' } }
    };
    const model = await f.service.createModel(admin, {
      providerId: provider.id,
      modelId: 'images',
      name: 'Images',
      upstreamModelId: 'images',
      protocol: 'openai.images.generations',
      pricing
    });
    const usage = new InMemoryUsageStore();
    const call = createGovernedNativeModelCall({
      ...f.deps,
      graphs: { get: async () => null },
      fetchImpl: createModelProviderFetch({ allowPrivate: true }),
      quotaGuard: new QuotaGuard(createInMemoryRateWindows()),
      usageMeter: new UsageMeter(usage, { pricingFor: async () => pricing }),
      traceSink: null
    });
    const result = await call({
      ...admin,
      modelIdentifier: model.id,
      request: { protocol: 'openai.images.generations', body: { prompt: 'fixture', n: 1 } }
    });
    await new Response(result.body).text();
    expect(await usage.list(actor.tenantId)).toEqual([
      expect.objectContaining({
        errorCode: 'usage_unavailable',
        costMicros: null,
        costDecimal: null
      })
    ]);
  });
  it('routes a custom provider through the imported Claude codec and meters upstream usage', async () => {
    const f = await fixture((_path, _body, response) => {
      response.writeHead(200, { 'content-type': 'application/json' });
      response.end(JSON.stringify(chatResponse));
    });
    const result = await f.call(f.input);
    expect(await new Response(result.body).json()).toMatchObject({
      type: 'message',
      content: [{ type: 'text', text: 'ok' }],
      stop_reason: 'end_turn'
    });
    expect(f.captured).toEqual([
      {
        path: '/primary/v1/chat/completions',
        authorization: 'Bearer fixture-primary',
        body: {
          model: 'primary-model',
          messages: [{ role: 'user', content: 'Hello' }],
          max_tokens: 100,
          stream: false
        }
      }
    ]);
    expect(f.receipts).toHaveLength(1);
    expect(f.receipts[0]!.receipt).toMatchObject({
      status: 'succeeded',
      usage: { promptTokens: 3, completionTokens: 2, totalTokens: 5 }
    });
  });

  it('converts fragmented SSE tool calls and keeps tool IDs and final usage', async () => {
    const f = await fixture((_path, _body, response) => {
      response.writeHead(200, { 'content-type': 'text/event-stream' });
      const events = [
        { choices: [{ delta: { role: 'assistant', content: '你好' }, finish_reason: null }] },
        {
          choices: [
            {
              delta: {
                tool_calls: [
                  {
                    index: 0,
                    id: 'upstream-call',
                    function: { name: 'weather', arguments: '{"city":' }
                  }
                ]
              },
              finish_reason: null
            }
          ]
        },
        {
          choices: [
            {
              delta: { tool_calls: [{ index: 0, function: { arguments: '"上海"}' } }] },
              finish_reason: null
            }
          ]
        },
        { choices: [{ delta: {}, finish_reason: 'tool_calls' }] },
        { choices: [], usage: { prompt_tokens: 7, completion_tokens: 4, total_tokens: 11 } }
      ];
      const bytes = Buffer.from(events.map(encode).join('') + 'data: [DONE]\n\n');
      for (let offset = 0; offset < bytes.length; offset += 7)
        response.write(bytes.subarray(offset, offset + 7));
      response.end();
    });
    const result = await f.call({
      ...f.input,
      request: { ...f.input.request, body: { ...f.input.request.body, stream: true } }
    });
    const text = await new Response(result.body).text();
    expect(text).toContain('event: message_start');
    expect(text).toContain('"id":"upstream-call","name":"weather"');
    expect(text).toContain('"partial_json":"{\\"city\\":"');
    expect(text).toContain('"input_tokens":7,"output_tokens":4');
    expect(text).toContain('event: message_stop');
    expect(f.receipts).toHaveLength(1);
    expect(f.receipts[0]!.receipt.usage?.totalTokens).toBe(11);
  });

  it('makes distinct authorized attempts on explicit rejection and shares one logical request', async () => {
    const f = await fixture((path, _body, response) => {
      response.writeHead(path.startsWith('/primary/') ? 429 : 200, {
        'content-type': 'application/json'
      });
      response.end(
        JSON.stringify(
          path.startsWith('/primary/') ? { error: 'fixture-secret-must-not-leak' } : chatResponse
        )
      );
    });
    const secondary = await f.service.createProvider(actor, {
      providerKey: 'secondary',
      name: 'Secondary',
      baseUrl: `${f.baseUrl}/secondary/v1`,
      apiKey: 'fixture-secondary'
    });
    await f.service.createManualRoute(actor, {
      modelCatalogId: f.model.id,
      providerId: secondary.id,
      upstreamModelId: 'secondary-model',
      protocol: 'openai.chat',
      priority: 50
    });
    const response = await f.call(f.input);
    await new Response(response.body).text();
    expect(f.captured.map((r) => r.body['model'])).toEqual(['primary-model', 'secondary-model']);
    expect(f.receipts.map((r) => r.receipt.status)).toEqual(['failed', 'succeeded']);
    expect(new Set(f.receipts.map((r) => r.context.logicalRequestId)).size).toBe(1);
    expect(new Set(f.receipts.map((r) => r.context.attemptId)).size).toBe(2);
    expect(f.receipts.map((r) => r.context.attempt)).toEqual([1, 2]);
    expect(JSON.stringify(f.receipts)).not.toContain('fixture-secret');
  });

  it('weights eligible routes while excluding zero weights and nonmatching compliance tags', async () => {
    const f = await fixture((_path, _body, response) => {
      response.writeHead(200, { 'content-type': 'application/json' });
      response.end(JSON.stringify(chatResponse));
    });
    for (const [name, weight, priority, tags] of [
      ['lighter', 50, 100, ['eu']],
      ['heavier', 200, 100, ['eu']],
      ['zero', 0, 1000, ['eu']],
      ['wrong-region', 1000, 1000, ['us']]
    ] as const) {
      await f.service.createManualRoute(actor, {
        modelCatalogId: f.model.id,
        providerId: f.provider.id,
        upstreamModelId: name,
        protocol: 'openai.chat',
        weight,
        priority,
        complianceTags: [...tags]
      });
    }
    f.setGraph({
      ...f.graph,
      routing: { ...f.graph.routing!, strategy: 'weighted', requiredTags: ['eu'] }
    });
    vi.spyOn(Math, 'random').mockReturnValue(0.5);
    const response = await f.call(f.input);
    await new Response(response.body).text();
    expect(f.captured.map((row) => row.body['model'])).toEqual(['heavier']);
  });

  it('rechecks live authorization after admission before any network dispatch', async () => {
    const f = await fixture((_path, _body, response) => {
      response.end('{}');
    });
    const receipts: NativeReceipt[] = [];
    const call = createNativeModelCall({
      ...f.deps,
      onStart: async () => ({
        beforeDispatch: async () => {
          await f.store.updateModel(actor.tenantId, f.model.id, { status: 'disabled' });
        },
        settle: async (receipt) => {
          receipts.push(receipt);
        }
      })
    });
    await expect(call(f.input)).rejects.toMatchObject({ code: 'model_not_authorized' });
    expect(f.captured).toHaveLength(0);
    expect(receipts).toMatchObject([{ dispatched: false, status: 'failed' }]);
  });

  it('checks current required route tags immediately before sending', async () => {
    const f = await fixture((_path, _body, response) => {
      response.setHeader('content-type', 'application/json');
      response.end(JSON.stringify(chatResponse));
    });
    const [route] = await f.service.listRoutes(actor, f.model.id);
    await f.service.updateRoute(actor, route!.id, { complianceTags: ['eu', 'extra'] });
    f.setGraph({ ...f.graph, routing: { ...f.graph.routing!, requiredTags: ['eu'] } });
    let tags = ['eu'];
    const call = createNativeModelCall({
      ...f.deps,
      onStart: async () => ({
        beforeSend: async () => {
          await f.service.updateRoute(actor, route!.id, { complianceTags: tags });
        },
        settle: async () => {}
      })
    });
    const success = await call(f.input);
    await new Response(success.body).text();
    expect(f.captured).toHaveLength(1);
    tags = [];
    await expect(call(f.input)).rejects.toMatchObject({ code: 'model_revision_drift' });
    expect(f.captured).toHaveLength(1);
  });

  it('refuses a changed graph after reservation and rejects nonportable state before admission', async () => {
    const f = await fixture((_path, _body, response) => {
      response.end('{}');
    });
    const call = createNativeModelCall({
      ...f.deps,
      onStart: async () => ({
        beforeSend: async () => {
          f.setGraph({
            ...f.graph,
            edges: f.graph.edges.map((edge) => ({ ...edge, strategy: 'reject' }))
          });
        },
        settle: async () => {}
      })
    });
    await expect(call(f.input)).rejects.toMatchObject({ code: 'model_revision_drift' });
    expect(f.captured).toHaveLength(0);
    expect(() =>
      translateProtocolRequest(
        {
          protocol: 'openai.responses',
          body: { input: 'hello', previous_response_id: 'other-provider-state' }
        },
        'openai.chat',
        'model'
      )
    ).toThrow(/native protocol/);
  });

  it('does not fallback after a partial stream or treat missing terminal events as success', async () => {
    const f = await fixture((_path, _body, response) => {
      response.writeHead(200, { 'content-type': 'text/event-stream' });
      response.end(encode({ choices: [{ delta: { content: 'partial' } }] }));
    });
    const result = await f.call({
      ...f.input,
      request: { ...f.input.request, body: { ...f.input.request.body, stream: true } }
    });
    await expect(new Response(result.body).text()).rejects.toMatchObject({
      code: 'provider_stream_interrupted'
    });
    expect(f.captured).toHaveLength(1);
    expect(f.receipts).toMatchObject([
      { receipt: { status: 'failed', errorCode: 'provider_stream_interrupted' } }
    ]);
  });
});

describe('portable protocol codecs', () => {
  it('converts a Gemini image and function response using the imported pairing implementation', () => {
    const request = translateProtocolRequest(
      {
        protocol: 'gemini.generate_content',
        body: {
          contents: [
            {
              role: 'user',
              parts: [{ text: 'describe' }, { inlineData: { mimeType: 'image/png', data: 'AAAA' } }]
            }
          ],
          generationConfig: { maxOutputTokens: 25 }
        }
      },
      'openai.chat',
      'image-model'
    );
    expect(request.body).toMatchObject({
      model: 'image-model',
      max_tokens: 25,
      messages: [
        {
          role: 'user',
          content: [
            { type: 'text', text: 'describe' },
            { type: 'image_url', image_url: { url: 'data:image/png;base64,AAAA' } }
          ]
        }
      ]
    });
  });

  // #649：跨协议翻译必须保留工具失败语义，不能把失败降级成成功结果。
  it('carries a failed tool receipt into the native failure field of each translated protocol', () => {
    const error = 'Selected resource is unavailable';
    // Canonical (OpenAI chat) failed receipt: leading marker + original text.
    const chatBody = {
      messages: [
        {
          role: 'assistant',
          content: null,
          tool_calls: [
            { id: 'inspect-1', type: 'function', function: { name: 'inspect', arguments: '{}' } }
          ]
        },
        { role: 'tool', tool_call_id: 'inspect-1', content: `[tool_error: true]\n${error}` }
      ]
    };
    const toAnthropic = translateProtocolRequest(
      { protocol: 'openai.chat', body: chatBody },
      'anthropic.messages',
      'm'
    );
    expect(
      (toAnthropic.body as { messages: { content: unknown }[] }).messages.at(-1)!.content
    ).toEqual([{ type: 'tool_result', tool_use_id: 'inspect-1', is_error: true, content: error }]);

    const toGemini = translateProtocolRequest(
      { protocol: 'openai.chat', body: chatBody },
      'gemini.generate_content',
      'm'
    );
    expect((toGemini.body as { contents: { parts: unknown[] }[] }).contents.at(-1)!.parts).toEqual([
      { functionResponse: { name: 'inspect', response: { error } } }
    ]);

    // The success path is unchanged: no marker, native success field.
    const okBody = {
      messages: [
        {
          role: 'assistant',
          content: null,
          tool_calls: [
            { id: 'inspect-2', type: 'function', function: { name: 'inspect', arguments: '{}' } }
          ]
        },
        { role: 'tool', tool_call_id: 'inspect-2', content: 'ok' }
      ]
    };
    const okAnthropic = translateProtocolRequest(
      { protocol: 'openai.chat', body: okBody },
      'anthropic.messages',
      'm'
    );
    expect(
      (okAnthropic.body as { messages: { content: unknown }[] }).messages.at(-1)!.content
    ).toEqual([{ type: 'tool_result', tool_use_id: 'inspect-2', content: 'ok' }]);
  });

  it('restores the canonical failure marker when translating a Gemini error response back to Chat', () => {
    const request = translateProtocolRequest(
      {
        protocol: 'gemini.generate_content',
        body: {
          contents: [
            {
              role: 'model',
              parts: [{ functionCall: { name: 'inspect', args: {} } }]
            },
            {
              role: 'user',
              parts: [{ functionResponse: { name: 'inspect', response: { error: 'denied' } } }]
            }
          ]
        }
      },
      'openai.chat',
      'm'
    );
    const messages = (request.body as { messages: { role: string; content: string }[] }).messages;
    expect(messages.at(-1)).toMatchObject({
      role: 'tool',
      content: '[tool_error: true]\ndenied'
    });
  });

  it('converts Anthropic streaming tool arguments back to Chat', async () => {
    const events = [
      { type: 'message_start', message: { usage: { input_tokens: 5, output_tokens: 0 } } },
      {
        type: 'content_block_start',
        index: 0,
        content_block: { type: 'tool_use', id: 'call-1', name: 'lookup', input: {} }
      },
      {
        type: 'content_block_delta',
        index: 0,
        delta: { type: 'input_json_delta', partial_json: '{"id":1}' }
      },
      { type: 'message_delta', delta: { stop_reason: 'tool_use' }, usage: { output_tokens: 6 } },
      { type: 'message_stop' }
    ];
    const result = await translateProtocolResult(
      {
        status: 200,
        headers: { 'content-type': 'text/event-stream' },
        body: new Response(events.map(encode).join('')).body!
      },
      'anthropic.messages',
      { protocol: 'openai.chat', body: { stream: true } },
      'logical'
    );
    const text = await new Response(result.body).text();
    expect(text).toContain('"id":"call-1"');
    expect(text).toContain('"finish_reason":"tool_calls"');
    expect(text).toContain('"total_tokens":11');
    expect(text).toContain('data: [DONE]');
  });

  it('keeps Responses output item IDs consistent across added, done and completed events', async () => {
    const events = [
      { choices: [{ delta: { content: 'ok' } }] },
      {
        choices: [{ delta: {}, finish_reason: 'stop' }],
        usage: { prompt_tokens: 1, completion_tokens: 1 }
      }
    ];
    const result = await translateProtocolResult(
      {
        status: 200,
        headers: { 'content-type': 'text/event-stream' },
        body: new Response(events.map(encode).join('')).body!
      },
      'openai.chat',
      { protocol: 'openai.responses', body: { stream: true } },
      'logical'
    );
    const frames = (await new Response(result.body).text())
      .split('\n')
      .filter((line) => line.startsWith('data:'))
      .map((line) => JSON.parse(line.slice(5)));
    const added = frames.find((item) => item.type === 'response.output_item.added');
    const completed = frames.find((item) => item.type === 'response.completed');
    expect(completed.response.output[0].id).toBe(added.item.id);
  });
});

describe('provider network boundary and attempt accounting', () => {
  it('uses existing management unit prices and keeps missing quantities unpriced', async () => {
    const pricing = {
      currency: 'CNY',
      inferencePricing: {
        'openai.images.generations': { unit: 'image', pricePerUnit: '0.123456789012' }
      }
    };
    expect(
      computeUnitCostPicos(
        pricing,
        [
          { unit: 'image', quantity: '2' },
          { unit: 'request', quantity: '1' }
        ],
        'openai.images.generations'
      )
    ).toEqual({ currency: 'CNY', picos: 246913578024n });
    expect(
      computeUnitCostPicos(
        pricing,
        [{ unit: 'request', quantity: '1' }],
        'openai.images.generations'
      )
    ).toBeNull();
    const store = new InMemoryUsageStore(),
      meter = new UsageMeter(store, { pricingFor: async () => pricing });
    const event = {
      id: newEntityId(),
      tenantId: actor.tenantId,
      requestId: newEntityId(),
      modelId: 'image',
      protocol: 'openai.images.generations',
      status: 'succeeded' as const,
      usage: { promptTokens: 0, completionTokens: 0, totalTokens: 0 },
      measurements: [{ unit: 'image' as const, quantity: '2' }]
    };
    await meter.record(event);
    await meter.record(event);
    const rows = await store.list(actor.tenantId);
    expect(rows).toHaveLength(1);
    expect(rows[0]!.costDecimal).toBe('0.246913578024');
    expect(rows[0]!.measurements).toEqual(event.measurements);
  });
  it('blocks metadata, IPv4-mapped IPv6 and private Web destinations', () => {
    for (const address of [
      '169.254.169.254',
      '::ffff:169.254.169.254',
      'fe80::1',
      '0.0.0.0',
      '224.0.0.1'
    ])
      expect(modelProviderAddressAllowed(address, true)).toBe(false);
    expect(modelProviderAddressAllowed('127.0.0.1', false)).toBe(false);
    expect(modelProviderAddressAllowed('127.0.0.1', true)).toBe(true);
    expect(modelProviderAddressAllowed('2606:4700::1111', false)).toBe(true);
  });
  it('pins DNS once for a local custom provider and rejects redirect replay', async () => {
    const f = await fixture((_path, _body, response) => {
      response.writeHead(302, { location: 'http://169.254.169.254/' });
      response.end();
    });
    let lookups = 0;
    const transport = createModelProviderFetch({
      allowPrivate: true,
      resolve: (async () => {
        lookups++;
        return [{ address: '127.0.0.1', family: 4 }];
      }) as never
    });
    const response = await transport(
      f.baseUrl.replace('127.0.0.1', 'local-model.example') + '/v1/chat/completions',
      { method: 'POST', body: '{}' }
    );
    expect(response.status).toBe(302);
    await response.body?.cancel();
    expect(lookups).toBe(1);
    expect(f.captured).toHaveLength(1);
    await expect(
      createModelProviderFetch({ allowPrivate: false })(f.baseUrl)
    ).rejects.toMatchObject({ code: 'provider_permission_denied' });
  });
  it('counts a fallback as one logical request but sums all billable attempt usage', async () => {
    const store = new InMemoryUsageStore();
    const logicalRequestId = newEntityId();
    for (const attemptIndex of [1, 2])
      await store.record({
        id: newEntityId(),
        tenantId: actor.tenantId,
        requestId: newEntityId(),
        logicalRequestId,
        attemptIndex,
        modelId: 'model',
        protocol: 'openai.chat',
        status: attemptIndex === 1 ? 'failed' : 'succeeded',
        usage: { promptTokens: 2, completionTokens: 1, totalTokens: 3 },
        costMicros: 10n,
        currency: 'CNY'
      });
    expect(await store.totals(actor.tenantId)).toMatchObject({
      requests: 1,
      byStatus: { succeeded: 1 },
      totalTokens: 6,
      costByCurrency: [{ currency: 'CNY', micros: '20' }]
    });
  });
});

it.each(['openai.chat', 'anthropic.messages'] as const)(
  'corrects the %s output limit once with separate governed receipts',
  async (protocol) => {
    let requests = 0;
    const f = await fixture((_path, body, response) => {
      requests++;
      response.setHeader('content-type', 'application/json');
      if (requests === 1) {
        response.statusCode = 400;
        response.end(
          JSON.stringify({
            error: {
              code: '1210',
              message:
                protocol === 'anthropic.messages'
                  ? '[1210][max_tokens参数非法：限制数值范围[1,32768]][test-request-1]'
                  : 'max_tokens参数非法：限制数值范围[1,32768]'
            }
          })
        );
      } else {
        expect(body.max_tokens).toBe(32768);
        response.end(
          JSON.stringify(
            protocol === 'anthropic.messages'
              ? {
                  content: [{ type: 'text', text: 'ok' }],
                  stop_reason: 'end_turn',
                  usage: { input_tokens: 8, output_tokens: 1 }
                }
              : chatResponse
          )
        );
      }
    }, protocol);
    const result = await f.call({
      ...actor,
      modelIdentifier: f.model.id,
      request: {
        protocol,
        body: { max_tokens: 256000, messages: [{ role: 'user', content: 'hello' }] }
      }
    });
    expect((await new Response(result.body).json()).usage).toBeDefined();
    expect(f.captured).toHaveLength(2);
    expect(f.receipts.map((r) => r.context.attempt)).toEqual([1, 2]);
    expect(new Set(f.receipts.map((r) => r.context.logicalRequestId)).size).toBe(1);
    expect(new Set(f.receipts.map((r) => r.context.attemptId)).size).toBe(2);
    expect(f.receipts.map((r) => r.receipt.status)).toEqual(['failed', 'succeeded']);
  }
);

it.each([true, false])('retries one pre-stream GLM refusal, recovery=%s', async (recover) => {
  const f = await fixture(() => {}, 'anthropic.messages', {
    baseUrl: 'https://open.bigmodel.cn/api/anthropic/v1',
    model: 'glm-5.3'
  });
  const bodies: string[] = [];
  const attempts: number[] = [];
  const call = createNativeModelCall({
    ...f.deps,
    structuredGeneration: true,
    fetchImpl: async (_url, init) => {
      bodies.push(String(init?.body));
      if (bodies.length === 1 || !recover)
        return Response.json(
          {
            error: {
              code: '1210',
              type: 'invalid_request_error',
              message: '[1210][API 调用参数有误，请检查文档。][private-id]'
            }
          },
          { status: 400 }
        );
      return Response.json({
        content: [{ type: 'text', text: 'ok' }],
        stop_reason: 'end_turn',
        usage: { input_tokens: 1, output_tokens: 1 }
      });
    },
    onStart: async (_binding, _principal, _request, context) => ({
      settle: async () => {
        attempts.push(context.attempt);
      }
    })
  });
  const execution = call({
    ...f.input,
    request: { ...f.input.request, protocol: 'anthropic.messages' }
  });
  if (recover) await new Response((await execution).body).json();
  else await expect(execution).rejects.toThrow('model provider HTTP 400 (1210)');
  expect(bodies).toHaveLength(2);
  expect(bodies[0]).toBe(bodies[1]);
  expect(attempts).toEqual([1, 2]);
});

it('reuses an upstream ceiling across structured calls within the same catalog and user', async () => {
  const f = await fixture((_path, body, response) => {
    response.setHeader('content-type', 'application/json');
    if (Number(body.max_tokens) > 32768) {
      response.statusCode = 400;
      response.end(
        JSON.stringify({
          error: { code: '1210', message: 'max_tokens参数非法：限制数值范围[1,32768]' }
        })
      );
    } else response.end(JSON.stringify(chatResponse));
  });
  const generate = async (max_tokens: number, userId = actor.userId) => {
    const call = createNativeModelCall({ ...f.deps, reuseOutputLimits: true });
    const result = await call({
      ...actor,
      userId,
      modelIdentifier: f.model.id,
      request: {
        protocol: 'openai.chat',
        body: { max_tokens, messages: [{ role: 'user', content: 'hello' }] }
      }
    });
    await new Response(result.body).json();
  };
  await generate(256000);
  await generate(256000);
  await generate(100);
  await expect(generate(256000, 'another-user')).rejects.toMatchObject({
    code: 'model_not_authorized'
  });
  await f.service.createGrant(
    { ...actor, admin: true },
    { modelCatalogId: f.model.id, scope: 'user', subjectId: 'another-user' }
  );
  await generate(256000, 'another-user');
  expect(f.captured.map((row) => row.body.max_tokens)).toEqual([
    256000, 32768, 32768, 100, 256000, 32768
  ]);
});

it('does not loop on repeated structured output rejections', async () => {
  let requests = 0;
  const f = await fixture((_path, _body, response) => {
    response.writeHead(400, { 'content-type': 'application/json' });
    response.end(
      JSON.stringify({
        error: {
          code: '1210',
          message: `max_tokens参数非法：限制数值范围[1,${++requests === 1 ? 32768 : 16384}]`
        }
      })
    );
  });
  await expect(
    f.call({
      ...actor,
      modelIdentifier: f.model.id,
      request: {
        protocol: 'openai.chat',
        body: { max_tokens: 256000, messages: [{ role: 'user', content: 'hello' }] }
      }
    })
  ).rejects.toMatchObject({ code: 'provider_output_limit_exceeded' });
  expect(requests).toBe(2);
});
