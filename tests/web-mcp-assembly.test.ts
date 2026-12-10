import { describe, expect, it } from 'vitest';
import type { ArtifactService, PgArtifactMetaStore } from '@keeco/artifacts';
import { configSchema, type AppConfig } from '@keeco/config';
import type { IdentityAuthorizationService } from '@keeco/identity';
import type { MonitorService } from '@keeco/monitor';
import type { InstalledMcpOwner } from '@keeco/protocol-mcp';
import type { SecretsBox } from '@keeco/secrets';
import type { createPool } from '@keeco/storage';
import {
  assembleMcp,
  registerInstalledMcpExecutors
} from '../apps/api/src/composition/web/mcp-assembly.js';
import type { PluginOperationExecutor } from '../apps/api/src/plugin-execution.js';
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

function assemble(overrides: {
  pool: Pool | null;
  full?: boolean;
  config?: AppConfig;
}) {
  const borrowed: Array<{ name: string; close: () => unknown }> = [];
  const records: Array<{ name: string; level: string }> = [];
  let resolverCalls = 0;
  const runtime = {
    harness: {
      registerCapabilityTools: () => () => {}
    },
    context: { effect: () => {}, get: () => undefined },
    agentContext: {}
  } as unknown as PlatformRuntime;
  const assembly = assembleMcp({
    pool: overrides.pool,
    config: overrides.config ?? testConfig,
    monitor: {
      record: (event: { name: string; level: string }) => {
        records.push(event);
      }
    } as unknown as MonitorService,
    startupCleanup: {
      borrow: (name: string, close: () => unknown) => {
        borrowed.push({ name, close });
      }
    } as unknown as ApiStartupCleanup,
    runtime,
    resourceAuthorization: overrides.full
      ? ({
          authorize: async () => ({ allowed: true })
        } as unknown as IdentityAuthorizationService)
      : null,
    artifacts: overrides.full ? ({} as ArtifactService) : null,
    artifactMeta: overrides.full ? ({} as PgArtifactMetaStore) : null,
    secretsBox: overrides.full ? ({} as SecretsBox) : null,
    nativeRunResolver: () => {
      resolverCalls += 1;
      return (async () => null) as never;
    }
  });
  const closeAll = async () => {
    for (const release of [...borrowed].reverse()) await release.close();
  };
  return { assembly, borrowed, records, closeAll, resolverCalls: () => resolverCalls };
}

describe('assembleMcp', () => {
  it('stays fully disabled without a database', () => {
    const { assembly, borrowed } = assemble({ pool: null });
    expect(assembly.installedMcpStore).toBeNull();
    expect(assembly.mcpInputDecisions).toBeNull();
    expect(assembly.installedMcp).toBeNull();
    expect(assembly.standardPluginsRef.current).toBeNull();
    expect(borrowed).toHaveLength(0);
  });

  it('assembles the store and decision port but no owner without the authorities', () => {
    const { pool } = fakePool();
    const { assembly, borrowed } = assemble({ pool });
    expect(assembly.installedMcpStore).not.toBeNull();
    expect(assembly.mcpInputDecisions).not.toBeNull();
    expect(assembly.installedMcp).toBeNull();
    expect(borrowed.map((b) => b.name)).toEqual(['mcp-input-decisions']);
  });

  it('assembles the owner and starts the DSH tool sync with every authority present', async () => {
    const { pool } = fakePool();
    const { assembly, borrowed, resolverCalls, closeAll } = assemble({ pool, full: true });
    expect(assembly.installedMcp).not.toBeNull();
    expect(borrowed.map((b) => b.name)).toEqual([
      'mcp-input-decisions',
      'installed-mcp',
      'mcp-dsh-sync'
    ]);
    expect(resolverCalls()).toBe(0);
    await closeAll();
  });
});

describe('registerInstalledMcpExecutors', () => {
  it('registers one executor per distinct served package and reports resume failures', async () => {
    const records: Array<{ name: string; level: string }> = [];
    const executors: PluginOperationExecutor[] = [];
    const owner = {
      resumeRecoverable: async () => ({
        failed: [{ id: 'binding-1', tenantId: 'tenant-1', code: 'executable_not_approved' }]
      })
    } as unknown as InstalledMcpOwner;
    const config = configSchema.parse({
      mcp: { servedPackages: ['pkg-a', 'pkg-a', 'pkg-b'] },
      logging: { level: 'silent' }
    });
    await registerInstalledMcpExecutors({
      installedMcp: owner,
      config,
      monitor: {
        record: (event: { name: string; level: string }) => {
          records.push(event);
        }
      } as unknown as MonitorService,
      localTrustedExecutors: executors
    });
    expect(executors).toHaveLength(2);
    expect(records).toEqual([
      expect.objectContaining({ name: 'installed_mcp.resume_failed', level: 'error' })
    ]);
  });
});
