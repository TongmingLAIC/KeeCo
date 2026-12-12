import {
  AuthMethodError,
  ConnectorRegistry,
  EgressService,
  SqlConnectionCoreStore,
  openSqliteConnectionCoreStore,
  createAuthMethodPlugin,
  createConnectionsPlugin,
  type ConnectionsHost
} from '@keeco/connections';
import type { AuthStep, HostFacts, Principal } from '@keeco/contracts';
import { Context } from '@keeco/cordis';
import { SqlCredentialStore, credentialKey } from '@keeco/credentials';
import { AuthorizationPortService, openSqliteLocalOwnerStore } from '@keeco/identity';
import { newEntityId } from '@keeco/ids';
import {
  authMethodRegistration,
  openComposition,
  runtimeManagementEntries
} from '@keeco/plugins/composition';
import { SecretsBox, generateMasterKey } from '@keeco/secrets';
import { SqliteDatabase } from '@keeco/storage';
import Fastify, { type FastifyInstance } from 'fastify';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { registerConnectionsV1Routes } from '../apps/api/src/connections-v1.js';
import {
  openRuntimePluginControls,
  registerRuntimePluginManagement
} from '../apps/api/src/runtime-plugin-management.js';
import { openSqliteCredentialStore } from './helpers/local-stores.js';

/**
 * 个人提供方应用的使用闭环（2026-10-30 设计 §5/§6，任务 3）：
 * 真实 SqlConnectionCoreStore + 真实统一授权端口（归属内默认允许
 * 评估器）+ 裸 Fastify 路由，覆盖 登记 → 列表 → 选应用（个人优先/显式
 * appId）→ begin/continue → 连接建立 → 隔离 → 重开持久化。
 *
 * 边界声明：认证方式是显式协议夹具（确定性 device-code 形状，continue
 * 收到 callback 即完成并回定值凭据），不声称真实外部授权已通过；全程
 * 无企业、无企业管理员评估器；不涉及模型调用。
 */

const tenantId = newEntityId();
const userId = newEntityId();
const scope = { tenantId, userId };
const credentialBox = new SecretsBox({ masterKey: generateMasterKey() });

const accountPrincipal: Principal = {
  kind: 'account',
  accountId: newEntityId(),
  scope,
  proof: { kind: 'session', sessionId: 'session-1' }
};
const otherUserPrincipal: Principal = {
  kind: 'account',
  accountId: newEntityId(),
  scope: { tenantId, userId: newEntityId() },
  proof: { kind: 'session', sessionId: 'session-2' }
};
const localOwnerPrincipal: Principal = {
  kind: 'local-owner',
  ownerId: newEntityId(),
  deviceId: newEntityId(),
  scope,
  proof: { kind: 'loopback', channel: 'loopback', verifiedAt: '2026-10-30T00:00:00Z' }
};

const HOST_FACTS: HostFacts = {
  profile: 'web',
  platform: 'linux',
  arch: 'arm64',
  publicIngress: true,
  loopbackCallback: true,
  keystore: 'server-kms',
  clis: {}
};

const fixtureStep: AuthStep = {
  kind: 'show-code',
  userCode: 'FLOW-0001',
  verificationUri: 'https://github.com/login/device',
  intervalSec: 1,
  expiresAt: '2030-01-01T00:00:00Z'
};

function registryFixture(): ConnectorRegistry {
  const registry = new ConnectorRegistry();
  registry.provider({
    id: 'github',
    title: 'GitHub',
    appTypes: ['product', 'enterprise', 'personal'],
    clientTypes: ['public'],
    authMethods: ['device-code'],
    scopes: { repo: { title: '仓库', dataClasses: [] } },
    endpoints: { origins: ['https://github.com'] },
    // 显式协议夹具：账号事实由钩子给出，不触网。
    hooks: {
      accountInfo: async () => ({ subject: 'octocat-flow', label: 'Octocat Flow' })
    }
  });
  registry.authMethod({
    id: 'device-code',
    available: () => true,
    begin: async () => fixtureStep,
    continue: async () =>
      ({
        kind: 'completed',
        credential: { accessToken: 'fixture-token' },
        grantedScopes: ['repo'],
        expiresAt: null
      }) as const
  });
  return registry;
}

interface Assembled {
  db: SqliteDatabase;
  coreStore: SqlConnectionCoreStore;
  ctx: Context;
  fiber: { dispose(): Promise<void> };
  host: ConnectionsHost;
  credentials: SqlCredentialStore;
}

async function assemble(
  dbPath: string,
  registry = registryFixture(),
  egress?: EgressService,
  sharedDb?: SqliteDatabase
): Promise<Assembled> {
  const db = sharedDb ?? (await SqliteDatabase.open(dbPath));
  const coreStore = await openSqliteConnectionCoreStore(db);
  const ctx = new Context();
  const port = new AuthorizationPortService(ctx, { hostAuthority: 'account' });
  const credentials = await openSqliteCredentialStore(db, credentialBox);
  const fiber = await ctx.plugin(
    createConnectionsPlugin({
      resolveAccountId: async (_tenant, accountId) => accountId,
      store: credentials,
      registry,
      coreStore,
      egress: egress ?? new EgressService(new Context()),
      hostFacts: HOST_FACTS,
      authorization: port,
      evaluatorPort: port
    })
  );
  return { db, coreStore, ctx, fiber, host: ctx.connections, credentials };
}

function routesFor(host: ConnectionsHost, principal: Principal): FastifyInstance {
  const app = Fastify();
  registerConnectionsV1Routes(app, { connections: host, principalOf: () => principal });
  return app;
}

async function dispose(assembled: Assembled): Promise<void> {
  await assembled.fiber.dispose();
  await assembled.ctx.fiber.dispose();
  await assembled.db.close();
}

let dir: string;
let assembled: Assembled;
let app: FastifyInstance;

beforeAll(async () => {
  dir = await mkdtemp(join(tmpdir(), 'keeco-connections-personal-flow-'));
  assembled = await assemble(join(dir, 'flow.db'));
  app = routesFor(assembled.host, accountPrincipal);
});

afterAll(async () => {
  await app.close();
  await dispose(assembled);
  await rm(dir, { recursive: true, force: true });
});

it('projects methods for the actual owned app and preserves the identity of a reauthorization without starting attempts', async () => {
  const original = registryFixture();
  const registry = new ConnectorRegistry();
  registry.provider({
    ...original.providerOf('github')!,
    clientTypes: ['public', 'confidential'],
    authMethods: ['device-code', 'client-credentials'],
    authorizationScopes: ['offline_access'],
    ...{ authorizationScopesByMethod: { 'client-credentials': ['tenant:tenant:readonly'] } },
    hooks: {
      ...original.providerOf('github')!.hooks,
      credentialIdentityKind: ({ authMethod }) =>
        authMethod === 'device-code' ? 'user' : authMethod === 'client-credentials' ? 'app' : null
    }
  });
  registry.authMethod(original.authMethodOf('device-code')!);
  registry.authMethod({
    id: 'client-credentials',
    available: (_provider, app) => app?.clientType === 'confidential',
    begin: async () => ({ kind: 'confirm', title: 'Confirm', description: 'Use app identity' }),
    continue: async () => {
      throw new Error('must not exchange during discovery');
    }
  });
  const f = await assemble(join(dir, 'method-options.db'), registry);
  const http = routesFor(f.host, accountPrincipal),
    stranger = routesFor(f.host, otherUserPrincipal);
  try {
    const publicApp = await f.host.auth!.saveAppFor(accountPrincipal, {
      providerId: 'github',
      appType: 'personal',
      clientType: 'public',
      clientId: 'public-options',
      redirectUris: []
    });
    const secretApp = await f.host.auth!.saveAppFor(accountPrincipal, {
      providerId: 'github',
      appType: 'personal',
      clientType: 'confidential',
      clientId: 'private-options',
      clientSecret: 'do-not-expose',
      redirectUris: []
    });
    const endpoint = (id: string) => `/api/v1/connections/apps/${id}/auth-methods`;
    const publicOptions = await http.inject(endpoint(publicApp.appId));
    expect(publicOptions.statusCode, publicOptions.body).toBe(200);
    expect(publicOptions.json().methods).toContainEqual({
      id: 'client-credentials',
      requiredScopes: ['tenant:tenant:readonly'],
      available: false,
      reason: 'method-unavailable'
    });
    const options = await http.inject(endpoint(secretApp.appId));
    expect(options.statusCode, options.body).toBe(200);
    expect(options.json()).toMatchObject({
      appId: secretApp.appId,
      providerId: 'github',
      connectionId: null
    });
    expect(options.json().methods).toContainEqual({
      id: 'client-credentials',
      requiredScopes: ['tenant:tenant:readonly'],
      available: true,
      reason: null
    });
    expect(options.body).not.toContain('do-not-expose');
    expect(await f.coreStore.listPendingAttempts()).toEqual([]);
    expect((await stranger.inject(endpoint(secretApp.appId))).statusCode).toBe(409);
    expect(
      (await http.inject(endpoint(secretApp.appId) + '?authMethod=client-credentials')).statusCode
    ).toBe(400);
    const begun = await f.host.auth!.begin({
      providerId: 'github',
      appId: secretApp.appId,
      authMethod: 'device-code',
      requestedScopes: ['repo'],
      scope,
      principal: accountPrincipal,
      initiatorKind: 'account'
    });
    const done = await f.host.auth!.continue(begun.attemptId, scope, { kind: 'confirm' });
    if (!done.completed) throw new Error('fixture did not complete');
    const reauth = await http.inject(
      endpoint(secretApp.appId) + '?connectionId=' + done.connection.connectionId
    );
    expect(reauth.statusCode, reauth.body).toBe(200);
    expect(reauth.json().methods).toContainEqual({
      id: 'client-credentials',
      requiredScopes: ['tenant:tenant:readonly'],
      available: false,
      reason: 'identity-mismatch'
    });
    expect(reauth.json().methods).toContainEqual({
      id: 'device-code',
      requiredScopes: ['offline_access'],
      available: true,
      reason: null
    });
    expect(
      (
        await http.inject(
          endpoint(publicApp.appId) + '?connectionId=' + done.connection.connectionId
        )
      ).statusCode
    ).toBe(409);
    await f.host.auth!.disableMethod('device-code');
    expect((await http.inject(endpoint(publicApp.appId))).json().methods).toContainEqual({
      id: 'device-code',
      requiredScopes: ['offline_access'],
      available: false,
      reason: 'method-unavailable'
    });
    await f.credentials.deleteRecord(
      scope.tenantId,
      credentialKey('provider-app', secretApp.appId)
    );
    expect((await http.inject(endpoint(secretApp.appId))).json().methods).toContainEqual({
      id: 'client-credentials',
      requiredScopes: ['tenant:tenant:readonly'],
      available: false,
      reason: 'secret-unavailable'
    });
  } finally {
    await http.close();
    await stranger.close();
    await dispose(f);
  }
});

describe('personal provider app flow over real sqlite (§5/§6)', () => {
  it('does not publish a prepared replacement if disconnection wins the database transaction', async () => {
    const host = await assemble(join(dir, 'commit-race.db'));
    try {
      await host.host.revocations!.close();
      const providerApp = await host.host.auth!.saveAppFor(accountPrincipal, {
        providerId: 'github',
        appType: 'personal',
        clientType: 'public',
        clientId: 'commit-race',
        redirectUris: []
      });
      const input = {
        scope,
        principal: accountPrincipal,
        initiatorKind: 'account',
        providerId: 'github',
        appId: providerApp.appId,
        requestedScopes: ['repo']
      };
      const first = await host.host.auth!.begin(input);
      const connected = await host.host.auth!.continue(first.attemptId, scope, { kind: 'confirm' });
      if (!connected.completed) throw new Error('fixture did not complete');
      const id = connected.connection.connectionId;
      const renewed = await host.host.auth!.begin({ ...input, connectionId: id });
      expect(
        await host.host.auth!.continue(renewed.attemptId, scope, { kind: 'confirm' })
      ).toMatchObject({ completed: true, connection: { connectionId: id, credentialRevision: 2 } });
      const second = await host.host.auth!.begin({ ...input, connectionId: id });
      const prepare = host.credentials.prepareRecord.bind(host.credentials);
      vi.spyOn(host.credentials, 'prepareRecord').mockImplementationOnce(async (tenant, key) => {
        const prepared = await prepare(tenant, key, { accessToken: 'late-replacement' });
        await host.coreStore.beginRevocation(id);
        return prepared;
      });
      await expect(
        host.host.auth!.continue(second.attemptId, scope, { kind: 'confirm' })
      ).rejects.toMatchObject({ code: 'connection_conflict' });
      expect(await host.credentials.readRecord(tenantId, credentialKey('connection', id))).toEqual({
        accessToken: 'fixture-token'
      });
      expect(await host.coreStore.connectionOf(id)).toMatchObject({
        status: 'revoke_pending',
        credentialRevision: 2
      });
      expect((await host.coreStore.attemptOf(second.attemptId))?.status).toBe('failed');
    } finally {
      await dispose(host);
    }
  });
  it('keeps pending authorization and its secrets when real auth plugin fibers stop for restart', async () => {
    const registry = new ConnectorRegistry();
    registry.provider(registryFixture().providerOf('github')!);
    const host = await assemble(join(dir, 'auth-shutdown.db'), registry);
    const authFiber = await host.ctx.plugin(
      createAuthMethodPlugin('test-device-code-auth', {
        id: 'device-code',
        available: () => true,
        begin: async (handle) => {
          await handle.putSecret('device_code', 'restart-secret');
          return fixtureStep;
        },
        continue: async () => ({ kind: 'waiting' })
      })
    );
    try {
      const app = await host.host.auth!.saveAppFor(accountPrincipal, {
        providerId: 'github',
        appType: 'personal',
        clientType: 'public',
        clientId: 'shutdown-app',
        redirectUris: []
      });
      const begun = await host.host.auth!.begin({
        scope,
        principal: accountPrincipal,
        initiatorKind: 'account',
        providerId: 'github',
        appId: app.appId,
        requestedScopes: []
      });
      // Same reverse mount order as runtime.close(): method fibers, then connections.
      await authFiber.dispose();
      await host.fiber.dispose();
      expect((await host.coreStore.attemptOf(begun.attemptId))?.status).toBe('pending');
      expect(
        await host.credentials.readRecord(
          tenantId,
          credentialKey('connection-attempt', begun.attemptId)
        )
      ).toEqual({ device_code: 'restart-secret' });
    } finally {
      await authFiber.dispose();
      await dispose(host);
    }
  });
  it('resumes pending device-code authorization through the host lifecycle after SQLite reopen', async () => {
    const path = join(dir, 'recovery.db');
    let host = await assemble(path);
    const registry = registryFixture();
    // Replace only the external protocol fixture; the host and durable store are real.
    const pollingRegistry = new ConnectorRegistry();
    pollingRegistry.provider(registry.providerOf('github')!);
    pollingRegistry.authMethod({
      id: 'device-code',
      available: () => true,
      begin: async () => ({ ...fixtureStep, intervalSec: 1 }),
      continue: async () => ({ kind: 'waiting' }),
      poll: async () => ({
        kind: 'completed',
        credential: { token: 'recovered-fixture' },
        grantedScopes: ['repo'],
        expiresAt: null
      })
    });
    try {
      const providerApp = await host.host.auth!.saveAppFor(accountPrincipal, {
        providerId: 'github',
        appType: 'personal',
        clientType: 'public',
        clientId: 'recovery-app',
        redirectUris: []
      });
      const begun = await host.host.auth!.begin({
        scope,
        initiatorKind: 'account',
        principal: accountPrincipal,
        providerId: 'github',
        appId: providerApp.appId,
        requestedScopes: ['repo']
      });
      await dispose(host);
      host = await assemble(path, pollingRegistry);
      await vi.waitFor(
        async () => {
          expect((await host.coreStore.attemptOf(begun.attemptId))?.status).toBe('completed');
        },
        { timeout: 4_000, interval: 50 }
      );
      expect(await host.coreStore.listConnections(tenantId, userId)).toHaveLength(1);
    } finally {
      await dispose(host);
    }
  });

  let appId: string;
  let connectionId: string;

  it('registers a personal app through the route without any admin', async () => {
    const registered = await app.inject({
      method: 'POST',
      url: '/api/v1/connections/apps',
      payload: {
        providerId: 'github',
        appType: 'personal',
        clientType: 'public',
        clientId: 'pub-flow-1'
      }
    });
    expect(registered.statusCode).toBe(200);
    const body = registered.json() as { app: { appId: string; appType: string } };
    expect(body.app).toMatchObject({ appType: 'personal', clientType: 'public' });
    appId = body.app.appId;
    // 重复登记同一 clientId：同一行（幂等更新），不产生第二行。
    const again = await app.inject({
      method: 'POST',
      url: '/api/v1/connections/apps',
      payload: {
        providerId: 'github',
        appType: 'personal',
        clientType: 'public',
        clientId: 'pub-flow-1'
      }
    });
    expect(again.statusCode).toBe(200);
    expect((again.json() as { app: { appId: string } }).app.appId).toBe(appId);
  });

  it('lists the personal app back for its owner', async () => {
    const listed = await app.inject({ method: 'GET', url: '/api/v1/connections/apps' });
    expect(listed.statusCode).toBe(200);
    const { apps } = listed.json() as { apps: { appId: string; appType: string }[] };
    expect(apps).toHaveLength(1);
    expect(apps[0]).toMatchObject({ appId, appType: 'personal' });
  });

  it('begins with the personal app selected implicitly and completes via continue', async () => {
    // 省略 appId：唯一的个人应用被优先选中（无企业/产品应用参与）。
    const begun = await app.inject({
      method: 'POST',
      url: '/api/v1/connections/attempts',
      payload: { providerId: 'github', requestedScopes: ['repo'] }
    });
    expect(begun.statusCode).toBe(200);
    // 路由返回真实 AuthAttemptView（前端按 status==='pending' 渲染/轮询）：
    // pending 状态、真实 providerId/appId 与已落行的步骤一一对应。
    const beginBody = begun.json() as {
      attemptId: string;
      providerId: string;
      appId: string | null;
      status: string;
      step: AuthStep;
    };
    expect(beginBody.status).toBe('pending');
    expect(beginBody.providerId).toBe('github');
    expect(beginBody.appId).toBe(appId);
    expect(beginBody.step.kind).toBe('show-code');
    const attemptView = await app.inject({
      method: 'GET',
      url: `/api/v1/connections/attempts/${beginBody.attemptId}`
    });
    expect(attemptView.statusCode).toBe(200);
    expect(attemptView.json()).toEqual(beginBody);

    const continued = await app.inject({
      method: 'POST',
      url: `/api/v1/connections/attempts/${beginBody.attemptId}/continue`,
      payload: { kind: 'callback', query: { code: 'fixture' } }
    });
    expect(continued.statusCode).toBe(200);
    const outcome = continued.json() as {
      completed: boolean;
      connection: { connectionId: string; appId: string | null; status: string };
    };
    expect(outcome.completed).toBe(true);
    expect(outcome.connection.appId).toBe(appId);
    expect(outcome.connection.status).toBe('active');
    connectionId = outcome.connection.connectionId;

    const connections = await app.inject({ method: 'GET', url: '/api/v1/connections' });
    expect(connections.statusCode).toBe(200);
    const list = (connections.json() as { connections: { connectionId: string }[] }).connections;
    expect(list).toHaveLength(1);
    expect(list[0]!.connectionId).toBe(connectionId);
    expect(
      await assembled.credentials.readRecord(tenantId, credentialKey('connection', connectionId))
    ).toEqual({ accessToken: 'fixture-token' });
    expect(
      await assembled.credentials.readRecord(tenantId, credentialKey('connection', connectionId))
    ).toEqual({ accessToken: 'fixture-token' });
  });

  it('isolates the personal app from other accounts and other owner kinds', async () => {
    // 同租户其他账号：目录看不到，也不能用 appId 发起（持久 owner 拒绝）。
    const otherApp = routesFor(assembled.host, otherUserPrincipal);
    try {
      const theirs = await otherApp.inject({ method: 'GET', url: '/api/v1/connections/apps' });
      expect(theirs.statusCode).toBe(200);
      expect((theirs.json() as { apps: unknown[] }).apps).toHaveLength(0);
      const begun = await otherApp.inject({
        method: 'POST',
        url: '/api/v1/connections/attempts',
        payload: { providerId: 'github', requestedScopes: ['repo'], appId }
      });
      expect(begun.statusCode).toBe(403);
      expect((begun.json() as { error: { code: string } }).error.code).toBe(
        'authorization_refused'
      );
    } finally {
      await otherApp.close();
    }
    // 跨 owner 种类（本机所有者 ≠ 账号）：同样拒绝。
    const localApp = routesFor(assembled.host, localOwnerPrincipal);
    try {
      const begun = await localApp.inject({
        method: 'POST',
        url: '/api/v1/connections/attempts',
        payload: { providerId: 'github', requestedScopes: ['repo'], appId }
      });
      expect(begun.statusCode).toBe(403);
    } finally {
      await localApp.close();
    }
    // 原所有者不受影响：应用仍在目录中。
    const mine = await app.inject({ method: 'GET', url: '/api/v1/connections/apps' });
    expect((mine.json() as { apps: unknown[] }).apps).toHaveLength(1);
  });

  it('keeps the app and connection across a store reopen', async () => {
    await app.close();
    await dispose(assembled);
    assembled = await assemble(join(dir, 'flow.db'));
    app = routesFor(assembled.host, accountPrincipal);
    const listed = await app.inject({ method: 'GET', url: '/api/v1/connections/apps' });
    const { apps } = listed.json() as { apps: { appId: string }[] };
    expect(apps).toHaveLength(1);
    expect(apps[0]!.appId).toBe(appId);
    const connections = await app.inject({ method: 'GET', url: '/api/v1/connections' });
    const list = (connections.json() as { connections: { connectionId: string }[] }).connections;
    expect(list).toHaveLength(1);
    expect(list[0]!.connectionId).toBe(connectionId);
    // 重开后的行仍可用：显式 appId 再次发起（显式协议夹具）。
    const begun = await app.inject({
      method: 'POST',
      url: '/api/v1/connections/attempts',
      payload: { providerId: 'github', requestedScopes: ['repo'], appId }
    });
    expect(begun.statusCode).toBe(200);
  });

  // #702：认证方式内部失败（如 GitHub Device Flow 令牌端点返回 404）曾落到通用 500，
  // 真实原因丢失。路由必须按 AuthMethodError 语义映射状态，并保留 code/message。
  it('surfaces an auth-method failure as an actionable status instead of a generic 500', async () => {
    const failing = (error: AuthMethodError) => {
      const registry = new ConnectorRegistry();
      registry.provider({
        id: 'github',
        title: 'GitHub',
        appTypes: ['product', 'enterprise', 'personal'],
        clientTypes: ['public'],
        authMethods: ['device-code'],
        scopes: { repo: { title: '仓库', dataClasses: [] } },
        endpoints: { origins: ['https://github.com'] },
        hooks: {}
      });
      registry.authMethod({
        id: 'device-code',
        available: () => true,
        begin: async () => {
          throw error;
        },
        continue: async () => {
          throw new Error('must not continue after a failed begin');
        }
      });
      return registry;
    };
    const terminal = await assemble(
      join(dir, 'auth-method-terminal.db'),
      failing(new AuthMethodError('token_exchange_http_404', '令牌端点返回 404'))
    );
    const terminalHttp = routesFor(terminal.host, accountPrincipal);
    try {
      // 先登记个人应用：device-code 需要应用才能走到 method.begin（失败点）。
      const registered = await terminalHttp.inject({
        method: 'POST',
        url: '/api/v1/connections/apps',
        payload: {
          providerId: 'github',
          appType: 'personal',
          clientType: 'public',
          clientId: 'pub-404'
        }
      });
      expect(registered.statusCode, registered.body).toBe(200);
      const begun = await terminalHttp.inject({
        method: 'POST',
        url: '/api/v1/connections/attempts',
        payload: { providerId: 'github', requestedScopes: ['repo'] }
      });
      // 不是 500：提供方协议失败映射为 502，并保留真实 code 与消息。
      expect(begun.statusCode).toBe(502);
      expect((begun.json() as { error: { code: string; message: string } }).error).toEqual({
        code: 'token_exchange_http_404',
        message: '令牌端点返回 404'
      });
    } finally {
      await terminalHttp.close();
      await dispose(terminal);
    }
    const transient = await assemble(
      join(dir, 'auth-method-transient.db'),
      failing(
        new AuthMethodError('token_exchange_unavailable', '令牌端点暂不可用，请稍后重试', true)
      )
    );
    const transientHttp = routesFor(transient.host, accountPrincipal);
    try {
      const registered = await transientHttp.inject({
        method: 'POST',
        url: '/api/v1/connections/apps',
        payload: {
          providerId: 'github',
          appType: 'personal',
          clientType: 'public',
          clientId: 'pub-503'
        }
      });
      expect(registered.statusCode, registered.body).toBe(200);
      const begun = await transientHttp.inject({
        method: 'POST',
        url: '/api/v1/connections/attempts',
        payload: { providerId: 'github', requestedScopes: ['repo'] }
      });
      // 可重试失败映射为 503，前端提示稍后重试。
      expect(begun.statusCode).toBe(503);
      expect((begun.json() as { error: { code: string } }).error.code).toBe(
        'token_exchange_unavailable'
      );
    } finally {
      await transientHttp.close();
      await dispose(transient);
    }
  });
});

it.each(['exchange', 'account-info'] as const)(
  'does not send %s after cancellation while its prepared audit is pending',
  async (phase) => {
    const registry = registryFixture();
    let attemptId = '';
    if (phase === 'exchange')
      Object.assign(registry.authMethodOf('device-code')!, {
        begin: async (handle: import('@keeco/connections').AttemptHandle) => {
          attemptId = handle.id;
          await handle.fetch('https://github.com/exchange', { method: 'POST' });
          return fixtureStep;
        }
      });
    else
      Object.assign(registry.providerOf('github')!.hooks, {
        accountInfo: async (fetch: import('@keeco/connections').AuthorizedFetch) => {
          await fetch('https://github.com/user');
          return { subject: 'fixture', label: 'Fixture' };
        }
      });
    let entered!: () => void;
    let release!: () => void;
    const started = new Promise<void>((resolve) => {
      entered = resolve;
    });
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const fetchImpl = vi.fn(async () => new Response('{}'));
    vi.stubGlobal('fetch', fetchImpl);
    const host = await assemble(
      join(dir, `audit-cancel-${phase}.db`),
      registry,
      new EgressService(new Context(), {
        auditRequired: true,
        auditSink: async (entry) => {
          if (entry.outcome === 'prepared') {
            entered();
            await gate;
          }
        }
      })
    );
    try {
      const app = await host.host.auth!.saveAppFor(accountPrincipal, {
        providerId: 'github',
        appType: 'personal',
        clientType: 'public',
        clientId: `cancel-${phase}`,
        redirectUris: []
      });
      const input = {
        scope,
        principal: accountPrincipal,
        initiatorKind: 'account',
        providerId: 'github',
        appId: app.appId,
        requestedScopes: ['repo']
      };
      let pending: Promise<unknown>;
      if (phase === 'exchange') pending = host.host.auth!.begin(input);
      else {
        attemptId = (await host.host.auth!.begin(input)).attemptId;
        pending = host.host.auth!.continue(attemptId, scope, { kind: 'confirm' });
      }
      const result = pending.then(
        () => 'completed',
        () => 'refused'
      );
      await started;
      await host.host.auth!.cancel(attemptId, scope);
      release();
      expect(await result).toBe('refused');
      expect(fetchImpl).not.toHaveBeenCalled();
      expect((await host.coreStore.attemptOf(attemptId))?.status).toBe('cancelled');
    } finally {
      release();
      vi.unstubAllGlobals();
      await dispose(host);
    }
  }
);

async function managedAuthFixture(
  name: string,
  sharedDb?: SqliteDatabase,
  controlScope = 'isolated-auth-host'
) {
  const registry = new ConnectorRegistry();
  registry.provider(registryFixture().providerOf('github')!);
  const host = await assemble(join(dir, name + '.db'), registry, undefined, sharedDb);
  const owner = await (
    await openSqliteLocalOwnerStore(host.db, {
      sessionTtlMs: 60_000,
      deviceName: 'isolated-auth-management',
      sealer: {
        activeKeyId: async () => 'isolated',
        seal: async (text, aad) => credentialBox.encrypt(text, Buffer.from(aad ?? [])),
        unseal: async (text, aad) => credentialBox.decrypt(text, Buffer.from(aad ?? []))
      }
    })
  ).ensure();
  const openControls = () => openRuntimePluginControls({ sqlite: host.db }, controlScope);
  const control = { controls: await openControls() };
  const definition = {
    ...registryFixture().authMethodOf('device-code')!,
    begin: async (handle: import('@keeco/connections').AttemptHandle) => {
      await handle.putSecret('device_code', 'managed-secret');
      return fixtureStep;
    }
  };
  const registration = () =>
    authMethodRegistration('@keeco/connections/auth-device-code', definition, control.controls);
  const openCompositionForMethod = () =>
    openComposition(host.ctx, [
      { id: 'managed-auth', name: '@keeco/connections/auth-device-code' }
    ]);
  let composition = openCompositionForMethod();
  await composition.mount(registration());
  const app = await host.host.auth!.saveAppFor(accountPrincipal, {
    providerId: 'github',
    appType: 'personal',
    clientType: 'public',
    clientId: name,
    redirectUris: []
  });
  const begin = () =>
    host.host.auth!.begin({
      scope,
      principal: accountPrincipal,
      initiatorKind: 'account',
      providerId: 'github',
      appId: app.appId,
      requestedScopes: []
    });
  return {
    host,
    control,
    definition,
    begin,
    actorId: owner.ownerId,
    entries: () => runtimeManagementEntries(composition.snapshot()),
    async restartControl() {
      await composition.dispose();
      control.controls = await openControls();
      composition = openCompositionForMethod();
      await composition.mount(registration());
    },
    async close() {
      await composition.dispose();
      if (sharedDb) {
        await host.fiber.dispose();
        await host.ctx.fiber.dispose();
      } else await dispose(host);
    }
  };
}

it('explicitly disables authentication, cancels pending attempts, preserves completed connections and reenables', async () => {
  const f = await managedAuthFixture('managed-disable');
  try {
    const complete = await f.begin();
    const result = await f.host.host.auth!.continue(complete.attemptId, scope, { kind: 'confirm' });
    if (!result.completed) throw new Error('fixture did not complete');
    const pending = await f.begin();
    expect(
      (await f.control.controls.change('keeco.auth.device-code', 0, false, 'disable', f.actorId))
        .status
    ).toBe('disabled');
    expect((await f.host.coreStore.attemptOf(pending.attemptId))?.status).toBe('cancelled');
    expect(
      await f.host.credentials.readRecord(
        tenantId,
        credentialKey('connection-attempt', pending.attemptId)
      )
    ).toBeUndefined();
    expect((await f.host.coreStore.connectionOf(result.connection.connectionId))?.status).toBe(
      'active'
    );
    expect(
      await f.host.credentials.readRecord(
        tenantId,
        credentialKey('connection', result.connection.connectionId)
      )
    ).toMatchObject({ accessToken: 'fixture-token' });
    await expect(f.begin()).rejects.toMatchObject({ code: 'auth_method_unavailable' });
    await f.control.controls.change('keeco.auth.device-code', 1, true, 'enable', f.actorId);
    expect((await f.host.coreStore.attemptOf((await f.begin()).attemptId))?.status).toBe('pending');
  } finally {
    await f.close();
  }
});

it('retries cancelled-attempt secret cleanup before reporting disabled after restart', async () => {
  const f = await managedAuthFixture('managed-recovery');
  try {
    const pending = await f.begin();
    const remove = vi
      .spyOn(f.host.credentials, 'deleteRecord')
      .mockRejectedValue(new Error('storage offline'));
    expect(
      (await f.control.controls.change('keeco.auth.device-code', 0, false, 'disable', f.actorId))
        .status
    ).toBe('failed');
    expect((await f.host.coreStore.attemptOf(pending.attemptId))?.status).toBe('cancelled');
    remove.mockRestore();
    await f.restartControl();
    expect((await f.control.controls.view('keeco.auth.device-code')).status).toBe('disabled');
    expect(
      await f.host.credentials.readRecord(
        tenantId,
        credentialKey('connection-attempt', pending.attemptId)
      )
    ).toBeUndefined();
  } finally {
    await f.close();
  }
});

it('waits for delayed admission cancellation before allowing its method to be reenabled', async () => {
  const f = await managedAuthFixture('managed-insert');
  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  let started!: () => void;
  const inserting = new Promise<void>((resolve) => {
    started = resolve;
  });
  const insert = f.host.coreStore.insertAttempt.bind(f.host.coreStore);
  let attemptId = '';
  vi.spyOn(f.host.coreStore, 'insertAttempt').mockImplementation(async (input) => {
    attemptId = input.attemptId;
    started();
    await gate;
    return insert(input);
  });
  try {
    const beginning = f.begin().catch((error: unknown) => error);
    await inserting;
    let stopped = false;
    const stopping = f.control.controls
      .change('keeco.auth.device-code', 0, false, 'disable', f.actorId)
      .then(() => {
        stopped = true;
      });
    await new Promise((resolve) => setTimeout(resolve, 30));
    const beforeRelease = stopped;
    release();
    await stopping;
    await f.control.controls.change('keeco.auth.device-code', 1, true, 'enable', f.actorId);
    expect(await beginning).toMatchObject({ code: 'auth_method_unavailable' });
    expect(beforeRelease).toBe(false);
    expect(await f.host.coreStore.attemptOf(attemptId)).toBeNull();
  } finally {
    release();
    await f.close();
  }
});

it('does not let a late authentication hook publish after disabling and reenabling its method', async () => {
  const f = await managedAuthFixture('managed-hook');
  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  let started!: () => void;
  const entering = new Promise<void>((resolve) => {
    started = resolve;
  });
  const complete = f.definition.continue;
  f.definition.continue = async (...args) => {
    started();
    await gate;
    return complete(...args);
  };
  try {
    const pending = await f.begin();
    const continuing = f.host.host
      .auth!.continue(pending.attemptId, scope, { kind: 'confirm' })
      .catch((error: unknown) => error);
    await entering;
    await f.control.controls.change('keeco.auth.device-code', 0, false, 'disable', f.actorId);
    await f.control.controls.change('keeco.auth.device-code', 1, true, 'enable', f.actorId);
    release();
    expect(await continuing).toBeInstanceOf(Error);
    expect((await f.host.coreStore.attemptOf(pending.attemptId))?.status).toBe('cancelled');
  } finally {
    release();
    await f.close();
  }
});

it('keeps pending authorization across ordinary managed-fiber restart', async () => {
  const f = await managedAuthFixture('managed-shutdown');
  try {
    const pending = await f.begin();
    await f.restartControl();
    expect((await f.host.coreStore.attemptOf(pending.attemptId))?.status).toBe('pending');
    expect(
      await f.host.credentials.readRecord(
        tenantId,
        credentialKey('connection-attempt', pending.attemptId)
      )
    ).toEqual({ device_code: 'managed-secret' });
    expect((await f.control.controls.view('keeco.auth.device-code')).status).toBe('enabled');
  } finally {
    await f.close();
  }
});

it('enforces disabled intent in another live host sharing the control store', async () => {
  const first = await managedAuthFixture('managed-multihost');
  const second = await managedAuthFixture('managed-multihost', first.host.db);
  try {
    await first.control.controls.change(
      'keeco.auth.device-code',
      0,
      false,
      'disable',
      first.actorId
    );
    await expect(second.begin()).rejects.toThrow();
  } finally {
    await second.close();
    await first.close();
  }
});

it('authorizes managed auth changes through the existing HTTP interface and preserves failed intent across full reopen', async () => {
  let f = await managedAuthFixture('managed-http');
  const api = Fastify();
  let canManage = false;
  registerRuntimePluginManagement(api, {
    controls: f.control.controls,
    entries: f.entries,
    scopeLabel: '此设备',
    actor: () => ({ ownerId: f.actorId }),
    authorize: async () => canManage
  });
  try {
    const pending = await f.begin();
    const body = {
      key: 'keeco.auth.device-code',
      enabled: false,
      expectedRevision: 0,
      idempotencyKey: 'disable-via-http'
    };
    const denied = await api.inject({
      method: 'POST',
      url: '/api/v1/runtime-plugins/controls',
      payload: body
    });
    expect(denied.statusCode).toBe(403);
    expect((await f.host.coreStore.attemptOf(pending.attemptId))?.status).toBe('pending');
    canManage = true;
    const listed = await api.inject('/api/v1/runtime-plugins/controls');
    expect(listed.json().entries).toContainEqual(
      expect.objectContaining({ key: body.key, name: '设备码授权', status: 'enabled' })
    );
    const remove = vi
      .spyOn(f.host.credentials, 'deleteRecord')
      .mockRejectedValue(new Error('storage offline'));
    const failed = await api.inject({
      method: 'POST',
      url: '/api/v1/runtime-plugins/controls',
      payload: body
    });
    expect(failed.json().status).toBe('failed');
    await expect(
      f.control.controls.change(body.key, 1, true, 'too-early', f.actorId)
    ).rejects.toThrow();
    expect((await f.control.controls.view(body.key)).enabled).toBe(false);
    remove.mockRestore();
    await api.close();
    await f.close();
    f = await managedAuthFixture('managed-http');
    expect((await f.control.controls.view(body.key)).status).toBe('disabled');
    expect((await f.host.coreStore.attemptOf(pending.attemptId))?.status).toBe('cancelled');
    expect(
      await f.host.credentials.readRecord(
        tenantId,
        credentialKey('connection-attempt', pending.attemptId)
      )
    ).toBeUndefined();
    await f.control.controls.change(body.key, 1, true, 'enable-after-recovery', f.actorId);
    expect((await f.control.controls.view(body.key)).status).toBe('enabled');
  } finally {
    await api.close();
    await f.close();
  }
});

it('does not cancel pending authorization owned by another control scope in the same database', async () => {
  const first = await managedAuthFixture('scope-boundary', undefined, 'scope-a');
  const second = await managedAuthFixture('scope-boundary', first.host.db, 'scope-b');
  try {
    const a = await first.begin();
    const b = await second.begin();
    await first.control.controls.change(
      'keeco.auth.device-code',
      0,
      false,
      'disable',
      first.actorId
    );
    expect((await first.host.coreStore.attemptOf(a.attemptId))?.status).toBe('cancelled');
    expect((await second.host.coreStore.attemptOf(b.attemptId))?.status).toBe('pending');
    expect(
      await second.host.credentials.readRecord(
        tenantId,
        credentialKey('connection-attempt', b.attemptId)
      )
    ).toEqual({ device_code: 'managed-secret' });
    expect(
      (await second.host.host.auth!.continue(b.attemptId, scope, { kind: 'confirm' })).completed
    ).toBe(true);
  } finally {
    await second.close();
    await first.close();
  }
});

it('cannot recreate attempt secrets from another host after disabled cleanup, even if late cleanup fails', async () => {
  const first = await managedAuthFixture('secret-publication');
  const second = await managedAuthFixture('secret-publication', first.host.db);
  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  let started!: () => void;
  const writing = new Promise<void>((resolve) => {
    started = resolve;
  });
  let held = false;
  const hold = async () => {
    if (!held) {
      held = true;
      started();
      await gate;
    }
  };
  const modify = second.host.credentials.modifyRecord.bind(second.host.credentials);
  const prepare = second.host.credentials.prepareRecord.bind(second.host.credentials);
  const write = vi
    .spyOn(second.host.credentials, 'modifyRecord')
    .mockImplementation(async (...args) => {
      await hold();
      return modify(...args);
    });
  const preparing = vi
    .spyOn(second.host.credentials, 'prepareRecord')
    .mockImplementation(async (...args) => {
      const result = await prepare(...args);
      await hold();
      return result;
    });
  let attemptId = '';
  const insert = second.host.coreStore.insertAttempt.bind(second.host.coreStore);
  vi.spyOn(second.host.coreStore, 'insertAttempt').mockImplementation(async (input) => {
    attemptId = input.attemptId;
    return insert(input);
  });
  try {
    const pending = second.begin().catch((error: unknown) => error);
    await writing;
    expect(
      (
        await first.control.controls.change(
          'keeco.auth.device-code',
          0,
          false,
          'disable',
          first.actorId
        )
      ).status
    ).toBe('disabled');
    const cleanup = vi
      .spyOn(second.host.credentials, 'deleteRecord')
      .mockRejectedValue(new Error('late cleanup offline'));
    release();
    expect(await pending).toBeInstanceOf(Error);
    expect((await first.host.coreStore.attemptOf(attemptId))?.status).toBe('cancelled');
    const payload = await first.host.credentials.readRecord(
      tenantId,
      credentialKey('connection-attempt', attemptId)
    );
    cleanup.mockRestore();
    expect(payload).toBeUndefined();
  } finally {
    release();
    write.mockRestore();
    preparing.mockRestore();
    await second.close();
    await first.close();
  }
});

it('merges concurrent attempt secret fields without losing either write', async () => {
  const f = await managedAuthFixture('secret-cas');
  f.definition.begin = async (handle) => {
    await Promise.all([handle.putSecret('left', 'one'), handle.putSecret('right', 'two')]);
    return fixtureStep;
  };
  try {
    const pending = await f.begin();
    expect(
      await f.host.credentials.readRecord(
        tenantId,
        credentialKey('connection-attempt', pending.attemptId)
      )
    ).toEqual({ left: 'one', right: 'two' });
    expect((await f.host.coreStore.attemptOf(pending.attemptId))?.secretRevision).toBe(2);
  } finally {
    await f.close();
  }
});

it('preserves unbound historical attempts without assigning or cancelling another host scope', async () => {
  const f = await managedAuthFixture('historical-scope');
  try {
    const pending = await f.begin();
    await f.host.db.query('UPDATE connection_auth_attempts SET method_control=NULL WHERE id=?', [
      pending.attemptId
    ]);
    await expect(
      f.host.host.auth!.continue(pending.attemptId, scope, { kind: 'confirm' })
    ).rejects.toMatchObject({ code: 'attempt_not_pending' });
    await f.control.controls.change('keeco.auth.device-code', 0, false, 'disable', f.actorId);
    expect((await f.host.coreStore.attemptOf(pending.attemptId))?.status).toBe('pending');
    expect(
      await f.host.credentials.readRecord(
        tenantId,
        credentialKey('connection-attempt', pending.attemptId)
      )
    ).toEqual({ device_code: 'managed-secret' });
    await f.host.host.auth!.cancel(pending.attemptId, scope);
    expect((await f.host.coreStore.attemptOf(pending.attemptId))?.status).toBe('cancelled');
  } finally {
    await f.close();
  }
});
