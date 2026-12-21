import { afterEach, expect, it, vi } from 'vitest';
import { phoneAuthorizationUrl } from './FeishuPhoneAuthorization';

afterEach(() => vi.unstubAllGlobals());

const verify = 'https://accounts.feishu.cn/oauth/v1/device/verify';
it.each([
  'javascript:alert(1)',
  verify.replace('cn/', 'cn.evil.example/'),
  verify.replace('https://', 'https://user@'),
  verify + '#token',
  verify + '?user_code=a&user_code=b',
  verify + '?device_code=secret',
  verify + '?user_code=a%26token%3Db',
  verify + '?access_token=secret',
  verify + '?redirect_uri=https://example.com',
  'https://open.feishu.cn/page/cli'
])('never hands an unexpected challenge to the app or QR renderer (%s)', (url) => {
  expect(phoneAuthorizationUrl(url, true)).toBeNull();
  expect(phoneAuthorizationUrl(url, false)).toBeNull();
});
it('preserves provider verification URLs without injecting a device code', () => {
  expect(phoneAuthorizationUrl(verify, false)).toBe(verify);
  expect(new URL(phoneAuthorizationUrl(verify, true)!).searchParams.get('url')).toBe(verify);
});
it('only hands off standard OAuth with the same secure callback on the same device', () => {
  const origin = 'https://keeco.example';
  vi.stubGlobal('window', { location: new URL(origin) });
  const url = new URL('https://accounts.feishu.cn/open-apis/authen/v1/authorize');
  url.search = new URLSearchParams({
    response_type: 'code',
    client_id: 'cli_test',
    state: 'one-use',
    redirect_uri: origin + '/api/v1/connections/oauth/callback',
    scope: 'calendar:calendar:read offline_access',
    code_challenge: 'challenge',
    code_challenge_method: 'S256'
  }).toString();
  expect(phoneAuthorizationUrl(url.href, false)).toBeNull();
  expect(new URL(phoneAuthorizationUrl(url.href, true)!).searchParams.get('url')).toBe(url.href);
  url.searchParams.append('redirect_uri', 'https://example.com');
  expect(phoneAuthorizationUrl(url.href, true)).toBeNull();
  url.searchParams.set('redirect_uri', 'https://example.com');
  expect(phoneAuthorizationUrl(url.href, true)).toBeNull();
});
