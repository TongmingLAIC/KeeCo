import { afterEach, describe, expect, it, vi } from 'vitest';
import { Context } from '@keeco/cordis';
import type { AuthStep, AuthStepInput, HostFacts, Principal } from '@keeco/contracts';
import type {
  AuthAttemptRecord,
  AuthorizationCommit,
  AuthAttemptSecretCommit,
  ConnectionCoreStore,
  ConnectionIndexRecord,
  ProviderAppOwner,
  ProviderAppRecord
} from '@keeco/connections';
import {
  AuthMethodError,
  ConnectionAuthService,
  ConnectorRegistry,
  createOAuthPkceAuthMethod,
  EgressService,
  type AttemptHandle,
  type AuthMethodDefinition,
  type AuthResult,
  type BeginAuthInput
} from '@keeco/connections';

const tenantId = 'tenant-1';
const userId = 'user-1';
const scope = { tenantId, userId };
const otherTenantId = 'tenant-2';
const hostFacts: HostFacts = {
  profile: 'desktop',
  platform: 'darwin',
  arch: 'arm64',
  publicIngress: false,
  loopbackCallback: true,
  keystore: 'keychain',
  clis: {}
};
const webHostFacts: HostFacts = {
  profile: 'web',
  platform: 'linux',
  arch: 'arm64',
  publicIngress: true,
  loopbackCallback: true,
  keystore: 'server-kms',
  clis: {}
};

/** 与服务端 principal 折算一致的所有者比较（种类 + id）。 */
function sameOwner(a: ProviderAppOwner | null, b: ProviderAppOwner | null): boolean {
  return Boolean(a && b && a.kind === b.kind && a.id === b.id);
}

function nowIso(): string {
  return new Date().toISOString();
}

const accountPrincipal: Principal = {
  kind: 'account',
  accountId: 'account-1',
  scope,
  proof: { kind: 'session', sessionId: 'session-1' }
};
const otherAccountSameTenant: Principal = {
  kind: 'account',
  accountId: 'account-2',
  scope: { tenantId, userId: 'user-2' },
  proof: { kind: 'session', sessionId: 'session-2' }
};
const localOwnerPrincipal: Principal = {
  kind: 'local-owner',
  ownerId: 'owner-1',
  deviceId: 'device-1',
  scope,
  proof: { kind: 'loopback', channel: 'loopback', verifiedAt: '2026-10-30T00:00:00Z' }
};

/** 忠实的内存版核心存储：状态迁移全部走真实代码路径。 */
function memoryCore(now: () => Date = () => new Date()) {
  const apps = new Map<string, ProviderAppRecord>();
  const connections = new Map<string, ConnectionIndexRecord>();
  const attempts = new Map<string, AuthAttemptRecord>();
  let appSeq = 0;
  let accountSeq = 0;
  const externalAccounts = new Map<
    string,
    { id: string; providerId: string; providerAppId: string; subject: string; label: string }
  >();
  const preferences = new Map<string, unknown>();
  const store = {
    apps,
    connections,
    attempts,
    insertConnectionCallCount: 0,
    failInsertWith: null as string | null,
    publishPrepared: (_input: Pick<AuthorizationCommit, 'credential'>): void => {
      throw new Error('credential fixture missing');
    },
    async commitAttemptSecret(input: AuthAttemptSecretCommit) {
      const attempt = attempts.get(input.attemptId);
      if (
        !attempt ||
        attempt.status !== 'pending' ||
        attempt.leaseOwner !== input.leaseOwner ||
        (attempt.secretRevision ?? 0) !== input.expectedRevision
      )
        throw Object.assign(new Error('state changed'), {
          name: 'ConnectionCoreError',
          code: 'connection_core_conflict'
        });
      store.publishPrepared(input);
      attempts.set(input.attemptId, { ...attempt, secretRevision: input.expectedRevision + 1 });
    },
    async commitAuthorization(input: AuthorizationCommit): Promise<ConnectionIndexRecord> {
      const attempt = attempts.get(input.attemptId);
      const existing = connections.get(input.connection.connectionId);
      if (
        !attempt ||
        attempt.status !== 'pending' ||
        attempt.leaseOwner !== input.leaseOwner ||
        (input.leaseOwner &&
          (!attempt.leaseUntil || Date.parse(attempt.leaseUntil) <= now().getTime())) ||
        (attempt.expiresAt && Date.parse(attempt.expiresAt) <= now().getTime()) ||
        (input.expected
          ? !existing ||
            existing.status !== input.expected.status ||
            existing.credentialRevision !== input.expected.revision
          : existing)
      )
        throw Object.assign(new Error('state changed'), { code: 'connection_core_conflict' });
      if (!existing && store.failInsertWith) throw new Error(store.failInsertWith);
      const record = {
        ...input.connection,
        createdAt: existing?.createdAt ?? now().toISOString(),
        updatedAt: now().toISOString()
      };
      // Deterministic state adapter only; real SQLite/PG atomicity has separate contracts.
      store.publishPrepared(input);
      connections.set(record.connectionId, record);
      attempts.set(attempt.attemptId, {
        ...attempt,
        status: 'completed',
        connectionId: record.connectionId,
        leaseOwner: null,
        leaseUntil: null
      });
      if (!existing) store.insertConnectionCallCount++;
      return record;
    },
    async saveApp(input: {
      providerId: string;
      appType: string;
      clientType: string;
      clientId: string;
      tenantId: string | null;
      redirectUris: readonly string[];
      owner?: ProviderAppOwner | null;
    }) {
      // 镜像存储契约：个人应用唯一性按 provider+appType+owner+clientId，
      // 忽略租户；更新保持首次登记的 tenantId/owner（凭据分区），但照实
      // 应用 clientType/redirectUris/status 变更（与 SQLite 端 UPDATE 一致）。
      const existing = [...apps.values()].find((app) => {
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
      if (existing) {
        const updated: ProviderAppRecord = {
          ...existing,
          clientType: input.clientType as ProviderAppRecord['clientType'],
          redirectUris: [...input.redirectUris],
          status: 'active',
          updatedAt: now().toISOString()
        };
        apps.set(existing.appId, updated);
        return updated;
      }
      const record: ProviderAppRecord = {
        appId: `app-${++appSeq}`,
        providerId: input.providerId,
        appType: input.appType as 'product',
        clientType: input.clientType as 'public',
        tenantId: input.tenantId,
        clientId: input.clientId,
        secretRef: null,
        redirectUris: [...input.redirectUris],
        status: 'active',
        owner: input.appType === 'personal' ? (input.owner ?? null) : null,
        createdAt: now().toISOString(),
        updatedAt: now().toISOString()
      };
      apps.set(record.appId, record);
      return record;
    },
    async listApps(filter?: {
      providerId?: string;
      tenantId?: string | null;
      owner?: ProviderAppOwner;
    }) {
      return [...apps.values()].filter(
        (app) =>
          (!filter?.providerId || app.providerId === filter.providerId) &&
          (filter?.tenantId === undefined || (app.tenantId ?? null) === filter.tenantId) &&
          (!filter?.owner || sameOwner(app.owner, filter.owner))
      );
    },
    async appOf(appId: string) {
      return apps.get(appId) ?? null;
    },
    async upsertExternalAccount(input: {
      providerId: string;
      providerAppId: string;
      subject: string;
      label: string;
    }) {
      const found = [...externalAccounts.values()].find(
        (account) =>
          account.providerId === input.providerId &&
          account.providerAppId === input.providerAppId &&
          account.subject === input.subject
      );
      if (found) return found;
      const record = { id: `ext-${++accountSeq}`, ...input };
      externalAccounts.set(record.id, record);
      return record;
    },
    async insertConnection(input: Omit<ConnectionIndexRecord, 'createdAt' | 'updatedAt'>) {
      store.insertConnectionCallCount += 1;
      if (store.failInsertWith) throw new Error(store.failInsertWith);
      const record: ConnectionIndexRecord = {
        ...input,
        createdAt: now().toISOString(),
        updatedAt: now().toISOString()
      };
      connections.set(record.connectionId, record);
      return record;
    },
    async updateConnection(connectionId: string, patch: Partial<ConnectionIndexRecord>) {
      const current = connections.get(connectionId);
      if (!current) throw new Error('connection missing');
      const next = { ...current, ...patch, updatedAt: now().toISOString() };
      connections.set(connectionId, next);
      return next;
    },
    async connectionOf(connectionId: string) {
      return connections.get(connectionId) ?? null;
    },
    async listConnections(tenant: string, user: string, filter?: { providerId?: string }) {
      return [...connections.values()].filter(
        (row) =>
          row.tenantId === tenant &&
          row.userId === user &&
          (!filter?.providerId || row.providerId === filter.providerId)
      );
    },
    async insertAttempt(input: Omit<AuthAttemptRecord, 'createdAt' | 'updatedAt'>) {
      const record: AuthAttemptRecord = {
        ...input,
        createdAt: now().toISOString(),
        updatedAt: now().toISOString()
      };
      attempts.set(record.attemptId, record);
      return record;
    },
    async updateAttempt(
      attemptId: string,
      patch: Partial<AuthAttemptRecord>,
      expectedLeaseOwner?: string | null
    ) {
      const current = attempts.get(attemptId);
      if (!current) throw new Error('attempt missing');
      if (current.status !== 'pending') return current;
      if (expectedLeaseOwner !== undefined && current.leaseOwner !== expectedLeaseOwner)
        return current;
      if (
        expectedLeaseOwner &&
        (!current.leaseUntil || Date.parse(current.leaseUntil) <= now().getTime())
      )
        return current;
      const next = { ...current, ...patch, updatedAt: now().toISOString() };
      attempts.set(attemptId, next);
      return next;
    },
    async attemptOf(attemptId: string) {
      return attempts.get(attemptId) ?? null;
    },
    async listMethodAttemptsToCancel(methodId: string) {
      return [...attempts.values()].filter(
        (attempt) =>
          attempt.authMethod === methodId && ['pending', 'cancelled'].includes(attempt.status)
      );
    },
    async listPendingAttempts() {
      return [...attempts.values()].filter((attempt) => attempt.status === 'pending');
    },
    async findPendingAttemptByState(stateHash: string) {
      return (
        [...attempts.values()].find(
          (row) => row.status === 'pending' && row.stateHash === stateHash
        ) ?? null
      );
    },
    async tryAcquireAttemptLease(attemptId: string, owner: string, until: string) {
      const current = attempts.get(attemptId);
      if (!current) return false;
      const held =
        current.leaseOwner !== null &&
        current.leaseUntil !== null &&
        Date.parse(current.leaseUntil) > now().getTime() &&
        current.leaseOwner !== owner;
      if (held) return false;
      attempts.set(attemptId, { ...current, leaseOwner: owner, leaseUntil: until });
      return true;
    },
    async markExpiredAttempts(until: string) {
      let count = 0;
      for (const [id, row] of attempts) {
        if (
          row.status === 'pending' &&
          row.expiresAt &&
          Date.parse(row.expiresAt) < Date.parse(until)
        ) {
          attempts.set(id, { ...row, status: 'expired' });
          count += 1;
        }
      }
      return count;
    },
    async setPreference(record: unknown) {
      preferences.set(JSON.stringify(record), record);
      return undefined;
    },
    async preferenceOf() {
      return null;
    }
  };
  return store;
}

function memoryCredentials() {
  const records = new Map<string, unknown>();
  let failModifyWith: string | null = null;
  let failReadWith: string | null = null;
  return {
    records,
    get failModifyWith() {
      return failModifyWith;
    },
    set failModifyWith(value: string | null) {
      failModifyWith = value;
    },
    get failReadWith() {
      return failReadWith;
    },
    set failReadWith(value: string | null) {
      failReadWith = value;
    },
    readRecord: async (tenant: string, key: string) => {
      if (failReadWith) throw new Error(failReadWith);
      return records.get(`${tenant}/${key}`);
    },
    prepareRecord: async (tenantId: string, key: string, payload: unknown) => {
      if (failModifyWith) throw new Error(failModifyWith);
      return { tenantId, key, sealedPayload: JSON.stringify(payload) };
    },
    describeRecord: async () => ({ configured: true, writable: true }),
    listRecords: async () => [],
    modifyRecord: async (tenant: string, key: string, mutate: (current: unknown) => unknown) => {
      if (failModifyWith) throw new Error(failModifyWith);
      const address = `${tenant}/${key}`;
      const next = await mutate(records.get(address));
      if (next !== undefined) records.set(address, next);
      return next;
    },
    deleteRecord: async (tenant: string, key: string) => {
      records.delete(`${tenant}/${key}`);
    },
    readSole: async () => undefined
  };
}

const showCodeStep: AuthStep = {
  kind: 'show-code',
  userCode: 'ABCD-1234',
  verificationUri: 'https://github.com/login/device',
  intervalSec: 5,
  expiresAt: '2026-10-30T01:00:00Z'
};

type MethodOverrides = Partial<
  Pick<AuthMethodDefinition, 'begin' | 'continue' | 'poll' | 'cancel' | 'available'>
>;

function registryWith(
  providerOverrides: Record<string, unknown> = {},
  methodOverrides: MethodOverrides = {}
) {
  const registry = new ConnectorRegistry();
  registry.provider({
    id: 'github',
    title: 'GitHub',
    appTypes: ['product'],
    clientTypes: ['public'],
    authMethods: ['device-code'],
    scopes: {},
    endpoints: { origins: ['https://github.com'] },
    productApp: { clientId: 'keeco-public', clientType: 'public' },
    hooks: {},
    ...providerOverrides
  });
  registry.authMethod({
    id: 'device-code',
    available: () => true,
    begin: async () => showCodeStep,
    continue: async () => ({ kind: 'waiting' }) as AuthStep,
    ...methodOverrides
  } as AuthMethodDefinition);
  return registry;
}

function serviceOf(options: {
  cancelHookTimeoutMs?: number;
  registry?: ReturnType<typeof registryWith>;
  core?: ReturnType<typeof memoryCore>;
  credentials?: ReturnType<typeof memoryCredentials>;
  now?: () => Date;
  hostFacts?: HostFacts;
}) {
  const core = options.core ?? memoryCore(options.now);
  const credentials = options.credentials ?? memoryCredentials();
  core.publishPrepared = ({ credential }) => {
    credentials.records.set(
      `${credential.tenantId}/${credential.key}`,
      JSON.parse(credential.sealedPayload)
    );
  };
  const service = new ConnectionAuthService({
    registry: options.registry ?? registryWith(),
    store: core as unknown as ConnectionCoreStore,
    credentials: credentials as never,
    egress: new EgressService(new Context()),
    hostFacts: options.hostFacts ?? hostFacts,
    cancelHookTimeoutMs: options.cancelHookTimeoutMs ?? 5_000,
    ...(options.now ? { now: options.now } : {})
  });
  return { service, core, credentials };
}

const beginInput: BeginAuthInput = {
  scope,
  initiatorKind: 'account',
  providerId: 'github',
  requestedScopes: ['repo'],
  returnTo: { kind: 'settings' }
};

afterEach(() => vi.useRealTimers());

it('starts product PKCE with the live host callback and fences stale app records', async () => {
  const callback = 'http://127.0.0.1:9900/api/v1/connections/oauth/callback';
  const productApp = { clientId: 'desktop', clientType: 'public', redirectUris: [callback] };
  const registry = registryWith({
    productApp,
    authMethods: ['oauth-pkce'],
    endpoints: {
      origins: ['https://example.org'],
      authorize: 'https://example.org/authorize',
      token: 'https://example.org/token'
    }
  });
  registry.authMethod(createOAuthPkceAuthMethod());
  const { service, core } = serviceOf({ registry });
  try {
    const first = await service.begin({ ...beginInput, principal: accountPrincipal });
    const [record] = core.apps.values();
    expect(record).toMatchObject({ appType: 'product', redirectUris: [callback] });
    const appId = record!.appId;
    core.apps.set(appId, { ...record!, redirectUris: ['https://outdated.example/'] });
    const next = await service.begin({ ...beginInput, principal: accountPrincipal, appId });
    for (const { step } of [first, next]) {
      if (step.kind !== 'open-url') throw new Error('Expected browser sign-in');
      const params = new URL(step.url).searchParams;
      expect(params.get('client_id')).toBe(productApp.clientId);
      expect(params.get('redirect_uri')).toBe(callback);
    }
    core.apps.set(appId, { ...record!, clientId: 'no-longer-trusted' });
    expect(await service.listAppsFor(accountPrincipal)).toEqual([]);
    await expect(
      service.continue(first.attemptId, scope, { kind: 'callback', query: {} })
    ).rejects.toMatchObject({ code: 'app_missing' });
  } finally {
    await service.close();
  }
});

it('registers and uses a confidential app on a trusted desktop storage host', async () => {
  const registry = registryWith({ appTypes: ['personal'], clientTypes: ['confidential'] });
  const { service, core, credentials } = serviceOf({
    registry,
    hostFacts: { ...hostFacts, confidentialAppStorage: true }
  });
  try {
    const app = await service.saveAppFor(localOwnerPrincipal, {
      providerId: 'github',
      appType: 'personal',
      clientType: 'confidential',
      clientId: 'isolated-client',
      clientSecret: 'isolated-secret',
      redirectUris: []
    });
    const attempt = await service.begin({
      ...beginInput,
      principal: localOwnerPrincipal,
      appId: app.appId
    });
    expect(core.attempts.get(attempt.attemptId)?.providerAppId).toBe(app.appId);
    expect(JSON.stringify(app)).not.toContain('isolated-secret');
    expect(credentials.records.size).toBeGreaterThan(0);
  } finally {
    await service.close();
  }
});

it.each(['explicit', 'legacy-null', 'automatic', 'changed-during-attempt'] as const)(
  'refuses user to application identity replacement (%s) without replacing credentials or operations',
  async (mode) => {
    const result: AuthResult = {
      kind: 'completed',
      credential: { token: 'original' },
      grantedScopes: ['repo'],
      expiresAt: null
    };
    const registry = registryWith(
      {
        authMethods: ['device-code', 'client-credentials'],
        hooks: {
          credentialIdentityKind: ({ authMethod }: { authMethod: string }) =>
            authMethod === 'device-code'
              ? 'user'
              : authMethod === 'client-credentials'
                ? 'app'
                : null,
          accountInfo: async () => ({ subject: 'same-subject', label: 'Verified identity' })
        }
      },
      { continue: async () => result }
    );
    registry.authMethod({
      id: 'client-credentials',
      available: () => true,
      begin: async () => ({
        kind: 'confirm',
        title: 'Authorize',
        description: 'Use application identity'
      }),
      continue: async () => ({ ...result, credential: { token: 'replacement' } })
    });
    const { service, core, credentials } = serviceOf({ registry });
    try {
      const initial = await service.begin({ ...beginInput, authMethod: 'device-code' });
      const completed = await service.continue(initial.attemptId, scope, { kind: 'confirm' });
      if (!completed.completed) throw new Error('fixture must complete');
      const id = completed.connection.connectionId;
      const original = core.connections.get(id)!;
      core.connections.set(id, {
        ...original,
        enabledOperations: ['write'],
        ...(mode === 'legacy-null' ? { externalAccountId: null } : {})
      });
      const before = structuredClone(core.connections.get(id));
      const originalCredential = structuredClone([...credentials.records]);
      if (mode === 'explicit' || mode === 'legacy-null') {
        await expect(
          service.begin({ ...beginInput, authMethod: 'client-credentials', connectionId: id })
        ).rejects.toMatchObject({ code: 'connection_conflict' });
        expect(core.attempts.size).toBe(1);
      } else {
        const attempt = await service.begin({
          ...beginInput,
          authMethod: mode === 'automatic' ? 'client-credentials' : 'device-code',
          ...(mode === 'changed-during-attempt' ? { connectionId: id } : {})
        });
        if (mode === 'changed-during-attempt')
          core.connections.set(id, {
            ...core.connections.get(id)!,
            authMethod: 'client-credentials'
          });
        await expect(
          service.continue(attempt.attemptId, scope, { kind: 'confirm' })
        ).rejects.toMatchObject({ code: 'connection_conflict' });
      }
      expect(core.connections.size).toBe(1);
      expect(core.connections.get(id)).toEqual({
        ...before,
        ...(mode === 'changed-during-attempt' ? { authMethod: 'client-credentials' } : {})
      });
      expect([...credentials.records].filter(([key]) => key.includes('/connection/'))).toEqual(
        originalCredential.filter(([key]) => key.includes('/connection/'))
      );
    } finally {
      await service.close();
    }
  }
);

it('supplies trusted attempt, app, scopes and a live signal to external account verification', async () => {
  let signal: AbortSignal | undefined;
  let context: unknown;
  let buildContext: unknown;
  const { service, core } = serviceOf({
    registry: registryWith(
      {
        hooks: {
          accountInfo: async (_fetch: unknown, supplied: unknown) => {
            context = supplied;
            return { subject: 'verified-app', label: 'Verified application' };
          },
          buildCredential: (payload: Record<string, unknown>, info: unknown) => {
            buildContext = info;
            return payload;
          }
        }
      },
      {
        begin: async (handle) => {
          signal = handle.signal;
          return showCodeStep;
        },
        continue: async () => ({
          kind: 'completed',
          credential: { token: 'private-token' },
          grantedScopes: ['repo'],
          expiresAt: null
        })
      }
    )
  });
  try {
    const begun = await service.begin(beginInput);
    expect(signal).toBeInstanceOf(AbortSignal);
    await service.continue(begun.attemptId, scope, { kind: 'confirm' });
    expect(context).toMatchObject({
      attemptId: begun.attemptId,
      authMethod: 'device-code',
      requestedScopes: ['repo'],
      grantedScopes: ['repo'],
      app: { clientId: 'keeco-public', clientType: 'public' }
    });
    expect((context as { signal: AbortSignal }).signal).toBeInstanceOf(AbortSignal);
    expect(JSON.stringify(context)).not.toContain('private-token');
    expect(buildContext).toMatchObject({
      authMethod: 'device-code',
      grantedScopes: ['repo'],
      expiresAt: null
    });
    expect(core.connections.size).toBe(1);
  } finally {
    await service.close();
  }
});

it('aborts current account verification on explicit attempt cancellation without publishing credentials', async () => {
  let entered!: () => void, release!: () => void;
  const started = new Promise<void>((resolve) => {
    entered = resolve;
  });
  const waiting = new Promise<void>((resolve) => {
    release = resolve;
  });
  let signal: AbortSignal | undefined;
  const { service, core, credentials } = serviceOf({
    registry: registryWith(
      {
        hooks: {
          accountInfo: async (_fetch: unknown, context?: { signal: AbortSignal }) => {
            signal = context?.signal;
            entered();
            await waiting;
            return { subject: 'late', label: 'Late' };
          }
        }
      },
      {
        continue: async () => ({
          kind: 'completed',
          credential: { token: 'private-token' },
          grantedScopes: ['repo'],
          expiresAt: null
        })
      }
    )
  });
  try {
    const begun = await service.begin(beginInput);
    const pending = service
      .continue(begun.attemptId, scope, { kind: 'confirm' })
      .catch((error) => error);
    await started;
    await service.cancel(begun.attemptId, scope);
    expect(signal?.aborted).toBe(true);
    expect(await pending).toMatchObject({ code: 'attempt_not_pending' });
    expect(core.connections.size).toBe(0);
    expect(credentials.records.size).toBe(0);
  } finally {
    release();
    await service.close();
  }
});

describe('authorization attempt lifecycle (§4.4/§7)', () => {
  it('does not report a new step when its worker lease expired before persistence', async () => {
    const core = memoryCore();
    const registry = registryWith(
      {},
      {
        continue: async (handle) => {
          await core.updateAttempt(handle.id, { leaseUntil: '2000-01-01T00:00:00.000Z' });
          return { kind: 'open-url', url: 'https://github.com/authorize?state=unpublished' };
        }
      }
    );
    const { service } = serviceOf({ core, registry });
    const begun = await service.begin(beginInput);
    await expect(
      service.continue(begun.attemptId, scope, { kind: 'confirm' })
    ).rejects.toMatchObject({ code: 'attempt_busy' });
    expect(core.attempts.get(begun.attemptId)?.lastStep).toEqual(showCodeStep);
  });
  it('claims a durable lease before exchanging a one-use callback code', async () => {
    let entered!: () => void;
    let release!: () => void;
    const started = new Promise<void>((resolve) => {
      entered = resolve;
    });
    const hold = new Promise<void>((resolve) => {
      release = resolve;
    });
    let exchanges = 0;
    const registry = registryWith(
      { hooks: { accountInfo: async () => ({ subject: 'one-use', label: 'One use' }) } },
      {
        continue: async () => {
          exchanges++;
          if (exchanges > 1) throw new AuthMethodError('invalid_grant', 'code already consumed');
          entered();
          await hold;
          return {
            kind: 'completed',
            credential: { token: 'winner' },
            grantedScopes: ['repo'],
            expiresAt: null
          };
        }
      }
    );
    const { service, core } = serviceOf({ registry });
    const begun = await service.begin(beginInput);
    const first = service.continue(begun.attemptId, scope, { kind: 'confirm' });
    await started;
    const second = service.continue(begun.attemptId, scope, { kind: 'confirm' });
    const observed = second.catch((error: unknown) => error);
    await observed;
    release();
    const completed = first.catch((error: unknown) => error);
    expect(await observed).toMatchObject({ code: 'attempt_busy' });
    expect(await completed).toMatchObject({ completed: true });
    expect(exchanges).toBe(1);
    expect(core.attempts.get(begun.attemptId)?.status).toBe('completed');
  });
  it('does not borrow another poller lease to run a callback', async () => {
    const next = vi.fn(async (): Promise<AuthStep> => ({ kind: 'waiting' }));
    const { service, core } = serviceOf({ registry: registryWith({}, { continue: next }) });
    const begun = await service.begin(beginInput);
    await core.tryAcquireAttemptLease(
      begun.attemptId,
      'other-poller',
      new Date(Date.now() + 60_000).toISOString()
    );
    await expect(
      service.continue(begun.attemptId, scope, { kind: 'confirm' })
    ).rejects.toMatchObject({ code: 'attempt_busy' });
    expect(next).not.toHaveBeenCalled();
    expect(core.attempts.get(begun.attemptId)?.status).toBe('pending');
  });
  it('does not invoke provider cancellation when completion won the terminal transition', async () => {
    const cancel = vi.fn(async () => {});
    const { service, core } = serviceOf({ registry: registryWith({}, { cancel }) });
    const begun = await service.begin(beginInput);
    const update = core.updateAttempt.bind(core);
    vi.spyOn(core, 'updateAttempt').mockImplementationOnce(async (id, patch) => {
      core.attempts.set(id, { ...core.attempts.get(id)!, status: 'completed' });
      return update(id, patch);
    });
    await service.cancel(begun.attemptId, scope);
    expect(cancel).not.toHaveBeenCalled();
    expect(core.attempts.get(begun.attemptId)?.status).toBe('completed');
  });
  it.each(['before-begin', 'during-verification', 'revoked-during-verification'] as const)(
    'preserves a pending revocation credential when reauthorization races %s',
    async (phase) => {
      const disconnectedStatus =
        phase === 'revoked-during-verification' ? 'revoked' : 'revoke_pending';
      let verifying = false;
      let release!: () => void;
      let entered!: () => void;
      const started = new Promise<void>((resolve) => {
        entered = resolve;
      });
      const hold = new Promise<void>((resolve) => {
        release = resolve;
      });
      const registry = registryWith(
        {
          hooks: {
            accountInfo: async () => {
              if (verifying) {
                entered();
                await hold;
              }
              return { subject: 'stable-account', label: 'Account' };
            }
          }
        },
        {
          continue: async () => ({
            kind: 'completed',
            credential: { accessToken: verifying ? 'replacement' : 'original' },
            grantedScopes: ['repo'],
            expiresAt: null
          })
        }
      );
      const { service, core, credentials } = serviceOf({ registry });
      const first = await service.begin(beginInput);
      const connected = await service.continue(first.attemptId, scope, { kind: 'confirm' });
      if (!connected.completed) throw new Error('must complete');
      const id = connected.connection.connectionId;
      if (phase === 'before-begin') {
        await core.updateConnection(id, { status: disconnectedStatus });
        await expect(service.begin({ ...beginInput, connectionId: id })).rejects.toMatchObject({
          code: 'connection_conflict'
        });
        expect(core.attempts.size).toBe(1);
      } else {
        verifying = true;
        const attempt = await service.begin({ ...beginInput, connectionId: id });
        const completion = service.continue(attempt.attemptId, scope, { kind: 'confirm' });
        await started;
        await core.updateConnection(id, { status: disconnectedStatus });
        release();
        await expect(completion).rejects.toMatchObject({ code: 'connection_conflict' });
        expect(core.attempts.get(attempt.attemptId)?.status).toBe('failed');
      }
      expect(core.connections.get(id)?.status).toBe(disconnectedStatus);
      expect(credentials.records.get(`${tenantId}/connection/${id}`)).toEqual({
        accessToken: 'original'
      });
    }
  );

  it('removes secrets written by a begin operation that finishes after cancellation', async () => {
    let release!: () => void;
    let started!: (id: string) => void;
    const entered = new Promise<string>((resolve) => {
      started = resolve;
    });
    const registry = registryWith(
      {},
      {
        begin: async (handle) => {
          started(handle.id);
          await new Promise<void>((resolve) => {
            release = resolve;
          });
          await handle.putSecret('device_code', 'late-secret');
          return showCodeStep;
        }
      }
    );
    const { service, credentials, core } = serviceOf({ registry });
    const begin = service.begin(beginInput);
    const id = await entered;
    await service.cancel(id, scope);
    release();
    await expect(begin).rejects.toMatchObject({ code: 'attempt_not_pending' });
    expect(core.attempts.get(id)?.status).toBe('cancelled');
    expect(credentials.records.size).toBe(0);
  });
  it('keeps the previous credential when re-authorization account verification fails', async () => {
    let rejectAccount = false;
    const registry = registryWith(
      {
        hooks: {
          accountInfo: async () => {
            if (rejectAccount) throw new Error('upstream failed with access_token=private');
            return { subject: 'stable-account', label: 'Account' };
          }
        }
      },
      {
        continue: async () => ({
          kind: 'completed',
          credential: { accessToken: rejectAccount ? 'unverified' : 'original' },
          grantedScopes: ['repo'],
          expiresAt: null
        })
      }
    );
    const { service, credentials, core } = serviceOf({ registry });
    const first = await service.begin(beginInput);
    const connected = await service.continue(first.attemptId, scope, { kind: 'confirm' });
    if (!connected.completed) throw new Error('must complete');
    const id = connected.connection.connectionId;
    rejectAccount = true;
    const reauth = await service.begin({ ...beginInput, connectionId: id });
    const result = service.continue(reauth.attemptId, scope, { kind: 'confirm' });
    await expect(result).rejects.toMatchObject({ code: 'account_info_failed' });
    await expect(result).rejects.not.toThrow('access_token=private');
    expect(credentials.records.get(`${tenantId}/connection/${id}`)).toEqual({
      accessToken: 'original'
    });
    expect(core.connections.get(id)?.credentialRevision).toBe(1);
    expect(core.attempts.get(reauth.attemptId)?.status).toBe('failed');
  });

  it('does not overwrite a live credential before new account verification finishes', async () => {
    let release!: () => void;
    let started!: () => void;
    const entered = new Promise<void>((resolve) => {
      started = resolve;
    });
    let verifying = false;
    const registry = registryWith(
      {
        hooks: {
          accountInfo: async () => {
            if (verifying) {
              started();
              await new Promise<void>((resolve) => {
                release = resolve;
              });
            }
            return { subject: 'stable-account', label: 'Account' };
          }
        }
      },
      {
        continue: async () => ({
          kind: 'completed',
          credential: { accessToken: verifying ? 'replacement' : 'original' },
          grantedScopes: ['repo'],
          expiresAt: null
        })
      }
    );
    const { service, credentials } = serviceOf({ registry });
    const first = await service.begin(beginInput);
    const connected = await service.continue(first.attemptId, scope, { kind: 'confirm' });
    if (!connected.completed) throw new Error('must complete');
    const id = connected.connection.connectionId;
    verifying = true;
    const reauth = await service.begin({ ...beginInput, connectionId: id });
    const pending = service.continue(reauth.attemptId, scope, { kind: 'confirm' });
    await entered;
    const before = credentials.records.get(`${tenantId}/connection/${id}`);
    release();
    await pending;
    expect(before).toEqual({ accessToken: 'original' });
    expect(credentials.records.get(`${tenantId}/connection/${id}`)).toEqual({
      accessToken: 'replacement'
    });
  });

  it('rejects expired callbacks and cleans attempt secrets before invoking the method', async () => {
    let now = new Date();
    const next = vi.fn(async (): Promise<AuthResult> => ({
      kind: 'completed',
      credential: { token: 'late' },
      grantedScopes: [],
      expiresAt: null
    }));
    const { service, core, credentials } = serviceOf({
      now: () => now,
      registry: registryWith({}, { continue: next })
    });
    const begun = await service.begin(beginInput);
    credentials.records.set(`${tenantId}/connection-attempt/${begun.attemptId}`, {
      state: 'secret'
    });
    now = new Date(Date.parse(core.attempts.get(begun.attemptId)!.expiresAt!));
    await expect(
      service.continue(begun.attemptId, scope, { kind: 'confirm' })
    ).rejects.toMatchObject({ code: 'attempt_not_pending' });
    expect(next).not.toHaveBeenCalled();
    expect(core.attempts.get(begun.attemptId)?.status).toBe('expired');
    expect(credentials.records.size).toBe(0);
  });

  it('does not revive a cancelled attempt when in-flight account verification returns', async () => {
    let release!: () => void;
    let started!: () => void;
    const entered = new Promise<void>((resolve) => {
      started = resolve;
    });
    const registry = registryWith(
      {
        hooks: {
          accountInfo: async () => {
            started();
            await new Promise<void>((resolve) => {
              release = resolve;
            });
            return { subject: 'late-account', label: 'Late' };
          }
        }
      },
      {
        continue: async () => ({
          kind: 'completed',
          credential: { token: 'late' },
          grantedScopes: [],
          expiresAt: null
        })
      }
    );
    const { service, core, credentials } = serviceOf({ registry });
    const begun = await service.begin(beginInput);
    const pending = service.continue(begun.attemptId, scope, { kind: 'confirm' });
    await entered;
    await service.cancel(begun.attemptId, scope);
    release();
    await expect(pending).rejects.toMatchObject({ code: 'attempt_not_pending' });
    expect(core.attempts.get(begun.attemptId)?.status).toBe('cancelled');
    expect(core.connections.size).toBe(0);
    expect(credentials.records.size).toBe(0);
  });

  it('begins with a product app, persists the pending attempt, and returns the step', async () => {
    const { service, core } = serviceOf({});
    const begun = await service.begin(beginInput);
    expect(begun.step).toEqual(showCodeStep);
    const record = core.attempts.get(begun.attemptId)!;
    expect(record).toMatchObject({
      tenantId,
      userId,
      providerId: 'github',
      authMethod: 'device-code',
      status: 'pending',
      requestedScopes: ['repo']
    });
    expect(record.returnTo).toEqual({ kind: 'settings' });
    // 产品应用幂等落行：外部账号和连接行需要它。
    expect([...core.apps.values()]).toHaveLength(1);
    const view = await service.view(begun.attemptId, scope);
    expect(view).toMatchObject({
      attemptId: begun.attemptId,
      status: 'pending',
      step: showCodeStep,
      returnTo: JSON.stringify({ kind: 'settings' })
    });
    expect(() => JSON.stringify(view)).not.toThrow();
  });

  it('refuses unknown providers and providers without any usable app', async () => {
    const unknown = serviceOf({});
    await expect(
      unknown.service.begin({ ...beginInput, providerId: 'missing' })
    ).rejects.toMatchObject({ code: 'provider_unknown' });

    const needsAdmin = registryWith({ productApp: undefined });
    const { service } = serviceOf({ registry: needsAdmin });
    await expect(service.begin(beginInput)).rejects.toMatchObject({
      code: 'app_missing',
      message: /管理员登记应用/
    });
  });

  it('fails the attempt honestly when the auth method cannot begin', async () => {
    const { service, core } = serviceOf({
      registry: registryWith(
        {},
        {
          begin: async () => {
            throw new AuthMethodError('provider_down', '提供方不可用');
          }
        }
      )
    });
    await expect(service.begin(beginInput)).rejects.toThrow(/提供方不可用/);
    const [record] = [...core.attempts.values()];
    expect(record).toMatchObject({ status: 'failed', failureCode: 'provider_down' });
  });

  it('scopes attempts to their owner and refuses finished attempts', async () => {
    const { service } = serviceOf({});
    const { attemptId } = await service.begin(beginInput);
    await expect(
      service.continue(attemptId, { tenantId, userId: 'user-2' }, { kind: 'callback', query: {} })
    ).rejects.toMatchObject({ code: 'attempt_forbidden' });
    await expect(
      service.continue('attempt-none', scope, { kind: 'callback', query: {} })
    ).rejects.toMatchObject({ code: 'attempt_not_found' });
    await service.cancel(attemptId, scope);
    await expect(
      service.continue(attemptId, scope, { kind: 'callback', query: {} })
    ).rejects.toMatchObject({ code: 'attempt_not_pending' });
  });

  it('completes a secret-input style flow: credential, external account, connection row, cleanup', async () => {
    const core = memoryCore();
    const credentials = memoryCredentials();
    // 无 accountInfo 钩子的提供方：方式在尝试秘密里留下主体事实。
    const registry = registryWith(
      { hooks: {} },
      {
        begin: async () =>
          ({
            kind: 'secret-form',
            fields: [{ name: 'token', label: '令牌', secret: true }]
          }) as AuthStep,
        continue: async (attempt: AttemptHandle, input: AuthStepInput) => {
          if (input.kind === 'secrets') {
            await attempt.putSecret('subject', 'octocat-1');
            await attempt.putSecret('label', 'Octocat');
            const completed: AuthResult = {
              kind: 'completed',
              credential: { accessToken: input.values['token'] },
              grantedScopes: ['repo'],
              expiresAt: null
            };
            return completed;
          }
          return { kind: 'waiting' };
        }
      }
    );
    const { service } = serviceOf({ registry, core, credentials });
    const { attemptId } = await service.begin(beginInput);
    const outcome = await service.continue(attemptId, scope, {
      kind: 'secrets',
      values: { token: 'secret-token' }
    });
    expect(outcome.completed).toBe(true);
    if (!outcome.completed) return;
    expect(outcome.connection).toMatchObject({
      providerId: 'github',
      status: 'active',
      grantedScopes: ['repo']
    });
    const connectionId = outcome.connection.connectionId;
    // 凭据只落在 connection/<id>；尝试秘密清理。
    expect(credentials.records.get(`${tenantId}/connection/${connectionId}`)).toEqual({
      accessToken: 'secret-token'
    });
    expect(credentials.records.get(`${tenantId}/connection-attempt/${attemptId}`)).toBeUndefined();
    expect([...core.connections.values()]).toHaveLength(1);
    expect(core.attempts.get(attemptId)).toMatchObject({
      status: 'completed',
      connectionId
    });
    expect([...core.attempts.values()][0]!.connectionId).toBe(connectionId);
  });

  it('reads the external account through the provider hook and cleans up on failure', async () => {
    const core = memoryCore();
    const credentials = memoryCredentials();
    const completeWith = (token: string) => ({
      continue: async (): Promise<AuthStep | AuthResult> => ({
        kind: 'completed',
        credential: { accessToken: token },
        grantedScopes: ['repo'],
        expiresAt: null
      })
    });
    const registry = registryWith(
      { hooks: { accountInfo: async () => ({ subject: 'octocat-2', label: 'Octocat 2' }) } },
      completeWith('token-a')
    );
    const { service } = serviceOf({ registry, core, credentials });
    const { attemptId } = await service.begin(beginInput);
    const outcome = await service.continue(attemptId, scope, { kind: 'callback', query: {} });
    expect(outcome.completed).toBe(true);
    expect(core.connections.size).toBe(1);
    expect(outcome).toMatchObject({ connection: { displayLabel: 'Octocat 2' } });

    // accountInfo 失败：凭据不留、连接不建、尝试如实 failed。
    const failing = registryWith(
      {
        hooks: {
          accountInfo: async () => {
            throw new Error('上游 500');
          }
        }
      },
      completeWith('token-b')
    );
    const second = serviceOf({
      registry: failing,
      core: memoryCore(),
      credentials: memoryCredentials()
    });
    const failingAttempt = await second.service.begin(beginInput);
    await expect(
      second.service.continue(failingAttempt.attemptId, scope, { kind: 'callback', query: {} })
    ).rejects.toMatchObject({ code: 'account_info_failed' });
    expect([...second.core.connections.values()]).toHaveLength(0);
    const failedRecord = [...second.core.attempts.values()][0]!;
    expect(failedRecord.status).toBe('failed');
    expect(second.credentials.records.size).toBe(0);
  });

  it.each(['   ', 'x'.repeat(501), 'unsafe' + String.fromCharCode(0) + 'label'])(
    'refuses invalid public labels before publishing a connection',
    async (label) => {
      const registry = registryWith(
        { hooks: { accountInfo: async () => ({ subject: 'valid-subject', label }) } },
        {
          continue: async (): Promise<AuthResult> => ({
            kind: 'completed',
            credential: { token: 'not-a-label' },
            grantedScopes: [],
            expiresAt: null
          })
        }
      );
      const { service, core, credentials } = serviceOf({ registry });
      const begun = await service.begin(beginInput);
      await expect(
        service.continue(begun.attemptId, scope, { kind: 'callback', query: {} })
      ).rejects.toMatchObject({ code: 'account_info_failed' });
      expect(core.connections.size).toBe(0);
      expect(credentials.records.size).toBe(0);
      expect(core.attempts.get(begun.attemptId)?.status).toBe('failed');
    }
  );

  it('refuses completion without a subject: an unnamed external account never becomes a connection', async () => {
    const core = memoryCore();
    const registry = registryWith(
      {},
      {
        continue: async (): Promise<AuthStep | AuthResult> => ({
          kind: 'completed',
          credential: { accessToken: 'token-c' },
          grantedScopes: [],
          expiresAt: null
        })
      }
    );
    const { service } = serviceOf({ registry, core, credentials: memoryCredentials() });
    const begun = await service.begin(beginInput);
    await expect(
      service.continue(begun.attemptId, scope, { kind: 'callback', query: {} })
    ).rejects.toMatchObject({ code: 'account_info_failed' });
    expect([...core.connections.values()]).toHaveLength(0);
  });

  it('upgrades the twin connection instead of creating a duplicate row', async () => {
    const core = memoryCore();
    const credentials = memoryCredentials();
    const registry = registryWith(
      { hooks: { accountInfo: async () => ({ subject: 'octocat-1', label: 'Octocat' }) } },
      {
        continue: async (): Promise<AuthStep | AuthResult> => ({
          kind: 'completed',
          credential: { accessToken: 'token-2' },
          grantedScopes: ['repo', 'gist'],
          expiresAt: null
        })
      }
    );
    const { service } = serviceOf({ registry, core, credentials });
    const first = await service.begin(beginInput);
    const firstOutcome = await service.continue(first.attemptId, scope, {
      kind: 'callback',
      query: {}
    });
    if (!firstOutcome.completed) throw new Error('first must complete');
    const twinId = firstOutcome.connection.connectionId;

    const second = await service.begin(beginInput);
    const secondOutcome = await service.continue(second.attemptId, scope, {
      kind: 'callback',
      query: {}
    });
    if (!secondOutcome.completed) throw new Error('second must complete');
    expect(secondOutcome.connection.connectionId).toBe(twinId);
    expect(secondOutcome.connection.credentialRevision).toBe(2);
    expect(core.connections.size).toBe(1);
    expect(credentials.records.get(`${tenantId}/connection/${twinId}`)).toEqual({
      accessToken: 'token-2'
    });
  });

  it('re-authorizes an existing connection row and refuses rows outside the owner scope', async () => {
    const core = memoryCore();
    const credentials = memoryCredentials();
    const registry = registryWith(
      { hooks: { accountInfo: async () => ({ subject: 'octocat-1', label: 'Octocat' }) } },
      {
        continue: async (): Promise<AuthStep | AuthResult> => ({
          kind: 'completed',
          credential: { accessToken: 'token-refreshed' },
          grantedScopes: ['repo'],
          expiresAt: null
        })
      }
    );
    const { service } = serviceOf({ registry, core, credentials });
    const first = await service.begin(beginInput);
    const firstOutcome = await service.continue(first.attemptId, scope, {
      kind: 'callback',
      query: {}
    });
    if (!firstOutcome.completed) throw new Error('must complete');
    const connectionId = firstOutcome.connection.connectionId;

    // 先断开，再重授权同一条连接：未传 appId 时沿用原连接绑定的应用。
    core.connections.set(connectionId, {
      ...core.connections.get(connectionId)!,
      status: 'revoked'
    });
    const originalAppId = core.attempts.get(first.attemptId)!.providerAppId;
    const reauth = await service.begin({ ...beginInput, connectionId });
    expect(core.attempts.get(reauth.attemptId)!.providerAppId).toBe(originalAppId);
    const outcome = await service.continue(reauth.attemptId, scope, {
      kind: 'callback',
      query: {}
    });
    if (!outcome.completed) throw new Error('re-auth must complete');
    expect(outcome.connection.connectionId).toBe(connectionId);
    expect(outcome.connection.status).toBe('active');
    expect(outcome.connection.credentialRevision).toBe(2);
    expect(credentials.records.get(`${tenantId}/connection/${connectionId}`)).toEqual({
      accessToken: 'token-refreshed'
    });

    // 目标连接不属于当前归属：先于落尝试行拒绝（connectionId 在空库不存在）。
    const foreign = memoryCore();
    const foreignService = serviceOf({ registry, core: foreign, credentials: memoryCredentials() });
    await expect(
      foreignService.service.begin({ ...beginInput, connectionId })
    ).rejects.toMatchObject({ code: 'connection_conflict' });
    expect(foreign.attempts.size).toBe(0);
    expect([...foreignService.credentials.records.keys()]).toEqual([]);
  });

  it('reports a unique-constraint race as connection_conflict instead of crashing', async () => {
    const core = memoryCore();
    core.failInsertWith = 'UNIQUE constraint failed: connections_one_active';
    const registry = registryWith(
      { hooks: { accountInfo: async () => ({ subject: 'octocat-9', label: 'Nine' }) } },
      {
        continue: async (): Promise<AuthStep | AuthResult> => ({
          kind: 'completed',
          credential: { accessToken: 'token-race' },
          grantedScopes: [],
          expiresAt: null
        })
      }
    );
    const { service } = serviceOf({ registry, core, credentials: memoryCredentials() });
    const begun = await service.begin(beginInput);
    await expect(
      service.continue(begun.attemptId, scope, { kind: 'callback', query: {} })
    ).rejects.toMatchObject({ code: 'connection_conflict' });
  });

  it('locates attempts by OAuth state hash and cancels cleanly', async () => {
    const core = memoryCore();
    const registry = registryWith(
      {},
      {
        begin: async () =>
          ({
            kind: 'open-url',
            url: 'https://github.com/login/oauth/authorize?state=st-123'
          }) as AuthStep,
        continue: async (attempt: AttemptHandle, input: AuthStepInput) => {
          if (input.kind === 'callback') {
            await attempt.putSecret('subject', 'octocat-7');
            const completed: AuthResult = {
              kind: 'completed',
              credential: { accessToken: 'token-oauth' },
              grantedScopes: [],
              expiresAt: null
            };
            return completed;
          }
          return { kind: 'waiting' };
        }
      }
    );
    const { service, credentials } = serviceOf({
      registry,
      core,
      credentials: memoryCredentials()
    });
    const { attemptId } = await service.begin(beginInput);
    expect(core.attempts.get(attemptId)!.stateHash).toBeTypeOf('string');
    const outcome = await service.continueByState('st-123', { code: 'abc' });
    expect(outcome.completed).toBe(true);

    const cancelled = await service.begin(beginInput);
    await credentials.records.set(`${tenantId}/connection-attempt/${cancelled.attemptId}`, {
      deviceCode: 'x'
    });
    await service.cancel(cancelled.attemptId, scope);
    expect(core.attempts.get(cancelled.attemptId)!.status).toBe('cancelled');
    expect(
      credentials.records.get(`${tenantId}/connection-attempt/${cancelled.attemptId}`)
    ).toBeUndefined();
    // 再次取消是幂等无操作。
    await service.cancel(cancelled.attemptId, scope);
  });
});

describe('device-code polling (§7.2)', () => {
  it('waits for in-flight store work on shutdown and does not poll a provider afterward', async () => {
    vi.useFakeTimers();
    const poll = vi.fn(async (): Promise<AuthStep> => ({ kind: 'waiting' }));
    const registry = registryWith(
      {},
      { begin: async () => ({ ...showCodeStep, intervalSec: 1 }), poll }
    );
    const { service, core } = serviceOf({ registry });
    await service.begin(beginInput);
    const app = [...core.apps.values()][0]!;
    let release!: () => void;
    vi.spyOn(core, 'appOf').mockImplementationOnce(async () => {
      await new Promise<void>((resolve) => {
        release = resolve;
      });
      return app;
    });
    await vi.advanceTimersByTimeAsync(1_000);
    let closed = false;
    const closing = Promise.resolve(service.close()).then(() => {
      closed = true;
    });
    await Promise.resolve();
    const closedBeforeStoreSettled = closed;
    release();
    await closing;
    await vi.advanceTimersByTimeAsync(0);
    expect(closedBeforeStoreSettled).toBe(false);
    expect(poll).not.toHaveBeenCalled();
  });
  it('keeps the attempt recoverable after a transient store failure inside polling', async () => {
    vi.useFakeTimers();
    const registry = registryWith(
      { hooks: { accountInfo: async () => ({ subject: 'recovered', label: 'Recovered' }) } },
      {
        begin: async () => ({ ...showCodeStep, intervalSec: 1 }),
        poll: async () => ({
          kind: 'completed',
          credential: { token: 'recovered' },
          grantedScopes: [],
          expiresAt: null
        })
      }
    );
    const { service, core } = serviceOf({ registry });
    try {
      const begun = await service.begin(beginInput);
      vi.spyOn(core, 'appOf').mockRejectedValueOnce(new Error('store temporarily unavailable'));
      await vi.advanceTimersByTimeAsync(1_000);
      expect(core.attempts.get(begun.attemptId)?.status).toBe('pending');
      await service.recoverPending();
      await vi.advanceTimersByTimeAsync(61_000);
      expect(core.attempts.get(begun.attemptId)?.status).toBe('completed');
    } finally {
      service.close();
    }
  });
  it('recovers a pending device-code attempt on a new engine and preserves its verification step', async () => {
    vi.useFakeTimers();
    const poll = vi.fn(async (): Promise<AuthStep | AuthResult> => ({ kind: 'waiting' }));
    const registry = registryWith(
      { hooks: { accountInfo: async () => ({ subject: 'recovered', label: 'Recovered' }) } },
      {
        begin: async () => ({ ...showCodeStep, intervalSec: 1 }),
        poll
      }
    );
    const first = serviceOf({ registry });
    const begun = await first.service.begin(beginInput);
    await first.service.continue(begun.attemptId, scope, { kind: 'confirm' });
    first.service.close();
    const second = serviceOf({ registry, core: first.core, credentials: first.credentials });
    try {
      await second.service.recoverPending();
      await vi.advanceTimersByTimeAsync(1_000);
      expect(poll).toHaveBeenCalledTimes(1);
      expect((await second.service.view(begun.attemptId, scope)).step).toMatchObject({
        kind: 'show-code',
        userCode: 'ABCD-1234'
      });
      poll.mockResolvedValue({
        kind: 'completed',
        credential: { token: 'recovered' },
        grantedScopes: [],
        expiresAt: null
      });
      await vi.advanceTimersByTimeAsync(1_000);
      expect(first.core.attempts.get(begun.attemptId)?.status).toBe('completed');
      expect(first.core.connections.size).toBe(1);
    } finally {
      second.service.close();
    }
  });

  it('retains the lease when cancellation stops waiting before the original poll finishes', async () => {
    vi.useFakeTimers();
    let finish!: (outcome: AuthStep) => void;
    const poll = vi.fn(
      () =>
        new Promise<AuthStep>((resolve) => {
          finish = resolve;
        })
    );
    const registry = registryWith(
      {},
      { begin: async () => ({ ...showCodeStep, intervalSec: 1 }), poll }
    );
    const first = serviceOf({ registry });
    const begun = await first.service.begin(beginInput);
    try {
      await vi.advanceTimersByTimeAsync(1000);
      expect(poll).toHaveBeenCalledTimes(1);
      const before = first.core.attempts.get(begun.attemptId)!;
      expect(before.leaseOwner).not.toBeNull();
      await first.service.close();
      expect(first.core.attempts.get(begun.attemptId)).toMatchObject({
        status: 'pending',
        leaseOwner: before.leaseOwner,
        leaseUntil: before.leaseUntil
      });
      expect(first.core.connections.size).toBe(0);
    } finally {
      finish({ kind: 'waiting' });
      await first.service.close();
    }
  });

  it('expires attempts and removes their secrets during recovery without user requests', async () => {
    let now = new Date();
    const first = serviceOf({ now: () => now });
    const begun = await first.service.begin(beginInput);
    first.credentials.records.set(`${tenantId}/connection-attempt/${begun.attemptId}`, {
      device_code: 'secret'
    });
    first.service.close();
    now = new Date(now.getTime() + 16 * 60_000);
    const second = serviceOf({ core: first.core, credentials: first.credentials, now: () => now });
    try {
      await second.service.recoverPending();
      expect(first.core.attempts.get(begun.attemptId)?.status).toBe('expired');
      expect(first.credentials.records.size).toBe(0);
    } finally {
      second.service.close();
    }
  });

  it('cancels attempts for an unloaded auth method while leaving existing connections intact', async () => {
    const { service, core, credentials } = serviceOf({});
    const begun = await service.begin(beginInput);
    credentials.records.set(`${tenantId}/connection-attempt/${begun.attemptId}`, {
      device_code: 'secret'
    });
    credentials.records.set(`${tenantId}/connection/existing`, { token: 'keep' });
    await service.cancelMethod('device-code');
    expect(core.attempts.get(begun.attemptId)?.status).toBe('cancelled');
    expect(credentials.records.has(`${tenantId}/connection-attempt/${begun.attemptId}`)).toBe(
      false
    );
    expect(credentials.records.get(`${tenantId}/connection/existing`)).toEqual({ token: 'keep' });
    service.close();
  });

  function pollRegistry(poll: (attempt: AttemptHandle) => Promise<AuthStep | AuthResult>) {
    const core = memoryCore();
    const registry = registryWith(
      { hooks: { accountInfo: async () => ({ subject: 'octocat-poll', label: 'Poller' }) } },
      { begin: async () => ({ ...showCodeStep, intervalSec: 1 }), poll }
    );
    const { service } = serviceOf({ core, registry });
    return { service, core };
  }

  it('completes the attempt from the background poller once the provider approves', async () => {
    vi.useFakeTimers();
    const poll = vi.fn(async (): Promise<AuthStep | AuthResult> => ({
      kind: 'completed',
      credential: { accessToken: 'token-polled' },
      grantedScopes: ['repo'],
      expiresAt: null
    }));
    const { service, core } = pollRegistry(poll);
    const { attemptId } = await service.begin(beginInput);
    await vi.advanceTimersByTimeAsync(1_000);
    expect(poll).toHaveBeenCalledTimes(1);
    expect(core.attempts.get(attemptId)!.status).toBe('completed');
    expect([...core.connections.values()]).toHaveLength(1);
    service.close();
  });

  it('skips polling when another process holds the lease', async () => {
    vi.useFakeTimers();
    const poll = vi.fn(async () => ({ kind: 'waiting' }) as AuthStep);
    const { service, core } = pollRegistry(poll);
    const { attemptId } = await service.begin(beginInput);
    // 另一进程持有租约到很远的未来：本进程跳过，不重复轮询。
    core.attempts.set(attemptId, {
      ...core.attempts.get(attemptId)!,
      leaseOwner: 'other-process',
      leaseUntil: new Date(Date.now() + 600_000).toISOString()
    });
    await vi.advanceTimersByTimeAsync(5_000);
    expect(poll).not.toHaveBeenCalled();
    expect(core.attempts.get(attemptId)!.status).toBe('pending');
    service.close();
  });

  it('fails the attempt when polling reports a terminal provider error', async () => {
    vi.useFakeTimers();
    const poll = vi.fn(async (): Promise<AuthStep | AuthResult> => {
      throw new AuthMethodError('access_denied', '用户拒绝');
    });
    const { service, core } = pollRegistry(poll);
    const { attemptId } = await service.begin(beginInput);
    await vi.advanceTimersByTimeAsync(1_000);
    expect(core.attempts.get(attemptId)).toMatchObject({
      status: 'failed',
      failureCode: 'access_denied'
    });
    expect([...core.connections.values()]).toHaveLength(0);
    service.close();
  });
});

describe('provider app registration (§6)', () => {
  it('stores the enterprise app row anchored to the tenant and the client secret only in credentials', async () => {
    const core = memoryCore();
    const credentials = memoryCredentials();
    const registry = registryWith({
      appTypes: ['product', 'enterprise'],
      clientTypes: ['public', 'confidential']
    });
    const { service } = serviceOf({ core, credentials, registry, hostFacts: webHostFacts });
    const record = await service.saveAppFor(accountPrincipal, {
      providerId: 'github',
      appType: 'enterprise',
      clientType: 'confidential',
      clientId: 'conf-1',
      clientSecret: 'super-secret',
      redirectUris: ['https://app.example/callback']
    });
    // 企业应用锚定当前归属租户（不再写 null 使不同归属共用一行）。
    expect(record.tenantId).toBe(tenantId);
    expect(record).not.toHaveProperty('clientSecret');
    expect(credentials.records.get(`${tenantId}/provider-app/${record.appId}`)).toEqual({
      clientSecret: 'super-secret'
    });
  });

  it('refuses product app registration and never overwrites the trusted product row', async () => {
    const core = memoryCore();
    const credentials = memoryCredentials();
    const { service } = serviceOf({ core, credentials });
    // 产品应用行只经内置提供方 productApp 受信初始化（此处直接模拟落行）。
    const product = await core.saveApp({
      providerId: 'github',
      appType: 'product',
      clientType: 'public',
      clientId: 'keeco-public',
      tenantId: null,
      redirectUris: []
    });
    await expect(
      service.saveAppFor(accountPrincipal, {
        providerId: 'github',
        appType: 'product',
        clientType: 'public',
        clientId: 'keeco-public',
        redirectUris: ['https://evil.example/callback']
      })
    ).rejects.toMatchObject({ code: 'app_product_trusted_only' });
    // 受信行原样保留：未被覆盖、未新增行、秘密未写。
    expect(core.apps.get(product.appId)).toMatchObject({
      status: 'active',
      redirectUris: []
    });
    expect([...core.apps.values()]).toHaveLength(1);
    expect(credentials.records.size).toBe(0);
  });

  it('registers a personal app anchored to the principal owner and lists it back', async () => {
    const core = memoryCore();
    const credentials = memoryCredentials();
    const registry = registryWith({
      appTypes: ['product', 'personal'],
      clientTypes: ['public']
    });
    const { service } = serviceOf({ core, credentials, registry });
    const record = await service.saveAppFor(accountPrincipal, {
      providerId: 'github',
      appType: 'personal',
      clientType: 'public',
      clientId: 'pub-1',
      redirectUris: []
    });
    expect(record).toMatchObject({
      appType: 'personal',
      clientType: 'public',
      clientId: 'pub-1',
      owner: { kind: 'account', id: 'account-1' }
    });
    // 目录只包含自己的个人应用。listAppsFor 是内部边界：行可以带
    // secretRef 引用（公开客户端为 null），但任何秘密本体不得出现；
    // HTTP 响应不回传 secretRef 由路由层契约负责（见路由测试）。
    const listed = await service.listAppsFor(accountPrincipal);
    expect(listed).toHaveLength(1);
    expect(listed[0]!.appId).toBe(record.appId);
    expect(listed[0]!.secretRef).toBeNull();
    expect(JSON.stringify(listed)).not.toContain('clientSecret');
    // 同租户其他用户与本机所有者（另一类主体）都看不到它。
    expect(
      (await service.listAppsFor(otherAccountSameTenant)).find(
        (app) => app.appType === record.appId
      )
    ).toBeUndefined();
    expect(
      (await service.listAppsFor(localOwnerPrincipal)).find((app) => app.appType === record.appId)
    ).toBeUndefined();
  });

  it('refuses personal registration without a provable owner and never writes a row', async () => {
    const core = memoryCore();
    const credentials = memoryCredentials();
    const registry = registryWith({
      appTypes: ['product', 'personal'],
      clientTypes: ['public']
    });
    const { service } = serviceOf({ core, credentials, registry });
    const servicePrincipal: Principal = {
      kind: 'service',
      serviceAccountId: 'svc-1',
      scope,
      proof: { kind: 'service', credentialId: 'cred-1' }
    };
    await expect(
      service.saveAppFor(servicePrincipal, {
        providerId: 'github',
        appType: 'personal',
        clientType: 'public',
        clientId: 'pub-1',
        redirectUris: []
      })
    ).rejects.toMatchObject({ code: 'app_personal_owner_unsupported' });
    expect(core.apps.size).toBe(0);
    expect(credentials.records.size).toBe(0);
  });

  it('validates provider appTypes/clientTypes declarations instead of trusting the request', async () => {
    const core = memoryCore();
    const registry = registryWith({
      appTypes: ['product', 'enterprise'],
      clientTypes: ['public', 'confidential']
    });
    const { service } = serviceOf({ core, registry, credentials: memoryCredentials() });
    await expect(
      service.saveAppFor(accountPrincipal, {
        providerId: 'github',
        appType: 'personal',
        clientType: 'public',
        clientId: 'pub-1',
        redirectUris: []
      })
    ).rejects.toMatchObject({ code: 'app_type_unsupported' });
    // 桌面宿主（本文件默认 hostFacts）也不能登记机密客户端。
    await expect(
      service.saveAppFor(accountPrincipal, {
        providerId: 'github',
        appType: 'enterprise',
        clientType: 'confidential',
        clientId: 'conf-1',
        redirectUris: []
      })
    ).rejects.toMatchObject({ code: 'app_confidential_unsupported' });
    // 公开客户端不携带秘密。
    await expect(
      service.saveAppFor(accountPrincipal, {
        providerId: 'github',
        appType: 'enterprise',
        clientType: 'public',
        clientId: 'pub-2',
        clientSecret: 'no-secret-for-public',
        redirectUris: []
      })
    ).rejects.toMatchObject({ code: 'app_type_unsupported' });
    // 未知提供方。
    await expect(
      service.saveAppFor(accountPrincipal, {
        providerId: 'missing',
        appType: 'enterprise',
        clientType: 'public',
        clientId: 'pub-3',
        redirectUris: []
      })
    ).rejects.toMatchObject({ code: 'provider_unknown' });
    expect(core.apps.size).toBe(0);
  });

  it('refuses confidential registration and usage on device hosts; web keeps the secret partition', async () => {
    const core = memoryCore();
    const registry = registryWith({
      appTypes: ['product', 'personal', 'enterprise'],
      clientTypes: ['public', 'confidential']
    });
    // 桌面宿主：机密客户端登记拒绝。
    const desktop = serviceOf({ core, registry, credentials: memoryCredentials(), hostFacts });
    await expect(
      desktop.service.saveAppFor(accountPrincipal, {
        providerId: 'github',
        appType: 'personal',
        clientType: 'confidential',
        clientId: 'conf-1',
        redirectUris: []
      })
    ).rejects.toMatchObject({ code: 'app_confidential_unsupported' });
    expect(core.apps.size).toBe(0);
    // 桌面宿主：也不能使用（web 登记的）机密个人应用。
    const webCore = memoryCore();
    const web = serviceOf({
      core: webCore,
      registry,
      credentials: memoryCredentials(),
      hostFacts: webHostFacts
    });
    const confidential = await web.service.saveAppFor(accountPrincipal, {
      providerId: 'github',
      appType: 'personal',
      clientType: 'confidential',
      clientId: 'conf-1',
      clientSecret: 'web-secret',
      redirectUris: []
    });
    const deviceView = serviceOf({ core: webCore, registry, credentials: memoryCredentials() });
    await expect(
      deviceView.service.begin({
        ...beginInput,
        principal: accountPrincipal,
        appId: confidential.appId
      })
    ).rejects.toMatchObject({ code: 'app_confidential_unsupported' });
    expect(webCore.attempts.size).toBe(0);
    // web 端秘密只落凭据服务，且分区锚定首次登记租户。
    expect(web.credentials.records.get(`${tenantId}/provider-app/${confidential.appId}`)).toEqual({
      clientSecret: 'web-secret'
    });
  });

  it('keeps personal uniqueness across tenants: same owner+clientId keeps the first partition', async () => {
    const core = memoryCore();
    const credentials = memoryCredentials();
    const registry = registryWith({
      appTypes: ['product', 'personal'],
      clientTypes: ['public', 'confidential']
    });
    const { service } = serviceOf({ core, credentials, registry, hostFacts: webHostFacts });
    const first = await service.saveAppFor(accountPrincipal, {
      providerId: 'github',
      appType: 'personal',
      clientType: 'confidential',
      clientId: 'pub-1',
      clientSecret: 'secret-1',
      redirectUris: []
    });
    // 同一账号换租户（个人应用随 account 不随租户改变）再保存：同一行，
    // tenantId 保持首次分区，秘密仍写在原分区。
    const moved: Principal = {
      kind: 'account',
      accountId: 'account-1',
      scope: { tenantId: otherTenantId, userId },
      proof: { kind: 'session', sessionId: 'session-1' }
    };
    const again = await service.saveAppFor(moved, {
      providerId: 'github',
      appType: 'personal',
      clientType: 'confidential',
      clientId: 'pub-1',
      clientSecret: 'secret-2',
      redirectUris: []
    });
    expect(again.appId).toBe(first.appId);
    expect(again.tenantId).toBe(tenantId);
    expect(credentials.records.get(`${tenantId}/provider-app/${first.appId}`)).toEqual({
      clientSecret: 'secret-2'
    });
    expect(credentials.records.get(`${otherTenantId}/provider-app/${first.appId}`)).toBeUndefined();
    expect(core.apps.size).toBe(1);
  });

  it('fails honestly when the client secret cannot be written: no success, no leaked cause, residual row unusable', async () => {
    const core = memoryCore();
    const credentials = memoryCredentials();
    credentials.failModifyWith = 'credential store down';
    const registry = registryWith({
      appTypes: ['product', 'personal'],
      clientTypes: ['public', 'confidential']
    });
    const { service } = serviceOf({ core, credentials, registry, hostFacts: webHostFacts });
    const error = await service
      .saveAppFor(accountPrincipal, {
        providerId: 'github',
        appType: 'personal',
        clientType: 'confidential',
        clientId: 'conf-1',
        clientSecret: 'super-secret',
        redirectUris: []
      })
      .catch((caught: unknown) => caught);
    expect(error).toMatchObject({ code: 'app_secret_write_failed' });
    // 错误信息不回拼底层异常文本（可能携带秘密相关内容）。
    expect((error as Error).message).not.toContain('credential store down');
    expect((error as Error).message).toContain('重试');
    // 写失败的残留 active 行不能被使用：begin 在落尝试行/触达提供方前
    // 检查秘密存在性，缺失明确拒绝（回归：无 attempt/网络副作用）。
    const residual = [...core.apps.values()].find((app) => app.clientId === 'conf-1')!;
    expect(residual).toMatchObject({ appType: 'personal', status: 'active' });
    await expect(
      service.begin({ ...beginInput, principal: accountPrincipal, appId: residual.appId })
    ).rejects.toMatchObject({ code: 'app_secret_required' });
    expect(core.attempts.size).toBe(0);
  });

  it('requires a secret for a new confidential app but lets later updates keep the saved one', async () => {
    const core = memoryCore();
    const credentials = memoryCredentials();
    const registry = registryWith({
      appTypes: ['product', 'personal'],
      clientTypes: ['public', 'confidential']
    });
    const { service } = serviceOf({ core, credentials, registry, hostFacts: webHostFacts });
    // 首次登记缺秘密：先于落行拒绝（400 语义）——不留 active 残留行。
    await expect(
      service.saveAppFor(accountPrincipal, {
        providerId: 'github',
        appType: 'personal',
        clientType: 'confidential',
        clientId: 'conf-1',
        redirectUris: []
      })
    ).rejects.toMatchObject({ code: 'app_secret_required' });
    expect(core.apps.size).toBe(0);
    // 空白秘密同样拒绝，且不落行。
    await expect(
      service.saveAppFor(accountPrincipal, {
        providerId: 'github',
        appType: 'personal',
        clientType: 'confidential',
        clientId: 'conf-1',
        clientSecret: '   ',
        redirectUris: []
      })
    ).rejects.toMatchObject({ code: 'app_secret_required' });
    expect(core.apps.size).toBe(0);
    // 带秘密登记成功后：不带秘密的配置更新沿用已存秘密，不报错。
    await service.saveAppFor(accountPrincipal, {
      providerId: 'github',
      appType: 'personal',
      clientType: 'confidential',
      clientId: 'conf-1',
      clientSecret: 'first-secret',
      redirectUris: []
    });
    const updated = await service.saveAppFor(accountPrincipal, {
      providerId: 'github',
      appType: 'personal',
      clientType: 'confidential',
      clientId: 'conf-1',
      redirectUris: ['https://app.example/callback']
    });
    expect(updated.redirectUris).toEqual(['https://app.example/callback']);
    expect(credentials.records.get(`${tenantId}/provider-app/${updated.appId}`)).toEqual({
      clientSecret: 'first-secret'
    });
  });

  it('keeps the pre-save secret check anchored to the existing row partition and free of leaked causes', async () => {
    const core = memoryCore();
    const credentials = memoryCredentials();
    const registry = registryWith({
      appTypes: ['product', 'personal'],
      clientTypes: ['public', 'confidential']
    });
    const { service } = serviceOf({ core, credentials, registry, hostFacts: webHostFacts });
    await service.saveAppFor(accountPrincipal, {
      providerId: 'github',
      appType: 'personal',
      clientType: 'confidential',
      clientId: 'conf-1',
      clientSecret: 'first-secret',
      redirectUris: []
    });
    // 既有行 + 秘密读取异常：不给成功响应，也不回拼底层文本。
    credentials.failReadWith = 'read failed while decrypting first-secret';
    const error = await service
      .saveAppFor(accountPrincipal, {
        providerId: 'github',
        appType: 'personal',
        clientType: 'confidential',
        clientId: 'conf-1',
        redirectUris: []
      })
      .catch((caught: unknown) => caught);
    expect(error).toMatchObject({ code: 'auth_internal' });
    expect((error as Error).message).not.toContain('read failed');
    expect((error as Error).message).not.toContain('first-secret');
    // 读取成功但秘密确实缺失（凭据被清空）：先于落行拒绝。
    credentials.failReadWith = null;
    credentials.records.clear();
    await expect(
      service.saveAppFor(accountPrincipal, {
        providerId: 'github',
        appType: 'personal',
        clientType: 'confidential',
        clientId: 'conf-1',
        redirectUris: []
      })
    ).rejects.toMatchObject({ code: 'app_secret_required' });
    // 存量行未被改写。
    expect(core.apps.size).toBe(1);
  });

  it('keeps legacy null-owner personal rows but never claims them for authorization', async () => {
    const core = memoryCore();
    const { service } = serviceOf({ core, credentials: memoryCredentials() });
    // 旧数据：无 owner 的个人应用行（保留不删，不自动认领）。
    const legacy = await core.saveApp({
      providerId: 'github',
      appType: 'personal',
      clientType: 'public',
      clientId: 'pub-legacy',
      tenantId: null,
      redirectUris: []
    });
    await expect(
      service.begin({ ...beginInput, principal: accountPrincipal, appId: legacy.appId })
    ).rejects.toMatchObject({ code: 'app_missing' });
    // 行保留在库里，不删也不改；目录不暴露归属不明的行。
    expect(core.apps.get(legacy.appId)).toMatchObject({ appType: 'personal', owner: null });
    const listed = await service.listAppsFor(accountPrincipal);
    expect(listed.find((app) => app.appId === legacy.appId)).toBeUndefined();
    // 拒绝发生在落尝试行之前：没有触达提供方（无尝试行）。
    expect(core.attempts.size).toBe(0);
  });

  it('rejects explicit personal apps owned by someone else, even in the same tenant', async () => {
    const core = memoryCore();
    const registry = registryWith({
      appTypes: ['product', 'personal'],
      clientTypes: ['public']
    });
    const { service } = serviceOf({ core, registry, credentials: memoryCredentials() });
    const other = await core.saveApp({
      providerId: 'github',
      appType: 'personal',
      clientType: 'public',
      clientId: 'pub-other',
      tenantId,
      redirectUris: [],
      owner: { kind: 'account', id: 'account-2' }
    });
    // 同租户其他用户的个人应用：拒绝（owner 不一致）。
    await expect(
      service.begin({ ...beginInput, principal: accountPrincipal, appId: other.appId })
    ).rejects.toMatchObject({ code: 'app_missing' });
    // 跨 owner 种类（本机所有者 ≠ 账号）：同样拒绝。
    await expect(
      service.begin({ ...beginInput, principal: localOwnerPrincipal, appId: other.appId })
    ).rejects.toMatchObject({ code: 'app_missing' });
    // 无服务器 Principal：个人应用不能发起。
    await expect(service.begin({ ...beginInput, appId: other.appId })).rejects.toMatchObject({
      code: 'app_personal_owner_unsupported'
    });
    expect(core.attempts.size).toBe(0);
    // 自己的个人应用：显式 appId 可用。
    const own = await core.saveApp({
      providerId: 'github',
      appType: 'personal',
      clientType: 'public',
      clientId: 'pub-own',
      tenantId,
      redirectUris: [],
      owner: { kind: 'account', id: 'account-1' }
    });
    const begun = await service.begin({
      ...beginInput,
      principal: accountPrincipal,
      appId: own.appId
    });
    expect(core.attempts.get(begun.attemptId)).toMatchObject({ status: 'pending' });
  });

  it('rejects explicit apps anchored to another tenant before any attempt is persisted', async () => {
    const core = memoryCore();
    const { service } = serviceOf({ core, credentials: memoryCredentials() });
    // 知道其它租户登记的企业应用 appId 也不能在本归属发起授权。
    const foreign = await core.saveApp({
      providerId: 'github',
      appType: 'enterprise',
      clientType: 'public',
      clientId: 'conf-other-tenant',
      tenantId: 'tenant-2',
      redirectUris: []
    });
    await expect(service.begin({ ...beginInput, appId: foreign.appId })).rejects.toMatchObject({
      code: 'app_missing'
    });
    expect(core.attempts.size).toBe(0);
    // 受信产品配置（provider.productApp = keeco-public/public）：吻合的
    // 全局行可用；伪造的产品行（clientId 不吻合/带租户锚定）一律拒绝。
    const product = await core.saveApp({
      providerId: 'github',
      appType: 'product',
      clientType: 'public',
      clientId: 'keeco-public',
      tenantId: null,
      redirectUris: []
    });
    const begun = await service.begin({ ...beginInput, appId: product.appId });
    expect(core.attempts.get(begun.attemptId)).toMatchObject({ status: 'pending' });
    core.attempts.clear();
    const forged = await core.saveApp({
      providerId: 'github',
      appType: 'product',
      clientType: 'public',
      clientId: 'forged-product',
      tenantId: null,
      redirectUris: []
    });
    await expect(service.begin({ ...beginInput, appId: forged.appId })).rejects.toMatchObject({
      code: 'app_missing'
    });
    const tenantAnchored = await core.saveApp({
      providerId: 'github',
      appType: 'product',
      clientType: 'public',
      clientId: 'keeco-public',
      tenantId,
      redirectUris: []
    });
    await expect(
      service.begin({ ...beginInput, appId: tenantAnchored.appId })
    ).rejects.toMatchObject({
      code: 'app_missing'
    });
    expect(core.attempts.size).toBe(0);
  });

  it('prefers the single own personal app and falls back to enterprise only without one', async () => {
    const core = memoryCore();
    const registry = registryWith({
      appTypes: ['product', 'enterprise', 'personal'],
      clientTypes: ['public'],
      productApp: undefined
    });
    const { service } = serviceOf({ core, registry, credentials: memoryCredentials() });
    // 没有自己的个人应用时：提示登记个人应用，不再只指向管理员。
    await expect(service.begin(beginInput)).rejects.toMatchObject({
      code: 'app_missing',
      message: /个人应用/
    });
    const enterprise = await core.saveApp({
      providerId: 'github',
      appType: 'enterprise',
      clientType: 'public',
      clientId: 'conf-own',
      tenantId,
      redirectUris: []
    });
    const enterpriseBegun = await service.begin(beginInput);
    expect(core.attempts.get(enterpriseBegun.attemptId)!.providerAppId).toBe(enterprise.appId);
    core.attempts.clear();
    // 登记自己的个人应用后：优先个人（省略 appId 也选中它）。
    const personal = await core.saveApp({
      providerId: 'github',
      appType: 'personal',
      clientType: 'public',
      clientId: 'pub-own',
      tenantId,
      redirectUris: [],
      owner: { kind: 'account', id: 'account-1' }
    });
    const personalBegun = await service.begin({ ...beginInput, principal: accountPrincipal });
    expect(core.attempts.get(personalBegun.attemptId)!.providerAppId).toBe(personal.appId);
    core.attempts.clear();
    // 别人的个人应用不会被回退选中（无 principal 时也不选个人）。
    await core.saveApp({
      providerId: 'github',
      appType: 'personal',
      clientType: 'public',
      clientId: 'pub-other',
      tenantId,
      redirectUris: [],
      owner: { kind: 'account', id: 'account-2' }
    });
    const fallback = await service.begin({ ...beginInput, principal: accountPrincipal });
    expect(core.attempts.get(fallback.attemptId)!.providerAppId).toBe(personal.appId);
  });

  it('requires an explicit appId when several own personal apps are equally eligible', async () => {
    const core = memoryCore();
    const registry = registryWith({
      appTypes: ['product', 'enterprise', 'personal'],
      clientTypes: ['public'],
      productApp: undefined
    });
    const { service } = serviceOf({ core, registry, credentials: memoryCredentials() });
    await core.saveApp({
      providerId: 'github',
      appType: 'personal',
      clientType: 'public',
      clientId: 'pub-a',
      tenantId,
      redirectUris: [],
      owner: { kind: 'account', id: 'account-1' }
    });
    await core.saveApp({
      providerId: 'github',
      appType: 'personal',
      clientType: 'public',
      clientId: 'pub-b',
      tenantId,
      redirectUris: [],
      owner: { kind: 'account', id: 'account-1' }
    });
    await expect(
      service.begin({ ...beginInput, principal: accountPrincipal })
    ).rejects.toMatchObject({ code: 'app_choice_required' });
    expect(core.attempts.size).toBe(0);
    // 显式选择后可用。
    const apps = await service.listAppsFor(accountPrincipal);
    expect(apps).toHaveLength(2);
    const chosen = await service.begin({
      ...beginInput,
      principal: accountPrincipal,
      appId: apps[0]!.appId
    });
    expect(core.attempts.get(chosen.attemptId)).toMatchObject({ status: 'pending' });
  });

  it('refuses a principal whose scope does not match the requested scope', async () => {
    const { service, core } = serviceOf({});
    const forgedScope: Principal = {
      kind: 'account',
      accountId: 'account-1',
      scope: { tenantId: otherTenantId, userId },
      proof: { kind: 'session', sessionId: 'session-1' }
    };
    await expect(service.begin({ ...beginInput, principal: forgedScope })).rejects.toMatchObject({
      code: 'principal_mismatch'
    });
    expect(core.attempts.size).toBe(0);
  });

  it('does not skip app ownership on re-authorization of an existing connection', async () => {
    const core = memoryCore();
    const registry = registryWith({
      appTypes: ['product', 'personal'],
      clientTypes: ['public']
    });
    const { service } = serviceOf({ core, registry, credentials: memoryCredentials() });
    const other = await core.saveApp({
      providerId: 'github',
      appType: 'personal',
      clientType: 'public',
      clientId: 'pub-other',
      tenantId,
      redirectUris: [],
      owner: { kind: 'account', id: 'account-2' }
    });
    // 完整的目标连接行：归属当前账号，但历史上绑定了别人的个人应用。
    const borrowed: ConnectionIndexRecord = {
      connectionId: 'conn-borrowed',
      tenantId,
      userId,
      providerId: 'github',
      providerAppId: other.appId,
      externalAccountId: null,
      authMethod: 'device-code',
      grantedScopes: [],
      enabledOperations: [],
      status: 'revoked',
      credentialRevision: 1,
      expiresAt: null,
      createdAt: nowIso(),
      updatedAt: nowIso()
    };
    core.connections.set(borrowed.connectionId, borrowed);
    // 未传 appId：固定原 appId 后按持久 owner 拒绝（引擎第二道防线）。
    await expect(
      service.begin({ ...beginInput, principal: accountPrincipal, connectionId: 'conn-borrowed' })
    ).rejects.toMatchObject({ code: 'app_missing' });
    // 显式传同一个（原绑定的）appId：同样按 owner 拒绝，不因连接行归属
    // 放行对他人个人应用的重授权。
    await expect(
      service.begin({
        ...beginInput,
        principal: accountPrincipal,
        appId: other.appId,
        connectionId: 'conn-borrowed'
      })
    ).rejects.toMatchObject({ code: 'app_missing' });
    expect(core.attempts.size).toBe(0);
  });

  it('pins the original app on re-auth: refuses switching apps and unbound legacy rows', async () => {
    const core = memoryCore();
    const registry = registryWith({
      appTypes: ['product', 'enterprise', 'personal'],
      clientTypes: ['public'],
      productApp: undefined
    });
    const { service } = serviceOf({ core, registry, credentials: memoryCredentials() });
    const appA = await core.saveApp({
      providerId: 'github',
      appType: 'personal',
      clientType: 'public',
      clientId: 'pub-a',
      tenantId,
      redirectUris: [],
      owner: { kind: 'account', id: 'account-1' }
    });
    const appB = await core.saveApp({
      providerId: 'github',
      appType: 'personal',
      clientType: 'public',
      clientId: 'pub-b',
      tenantId,
      redirectUris: [],
      owner: { kind: 'account', id: 'account-1' }
    });
    const bound: ConnectionIndexRecord = {
      connectionId: 'conn-bound',
      tenantId,
      userId,
      providerId: 'github',
      providerAppId: appA.appId,
      externalAccountId: null,
      authMethod: 'device-code',
      grantedScopes: [],
      enabledOperations: [],
      status: 'revoked',
      credentialRevision: 1,
      expiresAt: null,
      createdAt: nowIso(),
      updatedAt: nowIso()
    };
    core.connections.set(bound.connectionId, bound);
    // 显式传不同的 appId：拒绝——完成更新不改 providerAppId，换应用会
    // 造成引用与凭据不一致。
    await expect(
      service.begin({
        ...beginInput,
        principal: accountPrincipal,
        appId: appB.appId,
        connectionId: bound.connectionId
      })
    ).rejects.toMatchObject({ code: 'connection_conflict' });
    // 原连接未绑定应用（历史行 providerAppId=null）：明确要求新建连接，
    // 不静默改选其他应用。
    core.connections.set('conn-legacy', {
      ...bound,
      connectionId: 'conn-legacy',
      providerAppId: null
    });
    await expect(
      service.begin({ ...beginInput, principal: accountPrincipal, connectionId: 'conn-legacy' })
    ).rejects.toMatchObject({ code: 'connection_conflict' });
    // 拒绝都先于落尝试行/触达提供方。
    expect(core.attempts.size).toBe(0);
    // 未传 appId 时沿用原 appId：尝试行锚定原应用。
    const reauth = await service.begin({
      ...beginInput,
      principal: accountPrincipal,
      connectionId: bound.connectionId
    });
    expect(core.attempts.get(reauth.attemptId)!.providerAppId).toBe(appA.appId);
  });

  it('enforces the host confidential boundary on every app kind at begin, not just personal', async () => {
    const core = memoryCore();
    const registry = registryWith({
      appTypes: ['product', 'enterprise', 'personal'],
      clientTypes: ['public', 'confidential'],
      productApp: undefined
    });
    // 桌面宿主上的企业机密应用：登记在别处完成，使用必须拒绝。
    const enterpriseConfidential = await core.saveApp({
      providerId: 'github',
      appType: 'enterprise',
      clientType: 'confidential',
      clientId: 'conf-ent',
      tenantId,
      redirectUris: []
    });
    const desktop = serviceOf({ core, registry, credentials: memoryCredentials() });
    await expect(
      desktop.service.begin({ ...beginInput, appId: enterpriseConfidential.appId })
    ).rejects.toMatchObject({ code: 'app_confidential_unsupported' });
    expect(core.attempts.size).toBe(0);
    // 隐式回退唯一候选是机密行时同样被统一宿主边界拒绝，不因“唯一”放行。
    await expect(desktop.service.begin(beginInput)).rejects.toMatchObject({
      code: 'app_confidential_unsupported'
    });
    expect(core.attempts.size).toBe(0);
    // 再加入公开企业应用：隐式有多个同优先级候选要求显式选择；
    // 显式选机密行仍拒绝，显式选公开行可用。
    const enterprisePublic = await core.saveApp({
      providerId: 'github',
      appType: 'enterprise',
      clientType: 'public',
      clientId: 'pub-ent',
      tenantId,
      redirectUris: []
    });
    await expect(desktop.service.begin(beginInput)).rejects.toMatchObject({
      code: 'app_choice_required'
    });
    const begun = await desktop.service.begin({
      ...beginInput,
      appId: enterprisePublic.appId
    });
    expect(core.attempts.get(begun.attemptId)!.providerAppId).toBe(enterprisePublic.appId);
  });

  it('rejects undeclared appType/clientType combinations at begin for every kind', async () => {
    // 声明只支持 product 的提供方：企业行即使在正确租户也不能使用。
    const core = memoryCore();
    const singleKind = serviceOf({
      core,
      registry: registryWith({ productApp: undefined }),
      credentials: memoryCredentials()
    });
    const enterprise = await core.saveApp({
      providerId: 'github',
      appType: 'enterprise',
      clientType: 'public',
      clientId: 'pub-ent',
      tenantId,
      redirectUris: []
    });
    await expect(
      singleKind.service.begin({ ...beginInput, appId: enterprise.appId })
    ).rejects.toMatchObject({ code: 'app_type_unsupported' });
    // 声明只支持 public 客户端的提供方：机密形态的行同样拒绝。
    const confCore = memoryCore();
    const publicOnly = serviceOf({
      core: confCore,
      registry: registryWith({
        appTypes: ['product', 'enterprise'],
        clientTypes: ['public'],
        productApp: undefined
      }),
      credentials: memoryCredentials()
    });
    const secretShaped = await confCore.saveApp({
      providerId: 'github',
      appType: 'enterprise',
      clientType: 'confidential',
      clientId: 'conf-ent',
      tenantId,
      redirectUris: []
    });
    await expect(
      publicOnly.service.begin({ ...beginInput, appId: secretShaped.appId })
    ).rejects.toMatchObject({ code: 'app_type_unsupported' });
    expect(core.attempts.size).toBe(0);
    expect(confCore.attempts.size).toBe(0);
  });

  it('requires an explicit appId when several enterprise apps are equally eligible', async () => {
    const core = memoryCore();
    const registry = registryWith({
      appTypes: ['product', 'enterprise', 'personal'],
      clientTypes: ['public'],
      productApp: undefined
    });
    const { service } = serviceOf({ core, registry, credentials: memoryCredentials() });
    for (const clientId of ['ent-a', 'ent-b']) {
      await core.saveApp({
        providerId: 'github',
        appType: 'enterprise',
        clientType: 'public',
        clientId,
        tenantId,
        redirectUris: []
      });
    }
    await expect(service.begin(beginInput)).rejects.toMatchObject({ code: 'app_choice_required' });
    expect(core.attempts.size).toBe(0);
  });

  it('lists trusted product rows read-only alongside personal and enterprise apps', async () => {
    const core = memoryCore();
    const registry = registryWith({
      appTypes: ['product', 'enterprise', 'personal'],
      clientTypes: ['public']
    });
    const { service } = serviceOf({ core, registry, credentials: memoryCredentials() });
    const personal = await core.saveApp({
      providerId: 'github',
      appType: 'personal',
      clientType: 'public',
      clientId: 'pub-own',
      tenantId,
      redirectUris: [],
      owner: { kind: 'account', id: 'account-1' }
    });
    const enterprise = await core.saveApp({
      providerId: 'github',
      appType: 'enterprise',
      clientType: 'public',
      clientId: 'ent-own',
      tenantId,
      redirectUris: []
    });
    const product = await core.saveApp({
      providerId: 'github',
      appType: 'product',
      clientType: 'public',
      clientId: 'keeco-public',
      tenantId: null,
      redirectUris: []
    });
    // 伪造的产品行（clientId 不吻合受信配置）不进目录。
    const forgedProduct = await core.saveApp({
      providerId: 'github',
      appType: 'product',
      clientType: 'public',
      clientId: 'not-the-trusted-one',
      tenantId: null,
      redirectUris: []
    });
    const ids = (await service.listAppsFor(accountPrincipal)).map((app) => app.appId);
    expect(ids).toContain(personal.appId);
    expect(ids).toContain(enterprise.appId);
    expect(ids).toContain(product.appId);
    expect(ids).not.toContain(forgedProduct.appId);
    // GET 保持只读：受信 productApp 存在但没有落行时，列表不替它落行。
    const fresh = memoryCore();
    const readOf = serviceOf({ core: fresh, registry, credentials: memoryCredentials() });
    await readOf.service.listAppsFor(accountPrincipal);
    expect(fresh.apps.size).toBe(0);
  });
});

it('bounds an unresponsive cancel hook and still finishes explicit method disable', async () => {
  let entered!: () => void;
  const entering = new Promise<void>((resolve) => {
    entered = resolve;
  });
  const { service, core } = serviceOf({
    cancelHookTimeoutMs: 15,
    registry: registryWith(
      {},
      {
        cancel: async () => {
          entered();
          return new Promise<void>(() => {});
        }
      }
    )
  });
  const pending = await service.begin(beginInput);
  let settled = false;
  const disabling = service.disableMethod('device-code').then(() => {
    settled = true;
  });
  await entering;
  await new Promise((resolve) => setTimeout(resolve, 60));
  const beforeClose = settled;
  await service.close();
  await disabling;
  expect(beforeClose).toBe(true);
  expect(core.attempts.get(pending.attemptId)?.status).toBe('cancelled');
});
