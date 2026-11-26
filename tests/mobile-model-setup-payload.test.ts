import { describe, expect, it } from 'vitest';
import { validateMobileNativeOperationPayload as validate } from '@keeco/contracts/mobile-native-bridge';

describe('mobile model setup transport boundaries', () => {
  it('accepts an absent default and an explicit candidate without accepting caller identity', () => {
    expect(validate('model.check', null).ok).toBe(true);
    expect(validate('model.check', {}).ok).toBe(true);
    expect(validate('model.check', { modelId: 'connected/resource' }).ok).toBe(true);
    for (const payload of [
      { modelId: '' },
      { modelId: ' ' },
      { modelId: null },
      { accountId: 'other' }
    ]) {
      expect(validate('model.check', payload).ok).toBe(false);
    }
  });
  it('accepts a provider alias within the connection payload bounds', () => {
    expect(validate('model.provider.save', { providerId: 'provider', alias: '备用账号' }).ok).toBe(
      true
    );
    expect(validate('model.provider.save', { providerId: 'provider', alias: ' ' }).ok).toBe(false);
    expect(
      validate('model.provider.save', { providerId: 'provider', alias: 'a'.repeat(257) }).ok
    ).toBe(false);
  });
  it('preserves discovery and retry fields, refusing unknown protocol and scope fields', () => {
    expect(
      validate('model.provider.discover', {
        providerId: 'provider',
        protocol: 'anthropic.messages'
      }).ok
    ).toBe(true);
    expect(
      validate('model.provider.discover', { providerId: 'provider', apiKey: 'hidden' }).ok
    ).toBe(false);
    const model = {
      id: 'saved-model',
      providerId: 'provider',
      modelId: 'alias',
      upstreamModelId: 'actual-model',
      protocol: 'anthropic.messages'
    };
    for (const protocol of [
      'openai.chat',
      'openai.responses',
      'anthropic.messages',
      'gemini.generate_content'
    ]) {
      expect(validate('model.model.save', { ...model, protocol }).ok).toBe(true);
      expect(validate('model.provider.discover', { providerId: 'provider', protocol }).ok).toBe(
        true
      );
    }
    expect(
      validate('model.provider.discover', { providerId: 'provider', protocol: 'unknown' }).ok
    ).toBe(false);
    expect(validate('model.model.save', { ...model, protocol: 'unknown' }).ok).toBe(false);
    expect(validate('model.model.save', { ...model, userId: 'other' }).ok).toBe(false);
  });
});
