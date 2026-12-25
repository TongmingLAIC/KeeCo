import { repositoryProtocol } from '@keeco/plugins/composition/repository-protocols';
import { PluginUnavailableError } from '@keeco/plugins/composition/libraries/unavailable';
import { afterEach, expect, it, vi } from 'vitest';
import Fastify from 'fastify';
import { createHash } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { Context } from '@keeco/cordis';
import type { Decision, Principal } from '@keeco/contracts';
import {
  ConnectorInvokeError,
  ConnectionsHost,
  EgressService,
  openSqliteConnectionCoreStore,
  personalHostFacts,
  type ConnectionsNewModelOptions
} from '@keeco/connections';
import { createGithubProviderPlugin } from '../packages/plugins/src/modules/github/provider.js';
import { createGiteeProviderPlugin } from '../packages/plugins/src/modules/gitee/provider.js';
import { MobileSqliteDriver } from '../apps/mobile/host/sqlite-driver.js';
import { NodeSqliteBinding } from './helpers/mobile-sqlite-binding.js';
import {
  createRepositoryHostingConnector,
  type RepositoryOAuthTokens
} from '@keeco/repository-hosting';
import { InMemoryCredentialStore } from '@keeco/credentials';
import { newEntityId } from '@keeco/ids';
import {
  registerRepositoryAuthorization,
  loadRepositoryOAuthFile
} from '../apps/api/src/repository-authorization.js';
import { mkdtemp, writeFile, rm, chmod } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

it('loads product authorization only from a private startup credential file', async () => {
  expect(loadRepositoryOAuthFile(null)).toEqual({});
  const directory = await mkdtemp(join(tmpdir(), 'keeco-repository-oauth-'));
  const file = join(directory, 'credential.json');
  try {
    const config = {
      github: {
        clientId: 'test-client',
        clientSecret: 'test-secret',
        redirectUri: 'https://example.test/integrations/connections/github/callback'
      }
    };
    await writeFile(file, JSON.stringify(config), { mode: 0o600 });
    expect(loadRepositoryOAuthFile(file)).toEqual(config);
    await chmod(file, 0o644);
    expect(() => loadRepositoryOAuthFile(file)).toThrow('credentials unavailable');
    await chmod(file, 0o600);
    await writeFile(file, '{bad');
    expect(() => loadRepositoryOAuthFile(file)).toThrow('credentials unavailable');
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

const cleanup: (() => Promise<unknown>)[] = [];
afterEach(async () => {
  for (const close of cleanup.splice(0)) await close();
  vi.unstubAllGlobals();
});
async function fixture({
  configured = true,
  realExchange = false,
  localOwner = false,
  githubApp = false,
  hostOptions,
  legacyProvider
}: {
  configured?: boolean;
  realExchange?: boolean;
  localOwner?: boolean;
  githubApp?: boolean;
  hostOptions?: ConnectionsNewModelOptions;
  legacyProvider?: 'github' | 'gitee';
} = {}) {
  const tenantId = newEntityId(),
    other = newEntityId();
  let owner = newEntityId();
  const context = new Context();
  cleanup.push(() => context.fiber.dispose());
  const host = new ConnectionsHost(context, {
    ...hostOptions,
    egress: new EgressService(context),
    store: new InMemoryCredentialStore(),
    [localOwner ? 'resolveOwnerId' : 'resolveAccountId']: async (_tenant: string, user: string) =>
      user === 'owner' ? owner : other
  });
  const connections = host.service;
  let installed = false;
  const repo = (id: number, name: string) => ({
    id,
    name,
    private: true,
    owner: { login: 'owner' },
    default_branch: 'main'
  });
  const rows = [repo(11, 'selected'), repo(22, 'other')];
  const get = vi.fn(async ({ token, url }: { token: string; url: string }) => {
    const path = new URL(url).pathname.replace(/^\/api\/v5/, '');
    if (path === '/user/repos') return { status: 200, json: rows };
    if (path === '/user/installations')
      return {
        status: 200,
        json: { installations: installed ? [{ id: 9, account: { login: 'owner' } }] : [] }
      };
    if (path === '/user/installations/9/repositories')
      return { status: 200, json: { repositories: [rows[0]] } };
    if (path.startsWith('/repos/owner/')) {
      const row = rows.find((repo) => path.endsWith('/' + repo.name));
      return row ? { status: 200, json: row } : { status: 404 };
    }
    return {
      status: 200,
      json: {
        id: token === 'other-account-token' ? 2 : 1,
        login: token === 'other-account-token' ? 'other' : 'owner'
      }
    };
  });
  const transport = { get };
  const configs = configured
    ? {
        github: {
          clientId: 'keeco-github',
          clientSecret: 'server-only-secret',
          redirectUri: 'https://app.example.test/integrations/connections/github/callback',
          ...(githubApp && { githubAppSlug: 'keeco-test-app' })
        },
        gitee: {
          clientId: 'keeco-gitee',
          clientSecret: 'server-only-secret',
          redirectUri: 'https://app.example.test/integrations/connections/gitee/callback'
        }
      }
    : {};
  let legacyConnection;
  if (legacyProvider) {
    const unregister = connections.registerAdapter(
      createRepositoryHostingConnector(repositoryProtocol(legacyProvider), { transport })
    );
    legacyConnection = await connections.connect({
      tenantId,
      userId: 'owner',
      connectorId: legacyProvider,
      visibility: 'personal',
      account: { accessToken: 'isolated-provider-token', operations: ['repositories'] }
    });
    unregister();
  }
  for (const provider of ['github', 'gitee'] as const) {
    const oauth = configs[provider];
    const create = provider === 'github' ? createGithubProviderPlugin : createGiteeProviderPlugin;
    await context.plugin(create({ transport, ...(oauth && { oauth }) }));
  }
  let clock = Date.now();
  const exchange = vi.fn(
    async (): Promise<string | RepositoryOAuthTokens> => 'isolated-provider-token'
  );
  const prepareConnection = vi.fn(async () => {});
  const app = Fastify();
  registerRepositoryAuthorization(
    app,
    connections,
    (request) =>
      request.headers['x-actor'] ? { tenantId, userId: String(request.headers['x-actor']) } : null,
    {
      configs,
      prepareConnection,
      hosting: { github: { transport }, gitee: { transport } },
      ...(realExchange ? {} : { exchange }),
      now: () => clock
    }
  );
  await app.ready();
  cleanup.push(() => app.close());
  const ids = new Map<string, string>();
  const command = async (
    provider: string,
    body: {
      action: string;
      attemptId?: string;
      connectionId?: string;
      page?: number;
      repositoryIds?: string[];
    },
    actor = 'owner',
    origin = 'http://localhost'
  ) => {
    const response = await app.inject({
      method: 'POST',
      url: `/api/v1/connectors/${provider}/authorization`,
      headers: { 'x-actor': actor, origin, host: 'localhost' },
      payload: {
        ...(body.action !== 'start' && ids.get(`${actor}:${provider}`)
          ? { attemptId: ids.get(`${actor}:${provider}`) }
          : {}),
        ...body
      }
    });
    if (body.action === 'start' && response.statusCode === 200)
      ids.set(`${actor}:${provider}`, response.json().attemptId);
    return response;
  };
  const status = async (provider: string, actor = 'owner') =>
    (
      await app.inject({
        url: `/api/v1/connectors/${provider}/authorization`,
        headers: { 'x-actor': actor }
      })
    ).json();
  const callback = (provider: string, url: string, suffix = 'code=test-code') =>
    app.inject({
      url: `/integrations/connections/${provider}/callback?state=${new URL(url).searchParams.get('state')}&${suffix}`
    });
  return {
    app,
    connections,
    invocation: host.invocation,
    legacyConnection,
    tenantId,
    command,
    status,
    callback,
    exchange,
    prepareConnection,
    get,
    install: () => {
      installed = true;
    },
    repositories: rows,
    changeOwner: () => {
      owner = newEntityId();
    },
    advance: () => {
      clock += 11 * 60_000;
    }
  };
}
it.each(['github', 'gitee'] as const)(
  '%s exchanges consent then saves only through the original authenticated app',
  async (provider) => {
    const f = await fixture();
    const started = await f.command(provider, { action: 'start' });
    expect(started.statusCode).toBe(200);
    expect(f.prepareConnection).toHaveBeenCalledExactlyOnceWith(
      expect.anything(),
      { tenantId: f.tenantId, userId: 'owner' },
      provider
    );
    const url = started.json().authorizeUrl;
    expect(new URL(url).origin).toBe(
      provider === 'github' ? 'https://github.com' : 'https://gitee.com'
    );
    expect(url).not.toContain('server-only-secret');
    if (provider === 'github')
      expect(new URL(url).searchParams.get('code_challenge_method')).toBe('S256');
    const reply = await f.callback(provider, url);
    expect(reply.statusCode).toBe(200);
    expect(reply.body).toContain(
      provider === 'gitee' ? '选择允许访问的 Gitee 仓库' : 'KeeCo 会自动完成连接'
    );
    expect(reply.body).not.toContain(new URL(url).searchParams.get('state'));
    expect(reply.body).not.toContain('test-code');
    expect(reply.body).not.toContain('isolated-provider-token');
    expect(reply.body).toContain('history.replaceState');
    const csp = reply.headers['content-security-policy'];
    expect(csp).not.toContain('unsafe-inline');
    for (const tag of ['script', 'style']) {
      const source = reply.body.split(`<${tag}>`)[1]!.split(`</${tag}>`)[0]!;
      expect(csp).toContain(
        `${tag}-src 'sha256-${createHash('sha256').update(source).digest('base64')}'`
      );
    }
    expect((await f.status(provider)).phase).toBe(provider === 'gitee' ? 'selection' : 'ready');
    expect(await f.connections.listServices(f.tenantId, 'owner')).toHaveLength(0);
    expect((await f.command(provider, { action: 'complete' }, 'other')).statusCode).toBe(409);
    if (provider === 'gitee')
      expect((await f.command(provider, { action: 'repository-page', page: 1 })).statusCode).toBe(
        200
      );
    const completed = await f.command(provider, {
      action: 'complete',
      ...(provider === 'gitee' && { repositoryIds: ['11'] })
    });
    expect(completed.statusCode).toBe(200);
    expect(completed.json().connection).toMatchObject({
      connectorId: provider,
      authorizationMethod: 'oauth',
      accountLabel: `${provider === 'github' ? 'GitHub' : 'Gitee'} · owner`,
      grantedOperations: ['repositories', 'repository', 'branches']
    });
    expect(completed.body).not.toContain('isolated-provider-token');
    expect((await f.callback(provider, url)).statusCode).toBe(400);
    expect(f.exchange).toHaveBeenCalledTimes(1);
    expect((await f.command(provider, { action: 'complete' })).json()).toEqual(completed.json());
    expect(await f.connections.listServices(f.tenantId, 'owner')).toHaveLength(1);
    expect(f.prepareConnection).toHaveBeenCalledOnce();
  }
);
it('completes desktop repository consent against the local owner that started the attempt', async () => {
  const f = await fixture({ localOwner: true });
  const started = await f.command('github', { action: 'start' });
  expect((await f.callback('github', started.json().authorizeUrl)).statusCode).toBe(200);
  const completed = await f.command('github', { action: 'complete' });
  expect(completed.statusCode).toBe(200);
  const subject = await f.connections.authorizationOwner(f.tenantId, 'owner');
  expect(subject.ownerId).toBeTruthy();
  expect(completed.json().connection).toMatchObject(subject);
  f.changeOwner();
  expect(await f.status('github')).toMatchObject({ phase: 'idle' });
  expect((await f.command('github', { action: 'complete' })).statusCode).toBe(409);
});
it('rejects missing app registration, cross-origin starts and anonymous actors', async () => {
  const f = await fixture({ configured: false });
  expect((await f.status('github')).available).toBe(false);
  expect((await f.command('github', { action: 'start' })).statusCode).toBe(503);
  expect(
    (await f.command('github', { action: 'start' }, 'owner', 'https://evil.example')).statusCode
  ).toBe(403);
  expect((await f.app.inject({ url: '/api/v1/connectors/github/authorization' })).statusCode).toBe(
    401
  );
  expect(f.prepareConnection).not.toHaveBeenCalled();
});
it('binds callback state to provider and rejects expired, cancelled and denied consent', async () => {
  const f = await fixture();
  let url = (await f.command('github', { action: 'start' })).json().authorizeUrl;
  expect((await f.callback('gitee', url)).statusCode).toBe(400);
  const denied = await f.callback(
    'github',
    url,
    'error=access_denied&error_description=private-message'
  );
  expect(denied.statusCode).toBe(400);
  expect(denied.body).toContain('GitHub 授权已取消');
  expect(denied.body).not.toContain('private-message');
  expect((await f.status('github')).phase).toBe('failed');
  url = (await f.command('github', { action: 'start' })).json().authorizeUrl;
  await f.command('github', { action: 'cancel' });
  expect((await f.callback('github', url)).statusCode).toBe(400);
  url = (await f.command('github', { action: 'start' })).json().authorizeUrl;
  f.advance();
  const expired = await f.callback('github', url);
  expect(expired.statusCode).toBe(400);
  expect(expired.body).toContain('GitHub 授权链接已失效');
  expect(f.exchange).not.toHaveBeenCalled();
});
it('does not save a token returned after cancellation', async () => {
  const f = await fixture();
  let release!: (token: string) => void;
  f.exchange.mockImplementation(
    () =>
      new Promise((resolve) => {
        release = resolve;
      })
  );
  const url = (await f.command('github', { action: 'start' })).json().authorizeUrl;
  const callback = f.callback('github', url);
  await vi.waitFor(() => expect(f.exchange).toHaveBeenCalled());
  await f.command('github', { action: 'cancel' });
  release('isolated-provider-token');
  expect((await callback).statusCode).toBe(400);
  expect((await f.status('github')).phase).toBe('idle');
  expect(await f.connections.listServices(f.tenantId, 'owner')).toHaveLength(0);
});
it.each(['github', 'gitee'] as const)(
  '%s upgrades an existing token connection through OAuth without changing its identity or grants',
  async (provider) => {
    const f = await fixture({ legacyProvider: provider });
    const existing = f.legacyConnection!;
    expect(existing.authorizationMethod).toBe('access-token');
    const complete = {
      action: 'complete',
      ...(provider === 'gitee' && { repositoryIds: ['11'] })
    };
    await expect(
      f.connections.updateCredential(f.tenantId, 'owner', existing.connectionId, {
        accessToken: 'isolated-provider-token'
      })
    ).rejects.toMatchObject({ code: 'repository_access_denied' });
    let url = (
      await f.command(provider, { action: 'start', connectionId: existing.connectionId })
    ).json().authorizeUrl;
    f.exchange.mockResolvedValueOnce('other-account-token');
    await f.callback(provider, url);
    if (provider === 'gitee') await f.command(provider, { action: 'repository-page', page: 1 });
    expect((await f.command(provider, complete)).statusCode).toBe(400);
    expect((await f.connections.listServices(f.tenantId, 'owner'))[0]).toEqual(existing);
    url = (
      await f.command(provider, { action: 'start', connectionId: existing.connectionId })
    ).json().authorizeUrl;
    await f.callback(provider, url);
    if (provider === 'gitee') await f.command(provider, { action: 'repository-page', page: 1 });
    const completed = (await f.command(provider, complete)).json().connection;
    expect(completed.authorizationMethod).toBe('oauth');
    expect(completed.connectionId).toBe(existing.connectionId);
    expect(completed.grantedOperations).toEqual(existing.grantedOperations);
  }
);

it('does not let a stale tab cancel or complete a newer authorization', async () => {
  const f = await fixture();
  const old = (await f.command('github', { action: 'start' })).json();
  const current = (await f.command('github', { action: 'start' })).json();
  expect(
    (await f.command('github', { action: 'cancel', attemptId: old.attemptId })).statusCode
  ).toBe(409);
  expect(
    (await f.command('github', { action: 'complete', attemptId: old.attemptId })).statusCode
  ).toBe(409);
  expect((await f.callback('github', old.authorizeUrl)).statusCode).toBe(400);
  expect((await f.callback('github', current.authorizeUrl)).statusCode).toBe(200);
  expect((await f.command('github', { action: 'complete' })).statusCode).toBe(200);
});
it('rejects a consent result if the unified account binding changed while outside the app', async () => {
  const f = await fixture();
  const started = (await f.command('github', { action: 'start' })).json();
  await f.callback('github', started.authorizeUrl);
  f.changeOwner();
  expect((await f.command('github', { action: 'complete' })).statusCode).toBe(409);
  expect(await f.connections.listServices(f.tenantId, 'owner')).toHaveLength(0);
});
it('redirects to the configured GitHub App and finishes only after a repository is accessible', async () => {
  const f = await fixture({ githubApp: true });
  const started = await f.command('github', { action: 'start' });
  const url = new URL(started.json().authorizeUrl);
  expect(url.searchParams.has('scope')).toBe(false);
  expect(url.searchParams.get('code_challenge_method')).toBe('S256');
  const installationUrl = 'https://github.com/apps/keeco-test-app/installations/new';
  const callback = await f.callback(
    'github',
    url.href,
    'code=test-code&next=https://other.example'
  );
  expect(callback.statusCode).toBe(303);
  expect(callback.headers).toMatchObject({
    location: installationUrl,
    'cache-control': 'no-store',
    'referrer-policy': 'no-referrer'
  });
  expect((await f.callback('github', url.href)).statusCode).toBe(400);
  expect(await f.status('github')).toMatchObject({ phase: 'installation', installationUrl });
  expect((await f.command('github', { action: 'complete' })).statusCode).toBe(409);
  expect((await f.command('github', { action: 'check-installation' })).json()).toEqual({
    installed: false
  });
  f.install();
  expect((await f.command('github', { action: 'check-installation' })).json()).toEqual({
    installed: true
  });
  const { connection } = (await f.command('github', { action: 'complete' })).json();
  const use = {
    connectorId: 'github',
    connectionId: connection.connectionId,
    operations: ['repositories', 'repository']
  };
  expect(await f.connections.invoke(f.tenantId, 'owner', use, 'repositories', {})).toMatchObject({
    repositories: [{ fullName: 'owner/selected' }]
  });
  await expect(
    f.connections.invoke(f.tenantId, 'owner', use, 'repository', {
      owner: 'owner',
      repo: 'other'
    })
  ).rejects.toMatchObject({ code: 'repository_access_denied' });
});

it('resumes a session with the selected GitHub App account and rechecks its grants', async ({
  onTestFinished
}) => {
  const db = MobileSqliteDriver.open(
    new NodeSqliteBinding(':memory:', new DatabaseSync(':memory:'))
  );
  onTestFinished(() => db.close());
  const authorize = vi.fn(async (): Promise<Decision> => ({
    effect: 'allow',
    decisionId: newEntityId(),
    policyVersion: 'test',
    expiresAt: null,
    obligations: []
  }));
  const captureProviderUse = vi.fn<NonNullable<ConnectionsNewModelOptions['captureProviderUse']>>(
    async () => undefined
  );
  const f = await fixture({
    localOwner: true,
    githubApp: true,
    hostOptions: {
      coreStore: await openSqliteConnectionCoreStore(db),
      captureProviderUse,
      authorization: { authorize },
      hostFacts: personalHostFacts('desktop')
    }
  });
  const service = f.invocation!;
  const scope = { tenantId: f.tenantId, userId: 'owner' };
  const initiator: Principal = {
    kind: 'local-owner',
    ownerId: (await f.connections.authorizationOwner(f.tenantId, 'owner')).ownerId!,
    deviceId: newEntityId(),
    proof: { kind: 'loopback', channel: 'loopback', verifiedAt: new Date().toISOString() },
    scope
  };
  const principal: Principal = {
    kind: 'agent-run',
    runId: newEntityId(),
    delegationId: newEntityId(),
    scope,
    initiator
  };
  const request = { principal, connectorId: 'github', operationId: 'repositories' };
  expect(await service.prepare(request)).toMatchObject({ kind: 'required' });
  f.install();
  const { authorizeUrl } = (await f.command('github', { action: 'start' })).json();
  await f.callback('github', authorizeUrl);
  const { connectionId } = (await f.command('github', { action: 'complete' })).json().connection;
  const selection = { kind: 'local' as const, connectionId };
  const selected = { ...request, resolveBinding: async () => selection };
  captureProviderUse.mockRejectedValueOnce(new PluginUnavailableError());
  expect(await service.prepare(request)).toMatchObject({
    kind: 'required',
    requirement: { reason: 'choose', candidates: [{ connectionId, serviceAuthorization: true }] }
  });
  expect(captureProviderUse).toHaveBeenCalledWith('github', scope);
  const ready = { kind: 'ready', selection, subject: JSON.stringify(['github', null, '1']) };
  expect(await service.accounts(principal, 'github')).toMatchObject([
    { connectionId, subject: ready.subject, usable: true }
  ]);
  expect(
    await service.accounts(
      { ...principal, initiator: { ...initiator, ownerId: newEntityId() } },
      'github'
    )
  ).toEqual([]);
  expect(await service.accounts(initiator, 'github')).toEqual([]);
  expect(await service.prepare(selected)).toEqual(ready);
  expect(await service.prepare(request)).toEqual(ready);
  await expect(
    service.prepare({
      ...selected,
      principal: { ...principal, initiator: { ...initiator, ownerId: newEntityId() } }
    })
  ).rejects.toMatchObject({ code: 'connection_forbidden' });
  await expect(service.prepare({ ...selected, operationId: 'tags' })).rejects.toMatchObject({
    code: 'connection_scope'
  });
  expect(await service.prepare({ ...request, operationId: 'tags' })).toMatchObject({
    kind: 'required',
    requirement: { reason: 'scope', candidates: [{ connectionId, serviceAuthorization: true }] }
  });
  const invoke = () =>
    service.invoke({
      ...selected,
      scope,
      input: {},
      call: { runId: principal.runId, callId: newEntityId(), operationVersion: '1.0.0' }
    });
  f.get.mockClear();
  captureProviderUse.mockRejectedValueOnce(new PluginUnavailableError());
  await expect(invoke()).rejects.toMatchObject({ code: 'plugin_unavailable' });
  expect(f.get).not.toHaveBeenCalled();
  authorize.mockResolvedValueOnce({ effect: 'deny', decisionId: newEntityId(), reason: 'denied' });
  await expect(invoke()).rejects.toMatchObject({ code: 'authorization_refused' });
  expect(f.get).not.toHaveBeenCalled();
  expect(await invoke()).toMatchObject({
    connection: { connectionId },
    output: { repositories: [{ fullName: 'owner/selected' }] }
  });
  expect(authorize).toHaveBeenCalledWith(
    expect.objectContaining({
      principal,
      action: 'connector.invoke',
      resource: { id: connectionId, type: 'legacy.github', scope }
    })
  );
  f.get.mockResolvedValueOnce({ status: 401 }).mockResolvedValueOnce({ status: 401 });
  await expect(invoke()).rejects.toMatchObject({
    code: 'connection_reauth',
    message: expect.stringMatching(/GitHub.*原账号.*重新授权/)
  });
  const next = await f.command('github', { action: 'start' });
  f.exchange.mockResolvedValueOnce('other-account-token');
  await f.callback('github', next.json().authorizeUrl);
  const other = (await f.command('github', { action: 'complete' })).json().connection;
  expect(other.connectionId).not.toBe(connectionId);
  expect(other.status).toBe('active');
  f.get.mockClear();
  expect(await service.prepare(selected)).toMatchObject({
    kind: 'required',
    requirement: { reason: 'reauth', candidates: [{ connectionId, serviceAuthorization: true }] }
  });
  await expect(invoke()).rejects.toMatchObject({ code: 'connection_reauth' });
  expect(await f.connections.refresh(f.tenantId, 'owner', connectionId)).toMatchObject({
    status: 'expired'
  });
  expect(f.get).not.toHaveBeenCalled();
  await f.connections.disconnect(f.tenantId, 'owner', connectionId);
  f.get.mockClear();
  await expect(invoke()).rejects.toMatchObject({ code: 'connection_forbidden' });
  expect(f.get).not.toHaveBeenCalled();
});

it('projects a terminal GitHub grant expiry before selection without contacting the provider', async () => {
  const f = await fixture({ githubApp: true });
  f.install();
  f.exchange.mockResolvedValueOnce({
    accessToken: 'isolated-provider-token',
    expiresAt: Date.now() - 1000,
    refreshToken: 'isolated-refresh-token',
    refreshExpiresAt: Date.now() - 500
  });
  const { authorizeUrl } = (await f.command('github', { action: 'start' })).json();
  await f.callback('github', authorizeUrl);
  const { connectionId } = (await f.command('github', { action: 'complete' })).json().connection;
  const scope = { tenantId: f.tenantId, userId: 'owner' };
  const owner = await f.connections.authorizationOwner(f.tenantId, 'owner');
  f.get.mockClear();
  const refresh = vi.fn(async () => Response.json({ error: 'bad_refresh_token' }));
  vi.stubGlobal('fetch', refresh);
  expect(await f.connections.listServices(f.tenantId, 'owner')).toMatchObject([
    { connectionId, status: 'expired' }
  ]);
  expect(
    await f.connections.sessionAccounts(scope, owner, f.connections.personalConnectorOf('github')!)
  ).toMatchObject([{ connectionId, status: 'reauth_required' }]);
  await expect(
    f.connections.invoke(
      f.tenantId,
      'owner',
      { connectorId: 'github', connectionId, operations: ['repositories'] },
      'repositories',
      {}
    )
  ).rejects.toMatchObject({
    code: 'connector_expired',
    message: expect.stringMatching(/GitHub.*原账号.*重新授权/)
  });
  expect(refresh).not.toHaveBeenCalled();
  expect(f.get).not.toHaveBeenCalled();
});

it('skips installation when the GitHub App can already access a repository', async () => {
  const f = await fixture({ githubApp: true });
  f.install();
  const { authorizeUrl } = (await f.command('github', { action: 'start' })).json();
  const callback = await f.callback('github', authorizeUrl);
  expect(callback.statusCode).toBe(200);
  expect(callback.headers.location).toBeUndefined();
  expect((await f.status('github')).phase).toBe('ready');
  expect((await f.command('github', { action: 'complete' })).statusCode).toBe(200);
});

it('keeps a failed GitHub installation lookup retryable without redirecting to install', async () => {
  const f = await fixture({ githubApp: true });
  f.get.mockResolvedValueOnce({ status: 503 });
  const { authorizeUrl } = (await f.command('github', { action: 'start' })).json();
  const callback = await f.callback('github', authorizeUrl);
  expect(callback.headers.location).toBeUndefined();
  expect(callback.body).toContain('暂时无法确认仓库权限');
  expect(await f.status('github')).toMatchObject({
    phase: 'installation',
    error: expect.any(String)
  });
  f.get.mockRejectedValueOnce(
    new ConnectorInvokeError('http_request_blocked_host', 'private address details')
  );
  const failed = await f.command('github', { action: 'check-installation' });
  expect(failed.statusCode).toBe(502);
  expect(failed.body).not.toContain('private address details');
  expect(await f.status('github')).toMatchObject({
    phase: 'installation',
    error: expect.stringContaining('DNS')
  });
  expect((await f.command('github', { action: 'check-installation' })).json()).toEqual({
    installed: false
  });
  expect(await f.status('github')).not.toHaveProperty('error');
  f.install();
  expect((await f.command('github', { action: 'check-installation' })).json()).toEqual({
    installed: true
  });
  f.get.mockResolvedValueOnce({ status: 429 });
  expect((await f.command('github', { action: 'complete' })).statusCode).toBe(502);
  expect(await f.status('github')).toMatchObject({
    phase: 'installation',
    error: expect.stringContaining('额度')
  });
  expect((await f.command('github', { action: 'check-installation' })).json()).toEqual({
    installed: true
  });
  expect(await f.status('github')).not.toHaveProperty('error');
  expect((await f.command('github', { action: 'complete' })).statusCode).toBe(200);
  expect(f.exchange).toHaveBeenCalledTimes(1);
});

it('stops checking installation when GitHub rejects the authorization', async () => {
  const f = await fixture({ githubApp: true });
  const { authorizeUrl } = (await f.command('github', { action: 'start' })).json();
  await f.callback('github', authorizeUrl);
  f.get.mockResolvedValueOnce({ status: 401 });
  expect((await f.command('github', { action: 'check-installation' })).statusCode).toBe(409);
  expect(await f.status('github')).toMatchObject({
    phase: 'failed',
    error: expect.stringContaining('重新授权')
  });
  f.get.mockClear();
  expect((await f.command('github', { action: 'check-installation' })).statusCode).toBe(409);
  expect(f.get).not.toHaveBeenCalled();
});

it.each(['cancelled', 'expired', 'owner changed'])(
  'does not redirect when GitHub consent becomes invalid during installation lookup (%s)',
  async (reason) => {
    const f = await fixture({ githubApp: true });
    const { authorizeUrl } = (await f.command('github', { action: 'start' })).json();
    f.get.mockImplementationOnce(async () => {
      if (reason === 'cancelled') await f.command('github', { action: 'cancel' });
      else if (reason === 'expired') f.advance();
      else f.changeOwner();
      return { status: 200, json: { installations: [] } };
    });
    const callback = await f.callback('github', authorizeUrl);
    expect(callback.statusCode).toBe(400);
    expect(callback.headers.location).toBeUndefined();
    expect((await f.command('github', { action: 'complete' })).statusCode).toBe(409);
  }
);

it('keeps Gitee selection in the server credential and checks paths and stable IDs on use', async () => {
  const f = await fixture({ githubApp: true });
  const started = await f.command('gitee', { action: 'start' });
  await f.callback('gitee', started.json().authorizeUrl);
  expect((await f.command('gitee', { action: 'complete', repositoryIds: ['11'] })).statusCode).toBe(
    400
  );
  expect(
    (await f.command('gitee', { action: 'repository-page', page: 1 })).json().repositories
  ).toHaveLength(2);
  expect((await f.command('gitee', { action: 'complete', repositoryIds: ['33'] })).statusCode).toBe(
    400
  );
  const { connection } = (
    await f.command('gitee', { action: 'complete', repositoryIds: ['11'] })
  ).json();
  const use = {
    connectorId: 'gitee',
    connectionId: connection.connectionId,
    operations: ['repositories', 'repository', 'branches']
  };
  expect(await f.connections.invoke(f.tenantId, 'owner', use, 'repositories', {})).toMatchObject({
    repositories: [{ fullName: 'owner/selected' }]
  });
  const requests = f.get.mock.calls.length;
  await expect(
    f.connections.invoke(f.tenantId, 'owner', use, 'branches', {
      owner: 'owner',
      repo: 'other'
    })
  ).rejects.toMatchObject({ code: 'repository_access_denied' });
  expect(f.get.mock.calls).toHaveLength(requests);
  expect(
    await f.connections.invoke(f.tenantId, 'owner', use, 'repository', {
      owner: 'owner',
      repo: 'selected'
    })
  ).toMatchObject({ repository: { externalId: '11' } });
  f.repositories[0]!.id = 33;
  await expect(
    f.connections.invoke(f.tenantId, 'owner', use, 'repository', {
      owner: 'owner',
      repo: 'selected'
    })
  ).rejects.toMatchObject({ code: 'repository_access_denied' });
  await expect(
    f.connections.updateCredential(f.tenantId, 'owner', connection.connectionId, {
      accessToken: 'isolated-provider-token'
    })
  ).rejects.toMatchObject({ code: 'repository_access_denied' });
});

it('refreshes an expiring Gitee token without widening the saved repository scope', async () => {
  const f = await fixture({ githubApp: true });
  f.exchange.mockResolvedValueOnce({
    accessToken: 'isolated-provider-token',
    refreshToken: 'isolated-refresh-token',
    expiresAt: Date.now() - 1000
  });
  const started = await f.command('gitee', { action: 'start' });
  await f.callback('gitee', started.json().authorizeUrl);
  await f.command('gitee', { action: 'repository-page', page: 1 });
  const { connection } = (
    await f.command('gitee', { action: 'complete', repositoryIds: ['11'] })
  ).json();
  const use = {
    connectorId: 'gitee',
    connectionId: connection.connectionId,
    operations: ['repository']
  };
  const refresh = vi.fn(async () =>
    Response.json({
      access_token: 'rotated-provider-token',
      refresh_token: 'rotated-refresh-token',
      expires_in: 86_400
    })
  );
  vi.stubGlobal('fetch', refresh);
  expect(
    await f.connections.invoke(f.tenantId, 'owner', use, 'repository', {
      owner: 'owner',
      repo: 'selected'
    })
  ).toMatchObject({ repository: { externalId: '11' } });
  const [url, options] = refresh.mock.calls[0] as unknown as [string, RequestInit];
  expect(url).toBe('https://gitee.com/oauth/token');
  expect((options.body as URLSearchParams).get('grant_type')).toBe('refresh_token');
  expect((options.body as URLSearchParams).get('refresh_token')).toBe('isolated-refresh-token');
  expect(f.get.mock.calls.some(([input]) => input.token === 'rotated-provider-token')).toBe(true);
  await expect(
    f.connections.invoke(f.tenantId, 'owner', use, 'repository', {
      owner: 'owner',
      repo: 'other'
    })
  ).rejects.toMatchObject({ code: 'repository_access_denied' });
  expect(refresh).toHaveBeenCalledTimes(1);
});

it.each(['github', 'gitee'] as const)(
  '%s uses the fixed provider token endpoint and keeps its secret in the server exchange',
  async (provider) => {
    const fetch = vi.fn(
      async () =>
        new Response(
          JSON.stringify({ access_token: 'isolated-provider-token', token_type: 'bearer' }),
          { headers: { 'content-type': 'application/json' } }
        )
    );
    vi.stubGlobal('fetch', fetch);
    const f = await fixture({ realExchange: true });
    const started = (await f.command(provider, { action: 'start' })).json();
    expect((await f.callback(provider, started.authorizeUrl)).statusCode).toBe(200);
    const [url, options] = fetch.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe(
      provider === 'github'
        ? 'https://github.com/login/oauth/access_token'
        : 'https://gitee.com/oauth/token'
    );
    expect(options.redirect).toBe('error');
    const body = options.body as URLSearchParams;
    expect(body.get('client_secret')).toBe('server-only-secret');
    expect(body.get('code')).toBe('test-code');
    if (provider === 'github') expect(body.get('code_verifier')).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(JSON.stringify(await f.status(provider))).not.toContain('server-only-secret');
  }
);
