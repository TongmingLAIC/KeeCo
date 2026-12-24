import type { AuthorizedFetch } from '@keeco/connections';
import { expect, it, vi } from 'vitest';
import { mailOAuthHooks } from '../oauth.js';

const google = mailOAuthHooks('google-mail');
const microsoft = mailOAuthHooks('microsoft-mail');
const readonly = 'https://www.googleapis.com/auth/gmail.readonly';
const compose = 'https://www.googleapis.com/auth/gmail.compose';
const googleScopes = [readonly, compose];
const msScopes = ['User.Read', 'Mail.ReadWrite'];
const label = 'user@example.org';
const context = {
  signal: new AbortController().signal,
  authMethod: 'oauth-pkce',
  attemptId: 'attempt',
  app: null,
  requestedScopes: googleScopes,
  grantedScopes: googleScopes,
  expiresAt: '2030-01-01T00:00:00.000Z'
};
const renewal = {
  signal: context.signal,
  authMethod: context.authMethod,
  connectionId: 'connection',
  providerAppId: 'app',
  app: { clientId: 'client', clientSecret: null },
  credential: { accessToken: 'previous', refreshToken: 'refresh' },
  grantedScopes: msScopes
};
function response(body: unknown, status = 200) {
  return Object.assign(
    vi.fn<AuthorizedFetch>().mockResolvedValue(Response.json(body, { status })),
    {
      boundOrigins: []
    }
  );
}

it('uses the verified Google subject and rejects unverified or partial consents', async () => {
  const account = { sub: '123', email: label, email_verified: true };
  const fetch = response(account);
  await expect(google.accountInfo!(fetch, context)).resolves.toEqual({ subject: '123', label });
  expect(fetch).toHaveBeenCalledWith(
    'https://openidconnect.googleapis.com/v1/userinfo',
    expect.anything()
  );
  await expect(
    google.accountInfo!(response({ ...account, email_verified: false }), context)
  ).rejects.toThrow();
  for (const scope of googleScopes) {
    await expect(
      google.accountInfo!(fetch, { ...context, grantedScopes: [scope] })
    ).rejects.toThrow();
  }
  expect(fetch).toHaveBeenCalledTimes(1);
});

it('uses Graph id for identity and supports a missing primary mail address', async () => {
  const fetch = response({ id: 'subject', mail: null, userPrincipalName: label });
  const info = {
    ...context,
    requestedScopes: ['offline_access', ...msScopes],
    grantedScopes: msScopes
  };
  await expect(microsoft.accountInfo!(fetch, info)).resolves.toEqual({ subject: 'subject', label });
  expect(fetch).toHaveBeenCalledWith(
    'https://graph.microsoft.com/v1.0/me?$select=id,mail,userPrincipalName',
    expect.anything()
  );
  await expect(microsoft.accountInfo!(response({ mail: label }), info)).rejects.toThrow();
});

it('keeps only OAuth token material, preserves an unrotated Google grant and never expands scopes', async () => {
  const credential = await google.buildCredential!(
    {
      access_token: 'previous',
      refresh_token: 'refresh',
      id_token: 'unused',
      refresh_token_expires_in: 3600
    },
    { ...context, subject: '123', label }
  );
  expect(credential).toEqual({ ...renewal.credential, refreshExpiresAt: expect.any(Number) });
  const fetch = response({
    access_token: 'fresh',
    expires_in: 3600,
    scope: readonly + ' unexpected'
  });
  await expect(
    google.refresh!({
      ...renewal,
      credential,
      fetch,
      grantedScopes: googleScopes,
      app: { clientId: 'client', clientSecret: 'secret' }
    })
  ).resolves.toEqual({
    kind: 'refreshed',
    credential: { ...credential, accessToken: 'fresh' },
    grantedScopes: [readonly],
    expiresAt: expect.any(String)
  });
  const [url, init] = fetch.mock.calls[0]!;
  expect(url).toBe('https://oauth2.googleapis.com/token');
  expect(init?.method).toBe('POST');
  expect(Object.fromEntries(new URLSearchParams(String(init?.body)))).toEqual({
    client_id: 'client',
    client_secret: 'secret',
    refresh_token: 'refresh',
    grant_type: 'refresh_token'
  });
});

it('rotates Microsoft refresh tokens and distinguishes revoked grants from temporary failures', async () => {
  const fetch = response({ access_token: 'fresh', refresh_token: 'rotated', expires_in: 3000 });
  await expect(microsoft.refresh!({ ...renewal, fetch })).resolves.toMatchObject({
    kind: 'refreshed',
    credential: { accessToken: 'fresh', refreshToken: 'rotated' },
    grantedScopes: msScopes
  });
  expect(fetch.mock.calls[0]?.[0]).toBe(
    'https://login.microsoftonline.com/common/oauth2/v2.0/token'
  );
  expect(String(fetch.mock.calls[0]?.[1]?.body)).not.toContain('client_secret');
  await expect(
    microsoft.refresh!({
      ...renewal,
      fetch: response({
        access_token: 'fresh',
        expires_in: 3000,
        scope: 'https://graph.microsoft.com/User.Read https://other.example.org/Mail.ReadWrite'
      })
    })
  ).resolves.toMatchObject({ kind: 'refreshed', grantedScopes: ['User.Read'] });
  await expect(
    microsoft.refresh!({ ...renewal, fetch: response({ error: 'invalid_grant' }, 400) })
  ).resolves.toEqual({ kind: 'expired' });
  await expect(
    microsoft.refresh!({ ...renewal, fetch: response({ error: 'server_error' }, 503) })
  ).rejects.toMatchObject({ retryable: true });
  await expect(
    microsoft.refresh!({
      ...renewal,
      fetch: response({ access_token: 'fresh', token: 'mismatch', expires_in: 3000 })
    })
  ).rejects.toMatchObject({ code: 'token_exchange_invalid' });
});
