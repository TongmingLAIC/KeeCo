import { describe, expect, it, vi } from 'vitest';
import { Context } from '@keeco/cordis';
import type {
  CoreMemoryPort,
  MemoryCommands,
  MemoryScopeAuthority,
  ResourceMemoryProvider
} from '@keeco/memory';
import { CallGate, CoreMemory, memoryMaterialDigest } from '@keeco/memory';
import type { StorageEngine } from '@keeco/storage';
import { CoreMemoryHost, createMemoryPlugin, memoryTools } from '@keeco/plugins/memory';
import { joinContextSections } from '@keeco/harness/runtime/context';
import type { ToolRunContext } from '@keeco/harness/runtime/tools';
import {
  CoreMemoryProvider,
  defineNativeToolDefinitions,
  NativeAgentTools,
  PgCoreMemoryProvider,
  type MemoryAuthorityPolicy,
  type ScopedMemoryActor
} from '@keeco/execution-plane';
import {
  createReferenceAssembly,
  projectReferenceAssembly,
  InMemoryRunStore,
  type RunStore
} from '@keeco/agent-runtime';
import { newEntityId } from '@keeco/ids';
import { evidenceFixture } from './fixtures/session-evidence.js';

it('limits a write without a read to creation and keeps the lock out of model arguments', async () => {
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
    expect(command.mock.calls[0]?.[1]).toMatchObject({
      text: '',
      forget: false,
      expectedRevision: 0
    });
    await expect(
      tools.invokeTool(
        'memory.write',
        { text: 'blind overwrite', expectedRevision: 7 },
        run,
        undefined,
        { callId: newEntityId() }
      )
    ).rejects.toThrow();
    expect(command).toHaveBeenCalledTimes(1);
  } finally {
    await tools.close();
  }
});

it('recovers only the complete memory revision visible when the native call was proposed', async () => {
  const { run } = await evidenceFixture();
  run.executionKind = 'harness';
  const command = vi.fn<MemoryCommands['command']>(async () => ({
    id: 'record',
    revision: 3,
    replayed: false
  }));
  const [write] = memoryTools({ memoryCommands: () => ({ command }) });
  const [tool] = defineNativeToolDefinitions({
    specs: [
      {
        id: 'memory.write',
        description: 'write',
        schema: { type: 'object' },
        sideEffect: 'idempotent'
      }
    ],
    runFor: async () => run,
    invoke: (_id, ...args) => write!.run(...args)
  });
  const document = { recordId: 'record', revision: 2, parts: 2 };
  const materials = ['A', 'B'].map((text, i) => ({
    source: {
      provider: 'keeco.memory',
      resourceType: 'team',
      id: 'record',
      part: 'body:' + i,
      revision: '2',
      digest: memoryMaterialDigest(text)
    },
    label: 'team',
    visibility: 'resource',
    form: 'original',
    mediaType: 'text/plain',
    text
  }));
  const content = (parts: number) =>
    JSON.stringify({
      format: 'keeco.resource-memory.v1',
      scope: { kind: 'resource', tenantId: 'tenant', userId: 'owner', sessionId: 'session' },
      trust: 'reference',
      materials: materials.slice(0, parts)
    });
  const snapshot = (parts: number, version = document, body = content(parts)) => {
    const request = { runId: run.id };
    const assembly = createReferenceAssembly(request, [
      {
        id: 'keeco.memory-write-policy',
        version: '1',
        content: JSON.stringify({
          scopes: [{ kind: 'team', id: 'group', enabled: true, document: version }]
        })
      },
      { id: 'keeco.core-memory', version: '5', content: body }
    ]);
    const text = projectReferenceAssembly(request, assembly)
      .transcript.map((entry) => entry.content)
      .join('\n\n');
    const sections = [{ name: 'keeco-context:references', text }];
    return {
      role: 'user',
      source: { kind: 'runtime-context', form: 'snapshot', sections },
      content: [{ type: 'text', text: joinContextSections(sections) }]
    };
  };
  const call = (name: string) => ({
    role: 'assistant',
    content: [{ type: 'tool-call', name, id: name }]
  });
  const execute = (messages: unknown[]) =>
    tool!.execute({ scope: 'team', text: 'A + B + C' }, {
      signal: new AbortController().signal,
      callId: 'memory.write',
      agent: { session: { deriveMessages: () => structuredClone(messages) } }
    } as unknown as ToolRunContext);
  const proposal = call('memory.write');
  const cleared = { role: 'user', source: { kind: 'runtime-context' }, content: [] };
  await expect(execute([snapshot(1), proposal, snapshot(2)])).rejects.toMatchObject({
    code: 'memory_conflict'
  });
  await expect(execute([snapshot(2), cleared, proposal])).rejects.toMatchObject({
    code: 'memory_conflict'
  });
  await expect(
    execute([snapshot(2, document, 'private broken payload'), proposal])
  ).rejects.toMatchObject({
    code: 'memory_invalid',
    message: 'memory_invalid'
  });
  expect(command).not.toHaveBeenCalled();
  await execute([snapshot(2), proposal, cleared]);
  const earlierRead = [
    call('memory.read'),
    {
      role: 'tool',
      toolCallId: 'memory.read',
      content: [{ type: 'text', text: JSON.stringify({ text: content(2) }) }]
    }
  ];
  await expect(
    execute([...earlierRead, snapshot(0, { ...document, revision: 3, parts: 0 }), proposal])
  ).rejects.toMatchObject({ code: 'memory_conflict' });
  await execute([...earlierRead, snapshot(1), proposal]);
  expect(command).toHaveBeenCalledTimes(2);
  for (const [, target] of command.mock.calls)
    expect(target).toMatchObject({
      expectedScopeId: 'group',
      expectedRecordId: 'record',
      expectedRevision: 2
    });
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

it.each(['audience', 'project', 'account', 'cancellation'] as const)(
  'withholds private memory and write baselines across a mid-read %s change',
  async (change) => {
    const controller = new AbortController();
    const request = { tenantId: 't', userId: 'u', sessionId: 's', signal: controller.signal };
    const scope = { kind: 'project' as const, id: 'a', label: 'Project', writable: true };
    const current = {
      id: 'r',
      revision: 3,
      scope,
      body: 'private note',
      enabled: true,
      private: true
    };
    let completed = false;
    const loaded = () => {
      completed = true;
      if (change === 'cancellation') controller.abort(new Error('stopped'));
    };
    const core = {
      currentMany: async () => {
        loaded();
        return [current];
      },
      recordScopes: async () => {
        loaded();
        return [{ id: current.id, scope, private: current.private }];
      },
      document: async () => {
        loaded();
        return { ...current, memory: { text: current.body } };
      }
    } as unknown as CoreMemoryPort<ScopedMemoryActor>;
    const provider = new CoreMemoryProvider(core, {
      destination: async () => ({
        actor: {
          account: {
            kind: 'account-session',
            accountId: completed && change === 'account' ? 'b' : 'a',
            sessionId: 'auth'
          }
        },
        scopes: completed && change === 'project' ? [{ ...scope, id: 'b' }] : [scope],
        privateTask: !(completed && change === 'audience')
      }),
      write: vi.fn()
    });
    const observe = vi.fn();
    const reason = change === 'cancellation' ? 'stopped' : 'memory_denied';
    await expect(provider.readMaterials(request, observe)).rejects.toThrow(reason);
    expect(observe).not.toHaveBeenCalled();
    completed = false;
    await expect(provider.readDocument(request, 'project')).rejects.toThrow(reason);
    completed = false;
    await expect(provider.writePolicy(request)).rejects.toThrow(reason);
    completed = false;
    await expect(
      provider.authorizeHistory(request, {
        format: 'keeco.resource-memory.v1',
        scope: { kind: 'resource', tenantId: 't', userId: 'u', sessionId: 's' },
        trust: 'reference',
        materials: [
          {
            label: scope.label,
            visibility: 'private',
            form: 'original',
            mediaType: 'text/plain',
            text: current.body,
            source: {
              provider: 'keeco.memory',
              resourceType: scope.kind,
              id: current.id,
              part: 'body',
              revision: String(current.revision),
              digest: memoryMaterialDigest(current.body)
            }
          }
        ]
      })
    ).rejects.toThrow(reason);
  }
);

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
