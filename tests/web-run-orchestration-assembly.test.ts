import { describe, expect, it } from 'vitest';
import type { ExecutionPrincipal, PgRunStore } from '@keeco/agent-runtime';
import { configSchema, type AppConfig } from '@keeco/config';
import type { CreatorRegistry } from '@keeco/creator-runtime';
import type { InstallationLifecycleSurface } from '@keeco/execution-plane';
import type { MonitorService } from '@keeco/monitor';
import type { Composition } from '@keeco/plugins';
import type { createPool } from '@keeco/storage';
import type { FastifyInstance } from 'fastify';
import {
  assembleRunLedger,
  assembleRunRouting
} from '../apps/api/src/composition/web/run-orchestration-assembly.js';
import { composeRunOrchestration } from '../apps/api/src/run-orchestration.js';
import type { PlatformRuntime } from '../apps/api/src/runtime.js';
import type { ApiStartupCleanup } from '../apps/api/src/startup-cleanup.js';

type Pool = ReturnType<typeof createPool>;

function fakePool() {
  const queries: Array<{ text: string; params: unknown[] }> = [];
  const run = async (text: string, params: unknown[] = []) => {
    queries.push({ text, params });
    return { rows: [] };
  };
  const pool = {
    query: run,
    connect: async () => ({ query: run, release: () => {} })
  } as unknown as Pool;
  return { pool, queries };
}

const testConfig: AppConfig = configSchema.parse({ logging: { level: 'silent' } });

async function assemble(overrides: { pool: Pool | null; installationLifecycle?: boolean }) {
  const pool = overrides.pool ?? null;
  const decisionProviders: unknown[] = [];
  const borrowed: string[] = [];
  const records: Array<{ name: string }> = [];
  const getterCalls: string[] = [];
  const counted = <T>(name: string, value: T): (() => T) => {
    return () => {
      getterCalls.push(name);
      return value;
    };
  };
  const runtime = {
    harness: {
      registerDecisionProvider: (provider: unknown) => {
        decisionProviders.push(provider);
      },
      capabilityCatalog: { list: () => [] },
      activeGeneration: undefined,
      activeSessionPersistence: () => false
    },
    context: {
      effect: () => {},
      get: () => undefined,
      fiber: { uid: 1, state: 0 }
    },
    agentContext: {}
  } as unknown as PlatformRuntime;
  const deps = {
    pool,
    config: testConfig,
    runStore: { getRun: async () => null } as unknown as PgRunStore,
    composition: {} as Composition,
    app: { log: { warn: () => {} } } as unknown as FastifyInstance,
    monitor: {
      record: (event: { name: string }) => {
        records.push(event);
      }
    } as unknown as MonitorService,
    startupCleanup: {
      borrow: (name: string) => {
        borrowed.push(name);
      }
    } as unknown as ApiStartupCleanup,
    runtime,
    installationLifecycle: overrides.installationLifecycle
      ? ({} as InstallationLifecycleSurface)
      : null,
    assemblyModelCapacity: undefined,
    sessionModelCall: counted('sessionModelCall', null),
    executionBinding: counted('executionBinding', null),
    readCordisCatalog: counted('readCordisCatalog', async () => []),
    nativeTextOptions: counted('nativeTextOptions', null),
    bundleSession: counted('bundleSession', null),
    targets: counted('targets', {} as never),
    nativeRunResolver: counted('nativeRunResolver', (async () => null) as never),
    creatorRegistry: counted('creatorRegistry', {} as CreatorRegistry),
    optimizationServices: counted('optimizationServices', null)
  };
  const ledger = assembleRunLedger(deps);
  const { runOrchestration } = await composeRunOrchestration({
    app: deps.app,
    runtime,
    hostRuns: ledger.hostRuns
  });
  const routing = assembleRunRouting({ ...deps, ...ledger, orchestration: runOrchestration! });
  const assembly = { ...ledger, ...routing };
  return { assembly, decisionProviders, borrowed, records, getterCalls };
}

describe('Web run orchestration assembly', () => {
  it('stays ledger-less without a database but still mounts the graph compositions', async () => {
    const { assembly, decisionProviders, borrowed, getterCalls } = await assemble({ pool: null });
    expect(assembly.apiRunLedger).toBeNull();
    expect(assembly.humanDecisions).toBeNull();
    expect(assembly.apiToolApprovals).toBeNull();
    // Gated on the run store (always present), not on the pool.
    expect(assembly.apiRunBindingReader).not.toBeNull();
    expect(assembly.pluginLifecycle).toBeUndefined();
    expect(assembly.apiRunOrchestrator).toBeNull();
    expect(assembly.apiRouteRun).toBeUndefined();
    expect(assembly.sessionPreviewHub).toBeDefined();
    expect(decisionProviders).toHaveLength(0);
    expect(borrowed).toEqual(['graph-session-compositions']);
    expect(getterCalls).toHaveLength(0);
    await assembly.graphSessionCompositions.close();
  });

  it('answers runActorActive false without a database', async () => {
    const { assembly } = await assemble({ pool: null });
    const principal = {
      tenantId: 'tenant-1',
      subject: { id: 'user-1', kind: 'user' },
      accountAuthentication: { accountId: 'account-1' }
    } as unknown as ExecutionPrincipal;
    expect(await assembly.runActorActive(principal)).toBe(false);
    await assembly.graphSessionCompositions.close();
  });

  it('assembles the ledger plane but no orchestrator without an installation lifecycle', async () => {
    const { pool } = fakePool();
    const { assembly, decisionProviders, borrowed, getterCalls } = await assemble({
      pool,
      installationLifecycle: false
    });
    expect(assembly.apiRunLedger).not.toBeNull();
    expect(assembly.humanDecisions).not.toBeNull();
    expect(assembly.apiToolApprovals).not.toBeNull();
    expect(assembly.apiRunBindingReader).not.toBeNull();
    expect(assembly.pluginLifecycle).toBeDefined();
    expect(assembly.apiRunOrchestrator).toBeNull();
    expect(assembly.apiRouteRun).toBeUndefined();
    expect(decisionProviders).toHaveLength(1);
    expect(borrowed).toEqual(['graph-session-compositions']);
    expect(getterCalls).toHaveLength(0);
    await assembly.graphSessionCompositions.close();
  });

  it('assembles the orchestrator and routing callback with the lifecycle surface', async () => {
    const { pool } = fakePool();
    const { assembly, decisionProviders, getterCalls } = await assemble({
      pool,
      installationLifecycle: true
    });
    expect(assembly.apiRunOrchestrator).not.toBeNull();
    expect(assembly.apiRouteRun).toBeDefined();
    expect(assembly.preparedConnectorAuthority.current).toBeUndefined();
    expect(decisionProviders).toHaveLength(1);
    expect(getterCalls).toHaveLength(0);
    await assembly.graphSessionCompositions.close();
  });

  it('adoption is a no-op when routing is unavailable', async () => {
    const { pool, queries } = fakePool();
    const { assembly } = await assemble({ pool, installationLifecycle: false });
    await expect(assembly.adoptRecoverableApiRuns()).resolves.toBeUndefined();
    expect(queries).toHaveLength(0);
    await assembly.graphSessionCompositions.close();
  });
});
