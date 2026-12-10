import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { configSchema } from '@keeco/config';
import type { HarnessBootstrap } from '@keeco/execution-plane';
import type { MonitorService } from '@keeco/monitor';
import type { createPool } from '@keeco/storage';
import { assemblePluginPlatform } from '../apps/api/src/composition/web/plugin-platform-assembly.js';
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

function fakeHarness() {
  const state = { installationServices: 0, cleanupRecorders: 0 };
  const harness = {
    ownerId: 'test-owner',
    useInstallationServices: () => {
      state.installationServices += 1;
    },
    useCleanupRecorder: () => {
      state.cleanupRecorders += 1;
    },
    installationGeneration: () => undefined,
    capabilityCatalog: { registerInstallation: () => () => {} }
  } as unknown as HarnessBootstrap;
  return { harness, state };
}

function fakeMonitor() {
  const records: Array<{ name: string; level: string }> = [];
  const monitor = {
    record: (event: { name: string; level: string }) => {
      records.push(event);
    }
  } as unknown as MonitorService;
  return { monitor, records };
}

function fakeStartupCleanup() {
  const borrowed: string[] = [];
  const startupCleanup = {
    borrow: (name: string) => {
      borrowed.push(name);
    }
  } as unknown as ApiStartupCleanup;
  return { startupCleanup, borrowed };
}

const configWithoutArtifacts = configSchema.parse({ logging: { level: 'silent' } });

function configWithDirectory() {
  return configSchema.parse({
    artifacts: { directory: mkdtempSync(join(tmpdir(), 'keeco-plugin-platform-assembly-')) },
    logging: { level: 'silent' }
  });
}

function assemble(overrides: { pool: Pool | null; config: ReturnType<typeof configSchema.parse> }) {
  const { harness, state } = fakeHarness();
  const { monitor, records } = fakeMonitor();
  const { startupCleanup, borrowed } = fakeStartupCleanup();
  let clientResolutions = 0;
  const pending = assemblePluginPlatform({
    pool: overrides.pool,
    config: overrides.config,
    harness,
    monitor,
    startupCleanup,
    governedModelClient: () => {
      clientResolutions += 1;
      return null;
    }
  });
  return {
    pending,
    state,
    records,
    borrowed,
    clientResolutions: () => clientResolutions
  };
}

describe('assemblePluginPlatform', () => {
  it('stays fully disabled without a database', async () => {
    const { pending, state, records, borrowed } = assemble({
      pool: null,
      config: configWithoutArtifacts
    });
    const assembly = await pending;
    expect(assembly.pluginPlatformStore).toBeNull();
    expect(assembly.pluginPlatform).toBeNull();
    expect(assembly.installationLifecycle).toBeNull();
    expect(assembly.installedToolDefinition.current).toBeUndefined();
    expect(state.installationServices).toBe(0);
    expect(state.cleanupRecorders).toBe(0);
    expect(borrowed).toHaveLength(0);
    expect(records).toHaveLength(0);
  });

  it('assembles the platform service but no lifecycle surface without an artifact root', async () => {
    const { pool } = fakePool();
    const { pending, state, records, borrowed } = assemble({
      pool,
      config: configWithoutArtifacts
    });
    const assembly = await pending;
    expect(assembly.pluginPlatformStore).not.toBeNull();
    expect(assembly.pluginPlatform).not.toBeNull();
    expect(assembly.installationLifecycle).toBeNull();
    expect(borrowed).toEqual(['plugin-platform']);
    expect(state.installationServices).toBe(0);
    expect(state.cleanupRecorders).toBe(0);
    expect(records).toHaveLength(0);
  });

  it('assembles the lifecycle surface and runs startup recovery against the pool', async () => {
    const { pool, queries } = fakePool();
    const { pending, state, records, borrowed } = assemble({ pool, config: configWithDirectory() });
    const assembly = await pending;
    expect(assembly.pluginPlatformStore).not.toBeNull();
    expect(assembly.pluginPlatform).not.toBeNull();
    expect(assembly.installationLifecycle).not.toBeNull();
    expect(borrowed).toEqual(['plugin-platform']);
    expect(state.installationServices).toBe(1);
    expect(state.cleanupRecorders).toBe(1);
    expect(queries.length).toBeGreaterThan(0);
    expect(records).toHaveLength(0);
  });

  it('never resolves the governed model client at assembly time', async () => {
    const { pool } = fakePool();
    const { pending, clientResolutions } = assemble({ pool, config: configWithDirectory() });
    const assembly = await pending;
    expect(assembly.installationLifecycle).not.toBeNull();
    expect(clientResolutions()).toBe(0);
  });
});
