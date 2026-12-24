import { mkdtemp, rm } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { afterEach, expect, it, vi } from 'vitest';
import { Context } from '@keeco/cordis';
import { newEntityId } from '@keeco/ids';
import { SqliteDatabase } from '@keeco/storage';
import { credentialKey } from '@keeco/credentials';
import { SecretsBox, generateMasterKey } from '@keeco/secrets';
import type { HostFacts, Principal } from '@keeco/contracts';
import {
  setConnectionModuleAccess,
  ConnectionAuthService,
  ConnectionInvocationService,
  ConnectionRefreshService,
  ConnectorRegistry,
  EgressService,
  openSqliteConnectionCoreStore,
  createSecretInputAuthMethod,
  createOAuthPkceAuthMethod,
  createDeviceCodeAuthMethod
} from '@keeco/connections';
import { createFeishuMcpConnector } from '../packages/plugins/src/modules/feishu/provider/mcp.js';
import { catalogByName } from '../packages/plugins/src/modules/feishu/provider/catalog.js';
import { feishuProviderDefinition } from '../packages/plugins/src/modules/feishu/provider/provider.js';
import { createFeishuNativeCalendarConnector } from '../packages/plugins/src/modules/feishu/provider/calendar.js';
import { createFeishuApi } from '../packages/plugins/src/modules/feishu/connection/api.js';
import { openSqliteCredentialStore } from './helpers/local-stores.js';

const cleanup: (() => Promise<unknown>)[] = [];
afterEach(async () => {
  for (const close of cleanup.splice(0).reverse()) await close();
});
const origin = 'https://open.feishu.cn/open-apis';
const tokenUrl = 'https://accounts.feishu.cn/oauth/v3/token';
const oauthScopes = ['calendar:calendar:read', 'offline_access'];
const tokenBody = () => ({
  code: 0,
  access_token: 'isolated-user-token',
  token_type: 'Bearer',
  expires_in: 3600,
  refresh_token: 'isolated-refresh',
  refresh_token_expires_in: 86400,
  scope: oauthScopes.join(' ')
});
async function fixture(profile: 'web' | 'desktop' = 'web', confidentialAppStorage = false) {
  const root = await mkdtemp(join(tmpdir(), 'keeco-feishu-native-'));
  cleanup.push(() => rm(root, { recursive: true, force: true }));
  const database = await SqliteDatabase.open(join(root, 'isolated.sqlite'));
  cleanup.push(() => database.close());
  const core = await openSqliteConnectionCoreStore(database);
  const credentials = await openSqliteCredentialStore(
    database,
    new SecretsBox({ masterKey: generateMasterKey() })
  );
  const context = new Context();
  cleanup.push(() => context.fiber.dispose());
  const egress = new EgressService(context);
  const registry = new ConnectorRegistry();
  const state = {
    user: {
      code: 0,
      data: { open_id: 'external-user', tenant_key: 'external-tenant', name: 'Owner' }
    } as unknown,
    pagination: false,
    allowed: true,
    sent: [] as Request[],
    beforeSend: async () => {},
    afterRead: async () => {},
    tokenBody: tokenBody() as Record<string, unknown>,
    tokenStatus: 200,
    accessToken: 'isolated-user-token',
    clientId: 'cli_isolated',
    afterToken: async () => {},
    challenge: {
      device_code: 'isolated-device-code',
      user_code: 'ABCD-EFGH',
      verification_uri: 'https://accounts.feishu.cn/device',
      verification_uri_complete: 'https://accounts.feishu.cn/device?user_code=ABCD-EFGH',
      expires_in: 240,
      interval: 1
    }
  };
  const withdraw = registry.provider({
    ...feishuProviderDefinition(),
    transport: {
      async prepare() {
        await state.beforeSend();
        return {
          async send(request) {
            state.sent.push(request);
            if (request.url === 'https://accounts.feishu.cn/oauth/v1/device_authorization') {
              expect(request.headers.get('authorization')).toBe(
                `Basic ${Buffer.from(`${state.clientId}:isolated-app-secret`).toString('base64')}`
              );
              return Response.json(state.challenge);
            }
            if (request.url === tokenUrl) {
              expect(request.headers.get('authorization')).toBeNull();
              await state.afterToken();
              return Response.json(state.tokenBody, { status: state.tokenStatus });
            }
            expect(request.headers.get('authorization')).toBe(`Bearer ${state.accessToken}`);
            if (request.url === `${origin}/authen/v1/user_info`) return Response.json(state.user);
            const url = new URL(request.url);
            if (url.pathname !== '/open-apis/calendar/v4/calendars')
              throw new Error('Unexpected endpoint');
            await state.afterRead();
            return Response.json({
              code: 0,
              data: {
                calendar_list: [
                  {
                    calendar_id: 'external-calendar',
                    summary: 'Work',
                    type: 'primary',
                    role: 'owner'
                  }
                ],
                has_more: state.pagination && !url.searchParams.has('page_token'),
                page_token: 'next'
              }
            });
          }
        };
      }
    }
  });
  registry.connector(createFeishuNativeCalendarConnector());
  registry.authMethod(createSecretInputAuthMethod());
  registry.authMethod(createOAuthPkceAuthMethod());
  registry.authMethod(createDeviceCodeAuthMethod());
  const scope = { tenantId: newEntityId(), userId: newEntityId() };
  const principal: Principal = {
    kind: 'account',
    accountId: newEntityId(),
    scope,
    proof: { kind: 'session', sessionId: newEntityId() }
  };
  const hostFacts: HostFacts = {
    profile,
    platform: 'linux',
    arch: 'arm64',
    publicIngress: true,
    loopbackCallback: false,
    keystore: profile === 'web' ? 'server-kms' : 'keychain',
    confidentialAppStorage,
    clis: {}
  };
  const app = await core.saveApp({
    providerId: 'feishu',
    appType: 'enterprise',
    clientType: 'confidential',
    clientId: 'cli_isolated',
    tenantId: scope.tenantId,
    redirectUris: ['https://keeco.example/api/v1/connections/callback']
  });
  await credentials.modifyRecord(scope.tenantId, credentialKey('provider-app', app.appId), () => ({
    clientSecret: 'isolated-app-secret'
  }));
  const auth = new ConnectionAuthService({ registry, store: core, credentials, hostFacts, egress });
  cleanup.push(() => auth.close());
  const recoverAuth = async () => {
    await auth.close();
    const next = new ConnectionAuthService({
      registry,
      store: core,
      credentials,
      hostFacts,
      egress
    });
    cleanup.push(() => next.close());
    await next.recoverPending();
    return next;
  };
  const refresh = new ConnectionRefreshService({ registry, store: core, credentials, egress });
  cleanup.push(() => refresh.close());
  const beginOAuth = () =>
    auth.begin({
      providerId: 'feishu',
      appId: app.appId,
      authMethod: 'oauth-pkce',
      principal,
      scope,
      initiatorKind: 'account',
      requestedScopes: oauthScopes
    });
  const beginDevice = (appId = app.appId) =>
    auth.begin({
      providerId: 'feishu',
      appId,
      authMethod: 'device-code',
      principal,
      scope,
      initiatorKind: 'account',
      requestedScopes: oauthScopes
    });
  const completeOAuth = async () => {
    const start = await beginOAuth();
    if (start.step.kind !== 'open-url') throw new Error('Expected OAuth redirect');
    const url = new URL(start.step.url);
    const complete = await auth.continue(start.attemptId, scope, {
      kind: 'callback',
      query: { code: 'isolated-code', state: url.searchParams.get('state')! }
    });
    if (!complete.completed) throw new Error('Expected OAuth completion');
    return { id: complete.connection.connectionId, url };
  };
  const connect = async (requestedScopes = ['calendar:calendar:read'], connectionId?: string) => {
    state.tokenBody = { ...tokenBody(), scope: requestedScopes.join(' ') };
    const start = await auth.begin({
      providerId: 'feishu',
      appId: app.appId,
      authMethod: 'oauth-pkce',
      principal,
      scope,
      initiatorKind: 'account',
      requestedScopes,
      ...(connectionId ? { connectionId } : {})
    });
    if (start.step.kind !== 'open-url') throw new Error('Expected OAuth redirect');
    const complete = await auth.continue(start.attemptId, scope, {
      kind: 'callback',
      query: {
        code: 'isolated-code',
        state: new URL(start.step.url).searchParams.get('state')!
      }
    });
    if (!complete.completed) throw new Error('Expected completed connection');
    state.sent.length = 0;
    return complete.connection.connectionId;
  };
  const resources: string[] = [];
  const service = new ConnectionInvocationService({
    registry,
    store: core,
    credentials,
    hostFacts,
    egress,
    refresh,
    authorization: {
      async authorize(request) {
        resources.push(request.resource.type);
        return state.allowed
          ? {
              effect: 'allow',
              decisionId: newEntityId(),
              policyVersion: 'isolated',
              expiresAt: null,
              obligations: []
            }
          : { effect: 'deny', decisionId: newEntityId(), reason: 'isolated_refusal' };
      }
    }
  });
  const invoke = (
    connectionId: string,
    operationId = 'list-calendars',
    operationVersion = '2.0.0'
  ) =>
    service.invoke({
      scope,
      principal,
      connectionId,
      connectorId: 'feishu-calendar',
      operationId,
      input: {},
      call: { runId: 'isolated-run', callId: 'isolated-call', operationVersion }
    });
  return {
    core,
    credentials,
    scope,
    app,
    state,
    connect,
    invoke,
    egress,
    resources,
    withdraw,
    registry,
    service,
    setAuthMethod: (connectionId: string, authMethod: string) =>
      database.query('UPDATE connections SET auth_method=? WHERE id=?', [authMethod, connectionId]),
    auth,
    beginOAuth,
    completeOAuth,
    refresh,
    beginDevice,
    recoverAuth,
    principal
  };
}

it.each(['web', 'desktop'] as const)(
  'discovers and uses a live OAuth grant through the %s MCP host until disabled',
  async (profile) => {
    const f = await fixture(profile, profile === 'desktop');
    const mcp = createFeishuMcpConnector();
    const catalog = vi.fn(async (req: Request) => {
      expect(req.url).toBe(mcp.publicCatalog!.baseUrl + 'manifest.json');
      expect(req.headers.has('authorization')).toBe(false);
      return new Response(null, { status: 503 });
    });
    mcp.publicCatalog!.transport.prepare = async () => ({ send: catalog });
    f.registry.connector(mcp);
    const connectionId = await f.connect();
    const name = 'calendar.list';
    const access = (enabled: boolean) =>
      setConnectionModuleAccess(
        f.credentials,
        f.scope.tenantId,
        connectionId,
        catalogByName.get(name)!.id,
        enabled
      );
    const invoke = (operationId: string, input: Record<string, unknown>) =>
      f.service.invoke({
        scope: f.scope,
        principal: f.principal,
        connectionId,
        connectorId: 'feishu-mcp',
        operationId,
        input,
        call: { runId: 'isolated-run', callId: newEntityId(), operationVersion: '1.0.0' }
      });
    await expect(invoke('discover', {})).resolves.toMatchObject({ output: { tools: [] } });
    expect(catalog).not.toHaveBeenCalled();
    await setConnectionModuleAccess(
      f.credentials,
      f.scope.tenantId,
      connectionId,
      'mcp-auto',
      true
    );
    await expect(invoke('discover', { name })).resolves.toMatchObject({
      output: { capability: 'connector.feishu-mcp.catalog-read', inputSchema: { type: 'object' } }
    });
    expect(f.state.sent).toHaveLength(0);
    const args = { name, arguments: {} };
    await expect(invoke('catalog-read', args)).resolves.toMatchObject({
      output: { structuredContent: { calendar_list: [{ calendar_id: 'external-calendar' }] } }
    });
    expect(catalog).toHaveBeenCalledTimes(1);
    await access(false);
    await expect(invoke('catalog-read', args)).rejects.toThrow();
    expect(f.state.sent).toHaveLength(1);
  }
);

it('enforces KeeCo module denial at invocation and before network dispatch, even after OAuth renewal', async () => {
  const f = await fixture();
  const id = await f.connect();
  const access = (module: string, enabled: boolean) =>
    setConnectionModuleAccess(f.credentials, f.scope.tenantId, id, module, enabled);
  await access('documents', false);
  await expect(f.invoke(id)).resolves.toMatchObject({ outcome: 'succeeded' });
  await access('calendar', false);
  expect(await f.connect(oauthScopes, id)).toBe(id);
  await expect(f.invoke(id)).rejects.toMatchObject({ code: 'connection_scope' });
  expect(f.state.sent).toHaveLength(0);
  await access('calendar', true);
  f.state.beforeSend = () => access('calendar', false);
  await expect(f.invoke(id)).rejects.toThrow();
  expect(f.state.sent).toHaveLength(0);
  f.state.beforeSend = async () => {};
  await access('calendar', true);
  await expect(f.invoke(id)).resolves.toMatchObject({ outcome: 'succeeded' });
});

it('uses the shared persisted device-code attempt to connect a trusted Web app', async () => {
  const f = await fixture();
  const start = await f.beginDevice();
  expect(start.step).toMatchObject({ kind: 'show-code', userCode: 'ABCD-EFGH', intervalSec: 1 });
  expect(JSON.stringify(start.step)).not.toMatch(/isolated-app-secret|isolated-device-code/);
  const begin = f.state.sent[0]!;
  expect(new URLSearchParams(await begin.text()).get('scope')).toBe(oauthScopes.join(' '));
  await vi.waitFor(
    async () => {
      expect((await f.core.attemptOf(start.attemptId))?.status).toBe('completed');
    },
    { timeout: 4000, interval: 20 }
  );
  const record = await f.core.attemptOf(start.attemptId);
  const id = record!.connectionId!;
  const token = f.state.sent.find((request) => request.url === tokenUrl)!;
  expect(Object.fromEntries(new URLSearchParams(await token.text()))).toEqual({
    client_id: 'cli_isolated',
    client_secret: 'isolated-app-secret',
    grant_type: 'urn:ietf:params:oauth:grant-type:device_code',
    device_code: 'isolated-device-code'
  });
  expect(await f.core.connectionOf(id)).toMatchObject({
    authMethod: 'device-code',
    grantedScopes: oauthScopes
  });
  expect((await f.invoke(id)).outcome).toBe('succeeded');
  expect(
    await f.credentials.readRecord(
      f.scope.tenantId,
      credentialKey('connection-attempt', start.attemptId)
    )
  ).toBeUndefined();
  expect(JSON.stringify(f.egress.auditLog())).not.toMatch(
    /isolated-app-secret|isolated-device-code/
  );
});

it('does not enable a confidential Feishu device flow on a desktop host', async () => {
  const f = await fixture('desktop');
  await expect(f.beginDevice()).rejects.toMatchObject({ code: 'app_confidential_unsupported' });
  expect(f.state.sent).toEqual([]);
});

it('lets an account register its own Feishu app without enterprise membership and keeps ownership enforced', async () => {
  const f = await fixture();
  const app = await f.auth.saveAppFor(f.principal, {
    providerId: 'feishu',
    appType: 'personal',
    clientType: 'confidential',
    clientId: 'cli_personal',
    clientSecret: 'isolated-app-secret',
    redirectUris: []
  });
  f.state.clientId = 'cli_personal';
  const start = await f.beginDevice(app.appId);
  await vi.waitFor(
    async () => {
      expect((await f.core.attemptOf(start.attemptId))?.status).toBe('completed');
    },
    { timeout: 4000, interval: 20 }
  );
  await expect(
    f.auth.begin({
      providerId: 'feishu',
      appId: app.appId,
      authMethod: 'device-code',
      principal: { ...f.principal, accountId: newEntityId() },
      scope: f.scope,
      initiatorKind: 'account',
      requestedScopes: oauthScopes
    })
  ).rejects.toMatchObject({ code: 'app_missing' });
});

it('preserves device backoff on clean restart and releases its owned polling lease', async () => {
  const f = await fixture();
  f.state.tokenStatus = 400;
  f.state.tokenBody = { error: 'slow_down' };
  const start = await f.beginDevice();
  await vi.waitFor(
    async () => {
      expect((await f.core.attemptOf(start.attemptId))?.lastStep).toMatchObject({
        kind: 'show-code',
        intervalSec: 6
      });
    },
    { timeout: 4000, interval: 20 }
  );
  await f.auth.close();
  expect(await f.core.attemptOf(start.attemptId)).toMatchObject({
    status: 'pending',
    leaseOwner: null,
    leaseUntil: null
  });
  f.state.tokenBody = tokenBody();
  f.state.tokenStatus = 200;
  await f.recoverAuth();
  expect((await f.core.attemptOf(start.attemptId))?.lastStep).toMatchObject({ intervalSec: 6 });
  await vi.waitFor(
    async () => {
      expect((await f.core.attemptOf(start.attemptId))?.status).toBe('completed');
    },
    { timeout: 9000, interval: 50 }
  );
  expect(f.state.sent.filter((request) => request.url === tokenUrl)).toHaveLength(2);
}, 15000);

it('keeps a device attempt recoverable after a transient token endpoint outage', async () => {
  const f = await fixture();
  f.state.tokenStatus = 503;
  f.state.tokenBody = { code: 20072, error: 'temporarily_unavailable' };
  const start = await f.beginDevice();
  await vi.waitFor(
    async () => {
      expect(f.state.sent.filter((request) => request.url === tokenUrl)).toHaveLength(1);
      expect((await f.core.attemptOf(start.attemptId))?.leaseOwner).toBeNull();
    },
    { timeout: 4000, interval: 20 }
  );
  expect((await f.core.attemptOf(start.attemptId))?.status).toBe('pending');
  f.state.tokenStatus = 200;
  f.state.tokenBody = tokenBody();
  await f.recoverAuth();
  await vi.waitFor(
    async () => {
      expect((await f.core.attemptOf(start.attemptId))?.status).toBe('completed');
    },
    { timeout: 4000, interval: 20 }
  );
}, 10000);

it('rejects manual Feishu tokens before creating an authorization attempt or sending requests', async () => {
  const f = await fixture();
  await expect(
    f.auth.begin({
      providerId: 'feishu',
      appId: f.app.appId,
      authMethod: 'secret-input',
      principal: f.principal,
      scope: f.scope,
      initiatorKind: 'account',
      requestedScopes: ['calendar:calendar:read', 'calendar:calendar.event:delete']
    })
  ).rejects.toMatchObject({ code: 'auth_method_unavailable' });
  expect(await f.core.listPendingAttempts()).toEqual([]);
  expect(await f.core.listConnections(f.scope.tenantId, f.scope.userId)).toEqual([]);
  expect(f.state.sent).toEqual([]);
});

it.each([{ token: 'manual-token' }, { accessToken: 'manual-token' }])(
  'rejects manual credential payloads even when external user identity was verified: %j',
  async (credential) => {
    await expect(
      Promise.resolve().then(() =>
        feishuProviderDefinition().hooks.buildCredential!(credential, {
          subject: 'external-user',
          tenantKey: 'external-tenant',
          label: 'Owner',
          authMethod: 'oauth-pkce',
          grantedScopes: [],
          expiresAt: null,
          signal: new AbortController().signal,
          app: { clientId: 'cli_isolated', clientSecret: 'isolated-app-secret' }
        })
      )
    ).rejects.toThrow();
  }
);

it('rejects a pre-upgrade pending manual renewal while preserving the stored OAuth credential', async () => {
  const f = await fixture();
  const id = await f.connect();
  const before = await f.core.connectionOf(id);
  const key = credentialKey('connection', id);
  const credential = await f.credentials.readRecord(f.scope.tenantId, key);
  const provider = f.registry.providerOf('feishu')!;
  f.withdraw();
  const withdrawLegacy = f.registry.provider({
    ...provider,
    authMethods: [...provider.authMethods, 'secret-input']
  });
  const pending = await f.auth.begin({
    providerId: 'feishu',
    appId: f.app.appId,
    connectionId: id,
    authMethod: 'secret-input',
    principal: f.principal,
    scope: f.scope,
    initiatorKind: 'account',
    requestedScopes: ['calendar:calendar:read', 'calendar:calendar.event:delete']
  });
  withdrawLegacy();
  f.registry.provider(provider);
  await expect(
    f.auth.continue(pending.attemptId, f.scope, {
      kind: 'secrets',
      values: { token: 'isolated-user-token' }
    })
  ).rejects.toMatchObject({ code: 'account_info_failed' });
  expect((await f.core.attemptOf(pending.attemptId))?.status).toBe('failed');
  expect(await f.core.connectionOf(id)).toEqual(before);
  expect(await f.credentials.readRecord(f.scope.tenantId, key)).toEqual(credential);
});

it('keeps the app secret only with its app and injects the verified user token at egress', async () => {
  const f = await fixture();
  const id = await f.connect();
  const credential = await f.credentials.readRecord(
    f.scope.tenantId,
    credentialKey('connection', id)
  );
  expect(credential).toMatchObject({ token: 'isolated-user-token' });
  expect(JSON.stringify(credential)).not.toMatch(
    /isolated-app-secret|clientSecret|clientId|scopes/
  );
  expect(
    await f.credentials.readRecord(f.scope.tenantId, credentialKey('provider-app', f.app.appId))
  ).toEqual({ clientSecret: 'isolated-app-secret' });
  expect((await f.invoke(id)).output).toEqual({
    calendars: [{ id: 'external-calendar', title: 'Work' }],
    coverage: { total: 1, returned: 1 }
  });
  expect(new Set(f.resources)).toEqual(new Set(['feishu.calendar']));
  expect(
    f.egress
      .auditLog()
      .filter((entry) => entry.activity === 'agent-call' && entry.outcome === 'response')
  ).toEqual(
    expect.arrayContaining([
      expect.objectContaining({
        operation: 'list-calendars',
        operationVersion: '2.0.0',
        connectionId: id
      })
    ])
  );
  expect(JSON.stringify(f.egress.auditLog())).not.toMatch(
    /isolated-user-token|isolated-app-secret/
  );
});

it('requires OAuth renewal for an active historical manual-token source without sending or changing its credential', async () => {
  const f = await fixture();
  const id = await f.connect();
  await f.setAuthMethod(id, 'secret-input');
  const before = await f.core.connectionOf(id);
  const key = credentialKey('connection', id);
  const credential = await f.credentials.readRecord(f.scope.tenantId, key);
  expect(
    await f.service.prepare({
      principal: f.principal,
      connectorId: 'feishu-calendar',
      operationId: 'list-calendars',
      connectionId: id
    })
  ).toMatchObject({ kind: 'required', requirement: { reason: 'reauth' } });
  await expect(f.invoke(id)).rejects.toMatchObject({ code: 'connection_reauth' });
  expect(f.state.sent).toEqual([]);
  expect(await f.core.connectionOf(id)).toEqual(before);
  expect(await f.credentials.readRecord(f.scope.tenantId, key)).toEqual(credential);
  expect(await f.connect(['calendar:calendar:read'], id)).toBe(id);
  expect(await f.core.connectionOf(id)).toMatchObject({
    authMethod: 'oauth-pkce',
    externalAccountId: before!.externalAccountId
  });
  expect((await f.invoke(id)).outcome).toBe('succeeded');
});

it('rechecks Feishu credential provenance after transport preparation and before the actual request', async () => {
  const f = await fixture();
  const id = await f.connect();
  const key = credentialKey('connection', id);
  const before = await f.credentials.readRecord(f.scope.tenantId, key);
  f.state.beforeSend = async () => {
    await f.setAuthMethod(id, 'secret-input');
  };
  await expect(f.invoke(id)).rejects.toMatchObject({ code: 'connection_reauth' });
  expect(f.state.sent).toEqual([]);
  expect(await f.credentials.readRecord(f.scope.tenantId, key)).toEqual(before);
});

it('preserves PAT invocation for another provider without a credential provenance hook', async () => {
  const f = await fixture();
  let sent = 0;
  f.registry.provider({
    id: 'isolated-pat',
    title: 'Isolated PAT',
    appTypes: ['personal'],
    clientTypes: ['public'],
    authMethods: ['secret-input'],
    applicationRequired: false,
    scopes: { read: { title: 'Read', dataClasses: ['personal-read'] } },
    endpoints: { origins: ['https://pat.example'] },
    hooks: {},
    transport: {
      async prepare() {
        return {
          async send(request) {
            expect(request.headers.get('authorization')).toBe('Bearer isolated-pat-token');
            sent++;
            return Response.json({ value: 'isolated-data' });
          }
        };
      }
    }
  });
  f.registry.connector({
    id: 'isolated-pat-reader',
    provider: 'isolated-pat',
    version: '1.0.0',
    operations: [
      {
        id: 'read',
        title: 'Read',
        version: '1.0.0',
        effect: 'none',
        requiredScopes: ['read'],
        dataClasses: ['personal-read'],
        resourceType: 'isolated.data',
        inputSchema: {},
        timeoutMs: 5000
      }
    ],
    async invoke(_operation, _input, exec) {
      return (await exec.fetch('https://pat.example/data')).json();
    }
  });
  const start = await f.auth.begin({
    providerId: 'isolated-pat',
    authMethod: 'secret-input',
    principal: f.principal,
    scope: f.scope,
    initiatorKind: 'account',
    requestedScopes: ['read']
  });
  const complete = await f.auth.continue(start.attemptId, f.scope, {
    kind: 'secrets',
    values: { token: 'isolated-pat-token' }
  });
  if (!complete.completed) throw new Error('Expected PAT completion');
  const connectionId = complete.connection.connectionId;
  expect(
    await f.service.prepare({
      principal: f.principal,
      connectorId: 'isolated-pat-reader',
      operationId: 'read',
      connectionId
    })
  ).toMatchObject({ kind: 'ready' });
  expect(
    (
      await f.service.invoke({
        principal: f.principal,
        scope: f.scope,
        connectorId: 'isolated-pat-reader',
        operationId: 'read',
        connectionId,
        input: {},
        call: { runId: 'isolated-run', callId: 'isolated-pat-call', operationVersion: '1.0.0' }
      })
    ).output
  ).toEqual({ value: 'isolated-data' });
  expect(sent).toBe(1);
});

it('exchanges OAuth v3 with PKCE and persists only actual token scopes and lifetimes', async () => {
  const f = await fixture();
  f.state.tokenBody = { ...tokenBody(), scope: 'calendar:calendar:read' };
  const started = Date.now();
  const { id, url } = await f.completeOAuth();
  expect(`${url.origin}${url.pathname}`).toBe(
    'https://accounts.feishu.cn/open-apis/authen/v1/authorize'
  );
  expect(url.searchParams.get('client_id')).toBe('cli_isolated');
  expect(url.searchParams.get('code_challenge_method')).toBe('S256');
  const tokenRequest = f.state.sent.find((request) => request.url === tokenUrl)!;
  expect(tokenRequest.method).toBe('POST');
  expect(tokenRequest.headers.get('content-type')).toBe('application/x-www-form-urlencoded');
  const params = new URLSearchParams(await tokenRequest.text());
  expect(params.get('client_secret')).toBe('isolated-app-secret');
  expect(params.get('client_id')).toBe('cli_isolated');
  expect(params.get('grant_type')).toBe('authorization_code');
  expect(params.get('redirect_uri')).toBe(url.searchParams.get('redirect_uri'));
  expect(createHash('sha256').update(params.get('code_verifier')!).digest('base64url')).toBe(
    url.searchParams.get('code_challenge')
  );
  const row = await f.core.connectionOf(id);
  expect(row?.grantedScopes).toEqual(['calendar:calendar:read']);
  expect(Date.parse(row!.expiresAt!)).toBeGreaterThanOrEqual(started + 3_600_000);
  expect(Date.parse(row!.expiresAt!)).toBeLessThanOrEqual(Date.now() + 3_600_000);
  const credential = await f.credentials.readRecord(
    f.scope.tenantId,
    credentialKey('connection', id)
  );
  expect(credential).toMatchObject({
    token: 'isolated-user-token',
    refreshToken: 'isolated-refresh'
  });
  expect(JSON.stringify(credential)).not.toContain('isolated-app-secret');
  expect(JSON.stringify(f.egress.auditLog())).not.toMatch(
    /isolated-user-token|isolated-app-secret|isolated-refresh/
  );
  expect((await f.invoke(id)).outcome).toBe('succeeded');
});

it.each(['calendar:calendar.event:update', 'calendar:calendar.event:delete'])(
  'declares %s for explicit OAuth authorization without enabling a writer',
  async (writeScope) => {
    const f = await fixture();
    const declaration = f.registry.providerOf('feishu')!.scopes[writeScope];
    expect(declaration).toBeDefined();
    expect(declaration!.dataClasses).toEqual(
      expect.arrayContaining(['personal-write', 'enterprise-write', 'external-write'])
    );
    const requestedScopes = ['calendar:calendar:read', writeScope];
    const start = await f.auth.begin({
      providerId: 'feishu',
      appId: f.app.appId,
      authMethod: 'oauth-pkce',
      principal: f.principal,
      scope: f.scope,
      initiatorKind: 'account',
      requestedScopes
    });
    if (start.step.kind !== 'open-url') throw new Error('Expected OAuth redirect');
    const url = new URL(start.step.url);
    expect(url.searchParams.get('scope')?.split(' ')).toEqual(requestedScopes);
    // A request is not a grant: simulate the platform granting only the write scope.
    f.state.tokenBody = { ...tokenBody(), scope: writeScope };
    const complete = await f.auth.continue(start.attemptId, f.scope, {
      kind: 'callback',
      query: { code: 'isolated-write-scope-code', state: url.searchParams.get('state')! }
    });
    if (!complete.completed) throw new Error('Expected OAuth completion');
    expect((await f.core.connectionOf(complete.connection.connectionId))?.grantedScopes).toEqual([
      writeScope
    ]);
    await expect(f.invoke(complete.connection.connectionId)).rejects.toMatchObject({
      code: 'connection_scope'
    });
    expect(f.registry.connectorOf('feishu-calendar-write')).toBeNull();
    expect(
      f.state.sent.every((request) => !new URL(request.url).pathname.includes('/calendar/'))
    ).toBe(true);
  }
);

it('does not turn an explicitly empty OAuth scope into requested permissions', async () => {
  const f = await fixture();
  f.state.tokenBody = { ...tokenBody(), scope: '' };
  const { id } = await f.completeOAuth();
  expect((await f.core.connectionOf(id))?.grantedScopes).toEqual([]);
  await expect(f.invoke(id)).rejects.toMatchObject({ code: 'connection_scope' });
});

it.each([
  { code: 20050 },
  { access_token: undefined, token: 'isolated-user-token' },
  { error: 'invalid_grant' },
  { scope: undefined },
  { token_type: 'Unknown' },
  { expires_in: undefined },
  { expires_in: 0 },
  { expires_in: -1 },
  { refresh_token: undefined },
  { refresh_token: '   ' },
  { refresh_token_expires_in: undefined }
])('does not publish invalid OAuth token metadata %j', async (patch) => {
  const f = await fixture();
  f.state.tokenBody = { ...tokenBody(), ...patch };
  await expect(f.completeOAuth()).rejects.toBeDefined();
  expect(await f.core.listConnections(f.scope.tenantId, f.scope.userId)).toEqual([]);
});

it('rejects wrong OAuth state before any token or user-info request', async () => {
  const f = await fixture();
  const start = await f.beginOAuth();
  await expect(
    f.auth.continue(start.attemptId, f.scope, {
      kind: 'callback',
      query: { code: 'isolated-code', state: 'wrong-state' }
    })
  ).rejects.toBeDefined();
  expect(f.state.sent).toEqual([]);
});

it.each([
  { token: 'isolated-user-token' },
  { ...tokenBody(), accessToken: 'different-user-token' },
  { ...tokenBody(), token: 'different-user-token' }
])(
  'rejects missing canonical OAuth tokens or conflicting aliases before identity lookup %j',
  async (body) => {
    const f = await fixture();
    f.state.tokenBody = body;
    await expect(f.completeOAuth()).rejects.toBeDefined();
    expect(f.state.sent.map((request) => request.url)).toEqual([tokenUrl]);
    expect(await f.core.listConnections(f.scope.tenantId, f.scope.userId)).toEqual([]);
  }
);

it('rotates one-use refresh grants atomically and uses the new token for an expired calendar call', async () => {
  const f = await fixture();
  const { id } = await f.completeOAuth();
  const before = await f.core.connectionOf(id);
  f.state.sent.length = 0;
  f.state.tokenBody = {
    ...tokenBody(),
    access_token: 'rotated-user-token',
    refresh_token: 'rotated-refresh'
  };
  f.state.accessToken = 'rotated-user-token';
  await f.core.updateConnection(id, { expiresAt: new Date(Date.now() - 1000).toISOString() });
  expect((await f.invoke(id)).outcome).toBe('succeeded');
  const requests = f.state.sent.filter((request) => request.url === tokenUrl);
  expect(requests).toHaveLength(1);
  const body = new URLSearchParams(await requests[0]!.text());
  expect(Object.fromEntries(body)).toEqual({
    client_id: 'cli_isolated',
    client_secret: 'isolated-app-secret',
    grant_type: 'refresh_token',
    refresh_token: 'isolated-refresh',
    scope: oauthScopes.join(' ')
  });
  expect(await f.core.connectionOf(id)).toMatchObject({
    credentialRevision: 2,
    externalAccountId: before!.externalAccountId,
    providerAppId: f.app.appId,
    status: 'active',
    grantedScopes: oauthScopes
  });
  expect(
    await f.credentials.readRecord(f.scope.tenantId, credentialKey('connection', id))
  ).toMatchObject({
    token: 'rotated-user-token',
    refreshToken: 'rotated-refresh',
    subject: 'external-user',
    tenant: 'external-tenant'
  });
  expect(JSON.stringify(f.egress.auditLog())).not.toMatch(
    /isolated-app-secret|isolated-refresh|rotated-user-token|rotated-refresh/
  );
});

it.each([
  { status: 400, body: { code: 20037, error: 'invalid_grant' }, expectedStatus: 'reauth_required' },
  { status: 400, body: { code: 20064, error: 'invalid_grant' }, expectedStatus: 'reauth_required' },
  { status: 400, body: { code: 20073, error: 'invalid_grant' }, expectedStatus: 'reauth_required' },
  {
    status: 503,
    body: { code: 20072, error: 'temporarily_unavailable' },
    expectedStatus: 'active'
  },
  { status: 200, body: { ...tokenBody(), code: 20050 }, expectedStatus: 'active' },
  { status: 200, body: { ...tokenBody(), scope: 'unrequested:write' }, expectedStatus: 'active' },
  { status: 200, body: { ...tokenBody(), expires_in: 0 }, expectedStatus: 'active' },
  {
    status: 200,
    body: { ...tokenBody(), refresh_token: undefined },
    expectedStatus: 'reauth_required'
  },
  {
    status: 200,
    body: { ...tokenBody(), refresh_token_expires_in: undefined },
    expectedStatus: 'active'
  }
])(
  'keeps existing credentials on a failed refresh %j',
  async ({ status, body, expectedStatus }) => {
    const f = await fixture();
    const { id } = await f.completeOAuth();
    const key = credentialKey('connection', id);
    const before = await f.credentials.readRecord(f.scope.tenantId, key);
    f.state.tokenBody = body;
    f.state.tokenStatus = status;
    expect(
      await f.refresh.refresh({ tenantId: f.scope.tenantId, connectionId: id, expectedRevision: 1 })
    ).toBeNull();
    expect(await f.credentials.readRecord(f.scope.tenantId, key)).toEqual(before);
    expect(await f.core.connectionOf(id)).toMatchObject({
      credentialRevision: 1,
      status: expectedStatus
    });
  }
);

it('requests consent again for a historical offline grant missing its sealed refresh token', async () => {
  const f = await fixture();
  const { id } = await f.completeOAuth();
  await f.credentials.modifyRecord(f.scope.tenantId, credentialKey('connection', id), (stored) => {
    const { refreshToken: _unused, ...rest } = stored as Record<string, unknown>;
    return rest;
  });
  f.state.sent.length = 0;
  expect(
    await f.refresh.refresh({ tenantId: f.scope.tenantId, connectionId: id, expectedRevision: 1 })
  ).toBeNull();
  expect(f.state.sent).toHaveLength(0);
  expect(await f.core.connectionOf(id)).toMatchObject({
    status: 'reauth_required',
    credentialRevision: 1
  });
});

it('drops the consumed refresh grant and persists narrowed permissions when offline access is removed', async () => {
  const f = await fixture();
  const { id } = await f.completeOAuth();
  f.state.tokenBody = {
    code: 0,
    token_type: 'Bearer',
    access_token: 'narrowed-token',
    expires_in: 300,
    scope: ''
  };
  expect(
    await f.refresh.refresh({ tenantId: f.scope.tenantId, connectionId: id, expectedRevision: 1 })
  ).toEqual({
    token: 'narrowed-token',
    subject: 'external-user',
    tenant: 'external-tenant',
    label: 'Owner'
  });
  expect(await f.core.connectionOf(id)).toMatchObject({ credentialRevision: 2, grantedScopes: [] });
  await expect(f.invoke(id)).rejects.toMatchObject({ code: 'connection_scope' });
});

it('does not publish a refresh result after the connection was revoked', async () => {
  const f = await fixture();
  const { id } = await f.completeOAuth();
  const key = credentialKey('connection', id);
  const before = await f.credentials.readRecord(f.scope.tenantId, key);
  f.state.tokenBody = { ...tokenBody(), access_token: 'late-token', refresh_token: 'late-refresh' };
  f.state.afterToken = async () => {
    await f.core.updateConnection(id, { status: 'revoked' });
  };
  expect(
    await f.refresh.refresh({ tenantId: f.scope.tenantId, connectionId: id, expectedRevision: 1 })
  ).toBeNull();
  expect(await f.credentials.readRecord(f.scope.tenantId, key)).toEqual(before);
  expect(await f.core.connectionOf(id)).toMatchObject({ status: 'revoked', credentialRevision: 1 });
});

it('refuses missing scopes, disabled operations, denied authority, old bindings and unloaded providers', async () => {
  const f = await fixture();
  const id = await f.connect();
  await expect(f.invoke(id, 'read-events')).rejects.toMatchObject({ code: 'connection_scope' });
  await f.core.updateConnection(id, { enabledOperations: ['read-events'] });
  await expect(f.invoke(id)).rejects.toMatchObject({ code: 'connection_scope' });
  await f.core.updateConnection(id, { enabledOperations: ['list-calendars'] });
  f.state.allowed = false;
  await expect(f.invoke(id)).rejects.toMatchObject({ code: 'authorization_refused' });
  f.state.allowed = true;
  await expect(f.invoke(id, 'list-calendars', '1.0.0')).rejects.toMatchObject({
    code: 'connector_operation_updated'
  });
  f.withdraw();
  await expect(f.invoke(id)).rejects.toMatchObject({ code: 'provider_missing' });
  expect(f.state.sent).toEqual([]);
});

it('rechecks persistent revocation before the second page can receive credentials', async () => {
  const f = await fixture();
  const id = await f.connect();
  f.state.pagination = true;
  let prepared = 0;
  f.state.beforeSend = async () => {
    if (++prepared === 2) await f.core.beginRevocation(id);
  };
  await expect(f.invoke(id)).rejects.toMatchObject({ code: 'connection_reauth' });
  expect(f.state.sent).toHaveLength(1);
});

it('does not publish a late calendar result after persistent revocation', async () => {
  const f = await fixture();
  const id = await f.connect();
  f.state.afterRead = async () => {
    await f.core.beginRevocation(id);
  };
  await expect(f.invoke(id)).rejects.toMatchObject({ code: 'connection_reauth' });
  expect(f.state.sent).toHaveLength(1);
});

it.each([
  null,
  { code: 1, data: { open_id: 'external-user', tenant_key: 'external-tenant', name: 'Owner' } },
  { code: 0, data: { open_id: 'external-user', name: 'Owner' } }
])('refuses unverified external identity %# without publishing a connection', async (user) => {
  const f = await fixture();
  f.state.user = user;
  await expect(f.connect()).rejects.toMatchObject({ code: 'account_info_failed' });
  expect(await f.core.listConnections(f.scope.tenantId, f.scope.userId)).toEqual([]);
});

it('does not replace an existing external account or tenant during reauthorization', async () => {
  const f = await fixture();
  const id = await f.connect();
  const original = await f.core.connectionOf(id);
  for (const data of [
    { open_id: 'another-user', tenant_key: 'external-tenant', name: 'Owner' },
    { open_id: 'external-user', tenant_key: 'another-tenant', name: 'Owner' }
  ]) {
    f.state.user = { code: 0, data };
    await expect(f.connect(['calendar:calendar:read'], id)).rejects.toMatchObject({
      code: 'connection_conflict'
    });
    expect(await f.core.connectionOf(id)).toEqual(original);
  }
});

it('surfaces the calendar instance-cap code so calendar reads can bisect', async () => {
  const api = createFeishuApi(async () =>
    Response.json({ code: 193104, msg: 'too many instances' })
  );
  await expect(
    api.request('calendar/v4/calendars/c/events/instance_view', 'isolated-user-token')
  ).rejects.toMatchObject({ code: 'feishu_calendar_too_many_instances' });
});
