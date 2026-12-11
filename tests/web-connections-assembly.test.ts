import { describe, expect, it } from 'vitest';
import { configSchema, type AppConfig } from '@keeco/config';
import type { createPool } from '@keeco/storage';
import {
  assembleConnectionsPlane,
  assembleConnectorProviders
} from '../apps/api/src/composition/web/connections-assembly.js';
import type { PlatformRuntime } from '../apps/api/src/runtime.js';

type Pool = ReturnType<typeof createPool>;

function fakePool(rows: Array<Record<string, unknown>> = []) {
  const queries: Array<{ text: string; params: unknown[] }> = [];
  const run = async (text: string, params: unknown[] = []) => {
    queries.push({ text, params });
    return { rows };
  };
  const pool = {
    query: run,
    connect: async () => ({ query: run, release: () => {} })
  } as unknown as Pool;
  return { pool, queries };
}

const testConfig: AppConfig = configSchema.parse({ logging: { level: 'silent' } });

function harness(overrides: { pool: Pool | null; credentials?: boolean }) {
  const mounted: string[] = [];
  const mountAllNames: string[][] = [];
  const context: Record<string, unknown> = {
    connections: { service: { marker: 'connection-service' } },
    egress: { marker: 'egress' },
    authorization: { marker: 'authorization' }
  };
  const runtime = {
    composition: {
      mount: async (registration: { name: string }) => {
        mounted.push(registration.name);
        return { dispose: async () => {} };
      },
      mountAll: async (registrations: Array<{ name: string }>) => {
        mountAllNames.push(registrations.map((entry) => entry.name));
        return registrations.map(() => ({ dispose: async () => {} }));
      }
    },
    context
  } as unknown as PlatformRuntime;
  const deviceTrustForPrincipal = { current: null as unknown };
  const preparedConnectorAuthority = { current: null as unknown };
  const credentialStore = overrides.credentials ? ({ marker: 'credentials' } as never) : null;
  const planeDeps = {
    pool: overrides.pool,
    runtime,
    secretsBox: null,
    nativePluginAdmission: null,
    deviceTrustForPrincipal: deviceTrustForPrincipal as never,
    documentStore: null,
    artifacts: null,
    coreMemory: null,
    credentialStore,
    captureAccountPlugin: async () => undefined,
    connectionCoreStore: null,
    runtimePluginControls: null,
    accountIdentity: overrides.credentials ? ({ resolve: async () => null } as never) : null
  };
  const providerDeps = {
    pool: overrides.pool,
    runtime,
    config: testConfig,
    credentialStore,
    projectRepositories: null,
    projectRepositoryClones: null,
    repositoryHosting: undefined,
    feishuChannel: undefined,
    secretsBox: null,
    captureFeishu: async () => Object.assign(async () => {}, { key: 'test-feishu-capture' }),
    runtimePluginControls: null,
    runStore: {} as never,
    runActorActive: async () => true,
    preparedConnectorAuthority: preparedConnectorAuthority as never,
    apiRunLedger: null
  };
  return {
    plane: () => assembleConnectionsPlane(planeDeps),
    providers: () => assembleConnectorProviders(providerDeps),
    mounted,
    mountAllNames,
    deviceTrustForPrincipal,
    preparedConnectorAuthority
  };
}

describe('assembleConnectionsPlane', () => {
  it('keeps every surface unmounted without a database', async () => {
    const h = harness({ pool: null });
    const plane = await h.plane();
    expect(plane.deviceTrust).toBeNull();
    expect(plane.cloudNodeId).toBeNull();
    expect(plane.cloudHandoffStore).toBeNull();
    expect(plane.cloudHandoffGovernance).toBeNull();
    expect(plane.cloudResourceHandoffs.size).toBe(0);
    expect(typeof plane.deviceOwnerScopeOf).toBe('function');
    expect(h.deviceTrustForPrincipal.current).toBeNull();
    expect(h.mounted).toEqual([]);
  });

  it('builds the device trust store and hands it to the principal facet', async () => {
    const { pool } = fakePool([{ id: 'node-1' }]);
    const h = harness({ pool });
    const plane = await h.plane();
    expect(plane.deviceTrust).not.toBeNull();
    expect(h.deviceTrustForPrincipal.current).toBe(plane.deviceTrust);
    expect(plane.cloudNodeId).toBe('node-1');
    expect(plane.cloudHandoffStore).not.toBeNull();
    expect(plane.cloudHandoffGovernance).not.toBeNull();
    // No resource services wired in this harness: the handoff map stays empty.
    expect(plane.cloudResourceHandoffs.size).toBe(0);
    // Without a credential store the connections host never mounts.
    expect(h.mounted).toEqual([]);
  });

  it('mounts the connections host, auth methods and device link with credentials', async () => {
    const { pool } = fakePool([{ id: 'node-1' }]);
    const h = harness({ pool, credentials: true });
    await h.plane();
    expect(h.mounted).toEqual([
      '@keeco/identity/authorization',
      '@keeco/connections/host-facts',
      '@keeco/connections/egress',
      '@keeco/plugins/connections',
      '@keeco/connections/auth-device-code',
      '@keeco/connections/auth-oauth-pkce',
      '@keeco/connections/auth-secret-input',
      '@keeco/connections/auth-mcp',
      '@keeco/connections/tools',
      '@keeco/plugins/device-link'
    ]);
  });
});

describe('assembleConnectorProviders', () => {
  it('stays honest without credentials: no provider mounts, authority still prepared', async () => {
    const h = harness({ pool: null });
    const providers = await h.providers();
    expect(h.mounted).toEqual([]);
    expect(h.mountAllNames).toEqual([]);
    expect(providers.connectionService).toBeNull();
    expect(providers.connectionInteractions).toBeUndefined();
    expect(providers.connectorRunAuthority).not.toBeNull();
    expect(h.preparedConnectorAuthority.current).toBe(providers.connectorRunAuthority);
    expect(providers.connectorTarget).not.toBeNull();
  });

  it('mounts repository providers, feishu and the connector run authority', async () => {
    const { pool } = fakePool([{ id: 'node-1' }]);
    const h = harness({ pool, credentials: true });
    const providers = await h.providers();
    expect(h.mounted).toEqual([
      '@keeco/plugins/github',
      '@keeco/plugins/gitee',
      '@keeco/execution-plane/connector-run-authority'
    ]);
    expect(h.mountAllNames).toEqual([['@keeco/plugins/feishu']]);
    expect(providers.connectionService).toEqual({ marker: 'connection-service' });
  });
});
