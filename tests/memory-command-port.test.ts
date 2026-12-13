import { describe, expect, it, vi } from 'vitest';
import { Context } from '@keeco/cordis';
import type {
  CoreMemoryPort,
  MemoryCommands,
  MemoryScopeAuthority,
  ResourceMemoryProvider
} from '@keeco/memory';
import { CallGate, CoreMemory } from '@keeco/memory';
import type { StorageEngine } from '@keeco/storage';
import { CoreMemoryHost, createMemoryPlugin } from '@keeco/plugins/memory';
import {
  CoreMemoryProvider,
  NativeAgentTools,
  PgCoreMemoryProvider,
  type MemoryAuthorityPolicy,
  type ScopedMemoryActor
} from '@keeco/execution-plane';
import { InMemoryRunStore, type RunStore } from '@keeco/agent-runtime';
import { newEntityId } from '@keeco/ids';
import { evidenceFixture } from './fixtures/session-evidence.js';

it('updates or clears current memory through the model tool without exposing a version', async () => {
  const { run } = await evidenceFixture();
  run.status = 'running';
  run.binding = {
    ...run.binding!,
    tools: [
      ...run.binding!.tools,
      { capability: 'memory.write', capabilityVersion: '1.0.0', plugin: null, operations: [] }
    ]
  };
  const id = newEntityId();
  const command = vi.fn<MemoryCommands['command']>(async () => ({
    id,
    revision: 7,
    replayed: false
  }));
  const store = {
    getRun: async () => run,
    revalidateSessionRun: async () => ({ ok: true })
  } as unknown as RunStore;
  const tools = new NativeAgentTools({ store, memoryCommands: () => ({ command }) });
  try {
    const result = await tools.invokeTool(
      'memory.write',
      { scope: 'personal', text: '' },
      run,
      undefined,
      { callId: newEntityId() }
    );
    expect(result).toEqual({ id, saved: true, replayed: false });
    expect(command.mock.calls[0]?.[1]).toMatchObject({ text: '', forget: false });
    expect(command.mock.calls[0]?.[1]).not.toHaveProperty('expectedRevision');
  } finally {
    await tools.close();
  }
});

/**
 * Port-boundary acceptance for the four-module separation (priority 2):
 * the PG implementation is consumed only through the neutral read/write
 * ports, and a replacement write authority satisfies the same narrow port
 * without the engine, pool or scope authority. Storage, permission,
 * version and lineage semantics stay covered by core-memory.pg.test.ts —
 * this file pins the boundary and the single-instance lifecycle, not the
 * engine's SQL.
 */

/** Compile-time: the PG provider is a drop-in for both neutral ports. */
const neutralProvider: new (pool: import('pg').Pool) => ResourceMemoryProvider & MemoryCommands =
  PgCoreMemoryProvider;

it('keeps the PG memory implementation behind the neutral read and write ports', () => {
  expect(neutralProvider).toBe(PgCoreMemoryProvider);
  expect(typeof PgCoreMemoryProvider.prototype.command).toBe('function');
  expect(typeof PgCoreMemoryProvider.prototype.readMaterials).toBe('function');
});

it('does not overwrite disabled Markdown that was withheld from model context', async () => {
  const scope = { kind: 'personal' as const, id: 'account', label: '个人记忆', writable: true };
  const core = {
    document: vi.fn(async () => ({
      memory: { text: 'Existing text withheld from the model' },
      revision: 1,
      enabled: false,
      private: false,
      updatedAt: null
    })),
    saveDocument: vi.fn()
  } as unknown as CoreMemoryPort<ScopedMemoryActor>;
  const write = vi.fn(async () => {
    throw new Error('unreachable');
  });
  const provider = new CoreMemoryProvider(core, {
    destination: async () => ({
      actor: { user: { id: 'owner', tenantId: 'tenant' } },
      scopes: [scope],
      privateTask: true
    }),
    write: write as MemoryAuthorityPolicy['write']
  });
  await expect(
    provider.command(
      { tenantId: 'tenant', userId: 'owner', sessionId: 'session', runId: 'run' },
      { scope: 'personal', intent: 'explicit', text: 'Incomplete replacement', forget: false },
      'disabled-write'
    )
  ).rejects.toThrow('memory_document_disabled');
  expect(write).not.toHaveBeenCalled();
  expect(core.saveDocument).not.toHaveBeenCalled();
});

it('accepts a replacement implementation of the narrow write port', async () => {
  const calls: string[] = [];
  const replacement: MemoryCommands = {
    async command(_request, input, commandId) {
      calls.push(`${commandId}:${input.forget ? 'forget' : 'save'}`);
      return {
        id: 'created',
        revision: 1,
        replayed: false
      };
    }
  };
  const receipt = await replacement.command(
    { tenantId: 'tenant', userId: 'user', sessionId: null },
    { scope: 'personal', text: '正文', forget: false },
    'command-1'
  );
  expect(calls).toEqual(['command-1:save']);
  expect(receipt).toEqual({ id: 'created', revision: 1, replayed: false });
});

/**
 * Four-module separation §8 换 Memory / §6.1 single-instance lifecycle: one
 * engine instance per host — close() stops admission synchronously, drain()
 * resolves only after every already-admitted call settles, and the Cordis
 * host's release() performs exactly that close→drain sequence on teardown.
 */
describe('single-instance memory lifecycle (four-module separation M-1)', () => {
  interface HangingFixture {
    core: CoreMemory<{ userId: string }>;
    open: () => void;
  }

  /**
   * A CoreMemory over a no-op pool whose FIRST scope-authority call hangs
   * until released — the call passes the admission gate but cannot settle,
   * which is precisely the state shutdown must converge.
   */
  function hangingCore(): HangingFixture {
    let open!: () => void;
    const gate = new Promise<void>((resolve) => {
      open = resolve;
    });
    let held = false;
    const authority: MemoryScopeAuthority<{ userId: string }> = {
      async scopes(actor) {
        if (!held) {
          held = true;
          await gate;
        }
        return [
          {
            kind: 'personal',
            id: actor.userId,
            label: 'Personal',
            writable: true,
            accountId: actor.userId,
            tenantId: 'tenant'
          }
        ];
      }
    };
    const engine = { query: async () => ({ rows: [], changes: 0 }) } as unknown as StorageEngine;
    return { core: new CoreMemory(engine, authority, new CallGate()), open };
  }

  const viewOf = (userId: string) => [
    { kind: 'personal', id: userId, label: 'Personal', writable: true }
  ];

  it('closes admission once; drain waits for the admitted call to settle', async () => {
    const { core, open } = hangingCore();
    const inflight = core.scopes({ userId: 'user-1' });
    // Admission already passed synchronously; close() stops later calls only.
    core.close();
    await expect(core.scopes({ userId: 'user-1' })).rejects.toThrow('core_memory_closed');
    await expect(
      core.list({ userId: 'user-1' }, { kind: 'personal', id: 'user-1' })
    ).rejects.toThrow('core_memory_closed');

    let drained = false;
    const draining = core.drain().then(() => {
      drained = true;
    });
    await Promise.resolve();
    expect(drained).toBe(false);
    open();
    expect(await inflight).toEqual(viewOf('user-1'));
    await draining;
    expect(drained).toBe(true);
    // A drained, closed instance settles drain() immediately — no second wait.
    await expect(core.drain()).resolves.toBeUndefined();
  });

  it('releases the one engine instance through the Cordis host on teardown', async () => {
    const { core, open } = hangingCore();
    const ctx = new Context();
    const fiber = await ctx.plugin(createMemoryPlugin({ core }), {});
    try {
      const host = ctx.memory as CoreMemoryHost;
      expect(host.core).toBe(core);
      expect(host.closed).toBe(false);

      const inflight = core.scopes({ userId: 'user-2' });
      let released = false;
      const release = host.release().then(() => {
        released = true;
      });
      // release() closed admission synchronously before draining.
      expect(host.closed).toBe(true);
      await expect(core.scopes({ userId: 'user-2' })).rejects.toThrow('core_memory_closed');
      await Promise.resolve();
      expect(released).toBe(false);

      open();
      expect(await inflight).toEqual(viewOf('user-2'));
      await release;
      expect(released).toBe(true);
    } finally {
      await fiber.dispose();
    }
  });
});

it('publishes embedded MCP roles and tools only while the owning memory port is available', () => {
  let active = true;
  const tools = new NativeAgentTools({
    store: new InMemoryRunStore(),
    memoryCommands: () => (active ? { command: vi.fn() } : null)
  });
  expect(tools.embeddedMcpServices()).toEqual([
    {
      kind: 'embedded',
      role: 'server-and-client',
      serviceKey: 'keeco.memory',
      upstream: 'https://gitee.com/tlaic/link-to-memory',
      version: '0.1.0',
      name: 'LinkeeMem',
      managementPath: '/market/plugins?plugin=linkeemem',
      tools: ['memory.write']
    }
  ]);
  active = false;
  expect(tools.embeddedMcpServices()).toEqual([]);
});
