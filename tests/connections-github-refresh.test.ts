import { expect, it, vi } from 'vitest';
import { githubProviderDefinition } from '../packages/plugins/src/modules/github/provider.js';
import type { AuthorizedFetch } from '@keeco/connections';

function fetchOf(response: Response) {
  return Object.assign(
    vi.fn(async () => response),
    { boundOrigins: ['https://github.com'] }
  ) as AuthorizedFetch & ReturnType<typeof vi.fn>;
}
const credential = {
  provider: 'github',
  token: 'old',
  refreshToken: 'refresh-old',
  externalAccountId: '123',
  login: 'octocat'
};
const app = { clientId: 'client', clientSecret: 'secret' };
const refreshContext = {
  signal: new AbortController().signal,
  authMethod: 'oauth-pkce',
  connectionId: 'connection',
  providerAppId: 'app'
};

it('preserves OAuth refresh material when normalizing a GitHub authorization', async () => {
  const result = await githubProviderDefinition().hooks.buildCredential!(
    { access_token: 'access', refresh_token: 'refresh', refresh_token_expires_in: 600 },
    {
      subject: '123',
      label: 'octocat',
      app,
      authMethod: 'oauth-pkce',
      grantedScopes: [],
      expiresAt: null,
      signal: new AbortController().signal
    }
  );
  expect(result).toMatchObject({ token: 'access', refreshToken: 'refresh' });
  expect(result['refreshExpiresAt']).toBeGreaterThan(Date.now());
});

it('rotates GitHub tokens through authorized fetch and preserves the external identity', async () => {
  const fetch = fetchOf(
    new Response(
      JSON.stringify({
        access_token: 'new',
        refresh_token: 'rotated',
        expires_in: 3600,
        refresh_token_expires_in: 7200,
        scope: 'repo read:user'
      })
    )
  );
  const result = await githubProviderDefinition().hooks.refresh!({
    ...refreshContext,
    credential,
    app,
    grantedScopes: ['repo'],
    fetch
  });
  expect(result).toMatchObject({
    kind: 'refreshed',
    credential: { ...credential, token: 'new', refreshToken: 'rotated' },
    grantedScopes: ['repo', 'read:user']
  });
  expect(fetch).toHaveBeenCalledOnce();
  const [url, init] = fetch.mock.calls[0]!;
  expect(url).toBe('https://github.com/login/oauth/access_token');
  expect(new URLSearchParams(init.body as string).get('client_secret')).toBe('secret');
  expect(new URLSearchParams(init.body as string).get('refresh_token')).toBe('refresh-old');
});

it('does not refresh PATs or replay an invalid refresh grant', async () => {
  const fetch = fetchOf(
    new Response(JSON.stringify({ error: 'bad_refresh_token' }), { status: 400 })
  );
  const hook = githubProviderDefinition().hooks.refresh!;
  expect(
    await hook({ ...refreshContext, credential: { token: 'pat' }, app, grantedScopes: [], fetch })
  ).toEqual({
    kind: 'unavailable'
  });
  expect(fetch).not.toHaveBeenCalled();
  expect(await hook({ ...refreshContext, credential, app, grantedScopes: [], fetch })).toEqual({
    kind: 'expired'
  });
});

it('rejects a lifetime that cannot be represented as a timestamp', async () => {
  const fetch = fetchOf(
    new Response(
      JSON.stringify({
        access_token: 'new',
        refresh_token: 'rotated',
        expires_in: 1e20,
        refresh_token_expires_in: 7200
      })
    )
  );
  await expect(
    githubProviderDefinition().hooks.refresh!({
      ...refreshContext,
      credential,
      app,
      grantedScopes: [],
      fetch
    })
  ).rejects.toThrow('GitHub token refresh unavailable');
  const overflowRefreshFetch = fetchOf(
    new Response(
      JSON.stringify({
        access_token: 'new',
        refresh_token: 'rotated',
        expires_in: 3600,
        refresh_token_expires_in: 1e20
      })
    )
  );
  await expect(
    githubProviderDefinition().hooks.refresh!({
      ...refreshContext,
      credential,
      app,
      grantedScopes: [],
      fetch: overflowRefreshFetch
    })
  ).rejects.toThrow('GitHub token refresh unavailable');
});

it('does not convert provider outages into expired grants', async () => {
  const fetch = fetchOf(new Response('secret response must not escape', { status: 503 }));
  await expect(
    githubProviderDefinition().hooks.refresh!({
      ...refreshContext,
      credential,
      app,
      grantedScopes: [],
      fetch
    })
  ).rejects.toThrow('GitHub token refresh unavailable');
});
