import { describe, expect, it, vi } from 'vitest';
import { newEntityId } from '@keeco/ids';
import { SecretsBox, generateMasterKey } from '@keeco/secrets';
import {
  InMemoryModelCatalogStore,
  ModelCatalogService,
  ProviderCredentialResolver,
  ProviderProbe,
  TenantScopeModelAccessPolicy,
  gatewaySecurityPolicySchema
} from '@keeco/model-gateway';
import { createGovernedNativeModelCall } from '@keeco/execution-plane';
import { InMemoryUsageStore, UsageMeter } from '@keeco/usage';
import { QuotaGuard, createInMemoryRateWindows } from '@keeco/quota';
import { multimodalEmbeddingItems, validateEmbeddingResponse } from '@keeco/model-adapters';

const picture = {
  type: 'image',
  source: { type: 'base64', data: 'aGVsbG8=', media_type: 'image/png' }
};
async function fixture(
  protocol:
    'jina.embeddings' | 'gemini.embeddings' | 'llamacpp.embeddings' | 'ark.multimodal.embeddings',
  respond: (body: Record<string, unknown>) => unknown
) {
  const actor = {
    tenantId: newEntityId(),
    userId: newEntityId(),
    admin: false,
    managementScope: 'own' as const
  };
  const store = new InMemoryModelCatalogStore();
  const credentials = new ProviderCredentialResolver(
    new SecretsBox({ masterKey: generateMasterKey() })
  );
  const policy = new TenantScopeModelAccessPolicy(store);
  const service = new ModelCatalogService(
    store,
    credentials,
    new ProviderProbe({ store, credentials }),
    policy
  );
  const provider = await service.createProvider(actor, {
    providerKey: 'custom',
    name: 'Custom fixture',
    baseUrl:
      protocol === 'ark.multimodal.embeddings'
        ? 'https://ark.cn-beijing.volces.com/api/v3'
        : 'https://provider.example.test/v1',
    apiKey: 'fixture-key',
    tpmLimit: 100000
  });
  const model = await service.createModel(actor, {
    providerId: provider.id,
    modelId: 'multimodal',
    name: 'Multimodal',
    protocol,
    upstreamModelId: 'upstream-model',
    contextLength: 4096
  });
  const usage = new InMemoryUsageStore();
  const sends: { url: string; body: Record<string, unknown>; headers: Headers }[] = [];
  const fetchImpl: typeof fetch = async (url, init) => {
    const body = JSON.parse(String(init?.body));
    sends.push({ url: String(url), body, headers: new Headers(init?.headers) });
    return Response.json(respond(body));
  };
  const deps = {
    store,
    credentials,
    policy,
    fetchImpl,
    quotaGuard: new QuotaGuard(createInMemoryRateWindows()),
    usageMeter: new UsageMeter(usage, { pricingFor: async () => null }),
    traceSink: null
  };
  const invoke = async (
    input: unknown[],
    extra: Partial<Parameters<typeof createGovernedNativeModelCall>[0]> = {}
  ) => {
    const result = await createGovernedNativeModelCall({ ...deps, ...extra })({
      ...actor,
      modelIdentifier: model.id,
      request: {
        protocol: 'multimodal.embeddings',
        body: { input, dimensions: protocol === 'ark.multimodal.embeddings' ? 1024 : 2 }
      }
    });
    return new Response(result.body).json();
  };
  return { invoke, sends, usage, actor, store, deps, model, provider };
}

describe('native multimodal embedding gateway', () => {
  it('maps a custom Jina batch and a fused item without merging unrelated vectors', async () => {
    const f = await fixture('jina.embeddings', () => ({
      data: [0, 1].map((index) => ({ index, embedding: [0.25, 0.5] })),
      usage: { prompt_tokens: 9, total_tokens: 9 }
    }));
    const result = await f.invoke([
      { type: 'text', text: 'query' },
      { type: 'multimodal', content: [{ type: 'text', text: 'caption' }, picture] }
    ]);
    expect(f.sends[0]?.body.input).toEqual([
      { text: 'query' },
      { content: [{ text: 'caption' }, { image: 'data:image/png;base64,aGVsbG8=' }] }
    ]);
    expect(result.data).toHaveLength(2);
    expect(await f.usage.list(f.actor.tenantId)).toMatchObject([
      { protocol: 'jina.embeddings', status: 'succeeded', usage: { totalTokens: 9 } }
    ]);
  });

  it('uses Gemini batchEmbedContents with one Content per item and its own credential header', async () => {
    const f = await fixture('gemini.embeddings', () => ({
      embeddings: [{ values: [1, 2] }, { values: [3, 4] }],
      usageMetadata: { promptTokenCount: 11, totalTokenCount: 11 }
    }));
    const result = await f.invoke([picture, { type: 'text', text: 'query' }]);
    expect(f.sends[0]?.url).toContain(':batchEmbedContents');
    expect(f.sends[0]?.headers.get('x-goog-api-key')).toBe('fixture-key');
    expect(f.sends[0]?.headers.has('authorization')).toBe(false);
    expect(f.sends[0]?.body.requests).toMatchObject([
      {
        model: 'models/upstream-model',
        content: { parts: [{ inlineData: { mimeType: 'image/png' } }] }
      },
      { content: { parts: [{ text: 'query' }] } }
    ]);
    expect(result.data.map((row: { index: number }) => row.index)).toEqual([0, 1]);
    expect(await f.usage.list(f.actor.tenantId)).toMatchObject([{ usage: { totalTokens: 11 } }]);
  });

  it('uses llama.cpp content parts and refuses unsupported document input before sending', async () => {
    const f = await fixture('llamacpp.embeddings', () => ({
      data: [{ index: 0, embedding: [1, 2] }],
      usage: { prompt_tokens: 4, total_tokens: 4 }
    }));
    await f.invoke([picture]);
    expect(f.sends[0]?.body.input).toEqual([
      { content: [{ type: 'image_url', image_url: { url: 'data:image/png;base64,aGVsbG8=' } }] }
    ]);
    await expect(
      f.invoke([
        {
          type: 'document',
          source: { type: 'base64', data: 'aGVsbG8=', media_type: 'application/pdf' }
        }
      ])
    ).rejects.toMatchObject({ code: 'provider_native_required' });
    expect(f.sends).toHaveLength(1);
  });

  it('routes a fused text and image to Ark and rejects independent vectors before dispatch', async () => {
    const vector = Array(1024).fill(0.25);
    const f = await fixture('ark.multimodal.embeddings', () => ({
      data: { embedding: vector, object: 'embedding' },
      usage: { prompt_tokens: 12, total_tokens: 12 }
    }));
    const caption = { type: 'text', text: 'caption' };
    const result = await f.invoke([{ type: 'multimodal', content: [caption, picture] }]);
    expect(f.sends[0]?.url).toBe('https://ark.cn-beijing.volces.com/api/v3/embeddings/multimodal');
    expect(f.sends[0]?.headers.get('authorization')).toBe('Bearer fixture-key');
    expect(f.sends[0]?.body).toEqual({
      model: 'upstream-model',
      encoding_format: 'float',
      dimensions: 1024,
      input: [caption, { type: 'image_url', image_url: { url: 'data:image/png;base64,aGVsbG8=' } }]
    });
    expect(result.data).toEqual([{ index: 0, embedding: vector }]);
    await expect(f.invoke([caption, picture])).rejects.toMatchObject({
      code: 'provider_invalid_response',
      status: 400
    });
    expect(f.sends).toHaveLength(1);
    expect(await f.usage.list(f.actor.tenantId)).toMatchObject([
      { protocol: 'ark.multimodal.embeddings', status: 'succeeded', usage: { totalTokens: 12 } }
    ]);
  });

  it('retains unknown usage and rejects wrong vector cardinality with actual burned usage', async () => {
    const unknown = await fixture('gemini.embeddings', () => ({ embedding: { values: [1, 2] } }));
    expect(await unknown.invoke([picture])).not.toHaveProperty('usage');
    expect(await unknown.usage.list(unknown.actor.tenantId)).toMatchObject([
      { errorCode: 'usage_unavailable' }
    ]);
    const wrong = await fixture('jina.embeddings', () => ({
      data: [],
      usage: { prompt_tokens: 8, total_tokens: 8 }
    }));
    await expect(wrong.invoke([picture])).rejects.toMatchObject({
      code: 'provider_invalid_response'
    });
    expect(await wrong.usage.list(wrong.actor.tenantId)).toMatchObject([
      { status: 'failed', usage: { totalTokens: 8 } }
    ]);
  });

  it('does not fetch untrusted private media or media blocked by resource DLP', async () => {
    const f = await fixture('jina.embeddings', () => ({}));
    await expect(
      f.invoke([{ type: 'image', source: { type: 'url', url: 'https://127.0.0.1/secret' } }])
    ).rejects.toMatchObject({ code: 'provider_permission_denied' });
    const fetchMedia = vi.fn<typeof fetch>();
    vi.spyOn(f.store, 'getSecurityPolicy').mockResolvedValue(
      gatewaySecurityPolicySchema.parse({
        dlpEnabled: true,
        dlpRules: [{ name: 'fixture', kind: 'contains', pattern: 'SECRET' }]
      })
    );
    await expect(
      f.invoke(
        [{ type: 'image', source: { type: 'url', url: 'https://media.example.test/image.png' } }],
        { fetchMedia }
      )
    ).rejects.toMatchObject({ code: 'model_dlp_transport_unsupported' });
    expect(fetchMedia).not.toHaveBeenCalled();
    expect(f.sends).toHaveLength(0);
  });

  it('validates batch size, dimensions, MIME, vector indexes and missing usage', () => {
    expect(() => multimodalEmbeddingItems({ input: Array(33).fill(picture) })).toThrow();
    expect(() =>
      multimodalEmbeddingItems({
        input: [{ ...picture, source: { ...picture.source, media_type: 'text/html' } }]
      })
    ).toThrow();
    expect(() =>
      validateEmbeddingResponse(
        { model: 'm', data: [{ index: 1, embedding: [1, 2] }] },
        { input: [picture] }
      )
    ).toThrow();
  });
});
