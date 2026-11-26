import { describe, expect, it } from 'vitest';
import { readComposerLaunchOptions } from './composerLaunchOptions';

describe('desktop composer launch options', () => {
  it('retains explicit preferences and finite model parameters', () => {
    expect(
      readComposerLaunchOptions({
        composerOptions: {
          permission: 'always_ask',
          modelId: 'model-1',
          thinking: 'high',
          speed: 'stable',
          capabilityMode: 'manual',
          modelParameters: { temperature: 0.6, reasoning: 'high', streaming: true }
        }
      })
    ).toMatchObject({
      permission: 'always_ask',
      modelId: 'model-1',
      thinking: 'high',
      speed: 'stable',
      capabilityMode: 'manual',
      modelParameters: { temperature: 0.6, reasoning: 'high', streaming: true }
    });
  });
  it('rejects malformed history state and never interprets an unknown permission as full access', () => {
    expect(readComposerLaunchOptions(null)).toBeUndefined();
    expect(readComposerLaunchOptions({ composerOptions: [] })).toBeUndefined();
    expect(
      readComposerLaunchOptions({
        composerOptions: {
          permission: 'unexpected',
          modelParameters: { invalid: Infinity, nested: {}, valid: 1 },
          runtimeMode: { id: 'unversioned-mode' }
        }
      })
    ).toMatchObject({
      // An unknown permission falls back to the task default, never to full access.
      permission: 'on_risk',
      modelParameters: { valid: 1 },
      capabilityMode: 'auto'
    });
    expect(
      readComposerLaunchOptions({ composerOptions: { runtimeMode: { id: 'unversioned-mode' } } })
        ?.runtimeMode
    ).toBeUndefined();
  });
});
