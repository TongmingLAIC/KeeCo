import { repositoryProtocol } from '@keeco/plugins/composition/repository-protocols';
import { expect, it, vi } from 'vitest';
import { ConnectionsService } from '@keeco/connections';
import {
  createRepositoryHostingConnector,
  scopeRepositoryRequests,
  type RepositoryHostingTransport
} from '@keeco/repository-hosting';
import { InMemoryCredentialStore } from '@keeco/credentials';
import { newEntityId } from '@keeco/ids';
import { registerConnectorRoutes } from '../apps/api/src/connectors.js';
import Fastify from 'fastify';
const token = 'test-token-never-in-output';
const rawRepo = {
  id: 12,
  name: '.github',
  path: '.github',
  full_name: 'org/.github',
  owner: { login: 'org' },
  private: true,
  archived: false,
  default_branch: 'main',
  description: 'source',
  updated_at: '2026-10-21T00:00:00Z',
  html_url: 'https://evil.invalid/steal',
  clone_url: `https://${token}@evil.invalid/repo`,
  access_token: token
};
function fixture(provider: 'github' | 'gitee' = 'github') {
  const get = vi
    .fn<RepositoryHostingTransport['get']>()
    .mockImplementation(async ({ url, token: secret }) => {
      const path = new URL(url).pathname.replace('/api/v5', '');
      if (path === '/user')
        return {
          status: 200,
          json: {
            id: secret === 'other-account-token' ? 2 : 1,
            login: 'owner',
            access_token: secret
          }
        };
      if (path === '/user/repos')
        return {
          status: 200,
          json: [rawRepo],
          headers: { link: '<https://evil.invalid/>; rel="next"' }
        };
      if (path.endsWith('/branches'))
        return {
          status: 200,
          json: [{ name: 'feature/中文', commit: { sha: 'a'.repeat(40) }, protected: true }]
        };
      return { status: 200, json: rawRepo };
    });
  const adapter = createRepositoryHostingConnector(repositoryProtocol(provider), {
    transport: { get }
  });
  const store = new InMemoryCredentialStore();
  const ownerId = newEntityId(),
    otherId = newEntityId();
  const service = new ConnectionsService({
    store,
    resolveAccountId: async (_tenant, user) => (user === 'owner' ? ownerId : otherId)
  });
  const unregister = service.registerAdapter(adapter);
  const connect = () =>
    service.connect({
      tenantId: 'tenant',
      userId: 'owner',
      connectorId: provider,
      visibility: 'personal',
      account: { accessToken: token, operations: ['repositories', 'repository', 'branches'] }
    });
  return { provider, adapter, store, service, connect, get, unregister };
}
for (const provider of ['github', 'gitee'] as const) {
  it(`${provider}: verifies the account, fixes hosts, normalizes repository and branch data without echoing secrets`, async () => {
    const f = fixture(provider);
    const connected = await f.connect();
    expect(connected.accountLabel).toBe(`${provider === 'github' ? 'GitHub' : 'Gitee'} · owner`);
    expect(JSON.stringify(connected)).not.toContain(token);
    const selection = {
      connectorId: provider,
      connectionId: connected.connectionId,
      operations: ['repositories', 'repository', 'branches']
    };
    const page = await f.service.invoke('tenant', 'owner', selection, 'repositories', {
      page: 2,
      perPage: 1
    });
    expect(page).toMatchObject({
      page: 2,
      hasMore: true,
      repositories: [
        {
          externalId: '12',
          fullName: 'org/.github',
          private: true,
          cloneUrl: `https://${provider}.com/org/.github.git`
        }
      ]
    });
    expect(JSON.stringify(page)).not.toContain(token);
    expect(JSON.stringify(page)).not.toContain('evil');
    const url = new URL(f.get.mock.calls.at(-1)![0].url);
    expect(url.origin).toBe(provider === 'github' ? 'https://api.github.com' : 'https://gitee.com');
    expect(url.searchParams.get('page')).toBe('2');
    expect(url.searchParams.has('access_token')).toBe(false);
    const branches = await f.service.invoke('tenant', 'owner', selection, 'branches', {
      owner: 'org',
      repo: '.github'
    });
    expect(branches).toMatchObject({ branches: [{ name: 'feature/中文', protected: true }] });
    await expect(
      f.service.invoke('tenant', 'other', selection, 'repositories', {})
    ).rejects.toMatchObject({ code: 'connector_unauthorized' });
    await f.service.disconnect('tenant', 'owner', connected.connectionId);
    await expect(
      f.service.invoke('tenant', 'owner', selection, 'repositories', {})
    ).rejects.toMatchObject({ code: 'connector_revoked' });
    f.service.close();
  });
}
it('rejects URLs, traversal, unknown operations and malformed provider data before returning fabricated rows', async () => {
  const f = fixture();
  const credential = await f.adapter.personalGrant.connect({ accessToken: token });
  const calls = f.get.mock.calls.length;
  for (const input of [
    { owner: '../secret', repo: 'a' },
    { owner: 'org', repo: 'a', url: 'https://evil.invalid' }
  ])
    await expect(
      f.adapter.personalGrant.invoke('repository', credential, input, {})
    ).rejects.toMatchObject({
      code: 'repository_invalid_input'
    });
  await expect(
    f.adapter.personalGrant.invoke('unsupported-operation', credential, {}, {})
  ).rejects.toMatchObject({
    code: 'repository_invalid_input'
  });
  expect(f.get).toHaveBeenCalledTimes(calls);
  f.get.mockResolvedValue({ status: 200, json: [{ id: 12, name: 'bad' }] });
  await expect(
    f.adapter.personalGrant.invoke('repositories', credential, {}, {})
  ).rejects.toMatchObject({
    code: 'repository_invalid_response'
  });
});
it('updates the same external account without changing its connection or grants and refuses an account swap', async () => {
  const f = fixture();
  const original = await f.connect();
  const updated = await f.service.updateCredential('tenant', 'owner', original.connectionId, {
    accessToken: 'rotated-token'
  });
  expect(updated.connectionId).toBe(original.connectionId);
  expect(updated.grantedOperations).toEqual(original.grantedOperations);
  const selection = {
    connectorId: 'github',
    connectionId: original.connectionId,
    operations: ['repositories']
  };
  await f.service.invoke('tenant', 'owner', selection, 'repositories', {});
  expect(f.get.mock.calls.at(-1)![0].token).toBe('rotated-token');
  await expect(
    f.service.updateCredential('tenant', 'owner', original.connectionId, {
      accessToken: 'other-account-token'
    })
  ).rejects.toMatchObject({ code: 'repository_account_mismatch' });
  await f.service.invoke('tenant', 'owner', selection, 'repositories', {});
  expect(f.get.mock.calls.at(-1)![0].token).toBe('rotated-token');
  await expect(
    f.service.updateCredential('tenant', 'other', original.connectionId, { accessToken: token })
  ).rejects.toMatchObject({ code: 'connector_unauthorized' });
  await f.service.disconnect('tenant', 'owner', original.connectionId);
  await expect(
    f.service.updateCredential('tenant', 'owner', original.connectionId, { accessToken: token })
  ).rejects.toMatchObject({ code: 'connector_revoked' });
});
it('sanitizes provider failures, expires invalid tokens, and aborts calls when the plugin unloads', async () => {
  const f = fixture();
  const connection = await f.connect();
  const selection = {
    connectorId: 'github',
    connectionId: connection.connectionId,
    operations: ['repositories']
  };
  for (const [status, code] of [
    [403, 'repository_access_denied'],
    [404, 'repository_not_found'],
    [302, 'repository_redirect_refused'],
    [429, 'repository_rate_limited'],
    [503, 'repository_unavailable']
  ] as const) {
    f.get.mockResolvedValue({ status, json: { message: token } });
    await expect(
      f.service.invoke('tenant', 'owner', selection, 'repositories', {})
    ).rejects.toMatchObject({ code });
  }
  f.get.mockResolvedValue({ status: 401, json: { message: token } });
  await expect(
    f.service.invoke('tenant', 'owner', selection, 'repositories', {})
  ).rejects.toMatchObject({ code: 'connector_expired' });
  expect((await f.service.list('tenant', 'owner'))[0]?.status).toBe('expired');
  f.get.mockResolvedValue({ status: 200, json: { id: 1, login: 'owner' } });
  await f.service.updateCredential('tenant', 'owner', connection.connectionId, {
    accessToken: 'new-valid-token'
  });
  let signal: AbortSignal | undefined;
  f.get.mockImplementation((request) => {
    signal = request.signal;
    return new Promise(() => {});
  });
  const result = f.service.invoke('tenant', 'owner', selection, 'repositories', {});
  const rejected = expect(result).rejects.toMatchObject({ code: 'connector_canceled' });
  await vi.waitFor(() => expect(signal).toBeDefined());
  f.unregister();
  await rejected;
  expect(signal!.aborted).toBe(true);
});
it('authenticates repository routes, preserves connection scope, and maps token errors without logging the user out', async () => {
  const f = fixture();
  const app = Fastify();
  registerConnectorRoutes(app, {
    connections: f.service,
    resolveActor: (request) =>
      request.headers.authorization
        ? {
            tenantId: 'tenant',
            userId: request.headers.authorization === 'owner' ? 'owner' : 'other'
          }
        : null
  });
  try {
    expect((await app.inject({ url: '/api/v1/repositories' })).statusCode).toBe(401);
    const created = await app.inject({
      method: 'POST',
      url: '/api/v1/connections',
      headers: { authorization: 'owner' },
      payload: {
        connectorId: 'github',
        account: { accessToken: token, operations: ['repositories'] }
      }
    });
    expect(created.statusCode, created.body).toBe(201);
    const id = created.json().connection.connectionId;
    const query = `provider=github&connectionId=${id}`;
    const get = (path: string, user = 'owner') =>
      app.inject({ url: path, headers: { authorization: user } });
    expect((await get('/api/v1/repositories?' + query, 'other')).statusCode).toBe(403);
    expect((await get('/api/v1/repositories?' + query)).statusCode).toBe(200);
    expect(
      (await get('/api/v1/repositories/branches?' + query + '&owner=org&repo=app')).statusCode
    ).toBe(403);
    expect(
      (await get('/api/v1/repositories?' + query + '&url=https://evil.invalid')).statusCode
    ).toBe(400);
    f.get.mockResolvedValue({ status: 401, json: { message: token } });
    const failed = await app.inject({
      method: 'POST',
      url: '/api/v1/connections',
      headers: { authorization: 'owner' },
      payload: { connectorId: 'github', account: { accessToken: token } }
    });
    expect(failed.statusCode).toBe(409);
    expect(failed.body).not.toContain(token);
  } finally {
    await app.close();
    f.service.close();
  }
});

it('opens Gitee organization branches using the listed namespace even when the owner login differs', async () => {
  const f = fixture('gitee');
  try {
    const connection = await f.connect();
    const selection = {
      connectorId: 'gitee',
      connectionId: connection.connectionId,
      operations: ['repositories', 'branches']
    };
    f.get.mockResolvedValueOnce({
      status: 200,
      json: [
        {
          ...rawRepo,
          owner: { login: 'maintainer' },
          namespace: { path: 'team' },
          full_name: 'team/.github'
        }
      ]
    });
    const listed = await f.service.invoke('tenant', 'owner', selection, 'repositories', {});
    expect(listed).toMatchObject({
      repositories: [
        {
          owner: 'team',
          name: '.github',
          fullName: 'team/.github',
          webUrl: 'https://gitee.com/team/.github'
        }
      ]
    });
    const [repo] = (listed as { repositories: { owner: string; name: string }[] }).repositories;
    await f.service.invoke('tenant', 'owner', selection, 'branches', {
      owner: repo!.owner,
      repo: repo!.name
    });
    expect(new URL(f.get.mock.calls.at(-1)![0].url).pathname).toBe(
      '/api/v5/repos/team/.github/branches'
    );
  } finally {
    f.service.close();
  }
});

it('blocks path traversal, encoded dot segments, and malformed percent-encoding in scopeRepositoryRequests', async () => {
  const protocol = repositoryProtocol('github');
  const get = vi.fn(async (path: string) => {
    if (path === '/repos/org/allowed') {
      return {
        json: {
          ...rawRepo,
          id: 42,
          name: 'allowed',
          path: 'allowed',
          full_name: 'org/allowed',
          owner: { login: 'org' },
          html_url: 'https://github.com/org/allowed',
          clone_url: 'https://github.com/org/allowed.git'
        }
      };
    }
    return { json: { leaked: path } };
  });
  const scoped = scopeRepositoryRequests(
    protocol,
    {
      kind: 'gitee-selection',
      repositories: [{ externalId: '42', owner: 'org', name: 'allowed' }]
    },
    get
  );

  for (const unsafePath of [
    '/repos/org/allowed/../secret/pulls',
    '/repos/org/allowed/../../user/repos',
    '/repos/org/allowed/%2e%2e/secret/pulls',
    '/repos/org/allowed/%2e/pulls',
    '/repos/org/allowed/branches\\..\\secret',
    '/repos/org/allowed/branches/..%2Fsecret',
    '/repos/org/allowed/pulls#fragment'
  ]) {
    await expect(scoped(unsafePath)).rejects.toMatchObject({ code: 'repository_access_denied' });
  }
  expect(get).not.toHaveBeenCalled();

  const ghScoped = scopeRepositoryRequests(protocol, { kind: 'github-app' }, get);
  await expect(ghScoped('/repos/%E0%A4%A/allowed/pulls')).rejects.toMatchObject({
    code: 'repository_access_denied'
  });

  await expect(scoped('/repos/org/allowed/pulls?state=open')).resolves.toEqual({
    json: { leaked: '/repos/org/allowed/pulls?state=open' }
  });
  await expect(scoped('/repos/org/allowed/branches/feature%2Ffoo')).resolves.toEqual({
    json: { leaked: '/repos/org/allowed/branches/feature%2Ffoo' }
  });
});
