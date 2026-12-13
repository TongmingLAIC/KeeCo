import { describe, expect, it } from 'vitest';
import { isHostOAuthCallbackUrl } from './hostOAuth';

describe('isHostOAuthCallbackUrl', () => {
  it('accepts only an HTTPS Feishu callback route', () => {
    const feishu = (value: string) => isHostOAuthCallbackUrl('feishu', value);
    expect(feishu('https://platform.example.org/auth/callback?provider=feishu')).toBe(true);
    expect(feishu('https://platform.example.org/auth/callback/feishu')).toBe(true);
    expect(feishu('https://platform.example.org/')).toBe(false);
    expect(feishu('http://platform.example.org/auth/callback?provider=feishu')).toBe(false);
  });
});
