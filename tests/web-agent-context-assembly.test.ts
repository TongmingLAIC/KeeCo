import { describe, expect, it } from 'vitest';
import { configSchema, type AppConfig } from '@keeco/config';
import type { createPool } from '@keeco/storage';
import contexts from '@keeco/plugins/composition/bindings/memory.context';
import {
  assembleAgentContextPlane,
  memoryContextProvider
} from '../apps/api/src/composition/web/agent-context-assembly.js';
import type { ContentServicesAssembly } from '../apps/api/src/composition/web/content-services-assembly.js';
import type { PlatformRuntime } from '../apps/api/src/runtime.js';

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

function harness(overrides: { pool: Pool | null; memoryMounted?: boolean }) {
  const effects: string[] = [];
  const plugins: string[] = [];
  const contributors: unknown[] = [];
  const guards: unknown[] = [];
  const entries: Array<{ name?: string; kind?: string }> = [];
  const registrations: Array<{ name: string }> = [];
  let mountCalls = 0;
  let reopenCalls = 0;
  let closeCalls = 0;
  let drainCalls = 0;
  const context: Record<string, unknown> = {
    plugin: async ({ name }: { name: string }) => {
      plugins.push(name);
    },
    effect: (fn: () => unknown, name: string) => {
      effects.push(name);
      fn();
    },
    get: (name: string) =>
      name === 'memory' && overrides.memoryMounted !== false ? { available: true } : undefined
  };
  const runtime = {
    composition: {
      mount: async (registration: { name: string }) => {
        mountCalls += 1;
        registrations.push(registration);
        return { dispose: async () => {} };
      }
    },
    context,
    agentContext: {
      addContributor: (contributor: unknown) => {
        contributors.push(contributor);
        return () => {};
      },
      addInputGuard: (guard: unknown) => {
        guards.push(guard);
        return () => {};
      }
    },
    harness: {
      registerContextEntries: (list: Array<{ name?: string; kind?: string }>) => {
        entries.push(...list);
      }
    }
  } as unknown as PlatformRuntime;
  const coreMemory = {
    reopen: async () => {
      reopenCalls += 1;
      return {};
    },
    close: () => {
      closeCalls += 1;
    },
    drain: async () => {
      drainCalls += 1;
    }
  } as unknown as ContentServicesAssembly['coreMemory'];
  const runtimePluginControls = {
    registration: (name: string, plugin: unknown) => ({ name, plugin })
  } as never;
  const assemble = () =>
    assembleAgentContextPlane({
      pool: overrides.pool,
      runtime,
      runtimePluginControls,
      coreMemory,
      runStore: {} as never,
      config: testConfig
    });
  return {
    assemble,
    effects,
    plugins,
    contributors,
    guards,
    entries,
    registrations,
    mountCalls: () => mountCalls,
    reopenCalls: () => reopenCalls,
    closeCalls: () => closeCalls,
    drainCalls: () => drainCalls
  };
}

describe('assembleAgentContextPlane', () => {
  it('keeps the history guard and other contributors when a context provider is withdrawn', async () => {
    const { pool } = fakePool();
    const h = harness({ pool });
    const providers = contexts.splice(0);
    try {
      expect(providers).toHaveLength(1);
      expect(() => memoryContextProvider([...providers, ...providers])).toThrow(
        'duplicate_memory_context_provider'
      );
      expect((await h.assemble()).memoryFiber).toBeNull();
      expect(h.mountCalls()).toBe(0);
      expect(h.contributors).toHaveLength(5);
      expect(h.guards).toHaveLength(1);
      expect(h.entries.map((entry) => entry.name ?? entry.kind)).toEqual([
        'keeco-platform-identity',
        'references'
      ]);
    } finally {
      contexts.push(...providers);
    }
  });

  it('mounts nothing without a database', async () => {
    const h = harness({ pool: null });
    const assembly = await h.assemble();
    expect(h.mountCalls()).toBe(0);
    expect(h.effects).toEqual([]);
    expect(h.plugins).toEqual([]);
    expect(h.contributors).toEqual([]);
    expect(h.guards).toEqual([]);
    expect(h.entries).toEqual([]);
    expect(assembly.memoryFiber).toBeNull();
  });

  it('registers the pooled contributors, the memory plugin and the context entries', async () => {
    const { pool } = fakePool();
    const h = harness({ pool });
    const assembly = await h.assemble();
    expect(h.effects).toEqual([
      'task-working-context',
      'task-continuation-context',
      'current-location',
      'project-context',
      'project-workspace',
      'memory-lineage'
    ]);
    expect(h.contributors).toHaveLength(5);
    expect(h.plugins).toEqual(['memory-context']);
    expect(h.guards).toHaveLength(1);
    expect(h.mountCalls()).toBe(1);
    expect(h.registrations[0]?.name).toBe('keeco.memory');
    expect(assembly.memoryFiber).not.toBeNull();
    expect(h.entries.map((entry) => entry.name ?? entry.kind)).toEqual([
      'keeco-platform-identity',
      'references'
    ]);
    // The memory core is reached lazily through the registration's core
    // callback; assembly itself never reopens it.
    expect(h.reopenCalls()).toBe(0);
    expect(h.closeCalls()).toBe(0);
    expect(h.drainCalls()).toBe(0);
  });

  it('closes and drains the core when the mount did not provide the memory service', async () => {
    const { pool } = fakePool();
    const h = harness({ pool, memoryMounted: false });
    const assembly = await h.assemble();
    expect(h.mountCalls()).toBe(1);
    expect(assembly.memoryFiber).not.toBeNull();
    expect(h.closeCalls()).toBe(1);
    expect(h.drainCalls()).toBe(1);
  });
});
