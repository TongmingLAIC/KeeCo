import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Context } from '@keeco/cordis';
import { credentialKey, InMemoryCredentialStore } from '@keeco/credentials';
import { InMemoryRunStore } from '@keeco/agent-runtime';
import { ConnectorToolTarget } from '@keeco/execution-plane';
import type {
  Decision,
  Obligation,
  Principal,
  HostFacts,
  ConnectionIndexView
} from '@keeco/contracts';
import type { AuthorizationRequest } from '@keeco/contracts';
import { newEntityId } from '@keeco/ids';
import {
  connectionSubject,
  ConnectionInvocationService,
  ConnectionInvokeError,
  createHttpRemoteInvokeChannel,
  ConnectionsService,
  createInMemoryTestConnector,
  ConnectorRegistry,
  EgressService,
  setConnectionModuleAccess,
  type ConnectionCoreStore,
  type ConnectorExec,
  type RemoteInvokeChannel,
  type ConnectionIndexRecord
} from '@keeco/connections';

const tenantId = 'tenant-1';
const userId = 'user-1';
const scope = { tenantId, userId };

const accountPrincipal: Principal = {
  kind: 'account',
  accountId: 'account-1',
  scope,
  proof: { kind: 'session', sessionId: 'session-1' }
};

function allowDecision(obligations: readonly Obligation[] = []): Decision {
  return {
    effect: 'allow',
    decisionId: newEntityId(),
    policyVersion: 'v1',
    expiresAt: null,
    obligations: [...obligations]
  };
}

function connectionOf(overrides: Partial<ConnectionIndexRecord> = {}): ConnectionIndexRecord {
  return {
    connectionId: 'conn-1',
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
    createdAt: '2026-10-30T00:00:00Z',
    updatedAt: '2026-10-30T00:00:00Z',
    ...overrides
  };
}

/** 只实现 resolve/invoke 用到的存储面；其余方法按需补齐。 */
function fakeStore(connections: readonly ConnectionIndexRecord[]) {
  return {
    connectionOf: async (id: string) => connections.find((row) => row.connectionId === id) ?? null,
    listConnections: async (tenant: string, user: string) =>
      connections.filter((row) => row.tenantId === tenant && row.userId === user)
  } as unknown as ConnectionCoreStore;
}

function fakeCredentials(payload: unknown = { accessToken: 'token-1' }) {
  return Object.assign(new InMemoryCredentialStore(), { readRecord: vi.fn(async () => payload) });
}

type ConnectorInvoke = (operation: string, input: unknown, exec: ConnectorExec) => Promise<unknown>;

function githubRegistry(
  invoke: ConnectorInvoke,
  overrides: {
    resultFailure?: (
      operation: string,
      output: unknown
    ) => { code: string; message: string } | null;
  } = {}
): ConnectorRegistry {
  const registry = new ConnectorRegistry();
  registry.provider({
    id: 'github',
    title: 'GitHub',
    appTypes: ['product'],
    clientTypes: ['public'],
    authMethods: ['device-code'],
    scopes: { repo: { title: '仓库', dataClasses: [] } },
    endpoints: { origins: ['https://api.github.com'] },
    hooks: {}
  });
  registry.connector({
    id: 'github-repos',
    provider: 'github',
    version: '1.0.0',
    operations: [
      {
        id: 'repos-list',
        title: '查看仓库',
        version: '1.0.0',
        effect: 'none',
        requiredScopes: ['repo'],
        dataClasses: ['enterprise-read'],
        resourceType: 'github.repository',
        inputSchema: {},
        timeoutMs: 5_000
      }
    ],
    invoke,
    ...(overrides.resultFailure ? { resultFailure: overrides.resultFailure } : {})
  });
  return registry;
}

function serviceOf(options: {
  registry: ConnectorRegistry;
  store: ConnectionCoreStore;
  permitsSecret?: ConstructorParameters<typeof ConnectionInvocationService>[0]['permitsSecret'];
  credentials?: InMemoryCredentialStore;
  egress?: EgressService;
  decisions?: Decision[];
  beforeAuthorize?: () => void | Promise<void>;
  observedRequests?: AuthorizationRequest[];
  hostFacts?: Pick<HostFacts, 'platform' | 'arch' | 'clis'>;
  remoteIndex?: {
    listVisible: () => Promise<readonly { linkId: string; connectionId: string; label: string }[]>;
  } | null;
  remoteInvoke?: RemoteInvokeChannel | null;
  deviceScope?: {
    ownerScopeOf: () => Promise<{ tenantId: string; userId: string } | null>;
  } | null;
  refresh?: ConstructorParameters<typeof ConnectionInvocationService>[0]['refresh'];
}) {
  const decisions = options.decisions ?? [allowDecision()];
  let decisionIndex = 0;
  return new ConnectionInvocationService({
    registry: options.registry,
    ...(options.permitsSecret ? { permitsSecret: options.permitsSecret } : {}),
    store: options.store,
    credentials: options.credentials ?? fakeCredentials(),
    egress: options.egress ?? new EgressService(new Context()),
    hostFacts: {
      profile: 'desktop',
      publicIngress: false,
      loopbackCallback: true,
      keystore: 'keychain',
      ...(options.hostFacts ?? { platform: 'darwin', arch: 'arm64', clis: {} })
    },
    authorization: {
      authorize: async (request) => {
        options.observedRequests?.push(request);
        await options.beforeAuthorize?.();
        return decisions[Math.min(decisionIndex++, decisions.length - 1)]!;
      }
    },
    ...(options.remoteIndex !== undefined ? { remoteIndex: options.remoteIndex } : {}),
    ...(options.remoteInvoke !== undefined ? { remoteInvoke: options.remoteInvoke } : {}),
    ...(options.deviceScope !== undefined ? { deviceScope: options.deviceScope } : {}),
    ...(options.refresh ? { refresh: options.refresh } : {})
  });
}

const invokeBase = {
  scope,
  connectorId: 'github-repos',
  operationId: 'repos-list',
  input: { perPage: 5 },
  call: { runId: 'run-1', callId: 'call-1' }
};

describe('provider scope alternatives and identity lanes', () => {
  function alternativeRegistry(invoke: ConnectorInvoke) {
    const registry = githubRegistry(invoke);
    Object.assign(registry.connectorOf('github-repos')!.operations[0]!, {
      requiredScopes: ['profile'],
      requiredScopeAlternatives: [['repo.read', 'repo.metadata'], ['repo']],
      credentialIdentities: ['user']
    });
    registry.providerOf('github')!.hooks.credentialIdentityKind = ({ authMethod }) =>
      authMethod === 'device-code' ? 'user' : 'app';
    return registry;
  }
  it('uses an already granted alternative for both preparation and actual dispatch', async () => {
    const invoke = vi.fn(async () => ({ accepted: true }));
    const registry = alternativeRegistry(invoke);
    const service = serviceOf({
      registry,
      store: fakeStore([connectionOf({ grantedScopes: ['profile', 'repo'] })])
    });
    expect(
      await service.prepare({
        principal: accountPrincipal,
        connectorId: 'github-repos',
        operationId: 'repos-list'
      })
    ).toMatchObject({ kind: 'ready' });
    expect(await service.invoke({ ...invokeBase, principal: accountPrincipal })).toMatchObject({
      output: { accepted: true }
    });
    expect(invoke).toHaveBeenCalledOnce();
  });
  it('keeps mandatory scopes and does not combine incomplete alternative groups', async () => {
    const invoke = vi.fn(async () => ({}));
    const registry = alternativeRegistry(invoke);
    for (const grantedScopes of [['repo'], ['profile', 'repo.read']]) {
      const service = serviceOf({ registry, store: fakeStore([connectionOf({ grantedScopes })]) });
      await expect(
        service.invoke({ ...invokeBase, principal: accountPrincipal })
      ).rejects.toMatchObject({ code: 'connection_scope' });
    }
    expect(invoke).not.toHaveBeenCalled();
  });
  it('requests the preferred group when equally many missing scopes remain', async () => {
    const registry = alternativeRegistry(async () => ({}));
    const service = serviceOf({
      registry,
      store: fakeStore([connectionOf({ grantedScopes: ['profile', 'repo.read'] })])
    });
    expect(
      await service.prepare({
        principal: accountPrincipal,
        connectorId: 'github-repos',
        operationId: 'repos-list'
      })
    ).toMatchObject({
      kind: 'required',
      requirement: { reason: 'scope', requestedScopes: ['profile', 'repo.read', 'repo.metadata'] }
    });
  });
  it('refuses an incompatible credential identity before entering the handler', async () => {
    const invoke = vi.fn(async () => ({}));
    const registry = alternativeRegistry(invoke);
    const service = serviceOf({
      registry,
      store: fakeStore([
        connectionOf({ authMethod: 'client-credentials', grantedScopes: ['profile', 'repo'] })
      ])
    });
    await expect(
      service.prepare({
        principal: accountPrincipal,
        connectorId: 'github-repos',
        operationId: 'repos-list'
      })
    ).rejects.toMatchObject({ code: 'connection_forbidden' });
    await expect(
      service.invoke({ ...invokeBase, principal: accountPrincipal })
    ).rejects.toMatchObject({ code: 'connection_forbidden' });
    expect(invoke).not.toHaveBeenCalled();
  });
  it.each(['scope', 'identity'])(
    'revalidates %s after credential read before any provider dispatch',
    async (kind) => {
      let sends = 0;
      const row = connectionOf({ grantedScopes: ['profile', 'repo'] });
      const registry = alternativeRegistry(async (_op, _input, exec) =>
        (await exec.fetch('https://api.github.com/user')).json()
      );
      Object.assign(registry.providerOf('github')!, {
        transport: {
          async prepare() {
            return {
              async send() {
                sends++;
                return Response.json({});
              }
            };
          }
        }
      });
      const credentials = fakeCredentials();
      credentials.readRecord.mockImplementation(async () => {
        if (kind === 'scope') Object.assign(row, { grantedScopes: ['profile'] });
        else Object.assign(row, { authMethod: 'client-credentials' });
        return { accessToken: 'test-token' };
      });
      const service = serviceOf({ registry, credentials, store: fakeStore([row]) });
      await expect(
        service.invoke({ ...invokeBase, principal: accountPrincipal })
      ).rejects.toMatchObject({
        code: kind === 'scope' ? 'connection_scope' : 'connection_forbidden'
      });
      expect(sends).toBe(0);
    }
  );
});

describe('installed application dispatch', () => {
  const request = {
    ...invokeBase,
    invocation: { kind: 'human' as const, principal: accountPrincipal },
    capability: 'documents.read',
    resource: { type: 'documents', id: 'account-1', scope },
    operationVersion: '1.0.0',
    validateResourceAuthority: async () => {}
  };
  it('rejects generic execution of an application-owned implementation', async () => {
    const invoke = vi.fn(async () => ({}));
    const registry = githubRegistry(invoke);
    Object.assign(registry.connectorOf('github-repos')!, { applicationOnly: true });
    const service = serviceOf({ registry, store: fakeStore([connectionOf()]) });
    await expect(
      service.invoke({ ...invokeBase, principal: accountPrincipal })
    ).rejects.toMatchObject({ code: 'authorization_refused' });
    await expect(
      service.invoke({
        origin: 'user',
        connectionId: 'conn-1',
        subject: connectionSubject(connectionOf()),
        ...invokeBase,
        principal: accountPrincipal,
        validateResourceAuthority: async () => {}
      })
    ).rejects.toMatchObject({ code: 'authorization_refused' });
    expect(invoke).not.toHaveBeenCalled();
  });
  it('authorizes the original domain request and audits a human without a fabricated Run', async () => {
    const requests: AuthorizationRequest[] = [];
    const registry = githubRegistry(async (_operation, _input, exec) => {
      expect(exec.authority.runId).toBeNull();
      return { read: true };
    });
    Object.assign(registry.connectorOf('github-repos')!, { applicationOnly: true });
    const service = serviceOf({
      registry,
      observedRequests: requests,
      store: fakeStore([connectionOf()])
    });
    expect(await service.invoke(request)).toMatchObject({
      output: { read: true }
    });
    expect(requests.length).toBeGreaterThan(0);
    expect(
      requests.every(
        (entry) =>
          entry.action === 'application.invoke' &&
          entry.context?.capabilityId === 'documents.read' &&
          entry.resource.type === 'documents'
      )
    ).toBe(true);
  });
  it('does not run a human write or a mismatched resource scope', async () => {
    const invoke = vi.fn(async () => ({}));
    const registry = githubRegistry(invoke);
    const service = serviceOf({ registry, store: fakeStore([connectionOf()]) });
    await expect(
      service.invoke({
        ...request,
        resource: { ...request.resource, scope: { ...scope, userId: 'another' } }
      })
    ).rejects.toMatchObject({ code: 'authorization_refused' });
    Object.assign(registry.connectorOf('github-repos')!.operations[0]!, {
      effect: 'external-unknown'
    });
    await expect(service.invoke(request)).rejects.toMatchObject({
      code: 'authorization_refused'
    });
    expect(invoke).not.toHaveBeenCalled();
  });
  it('preserves the original agent principal, native dispatch and commit guard', async () => {
    const native = {
      kind: 'native-tool' as const,
      runId: 'run-1',
      callId: 'call-1',
      attemptId: 'attempt-1',
      generation: 1,
      runtimeSessionId: 'runtime-1',
      writerFence: 'fence',
      bindingDigest: 'binding'
    };
    const context = {
      capabilityId: 'documents.read',
      operation: 'documents.read',
      operationVersion: 'domain-v1',
      callId: native.callId,
      attemptId: native.attemptId,
      generation: native.generation,
      nativeTool: native,
      argumentsDigest: 'sha256:original-arguments'
    };
    const principal: Extract<Principal, { kind: 'agent-run' }> = {
      kind: 'agent-run',
      runId: native.runId,
      delegationId: 'delegation',
      initiator: accountPrincipal,
      scope
    };
    let guarded = false;
    const commitGuardEntered = vi.fn();
    const withCommitGuard = async <T>(task: () => Promise<T>): Promise<T> => {
      commitGuardEntered();
      guarded = true;
      try {
        return await task();
      } finally {
        guarded = false;
      }
    };
    const registry = githubRegistry(async (_op, _input, exec) => {
      expect(guarded).toBe(true);
      expect(exec.authority).toMatchObject({
        runId: native.runId,
        nativeTool: native,
        argumentsDigest: context.argumentsDigest
      });
      return {};
    });
    const requests: AuthorizationRequest[] = [];
    const service = serviceOf({
      registry,
      observedRequests: requests,
      store: fakeStore([connectionOf()])
    });
    await service.invoke({
      ...request,
      invocation: { kind: 'agent', principal, context, withCommitGuard }
    });
    expect(commitGuardEntered).toHaveBeenCalledOnce();
    expect(
      requests.every(
        (entry) =>
          entry.principal.kind === 'agent-run' &&
          JSON.stringify(entry.context) === JSON.stringify(context)
      )
    ).toBe(true);
    await expect(
      service.invoke({
        ...request,
        invocation: {
          kind: 'agent',
          principal,
          context: { ...context, capabilityId: 'files.read' },
          withCommitGuard
        }
      })
    ).rejects.toMatchObject({ code: 'authorization_refused' });
  });
});

it('audits a governed application read without fabricating an agent Run or call ledger', async () => {
  const egress = new EgressService(new Context());
  const check = vi.fn(async () => {});
  const registry = githubRegistry(async (_operation, _input, exec) => {
    expect(exec.authority.runId).toBeNull();
    return (await exec.fetch('https://api.github.com/user')).json();
  });
  const service = serviceOf({ registry, store: fakeStore([connectionOf()]), egress });
  const result = await service.invoke({
    origin: 'user',
    connectionId: 'conn-1',
    subject: connectionSubject(connectionOf()),
    scope,
    connectorId: 'github-repos',
    operationId: 'repos-list',
    input: {},
    principal: accountPrincipal,
    validateResourceAuthority: check
  });
  expect(result.outcome).toBe('succeeded');
  expect(check.mock.calls.length).toBeGreaterThan(1);
  expect(egress.auditLog().length).toBeGreaterThan(0);
  for (const event of egress.auditLog()) {
    expect(event).toMatchObject({ activity: 'application-read', runId: null, callId: null });
    expect(event.activityId).toMatch(/^[0-9a-f-]{14}7[0-9a-f-]{21}$/);
  }
});

it('refuses application reads when their exact resource authority is revoked', async () => {
  let allowed = true;
  const registry = githubRegistry(async (_operation, _input, exec) => {
    await exec.fetch('https://api.github.com/user');
    allowed = false;
    return { items: ['must not disclose'] };
  });
  const service = serviceOf({ registry, store: fakeStore([connectionOf()]) });
  await expect(
    service.invoke({
      origin: 'user',
      connectionId: 'conn-1',
      subject: connectionSubject(connectionOf()),
      scope,
      connectorId: 'github-repos',
      operationId: 'repos-list',
      input: {},
      principal: accountPrincipal,
      validateResourceAuthority: async () => {
        if (!allowed) throw new Error('revoked');
      }
    })
  ).rejects.toMatchObject({ code: 'authorization_refused' });
});

it('refuses write operations through the human application read entry before dispatch', async () => {
  const invoked = vi.fn(async () => ({}));
  const registry = githubRegistry(invoked);
  const operation = registry.connectorOf('github-repos')!.operations[0]!;
  Object.assign(operation, { effect: 'external-unknown' });
  const service = serviceOf({ registry, store: fakeStore([connectionOf()]) });
  await expect(
    service.invoke({
      origin: 'user',
      connectionId: 'conn-1',
      subject: connectionSubject(connectionOf()),
      scope,
      connectorId: 'github-repos',
      operationId: 'repos-list',
      input: {},
      principal: accountPrincipal,
      validateResourceAuthority: async () => {}
    })
  ).rejects.toMatchObject({ code: 'authorization_refused' });
  expect(invoked).not.toHaveBeenCalled();
  expect(fetchImpl).not.toHaveBeenCalled();
});

let fetchImpl: ReturnType<typeof vi.fn>;
beforeEach(() => {
  fetchImpl = vi.fn(async () => new Response('{}', { status: 200 }));
  vi.stubGlobal('fetch', fetchImpl);
});
afterEach(() => vi.unstubAllGlobals());

describe('connection resolution order (§4.3)', () => {
  it('reports provider_missing for unregistered connectors instead of guessing', async () => {
    const service = serviceOf({
      registry: githubRegistry(async () => ({})),
      store: fakeStore([])
    });
    expect(await service.resolve({ scope, connectorId: 'missing-connector' })).toEqual({
      kind: 'required',
      reason: 'provider_missing',
      candidates: []
    });
  });

  it('reports host_unsupported when this host cannot run the connector', async () => {
    const registry = new ConnectorRegistry();
    registry.provider({
      id: 'github',
      title: 'GitHub',
      appTypes: ['product'],
      clientTypes: ['public'],
      authMethods: ['device-code'],
      scopes: { repo: { title: '仓库', dataClasses: [] } },
      endpoints: { origins: ['https://api.github.com'] },
      hooks: {}
    });
    registry.connector({
      id: 'github-repos',
      provider: 'github',
      version: '1.0.0',
      hostRequirements: { platform: ['darwin'] },
      operations: [
        {
          id: 'repos-list',
          title: '查看仓库',
          version: '1.0.0',
          effect: 'none',
          requiredScopes: ['repo'],
          dataClasses: [],
          resourceType: 'github.repository',
          inputSchema: {},
          timeoutMs: 5_000
        }
      ],
      invoke: async () => ({})
    });
    const service = serviceOf({
      registry,
      store: fakeStore([]),
      hostFacts: { platform: 'linux', arch: 'x64', clis: {} }
    });
    expect(await service.resolve({ scope, connectorId: 'github-repos' })).toEqual({
      kind: 'required',
      reason: 'host_unsupported',
      candidates: []
    });
  });

  it('honors an explicit connectionId and refuses ids outside the current scope', async () => {
    const service = serviceOf({
      registry: githubRegistry(async () => ({})),
      store: fakeStore([
        connectionOf(),
        connectionOf({ connectionId: 'conn-other', userId: 'user-2' })
      ])
    });
    expect(
      await service.resolve({ scope, connectorId: 'github-repos', connectionId: 'conn-1' })
    ).toEqual({ kind: 'local', connectionId: 'conn-1' });
    await expect(
      service.resolve({ scope, connectorId: 'github-repos', connectionId: 'conn-other' })
    ).rejects.toMatchObject({ code: 'connection_forbidden' });
  });

  it('never resolves an ambiguous account from an old session or project preference', async () => {
    const service = serviceOf({
      registry: githubRegistry(async () => ({})),
      store: fakeStore([
        connectionOf({ connectionId: 'conn-a' }),
        connectionOf({ connectionId: 'conn-b' })
      ])
    });
    expect(
      await service.resolve({
        scope,
        connectorId: 'github-repos',
        sessionRef: 's',
        projectRef: 'p'
      })
    ).toMatchObject({ kind: 'required', reason: 'choose' });
  });

  it('excludes revoked, pending, and expired connections from usable candidates', async () => {
    const service = serviceOf({
      registry: githubRegistry(async () => ({})),
      store: fakeStore([
        connectionOf({ connectionId: 'conn-revoked', status: 'revoked' }),
        connectionOf({ connectionId: 'conn-pending', status: 'revoke_pending' }),
        connectionOf({ connectionId: 'conn-reauth', status: 'reauth_required' }),
        connectionOf({ connectionId: 'conn-expired', expiresAt: '2020-01-01T00:00:00Z' })
      ])
    });
    expect(await service.resolve({ scope, connectorId: 'github-repos' })).toEqual({
      kind: 'required',
      reason: 'none',
      candidates: []
    });
  });

  it('asks the user to choose between multiple usable connections with visible candidates', async () => {
    const service = serviceOf({
      registry: githubRegistry(async () => ({})),
      store: fakeStore([
        connectionOf({ connectionId: 'conn-a' }),
        connectionOf({ connectionId: 'conn-b' })
      ])
    });
    expect(await service.resolve({ scope, connectorId: 'github-repos' })).toEqual({
      kind: 'required',
      reason: 'choose',
      candidates: [
        { id: 'conn-a', label: 'GitHub' },
        { id: 'conn-b', label: 'GitHub' }
      ]
    });
  });

  it('resolves remote visibility when no local connection exists (§7.5.1)', async () => {
    const single = serviceOf({
      registry: githubRegistry(async () => ({})),
      store: fakeStore([]),
      remoteIndex: {
        listVisible: async () => [
          { linkId: 'account-link', connectionId: 'remote-conn', label: '企业 GitHub' }
        ]
      }
    });
    expect(await single.resolve({ scope, connectorId: 'github-repos' })).toEqual({
      kind: 'remote',
      connectionId: 'remote-conn',
      linkId: 'account-link'
    });

    const several = serviceOf({
      registry: githubRegistry(async () => ({})),
      store: fakeStore([]),
      remoteIndex: {
        listVisible: async () => [
          { linkId: 'account-link', connectionId: 'remote-a', label: '企业 A' },
          { linkId: 'account-link', connectionId: 'remote-b', label: '企业 B' }
        ]
      }
    });
    expect(await several.resolve({ scope, connectorId: 'github-repos' })).toEqual({
      kind: 'required',
      reason: 'choose',
      candidates: [
        { id: 'remote-a', linkId: 'account-link', label: '企业 A' },
        { id: 'remote-b', linkId: 'account-link', label: '企业 B' }
      ]
    });
  });
});

describe('connection invocation (§4.4/§4.5)', () => {
  it('authorizes, binds egress, and returns the decision with the output', async () => {
    const decision = allowDecision([
      { kind: 'egress-check', dataClasses: ['enterprise-read'] },
      { kind: 'audit' }
    ]);
    const seenExec: ConnectorExec[] = [];
    const registry = githubRegistry(async (_operation, _input, exec) => {
      seenExec.push(exec);
      const response = await exec.fetch('https://api.github.com/user');
      return { items: ['repo-1'], status: response.status };
    });
    const credentials = fakeCredentials();
    const service = serviceOf({
      registry,
      store: fakeStore([connectionOf()]),
      credentials,
      decisions: [decision]
    });
    const result = await service.invoke({ ...invokeBase, principal: accountPrincipal });
    expect(result.outcome).toBe('succeeded');
    expect(result.output).toEqual({ items: ['repo-1'], status: 200 });
    expect(result.decision.decisionId).toBe(decision.decisionId);
    expect(result.connection).toMatchObject({
      connectionId: 'conn-1',
      providerId: 'github',
      status: 'active'
    });
    expect(seenExec[0]!.fetch.boundOrigins).toEqual(['https://api.github.com']);
    expect(seenExec[0]!.authority).toEqual({ runId: 'run-1', callId: 'call-1' });
    expect(seenExec[0]).not.toHaveProperty('grant');
    // 凭据只在连接器真正发起请求时读取，注入由网关完成。
    expect(credentials.readRecord).toHaveBeenCalledTimes(1);
    expect(credentials.readRecord).toHaveBeenCalledWith(tenantId, 'connection/conn-1');
    const sent = fetchImpl.mock.calls[0]![0] as Request;
    expect(sent.headers.get('authorization')).toBe('Bearer token-1');
  });

  it('propagates the honest refusal when the authorization port denies', async () => {
    const service = serviceOf({
      registry: githubRegistry(async () => ({})),
      store: fakeStore([connectionOf()]),
      decisions: [{ effect: 'deny', decisionId: newEntityId(), reason: '策略拒绝：不允许此操作' }]
    });
    await expect(
      service.invoke({ ...invokeBase, principal: accountPrincipal })
    ).rejects.toMatchObject({
      code: 'authorization_refused',
      status: 403,
      message: '策略拒绝：不允许此操作'
    });
  });

  it('reports the authority as offline rather than guessing on an unavailable decision', async () => {
    const service = serviceOf({
      registry: githubRegistry(async () => ({})),
      store: fakeStore([connectionOf()]),
      decisions: [{ effect: 'unavailable', decisionId: newEntityId(), reason: 'no_evaluator' }]
    });
    await expect(
      service.invoke({ ...invokeBase, principal: accountPrincipal })
    ).rejects.toMatchObject({ code: 'authorization_offline', status: 503 });
  });

  it.each([
    ['revoked', connectionOf({ status: 'revoked' }), 'connection_reauth'],
    ['pending revoke', connectionOf({ status: 'revoke_pending' }), 'connection_reauth'],
    ['reauth required', connectionOf({ status: 'reauth_required' }), 'connection_reauth'],
    ['expired', connectionOf({ expiresAt: '2020-01-01T00:00:00Z' }), 'connection_expired'],
    ['operation disabled', connectionOf({ enabledOperations: ['other-op'] }), 'connection_scope'],
    ['missing provider scope', connectionOf({ grantedScopes: [] }), 'connection_scope']
  ])(
    'refuses a connection that turned %s between resolve and invoke, before calling the provider',
    async (_label, record, code) => {
      // resolve 先按可用清单放行；connectionOf 权威重读撞上中途变化的状态。
      // 这些复查守卫的正是这个窗口，单线程同构存储走不到这里。
      const midFlight = {
        connectionOf: async () => record,
        listConnections: async () => [connectionOf()]
      } as unknown as ConnectionCoreStore;
      const invoke = vi.fn(async () => ({ ok: true }));
      const service = serviceOf({ registry: githubRegistry(invoke), store: midFlight });
      await expect(
        service.invoke({ ...invokeBase, principal: accountPrincipal })
      ).rejects.toMatchObject({ code });
      expect(invoke).not.toHaveBeenCalled();
    }
  );

  it('wraps connector failures and result-uncertain outcomes instead of reporting success', async () => {
    const throwing = serviceOf({
      registry: githubRegistry(async () => {
        throw new Error('上游 502');
      }),
      store: fakeStore([connectionOf()])
    });
    await expect(
      throwing.invoke({ ...invokeBase, principal: accountPrincipal })
    ).rejects.toMatchObject({ code: 'connector_invocation_failed', message: '上游 502' });

    // resultFailure 声明效果可能已发生：调用面按失败处理，不当作成功。
    const uncertain = serviceOf({
      registry: githubRegistry(async () => ({ id: 1 }), {
        resultFailure: () => ({ code: 'provider_said_no', message: '提供方报告操作未完成' })
      }),
      store: fakeStore([connectionOf()])
    });
    await expect(
      uncertain.invoke({ ...invokeBase, principal: accountPrincipal })
    ).rejects.toMatchObject({
      code: 'connector_invocation_failed',
      message: '提供方报告操作未完成'
    });
  });

  it('refuses re-authorization honestly when the stored credential is gone', async () => {
    const service = serviceOf({
      registry: githubRegistry(async (_op, _input, exec) =>
        exec.fetch('https://api.github.com/user')
      ),
      store: fakeStore([connectionOf()]),
      credentials: Object.assign(new InMemoryCredentialStore(), {
        readRecord: vi.fn(async () => undefined)
      })
    });
    await expect(
      service.invoke({ ...invokeBase, principal: accountPrincipal })
    ).rejects.toMatchObject({ code: 'connection_reauth', message: '连接凭据缺失，请重新授权' });
    expect(fetchImpl).not.toHaveBeenCalled();
  });
});

describe('public catalog during connector dispatch', () => {
  const baseUrl = 'https://catalog.example/vendor/';
  const url = baseUrl + 'manifest.json';
  it('issues only declared catalog access, independently audits concurrent reads and never uses business credentials', async () => {
    const registry = githubRegistry(async (_id, _input, exec) => {
      if (!exec.catalogFetch) return 'no catalog';
      const fetch = exec.catalogFetch;
      return Promise.all(
        ['a', 'b', 'c', 'd'].map(
          async (name) => (await fetch(baseUrl + 'services/' + name + '.json')).status
        )
      );
    });
    const connector = registry.connectorOf('github-repos')!;
    Object.assign(connector.operations[0]!, { effect: 'external-unknown' });
    const inject = vi.fn();
    Object.assign(registry.providerOf('github')!.hooks, {
      injectCredential: inject,
      connectionOrigins: inject
    });
    const credentials = fakeCredentials();
    const refresh = vi.fn();
    const egress = new EgressService(new Context(), { refresh: { refresh } });
    const service = serviceOf({
      registry,
      credentials,
      egress,
      store: fakeStore([connectionOf()]),
      decisions: Array.from({ length: 10 }, () => allowDecision())
    });
    const markEffectStarted = vi.fn();
    const request = { ...invokeBase, principal: accountPrincipal, markEffectStarted };
    expect((await service.invoke(request)).output).toBe('no catalog');
    const send = vi.fn(async (_request: Request) => new Response(null, { status: 401 }));
    Object.assign(connector, {
      publicCatalog: { baseUrl, transport: { prepare: async () => ({ send }) } }
    });
    expect((await service.invoke(request)).output).toEqual([401, 401, 401, 401]);
    expect(send).toHaveBeenCalledTimes(4);
    for (const [sent] of send.mock.calls) {
      expect(sent).toMatchObject({
        method: 'GET',
        credentials: 'omit',
        redirect: 'manual',
        body: null
      });
      expect([...sent.headers]).toEqual([]);
    }
    expect(credentials.readRecord).not.toHaveBeenCalled();
    expect(inject).not.toHaveBeenCalled();
    expect(refresh).not.toHaveBeenCalled();
    expect(markEffectStarted).not.toHaveBeenCalled();
    const entries = egress.auditLog().filter((e) => e.outcome === 'response');
    expect(new Set(entries.map((e) => e.requestId)).size).toBe(4);
    expect(new Set(entries.map((e) => e.authorizationDecisionId)).size).toBe(4);
    expect(entries[0]).toMatchObject({
      ...invokeBase.call,
      activity: 'agent-call',
      providerId: 'github',
      operation: invokeBase.operationId,
      connectionId: 'conn-1'
    });
  });

  it('rechecks authority after preparation and blocks a subsequent business write on a swallowed denial', async () => {
    const row = connectionOf();
    const send = vi.fn();
    const credentials = fakeCredentials();
    const registry = githubRegistry(async (_id, _input, exec) => {
      await exec.catalogFetch!(url).catch(() => undefined);
      Object.assign(row, { status: 'active' });
      await exec.fetch('https://api.github.com/write', { method: 'POST' }).catch(() => undefined);
      return 'fallback';
    });
    const connector = registry.connectorOf('github-repos')!;
    Object.assign(connector.operations[0]!, { effect: 'external-unknown' });
    Object.assign(connector, {
      publicCatalog: {
        baseUrl,
        transport: {
          prepare: async () => {
            Object.assign(row, { status: 'revoked' });
            return { send };
          }
        }
      }
    });
    const service = serviceOf({ registry, credentials, store: fakeStore([row]) });
    await expect(
      service.invoke({ ...invokeBase, principal: accountPrincipal })
    ).rejects.toMatchObject({ code: 'connection_reauth' });
    expect(send).not.toHaveBeenCalled();
    expect(credentials.readRecord).not.toHaveBeenCalled();
    expect(fetchImpl).not.toHaveBeenCalled();
  });
});

describe('per-invocation connector grants', () => {
  function grantedRegistry(invoke: ConnectorInvoke) {
    const registry = githubRegistry(invoke);
    Object.assign(registry.connectorOf('github-repos')!, { includeGrant: true });
    Object.assign(registry.providerOf('github')!.hooks, {
      defaultDisabledModules: ['private'],
      refresh: async () => ({ kind: 'expired' })
    });
    return registry;
  }

  it('inherits only explicit parent grants and preserves per-connection overrides across toggles', async () => {
    const registry = grantedRegistry(async (_id, _input, exec) => exec.grant!.disabledModules);
    const defaults = ['catalog', 'child', 'other', 'private'];
    Object.assign(registry.providerOf('github')!.hooks, {
      defaultDisabledModules: defaults,
      defaultModuleParent: (id: string) => (id === 'private' ? undefined : 'catalog')
    });
    const credentials = new InMemoryCredentialStore();
    const service = serviceOf({
      registry,
      credentials,
      store: fakeStore([connectionOf(), connectionOf({ connectionId: 'conn-2' })])
    });
    const disabled = async (connectionId = 'conn-1') =>
      (await service.invoke({ ...invokeBase, principal: accountPrincipal, connectionId })).output;
    const toggle = (module: string, enabled: boolean) =>
      setConnectionModuleAccess(credentials, tenantId, 'conn-1', module, enabled);
    expect(await disabled()).toEqual(defaults);
    await toggle('child', true);
    await toggle('catalog', true);
    expect(await disabled()).toEqual(['private']);
    expect(await disabled('conn-2')).toEqual(defaults);
    await toggle('catalog', false);
    expect(await disabled()).toEqual(['catalog', 'other', 'private']);
    await toggle('other', false);
    await toggle('catalog', true);
    expect(await disabled()).toEqual(['other', 'private']);
  });

  it('rechecks inherited permissions before publishing a read and when preparing the next call', async () => {
    const credentials = new InMemoryCredentialStore();
    const toggle = (enabled: boolean) =>
      setConnectionModuleAccess(credentials, tenantId, 'conn-1', 'catalog', enabled);
    const registry = grantedRegistry(async () => {
      await toggle(false);
      return { privateResult: true };
    });
    Object.assign(registry.providerOf('github')!.hooks, {
      permissionModule: () => 'private',
      defaultModuleParent: () => 'catalog'
    });
    const service = serviceOf({ registry, credentials, store: fakeStore([connectionOf()]) });
    const request = { ...invokeBase, principal: accountPrincipal };
    await expect(service.prepare(request)).rejects.toMatchObject({ code: 'connection_scope' });
    await toggle(true);
    expect(await service.prepare(request)).toMatchObject({ kind: 'ready' });
    await expect(service.invoke(request)).rejects.toMatchObject({ code: 'connection_scope' });
    await expect(service.prepare(request)).rejects.toMatchObject({ code: 'connection_scope' });
  });

  it('gives the connector a frozen, non-secret grant only after refresh', async () => {
    const row = connectionOf({ expiresAt: new Date(0).toISOString() });
    const credentials = new InMemoryCredentialStore();
    await setConnectionModuleAccess(credentials, tenantId, row.connectionId, 'public', false);
    const registry = grantedRegistry(async (_id, _input, exec) => {
      expect(Object.isFrozen(exec.grant)).toBe(true);
      expect(Object.values(exec.grant!).every(Object.isFrozen)).toBe(true);
      return exec.grant;
    });
    const service = serviceOf({
      registry,
      credentials,
      store: fakeStore([row]),
      refresh: {
        async refresh() {
          Object.assign(row, {
            expiresAt: null,
            credentialRevision: 2,
            grantedScopes: ['repo', 'profile'],
            enabledOperations: ['repos-list']
          });
          return { accessToken: 'refreshed' };
        }
      }
    });
    const result = await service.invoke({ ...invokeBase, principal: accountPrincipal });
    expect(result.output).toEqual({
      grantedScopes: ['profile', 'repo'],
      enabledOperations: ['repos-list'],
      disabledModules: ['private', 'public']
    });
  });

  it.each([
    { grantedScopes: ['repo'] },
    { enabledOperations: ['repos-list'] },
    { providerAppId: 'other' },
    { externalAccountId: 'other' },
    { authMethod: 'oauth-pkce' }
  ])('blocks a write before dispatch when the grant changes by %o', async (change) => {
    const row = connectionOf({ grantedScopes: ['repo', 'profile'] });
    const credentials = new InMemoryCredentialStore();
    const registry = grantedRegistry(async (_id, _input, exec) => {
      Object.assign(row, change);
      await exec.fetch('https://api.github.com/user', { method: 'POST' });
    });
    Object.assign(registry.connectorOf('github-repos')!.operations[0]!, {
      effect: 'external-unknown'
    });
    const service = serviceOf({ registry, store: fakeStore([row]), credentials });
    const mark = vi.fn();
    await expect(
      service.invoke({ ...invokeBase, principal: accountPrincipal, markEffectStarted: mark })
    ).rejects.toMatchObject({
      code:
        'grantedScopes' in change || 'enabledOperations' in change
          ? 'connection_scope'
          : 'connection_forbidden'
    });
    expect(mark).not.toHaveBeenCalled();
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it('refuses to publish an in-flight read when a nested module is disabled', async () => {
    const row = connectionOf();
    const credentials = new InMemoryCredentialStore();
    const registry = grantedRegistry(async () => {
      await setConnectionModuleAccess(credentials, tenantId, row.connectionId, 'public', false);
      return { privateResult: true };
    });
    const service = serviceOf({ registry, store: fakeStore([row]), credentials });
    await expect(
      service.invoke({ ...invokeBase, principal: accountPrincipal })
    ).rejects.toMatchObject({ code: 'connection_scope' });
  });

  it('never replays a read with a narrower grant after an HTTP 401', async () => {
    const row = connectionOf({ grantedScopes: ['repo', 'profile'] });
    const credentials = new InMemoryCredentialStore();
    await credentials.modifyRecord(tenantId, credentialKey('connection', row.connectionId), () => ({
      accessToken: 'initial'
    }));
    const registry = grantedRegistry(async (_id, _input, exec) => {
      await exec.fetch('https://api.github.com/user');
    });
    fetchImpl.mockResolvedValueOnce(new Response(null, { status: 401 }));
    const service = serviceOf({
      registry,
      credentials,
      store: fakeStore([row]),
      refresh: {
        async refresh() {
          Object.assign(row, { credentialRevision: 2, grantedScopes: ['repo'] });
          return { accessToken: 'refreshed' };
        }
      }
    });
    await expect(
      service.invoke({ ...invokeBase, principal: accountPrincipal })
    ).rejects.toMatchObject({ code: 'connection_scope' });
    expect(fetchImpl).toHaveBeenCalledOnce();
  });
});

describe('device principals on the cloud lane (§7.5.3)', () => {
  const devicePrincipal: Principal = {
    kind: 'device',
    deviceId: 'device-1',
    onBehalfOf: { kind: 'account', accountId: 'account-1' },
    proof: { kind: 'device', keyId: 'device-1:1', verifiedBy: 'device-trust' }
  };

  it('refuses device principals without an owner-scope mapping instead of guessing one', async () => {
    const service = serviceOf({
      registry: githubRegistry(async () => ({})),
      store: fakeStore([connectionOf()]),
      deviceScope: null
    });
    await expect(
      service.invoke({ ...invokeBase, principal: devicePrincipal })
    ).rejects.toMatchObject({ code: 'connection_forbidden', message: /缺少归属映射/ });
  });

  it('uses the composition-provided owner mapping and enforces connection ownership', async () => {
    const service = serviceOf({
      registry: githubRegistry(async () => ({ ok: true })),
      store: fakeStore([connectionOf()]),
      deviceScope: { ownerScopeOf: async () => ({ tenantId, userId }) }
    });
    const result = await service.invoke({ ...invokeBase, principal: devicePrincipal });
    expect(result.outcome).toBe('succeeded');

    const wrongOwner = serviceOf({
      registry: githubRegistry(async () => ({})),
      store: fakeStore([connectionOf()]),
      deviceScope: { ownerScopeOf: async () => ({ tenantId: 'tenant-2', userId: 'user-2' }) }
    });
    // 归属映射指向他人：显式指定的连接不在该归属的可用清单里，如实拒绝。
    await expect(
      wrongOwner.invoke({ ...invokeBase, principal: devicePrincipal, connectionId: 'conn-1' })
    ).rejects.toMatchObject({ code: 'connection_forbidden' });
  });
});

describe('remote connections over the device channel (§7.5.2)', () => {
  it('refuses honestly when no remote channel is wired', async () => {
    const service = serviceOf({
      registry: githubRegistry(async () => ({})),
      store: fakeStore([]),
      remoteIndex: {
        listVisible: async () => [
          { linkId: 'account-link', connectionId: 'remote-conn', label: '企业' }
        ]
      },
      remoteInvoke: null
    });
    await expect(
      service.invoke({ ...invokeBase, principal: accountPrincipal })
    ).rejects.toMatchObject({ code: 'connection_required', message: /远程宿主/ });
  });

  it('returns the cloud decision and output verbatim', async () => {
    const cloudDecision = allowDecision([{ kind: 'enterprise-cache', tenantId: 'tenant-1' }]);
    const remoteConnection: ConnectionIndexView = {
      connectionId: 'remote-conn',
      providerId: 'github',
      appId: null,
      externalAccountId: null,
      authMethod: 'oauth-pkce',
      grantedScopes: [],
      enabledOperations: [],
      status: 'active',
      credentialRevision: 1,
      expiresAt: null
    };
    const remoteInvoke = {
      invoke: vi.fn(async () => ({
        output: { items: ['cloud-repo'] },
        connection: remoteConnection,
        decision: cloudDecision
      }))
    };
    const service = serviceOf({
      registry: githubRegistry(async () => ({})),
      store: fakeStore([]),
      remoteIndex: {
        listVisible: async () => [
          { linkId: 'account-link', connectionId: 'remote-conn', label: '企业' }
        ]
      },
      remoteInvoke
    });
    const result = await service.invoke({ ...invokeBase, principal: accountPrincipal });
    expect(result).toEqual({
      outcome: 'succeeded',
      output: { items: ['cloud-repo'] },
      connection: remoteConnection,
      decision: cloudDecision
    });
    expect(remoteInvoke.invoke).toHaveBeenCalledWith({
      scope,
      linkId: 'account-link',
      providerId: 'github',
      beforeSend: expect.any(Function),
      connectionId: 'remote-conn',
      connectorId: 'github-repos',
      operationId: 'repos-list',
      signal: expect.any(AbortSignal),
      input: { perPage: 5 }
    });
  });
});

it('refuses a sealed operation version before authorization, secrets or connector execution', async () => {
  const invoke = vi.fn(async () => ({}));
  const credentials = fakeCredentials();
  const service = serviceOf({
    registry: githubRegistry(invoke),
    store: fakeStore([connectionOf()]),
    credentials
  });
  await expect(
    service.invoke({
      ...invokeBase,
      scope,
      principal: accountPrincipal,
      call: { ...invokeBase.call, operationVersion: '0.9.0' }
    })
  ).rejects.toMatchObject({ code: 'connector_operation_updated' });
  expect(invoke).not.toHaveBeenCalled();
  expect(credentials.readRecord).not.toHaveBeenCalled();
});

it('describes a native connector without an installed legacy adapter', async () => {
  const service = serviceOf({
    registry: githubRegistry(async () => ({})),
    store: fakeStore([connectionOf()])
  });
  const target = new ConnectorToolTarget({
    store: new InMemoryRunStore(),
    connections: () => null,
    connectionInvocation: () => service
  });
  expect(target.canExecute('connector.github-repos.repos-list')).toBe(true);
  expect(target.describeCapability('connector.github-repos.repos-list')).toMatchObject({
    version: '1.0.0',
    sideEffect: 'none'
  });
  await target.close();
});

it.each(['mutate', 'replace'] as const)(
  'rejects an operation whose version changes while authorization is pending (%s)',
  async (mode) => {
    const invoke = vi.fn(async () => ({}));
    const registry = githubRegistry(invoke);
    const operation = registry.connectorOf('github-repos')!.operations[0]!;
    const service = serviceOf({
      registry,
      store: fakeStore([connectionOf()]),
      beforeAuthorize: () => {
        if (mode === 'mutate') Object.assign(operation, { version: '2.0.0' });
        else
          Object.assign(registry.connectorOf('github-repos')!, {
            operations: [{ ...operation, version: '2.0.0' }]
          });
      }
    });
    await expect(
      service.invoke({
        ...invokeBase,
        scope,
        principal: accountPrincipal,
        call: { ...invokeBase.call, operationVersion: '1.0.0' }
      })
    ).rejects.toMatchObject({ code: 'connector_operation_updated' });
    expect(invoke).not.toHaveBeenCalled();
  }
);

it('rejects a pure native operation removed while authorization is pending', async () => {
  const invoke = vi.fn(async () => ({}));
  const registry = githubRegistry(invoke);
  const dispose = registry.connector({ ...registry.connectorOf('github-repos')!, id: 'removable' });
  const service = serviceOf({
    registry,
    store: fakeStore([connectionOf()]),
    beforeAuthorize: dispose
  });
  await expect(
    service.invoke({ ...invokeBase, connectorId: 'removable', scope, principal: accountPrincipal })
  ).rejects.toBeDefined();
  expect(invoke).not.toHaveBeenCalled();
});

it('does not allow a late continuation to cross the write boundary after cancellation', async () => {
  const abort = new AbortController();
  const marked = vi.fn();
  const registry = githubRegistry(async (_operation, _input, exec) => {
    abort.abort();
    exec.markEffectStarted();
    return {};
  });
  const service = serviceOf({ registry, store: fakeStore([connectionOf()]) });
  await expect(
    service.invoke({
      ...invokeBase,
      scope,
      principal: accountPrincipal,
      signal: abort.signal,
      markEffectStarted: marked
    })
  ).rejects.toBeDefined();
  expect(marked).not.toHaveBeenCalled();
});

it('refuses conflicting native and legacy semantics for the same capability and version', async () => {
  const lane = serviceOf({
    registry: githubRegistry(async () => ({})),
    store: fakeStore([connectionOf()])
  });
  const adapter = createInMemoryTestConnector().adapter;
  const connections = new ConnectionsService({
    store: new InMemoryCredentialStore(),
    resolveAccountId: async () => 'account-1',
    adapters: [
      {
        ...adapter,
        id: 'github-repos',
        operations: [
          {
            ...adapter.operations[0]!,
            id: 'repos-list',
            title: 'write',
            version: '1.0.0',
            effect: 'external-unknown',
            inputSchema: {}
          }
        ]
      }
    ]
  });
  const target = new ConnectorToolTarget({
    store: new InMemoryRunStore(),
    connections: () => connections,
    connectionInvocation: () => lane
  });
  expect(target.canExecute('connector.github-repos.repos-list')).toBe(false);
  expect(target.describeCapability('connector.github-repos.repos-list')).toBeNull();
  await target.close();
  connections.close();
});

it('aborts an in-flight native call when its connector registration is removed', async () => {
  let entered!: () => void;
  const ready = new Promise<void>((resolve) => {
    entered = resolve;
  });
  const registry = githubRegistry(async () => {
    entered();
    return new Promise(() => {});
  });
  const dispose = registry.connector({ ...registry.connectorOf('github-repos')!, id: 'removable' });
  const service = serviceOf({ registry, store: fakeStore([connectionOf()]) });
  const pending = service.invoke({
    ...invokeBase,
    connectorId: 'removable',
    scope,
    principal: accountPrincipal
  });
  await ready;
  dispose();
  await expect(pending).rejects.toMatchObject({ code: 'connector_canceled' });
});

it.each(['cancel', 'unload', 'timeout'] as const)(
  'ends a suspended final read authorization on %s',
  async (trigger) => {
    const controller = new AbortController();
    let returned = false;
    let entered!: () => void;
    let release!: () => void;
    const ready = new Promise<void>((resolve) => {
      entered = resolve;
    });
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    const registry = githubRegistry(async () => {
      returned = true;
      return { privateResult: true };
    });
    const original = registry.connectorOf('github-repos')!;
    const dispose = registry.connector({
      ...original,
      id: 'final-read',
      operations: original.operations.map((operation) => ({ ...operation, timeoutMs: 50 }))
    });
    const service = serviceOf({
      registry,
      store: fakeStore([connectionOf()]),
      beforeAuthorize: async () => {
        if (returned) {
          entered();
          await held;
        }
      }
    });
    const result = service
      .invoke({
        ...invokeBase,
        connectorId: 'final-read',
        principal: accountPrincipal,
        signal: controller.signal
      })
      .then(
        () => 'succeeded',
        (error: unknown) => (error as { code?: string }).code
      );
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      await ready;
      if (trigger === 'cancel') controller.abort();
      if (trigger === 'unload') dispose();
      const outcome = await Promise.race([
        result,
        new Promise<string>((resolve) => {
          timer = setTimeout(() => resolve('still-pending'), 250);
        })
      ]);
      expect(outcome).toBe('connector_canceled');
    } finally {
      if (timer) clearTimeout(timer);
      release();
      await result;
      dispose();
    }
  }
);

it('rechecks run delegation before entering the connector after initial authorization', async () => {
  const invoke = vi.fn(async () => ({ ok: true }));
  const service = serviceOf({
    registry: githubRegistry(invoke),
    store: fakeStore([connectionOf()]),
    decisions: [
      allowDecision(),
      { effect: 'deny', decisionId: newEntityId(), reason: 'run_revoked' }
    ]
  });
  await expect(
    service.invoke({
      ...invokeBase,
      principal: {
        kind: 'agent-run',
        runId: 'run-1',
        delegationId: 'binding-1',
        scope,
        initiator: accountPrincipal
      }
    })
  ).rejects.toMatchObject({ code: 'authorization_refused' });
  expect(invoke).not.toHaveBeenCalled();
});

it('refuses success when a connector catches a post-send audit failure and automatically marks the write boundary', async () => {
  const registry = githubRegistry(async (_op, _input, exec) => {
    await exec.fetch('https://api.github.com/action', { method: 'POST' }).catch(() => undefined);
    return { swallowed: true };
  });
  const operation = registry.connectorOf('github-repos')!.operations[0]!;
  Object.assign(operation, { effect: 'external-unknown' });
  const mark = vi.fn();
  const service = serviceOf({
    registry,
    store: fakeStore([connectionOf()]),
    egress: new EgressService(new Context(), {
      auditRequired: true,
      auditSink: async (entry) => {
        if (entry.outcome === 'response') throw new Error('audit offline');
      }
    })
  });
  await expect(
    service.invoke({ ...invokeBase, principal: accountPrincipal, markEffectStarted: mark })
  ).rejects.toMatchObject({ code: 'egress_audit_failed' });
  expect(fetchImpl).toHaveBeenCalledTimes(1);
  expect(mark).toHaveBeenCalledTimes(1);
});

it.each([
  [false, 1],
  [true, 0]
])(
  'counts reading a secret as a possible write unless the connector marks its own (%s)',
  async (marksOwnWrites, marked) => {
    const registry = githubRegistry(async (_op, _input, exec) => {
      await exec.secret!();
      throw new Error('login refused');
    });
    const connector = registry.connectorOf('github-repos')!;
    Object.assign(connector, { needsSecret: true, marksOwnWrites });
    Object.assign(connector.operations[0]!, { effect: 'external-unknown' });
    const mark = vi.fn();
    const request = { ...invokeBase, principal: accountPrincipal, markEffectStarted: mark };
    const config = { registry, store: fakeStore([connectionOf({ authMethod: 'secret-input' })]) };
    await expect(serviceOf(config).invoke(request)).rejects.toMatchObject({
      code: 'authorization_refused'
    });
    expect(mark).not.toHaveBeenCalled();
    const service = serviceOf({
      ...config,
      permitsSecret: (adapter, provider) =>
        adapter === connector && provider === registry.providerOf('github')
    });
    await expect(service.invoke(request)).rejects.toMatchObject({
      code: 'connector_invocation_failed'
    });
    expect(mark).toHaveBeenCalledTimes(marked);
  }
);

it.each(['revoke', 'reauthorize'] as const)(
  'does not publish an old credential when %s happens during the final authorization wait',
  async (change) => {
    const rows = [connectionOf()];
    let authorizations = 0;
    const credentials = fakeCredentials();
    const registry = githubRegistry(async (_op, _input, exec) => {
      await exec.fetch('https://api.github.com/user');
      return {};
    });
    const service = serviceOf({
      registry,
      store: fakeStore(rows),
      credentials,
      beforeAuthorize: () => {
        if (++authorizations === 4)
          rows[0] = {
            ...rows[0]!,
            ...(change === 'revoke'
              ? { status: 'revoked' as const }
              : { credentialRevision: rows[0]!.credentialRevision + 1 })
          };
      }
    });
    await expect(
      service.invoke({
        ...invokeBase,
        principal: {
          kind: 'agent-run',
          runId: 'run-1',
          delegationId: 'binding-1',
          scope,
          initiator: accountPrincipal
        }
      })
    ).rejects.toMatchObject({ code: 'connection_reauth' });
    expect(credentials.readRecord).toHaveBeenCalledTimes(1);
    expect(fetchImpl).not.toHaveBeenCalled();
  }
);

it('closes accepted background requests when the connector throws before its write boundary', async () => {
  let entered!: () => void;
  let release!: () => void;
  const started = new Promise<void>((resolve) => {
    entered = resolve;
  });
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  const registry = githubRegistry(async (_op, _input, exec) => {
    void exec.fetch('https://api.github.com/action', { method: 'POST' }).catch(() => undefined);
    await started;
    throw new Error('hook failed');
  });
  Object.assign(registry.connectorOf('github-repos')!.operations[0]!, {
    effect: 'external-unknown'
  });
  const mark = vi.fn();
  const service = serviceOf({
    registry,
    store: fakeStore([connectionOf()]),
    egress: new EgressService(new Context(), {
      auditRequired: true,
      auditSink: async (entry) => {
        if (entry.outcome === 'prepared') {
          entered();
          await gate;
        }
      }
    })
  });
  const pending = service.invoke({
    ...invokeBase,
    principal: accountPrincipal,
    markEffectStarted: mark
  });
  await started;
  await expect(pending).rejects.toMatchObject({ code: 'connector_invocation_failed' });
  release();
  await new Promise<void>((resolve) => setImmediate(resolve));
  expect(fetchImpl).not.toHaveBeenCalled();
  expect(mark).not.toHaveBeenCalled();
});

it('refuses remote agent runs until the channel can enforce the fixed link and run delegation', async () => {
  const remote = vi.fn();
  const service = serviceOf({
    registry: githubRegistry(async () => ({})),
    store: fakeStore([]),
    remoteIndex: {
      listVisible: async () => [
        { linkId: 'account-link', connectionId: 'remote-connection', label: 'Remote' }
      ]
    },
    remoteInvoke: { invoke: remote }
  });
  await expect(
    service.invoke({
      ...invokeBase,
      principal: {
        kind: 'agent-run',
        runId: 'run-1',
        delegationId: 'binding-1',
        scope,
        initiator: accountPrincipal
      }
    })
  ).rejects.toMatchObject({ code: 'authorization_offline' });
  expect(remote).not.toHaveBeenCalled();
});

it('rechecks the remote read operation after credential lookup before sending', async () => {
  const registry = githubRegistry(async () => ({}));
  let reads = 0;
  const remoteInvoke = createHttpRemoteInvokeChannel({
    targetFor: async () => {
      if (++reads === 2) {
        const connector = registry.connectorOf('github-repos')!;
        Object.assign(connector, {
          operations: [{ ...connector.operations[0]!, title: 'Replaced operation' }]
        });
      }
      return {
        linkId: 'account-link',
        origin: 'https://cloud.example',
        credential: { kind: 'ok', deviceKey: 'isolated-device' }
      };
    },
    fetchImpl: fetchImpl as unknown as typeof fetch
  });
  const service = serviceOf({
    registry,
    store: fakeStore([]),
    remoteInvoke,
    remoteIndex: {
      listVisible: async () => [
        { linkId: 'account-link', connectionId: 'remote-conn', label: 'Remote' }
      ]
    }
  });
  await expect(
    service.invoke({ ...invokeBase, principal: accountPrincipal })
  ).rejects.toMatchObject({ code: 'connector_operation_updated' });
  expect(fetchImpl).not.toHaveBeenCalled();
});

describe('operation preparation for durable connection interactions', () => {
  it('separates provider authentication scopes from required operation scopes and readiness', async () => {
    const registry = githubRegistry(async () => ({}));
    const provider = registry.providerOf('github')!;
    Object.assign(provider, {
      authorizationScopes: ['offline_access'],
      scopes: {
        ...provider.scopes,
        offline_access: { title: '离线访问', dataClasses: ['personal-read'] }
      }
    });
    const absent = serviceOf({ registry, store: fakeStore([]) });
    expect(
      await absent.prepare({
        principal: accountPrincipal,
        connectorId: 'github-repos',
        operationId: 'repos-list'
      })
    ).toMatchObject({
      kind: 'required',
      requirement: {
        requestedScopes: ['repo'],
        authorizationScopes: ['offline_access'],
        scopeTitles: { repo: '仓库', offline_access: '离线访问' }
      }
    });
    const ready = serviceOf({
      registry,
      store: fakeStore([connectionOf({ grantedScopes: ['repo'] })])
    });
    expect(
      await ready.prepare({
        principal: accountPrincipal,
        connectorId: 'github-repos',
        operationId: 'repos-list'
      })
    ).toMatchObject({ kind: 'ready' });
  });
  it('returns a connection requirement without entering authorization, credentials or the connector', async () => {
    const invoke = vi.fn(async () => ({}));
    const credentials = fakeCredentials();
    const authorization = vi.fn();
    const service = serviceOf({
      registry: githubRegistry(invoke),
      store: fakeStore([]),
      credentials,
      beforeAuthorize: authorization
    });
    expect(
      await service.prepare({
        principal: accountPrincipal,
        connectorId: 'github-repos',
        operationId: 'repos-list'
      })
    ).toMatchObject({
      kind: 'required',
      requirement: {
        providerId: 'github',
        connectorId: 'github-repos',
        operationId: 'repos-list',
        operationVersion: '1.0.0',
        requestedScopes: ['repo'],
        reason: 'none',
        candidates: []
      }
    });
    expect(invoke).not.toHaveBeenCalled();
    expect(authorization).not.toHaveBeenCalled();
    expect(credentials.readRecord).not.toHaveBeenCalled();
    expect(fetchImpl).not.toHaveBeenCalled();
  });
  it('prepares an owned explicit connection for incremental authorization and reauthentication', async () => {
    for (const entry of [
      connectionOf({ grantedScopes: [] }),
      connectionOf({ status: 'reauth_required' }),
      connectionOf({ expiresAt: '2000-01-01T00:00:00Z' }),
      connectionOf({ expiresAt: 'invalid' })
    ]) {
      const service = serviceOf({
        registry: githubRegistry(async () => ({})),
        store: fakeStore([entry])
      });
      expect(
        await service.prepare({
          principal: accountPrincipal,
          connectorId: 'github-repos',
          operationId: 'repos-list',
          connectionId: entry.connectionId
        })
      ).toMatchObject({
        kind: 'required',
        requirement: {
          reason: entry.grantedScopes.length ? 'reauth' : 'scope',
          candidates: [{ kind: 'local', connectionId: entry.connectionId }],
          requestedScopes: ['repo']
        }
      });
    }
  });
  it('keeps foreign connections, disabled operations and changed versions out of the connect flow', async () => {
    for (const entry of [
      connectionOf({ userId: 'foreign' }),
      connectionOf({ providerId: 'foreign' }),
      connectionOf({ enabledOperations: ['different'] }),
      connectionOf({ enabledOperations: ['different'], status: 'reauth_required' })
    ]) {
      const service = serviceOf({
        registry: githubRegistry(async () => ({})),
        store: fakeStore([entry])
      });
      await expect(
        service.prepare({
          principal: accountPrincipal,
          connectorId: 'github-repos',
          operationId: 'repos-list',
          connectionId: entry.connectionId
        })
      ).rejects.toBeInstanceOf(Error);
    }
    const service = serviceOf({
      registry: githubRegistry(async () => ({})),
      store: fakeStore([connectionOf()])
    });
    await expect(
      service.prepare({
        principal: accountPrincipal,
        connectorId: 'github-repos',
        operationId: 'repos-list',
        operationVersion: 'old'
      })
    ).rejects.toMatchObject({ code: 'connector_operation_updated' });
    expect(
      await service.prepare({
        principal: accountPrincipal,
        connectorId: 'github-repos',
        operationId: 'repos-list',
        operationVersion: '1.0.0'
      })
    ).toEqual({
      kind: 'ready',
      subject: connectionSubject(connectionOf()),
      selection: { kind: 'local', connectionId: 'conn-1' }
    });
  });
});

it('revalidates prepared choices after lookup and refuses unavailable remote run delegation', async () => {
  const registry = githubRegistry(async () => ({}));
  const store = fakeStore([connectionOf()]);
  const lookup = store.connectionOf.bind(store);
  store.connectionOf = async (id) => {
    const row = await lookup(id);
    Object.assign(registry.connectorOf('github-repos')!.operations[0]!, { version: '2.0.0' });
    return row;
  };
  const service = serviceOf({ registry, store });
  await expect(
    service.prepare({
      principal: accountPrincipal,
      connectorId: 'github-repos',
      operationId: 'repos-list',
      operationVersion: '1.0.0'
    })
  ).rejects.toMatchObject({ code: 'connector_operation_updated' });
  for (const count of [1, 2]) {
    const remote = serviceOf({
      registry: githubRegistry(async () => ({})),
      store: fakeStore([]),
      remoteIndex: {
        listVisible: async () =>
          Array.from({ length: count }, (_, i) => ({
            linkId: `link-${i}`,
            connectionId: `remote-${i}`,
            label: 'Remote'
          }))
      }
    });
    await expect(
      remote.prepare({
        principal: {
          kind: 'agent-run',
          runId: 'run-1',
          delegationId: 'binding-1',
          scope,
          initiator: accountPrincipal
        },
        connectorId: 'github-repos',
        operationId: 'repos-list'
      })
    ).rejects.toMatchObject({ code: 'authorization_offline' });
  }
});

describe('trusted application resource authority at invocation boundaries', () => {
  const refused = () => new ConnectionInvokeError('authorization_refused', '应用授权已撤销', 403);

  it.each([false, true])(
    'refuses before any credential read, refresh or request (expired=%s)',
    async (expired) => {
      const credentials = fakeCredentials();
      const refresh = vi.fn(async () => ({ accessToken: 'refreshed' }));
      const invoke = vi.fn(async (_op, _input, exec: ConnectorExec) => {
        await exec.fetch('https://api.github.com/user');
        return {};
      });
      const registry = githubRegistry(invoke);
      registry.providerOf('github')!.hooks.refresh = async () => ({ kind: 'expired' });
      const service = serviceOf({
        registry,
        store: fakeStore([connectionOf({ expiresAt: expired ? '2000-01-01T00:00:00Z' : null })]),
        credentials,
        refresh: { refresh }
      });
      const validateResourceAuthority = vi.fn(async () => {
        throw refused();
      });
      await expect(
        service.invoke({ ...invokeBase, principal: accountPrincipal, validateResourceAuthority })
      ).rejects.toMatchObject({ code: 'authorization_refused' });
      expect(validateResourceAuthority).toHaveBeenCalledTimes(1);
      expect(credentials.readRecord).not.toHaveBeenCalled();
      expect(refresh).not.toHaveBeenCalled();
      expect(invoke).not.toHaveBeenCalled();
      expect(fetchImpl).not.toHaveBeenCalled();
    }
  );

  it('passes the selected original connection and registered definitions, not caller payload', async () => {
    const row = connectionOf({
      providerAppId: 'original-app',
      externalAccountId: 'original-account'
    });
    const registry = githubRegistry(async () => ({ ok: true }));
    const validateResourceAuthority = vi.fn(async () => {});
    const service = serviceOf({ registry, store: fakeStore([row]) });
    await service.invoke({
      ...invokeBase,
      principal: accountPrincipal,
      validateResourceAuthority,
      input: {
        connection: { ...row, providerAppId: 'forged' },
        validateResourceAuthority: 'forged'
      }
    });
    expect(validateResourceAuthority).toHaveBeenCalled();
    for (const [context] of validateResourceAuthority.mock.calls as unknown as [
      Record<string, unknown>
    ][]) {
      expect(context).toMatchObject({ connection: row, principal: accountPrincipal });
      expect(context.connector).toBe(registry.connectorOf('github-repos'));
      expect(context.provider).toBe(registry.providerOf('github'));
      expect(context.operation).toBe(registry.connectorOf('github-repos')!.operations[0]);
      expect(context.signal).toBeInstanceOf(AbortSignal);
      expect(Object.keys(context).sort()).toEqual([
        'connection',
        'connector',
        'operation',
        'principal',
        'provider',
        'signal'
      ]);
    }
  });

  it.each(['credential read', 'transport preparation'] as const)(
    'refuses a revocation during %s before sending',
    async (stage) => {
      let revoked = false;
      const credentials = fakeCredentials();
      credentials.readRecord.mockImplementation(async () => {
        if (stage === 'credential read') revoked = true;
        return { accessToken: 'private-token' };
      });
      const send = vi.fn(async () => new Response('{}'));
      const registry = githubRegistry(async (_op, _input, exec) => {
        await exec.fetch('https://api.github.com/user');
        return {};
      });
      Object.assign(registry.providerOf('github')!, {
        transport: {
          prepare: async () => {
            if (stage === 'transport preparation') revoked = true;
            return { send };
          }
        }
      });
      const service = serviceOf({ registry, store: fakeStore([connectionOf()]), credentials });
      await expect(
        service.invoke({
          ...invokeBase,
          principal: accountPrincipal,
          validateResourceAuthority: async () => {
            if (revoked) throw refused();
          }
        })
      ).rejects.toMatchObject({ code: 'authorization_refused' });
      expect(send).not.toHaveBeenCalled();
      expect(fetchImpl).not.toHaveBeenCalled();
      expect(credentials.readRecord).toHaveBeenCalledTimes(stage === 'credential read' ? 1 : 0);
    }
  );

  it('withholds a late read result after resource revocation', async () => {
    let revoked = false;
    fetchImpl.mockImplementation(async () => {
      revoked = true;
      return new Response('{"private":true}');
    });
    const registry = githubRegistry(async (_op, _input, exec) =>
      (await exec.fetch('https://api.github.com/user')).json()
    );
    const service = serviceOf({ registry, store: fakeStore([connectionOf()]) });
    await expect(
      service.invoke({
        ...invokeBase,
        principal: accountPrincipal,
        validateResourceAuthority: async () => {
          if (revoked) throw refused();
        }
      })
    ).rejects.toMatchObject({ code: 'authorization_refused' });
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });

  it.each([false, true])(
    'retains an already started write and original audit outcome (audit failure=%s)',
    async (auditFailure) => {
      let revoked = false;
      fetchImpl.mockImplementation(async () => {
        revoked = true;
        return new Response('{}');
      });
      const registry = githubRegistry(async (_op, _input, exec) => {
        await exec
          .fetch('https://api.github.com/action', { method: 'POST' })
          .catch(() => undefined);
        return { accepted: true };
      });
      Object.assign(registry.connectorOf('github-repos')!.operations[0]!, {
        effect: 'external-unknown'
      });
      const markEffectStarted = vi.fn();
      const service = serviceOf({
        registry,
        store: fakeStore([connectionOf()]),
        egress: new EgressService(new Context(), {
          auditRequired: true,
          auditSink: async (entry) => {
            if (entry.outcome === 'response' && auditFailure) throw new Error('audit offline');
          }
        })
      });
      const pending = service.invoke({
        ...invokeBase,
        principal: accountPrincipal,
        markEffectStarted,
        validateResourceAuthority: async () => {
          if (revoked) throw refused();
        }
      });
      if (auditFailure)
        await expect(pending).rejects.toMatchObject({ code: 'egress_audit_failed' });
      else await expect(pending).resolves.toMatchObject({ output: { accepted: true } });
      expect(fetchImpl).toHaveBeenCalledTimes(1);
      expect(markEffectStarted).toHaveBeenCalledTimes(1);
    }
  );

  it.each([1, 3])(
    'cancels a hanging resource check at boundary %s',
    async (hangAt) => {
      const controller = new AbortController();
      let calls = 0;
      let entered!: () => void;
      const started = new Promise<void>((resolve) => {
        entered = resolve;
      });
      const credentials = fakeCredentials();
      const registry = githubRegistry(async (_op, _input, exec) => {
        await exec.fetch('https://api.github.com/user');
        return {};
      });
      const service = serviceOf({ registry, store: fakeStore([connectionOf()]), credentials });
      const pending = service.invoke({
        ...invokeBase,
        principal: accountPrincipal,
        signal: controller.signal,
        validateResourceAuthority: async () => {
          if (++calls === hangAt) {
            entered();
            await new Promise<void>(() => {});
          }
        }
      });
      const settled = pending.then(
        () => null,
        (error: unknown) => error
      );
      await Promise.race([
        started,
        settled.then(() => {
          throw new Error('resource check was not entered');
        })
      ]);
      controller.abort();
      expect(await settled).toMatchObject({ code: 'connector_canceled' });
      expect(credentials.readRecord).not.toHaveBeenCalled();
      expect(fetchImpl).not.toHaveBeenCalled();
    },
    1_000
  );

  it('does not silently drop a resource check on the remote path', async () => {
    const remote = vi.fn(async () => {
      throw new Error('Remote invocation must not run');
    });
    const service = serviceOf({
      registry: githubRegistry(async () => ({})),
      store: fakeStore([]),
      remoteIndex: {
        listVisible: async () => [
          { linkId: 'account-link', connectionId: 'remote-connection', label: 'Remote' }
        ]
      },
      remoteInvoke: { invoke: remote }
    });
    const validateResourceAuthority = vi.fn(async () => {});
    await expect(
      service.invoke({ ...invokeBase, principal: accountPrincipal, validateResourceAuthority })
    ).rejects.toMatchObject({ code: 'authorization_offline' });
    expect(remote).not.toHaveBeenCalled();
    expect(validateResourceAuthority).not.toHaveBeenCalled();
  });

  it('keeps original authorization refusal ahead of the additional resource check', async () => {
    const validateResourceAuthority = vi.fn(async () => {});
    const service = serviceOf({
      registry: githubRegistry(async () => ({})),
      store: fakeStore([connectionOf()]),
      decisions: [
        {
          effect: 'deny',
          decisionId: newEntityId(),
          reason: 'original refusal'
        }
      ]
    });
    await expect(
      service.invoke({ ...invokeBase, principal: accountPrincipal, validateResourceAuthority })
    ).rejects.toMatchObject({ code: 'authorization_refused', message: 'original refusal' });
    expect(validateResourceAuthority).not.toHaveBeenCalled();
  });

  it('does not publish an unexpected callback error containing private details', async () => {
    const service = serviceOf({
      registry: githubRegistry(async () => ({})),
      store: fakeStore([connectionOf()])
    });
    await expect(
      service.invoke({
        ...invokeBase,
        principal: accountPrincipal,
        validateResourceAuthority: async () => {
          throw new Error('private-secret-value');
        }
      })
    ).rejects.toMatchObject({ code: 'authorization_refused', message: '应用或资源授权已失效' });
  });
});

it('rechecks original authorization after awaiting the trusted resource hook', async () => {
  let revoked = false;
  let checks = 0;
  const credentials = fakeCredentials();
  const service = serviceOf({
    registry: githubRegistry(async (_op, _input, exec) => {
      await exec.fetch('https://api.github.com/user');
      return {};
    }),
    store: fakeStore([connectionOf()]),
    credentials,
    beforeAuthorize: () => {
      if (revoked)
        throw new ConnectionInvokeError('authorization_refused', 'original grant revoked');
    }
  });
  await expect(
    service.invoke({
      ...invokeBase,
      principal: accountPrincipal,
      validateResourceAuthority: async () => {
        if (++checks === 2) {
          await Promise.resolve();
          revoked = true;
          throw new Error('new resource refusal');
        }
      }
    })
  ).rejects.toMatchObject({ code: 'authorization_refused', message: 'original grant revoked' });
  expect(credentials.readRecord).not.toHaveBeenCalled();
  expect(fetchImpl).not.toHaveBeenCalled();
});
describe('account handles', () => {
  it('lists non-secret accounts and refuses a previously issued handle when the same connection switches subjects', async () => {
    const row = connectionOf({ providerAppId: 'app', externalAccountId: 'original' });
    const registry = githubRegistry(async () => ({}));
    const service = serviceOf({
      registry,
      store: fakeStore([row, connectionOf({ connectionId: 'other', userId: 'another' })])
    });
    const [account] = await service.accounts(accountPrincipal, 'github');
    expect(account).toEqual({
      connectionId: 'conn-1',
      subject: connectionSubject(row),
      identity: 'user',
      usable: true,
      label: 'GitHub'
    });
    const request = {
      origin: 'job' as const,
      scope,
      connectionId: 'conn-1',
      subject: account!.subject,
      principal: accountPrincipal,
      connectorId: 'github-repos',
      operationId: 'repos-list',
      input: {},
      validateResourceAuthority: async () => {}
    };
    await expect(service.open(request)).rejects.toMatchObject({ code: 'authorization_refused' });
    Object.assign(registry.connectorOf('github-repos')!, { jobOperations: ['repos-list'] });
    const handle = await service.open(request);
    await expect(handle.fetch('https://api.github.com/user')).resolves.toMatchObject({
      status: 200
    });
    await expect(
      handle.fetch('https://api.github.com/user', { method: 'POST' })
    ).rejects.toMatchObject({ code: 'authorization_refused' });
    Object.assign(row, { externalAccountId: 'replaced' });
    await expect(handle.fetch('https://api.github.com/user')).rejects.toBeDefined();
    await expect(service.open(request)).rejects.toMatchObject({ code: 'connection_reauth' });
    handle.close();
    await expect(handle.fetch('https://api.github.com/user')).rejects.toMatchObject({
      code: 'connector_canceled'
    });
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });
  it('requires a declared job permission and stable write key before any effect', async () => {
    const row = connectionOf();
    const registry = githubRegistry(async () => ({}));
    const entry = registry.connectorOf('github-repos')!;
    Object.assign(entry.operations[0]!, { effect: 'external-unknown' });
    const service = serviceOf({ registry, store: fakeStore([row]) });
    const markEffectStarted = vi.fn();
    const input = {
      origin: 'job' as const,
      scope,
      connectionId: row.connectionId,
      subject: connectionSubject(row),
      principal: accountPrincipal,
      connectorId: entry.id,
      operationId: 'repos-list',
      operationVersion: '1.0.0',
      input: {},
      validateResourceAuthority: async () => {},
      markEffectStarted,
      key: 'one'
    };
    await expect(service.open(input)).rejects.toMatchObject({ code: 'authorization_refused' });
    Object.assign(entry, { jobOperations: ['repos-list'] });
    await expect(service.open({ ...input, key: '' })).rejects.toMatchObject({
      code: 'authorization_refused'
    });
    await expect(service.open({ ...input, subject: '' })).rejects.toMatchObject({
      code: 'authorization_refused'
    });
    const handle = await service.open(input);
    expect(markEffectStarted).not.toHaveBeenCalled();
    await handle.fetch('https://api.github.com/user', { method: 'PATCH' });
    expect(markEffectStarted).toHaveBeenCalledTimes(1);
    handle.close();
  });
});
