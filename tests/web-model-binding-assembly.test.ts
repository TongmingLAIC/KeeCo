import { describe, expect, it } from 'vitest';
import type { ModelClient } from '@keeco/agent-runtime';
import { configSchema, type AppConfig } from '@keeco/config';
import type { createPool } from '@keeco/storage';
import { assembleModelBinding } from '../apps/api/src/composition/web/model-binding-assembly.js';
import type { ModelCatalogCore } from '../apps/api/src/composition/web/model-catalog-assembly.js';
import type { PlatformRuntime } from '../apps/api/src/runtime.js';

type Pool = ReturnType<typeof createPool>;

function fakePool() {
  const run = async () => ({ rows: [] });
  return {
    query: run,
    connect: async () => ({ query: run, release: () => {} })
  } as unknown as Pool;
}

const testConfig: AppConfig = configSchema.parse({ logging: { level: 'silent' } });

function harness(overrides: { catalog: boolean; pool?: Pool | null; modelClient?: ModelClient }) {
  const routeUpdates: unknown[] = [];
  const hooks: string[] = [];
  const runtime = {
    harness: {
      updateCatalogRoutes: (registration: unknown) => {
        routeUpdates.push(registration);
      }
    },
    agentContext: {}
  } as unknown as PlatformRuntime;
  const catalogGovernedClient = { current: null as ModelClient | null };
  const app = {
    log: { warn: () => {} },
    addHook: (name: string) => {
      hooks.push(name);
    }
  };
  const catalog = overrides.catalog
    ? {
        catalogStore: {
          listProviders: async () => []
        } as unknown as ModelCatalogCore['catalogStore'],
        catalogCredentials: {} as unknown as ModelCatalogCore['catalogCredentials'],
        modelPolicy: {} as unknown as ModelCatalogCore['modelPolicy']
      }
    : { catalogStore: null, catalogCredentials: null, modelPolicy: null };
  const assemble = () =>
    assembleModelBinding({
      pool: overrides.pool ?? null,
      config: testConfig,
      app: app as never,
      runtime,
      monitor: { record: () => {} } as never,
      ...catalog,
      assemblyModelCapacity: null as never,
      catalogGovernedClient: catalogGovernedClient as never,
      runStore: {} as never,
      apiRunLedger: {} as never,
      apiRunBindingReader: {} as never,
      documentAttachments: null,
      artifacts: null,
      videoJobs: null as never,
      gatewayKeys: null as never,
      serviceAccounts: null,
      quotaGuard: { enforceRequest: async () => {} } as never,
      usageMeter: {} as never,
      traceSink: null,
      options: overrides.modelClient ? { modelClient: overrides.modelClient } : {}
    });
  return { assemble, routeUpdates, hooks, catalogGovernedClient };
}

describe('assembleModelBinding', () => {
  it('refuses governed calls without catalog authority but still publishes the client', async () => {
    const override = { marker: 'override-client' } as unknown as ModelClient;
    const h = harness({ catalog: false, modelClient: override });
    const assembly = await h.assemble();
    expect(assembly.databaseModelClient).toBeNull();
    expect(assembly.sessionModelCall).toBeNull();
    expect(assembly.nativeModelCall).toBeNull();
    expect(assembly.videoGateway).toBeNull();
    expect(assembly.modelClient).toBe(override);
    expect(h.catalogGovernedClient.current).toBe(override);
    expect(h.routeUpdates).toEqual([]);
    expect(h.hooks).toEqual([]);
  });

  it('builds the governed clients and registers catalog routes with full authority', async () => {
    const h = harness({ catalog: true, pool: fakePool() });
    const assembly = await h.assemble();
    expect(assembly.databaseModelClient).not.toBeNull();
    expect(assembly.sessionModelCall).not.toBeNull();
    expect(assembly.nativeModelCall).not.toBeNull();
    expect(assembly.videoGateway).toBeNull();
    expect(assembly.provider).toBeNull();
    expect(h.catalogGovernedClient.current).toBe(assembly.modelClient);
    expect(h.routeUpdates).toHaveLength(1);
  });

  it('keeps the caller-provided model client even with catalog authority', async () => {
    const override = { marker: 'override-client' } as unknown as ModelClient;
    const h = harness({ catalog: true, pool: fakePool(), modelClient: override });
    const assembly = await h.assemble();
    expect(assembly.modelClient).toBe(override);
    expect(h.catalogGovernedClient.current).toBe(override);
    expect(h.routeUpdates).toHaveLength(1);
  });
});
