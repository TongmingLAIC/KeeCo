import { expect, it } from 'vitest';
import { recommendedModelConfig, recommendedModelFields } from './selfModelRecommendation';

const moonshot = 'https://api.moonshot.ai/v1';

it('does not invent context or capabilities a provider directory omitted', () => {
  expect(recommendedModelConfig({ baseUrl: moonshot, upstreamModelId: 'kimi-k3' })).toEqual({});
  expect(recommendedModelConfig({ baseUrl: moonshot, upstreamModelId: 'k3' })).toEqual({});
});

it('keeps only the name and capacity the live directory reported', () => {
  expect(
    recommendedModelConfig({
      baseUrl: moonshot,
      upstreamModelId: 'kimi-k3',
      discovered: {
        id: 'kimi-k3',
        displayName: 'Kimi K3',
        contextLength: 200000,
        maxOutputTokens: 32768
      }
    })
  ).toEqual({
    displayName: 'Kimi K3',
    contextLength: 200000,
    maxOutputTokens: 32768
  });
  expect(
    recommendedModelConfig({
      baseUrl: 'https://models.example/v1',
      upstreamModelId: 'custom-model',
      discovered: { id: 'custom-model', contextLength: 8000 }
    })
  ).toEqual({ contextLength: 8000 });
});

it('stores a declaration only where a source made one', () => {
  expect(recommendedModelFields({}, 'openai.chat')).toEqual({ modelFeatures: [] });
  expect(
    recommendedModelFields(
      { contextLength: 1000, inputModalities: ['text', 'image'] },
      'anthropic.messages',
      { inputModalities: ['text'] }
    )
  ).toEqual({
    modelFeatures: [],
    contextLength: 1000,
    protocolCapabilities: { 'anthropic.messages': { inputModalities: ['text'] } }
  });
});
