import { mkdtemp, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { SqliteDatabase } from '@keeco/storage';
import { credentialKey } from '@keeco/credentials';
import { SecretsBox, generateMasterKey } from '@keeco/secrets';
import { newEntityId } from '@keeco/ids';
import {
  ConnectionAuthService,
  ConnectionRefreshService,
  createOAuthPkceAuthMethod,
  ConnectorRegistry,
  openSqliteConnectionCoreStore,
  type EgressAuditEntry
} from '@keeco/connections';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { Context } from '@keeco/cordis';
import type { AuthStepInput, HostFacts, ProviderAppView } from '@keeco/contracts';
import { EgressService, type AttemptHandle, type ProviderDefinition } from '@keeco/connections';
import { createFeishuAppAuthMethod } from '../packages/plugins/src/modules/feishu/provider/app-auth.js';
import { feishuProviderDefinition } from '../packages/plugins/src/modules/feishu/provider/provider.js';
import { openSqliteCredentialStore } from './helpers/local-stores.js';

const close: (() => Promise<unknown>)[] = [];
afterEach(async () => {
  for (const dispose of close.splice(0).reverse()) await dispose();
});
const host: HostFacts = {
  profile: 'web',
  platform: 'linux',
  arch: 'x64',
  publicIngress: true,
  loopbackCallback: false,
  keystore: 'server-kms',
  clis: {}
};
const app: ProviderAppView = {
  appId: 'registered-app',
  providerId: 'feishu',
  appType: 'enterprise',
  clientType: 'confidential',
  tenantId: 'owner-tenant',
  clientId: 'cli_selected',
  redirectUris: [],
  status: 'active'
};
const scopes = ['tenant:tenant:readonly', 'approval:task'];
const responseBody = (scope = scopes.join(' ')) => ({
  code: 0,
  access_token: 'actual.app.token',
  token_type: 'Bearer',
  expires_in: 3600,
  scope
});
const provider = (): ProviderDefinition => ({
  ...feishuProviderDefinition(),
  authMethods: ['client-credentials']
});
function fixture(
  options: {
    response?: () => Response | Promise<Response>;
    afterPrepare?: () => void;
    audit?: boolean;
  } = {}
) {
  const ctx = new Context();
  close.push(() => ctx.fiber.dispose());
  const controller = new AbortController();
  let prepared = false;
  const sent: Request[] = [];
  const definition: ProviderDefinition = {
    ...provider(),
    transport: {
      async prepare() {
        prepared = true;
        options.afterPrepare?.();
        return {
          async send(request) {
            sent.push(request);
            return options.response?.() ?? Response.json(responseBody());
          }
        };
      }
    }
  };
  const service = new EgressService(ctx, {
    auditRequired: true,
    auditSink(entry) {
      if (options.audit && entry.outcome === 'response') {
        controller.abort();
        throw new Error('PRIVATE_AUDIT');
      }
    }
  });
  let allowed = true;
  const fetch = service.bind({
    tenantId: 'owner-tenant',
    connectionId: 'attempt:isolated',
    activity: 'authentication',
    refresh: false,
    provider: definition,
    operation: {
      id: 'authorize',
      title: 'Authorize',
      version: '1',
      effect: 'none',
      requiredScopes: [],
      dataClasses: [],
      resourceType: 'connections.auth',
      inputSchema: {},
      timeoutMs: 1000
    },
    call: { runId: 'connections-auth', callId: 'isolated' },
    obligations: [],
    credential: {
      async read() {
        if (!allowed) throw new Error('PRIVATE_REVOKED');
        return null;
      }
    },
    signal: controller.signal
  });
  close.push(async () => {
    fetch.close?.();
    await fetch.settle?.().catch(() => undefined);
  });
  const getSecret = vi.fn(async (_key: string): Promise<unknown> => 'PRIVATE_APP_SECRET');
  const putSecret = vi.fn(async () => {
    throw new Error('Must not copy app secrets or fabricate identities');
  });
  const attempt: AttemptHandle & { signal: AbortSignal } = {
    id: 'isolated',
    provider: definition,
    app: { ...app },
    requestedScopes: [...scopes],
    fetch,
    getSecret,
    putSecret,
    signal: controller.signal
  };
  const method = createFeishuAppAuthMethod();
  return {
    method,
    attempt,
    controller,
    sent,
    getSecret,
    putSecret,
    fetch,
    prepared: () => prepared,
    revoke: () => {
      allowed = false;
    },
    async confirm() {
      const step = await method.begin(attempt);
      Object.assign(attempt, { step });
      return step;
    }
  };
}
describe('Feishu app authentication method', () => {
  it('discloses the actual registered app and app-identity permission consequences without reading a secret or sending HTTP', async () => {
    const f = fixture();
    const step = await f.confirm();
    expect(step).toMatchObject({ kind: 'confirm' });
    expect(JSON.stringify(step)).toContain('cli_selected');
    expect(JSON.stringify(step)).toContain('tenant:tenant:readonly');
    expect(f.sent).toHaveLength(0);
    expect(f.getSecret).not.toHaveBeenCalled();
    expect(f.putSecret).not.toHaveBeenCalled();
  });
  it.each(['web', 'worker'] as const)(
    'is available only through an advertised registered confidential Feishu app on %s',
    (profile) => {
      expect(createFeishuAppAuthMethod().available(provider(), app, { ...host, profile })).toBe(
        true
      );
    }
  );
  it('offers desktop application authentication only with the trusted live credential storage capability', () => {
    expect(
      createFeishuAppAuthMethod().available(provider(), app, {
        ...host,
        profile: 'desktop',
        platform: 'darwin',
        keystore: 'keychain',
        confidentialAppStorage: true
      })
    ).toBe(true);
  });
  it.each([
    ['desktop', (p: ProviderDefinition) => p, app, { ...host, profile: 'desktop' as const }],
    [
      'desktop storage unavailable',
      (p: ProviderDefinition) => p,
      app,
      { ...host, profile: 'desktop' as const, confidentialAppStorage: false }
    ],
    [
      'mobile even with a storage flag',
      (p: ProviderDefinition) => p,
      app,
      { ...host, profile: 'mobile' as const, confidentialAppStorage: true }
    ],
    ['mobile', (p: ProviderDefinition) => p, app, { ...host, profile: 'mobile' as const }],
    ['another provider', (p: ProviderDefinition) => ({ ...p, id: 'other' }), app, host],
    [
      'not advertised',
      (p: ProviderDefinition) => ({ ...p, authMethods: ['oauth-pkce'] as const }),
      app,
      host
    ],
    [
      'wrong token URL',
      (p: ProviderDefinition) => ({
        ...p,
        endpoints: { ...p.endpoints, token: 'https://accounts.feishu.cn/other' }
      }),
      app,
      host
    ],
    [
      'missing origin',
      (p: ProviderDefinition) => ({
        ...p,
        endpoints: { ...p.endpoints, origins: ['https://open.feishu.cn'] }
      }),
      app,
      host
    ],
    ['no app', (p: ProviderDefinition) => p, null, host],
    ['another app provider', (p: ProviderDefinition) => p, { ...app, providerId: 'other' }, host],
    ['retired app', (p: ProviderDefinition) => p, { ...app, status: 'retired' as const }, host],
    ['public client', (p: ProviderDefinition) => p, { ...app, clientType: 'public' as const }, host]
  ] as const)('does not offer %s', (_name, change, selected, facts) => {
    expect(createFeishuAppAuthMethod().available(change(provider()), selected, facts)).toBe(false);
  });
  it('accepts the durable confirm step after JSON object key reordering', async () => {
    const f = fixture();
    const step = await f.confirm();
    if (step.kind !== 'confirm') throw new Error('Expected confirmation');
    Object.assign(f.attempt, {
      step: { description: step.description, title: step.title, kind: step.kind }
    });
    await expect(f.method.continue(f.attempt, { kind: 'confirm' })).resolves.toMatchObject({
      kind: 'completed'
    });
    expect(f.sent).toHaveLength(1);
  });
  it('returns only actual app token grant facts, never subject or a copied application secret', async () => {
    const f = fixture();
    await f.confirm();
    const result = await f.method.continue(f.attempt, { kind: 'confirm' });
    expect(result).toMatchObject({
      kind: 'completed',
      credential: { token: 'actual.app.token' },
      grantedScopes: scopes
    });
    expect(Object.keys(result).sort()).toEqual([
      'credential',
      'expiresAt',
      'grantedScopes',
      'kind'
    ]);
    expect(f.getSecret).toHaveBeenCalledWith('client_secret');
    expect(f.putSecret).not.toHaveBeenCalled();
    expect(f.sent).toHaveLength(1);
    const request = f.sent[0]!;
    expect(request.url).toBe('https://accounts.feishu.cn/oauth/v3/token');
    expect(Object.fromEntries(new URLSearchParams(await request.text()))).toEqual({
      grant_type: 'client_credentials',
      client_id: 'cli_selected',
      client_secret: 'PRIVATE_APP_SECRET',
      scope: scopes.join(' ')
    });
    await f.fetch.settle?.();
  });
  it.each([
    { kind: 'callback', query: { code: 'user-code' } },
    { kind: 'secrets', values: { token: 'manual' } },
    { kind: 'confirm', scopes: ['other'] }
  ])('rejects wrong or extended input before reading the secret: %j', async (input) => {
    const f = fixture();
    await f.confirm();
    await expect(f.method.continue(f.attempt, input as AuthStepInput)).rejects.toMatchObject({
      code: 'feishu_app_confirmation_required'
    });
    expect(f.getSecret).not.toHaveBeenCalled();
    expect(f.sent).toHaveLength(0);
  });
  it('requires the current durable confirm step', async () => {
    const f = fixture();
    await expect(f.method.continue(f.attempt, { kind: 'confirm' })).rejects.toMatchObject({
      code: 'feishu_app_confirmation_required'
    });
    expect(f.sent).toHaveLength(0);
    expect(f.getSecret).not.toHaveBeenCalled();
  });
  it.each([{ requestedScopes: [] }, { requestedScopes: ['approval:task'] }])(
    'does not silently add the mandatory tenant scope: %j',
    async ({ requestedScopes }) => {
      const f = fixture();
      Object.assign(f.attempt, { requestedScopes });
      await expect(f.confirm()).rejects.toMatchObject({ code: 'feishu_app_scope_required' });
      expect(f.sent).toHaveLength(0);
      expect(f.getSecret).not.toHaveBeenCalled();
    }
  );
  it.each([undefined, '', 'approval:task'])(
    'does not turn missing effective tenant scope into a completed grant: %s',
    async (scope) => {
      const f = fixture({ response: () => Response.json({ ...responseBody(), scope }) });
      await f.confirm();
      await expect(f.method.continue(f.attempt, { kind: 'confirm' })).rejects.toMatchObject({
        code: 'feishu_app_scope_required'
      });
      expect(f.sent).toHaveLength(1);
      expect(f.putSecret).not.toHaveBeenCalled();
    }
  );
  it('fails closed without the original attempt signal', async () => {
    const f = fixture();
    Reflect.deleteProperty(f.attempt, 'signal');
    await expect(f.confirm()).rejects.toMatchObject({ code: 'feishu_app_attempt_unavailable' });
    expect(f.sent).toHaveLength(0);
  });
  it('rejects swapping the registered app while its secret is being resolved', async () => {
    const f = fixture();
    await f.confirm();
    f.getSecret.mockImplementation(async () => {
      Object.assign(f.attempt, { app: { ...app, clientId: 'cli_other' } });
      return 'PRIVATE_APP_SECRET';
    });
    await expect(f.method.continue(f.attempt, { kind: 'confirm' })).rejects.toMatchObject({
      code: 'feishu_app_attempt_changed'
    });
    expect(f.sent).toHaveLength(0);
  });
  it('does not produce a grant if the bound app changes during the token exchange', async () => {
    const f = fixture({
      response: () => {
        Object.assign(f.attempt, { app: { ...app, clientId: 'cli_other' } });
        return Response.json(responseBody());
      }
    });
    await f.confirm();
    await expect(f.method.continue(f.attempt, { kind: 'confirm' })).rejects.toMatchObject({
      code: 'feishu_app_attempt_changed'
    });
    expect(f.sent).toHaveLength(1);
    expect(f.putSecret).not.toHaveBeenCalled();
  });
  it('refuses changed scope selection during secret retrieval', async () => {
    const f = fixture();
    await f.confirm();
    f.getSecret.mockImplementation(async () => {
      Object.assign(f.attempt, { requestedScopes: [...scopes, 'approval:instance'] });
      return 'PRIVATE_APP_SECRET';
    });
    await expect(f.method.continue(f.attempt, { kind: 'confirm' })).rejects.toMatchObject({
      code: 'feishu_app_attempt_changed'
    });
    expect(f.sent).toHaveLength(0);
  });
  it.each([undefined, '', '   '])(
    'rejects a missing app secret without issuing a token request: %s',
    async (secret) => {
      const f = fixture();
      await f.confirm();
      f.getSecret.mockResolvedValue(secret);
      await expect(f.method.continue(f.attempt, { kind: 'confirm' })).rejects.toMatchObject({
        code: 'feishu_app_secret_unavailable'
      });
      expect(f.sent).toHaveLength(0);
    }
  );
  it('does not leak private secret-reader diagnostics', async () => {
    const f = fixture();
    await f.confirm();
    f.getSecret.mockRejectedValue(new Error('PRIVATE_SECRET_READER'));
    const error = await f.method
      .continue(f.attempt, { kind: 'confirm' })
      .catch((value: unknown) => value);
    expect(error).toMatchObject({ code: 'feishu_app_secret_unavailable' });
    expect(String(error)).not.toContain('PRIVATE');
    expect(f.sent).toHaveLength(0);
  });
  it('retains the original cancellation signal while reading the app secret', async () => {
    const f = fixture();
    await f.confirm();
    f.getSecret.mockImplementation(async () => {
      f.controller.abort();
      Object.assign(f.attempt, { signal: new AbortController().signal });
      return 'PRIVATE_APP_SECRET';
    });
    await expect(f.method.continue(f.attempt, { kind: 'confirm' })).rejects.toMatchObject({
      name: 'AbortError'
    });
    expect(f.sent).toHaveLength(0);
  });
  it('does not publish a grant after cancellation during the token response', async () => {
    let release!: (value: Response) => void;
    let entered!: () => void;
    const started = new Promise<void>((resolve) => {
      entered = resolve;
    });
    const f = fixture({
      response: () => {
        entered();
        return new Promise<Response>((resolve) => {
          release = resolve;
        });
      }
    });
    await f.confirm();
    const pending = f.method.continue(f.attempt, { kind: 'confirm' });
    await started;
    f.controller.abort();
    Object.assign(f.attempt, { signal: new AbortController().signal });
    release(Response.json(responseBody()));
    await expect(pending).rejects.toMatchObject({ name: 'AbortError' });
    expect(f.putSecret).not.toHaveBeenCalled();
  });
  it('uses final gateway revocation before the token request', async () => {
    const f = fixture({ afterPrepare: () => f.revoke() });
    await f.confirm();
    await expect(f.method.continue(f.attempt, { kind: 'confirm' })).rejects.toThrow();
    expect(f.prepared()).toBe(true);
    expect(f.sent).toHaveLength(0);
  });
  it('retains required audit failure over cancellation', async () => {
    const f = fixture({ audit: true });
    await f.confirm();
    await expect(f.method.continue(f.attempt, { kind: 'confirm' })).rejects.toMatchObject({
      code: 'egress_audit_failed'
    });
    await expect(f.fetch.settle!()).rejects.toMatchObject({ code: 'egress_audit_failed' });
    expect(f.sent).toHaveLength(1);
  });
});

async function engineFixture(
  response: (request: Request) => Response | Promise<Response>,
  hostFacts = host,
  auditSink?: (entry: EgressAuditEntry) => unknown | Promise<unknown>
) {
  const root = await mkdtemp(join(tmpdir(), 'keeco-feishu-app-auth-'));
  close.push(() => rm(root, { recursive: true, force: true }));
  const database = await SqliteDatabase.open(join(root, 'isolated.sqlite'));
  close.push(() => database.close());
  const core = await openSqliteConnectionCoreStore(database);
  const credentials = await openSqliteCredentialStore(
    database,
    new SecretsBox({ masterKey: generateMasterKey() })
  );
  const ctx = new Context();
  close.push(() => ctx.fiber.dispose());
  const registry = new ConnectorRegistry();
  const sent: Request[] = [];
  registry.provider({
    ...feishuProviderDefinition(),
    transport: {
      async prepare() {
        return {
          async send(request) {
            sent.push(request);
            return response(request);
          }
        };
      }
    }
  });
  registry.authMethod(createFeishuAppAuthMethod());
  registry.authMethod(createOAuthPkceAuthMethod());
  const scope = { tenantId: newEntityId(), userId: newEntityId() };
  const registered = await core.saveApp({
    providerId: 'feishu',
    appType: 'enterprise',
    clientType: 'confidential',
    clientId: 'cli_persisted',
    tenantId: scope.tenantId,
    redirectUris: ['https://keeco.example/feishu/callback']
  });
  const key = credentialKey('provider-app', registered.appId);
  await credentials.modifyRecord(scope.tenantId, key, () => ({ clientSecret: 'PERSISTED_SECRET' }));
  const egress = new EgressService(ctx, {
    auditRequired: true,
    auditSink: auditSink ?? (() => undefined)
  });
  const refresh = new ConnectionRefreshService({ registry, store: core, credentials, egress });
  close.push(() => refresh.close());
  const auth = new ConnectionAuthService({
    registry,
    store: core,
    credentials,
    hostFacts,
    egress
  });
  close.push(() => auth.close());
  return {
    auth,
    core,
    registered,
    database,
    refresh,
    scope,
    credentials,
    key,
    sent,
    async restartAuth(facts: HostFacts) {
      await auth.close();
      const resumed = new ConnectionAuthService({
        registry,
        store: core,
        credentials,
        hostFacts: facts,
        egress
      });
      close.push(() => resumed.close());
      return resumed;
    },
    begin: () =>
      auth.begin({
        scope,
        initiatorKind: 'account',
        providerId: 'feishu',
        appId: registered.appId,
        authMethod: 'client-credentials',
        requestedScopes: scopes
      })
  };
}
describe('original SQLite authentication attempt port', () => {
  it('refuses a persisted application confirmation after restart without trusted confidential storage', async () => {
    const f = await engineFixture(() => Response.json(responseBody()));
    const start = await f.begin();
    const resumed = await f.restartAuth({
      ...host,
      profile: 'desktop',
      confidentialAppStorage: false
    });
    const read = vi.spyOn(f.credentials, 'readRecord');
    await expect(resumed.continue(start.attemptId, f.scope, { kind: 'confirm' })).rejects.toThrow();
    expect(read).not.toHaveBeenCalled();
    expect(f.sent).toHaveLength(0);
    expect(await f.core.listConnections(f.scope.tenantId, f.scope.userId)).toEqual([]);
  });
  it('persists only a confirmation step and rejects user OAuth input without a token request', async () => {
    const f = await engineFixture(() => Response.json(responseBody()));
    const start = await f.begin();
    expect(start.step).toMatchObject({ kind: 'confirm' });
    expect(JSON.stringify(start.step)).toContain('cli_persisted');
    expect((await f.core.attemptOf(start.attemptId))?.lastStep).toEqual(start.step);
    expect(
      await f.credentials.readRecord(
        f.scope.tenantId,
        credentialKey('connection-attempt', start.attemptId)
      )
    ).toBeUndefined();
    await expect(
      f.auth.continue(start.attemptId, f.scope, {
        kind: 'callback',
        query: { code: 'user-authorization-code' }
      })
    ).rejects.toMatchObject({ code: 'feishu_app_confirmation_required' });
    expect(f.sent).toHaveLength(0);
    expect(await f.credentials.readRecord(f.scope.tenantId, f.key)).toEqual({
      clientSecret: 'PERSISTED_SECRET'
    });
  });
  it('cancels the original pending attempt during token exchange without creating a connection or copying its app secret', async () => {
    let entered!: () => void, release!: (response: Response) => void;
    const started = new Promise<void>((resolve) => {
      entered = resolve;
    });
    const f = await engineFixture(() => {
      entered();
      return new Promise<Response>((resolve) => {
        release = resolve;
      });
    });
    const start = await f.begin();
    const pending = f.auth.continue(start.attemptId, f.scope, { kind: 'confirm' });
    const rejected = expect(pending).rejects.toThrow();
    await started;
    await f.auth.cancel(start.attemptId, f.scope);
    release(Response.json(responseBody()));
    await rejected;
    expect((await f.core.attemptOf(start.attemptId))?.status).toBe('cancelled');
    expect(await f.core.listConnections(f.scope.tenantId, f.scope.userId)).toEqual([]);
    expect(await f.credentials.readRecord(f.scope.tenantId, f.key)).toEqual({
      clientSecret: 'PERSISTED_SECRET'
    });
    expect(f.sent).toHaveLength(1);
    expect(Object.fromEntries(new URLSearchParams(await f.sent[0]!.text()))).toMatchObject({
      client_id: 'cli_persisted',
      client_secret: 'PERSISTED_SECRET',
      grant_type: 'client_credentials'
    });
  });
});

async function productionFixture(hostFacts = host) {
  const state = {
    tenantKey: 'platform-tenant',
    appScopes: [...scopes],
    appToken: 'actual.app.token',
    failTenantAudit: false,
    beforeTenantAuditFailure: undefined as (() => Promise<void>) | undefined
  };
  const f = await engineFixture(
    async (request) => {
      if (request.url === 'https://accounts.feishu.cn/oauth/v3/token') {
        const params = new URLSearchParams(await request.clone().text());
        if (params.get('grant_type') === 'client_credentials')
          return Response.json({
            ...responseBody(state.appScopes.join(' ')),
            access_token: state.appToken
          });
        if (params.get('grant_type') === 'authorization_code')
          return Response.json({
            code: 0,
            access_token: 'actual.user.token',
            token_type: 'Bearer',
            expires_in: 3600,
            refresh_token: 'actual.user.refresh',
            refresh_token_expires_in: 86400,
            scope: 'calendar:calendar:read'
          });
        throw new Error('Unexpected OAuth grant type');
      }
      if (request.url === 'https://open.feishu.cn/open-apis/tenant/v2/tenant/query') {
        expect(request.headers.get('authorization')).toBe(`Bearer ${state.appToken}`);
        return Response.json({
          code: 0,
          data: {
            tenant: {
              tenant_key: state.tenantKey,
              name: 'Selected enterprise',
              display_id: 'F12345'
            }
          }
        });
      }
      if (request.url === 'https://open.feishu.cn/open-apis/authen/v1/user_info') {
        expect(request.headers.get('authorization')).toBe('Bearer actual.user.token');
        return Response.json({
          code: 0,
          data: { open_id: 'verified-user', tenant_key: 'platform-tenant', name: 'Verified user' }
        });
      }
      throw new Error('Unexpected authentication endpoint');
    },
    hostFacts,
    async (entry) => {
      if (
        state.failTenantAudit &&
        entry.outcome === 'response' &&
        entry.url === 'https://open.feishu.cn'
      ) {
        await state.beforeTenantAuditFailure?.();
        throw new Error('PRIVATE_REQUIRED_AUDIT');
      }
    }
  );
  async function beginAs(kind: 'app' | 'user', connectionId?: string) {
    return f.auth.begin({
      scope: f.scope,
      initiatorKind: 'account',
      providerId: 'feishu',
      appId: f.registered.appId,
      authMethod: kind === 'app' ? 'client-credentials' : 'oauth-pkce',
      requestedScopes: kind === 'app' ? scopes : ['calendar:calendar:read'],
      ...(connectionId ? { connectionId } : {})
    });
  }
  async function complete(kind: 'app' | 'user', connectionId?: string) {
    const start = await beginAs(kind, connectionId);
    const input: AuthStepInput =
      kind === 'app'
        ? { kind: 'confirm' }
        : {
            kind: 'callback',
            query: {
              code: 'actual-protocol-code',
              state:
                start.step.kind === 'open-url'
                  ? new URL(start.step.url).searchParams.get('state')
                  : ''
            }
          };
    const result = await f.auth.continue(start.attemptId, f.scope, input);
    if (!result.completed) throw new Error('Expected completed authorization');
    return { start, connection: result.connection };
  }
  const sealed = async (id: string) =>
    (
      await f.database.query(
        "SELECT sealed_payload FROM credential_records WHERE tenant_id=? AND scope='connection' AND record_id=?",
        [f.scope.tenantId, id]
      )
    ).rows[0]?.sealed_payload;
  return { ...f, state, beginAs, complete, sealed };
}

describe('production Feishu application completion through SQLite authority', () => {
  it('projects the production method scopes and persists exactly the selected app request without user refresh scope', async () => {
    const f = await productionFixture();
    const methods = await f.auth.appAuthMethodsFor(
      {
        kind: 'account',
        accountId: f.scope.userId,
        scope: f.scope,
        proof: { kind: 'session', sessionId: newEntityId() }
      },
      f.registered.appId
    );
    const appMethod = methods.methods.find((method) => method.id === 'client-credentials');
    expect(appMethod).toMatchObject({
      available: true,
      requiredScopes: ['tenant:tenant:readonly']
    });
    expect(methods.methods.find((method) => method.id === 'oauth-pkce')).toMatchObject({
      requiredScopes: ['offline_access']
    });
    const requestedScopes = [...appMethod!.requiredScopes, 'approval:task'];
    const start = await f.auth.begin({
      scope: f.scope,
      initiatorKind: 'account',
      providerId: 'feishu',
      appId: f.registered.appId,
      authMethod: 'client-credentials',
      requestedScopes
    });
    expect((await f.auth.view(start.attemptId, f.scope)).requestedScopes).toEqual(requestedScopes);
    expect(f.sent).toHaveLength(0);
    const completed = await f.auth.continue(start.attemptId, f.scope, { kind: 'confirm' });
    expect(completed.completed).toBe(true);
    if (!completed.completed) throw new Error('Expected completed application authorization');
    expect(await f.core.connectionOf(completed.connection.connectionId)).toMatchObject({
      grantedScopes: requestedScopes,
      authMethod: 'client-credentials'
    });
  });
  it('retains the required tenant audit failure through original account completion without publishing credentials', async () => {
    const f = await productionFixture();
    const start = await f.beginAs('app');
    f.state.failTenantAudit = true;
    await expect(
      f.auth.continue(start.attemptId, f.scope, { kind: 'confirm' })
    ).rejects.toMatchObject({ code: 'egress_audit_failed' });
    expect(await f.core.listConnections(f.scope.tenantId, f.scope.userId)).toEqual([]);
  });
  it('retains the required tenant audit failure through shared refresh without replacing the original credential', async () => {
    const f = await productionFixture();
    const { connection } = await f.complete('app');
    const before = await f.core.connectionOf(connection.connectionId);
    const sealed = await f.sealed(connection.connectionId);
    f.state.failTenantAudit = true;
    await expect(
      f.refresh.refresh({
        tenantId: f.scope.tenantId,
        connectionId: connection.connectionId,
        expectedRevision: before!.credentialRevision
      })
    ).rejects.toMatchObject({ code: 'egress_audit_failed' });
    expect(await f.sealed(connection.connectionId)).toBe(sealed);
    expect(await f.core.connectionOf(connection.connectionId)).toMatchObject({
      credentialRevision: before!.credentialRevision,
      externalAccountId: before!.externalAccountId,
      grantedScopes: before!.grantedScopes
    });
  });
  it('retains required audit failure when the same tenant response cancels the original attempt', async () => {
    const f = await productionFixture();
    const start = await f.beginAs('app');
    f.state.failTenantAudit = true;
    f.state.beforeTenantAuditFailure = () => f.auth.cancel(start.attemptId, f.scope);
    await expect(
      f.auth.continue(start.attemptId, f.scope, { kind: 'confirm' })
    ).rejects.toMatchObject({ code: 'egress_audit_failed' });
    expect((await f.core.attemptOf(start.attemptId))?.status).toBe('cancelled');
    expect(await f.core.listConnections(f.scope.tenantId, f.scope.userId)).toEqual([]);
  });
  it('uses the original desktop engine with trusted confidential storage to confirm and persist an app identity', async () => {
    const f = await productionFixture({
      ...host,
      profile: 'desktop',
      platform: 'darwin',
      keystore: 'keychain',
      confidentialAppStorage: true
    });
    const { connection } = await f.complete('app');
    expect(await f.core.connectionOf(connection.connectionId)).toMatchObject({
      authMethod: 'client-credentials',
      status: 'active',
      grantedScopes: scopes
    });
    expect(f.sent.map((request) => new URL(request.url).pathname)).toEqual([
      '/oauth/v3/token',
      '/open-apis/tenant/v2/tenant/query'
    ]);
  });
  it('persists only the actual token scope, expiry and platform-proven app identity after confirm', async () => {
    const f = await productionFixture();
    f.state.appScopes = ['tenant:tenant:readonly'];
    const startedAt = Date.now();
    const { start, connection } = await f.complete('app');
    const finishedAt = Date.now();
    const row = await f.core.connectionOf(connection.connectionId);
    expect(row).toMatchObject({
      authMethod: 'client-credentials',
      providerAppId: f.registered.appId,
      grantedScopes: ['tenant:tenant:readonly'],
      enabledOperations: [],
      status: 'active',
      credentialRevision: 1
    });
    expect(Date.parse(row!.expiresAt!)).toBeGreaterThanOrEqual(startedAt + 3600_000);
    expect(Date.parse(row!.expiresAt!)).toBeLessThanOrEqual(finishedAt + 3600_000);
    expect(
      await f.credentials.readRecord(
        f.scope.tenantId,
        credentialKey('connection', connection.connectionId)
      )
    ).toEqual({
      token: 'actual.app.token',
      subject: 'app:cli_persisted',
      tenant: 'platform-tenant',
      label: '飞书应用 cli_persisted',
      identity: { kind: 'app', clientId: 'cli_persisted', tenantKey: 'platform-tenant' }
    });
    const sealed = await f.sealed(connection.connectionId);
    expect(typeof sealed).toBe('string');
    expect(sealed).not.toContain('actual.app.token');
    expect(sealed).not.toContain('PERSISTED_SECRET');
    const external = (
      await f.database.query(
        'SELECT subject,tenant_key,provider_app_id FROM connection_external_accounts WHERE id=?',
        [row!.externalAccountId!]
      )
    ).rows[0];
    expect(external).toEqual({
      subject: 'app:cli_persisted',
      tenant_key: 'platform-tenant',
      provider_app_id: f.registered.appId
    });
    expect((await f.core.attemptOf(start.attemptId))?.status).toBe('completed');
    expect(
      await f.credentials.readRecord(
        f.scope.tenantId,
        credentialKey('connection-attempt', start.attemptId)
      )
    ).toBeUndefined();
    expect(f.sent.map((request) => request.url)).toEqual([
      'https://accounts.feishu.cn/oauth/v3/token',
      'https://open.feishu.cn/open-apis/tenant/v2/tenant/query'
    ]);
    expect(await f.credentials.readRecord(f.scope.tenantId, f.key)).toEqual({
      clientSecret: 'PERSISTED_SECRET'
    });
  });

  it.each([
    { previous: 'user', next: 'app', clearExternal: false },
    { previous: 'user', next: 'app', clearExternal: true },
    { previous: 'app', next: 'user', clearExternal: false },
    { previous: 'app', next: 'user', clearExternal: true }
  ] as const)(
    'refuses $previous → $next with null reference=$clearExternal and preserves old operations and ciphertext',
    async ({ previous, next, clearExternal }) => {
      const f = await productionFixture();
      const { connection } = await f.complete(previous);
      const id = connection.connectionId;
      await f.core.updateConnection(id, {
        enabledOperations: ['list-calendars'],
        ...(clearExternal ? { externalAccountId: null } : {})
      });
      const before = await f.core.connectionOf(id),
        sealed = await f.sealed(id);
      f.sent.length = 0;
      await expect(f.beginAs(next, id)).rejects.toMatchObject({ code: 'connection_conflict' });
      expect(f.sent).toHaveLength(0);
      expect(await f.core.connectionOf(id)).toEqual(before);
      expect(await f.sealed(id)).toBe(sealed);
      expect(await f.core.listPendingAttempts()).toEqual([]);
    }
  );

  it('does not replace the original app identity, ciphertext or scope during a different-tenant renewal', async () => {
    const f = await productionFixture();
    const { connection } = await f.complete('app');
    const id = connection.connectionId;
    const before = await f.core.connectionOf(id),
      sealed = await f.sealed(id);
    f.state.tenantKey = 'different-tenant';
    f.state.appToken = 'new.app.token';
    f.sent.length = 0;
    await expect(f.complete('app', id)).rejects.toMatchObject({ code: 'connection_conflict' });
    expect(await f.core.connectionOf(id)).toEqual(before);
    expect(await f.sealed(id)).toBe(sealed);
    expect(f.sent.map((request) => request.url)).toEqual([
      'https://accounts.feishu.cn/oauth/v3/token',
      'https://open.feishu.cn/open-apis/tenant/v2/tenant/query'
    ]);
  });

  it('keeps the original credential revision and external reference after shared refresh observes a different tenant', async () => {
    const f = await productionFixture();
    const { connection } = await f.complete('app');
    const id = connection.connectionId;
    const before = await f.core.connectionOf(id),
      sealed = await f.sealed(id);
    f.state.tenantKey = 'different-tenant';
    f.state.appToken = 'new.app.token';
    f.sent.length = 0;
    await expect(
      f.refresh.refresh({
        tenantId: f.scope.tenantId,
        connectionId: id,
        expectedRevision: before!.credentialRevision
      })
    ).resolves.toBeNull();
    const after = await f.core.connectionOf(id);
    expect(after).toMatchObject({
      authMethod: before!.authMethod,
      providerAppId: before!.providerAppId,
      externalAccountId: before!.externalAccountId,
      credentialRevision: before!.credentialRevision,
      grantedScopes: before!.grantedScopes,
      expiresAt: before!.expiresAt,
      enabledOperations: before!.enabledOperations
    });
    expect(await f.sealed(id)).toBe(sealed);
    expect(f.sent.map((request) => request.url)).toEqual([
      'https://accounts.feishu.cn/oauth/v3/token',
      'https://open.feishu.cn/open-apis/tenant/v2/tenant/query'
    ]);
  });
});
