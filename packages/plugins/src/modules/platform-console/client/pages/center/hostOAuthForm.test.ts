import { describe, expect, it } from 'vitest';
import type { HostOAuthSettings } from '@keeco/shared/api';
import { buildFeishuOAuthUpdateRequest, getFeishuSetupReadiness } from './hostOAuthForm';

const emptyFeishuSettings: HostOAuthSettings = {
  provider: 'feishu',
  enabled: false,
  hasClientSecret: false,
  hasEventVerificationToken: false,
  hasEventEncryptKey: false,
  messagingEnabled: false
};

describe('buildFeishuOAuthUpdateRequest', () => {
  it('trims credentials and leaves a blank secret out so the stored one is kept', () => {
    expect(
      buildFeishuOAuthUpdateRequest(
        { enabled: true, clientId: ' cli-app ', clientSecret: '  ', redirectUri: ' https://a/ ' },
        { ...emptyFeishuSettings, hasClientSecret: true }
      )
    ).toEqual({
      enabled: true,
      clientId: 'cli-app',
      redirectUri: 'https://a/',
      messagingEnabled: false
    });
  });

  it('sends the stored messaging flag back unchanged and never touches event secrets', () => {
    const body = buildFeishuOAuthUpdateRequest(
      { enabled: false, clientId: 'cli-app', clientSecret: ' app-secret ' },
      { ...emptyFeishuSettings, messagingEnabled: true, hasEventVerificationToken: true }
    );
    expect(body).toEqual({
      enabled: false,
      clientId: 'cli-app',
      clientSecret: 'app-secret',
      redirectUri: '',
      messagingEnabled: true
    });
  });
});

describe('getFeishuSetupReadiness', () => {
  it('accepts a saved secret and requires a valid callback only while login is on', () => {
    const saved = { ...emptyFeishuSettings, hasClientSecret: true };
    expect(getFeishuSetupReadiness({ enabled: false, clientId: 'cli' }, saved)).toEqual({
      credentialsReady: true,
      loginReady: true
    });
    expect(
      getFeishuSetupReadiness({ enabled: true, clientId: 'cli', redirectUri: 'https://a/' }, saved)
        .loginReady
    ).toBe(false);
    expect(
      getFeishuSetupReadiness(
        {
          enabled: true,
          clientId: 'cli',
          redirectUri: 'https://a.example/auth/callback?provider=feishu'
        },
        saved
      ).loginReady
    ).toBe(true);
  });
});
