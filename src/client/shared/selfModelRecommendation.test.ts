import { expect, it } from 'vitest';
import { recommendedModelConfig, recommendedModelFields } from './selfModelRecommendation';

const moonshot = 'https://api.moonshot.ai/v1';

it('reads a declared model from the bundled table of its preset provider', () => {
  expect(recommendedModelConfig({ baseUrl: moonshot, upstreamModelId: 'kimi-k3' })).toEqual({
    contextLength: 1048576,
    inputModalities: ['text', 'image'],
    modelFeatures: ['tools', 'reasoning']
  });
});

it('lets a live directory outrank the table and speak for models the table lacks', () => {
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
    maxOutputTokens: 32768,
    inputModalities: ['text', 'image'],
    modelFeatures: ['tools', 'reasoning']
  });
  expect(
    recommendedModelConfig({
      baseUrl: 'https://models.example/v1',
      upstreamModelId: 'custom-model',
      discovered: { id: 'custom-model', contextLength: 8000 }
    })
  ).toEqual({ contextLength: 8000 });
});

it('claims nothing about an upstream ID that no source knows', () => {
  expect(recommendedModelConfig({ baseUrl: moonshot, upstreamModelId: 'k3' })).toEqual({});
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
