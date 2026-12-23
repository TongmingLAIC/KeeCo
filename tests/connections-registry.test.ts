import { describe, expect, it, vi } from 'vitest';
import type { HostFacts } from '@keeco/contracts';
import {
  adaptLegacyConnector,
  ConnectorRegistry,
  ConnectorRegistryError,
  createCliAuthMethod,
  hostRequirementDenial,
  personalAppClientTypesOn,
  providerCatalog,
  type AuthMethodDefinition,
  type AuthorizedFetch,
  type ConnectorDefinition,
  type ConnectorRefreshResult,
  type ProviderDefinition
} from '@keeco/connections';

const host: HostFacts = {
  profile: 'desktop',
  platform: 'darwin',
  arch: 'arm64',
  publicIngress: false,
  loopbackCallback: true,
  keystore: 'keychain',
  clis: {}
};

function providerOf(overrides: Partial<ProviderDefinition> = {}): ProviderDefinition {
  return {
    id: 'github',
    title: 'GitHub',
    appTypes: ['product'],
    clientTypes: ['public'],
    authMethods: ['device-code'],
    scopes: { repo: { title: '仓库', dataClasses: [] } },
    endpoints: { origins: ['https://api.github.com'] },
    hooks: {},
    ...overrides
  };
}

function connectorOf(overrides: Partial<ConnectorDefinition> = {}): ConnectorDefinition {
  return {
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
        dataClasses: [],
        resourceType: 'github.repository',
        inputSchema: {},
        timeoutMs: 15_000
      }
    ],
    invoke: async () => ({}),
    ...overrides
  };
}

const authMethod: AuthMethodDefinition = {
  id: 'device-code',
  available: () => true,
  begin: async () => ({ kind: 'waiting' }),
  continue: async () => ({ kind: 'waiting' })
};

describe('ConnectorRegistry registration semantics (§4.3, §2.3)', () => {
  it('registers and looks up providers, connectors, and auth methods', () => {
    const registry = new ConnectorRegistry();
    registry.provider(providerOf());
    registry.connector(connectorOf());
    registry.authMethod(authMethod);
    expect(registry.providerOf('github')?.title).toBe('GitHub');
    expect(registry.connectorOf('github-repos')?.provider).toBe('github');
    expect(registry.authMethodOf('device-code')?.id).toBe('device-code');
    expect(registry.connectorsOfProvider('github')).toHaveLength(1);
    expect(registry.providerOf('missing')).toBeNull();
    expect(registry.connectorsOfProvider('missing')).toEqual([]);
  });

  it('rejects duplicate ids so a second plugin cannot shadow an earlier entry', () => {
    const registry = new ConnectorRegistry();
    registry.provider(providerOf());
    registry.connector(connectorOf());
    registry.authMethod(authMethod);
    expect(() => registry.provider(providerOf())).toThrow(ConnectorRegistryError);
    expect(() => registry.connector(connectorOf())).toThrow(ConnectorRegistryError);
    expect(() => registry.authMethod(authMethod)).toThrow(ConnectorRegistryError);
    try {
      registry.provider(providerOf());
      expect.unreachable();
    } catch (error) {
      expect((error as ConnectorRegistryError).code).toBe('connector_registry_conflict');
    }
  });

  it('rejects malformed definitions and non-URL origins before storing anything', () => {
    const registry = new ConnectorRegistry();
    expect(() => registry.provider({} as unknown as ProviderDefinition)).toThrow(
      ConnectorRegistryError
    );
    expect(() => registry.provider(providerOf({ endpoints: { origins: ['not a url'] } }))).toThrow(
      /non-URL origin/
    );
    expect(() =>
      registry.connector({ id: 'Upper', provider: 'github' } as unknown as ConnectorDefinition)
    ).toThrow(ConnectorRegistryError);
    expect(() =>
      registry.connector(
        connectorOf({
          operations: [
            {
              id: 'a.b',
              title: 'x',
              version: '1',
              effect: 'none',
              requiredScopes: [],
              dataClasses: [],
              resourceType: 'r',
              inputSchema: {},
              timeoutMs: 1
            },
            {
              id: 'a.b',
              title: 'x',
              version: '1',
              effect: 'none',
              requiredScopes: [],
              dataClasses: [],
              resourceType: 'r',
              inputSchema: {},
              timeoutMs: 1
            }
          ]
        })
      )
    ).toThrow(/unique lowercase identifiers/);
    expect(registry.providersAll()).toEqual([]);
    expect(registry.connectorsAll()).toEqual([]);
  });

  it('dispose tokens withdraw entries, and stale tokens cannot remove newer registrations', () => {
    const registry = new ConnectorRegistry();
    const withdrawFirst = registry.provider(providerOf());
    withdrawFirst();
    expect(registry.providerOf('github')).toBeNull();
    // 同 id 重新注册成功；旧撤销令牌不再有效。
    const withdrawSecond = registry.provider(providerOf({ title: 'GitHub 2' }));
    withdrawFirst();
    expect(registry.providerOf('github')?.title).toBe('GitHub 2');
    withdrawSecond();
    expect(registry.providerOf('github')).toBeNull();
  });
});

describe('host requirement denials (§9)', () => {
  it('keeps entries mounted and explains why this host cannot run them', () => {
    expect(hostRequirementDenial(undefined, host)).toBeNull();
    expect(hostRequirementDenial({ platform: ['win32'] }, host)).toMatch(/平台不可用/);
    expect(hostRequirementDenial({ platform: ['darwin'] }, host)).toBeNull();
    expect(hostRequirementDenial({ arch: ['x64'] }, host)).toMatch(/架构不可用/);
    expect(hostRequirementDenial({ cli: { name: 'gh', versionRange: '*' } }, host)).toMatch(
      /未安装所需的命令行工具/
    );
    const withCli: HostFacts = {
      ...host,
      clis: { gh: { version: '2.0.0', sha256: 'ab'.repeat(32) } }
    };
    expect(hostRequirementDenial({ cli: { name: 'gh', versionRange: '*' } }, withCli)).toBeNull();
    const method = createCliAuthMethod();
    const provider = providerOf({ authMethods: ['cli'], hooks: { cliCommand: 'gh' } });
    expect(method.available(provider, null, host)).toBe(false);
    expect(method.available({ ...provider, hooks: {} }, null, withCli)).toBe(false);
    expect(method.available(provider, null, withCli)).toBe(true);
  });
  it('binds each CLI authorization to its own provider and original command', async () => {
    const method = createCliAuthMethod();
    const provider = providerOf({ authMethods: ['cli'], hooks: { cliCommand: 'gh' } });
    const attempt = {
      id: 'attempt',
      provider,
      app: null,
      signal: new AbortController().signal,
      requestedScopes: ['repo'],
      fetch: Object.assign(
        async () => {
          throw Error('Unexpected CLI fetch');
        },
        { boundOrigins: [] }
      ),
      putSecret: vi.fn(async () => {}),
      getSecret: vi.fn(async () => ({ subject: 'account' }))
    };
    const step = await method.begin(attempt);
    expect(step).toMatchObject({ kind: 'run-cli', command: 'gh' });
    const replacement = { ...provider, hooks: { cliCommand: 'replacement' } };
    await expect(
      method.continue({ ...attempt, step, provider: replacement }, { kind: 'cli-completed' })
    ).rejects.toMatchObject({ code: 'cli_changed' });
    expect(attempt.getSecret).not.toHaveBeenCalled();
    await expect(
      method.continue({ ...attempt, step }, { kind: 'cli-completed' })
    ).resolves.toMatchObject({ kind: 'completed' });
    await expect(method.begin({ ...attempt, provider: replacement })).resolves.toMatchObject({
      command: 'replacement'
    });
  });
});

describe('provider catalog view (§4.4)', () => {
  it('projects explicit per-method scope overrides including an empty override', () => {
    const registry = new ConnectorRegistry();
    registry.provider(
      providerOf({
        authorizationScopes: ['offline_access'],
        ...{
          authorizationScopesByMethod: {
            'device-code': [],
            'client-credentials': ['tenant:tenant:readonly']
          }
        }
      })
    );
    expect(providerCatalog(registry, host)[0]!.manifest).toMatchObject({
      authorizationScopes: ['offline_access'],
      authorizationScopesByMethod: {
        'device-code': [],
        'client-credentials': ['tenant:tenant:readonly']
      }
    });
  });

  it('reports availability honestly: per-connector reasons, no hidden connectors', () => {
    const registry = new ConnectorRegistry();
    registry.provider(providerOf());
    registry.connector(connectorOf({ hostRequirements: { platform: ['win32'] } }));
    registry.authMethod(authMethod);
    const entry = providerCatalog(registry, host)[0]!;
    expect(entry.providerId).toBe('github');
    expect(entry.available).toBe(false);
    expect(entry.connectors[0]!.available).toBe(false);
    expect(entry.connectors[0]!.reason).toMatch(/平台不可用/);
    expect(entry.authMethods).toEqual([{ id: 'device-code', available: true }]);
  });

  it('marks providers without connectors unavailable instead of hiding them', () => {
    const registry = new ConnectorRegistry();
    registry.provider(providerOf());
    const entry = providerCatalog(registry, host)[0]!;
    expect(entry.available).toBe(false);
    expect(entry.reason).toBe('该提供方没有已注册的连接器');
  });

  it('marks auth methods unavailable when no definition is registered or the host refuses', () => {
    const registry = new ConnectorRegistry();
    registry.provider(providerOf({ authMethods: ['device-code', 'cli'] }));
    registry.connector(connectorOf());
    registry.authMethod({
      ...authMethod,
      available: (_provider, _app, facts) => facts.platform === 'darwin'
    });
    const entry = providerCatalog(registry, { ...host, platform: 'linux' })[0]!;
    const byId = Object.fromEntries(
      entry.authMethods.map((method) => [method.id, method.available])
    );
    expect(byId['device-code']).toBe(false);
    expect(byId['cli']).toBe(false);
    const darwinEntry = providerCatalog(registry, host)[0]!;
    expect(
      Object.fromEntries(darwinEntry.authMethods.map((method) => [method.id, method.available]))[
        'device-code'
      ]
    ).toBe(true);
  });

  it('admits confidential personal apps only with an explicit trusted desktop storage capability', () => {
    const provider = providerOf({
      appTypes: ['personal'],
      clientTypes: ['public', 'confidential']
    });
    const derive = (facts: HostFacts) => personalAppClientTypesOn(provider, facts);
    expect(derive({ ...host, confidentialAppStorage: true })).toEqual(['public', 'confidential']);
    expect(derive({ ...host, confidentialAppStorage: false })).toEqual(['public']);
    expect(derive(host)).toEqual(['public']);
    expect(derive({ ...host, profile: 'mobile', confidentialAppStorage: true })).toEqual([
      'public'
    ]);
  });

  it('derives personalAppClientTypes from declarations and the host profile', () => {
    const bothClientTypes = providerOf({
      appTypes: ['product', 'personal'],
      clientTypes: ['public', 'confidential']
    });
    // 不支持个人应用的提供方：没有可登记的客户端形态。
    expect(personalAppClientTypesOn(providerOf(), host.profile)).toEqual([]);
    expect(
      personalAppClientTypesOn(providerOf({ clientTypes: ['confidential'] }), host.profile)
    ).toEqual([]);
    // 桌面/移动宿主：机密客户端不能登记，只剩公开形态。
    expect(personalAppClientTypesOn(bothClientTypes, host.profile)).toEqual(['public']);
    expect(personalAppClientTypesOn(bothClientTypes, 'mobile')).toEqual(['public']);
    // Web/服务端宿主：完整声明照实呈现。
    expect(personalAppClientTypesOn(bothClientTypes, 'web')).toEqual(['public', 'confidential']);
    expect(personalAppClientTypesOn(bothClientTypes, 'worker')).toEqual(['public', 'confidential']);
  });

  it('exposes personalAppClientTypes on the catalog entry per host profile', () => {
    const registry = new ConnectorRegistry();
    registry.provider(
      providerOf({ appTypes: ['product', 'personal'], clientTypes: ['public', 'confidential'] })
    );
    const desktopEntry = providerCatalog(registry, host)[0]!;
    expect(desktopEntry.personalAppClientTypes).toEqual(['public']);
    const webEntry = providerCatalog(registry, { ...host, profile: 'web' })[0]!;
    expect(webEntry.personalAppClientTypes).toEqual(['public', 'confidential']);
    // 不支持个人应用的提供方目录项如实为空，不假称可登记。
    const productOnly = new ConnectorRegistry();
    productOnly.provider(providerOf());
    const productEntry = providerCatalog(productOnly, host)[0]!;
    expect(productEntry.personalAppClientTypes).toEqual([]);
  });
});

describe('legacy adapter bridge (§13)', () => {
  it('maps a legacy adapter into a connector definition with honest legacy facts', async () => {
    const invoke = vi.fn(
      async (
        _operation: string,
        _credential: unknown,
        _input: unknown,
        context: { markEffectStarted(): void }
      ) => {
        context.markEffectStarted();
        return { ok: true };
      }
    );
    const def = adaptLegacyConnector({
      id: 'old-connector',
      title: '旧连接器',
      operations: [
        { id: 'do-thing', title: '做事', effect: 'idempotent', version: '2.0.0', timeoutMs: 5_000 }
      ],
      connect: async () => ({}),
      refresh: async (): Promise<ConnectorRefreshResult> => ({ kind: 'expired' }),
      invoke,
      resultFailure: () => ({ code: 'provider_said_no', message: '被拒' })
    });
    expect(def.id).toBe('old-connector');
    expect(def.provider).toBe('old-connector');
    expect(def.needsSecret).toBe(true);
    expect(def.operations[0]).toMatchObject({
      id: 'do-thing',
      effect: 'idempotent',
      version: '2.0.0',
      timeoutMs: 5_000,
      requiredScopes: [],
      resourceType: 'legacy.old-connector'
    });
    expect(def.resultFailure?.('do-thing', {})).toEqual({
      code: 'provider_said_no',
      message: '被拒'
    });

    const markEffectStarted = vi.fn();
    const authority = { runId: 'run-1', callId: 'call-1' };
    // AuthorizedFetch 是带 boundOrigins 事实属性的受限 fetch；用 Object.assign
    // 组出同形夹具（不触网，恒返回空 JSON）。
    const fixtureFetch: AuthorizedFetch = Object.assign(async () => new Response('{}'), {
      boundOrigins: ['https://legacy.example'] as readonly string[]
    });
    const output = await def.invoke(
      'do-thing',
      { q: 1 },
      {
        fetch: fixtureFetch,
        signal: new AbortController().signal,
        markEffectStarted,
        authority,
        secret: async () => ({ token: 'legacy-secret' })
      }
    );
    expect(output).toEqual({ ok: true });
    expect(markEffectStarted).toHaveBeenCalledTimes(1);
    expect(invoke).toHaveBeenCalledWith(
      'do-thing',
      { token: 'legacy-secret' },
      { q: 1 },
      expect.objectContaining({ signal: expect.any(AbortSignal) })
    );
  });
});

it('rejects malformed secret field declarations before exposing a provider', () => {
  for (const fields of [
    [],
    [null],
    [{ name: 'token', label: 12, secret: true }],
    [
      { name: 'token', label: 'Token', secret: true },
      { name: 'token', label: 'Duplicate', secret: false }
    ],
    [{ name: '__proto__', label: 'Unsafe', secret: true }]
  ]) {
    const registry = new ConnectorRegistry();
    expect(() =>
      registry.provider(
        providerOf({
          authMethods: ['secret-input'],
          applicationRequired: false,
          secretInput: { fields }
        } as unknown as Partial<ProviderDefinition>)
      )
    ).toThrow(ConnectorRegistryError);
    expect(registry.providersAll()).toEqual([]);
  }
  expect(() =>
    new ConnectorRegistry().provider(providerOf({ applicationRequired: false }))
  ).toThrow(ConnectorRegistryError);
});
