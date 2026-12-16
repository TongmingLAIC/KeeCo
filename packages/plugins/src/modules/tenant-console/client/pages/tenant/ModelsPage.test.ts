import { describe, expect, it } from 'vitest';
import {
  buildModelPriceTiersPayload,
  catalogPriceFormValues,
  capabilitiesForDeclaredProtocols,
  matchProviderModelSpec,
  providerModelCatalogDefaults,
  providerModelDraftFromSearchParams
} from './ModelsPage';
import type { ModelSpecView } from '@keeco/shared/api';

describe('ModelsPage structured compatibility configuration', () => {
  it('drops capability assertions for protocols no longer declared', () => {
    expect(
      capabilitiesForDeclaredProtocols(
        {
          'openai.chat': { streaming: true, evidence: '  upstream docs  ' },
          'anthropic.messages': { tools: true }
        },
        ['openai.chat']
      )
    ).toEqual({
      'openai.chat': { streaming: true, evidence: 'upstream docs' }
    });
  });
});

describe('providerModelDraftFromSearchParams', () => {
  it('reads a discovered provider model into a catalog form draft', () => {
    const draft = providerModelDraftFromSearchParams(
      new URLSearchParams({
        provider: 'Provider1234',
        create: 'provider-model',
        upstreamModelId: 'DeepSeek-R1-0528',
        upstreamModelName: 'DeepSeek R1 0528',
        contextLength: '131072'
      })
    );

    expect(draft).toEqual({
      providerId: 'Provider1234',
      upstreamModelId: 'DeepSeek-R1-0528',
      upstreamModelName: 'DeepSeek R1 0528',
      baseModelName: 'DeepSeek R1 0528',
      displayName: 'DeepSeek R1 0528',
      contextLength: 131072
    });
  });

  it('rejects an incomplete or unrelated creation request', () => {
    expect(
      providerModelDraftFromSearchParams(
        new URLSearchParams({
          provider: 'Provider1234',
          create: 'provider-model'
        })
      )
    ).toBeUndefined();
    expect(
      providerModelDraftFromSearchParams(
        new URLSearchParams({
          provider: 'Provider1234',
          upstreamModelId: 'deepseek-chat'
        })
      )
    ).toBeUndefined();
  });
});

describe('provider model asset alignment', () => {
  const modelSpec = (
    id: string,
    baseModelName: string,
    overrides: Partial<ModelSpecView> = {}
  ): ModelSpecView => ({
    id,
    vendor: id.split('/')[0] ?? 'unknown',
    publisher: 'OpenAI',
    officialName: baseModelName,
    baseModelName,
    displayName: baseModelName,
    modelTypes: ['推理模型', '文本生成'],
    modelFeatures: ['Reasoning', 'Tools', 'Streaming'],
    modalities: ['text'],
    contextWindow: 1_000_000,
    maxOutputTokens: 128_000,
    modelSource: 'closed',
    description: `${baseModelName} 标准资产`,
    openDocUrl: 'https://example.com/models',
    releaseDate: '2026-07-01',
    status: 'stable',
    builtin: true,
    ...overrides
  });

  it('matches a unique platform asset after removing a known channel qualifier', () => {
    const specs = [modelSpec('openai/gpt-5.2', 'GPT-5.2'), modelSpec('openai/gpt-5.4', 'GPT-5.4')];

    expect(
      matchProviderModelSpec(specs, {
        providerId: 'Provider1234',
        upstreamModelId: 'gpt-5.2-chat',
        upstreamModelName: 'gpt-5.2-chat',
        baseModelName: 'gpt-5.2-chat',
        displayName: 'gpt-5.2-chat'
      })?.id
    ).toBe('openai/gpt-5.2');
  });

  it('does not guess when the normalized identifier is partial or ambiguous', () => {
    const specs = [
      modelSpec('vendor-a/shared-model', 'Shared Model'),
      modelSpec('vendor-b/shared-model', 'Shared Model')
    ];
    const draft = {
      providerId: 'Provider1234',
      upstreamModelId: 'shared-model-chat',
      upstreamModelName: 'Shared Model Chat',
      baseModelName: 'Shared Model Chat',
      displayName: 'Shared Model Chat'
    };

    expect(matchProviderModelSpec(specs, draft)).toBeUndefined();
    expect(
      matchProviderModelSpec([modelSpec('openai/gpt-5.2', 'GPT-5.2')], {
        ...draft,
        upstreamModelId: 'gpt-5',
        upstreamModelName: 'gpt-5'
      })
    ).toBeUndefined();
  });

  it('keeps channel identifiers but derives model metadata from the matched asset', () => {
    const spec = modelSpec('openai/gpt-5.2', 'GPT-5.2');
    const defaults = providerModelCatalogDefaults(
      {
        providerId: 'Provider1234',
        upstreamModelId: 'gpt-5.2-chat',
        upstreamModelName: 'GPT 5.2 Chat',
        baseModelName: 'GPT 5.2 Chat',
        displayName: 'GPT 5.2 Chat',
        contextLength: 131_072
      },
      spec
    );

    expect(defaults).toMatchObject({
      providerId: 'Provider1234',
      upstreamModelId: 'gpt-5.2-chat',
      upstreamModelName: 'GPT 5.2 Chat',
      modelSpecId: 'openai/gpt-5.2',
      baseModelName: 'GPT-5.2',
      name: 'GPT-5.2',
      modelVendor: 'OpenAI',
      modelTypes: spec.modelTypes,
      capabilities: spec.modelFeatures,
      modelSource: 'closed'
    });
  });
});

describe('latest model_price_tiers form contract', () => {
  it('submits contiguous output bands inside the same input band', () => {
    const payload = buildModelPriceTiersPayload(
      [
        {
          minInputTokens: 0,
          maxInputTokens: null,
          minOutputTokens: 0,
          maxOutputTokens: 200,
          outputPrice: 2
        },
        {
          minInputTokens: 0,
          maxInputTokens: null,
          minOutputTokens: 201,
          maxOutputTokens: null,
          outputPrice: 8
        }
      ],
      'cny_1k'
    );

    expect(payload?.priceTiers).toMatchObject([
      { minInputTokens: 0, minOutputTokens: 0, maxOutputTokens: 200 },
      { minInputTokens: 0, minOutputTokens: 201, maxOutputTokens: null }
    ]);
  });

  it('submits one shared unit and all current tier price dimensions', () => {
    const payload = buildModelPriceTiersPayload(
      [
        {
          minInputTokens: 0,
          maxInputTokens: null,
          minOutputTokens: 0,
          maxOutputTokens: null,
          inputPrice: 10,
          outputPrice: 20,
          implicitCacheHitPrice: 2,
          explicitCacheReadPrice: 3,
          cacheCreationPrice: 4,
          reasoningOutputPrice: 5,
          imageOutputPrice: 6
        }
      ],
      'cny_1m'
    );

    expect(payload).not.toBeNull();
    expect(payload?.priceTiers[0]).toEqual({
      minInputTokens: 0,
      maxInputTokens: null,
      minOutputTokens: 0,
      maxOutputTokens: null,
      inputPricePer1k: 0.01,
      outputPricePer1k: 0.02,
      implicitCacheHitPricePer1k: 0.002,
      explicitCacheReadPricePer1k: 0.003,
      cacheCreationPricePer1k: 0.004,
      reasoningOutputPricePer1k: 0.005,
      imageOutputPricePer1k: 0.006
    });
    expect(payload).toMatchObject({
      currency: 'CNY',
      inputPer1k: 0.01,
      outputPer1k: 0.02,
      cacheCreationPer1k: 0.004,
      reasoningOutputPer1k: 0.005,
      imageOutputPer1k: 0.006
    });
  });

  it('round-trips fourteen distinct rates across both editing units and retains the band boundaries', () => {
    const keys = [
      'inputPrice',
      'outputPrice',
      'reasoningOutputPrice',
      'imageOutputPrice',
      'implicitCacheHitPrice',
      'explicitCacheReadPrice',
      'cacheCreationPrice'
    ] as const;
    const bands = [
      { minInputTokens: 0, maxInputTokens: 32768, minOutputTokens: 0, maxOutputTokens: null },
      { minInputTokens: 32768, maxInputTokens: null, minOutputTokens: 0, maxOutputTokens: null }
    ];
    const values = (divisor: number) =>
      bands.map((band, i) => ({
        ...band,
        ...Object.fromEntries(keys.map((key, j) => [key, (9 + 12 * i + j) / divisor]))
      }));
    const perMillion = buildModelPriceTiersPayload(values(1), 'cny_1m')!;
    const perThousand = buildModelPriceTiersPayload(values(1000), 'cny_1k');
    expect(perThousand).toEqual(perMillion);
    expect(
      catalogPriceFormValues({
        priceCurrency: perMillion.currency,
        priceTiers: perMillion.priceTiers
      })
    ).toEqual({
      priceUnit: 'cny_1m',
      priceTiers: values(1)
    });
  });

  it('loads current tier fields back into the selected display unit', () => {
    expect(
      catalogPriceFormValues({
        priceCurrency: 'USD',
        inputPriceCurrency: 'USD',
        outputPriceCurrency: 'USD',
        cachePriceCurrency: 'USD',
        inputPricePer1k: 0.01,
        outputPricePer1k: 0.02,
        implicitCacheHitPricePer1k: 0.002,
        explicitCacheReadPricePer1k: 0.003,
        cacheCreationPricePer1k: 0.004,
        reasoningOutputPricePer1k: 0.005,
        imageOutputPricePer1k: 0.006,
        maxOutputTokens: 65_536,
        priceTiers: [
          {
            minInputTokens: 0,
            maxInputTokens: null,
            minOutputTokens: 0,
            maxOutputTokens: null,
            inputPricePer1k: 0.01,
            outputPricePer1k: 0.02,
            implicitCacheHitPricePer1k: 0.002,
            explicitCacheReadPricePer1k: 0.003,
            cacheCreationPricePer1k: 0.004,
            reasoningOutputPricePer1k: 0.005,
            imageOutputPricePer1k: 0.006
          }
        ]
      })
    ).toEqual({
      priceUnit: 'usd_1m',
      priceTiers: [
        {
          minInputTokens: 0,
          maxInputTokens: null,
          minOutputTokens: 0,
          maxOutputTokens: null,
          inputPrice: 10,
          outputPrice: 20,
          implicitCacheHitPrice: 2,
          explicitCacheReadPrice: 3,
          cacheCreationPrice: 4,
          reasoningOutputPrice: 5,
          imageOutputPrice: 6
        }
      ]
    });
  });
});
