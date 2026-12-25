import { assert, expect, it, vi } from 'vitest';
import type { SessionOwnershipRecord } from '@keeco/harness';
import {
  AgentRunBridge,
  HarnessBootstrap,
  defineNativeToolDefinitions,
  offeredInSession,
  sessionPluginComposition
} from '@keeco/execution-plane';
import type {
  BoundSessionPlugin,
  BoundTool,
  ExecutionBinding,
  ExecutionTarget
} from '@keeco/agent-runtime';
import { definePlugin, type Call } from '@keeco/kernel-api';
import type { Principal } from '@keeco/contracts';
import type { ToolRuntime } from '@keeco/harness/runtime/tools';
import { ToolRuntime as ScopedTools } from '@keeco/harness/runtime/tools';
import { SystemPrompt } from '@keeco/harness/runtime/context';
import { Context } from '@keeco/cordis';
import { createScope } from '@keeco/harness/runtime/scope';
import { assembleContextFor } from '@keeco/harness/runtime/agent';
import {
  FixtureSessionTable,
  MemoryRunLedger,
  createMemoryPersistencePlugin,
  fixtureResolver
} from './fixtures/dsh-run-path/helpers.js';

it('settles an incompatible sealed adapter before releasing its writer instead of retrying forever', async () => {
  const table = new FixtureSessionTable();
  const ledger = new MemoryRunLedger({ table });
  ledger.seedRun('incompatible');
  const failed = vi.fn(async (ownership: SessionOwnershipRecord, _reason: string) => {
    expect(ledger.claimFacts(ownership.runtimeSessionId)).toMatchObject({
      fence: ownership.writerFence,
      released: false
    });
    return true;
  });
  const host = new HarnessBootstrap({ role: 'api', ownerId: 'composition-test' });
  const generation = await host.mount({
    role: 'api',
    ownerId: 'composition-test',
    publicationId: 'publication',
    entries: [{ id: 'persistence', name: 'persistence' }],
    moduleResolver: fixtureResolver(
      new Map([['persistence', createMemoryPersistencePlugin('persistence', [], table)]])
    )
  });
  const bridge = new AgentRunBridge(
    generation,
    Object.assign(ledger, { failUnrecoverableRun: failed }),
    undefined,
    undefined,
    (binding) =>
      sessionPluginComposition(
        binding,
        [],
        async () => {
          throw new Error('No dispatch before initialization');
        },
        async () => {
          throw new Error('No module resolution');
        }
      )
  );
  try {
    await expect(
      bridge.start({
        ownership: {
          tenantId: 'tenant',
          conversationId: 'incompatible',
          runId: 'incompatible',
          runtimeSessionId: 'incompatible',
          publicationId: 'publication',
          generationId: generation.id,
          createdAt: new Date().toISOString()
        },
        agentOptions: { provider: 'unused', model: 'unused' },
        resume: false,
        executionBinding: {
          tools: [
            {
              capability: 'connector.unavailable.read',
              capabilityVersion: '2.0.0',
              plugin: null,
              operations: ['read'],
              connector: { connectorId: 'unavailable', connectionId: 'explicit-selection' }
            }
          ]
        } as unknown as ExecutionBinding
      })
    ).rejects.toThrow('session_plugin_adapter_changed');
    expect(failed).toHaveBeenCalledOnce();
    expect(failed.mock.calls[0]?.[1]).toBe('会话工具配置已变更或不可用，请重新发送消息。');
    expect(ledger.claimFacts('incompatible')?.released).toBe(true);
    expect(ledger.events).not.toContain('provider');
  } finally {
    await bridge.dispose();
    await host.close();
  }
});

it.each(['missing', 'version', 'throws', 'schema'] as const)(
  'isolates an optional connector with %s failure while retaining healthy tools and sealed pins',
  async (failure) => {
    const scope = new Context();
    const recovered = new Context();
    let healthy = false;
    const invoked = vi.fn(async () => {
      throw new Error('Tool dispatch is not part of setup');
    });
    const target = {
      id: 'connector-target',
      kind: 'local-trusted',
      trusted: true,
      canExecute: () => true,
      execute: invoked,
      describeCapability(id: string) {
        if (id.endsWith('.broken') && !healthy) {
          if (failure === 'missing') return null;
          if (failure === 'throws') throw Error('private-provider-error');
        }
        return {
          id,
          version: id.endsWith('.broken') && !healthy && failure === 'version' ? '3' : '2',
          sideEffect: 'none',
          inputSchema:
            id.endsWith('.broken') && !healthy && failure === 'schema'
              ? undefined
              : { type: 'object', properties: {}, additionalProperties: false }
        };
      }
    } as unknown as ExecutionTarget;
    const binding = {
      agent: null,
      tools: ['broken', 'healthy'].map((operation) => ({
        capability: `connector.calendar.${operation}`,
        capabilityVersion: '2',
        plugin: null,
        operations: [operation],
        connector: { connectorId: 'calendar', unbound: true }
      }))
    } as unknown as ExecutionBinding;
    const before = structuredClone(binding);
    const mount = async (ctx: Context) => {
      await ctx.plugin(SystemPrompt, { includeHarnessIdentity: false });
      await ctx.plugin(ScopedTools);
      for (const plugin of await sessionPluginComposition(
        binding,
        [target],
        async () => {
          throw Error('No run dispatch');
        },
        async () => {
          throw Error('No module resolution');
        }
      ))
        await ctx.plugin(plugin);
    };
    try {
      await mount(scope);
      expect(scope.tools.schemas().map((tool) => tool.name)).toEqual([
        'connector.calendar.healthy'
      ]);
      const assembly = await scope.systemPrompt.assemble({});
      const context = JSON.stringify(assembly);
      expect(context).toContain('connector.calendar.broken');
      expect(context).toContain('unavailable');
      expect(context).not.toContain('private-provider-error');
      expect(binding).toEqual(before);
      expect(invoked).not.toHaveBeenCalled();
      // A later healthy scope can use the original version without removing or
      // reselecting the plugin; existing sealed pins remain unchanged.
      healthy = true;
      await mount(recovered);
      expect(recovered.tools.schemas().map((tool) => tool.name)).toEqual([
        'connector.calendar.broken',
        'connector.calendar.healthy'
      ]);
      expect(JSON.stringify(await recovered.systemPrompt.assemble({}))).not.toContain(
        'unavailable'
      );
      expect(binding).toEqual(before);
    } finally {
      await scope.fiber.dispose();
      await recovered.fiber.dispose();
    }
  }
);

it.each(['agent', 'agentDebug', 'graph'] as const)(
  'retains strict dependencies for %s even when a connector is unbound',
  async (dependency) => {
    const ctx = new Context();
    try {
      await ctx.plugin(SystemPrompt, { includeHarnessIdentity: false });
      await ctx.plugin(ScopedTools);
      const plugins = await sessionPluginComposition(
        {
          [dependency]: {},
          tools: [
            {
              capability: 'connector.calendar.read',
              capabilityVersion: '2',
              operations: ['read'],
              connector: { connectorId: 'calendar', unbound: true }
            }
          ]
        } as unknown as ExecutionBinding,
        [],
        async () => {
          throw Error('No dispatch');
        },
        async () => {
          throw Error('No module resolution');
        }
      );
      await expect(ctx.plugin(plugins[0]!)).rejects.toThrow('session_plugin_adapter_changed');
      expect(ctx.tools.schemas()).toEqual([]);
    } finally {
      await ctx.fiber.dispose();
    }
  }
);

it.each(['cordis', 'connector'] as const)(
  'mounts %s tools in one Agent Cordis scope and releases them without leaking to siblings',
  async (kind) => {
    const table = new FixtureSessionTable();
    const ledger = new MemoryRunLedger({ table });
    ledger.seedRun('selected');
    ledger.seedRun('other');
    ledger.seedRun('second-selected');
    const modules: Context[] = [];
    const promptEvents: string[] = [];
    const validations: string[] = [];
    const host = new HarnessBootstrap({ role: 'api', ownerId: 'composition-test' });
    const generation = await host.mount({
      role: 'api',
      ownerId: 'composition-test',
      publicationId: 'publication',
      entries: [{ id: 'persistence', name: 'persistence' }],
      moduleResolver: fixtureResolver(
        new Map([['persistence', createMemoryPersistencePlugin('persistence', [], table)]])
      )
    });
    const capability = {
      id: kind === 'connector' ? 'connector.fixture.read' : 'fixture.compose',
      version: '1',
      sideEffect: 'none' as const,
      inputSchema: {
        type: 'object',
        properties: { operation: { type: 'string', enum: ['read', 'write'] } },
        required: ['operation']
      }
    };
    const target = {
      id: 'fixture',
      kind: 'local-trusted',
      trusted: true,
      canExecute: (id: string) => [capability.id, 'tools.load'].includes(id),
      execute: async () => {
        throw Error('not invoked');
      },
      describeCapability: (id: string) =>
        id === capability.id
          ? capability
          : id === 'tools.load'
            ? { ...capability, id, inputSchema: { type: 'object', properties: {} } }
            : null
    } as ExecutionTarget;
    const binding = {
      bindingId: 'run-composition',
      principal: {
        tenantId: 'tenant',
        workspaceId: 'workspace',
        subject: { kind: 'user', id: 'user' },
        source: 'http-session',
        delegatedBy: null
      },
      pluginComposition:
        kind === 'cordis'
          ? [
              {
                selection: {
                  cordis: { sourceNamespace: 'fixture', packageKey: 'renamable-plugin' },
                  operations: ['fixture.compose#read']
                },
                version: '1',
                entry: { id: 'plugin', name: 'plugin' },
                provide: [],
                inject: ['systemPrompt', 'sessionCapabilities']
              }
            ]
          : [],
      tools: [
        { capability: 'tools.load', capabilityVersion: '1', plugin: null, operations: [] },
        {
          capability: capability.id,
          capabilityVersion: capability.version,
          plugin: null,
          operations: ['read'],
          ...(kind === 'cordis'
            ? {
                cordis: {
                  sourceNamespace: 'fixture',
                  packageKey: 'renamable-plugin',
                  version: '1',
                  selectionOperations: ['fixture.compose#read']
                }
              }
            : {
                connector: {
                  connectorId: 'fixture',
                  connectionId: null,
                  unbound: true,
                  ownerAccountId: null,
                  visibility: 'personal',
                  accountLabel: null,
                  grantedOperations: ['read']
                }
              })
        }
      ]
    } as unknown as ExecutionBinding;
    const bridge = new AgentRunBridge(generation, ledger, undefined, undefined, (value) =>
      sessionPluginComposition(
        value,
        [target],
        async () => {
          throw Error('not invoked');
        },
        async () => ({
          id: 'plugin',
          name: 'plugin',
          plugin: {
            inject: ['systemPrompt', 'sessionCapabilities'],
            apply(ctx) {
              const value = modules.length ? 'B' : 'A';
              modules.push(ctx);
              expect(ctx.get('agentLoop')).toBeUndefined();
              expect(ctx.root.get('sessionPersistence')).toBeUndefined();
              ctx.provide('sessionPrivate', value);
              ctx.systemPrompt.section({ name: 'session-only', order: 10, text: () => value });
              ctx.systemPrompt.context({
                name: 'session-context',
                order: 10,
                text: () => ({
                  text: value,
                  validate: async () => {
                    validations.push(value);
                  }
                })
              });
              ctx.on(
                'system-prompt/assemble',
                async (assembly, context, next) => {
                  expect(context.agent).toBeUndefined();
                  expect(assembly.sections.map((section) => section.name)).toEqual([
                    'session-only'
                  ]);
                  promptEvents.push(value);
                  return next();
                },
                { global: true }
              );
              const port = ctx.get('sessionCapabilities');
              assert(port, 'Expected an injected Session capability registry');
              port.register(ctx, [capability.id], { initiallyVisible: [capability.id] });
            }
          }
        })
      )
    );
    const start = (id: string, selected: boolean) =>
      bridge.start({
        ownership: {
          tenantId: 'tenant',
          conversationId: id,
          runId: id,
          runtimeSessionId: id,
          publicationId: 'publication',
          generationId: generation.id,
          createdAt: new Date().toISOString()
        },
        agentOptions: { provider: 'unused', model: 'unused' },
        resume: false,
        ...(selected
          ? {
              sessionContext: {
                sessionId: id,
                policyRevision: 0,
                digest: id,
                sourceInputSeq: 0,
                sections: []
              },
              executionBinding: binding
            }
          : {})
      });
    try {
      const selected = await start('selected', true);
      const other = await start('other', false);
      const tools = generation.internalContext().get('tools') as ToolRuntime;
      expect(tools.schemas().map((tool) => tool.name)).not.toContain(capability.id);
      expect(tools.schemas(other.agent).map((tool) => tool.name)).not.toContain(capability.id);
      expect(
        tools.schemas(selected.agent).find((tool) => tool.name === capability.id)?.parameters
      ).toMatchObject({ properties: { operation: { enum: ['read'] } } });
      const selectedPrompt = await selected.agent.ctx.systemPrompt.assemble(
        assembleContextFor(selected.agent)
      );
      if (kind === 'cordis')
        expect(selectedPrompt.tools.map((tool) => tool.name)).toContain(capability.id);
      const otherPrompt = await other.agent.ctx.systemPrompt.assemble(
        assembleContextFor(other.agent)
      );
      expect(otherPrompt.tools.map((tool) => tool.name)).not.toContain(capability.id);
      if (kind === 'cordis') {
        const second = await start('second-selected', true);
        promptEvents.length = 0;
        const assemble = (run: typeof selected) =>
          run.agent.ctx.systemPrompt.assemble(assembleContextFor(run.agent));
        expect(
          (await assemble(selected)).sections.find((row) => row.name === 'session-only')?.text
        ).toBe('A');
        const b = await assemble(second);
        expect(b.sections.find((row) => row.name === 'session-only')?.text).toBe('B');
        expect(b.contexts.find((row) => row.name === 'session-context')?.text).toBe('B');
        expect(promptEvents).toEqual(['A', 'B']);
        validations.length = 0;
        await b.validate?.();
        expect(validations).toEqual(['B']);
        expect(modules.map((ctx) => ctx.get('sessionPrivate'))).toEqual(['A', 'B']);
        expect(generation.internalContext().get('sessionPrivate')).toBeUndefined();
        const beforeWithdrawal = await assemble(selected);
        const [firstModule, secondModule] = modules;
        assert(firstModule && secondModule, 'Expected both Session module contexts');
        const port = firstModule.get('sessionCapabilities');
        assert(port, 'Expected an injected Session capability registry');
        expect(Object.keys(port)).toEqual(['register']);
        expect(() => port.register(secondModule, [capability.id])).toThrow('owner_mismatch');
        await selected.dispose();
        await expect(beforeWithdrawal.validate!()).rejects.toThrow('withdrawn');
        expect(() => port.register(firstModule, [capability.id])).toThrow('owner_mismatch');
        expect(firstModule.root.get('sessionPrivate')).toBeUndefined();
        expect(secondModule.root.get('sessionPrivate')).toBe('B');
        expect(tools.schemas(selected.agent).map((tool) => tool.name)).not.toContain(capability.id);
        const remaining = await assemble(second);
        expect(remaining.sections.find((row) => row.name === 'session-only')?.text).toBe('B');
        expect(remaining.tools.map((tool) => tool.name)).toContain(capability.id);
        expect(promptEvents).toEqual(['A', 'B', 'A', 'B']);
      }
      await bridge.dispose();
      expect(tools.schemas(selected.agent).map((tool) => tool.name)).not.toContain(capability.id);
    } finally {
      await bridge.dispose();
      await host.close();
    }
  }
);

it('mounts only the requested default installation and shares concurrent loads in its scope', async () => {
  const root = new Context();
  const agent = { ctx: root, session: { workingEvents: () => [] } };
  const scope = createScope(root, agent);
  const selection = (key: string) => ({
    cordis: { sourceNamespace: 'fixture', packageKey: key },
    operations: [key]
  });
  const keys = ['community.search', 'klein.compile', 'ruoyi.inspect', 'data.query'];
  const modules = keys.filter((key) => key !== 'ruoyi.inspect');
  const tools: BoundTool[] = modules.map((key) => ({
    capability: key,
    capabilityVersion: '1',
    operations: [],
    plugin: null,
    cordis: { ...selection(key).cordis, version: '1', selectionOperations: [key] },
    sessionPlugin: selection(key)
  }));
  tools.push(
    {
      capability: 'ruoyi.inspect',
      capabilityVersion: '1',
      operations: ['read'],
      automaticSessionPlugin: true,
      sessionPlugin: { installationId: 'ruoyi', controlVersion: 1, operations: ['read'] },
      plugin: {
        installationId: 'ruoyi',
        installationControlVersion: 1,
        packageKey: 'ruoyi',
        packageVersion: '1.0',
        packageDigest: 'a'.repeat(64)
      }
    },
    { capability: 'tools.load', capabilityVersion: '1', operations: [], plugin: null }
  );
  const rows = modules.map((key) => ({
    onDemand: true as const,
    selection: selection(key),
    version: '1',
    entry: { id: key, name: key },
    provide: [],
    inject: ['sessionCapabilities', 'systemPrompt']
  }));
  const unexpectedDispatch = async (): Promise<never> => {
    throw new Error('no business dispatch');
  };
  const target: ExecutionTarget = {
    id: 'test',
    kind: 'local-trusted',
    trusted: true,
    canExecute: (id) => keys.includes(id),
    execute: unexpectedDispatch,
    describeCapability: (id: string) => ({
      id,
      version: '1',
      sideEffect: 'none',
      run: unexpectedDispatch,
      inputSchema: { type: 'object', properties: {} }
    })
  };
  const resolve = vi.fn(async ({ entry }: BoundSessionPlugin) => ({
    id: entry.id,
    name: entry.name,
    plugin: {
      inject: ['sessionCapabilities', 'systemPrompt'],
      apply(ctx: Context) {
        ctx.systemPrompt.section({ name: entry.name, text: entry.name, order: 10 });
        const port = ctx.get('sessionCapabilities');
        assert(port, 'Expected an injected Session capability registry');
        port.register(ctx, [entry.id]);
      }
    }
  }));
  try {
    await root.plugin(SystemPrompt);
    await root.plugin(ScopedTools);
    const adapters = await sessionPluginComposition(
      {
        bindingId: 'default-plugins',
        tools,
        pluginComposition: rows
      } as unknown as ExecutionBinding,
      [target],
      unexpectedDispatch,
      resolve
    );
    for (const adapter of adapters) await scope.ctx.plugin(adapter);
    expect(root.tools.schemas(agent)).toEqual([]);
    expect(resolve).not.toHaveBeenCalled();
    const load = defineNativeToolDefinitions({
      specs: [
        { id: 'tools.load', schema: { type: 'object' }, description: 'lookup', sideEffect: 'none' }
      ],
      runFor: async () => ({ binding: { tools, pluginComposition: rows }, input: {} }) as never,
      invoke: async (_id, args, _run, _signal, dispatch) => {
        expect(dispatch?.toolCatalog?.map((tool) => tool.id).sort()).toEqual([...keys].sort());
        return { toolDiscovery: 'catalog-v2', loadedTools: args.names };
      }
    })[0]!;
    const exec = { agent, callId: 'lookup', signal: AbortSignal.timeout(3000) } as never;
    await Promise.all([
      load.execute({ names: ['data.query'] }, exec),
      load.execute({ names: ['data.query'] }, exec)
    ]);
    expect(resolve.mock.calls.map(([row]) => row.entry.name)).toEqual(['data.query']);
    expect(root.tools.schemas(agent).map((tool) => tool.name)).toEqual(['data.query']);
    await load.execute({ names: ['ruoyi.inspect'] }, exec);
    expect(
      root.tools
        .schemas(agent)
        .map((tool) => tool.name)
        .sort()
    ).toEqual(['data.query', 'ruoyi.inspect']);
    expect(root.tools.schemas()).toEqual([]);
  } finally {
    await scope.dispose();
    await root.fiber.dispose();
  }
});

it('gives a kernel plugin a live Call for each prompt and only the session capabilities', async () => {
  const principal = {
    kind: 'agent-run',
    runId: 'run',
    delegationId: 'delegation',
    scope: { tenantId: 'tenant', userId: 'user' },
    initiator: {
      kind: 'account',
      accountId: 'account',
      scope: { tenantId: 'tenant', userId: 'user' },
      proof: { kind: 'session', sessionId: 'session' }
    }
  } satisfies Principal;
  let active = true;
  const calls: Call[] = [];
  const plugin = definePlugin({
    name: 'kernel-session',
    inject: ['systemPrompt'],
    apply(ctx) {
      ctx.systemPrompt.section({ name: 'kernel-rule', order: 1, text: 'Keep {{braces}} literal.' });
      ctx.systemPrompt.context({
        name: 'kernel-context',
        order: 1,
        text: async (call) => {
          calls.push(call);
          return `reader ${call.principal.kind}`;
        }
      });
    }
  });
  const binding = {
    bindingId: 'kernel-binding',
    pluginComposition: [
      {
        selection: { cordis: { sourceNamespace: 'fixture', packageKey: 'kernel' }, operations: [] },
        version: '1',
        entry: { id: 'kernel', name: 'kernel-session' },
        provide: [],
        inject: ['systemPrompt']
      }
    ],
    tools: []
  } as unknown as ExecutionBinding;
  const ctx = new Context();
  try {
    await ctx.plugin(SystemPrompt, { includeHarnessIdentity: false });
    await ctx.plugin(ScopedTools);
    for (const entry of await sessionPluginComposition(
      binding,
      [],
      async () => Promise.reject(new Error('no agent in this scope')),
      async () => ({ id: 'kernel', name: 'kernel-session', plugin }),
      undefined,
      undefined,
      { runId: 'run', principalOf: async () => (active ? principal : null) }
    ))
      await ctx.plugin(entry);
    const prompt = JSON.stringify(await ctx.systemPrompt.assemble({}));
    expect(prompt).toContain('Keep {{braces}} literal.');
    expect(prompt).toContain('reader agent-run');
    expect(calls).toMatchObject([{ principal, origin: 'agent' }]);
    active = false;
    await expect(ctx.systemPrompt.assemble({})).rejects.toMatchObject({ code: 'denied' });
  } finally {
    await ctx.fiber.dispose();
  }
  expect(offeredInSession(plugin)).toEqual(['systemPrompt']);
  expect(offeredInSession({ name: 'cordis', apply() {} })).toContain('sessionCapabilities');
});
