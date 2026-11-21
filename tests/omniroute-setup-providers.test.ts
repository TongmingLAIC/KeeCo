import { describe, expect, it } from 'vitest';
import { matchSetupProvider } from '@keeco/contracts/omniroute/match-setup-provider';
import { omniRouteModelDeclaration } from '@keeco/contracts/omniroute/model-declarations';
import { setupProviders } from '@keeco/contracts/omniroute/setup-providers';

// The pinned OmniRoute registry models Moonshot only through its international
// endpoint, but platform.kimi.com (China) and platform.kimi.ai (international)
// keep independent accounts, balances and API keys: a key from one platform is
// rejected with 401 by the other. KeeCo therefore projects a second picker
// entry so Chinese users do not have to hand-edit the address.
describe('omniroute setup providers', () => {
  it('offers the Moonshot China platform next to the international one', () => {
    const international = setupProviders.find((provider) => provider.id === 'moonshot');
    const china = setupProviders.find((provider) => provider.id === 'moonshot-cn');

    expect(international?.baseUrl).toBe('https://api.moonshot.ai/v1');
    expect(china?.baseUrl).toBe('https://api.moonshot.cn/v1');
    // Same wire protocol and suggested model: only the platform differs.
    expect(china?.protocol).toBe(international?.protocol);
    expect(china?.suggestedModel).toBe(international?.suggestedModel);
  });

  it('matches each platform origin to its own preset', () => {
    expect(matchSetupProvider('https://api.moonshot.cn/v1')?.id).toBe('moonshot-cn');
    expect(matchSetupProvider('https://api.moonshot.cn')?.id).toBe('moonshot-cn');
    expect(matchSetupProvider('https://api.moonshot.ai/v1')?.id).toBe('moonshot');
  });

  it('declares the same model capabilities for the China platform', () => {
    const declaration = omniRouteModelDeclaration('moonshot', 'kimi-k2.6');
    expect(declaration).toBeDefined();
    expect(omniRouteModelDeclaration('moonshot-cn', 'kimi-k2.6')).toEqual(declaration);
  });
});
