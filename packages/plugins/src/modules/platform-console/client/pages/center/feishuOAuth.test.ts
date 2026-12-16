import { describe, expect, it } from 'vitest';
import { isHostOAuthCallbackUrl } from './hostOAuth';

describe('isHostOAuthCallbackUrl', () => {
  it('accepts only an HTTPS Feishu callback route', () => {
    const feishu = (value: string) => isHostOAuthCallbackUrl('feishu', value);
    expect(feishu('https://platform.example.org/auth/callback?provider=feishu')).toBe(true);
    expect(feishu('https://platform.example.org/auth/callback/feishu')).toBe(true);
    expect(feishu('https://platform.example.org/auth/processing?provider=feishu')).toBe(true);
    expect(feishu('https://platform.example.org/')).toBe(false);
    for (const query of ['state=static', 'code=123', 'authCode=123', 'provider=wecom']) {
      expect(feishu(`https://platform.example.org/auth/callback/feishu?${query}`)).toBe(false);
    }
    expect(
      isHostOAuthCallbackUrl(
        'feishu',
        'https://other.example.org/auth/callback/feishu',
        'platform.example.org'
      )
    ).toBe(false);
    expect(feishu('https://user@platform.example.org/auth/callback/feishu')).toBe(false);
    expect(feishu('https://platform.example.org/auth/callback/feishu#fragment')).toBe(false);
    expect(feishu('http://platform.example.org/auth/callback?provider=feishu')).toBe(false);
  });
});
