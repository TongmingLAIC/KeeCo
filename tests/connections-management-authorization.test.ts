import { describe, expect, it, vi } from 'vitest';
import Fastify from 'fastify';
import { Context } from '@keeco/cordis';
import { newEntityId } from '@keeco/ids';
import type {
  AuthorizationRequest,
  AuthStep,
  Decision,
  HostFacts,
  Obligation,
  Principal
} from '@keeco/contracts';
import { AuthorizationPortService } from '@keeco/identity';
import { InMemoryCredentialStore, credentialKey } from '@keeco/credentials';
import {
  CONNECTION_APP_RESOURCE_TYPE,
  CONNECTION_ATTEMPT_RESOURCE_TYPE,
  CONNECTION_ENTERPRISE_APP_RESOURCE_TYPE,
  CONNECTION_RESOURCE_TYPE,
  ConnectionManagementError,
  ConnectionManagementGate,
  ConnectorRegistry,
  EgressService,
  createConnectionsPlugin,
  type AuthMethodDefinition,
  type AuthAttemptRecord,
  type ConnectionCoreStore,
  type ConnectionIndexRecord,
  type ExternalAccountRecord,
  type ConnectionsHost,
  type ProviderDefinition,
  type ProviderAppRecord
} from '@keeco/connections';
import { registerConnectionsV1Routes } from '../apps/api/src/connections-v1.js';

/**
 * 连接管理统一授权（2026-10-30 设计 §4.2/§6，任务 3 第一部分）：
 * 三个层面钉住同一件事——每个管理动作先经统一授权端口判定，资源
 * 归属锚定持久行，拒绝路径没有引擎/秘密/外部副作用。
 * - 门层（ConnectionManagementGate）：决定映射、有效期（含非法日期）、
 *   持久行归属、应用边界（产品受信/个人一律拒绝/异租户拒绝）。
 * - 宿主层（真实 AuthorizationPortService + 真实插件）：默认评估器
 *   生命周期（注册/随 Fiber 撤回、企业类型不注册）、跨归属拒绝、
 *   无端口/无评估器诚实不可用。
 * - 路由层（裸 Fastify inject）：HTTP 状态映射与响应不泄密。
 * 本文件不接持久 auditSink，也不声称接好 run-principal——那是后续
 * 独立任务。
 */

const tenantId = 'tenant-1';
const userId = 'user-1';
const scope = { tenantId, userId };
const otherUserScope = { tenantId, userId: 'user-2' };
const foreignTenant = 'tenant-2';

const accountPrincipal: Principal = {
  kind: 'account',
  accountId: 'account-1',
  scope,
  proof: { kind: 'session', sessionId: 'session-1' }
};
const otherUserPrincipal: Principal = {
  kind: 'account',
  accountId: 'account-2',
  scope: otherUserScope,
  proof: { kind: 'session', sessionId: 'session-2' }
};
const localOwnerPrincipal: Principal = {
  kind: 'local-owner',
  ownerId: 'owner-1',
  deviceId: 'device-1',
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

const showCodeStep: AuthStep = {
  kind: 'show-code',
  userCode: 'ABCD-1234',
  verificationUri: 'https://github.com/login/device',
  intervalSec: 5,
  expiresAt: '2030-01-01T00:00:00Z'
};

function allowDecision(
  extra: {
    policyVersion?: string;
    expiresAt?: string | null;
    obligations?: readonly Obligation[];
  } = {}
): Decision {
  return {
    effect: 'allow',
    decisionId: newEntityId(),
    policyVersion: extra.policyVersion ?? 'connections-owner-scope',
    expiresAt: extra.expiresAt ?? null,
    obligations: extra.obligations ? [...extra.obligations] : [{ kind: 'audit' }]
  };
}

function denyDecision(reason = 'connection_not_owner'): Decision {
  return { effect: 'deny', decisionId: newEntityId(), reason };
}

/** 忠实的内存核心存储：真实代码路径 + 写入计数（断言拒绝路径零副作用）。 */
class MemoryCore implements ConnectionCoreStore {
  async commitAttemptSecret(): Promise<void> {
    throw new Error('management fixture');
  }
  async commitAuthorization(): Promise<ConnectionIndexRecord> {
    throw new Error('This management-only fixture does not publish credentials.');
  }
  async commitRefresh(): Promise<ConnectionIndexRecord> {
    throw new Error('management fixture');
  }
  async claimRefresh(): Promise<ConnectionIndexRecord | null> {
    throw new Error('management fixture');
  }
  async refreshInProgress(): Promise<boolean> {
    throw new Error('management fixture');
  }
  async failRefresh(): Promise<boolean> {
    throw new Error('management fixture');
  }
  readonly apps = new Map<string, ProviderAppRecord>();
  readonly connections = new Map<string, ConnectionIndexRecord>();
  readonly attempts = new Map<string, AuthAttemptRecord>();
  insertAttemptCalls = 0;
  saveAppCalls = 0;
  private appSeq = 0;
  private accountSeq = 0;
  private readonly externalAccounts = new Map<string, ExternalAccountRecord>();
  private readonly revocations = new Map<
    string,
    {
      owner: string | null;
      until: string | null;
      retryAt: string | null;
      acknowledged: boolean;
    }
  >();

  async beginRevocation(id: string) {
    const row = await this.connectionOf(id);
    if (!row || row.status === 'revoked') return row;
    if (row.status !== 'revoke_pending')
      this.revocations.set(id, { owner: null, until: null, retryAt: null, acknowledged: false });
    return this.updateConnection(id, { status: 'revoke_pending' });
  }

  async pendingRevocations(now: string) {
    return [...this.connections.values()].filter((row) => {
      const job = this.revocations.get(row.connectionId);
      return (
        row.status === 'revoke_pending' &&
        (!job?.until || job.until <= now) &&
        (!job?.retryAt || job.retryAt <= now)
      );
    });
  }

  async claimRevocation(id: string, owner: string, now: string, until: string) {
    const connection = (await this.pendingRevocations(now)).find((row) => row.connectionId === id);
    if (!connection) return null;
    const job = this.revocations.get(id) ?? {
      owner: null,
      until: null,
      retryAt: null,
      acknowledged: false
    };
    this.revocations.set(id, { ...job, owner, until });
    return { connection, providerRevoked: job.acknowledged };
  }

  async acknowledgeRevocation(id: string, owner: string, now: string) {
    const job = this.revocations.get(id);
    if (!job || job.owner !== owner || !job.until || job.until <= now) return false;
    job.acknowledged = true;
    return true;
  }

  async finishRevocation(id: string, owner: string, now: string) {
    const job = this.revocations.get(id);
    if (!job?.acknowledged || job.owner !== owner || !job.until || job.until <= now) return false;
    await this.updateConnection(id, { status: 'revoked' });
    this.revocations.delete(id);
    return true;
  }

  async releaseRevocation(id: string, owner: string, retryAt: string) {
    const job = this.revocations.get(id);
    if (job?.owner === owner)
      this.revocations.set(id, { ...job, owner: null, until: null, retryAt });
  }

  async saveApp(input: {
    providerId: string;
    appType: string;
    clientType: string;
    clientId: string;
    tenantId: string | null;
    redirectUris: readonly string[];
    owner?: { kind: 'account' | 'local-owner'; id: string } | null;
  }): Promise<ProviderAppRecord> {
    this.saveAppCalls += 1;
    const sameOwner = (
      a: { kind: string; id: string } | null,
      b: { kind: string; id: string } | null
    ): boolean => Boolean(a && b && a.kind === b.kind && a.id === b.id);
    const existing = [...this.apps.values()].find((app) => {
      if (
        app.providerId !== input.providerId ||
        app.appType !== input.appType ||
        app.clientId !== input.clientId
      )
        return false;
      return input.appType === 'personal'
        ? sameOwner(app.owner, input.owner ?? null)
        : (app.tenantId ?? null) === input.tenantId;
    });
    if (existing) return existing;
    const record: ProviderAppRecord = {
      appId: `app-${++this.appSeq}`,
      providerId: input.providerId,
      appType: input.appType as ProviderAppRecord['appType'],
      clientType: input.clientType as ProviderAppRecord['clientType'],
      tenantId: input.tenantId,
      clientId: input.clientId,
      secretRef: null,
      redirectUris: [...input.redirectUris],
      status: 'active',
      owner: input.appType === 'personal' ? (input.owner ?? null) : null,
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString()
    };
    this.apps.set(record.appId, record);
    return record;
  }

  async listApps(filter?: {
    providerId?: string;
    tenantId?: string | null;
    owner?: { kind: 'account' | 'local-owner'; id: string };
  }) {
    const sameOwner = (
      a: { kind: string; id: string } | null,
      b: { kind: string; id: string }
    ): boolean => Boolean(a && a.kind === b.kind && a.id === b.id);
    return [...this.apps.values()].filter(
      (app) =>
        (!filter?.providerId || app.providerId === filter.providerId) &&
        (filter?.tenantId === undefined || (app.tenantId ?? null) === filter.tenantId) &&
        (!filter?.owner || sameOwner(app.owner, filter.owner))
    );
  }

  async appOf(appId: string) {
    return this.apps.get(appId) ?? null;
  }

  async externalAccountOf(id: string) {
    return this.externalAccounts.get(id) ?? null;
  }

  async upsertExternalAccount(input: {
    providerId: string;
    providerAppId: string;
    subject: string;
    tenantKey: string | null;
    label: string;
  }) {
    const found = [...this.externalAccounts.values()].find(
      (account) =>
        account.providerId === input.providerId &&
        account.providerAppId === input.providerAppId &&
        account.subject === input.subject
    );
    if (found) return found;
    const record = {
      id: `ext-${++this.accountSeq}`,
      firstSeenAt: new Date().toISOString(),
      ...input
    };
    this.externalAccounts.set(record.id, record);
    return record;
  }

  async insertConnection(input: Omit<ConnectionIndexRecord, 'createdAt' | 'updatedAt'>) {
    const record: ConnectionIndexRecord = {
      ...input,
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString()
    };
    this.connections.set(record.connectionId, record);
    return record;
  }

  async updateConnection(
    connectionId: string,
    patch: Partial<
      Pick<
        ConnectionIndexRecord,
        | 'grantedScopes'
        | 'enabledOperations'
        | 'status'
        | 'credentialRevision'
        | 'expiresAt'
        | 'externalAccountId'
      >
    >
  ) {
    const current = this.connections.get(connectionId);
    if (!current) throw new Error('connection missing');
    const next = { ...current, ...patch, updatedAt: new Date().toISOString() };
    this.connections.set(connectionId, next);
    return next;
  }

  async connectionOf(connectionId: string) {
    return this.connections.get(connectionId) ?? null;
  }

  async listConnections(tenant: string, user: string, filter?: { providerId?: string }) {
    return [...this.connections.values()].filter(
      (row) =>
        row.tenantId === tenant &&
        row.userId === user &&
        (!filter?.providerId || row.providerId === filter.providerId)
    );
  }

  async insertAttempt(input: Omit<AuthAttemptRecord, 'createdAt' | 'updatedAt'>) {
    this.insertAttemptCalls += 1;
    const record: AuthAttemptRecord = {
      ...input,
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString()
    };
    this.attempts.set(record.attemptId, record);
    return record;
  }

  async updateAttempt(
    attemptId: string,
    patch: Partial<
      Pick<
        AuthAttemptRecord,
        | 'status'
        | 'failureCode'
        | 'leaseOwner'
        | 'leaseUntil'
        | 'connectionId'
        | 'stateHash'
        | 'lastStep'
      >
    >
  ) {
    const current = this.attempts.get(attemptId);
    if (!current) throw new Error('attempt missing');
    const next = { ...current, ...patch, updatedAt: new Date().toISOString() };
    this.attempts.set(attemptId, next);
    return next;
  }

  async listMethodAttemptsToCancel(methodId: string) {
    return [...this.attempts.values()].filter(
      (attempt) =>
        attempt.authMethod === methodId && ['pending', 'cancelled'].includes(attempt.status)
    );
  }

  async listPendingAttempts() {
    return [...this.attempts.values()].filter((attempt) => attempt.status === 'pending');
  }

  async attemptOf(attemptId: string) {
    return this.attempts.get(attemptId) ?? null;
  }

  async findPendingAttemptByState(stateHash: string) {
    return (
      [...this.attempts.values()].find(
        (row) => row.status === 'pending' && row.stateHash === stateHash
      ) ?? null
    );
  }

  async tryAcquireAttemptLease() {
    return true;
  }

  async markExpiredAttempts() {
    return 0;
  }
}

async function seedConnection(
  core: MemoryCore,
  over: Partial<Omit<ConnectionIndexRecord, 'createdAt' | 'updatedAt'>> = {}
) {
  return core.insertConnection({
    connectionId: `conn-${newEntityId()}`,
    tenantId,
    userId,
    providerId: 'github',
    providerAppId: null,
    externalAccountId: null,
    authMethod: 'device-code',
    grantedScopes: ['repo'],
    enabledOperations: [],
    status: 'active',
    credentialRevision: 1,
    expiresAt: null,
    ...over
  });
}

async function seedApp(
  core: MemoryCore,
  over: {
    providerId?: string;
    appType?: 'product' | 'enterprise' | 'personal';
    clientType?: 'public' | 'confidential';
    clientId?: string;
    tenantId?: string | null;
    owner?: { kind: 'account' | 'local-owner'; id: string } | null;
  } = {}
) {
  return core.saveApp({
    providerId: over.providerId ?? 'github',
    appType: over.appType ?? 'enterprise',
    clientType: over.clientType ?? 'public',
    clientId: over.clientId ?? `client-${newEntityId()}`,
    tenantId: over.tenantId === undefined ? tenantId : over.tenantId,
    redirectUris: [],
    ...(over.owner !== undefined ? { owner: over.owner } : {})
  });
}

function registryFixture() {
  const registry = new ConnectorRegistry();
  const begin = vi.fn(async () => showCodeStep);
  registry.provider({
    id: 'github',
    title: 'GitHub',
    appTypes: ['product', 'enterprise', 'personal'],
    clientTypes: ['public', 'confidential'],
    authMethods: ['device-code'],
    scopes: {},
    endpoints: { origins: ['https://github.com'] },
    productApp: { clientId: 'keeco-public', clientType: 'public' },
    hooks: {}
  });
  registry.authMethod({
    id: 'device-code',
    available: () => true,
    begin,
    continue: async () => ({ kind: 'waiting' }) as AuthStep
  } as AuthMethodDefinition);
  return { registry, begin };
}

interface HostFixtureOptions {
  readonly authority?: 'account' | 'device';
  /** false = 不传 evaluatorPort（宿主不注册默认评估器）。 */
  readonly withEvaluatorPort?: boolean;
  /** false = 不传 authorization（管理门与调用面整体缺席）。 */
  readonly withAuthorization?: boolean;
}

async function hostFixture(options: HostFixtureOptions = {}) {
  const ctx = new Context();
  const port = new AuthorizationPortService(ctx, {
    hostAuthority: options.authority ?? 'account'
  });
  const core = new MemoryCore();
  const credentials = new InMemoryCredentialStore();
  const { registry, begin } = registryFixture();
  const fiber = await ctx.plugin(
    createConnectionsPlugin({
      resolveAccountId: async (_tenant, accountId) => accountId,
      store: credentials,
      registry,
      coreStore: core,
      egress: new EgressService(new Context()),
      hostFacts: HOST_FACTS,
      ...(options.withAuthorization === false ? {} : { authorization: port }),
      ...(options.withEvaluatorPort === false ? { evaluatorPort: null } : { evaluatorPort: port })
    })
  );
  return { ctx, port, core, credentials, registry, begin, host: ctx.connections, fiber };
}

function rejectionOf(error: unknown): ConnectionManagementError {
  return error as ConnectionManagementError;
}

// ---- 门层：决定映射与有效期 ----

describe('management gate — decision effects and expiry (§4.2)', () => {
  function gateWith(decision: Decision | 'throw') {
    const authorize = vi.fn(async (): Promise<Decision> => {
      if (decision === 'throw') throw new Error('port offline');
      return decision;
    });
    return {
      gate: new ConnectionManagementGate({ authorization: { authorize }, store: new MemoryCore() }),
      authorize
    };
  }

  it('admits allow with null expiry (unlimited) and future expiry', async () => {
    await gateWith(allowDecision({ expiresAt: null })).gate.authorizeAppList(accountPrincipal);
    await gateWith(
      allowDecision({ expiresAt: new Date(Date.now() + 60_000).toISOString() })
    ).gate.authorizeAppList(accountPrincipal);
  });

  it('refuses an expired allow: expiry ends the decision, not the check', async () => {
    const { gate, authorize } = gateWith(
      allowDecision({ expiresAt: new Date(Date.now() - 1_000).toISOString() })
    );
    const error = rejectionOf(await gate.authorizeAppList(accountPrincipal).catch((e) => e));
    expect(error).toMatchObject({
      code: 'authorization_refused',
      status: 403
    });
    expect(authorize).toHaveBeenCalledTimes(1);
  });

  it('refuses an allow with an invalid expiresAt (NaN must not slip through)', async () => {
    const { gate } = gateWith(allowDecision({ expiresAt: 'not-a-timestamp' }));
    const error = rejectionOf(await gate.authorizeAppList(accountPrincipal).catch((e) => e));
    expect(error).toMatchObject({ code: 'authorization_refused', status: 403 });
  });

  it('maps deny/step_up/approval_required/unavailable to their HTTP statuses', async () => {
    const cases: [Decision, string, number][] = [
      [denyDecision(), 'authorization_refused', 403],
      [
        { effect: 'step_up', decisionId: newEntityId(), method: 'password' },
        'authorization_step_up',
        401
      ],
      [
        { effect: 'approval_required', decisionId: newEntityId(), approval: 'external-write' },
        'authorization_approval_required',
        202
      ],
      [
        { effect: 'unavailable', decisionId: newEntityId(), reason: 'no_evaluator' },
        'authorization_offline',
        503
      ]
    ];
    for (const [decision, code, status] of cases) {
      const { gate } = gateWith(decision);
      const error = rejectionOf(await gate.authorizeAppList(accountPrincipal).catch((e) => e));
      expect(error).toMatchObject({ code, status });
    }
  });

  it('treats a throwing port as offline (503), never as passed', async () => {
    const { gate } = gateWith('throw');
    const error = rejectionOf(await gate.authorizeAppList(accountPrincipal).catch((e) => e));
    expect(error).toMatchObject({ code: 'authorization_offline', status: 503 });
  });

  it('refuses principals without an owner scope for scope-anchored actions', async () => {
    const device: Principal = {
      kind: 'device',
      deviceId: 'device-9',
      onBehalfOf: { kind: 'account', accountId: 'account-9' },
      proof: { kind: 'device', keyId: 'key-9', verifiedBy: 'device-trust' }
    };
    const { gate, authorize } = gateWith(allowDecision());
    const error = rejectionOf(await gate.authorizeAppList(device).catch((e) => e));
    expect(error).toMatchObject({ code: 'authorization_refused', status: 403 });
    expect(authorize).not.toHaveBeenCalled();
  });
});

// ---- 门层：持久行归属与应用边界 ----

describe('management gate — persisted-row attribution and app boundaries', () => {
  it('authorizes attempts against the persisted row scope, not the caller scope', async () => {
    const core = new MemoryCore();
    await core.insertAttempt({
      attemptId: 'attempt-1',
      tenantId: foreignTenant,
      userId: 'user-9',
      initiatorKind: 'account',
      providerId: 'github',
      providerAppId: null,
      authMethod: 'device-code',
      connectionId: null,
      requestedScopes: [],
      stateHash: null,
      returnTo: null,
      status: 'pending',
      failureCode: null,
      lastStep: null,
      leaseOwner: null,
      leaseUntil: null,
      expiresAt: null
    });
    const authorize = vi.fn(async (_request: AuthorizationRequest) => denyDecision());
    const gate = new ConnectionManagementGate({ authorization: { authorize }, store: core });
    const error = rejectionOf(
      await gate
        .authorizeAttempt(accountPrincipal, 'attempt-1', 'connection.attempt.read')
        .catch((e) => e)
    );
    expect(error).toMatchObject({ code: 'authorization_refused', status: 403 });
    const request = authorize.mock.calls[0]![0] as AuthorizationRequest;
    // 资源归属取尝试行（异租户）：端口按行判，调用方不能改写归属。
    expect(request.resource).toMatchObject({
      type: CONNECTION_ATTEMPT_RESOURCE_TYPE,
      id: 'attempt-1',
      scope: { tenantId: foreignTenant, userId: 'user-9' }
    });
    expect(request.action).toBe('connection.attempt.read');
    expect(core.insertAttemptCalls).toBe(1); // 门只读不写。
  });

  it('returns 404 for missing rows without consulting the port', async () => {
    const authorize = vi.fn(async (_request: AuthorizationRequest) => allowDecision());
    const gate = new ConnectionManagementGate({
      authorization: { authorize },
      store: new MemoryCore()
    });
    await expect(
      gate.authorizeAttempt(accountPrincipal, 'none', 'connection.attempt.read')
    ).rejects.toMatchObject({ code: 'attempt_not_found', status: 404 });
    await expect(
      gate.authorizeConnection(accountPrincipal, 'none', 'connection.update')
    ).rejects.toMatchObject({ code: 'connection_not_found', status: 404 });
    await expect(
      gate.authorizeBegin(accountPrincipal, { providerId: 'github', connectionId: 'none' })
    ).rejects.toMatchObject({ code: 'connection_not_found', status: 404 });
    expect(authorize).not.toHaveBeenCalled();
  });

  it('uses connection.create for new connections and connection.authorize for re-auth', async () => {
    const core = new MemoryCore();
    const app = await seedApp(core, {
      appType: 'personal',
      tenantId,
      owner: { kind: 'account', id: 'account-1' }
    });
    const row = await seedConnection(core, { providerAppId: app.appId });
    const authorize = vi.fn(async (_request: AuthorizationRequest) => allowDecision());
    const gate = new ConnectionManagementGate({ authorization: { authorize }, store: core });
    await gate.authorizeBegin(accountPrincipal, { providerId: 'github' });
    const create = authorize.mock.calls[0]![0] as AuthorizationRequest;
    expect(create.action).toBe('connection.create');
    expect(create.resource).toMatchObject({ type: CONNECTION_RESOURCE_TYPE, id: null, scope });

    await gate.authorizeBegin(accountPrincipal, {
      providerId: 'github',
      connectionId: row.connectionId
    });
    const reauth = authorize.mock.calls[1]![0] as AuthorizationRequest;
    expect(reauth.action).toBe('connection.authorize');
    expect(reauth.resource).toMatchObject({
      id: row.connectionId,
      scope: { tenantId: row.tenantId, userId: row.userId }
    });
  });

  it('uses the persisted scope and current provider lifetime for app-less reauthorization', async () => {
    const core = new MemoryCore();
    const registry = new ConnectorRegistry();
    const dispose = registry.provider({
      id: 'service',
      title: 'Service',
      appTypes: ['personal'],
      clientTypes: ['public'],
      applicationRequired: false,
      authMethods: ['secret-input'],
      scopes: {},
      endpoints: { origins: [] },
      hooks: {}
    });
    const row = await seedConnection(core, {
      providerId: 'service',
      authMethod: 'secret-input',
      userId: 'user-2'
    });
    const authorize = vi.fn(async (request: AuthorizationRequest) =>
      request.resource.scope?.userId === 'user-1'
        ? allowDecision()
        : denyDecision('persisted_owner_denied')
    );
    const gate = new ConnectionManagementGate({
      authorization: { authorize },
      store: core,
      registry
    });
    await expect(
      gate.authorizeBegin(accountPrincipal, {
        providerId: 'service',
        connectionId: row.connectionId
      })
    ).rejects.toMatchObject({ message: 'persisted_owner_denied', status: 403 });
    expect(authorize).toHaveBeenCalledWith(
      expect.objectContaining({
        action: 'connection.authorize',
        resource: { type: CONNECTION_RESOURCE_TYPE, id: row.connectionId, scope: otherUserScope }
      })
    );
    dispose();
    authorize.mockClear();
    await expect(
      gate.authorizeBegin(accountPrincipal, {
        providerId: 'service',
        connectionId: row.connectionId
      })
    ).rejects.toMatchObject({ code: 'authorization_refused', status: 403 });
    expect(authorize).not.toHaveBeenCalled();
  });

  it.each([
    'missing-registry',
    'missing-provider',
    'required-app',
    'default-app',
    'oauth-record',
    'different-provider',
    'replace-app'
  ] as const)(
    'refuses app-less reauthorization with %s before policy or effects',
    async (boundary) => {
      const core = new MemoryCore();
      const registry = new ConnectorRegistry();
      const provider: ProviderDefinition = {
        id: 'service',
        title: 'Service',
        appTypes: ['personal'],
        clientTypes: ['public'],
        applicationRequired: false,
        authMethods: ['secret-input'],
        scopes: {},
        endpoints: { origins: [] },
        hooks: {}
      };
      if (boundary !== 'missing-provider') {
        const { applicationRequired: _app, ...requiredByDefault } = provider;
        registry.provider(
          boundary === 'default-app'
            ? requiredByDefault
            : {
                ...provider,
                applicationRequired: boundary === 'required-app'
              }
        );
      }
      const row = await seedConnection(core, {
        providerId: 'service',
        authMethod: boundary === 'oauth-record' ? 'device-code' : 'secret-input'
      });
      const authorize = vi.fn(async () => allowDecision());
      const gate = new ConnectionManagementGate({
        authorization: { authorize },
        store: core,
        ...(boundary === 'missing-registry' ? {} : { registry })
      });
      await expect(
        gate.authorizeBegin(accountPrincipal, {
          providerId: boundary === 'different-provider' ? 'github' : 'service',
          connectionId: row.connectionId,
          ...(boundary === 'replace-app' ? { appId: newEntityId() } : {})
        })
      ).rejects.toMatchObject({ code: 'authorization_refused', status: 403 });
      expect(authorize).not.toHaveBeenCalled();
      expect(core.insertAttemptCalls).toBe(0);
    }
  );

  it('validates explicit apps: missing/mismatched/inactive/foreign-tenant all refused', async () => {
    const core = new MemoryCore();
    const authorize = vi.fn(async (_request: AuthorizationRequest) => allowDecision());
    const gate = new ConnectionManagementGate({ authorization: { authorize }, store: core });

    // 不存在 → 404。
    await expect(
      gate.authorizeBegin(accountPrincipal, { providerId: 'github', appId: 'none' })
    ).rejects.toMatchObject({ code: 'app_not_found', status: 404 });

    // 提供方不匹配 → 403。
    const otherProvider = await seedApp(core, { providerId: 'feishu' });
    await expect(
      gate.authorizeBegin(accountPrincipal, { providerId: 'github', appId: otherProvider.appId })
    ).rejects.toMatchObject({ code: 'authorization_refused', status: 403 });

    // 异租户企业应用 → 403：知道别的租户 appId 不能发起授权。
    const foreign = await seedApp(core, { tenantId: foreignTenant });
    await expect(
      gate.authorizeBegin(accountPrincipal, { providerId: 'github', appId: foreign.appId })
    ).rejects.toMatchObject({ code: 'authorization_refused', status: 403 });

    // 应用校验失败时端口未被咨询、尝试行未落。
    expect(authorize).not.toHaveBeenCalled();
    expect(core.insertAttemptCalls).toBe(0);
  });

  it('validates personal apps by the persisted owner: history, cross-user, cross-kind refused; own allowed', async () => {
    const core = new MemoryCore();
    const authorize = vi.fn(async (_request: AuthorizationRequest) => allowDecision());
    const gate = new ConnectionManagementGate({ authorization: { authorize }, store: core });

    // owner 为 null 的历史行保持拒绝（不自动认领）。
    const legacy = await seedApp(core, { appType: 'personal', tenantId: null, owner: null });
    await expect(
      gate.authorizeBegin(accountPrincipal, { providerId: 'github', appId: legacy.appId })
    ).rejects.toMatchObject({ code: 'authorization_refused', status: 403 });

    // 同租户其他用户的个人应用：owner 不一致 → 403。
    const others = await seedApp(core, {
      appType: 'personal',
      tenantId,
      owner: { kind: 'account', id: 'account-2' }
    });
    await expect(
      gate.authorizeBegin(accountPrincipal, { providerId: 'github', appId: others.appId })
    ).rejects.toMatchObject({ code: 'authorization_refused', status: 403 });

    // 跨 owner 种类（本机所有者 ≠ 账号）：同样拒绝。
    await expect(
      gate.authorizeBegin(localOwnerPrincipal, { providerId: 'github', appId: others.appId })
    ).rejects.toMatchObject({ code: 'authorization_refused', status: 403 });

    // 自己的个人应用：门放行给端口（引擎再做产品/宿主终审）。
    const own = await seedApp(core, {
      appType: 'personal',
      tenantId,
      owner: { kind: 'account', id: 'account-1' }
    });
    await gate.authorizeBegin(accountPrincipal, { providerId: 'github', appId: own.appId });
    expect(authorize).toHaveBeenCalledTimes(1);
    expect(core.insertAttemptCalls).toBe(0);
  });

  it('lets own-tenant enterprise apps and product rows through to the port/engine', async () => {
    const core = new MemoryCore();
    const authorize = vi.fn(async (_request: AuthorizationRequest) => allowDecision());
    const gate = new ConnectionManagementGate({ authorization: { authorize }, store: core });
    const own = await seedApp(core, { tenantId });
    await gate.authorizeBegin(accountPrincipal, { providerId: 'github', appId: own.appId });
    // 产品行在门层放行：产品信任由引擎对照受信 provider.productApp 终审。
    const product = await seedApp(core, {
      appType: 'product',
      clientType: 'public',
      clientId: 'keeco-public',
      tenantId: null
    });
    await gate.authorizeBegin(accountPrincipal, { providerId: 'github', appId: product.appId });
    expect(authorize).toHaveBeenCalledTimes(2);
  });

  it('pins the original app on re-auth: no swap, no unbound legacy rows, no skipped ownership', async () => {
    const core = new MemoryCore();
    const authorize = vi.fn(async (_request: AuthorizationRequest) => allowDecision());
    const gate = new ConnectionManagementGate({ authorization: { authorize }, store: core });
    const own = await seedApp(core, {
      appType: 'personal',
      tenantId,
      owner: { kind: 'account', id: 'account-1' }
    });
    const row = await seedConnection(core, { providerAppId: own.appId });

    // 显式传不同的 appId（哪怕也在本租户）：拒绝换应用。
    const alternative = await seedApp(core, { tenantId });
    await expect(
      gate.authorizeBegin(accountPrincipal, {
        providerId: 'github',
        appId: alternative.appId,
        connectionId: row.connectionId
      })
    ).rejects.toMatchObject({ code: 'authorization_refused', status: 403 });

    // 原连接未绑定应用（providerAppId=null）：明确要求新建连接。
    const legacy = await seedConnection(core, { providerAppId: null });
    await expect(
      gate.authorizeBegin(accountPrincipal, {
        providerId: 'github',
        connectionId: legacy.connectionId
      })
    ).rejects.toMatchObject({ code: 'authorization_refused', status: 403 });

    // 原连接绑定了别人的个人应用：即使连接行在本归属，也按 owner 拒绝，
    // 先于端口咨询。
    const others = await seedApp(core, {
      appType: 'personal',
      tenantId,
      owner: { kind: 'account', id: 'account-2' }
    });
    const borrowed = await seedConnection(core, { providerAppId: others.appId });
    await expect(
      gate.authorizeBegin(accountPrincipal, {
        providerId: 'github',
        connectionId: borrowed.connectionId
      })
    ).rejects.toMatchObject({ code: 'authorization_refused', status: 403 });

    expect(authorize).not.toHaveBeenCalled();
    expect(core.insertAttemptCalls).toBe(0);

    // 自己的连接 + 自己的个人应用：放行（端口判定 connection.authorize）。
    await gate.authorizeBegin(accountPrincipal, {
      providerId: 'github',
      connectionId: row.connectionId
    });
    expect(authorize).toHaveBeenCalledTimes(1);
    expect((authorize.mock.calls[0]![0] as AuthorizationRequest).action).toBe(
      'connection.authorize'
    );
  });

  it('refuses product registration outright and routes enterprise to the enterprise-app type', async () => {
    const core = new MemoryCore();
    const authorize = vi.fn(async (_request: AuthorizationRequest) => allowDecision());
    const gate = new ConnectionManagementGate({ authorization: { authorize }, store: core });
    // 产品应用是全局受信配置：门直接 403，端口不咨询。
    await expect(gate.authorizeAppSave(accountPrincipal, 'product')).rejects.toMatchObject({
      code: 'authorization_refused',
      status: 403
    });
    expect(authorize).not.toHaveBeenCalled();
    // 企业应用按企业资源类型判定（宿主没有默认评估器）。
    await gate.authorizeAppSave(accountPrincipal, 'enterprise');
    const request = authorize.mock.calls[0]![0] as AuthorizationRequest;
    expect(request.resource.type).toBe(CONNECTION_ENTERPRISE_APP_RESOURCE_TYPE);
    expect(request.resource.scope).toEqual(scope);
    // 个人应用经 connections.app 类型判定，写路径由引擎拒绝（503）。
    await gate.authorizeAppSave(accountPrincipal, 'personal');
    const personal = authorize.mock.calls[1]![0] as AuthorizationRequest;
    expect(personal.resource.type).toBe(CONNECTION_APP_RESOURCE_TYPE);
  });
});

// ---- 宿主层：默认评估器生命周期与统一授权路径 ----

describe('connections host — default evaluators and management paths', () => {
  it('registers owner-scope evaluators for connection/attempt/app but never enterprise-app', async () => {
    const { port, ctx, fiber } = await hostFixture();
    try {
      for (const type of [
        CONNECTION_RESOURCE_TYPE,
        CONNECTION_ATTEMPT_RESOURCE_TYPE,
        CONNECTION_APP_RESOURCE_TYPE,
        'connections.disconnect'
      ]) {
        expect(port.evaluatorTypes()).toContain(type);
      }
      expect(port.evaluatorTypes()).not.toContain(CONNECTION_ENTERPRISE_APP_RESOURCE_TYPE);
      // Fiber 卸载即撤回全部默认评估器。
      await fiber.dispose();
      expect(port.evaluatorTypes()).not.toContain(CONNECTION_RESOURCE_TYPE);
      expect(port.evaluatorTypes()).not.toContain(CONNECTION_APP_RESOURCE_TYPE);
    } finally {
      await ctx.fiber.dispose();
    }
  });

  it('allows the owner to update operations and denies other users by persisted row', async () => {
    const { core, host, ctx, fiber } = await hostFixture();
    try {
      const row = await seedConnection(core);
      const updated = await host.updateConnectionOperations(accountPrincipal, row.connectionId, [
        'issues.read'
      ]);
      expect(updated?.enabledOperations).toEqual(['issues.read']);

      // 同租户其他用户：按持久行拒绝，行保持原状。
      const error = rejectionOf(
        await host
          .updateConnectionOperations(otherUserPrincipal, row.connectionId, ['admin.all'])
          .catch((e) => e)
      );
      expect(error).toMatchObject({ code: 'authorization_refused', status: 403 });
      expect(core.connections.get(row.connectionId)?.enabledOperations).toEqual(['issues.read']);
    } finally {
      await fiber.dispose();
      await ctx.fiber.dispose();
    }
  });

  it('denies cross-owner disconnect before any credential is touched', async () => {
    const { core, credentials, host, ctx, fiber } = await hostFixture();
    try {
      const row = await seedConnection(core);
      await credentials.modifyRecord(
        tenantId,
        credentialKey('connection', row.connectionId),
        () => ({
          accessToken: 'secret-1'
        })
      );
      const error = rejectionOf(
        await host.disconnectConnection(otherUserPrincipal, row.connectionId).catch((e) => e)
      );
      expect(error).toMatchObject({ code: 'authorization_refused', status: 403 });
      // 拒绝路径零副作用：凭据仍在、状态未改。
      expect(
        await credentials.readRecord(tenantId, credentialKey('connection', row.connectionId))
      ).toEqual({
        accessToken: 'secret-1'
      });
      expect(core.connections.get(row.connectionId)?.status).toBe('active');
      // 归属内主体断开：本地凭据先行删除。
      await host.disconnectConnection(accountPrincipal, row.connectionId);
      expect(
        await credentials.readRecord(tenantId, credentialKey('connection', row.connectionId))
      ).toBeUndefined();
      expect(core.connections.get(row.connectionId)?.status).toBe('revoked');
    } finally {
      await fiber.dispose();
      await ctx.fiber.dispose();
    }
  });

  it('is honestly unavailable without the authorization port or without evaluators', async () => {
    // 无端口：管理门整体缺席（503 management_unavailable），不降级放行。
    const noPort = await hostFixture({ withAuthorization: false, withEvaluatorPort: false });
    try {
      expect(noPort.host.management).toBeNull();
      const error = rejectionOf(
        await noPort.host.updateConnectionOperations(accountPrincipal, 'any', ['x']).catch((e) => e)
      );
      expect(error).toMatchObject({ code: 'management_unavailable', status: 503 });
    } finally {
      await noPort.fiber.dispose();
      await noPort.ctx.fiber.dispose();
    }

    // 有端口、宿主未注册评估器（evaluatorPort 缺席）：no_evaluator → 503。
    const noEvaluator = await hostFixture({ withEvaluatorPort: false });
    try {
      const row = await seedConnection(noEvaluator.core);
      const error = rejectionOf(
        await noEvaluator.host
          .updateConnectionOperations(accountPrincipal, row.connectionId, ['x'])
          .catch((e) => e)
      );
      expect(error).toMatchObject({ code: 'authorization_offline', status: 503 });
      expect(error.message).toContain('no_evaluator');
    } finally {
      await noEvaluator.fiber.dispose();
      await noEvaluator.ctx.fiber.dispose();
    }
  });

  it('serves local-owner principals on a device-authority host', async () => {
    const { core, host, ctx, fiber } = await hostFixture({ authority: 'device' });
    try {
      const row = await seedConnection(core);
      const updated = await host.updateConnectionOperations(localOwnerPrincipal, row.connectionId, [
        'repo.read'
      ]);
      expect(updated?.enabledOperations).toEqual(['repo.read']);
      const error = rejectionOf(
        await host
          .updateConnectionOperations(otherUserPrincipal, row.connectionId, ['x'])
          .catch((e) => e)
      );
      expect(error).toMatchObject({ code: 'authorization_refused', status: 403 });
    } finally {
      await fiber.dispose();
      await ctx.fiber.dispose();
    }
  });
});

// ---- 路由层：HTTP 映射、管理员评估器与零副作用 ----

describe('connections v1 routes — management authorization surface', () => {
  function appOf(host: ConnectionsHost, principal: Principal) {
    const app = Fastify();
    registerConnectionsV1Routes(app, { connections: host, principalOf: () => principal });
    return app;
  }

  it('rejects product app registration (403); personal registration works without any admin', async () => {
    const { host, ctx, fiber } = await hostFixture();
    try {
      const app = appOf(host, accountPrincipal);
      const product = await app.inject({
        method: 'POST',
        url: '/api/v1/connections/apps',
        payload: {
          providerId: 'github',
          appType: 'product',
          clientType: 'public',
          clientId: 'keeco-public'
        }
      });
      expect(product.statusCode).toBe(403);
      expect(product.json()).toMatchObject({ error: { code: 'authorization_refused' } });

      // 个人应用：无企业管理员评估器也可登记（归属内默认允许评估器覆盖），
      // owner 由路由从服务器 Principal 折算，响应不回传秘密。
      const personal = await app.inject({
        method: 'POST',
        url: '/api/v1/connections/apps',
        payload: {
          providerId: 'github',
          appType: 'personal',
          clientType: 'public',
          clientId: 'pub-1'
        }
      });
      expect(personal.statusCode).toBe(200);
      expect(personal.json()).toMatchObject({
        app: { appType: 'personal', clientType: 'public', clientId: 'pub-1' }
      });
      expect(JSON.stringify(personal.json())).not.toContain('clientSecret');
      expect(JSON.stringify(personal.json())).not.toContain('secretRef');

      // 伪造 owner 请求参数：请求体不接受 owner（strictObject → 400）。
      const forged = await app.inject({
        method: 'POST',
        url: '/api/v1/connections/apps',
        payload: {
          providerId: 'github',
          appType: 'personal',
          clientType: 'public',
          clientId: 'pub-2',
          owner: { kind: 'account', id: 'account-2' }
        }
      });
      expect(forged.statusCode).toBe(400);

      // 目录能看到自己的个人应用；同租户其他用户看不到。
      const mine = await app.inject({ method: 'GET', url: '/api/v1/connections/apps' });
      expect(mine.statusCode).toBe(200);
      expect((mine.json() as { apps: { appType: string }[] }).apps).toHaveLength(1);
      const otherApp = appOf(host, otherUserPrincipal);
      const theirs = await otherApp.inject({ method: 'GET', url: '/api/v1/connections/apps' });
      expect(theirs.statusCode).toBe(200);
      expect((theirs.json() as { apps: unknown[] }).apps).toHaveLength(0);
    } finally {
      await fiber.dispose();
      await ctx.fiber.dispose();
    }
  });

  it('requires a real enterprise admin evaluator: absent → 503, admin allow vs normal deny', async () => {
    const { host, port, core, ctx, fiber } = await hostFixture();
    try {
      const app = appOf(host, accountPrincipal);
      // 宿主不为企业应用注册默认评估器：登记不可用（同 scope 不放行）。
      const unavailable = await app.inject({
        method: 'POST',
        url: '/api/v1/connections/apps',
        payload: {
          providerId: 'github',
          appType: 'enterprise',
          clientType: 'confidential',
          clientId: 'conf-1'
        }
      });
      expect(unavailable.statusCode).toBe(503);
      expect(JSON.stringify(unavailable.json())).toContain('no_evaluator');

      // 接入真实企业管理员评估器：管理员放行、普通用户拒绝。
      port.evaluator(CONNECTION_ENTERPRISE_APP_RESOURCE_TYPE, {
        authority: 'account',
        async evaluate(request) {
          const allowed =
            request.principal.kind === 'account' && request.principal.accountId === 'account-admin';
          return allowed
            ? allowDecision({ policyVersion: 'enterprise-admin' })
            : denyDecision('enterprise_admin_required');
        }
      });
      const denied = await app.inject({
        method: 'POST',
        url: '/api/v1/connections/apps',
        payload: {
          providerId: 'github',
          appType: 'enterprise',
          clientType: 'confidential',
          clientId: 'conf-1'
        }
      });
      expect(denied.statusCode).toBe(403);

      const adminApp = appOf(host, {
        kind: 'account',
        accountId: 'account-admin',
        scope,
        proof: { kind: 'session', sessionId: 'session-admin' }
      });
      const accepted = await adminApp.inject({
        method: 'POST',
        url: '/api/v1/connections/apps',
        payload: {
          providerId: 'github',
          appType: 'enterprise',
          clientType: 'confidential',
          clientId: 'conf-1',
          clientSecret: 'super-secret'
        }
      });
      expect(accepted.statusCode).toBe(200);
      // 响应不含秘密本体，也不暴露凭据引用。
      const body = JSON.stringify(accepted.json());
      expect(body).not.toContain('super-secret');
      expect(body).not.toContain('secretRef');
      expect([...core.apps.values()].find((app) => app.clientId === 'conf-1')?.tenantId).toBe(
        tenantId
      );
    } finally {
      await fiber.dispose();
      await ctx.fiber.dispose();
    }
  });

  it('refuses a foreign-tenant appId before the engine touches the provider', async () => {
    const { host, core, begin, ctx, fiber } = await hostFixture();
    try {
      const app = appOf(host, accountPrincipal);
      const foreign = await seedApp(core, { tenantId: foreignTenant });
      const response = await app.inject({
        method: 'POST',
        url: '/api/v1/connections/attempts',
        payload: { providerId: 'github', appId: foreign.appId, requestedScopes: ['repo'] }
      });
      expect(response.statusCode).toBe(403);
      // 拒绝路径零副作用：无尝试行、认证方式未 begin（提供方未触达）。
      expect(core.attempts.size).toBe(0);
      expect(begin).not.toHaveBeenCalled();

      // 本归属企业应用：门放行 → 引擎真实发起（产品应用之外的成功路径）。
      const own = await seedApp(core, { tenantId });
      const ok = await app.inject({
        method: 'POST',
        url: '/api/v1/connections/attempts',
        payload: { providerId: 'github', appId: own.appId, requestedScopes: ['repo'] }
      });
      expect(ok.statusCode).toBe(200);
      expect(ok.json()).toMatchObject({ step: { kind: 'show-code' } });
      expect(core.attempts.size).toBe(1);
    } finally {
      await fiber.dispose();
      await ctx.fiber.dispose();
    }
  });

  it('refuses a begin when the allow decision is expired (403) and reports no-port hosts (503)', async () => {
    const expired = await hostFixture({ withEvaluatorPort: false });
    try {
      // 自定义评估器给出已过期的 allow：到期即拒绝，不继续。
      expired.port.evaluator(CONNECTION_RESOURCE_TYPE, {
        authority: 'account',
        async evaluate() {
          return allowDecision({ expiresAt: new Date(Date.now() - 1_000).toISOString() });
        }
      });
      const app = appOf(expired.host, accountPrincipal);
      const response = await app.inject({
        method: 'POST',
        url: '/api/v1/connections/attempts',
        payload: { providerId: 'github', requestedScopes: ['repo'] }
      });
      expect(response.statusCode).toBe(403);
      expect(expired.core.attempts.size).toBe(0);
    } finally {
      await expired.fiber.dispose();
      await expired.ctx.fiber.dispose();
    }

    const noPort = await hostFixture({ withAuthorization: false, withEvaluatorPort: false });
    try {
      const app = appOf(noPort.host, accountPrincipal);
      const response = await app.inject({
        method: 'POST',
        url: '/api/v1/connections/attempts',
        payload: { providerId: 'github', requestedScopes: ['repo'] }
      });
      expect(response.statusCode).toBe(503);
      expect(response.json()).toMatchObject({ error: { code: 'management_unavailable' } });
    } finally {
      await noPort.fiber.dispose();
      await noPort.ctx.fiber.dispose();
    }
  });

  it('keeps GET apps honest: no credentials in the catalog response', async () => {
    const { host, core, credentials, ctx, fiber } = await hostFixture();
    try {
      const own = await seedApp(core, { tenantId, clientType: 'confidential' });
      await credentials.modifyRecord(tenantId, credentialKey('provider-app', own.appId), () => ({
        clientSecret: 'catalog-secret'
      }));
      const app = appOf(host, accountPrincipal);
      const response = await app.inject({ method: 'GET', url: '/api/v1/connections/apps' });
      expect(response.statusCode).toBe(200);
      const body = JSON.stringify(response.json());
      expect(body).not.toContain('catalog-secret');
      expect(body).not.toContain('secretRef');
    } finally {
      await fiber.dispose();
      await ctx.fiber.dispose();
    }
  });
});
