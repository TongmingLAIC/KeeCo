import { describe, expect, it } from 'vitest';
import { configSchema } from '@keeco/config';
import type { AgentContextService } from '@keeco/agent-context';
import type { ModelClient } from '@keeco/agent-runtime';
import type { GovernedRouteRegistration, RunBindingReader } from '@keeco/execution-plane';
import type { RunLedgerPort } from '@keeco/harness';
import type { SqlModelCatalogStore } from '@keeco/model-gateway';
import type { createPool } from '@keeco/storage';
import {
  assembleGatewayKeys,
  assembleModelCatalogCore,
  assembleModelCatalogService,
  createCatalogHotSwap
} from '../apps/api/src/composition/web/model-catalog-assembly.js';

type Pool = ReturnType<typeof createPool>;

const MASTER_KEY = 'AQIDBAUGBwgJCgsMDQ4PEBESExQVFhcYGRobHB0eHyA=';

function fakePool(handler?: (text: string, params: unknown[]) => Array<Record<string, unknown>>) {
  const queries: Array<{ text: string; params: unknown[] }> = [];
  const pool = {
    query: async (text: string, params: unknown[] = []) => {
      queries.push({ text, params });
      return { rows: handler ? handler(text, params) : [] };
    }
  } as unknown as Pool;
  return { pool, queries };
}

const configWithSecrets = configSchema.parse({
  secrets: { masterKey: MASTER_KEY },
  logging: { level: 'silent' }
});

describe('assembleModelCatalogCore', () => {
  it('stays disabled without a database and secrets', () => {
    const config = configSchema.parse({ logging: { level: 'silent' } });
    const core = assembleModelCatalogCore({ pool: null, config });
    expect(core.secretsBox).toBeNull();
    expect(core.catalogStore).toBeNull();
    expect(core.catalogCredentials).toBeNull();
    expect(core.modelPolicy).toBeNull();
    expect(core.assemblyModelCapacity).toBeUndefined();
    expect(core.modelPins).toBeUndefined();
    expect(core.modelPublicationRevisions).toBeNull();
    expect(core.communityModelHub).toBeNull();
    expect(core.catalogGovernedClient.current).toBeNull();
  });

  it('seals credentials without a store when only secrets are configured', () => {
    const core = assembleModelCatalogCore({ pool: null, config: configWithSecrets });
    expect(core.secretsBox).not.toBeNull();
    expect(core.catalogCredentials).not.toBeNull();
    expect(core.catalogStore).toBeNull();
    expect(core.modelPolicy).toBeNull();
  });

  it('assembles the catalog plane with a pool and secrets', () => {
    const { pool } = fakePool();
    const core = assembleModelCatalogCore({ pool, config: configWithSecrets });
    expect(core.catalogStore).not.toBeNull();
    expect(core.modelPolicy).not.toBeNull();
    expect(core.assemblyModelCapacity).toBeDefined();
    expect(core.modelPins).not.toBeNull();
    expect(core.modelPublicationRevisions).not.toBeNull();
  });

  it('caches the enterprise source briefly and evicts failures', async () => {
    let fail = false;
    const { pool, queries } = fakePool((text) => {
      if (fail) throw new Error('database down');
      return text.includes('identity_tenants') ? [{ '?column?': 1 }] : [];
    });
    const core = assembleModelCatalogCore({ pool, config: configWithSecrets });
    expect(await core.enterpriseSource('tenant-1')).toBe(true);
    expect(await core.enterpriseSource('tenant-1')).toBe(true);
    expect(queries.filter((q) => q.text.includes('identity_tenants'))).toHaveLength(1);
    fail = true;
    await expect(core.enterpriseSource('tenant-2')).rejects.toThrow('database down');
    fail = false;
    expect(await core.enterpriseSource('tenant-2')).toBe(true);
  });

  it('reports a non-enterprise tenant as false without a pool', async () => {
    const core = assembleModelCatalogCore({ pool: null, config: configWithSecrets });
    expect(await core.enterpriseSource('tenant-1')).toBe(false);
  });
});

describe('assembleGatewayKeys', () => {
  it('stays unregistered without a database', () => {
    const config = configSchema.parse({ logging: { level: 'silent' } });
    const assembly = assembleGatewayKeys({ pool: null, config });
    expect(assembly.gatewayKeyStore).toBeNull();
    expect(assembly.gatewayKeys).toBeNull();
  });

  it('assembles the key store and service with a pool', () => {
    const { pool } = fakePool();
    const config = configSchema.parse({ logging: { level: 'silent' } });
    const assembly = assembleGatewayKeys({ pool, config });
    expect(assembly.gatewayKeyStore).not.toBeNull();
    expect(assembly.gatewayKeys).not.toBeNull();
  });
});

describe('createCatalogHotSwap', () => {
  const provider = { id: 'p1', name: 'Provider One', ownerUserId: null };

  function hotSwapDeps(overrides: {
    ledger?: RunLedgerPort | null;
    reader?: RunBindingReader | null;
    listProviders?: () => Promise<unknown[]>;
  }) {
    const registrations: GovernedRouteRegistration[] = [];
    const catalogStore = {
      listProviders:
        overrides.listProviders ?? (async (_tenantId: string, _filter: unknown) => [provider])
    } as unknown as SqlModelCatalogStore;
    const deps = {
      tenantId: 'tenant-1',
      catalogStore,
      governedClient: { current: { marker: 'client' } as unknown as ModelClient },
      capacity: undefined,
      runStore: {} as never,
      runLedger: () => overrides.ledger ?? null,
      runBindingReader: () => overrides.reader ?? null,
      harness: {
        updateCatalogRoutes: (registration: GovernedRouteRegistration) => {
          registrations.push(registration);
        }
      },
      agentContext: () => ({}) as AgentContextService
    };
    return { deps, registrations };
  }

  it('hot-swaps the governed route set with the trusted resolver', async () => {
    const resolveCalls: string[] = [];
    const ledger = {
      resolveRunForSession: async (sessionId: string) => {
        resolveCalls.push(sessionId);
        return null;
      }
    } as unknown as RunLedgerPort;
    const reader = { loadRunBinding: async () => null } as unknown as RunBindingReader;
    const { deps, registrations } = hotSwapDeps({ ledger, reader });
    createCatalogHotSwap(deps)();
    await new Promise((resolve) => setImmediate(resolve));
    expect(registrations).toHaveLength(1);
    const registration = registrations[0]!;
    expect(registration.boundNamespace).toBe('catalog:');
    expect(registration.routes).toEqual({ 'catalog:p1': { name: 'Provider One' } });
    expect(registration.resolveInvocation).toBeDefined();
    await registration.resolveInvocation!({
      sessionId: 'sess-1',
      provider: 'catalog:p1',
      callId: 'call-1'
    } as never);
    expect(resolveCalls).toEqual(['sess-1']);
  });

  it('refuses invocation resolution when the ledger plane is absent', async () => {
    const { deps, registrations } = hotSwapDeps({});
    createCatalogHotSwap(deps)();
    await new Promise((resolve) => setImmediate(resolve));
    expect(registrations).toHaveLength(1);
    const resolved = await registrations[0]!.resolveInvocation!({
      sessionId: 'sess-1',
      provider: 'catalog:p1',
      callId: 'call-1'
    } as never);
    expect(resolved).toBeNull();
  });

  it('keeps the previous route set when the refresh fails', async () => {
    const { deps, registrations } = hotSwapDeps({
      listProviders: async () => {
        throw new Error('catalog unavailable');
      }
    });
    createCatalogHotSwap(deps)();
    await new Promise((resolve) => setImmediate(resolve));
    expect(registrations).toEqual([]);
  });
});

describe('assembleModelCatalogService', () => {
  it('stays disabled without the catalog plane', () => {
    const core = assembleModelCatalogCore({
      pool: null,
      config: configSchema.parse({ logging: { level: 'silent' } })
    });
    const service = assembleModelCatalogService({
      core,
      config: configSchema.parse({ logging: { level: 'silent' } }),
      runStore: {} as never,
      runLedger: () => null,
      runBindingReader: () => null,
      harness: { updateCatalogRoutes: () => {} },
      agentContext: () => ({}) as AgentContextService
    });
    expect(service).toBeNull();
  });

  it('assembles the service with store, credentials and policy', () => {
    const { pool } = fakePool();
    const core = assembleModelCatalogCore({ pool, config: configWithSecrets });
    const service = assembleModelCatalogService({
      core,
      config: configWithSecrets,
      runStore: {} as never,
      runLedger: () => null,
      runBindingReader: () => null,
      harness: { updateCatalogRoutes: () => {} },
      agentContext: () => ({}) as AgentContextService
    });
    expect(service).not.toBeNull();
  });
});
