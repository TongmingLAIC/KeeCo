import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import Fastify from 'fastify';
import { afterEach, describe, expect, it } from 'vitest';
import { SecretsBox, generateMasterKey } from '@keeco/secrets';
import {
  InMemoryModelCatalogStore,
  ModelCatalogService,
  ProviderCredentialResolver,
  ProviderProbe,
  TenantScopeModelAccessPolicy,
  createNativeModelCall,
  resolveAuthorizedModel,
  resolveModelRoute
} from '@keeco/model-gateway';
import {
  createEmbeddingClient,
  validateEmbeddingResponse,
  type KnownProtocol,
  type NativeReceipt
} from '@keeco/model-adapters';
import { registerGatewayRoutes } from '../apps/api/src/gateway.js';
import { registerSelfGatewayRoutes } from '../apps/api/src/self-gateway.js';
import { MonthlyBudgetError } from '@keeco/usage';

const closes: (() => Promise<unknown>)[] = [];
afterEach(async () => {
  for (const close of closes.splice(0).reverse()) await close();
});
const actor = {
  tenantId: 'tenant',
  userId: 'alice',
  admin: false,
  managementScope: 'own' as const
};
async function fixture(
  protocol: KnownProtocol,
  respond?: (body: Record<string, unknown>) => unknown
) {
  const captured: { url: string; body: Record<string, unknown>; auth: string | undefined }[] = [];
  const server: Server = createServer((req, res) => {
    if (req.method !== 'POST') {
      res.writeHead(405).end();
      return;
    }
    const chunks: Buffer[] = [];
    req.on('data', (chunk) => chunks.push(chunk));
    req.on('end', () => {
      let body: Record<string, unknown>;
      try {
        body = JSON.parse(Buffer.concat(chunks).toString());
      } catch {
        res.writeHead(400).end();
        return;
      }
      captured.push({ url: req.url!, body, auth: req.headers.authorization });
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(
        JSON.stringify(
          respond?.(body) ?? {
            model: 'upstream',
            data: [{ index: 0, embedding: [0.1, 0.2] }],
            usage: { prompt_tokens: 3, total_tokens: 3 }
          }
        )
      );
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  closes.push(
    () =>
      new Promise<void>((resolve) => {
        server.closeAllConnections();
        server.close(() => resolve());
      })
  );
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
    providerKey: 'loop',
    name: 'Loop',
    baseUrl:
      protocol === 'ark.audio.generations'
        ? 'https://ark.cn-beijing.volces.com/api/v3'
        : `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1`,
    apiKey: 'upstream-secret'
  });
  const model = await service.createModel(actor, {
    providerId: provider.id,
    modelId: 'model',
    name: 'Model',
    upstreamModelId: 'upstream',
    protocol
  });
  const receipts: NativeReceipt[] = [];
  const nativeCall = createNativeModelCall({
    store,
    policy,
    credentials,
    ...(protocol === 'ark.audio.generations'
      ? {
          fetchImpl: (target, init) => {
            const url = new URL(String(target));
            expect(url.origin).toBe('https://ark.cn-beijing.volces.com');
            return fetch(
              `http://127.0.0.1:${(server.address() as AddressInfo).port}${url.pathname}`,
              init
            );
          }
        }
      : {}),
    onStart: async () => ({
      settle: async (r) => {
        receipts.push(r);
      }
    })
  });
  const app = Fastify();
  closes.push(() => app.close());
  const keys = {
    verify: async (key: string) => {
      if (key !== 'test-key') throw Error('invalid');
      return actor;
    }
  };
  registerGatewayRoutes(app, {
    keys: keys as never,
    modelCall: null,
    nativeCall,
    listAuthorizedModels: async () => []
  });
  registerSelfGatewayRoutes(app, {
    pool: null as never,
    keys: null,
    modelCall: null,
    nativeCall,
    resolveActor: (req) => (req.headers.cookie === 'isolated-test=yes' ? actor : null),
    listAuthorizedModels: async () => []
  });
  return { app, nativeCall, service, model, store, policy, credentials, captured, receipts };
}

describe('native gateway composition without shared database writes', () => {
  it.each(['/api/gateway/v1', '/api/self/v1/gateway'])(
    'routes authorized Ark audio through %s',
    async (prefix) => {
      const f = await fixture('ark.audio.generations', () => ({ usage: { duration_ms: 1600 } }));
      const url = `${prefix}/contents/generations`;
      const payload = { model: 'model', content: [{ type: 'text', text: 'sample' }] };
      expect((await f.app.inject({ method: 'POST', url, payload })).statusCode).toBe(401);
      const response = await f.app.inject({
        method: 'POST',
        url,
        payload,
        headers: { authorization: 'Bearer test-key', cookie: 'isolated-test=yes' }
      });
      expect(response.statusCode, response.body).toBe(200);
      expect(response.json()).toEqual({ usage: { duration_ms: 1600 } });
      expect(f.captured).toEqual([
        {
          url: '/api/v3/contents/generations',
          auth: 'Bearer upstream-secret',
          body: { ...payload, model: 'upstream' }
        }
      ]);
    }
  );

  it('applies the host transport deadline to a native model operation', async () => {
    const { store, policy, credentials } = await fixture('openai.embeddings');
    const call = createNativeModelCall({
      store,
      policy,
      credentials,
      timeoutMs: 25,
      fetchImpl: async (_url, init) => {
        const signal = init!.signal!;
        return new Promise<Response>((_resolve, reject) => {
          signal.throwIfAborted();
          signal.addEventListener('abort', () => reject(signal.reason), { once: true });
        });
      }
    });
    const client = createEmbeddingClient(call, { ...actor, modelIdentifier: 'model' });
    await expect(client.embed({ input: 'example' })).rejects.toMatchObject({
      code: 'provider_timeout'
    });
  });

  it('reports monthly budget rejection as non-retryable payment admission, not rate limiting', async () => {
    const app = Fastify();
    closes.push(() => app.close());
    registerGatewayRoutes(app, {
      keys: { verify: async () => actor } as never,
      modelCall: null,
      nativeCall: async () => {
        throw new MonthlyBudgetError('monthly_quota_exceeded');
      },
      listAuthorizedModels: async () => []
    });
    const response = await app.inject({
      method: 'POST',
      url: '/api/gateway/anthropic/v1/messages',
      headers: { 'x-api-key': 'synthetic' },
      payload: { model: 'synthetic', messages: [], max_tokens: 1 }
    });
    expect(response.statusCode).toBe(402);
    expect(response.headers['retry-after']).toBeUndefined();
    expect(response.json().error).toMatchObject({
      code: 'monthly_quota_exceeded',
      type: 'insufficient_quota',
      retryable: false
    });
    expect(response.json().error.message).toContain('预占');
  });
  it.each(['/api/gateway/v1/embeddings', '/api/self/v1/gateway/embeddings'])(
    'serves authorized embedding at %s and keeps it out of language execution',
    async (url) => {
      const f = await fixture('openai.embeddings');
      const response = await f.app.inject({
        method: 'POST',
        url,
        headers: { authorization: 'Bearer test-key', cookie: 'isolated-test=yes' },
        payload: { model: 'model', input: 'hello', dimensions: 2 }
      });
      expect(response.statusCode).toBe(200);
      expect(response.json().data[0].embedding).toEqual([0.1, 0.2]);
      expect(f.captured).toEqual([
        {
          url: '/v1/embeddings',
          auth: 'Bearer upstream-secret',
          body: { model: 'upstream', input: 'hello', dimensions: 2 }
        }
      ]);
      expect(f.receipts).toHaveLength(1);
      expect(f.receipts[0]).toMatchObject({
        status: 'succeeded',
        usage: { promptTokens: 3, completionTokens: 0 }
      });
      expect(await f.service.listModelsForUser(actor, 'execution')).toHaveLength(0);
      expect(await f.service.listModelsForUser(actor, 'execution', 'embedding')).toHaveLength(1);
      expect(await f.service.operationCapabilities(actor, f.model.id)).toMatchObject({
        operations: [
          {
            configured: true,
            modelDeclaration: null,
            modelVerification: 'not-probed',
            gateway: {
              native: true,
              internalLanguage: false,
              websocket: false,
              providerFileLifecycle: false
            }
          }
        ]
      });
      await expect(resolveAuthorizedModel(f.store, f.policy, actor, 'model')).rejects.toThrow();
    }
  );

  it('provides the internal embedding port with the same route and grant enforcement', async () => {
    const f = await fixture('openai.embeddings');
    const client = createEmbeddingClient(f.nativeCall, { ...actor, modelIdentifier: 'model' });
    expect((await client.embed({ input: [1, 2], dimensions: 2 })).data).toEqual([
      { index: 0, embedding: [0.1, 0.2] }
    ]);
    await expect(
      createEmbeddingClient(f.nativeCall, {
        ...actor,
        userId: 'bob',
        modelIdentifier: 'model'
      }).embed({ input: 'hi' })
    ).rejects.toThrow();
    await expect(client.embed({ input: '', dimensions: 2 })).rejects.toThrow();
    expect(f.captured).toHaveLength(1);
  });

  it('refuses malformed upstream vectors and records one failed receipt', async () => {
    const f = await fixture('openai.embeddings', () => ({
      model: 'upstream',
      data: [{ index: 1, embedding: [1, 2] }],
      usage: { prompt_tokens: 3, total_tokens: 3 }
    }));
    const response = await f.app.inject({
      method: 'POST',
      url: '/api/gateway/v1/embeddings',
      headers: { authorization: 'Bearer test-key' },
      payload: { model: 'model', input: 'hello' }
    });
    expect(response.statusCode).toBe(502);
    expect(f.receipts).toHaveLength(1);
    expect(f.receipts[0]).toMatchObject({
      status: 'failed',
      errorCode: 'provider_invalid_response'
    });
  });

  it.each([
    ['openai.responses', '/api/gateway/v1/responses', 'authorization', 'Bearer test-key'],
    ['anthropic.messages', '/api/gateway/anthropic/v1/messages', 'x-api-key', 'test-key'],
    [
      'gemini.generate_content',
      '/api/gateway/v1/models/model:generateContent',
      'x-goog-api-key',
      'test-key'
    ]
  ] as const)(
    'keeps native %s payloads including extensions',
    async (protocol, url, header, token) => {
      const f = await fixture(protocol, () => ({
        output: 'preserved',
        usage: { input_tokens: 1, output_tokens: 2, total_tokens: 3 }
      }));
      const payload = {
        model: 'model',
        input: [{ type: 'input_image', image_url: 'data:image/png;base64,AQID' }],
        vendor: { reasoning: true },
        tools: [{ type: 'function', name: 'read_file' }]
      };
      const result = await f.app.inject({
        method: 'POST',
        url,
        headers: { [header]: token },
        payload
      });
      expect(result.statusCode).toBe(200);
      expect(result.json().output).toBe('preserved');
      expect(f.captured[0]?.body).toEqual({
        ...payload,
        model: protocol === 'gemini.generate_content' ? 'model' : 'upstream',
        ...(protocol === 'gemini.generate_content'
          ? { generationConfig: { maxOutputTokens: 25_600 } }
          : protocol === 'openai.responses'
            ? { max_output_tokens: 25_600 }
            : { max_tokens: 25_600 })
      });
      expect(f.receipts).toHaveLength(1);
    }
  );

  it('returns route protocol diagnostics when a Coding Agent endpoint targets a chat-only model', async () => {
    const f = await fixture('openai.chat');
    const result = await f.app.inject({
      method: 'POST',
      url: '/api/gateway/v1/responses',
      headers: { authorization: 'Bearer test-key' },
      payload: {
        model: 'model',
        input: [{ role: 'user', content: 'hello' }]
      }
    });
    expect(result.statusCode).toBe(400);
    expect(result.json()).toEqual({
      error: {
        code: 'model_protocol_mismatch',
        message:
          'This model has no route for the requested API protocol. Use a model with a matching route or configure a supported route; retrying this request will not help.',
        details: {
          reason: 'protocol_mismatch',
          requiredProtocol: 'openai.responses',
          configuredProtocols: ['openai.chat']
        }
      }
    });
    expect(f.captured).toHaveLength(0);
  });

  it('names an Ark-only route whose connection moved off the registered endpoint', async () => {
    const f = await fixture('ark.audio.generations');
    await f.service.updateProvider(actor, f.model.providerId, {
      baseUrl: 'https://ark.cn-beijing.volces.com/api/coding/v3'
    });
    const record = (await f.store.getModel(actor.tenantId, f.model.id))!;
    await expect(resolveModelRoute(f.store, record, 'ark.audio.generations')).rejects.toMatchObject(
      {
        code: 'model_route_unavailable',
        publicDetails: { reason: 'endpoint_not_registered', protocols: ['ark.audio.generations'] }
      }
    );
  });

  it('keeps provider unavailability distinct from a protocol mismatch', async () => {
    const f = await fixture('openai.responses');
    await f.service.updateProvider(actor, f.model.providerId, { status: 'disabled' });
    const result = await f.app.inject({
      method: 'POST',
      url: '/api/gateway/v1/responses',
      headers: { authorization: 'Bearer test-key' },
      payload: { model: 'model', input: 'hello' }
    });
    expect(result.statusCode).toBe(503);
    expect(result.json().error).toEqual({
      code: 'model_route_unavailable',
      message: 'This model has no available route to an active provider.'
    });
    expect(f.captured).toHaveLength(0);
  });

  it.each([undefined, 128000])(
    'uses the caller output limit (%s) or the shared gateway default',
    async (limit) => {
      const f = await fixture('openai.responses', () => ({ output: [] }));
      const payload = {
        model: 'model',
        input: 'hello',
        ...(limit ? { max_output_tokens: limit } : {})
      };
      const result = await f.app.inject({
        method: 'POST',
        url: '/api/gateway/v1/responses',
        headers: { authorization: 'Bearer test-key' },
        payload
      });
      expect(result.statusCode).toBe(200);
      expect(f.captured[0]?.body).toEqual({
        ...payload,
        model: 'upstream',
        max_output_tokens: limit ?? 25_600
      });
    }
  );

  it('validates float/base64 vectors, batching, dimensions, indexes and usage', () => {
    const bytes = Buffer.alloc(8);
    bytes.writeFloatLE(1, 0);
    bytes.writeFloatLE(2, 4);
    const body = { model: 'm', data: [{ index: 0, embedding: bytes.toString('base64') }] };
    expect(
      validateEmbeddingResponse(body, { input: [[1, 2]], encoding_format: 'base64', dimensions: 2 })
        .data
    ).toEqual(body.data);
    for (const data of [
      [],
      [{ index: 0, embedding: [NaN] }],
      [{ index: 0, embedding: [1] }],
      [{ index: 1, embedding: [1, 2] }]
    ])
      expect(() =>
        validateEmbeddingResponse({ model: 'm', data }, { input: 'hello', dimensions: 2 })
      ).toThrow();
    expect(() =>
      validateEmbeddingResponse(
        { ...body, usage: { prompt_tokens: 2, total_tokens: 1 } },
        { input: 'hello', encoding_format: 'base64' }
      )
    ).toThrow();
    expect(() =>
      validateEmbeddingResponse(
        {
          model: 'm',
          data: [
            { index: 0, embedding: [1] },
            { index: 0, embedding: [2] }
          ]
        },
        { input: ['a', 'b'] }
      )
    ).toThrow();
  });
});
