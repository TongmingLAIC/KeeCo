import { composeToolCatalog } from '@keeco/plugins/catalog/portable';
import { fixtureResolver } from './fixtures/dsh-run-path/helpers.js';
import { describe, expect, it, vi } from 'vitest';
import { Context } from '@keeco/cordis';
import { InMemoryRunStore } from '@keeco/agent-runtime';
import { SystemPrompt } from '@keeco/harness/runtime/context';
import { createScope } from '@keeco/harness/runtime/scope';
import { ToolRuntime, type ToolDefinition } from '@keeco/harness/runtime/tools';
import {
  HarnessBootstrap,
  createNativeAgentToolsPlugin,
  capabilityPlugins,
  SystemCapabilityCatalog,
  createRunToolApprovalPolicy
} from '@keeco/execution-plane';
import { registerNativeTools } from '../packages/execution-plane/src/harness/native-tool-bridge.js';
import { permissionControl } from './helpers/permission-policy.js';

const definition = (name: string): ToolDefinition => ({
  name,
  description: 'Find accessible records',
  parameters: { type: 'object', properties: {}, additionalProperties: false },
  executionPin: { capability: name },
  sideEffect: 'none',
  output: { schema: { type: 'object' } as Record<string, unknown>, render: () => [] },
  execute: async () => ({ ok: true })
});

describe('one capability plugin registration and permission boundary', () => {
  it('attributes exact registered names and accepts a replacement without changing dispatch', () => {
    const plugin = (id: string) => ({
      groups: [{ provider: { id, name: id }, capabilities: ['sketch.draw', 'sketch.erase'] }]
    });
    const tools = [definition('sketch.draw'), definition('sketch.erase')];
    const explicit = { id: 'external', name: 'External', kind: 'plugin' as const };
    for (const name of ['draw-a', 'draw-b']) {
      const catalog = composeToolCatalog([plugin(name)]);
      const groups = capabilityPlugins(tools, catalog);
      expect(groups.map((group) => group.provider)).toEqual([{ id: name, name, kind: 'builtin' }]);
      expect(groups[0]?.tools).toEqual(
        tools.map((tool) => ({ ...tool, capabilityProvider: groups[0]!.provider }))
      );
      expect(
        capabilityPlugins(
          [{ ...definition('sketch.draw'), capabilityProvider: explicit }],
          catalog
        )[0]?.provider
      ).toBe(explicit);
    }
    const removed = capabilityPlugins([definition('knowledge.search')], composeToolCatalog([]));
    expect(removed[0]?.provider).toEqual({
      id: 'knowledge.search',
      name: 'knowledge.search',
      kind: 'plugin'
    });
    expect(() => composeToolCatalog([plugin('draw-a'), plugin('draw-b')])).toThrow(
      /duplicate tool/
    );
    const [unknown] = capabilityPlugins([
      { ...definition('backoffice.example'), display: { provider: '会话管理', operation: '创建' } }
    ]);
    expect(unknown?.provider).toEqual({
      kind: 'plugin',
      id: 'backoffice.example',
      name: 'backoffice.example'
    });
  });

  it('matches scoped enumeration through restrictions, shadows and live replacements', async () => {
    const root = new Context();
    try {
      await root.plugin(SystemPrompt);
      await root.plugin(ToolRuntime);
      const parent = {};
      const child = {};
      const sibling = {};
      const outer = createScope(root, parent);
      const inner = createScope(outer.ctx, child, { parent });
      createScope(outer.ctx, sibling, { parent });
      const parentTools = outer.ctx.get('tools')!;
      const childTools = inner.ctx.get('tools')!;
      const check = () => {
        for (const scope of [undefined, parent, child, sibling]) {
          const visible = root.tools.definitions(scope);
          for (const name of ['read', 'write', 'missing'])
            expect(root.tools.get(name, scope)).toBe(visible.find((tool) => tool.name === name));
        }
      };
      const remove = root.tools.register(definition('read'));
      root.tools.register(definition('write'));
      const shadow = definition('read');
      const unshadow = parentTools.register(shadow);
      const allow = parentTools.restrict({ allow: ['read'] });
      const deny = childTools.restrict({ deny: ['read'] });
      const local = definition('write');
      const retract = childTools.register(local);
      check();
      expect(root.tools.get('write', child)).toBe(local);
      expect(root.tools.get('read', child)).toBeUndefined();
      expect(root.tools.get('read', sibling)).toBe(shadow);
      retract();
      deny();
      check();
      expect(root.tools.get('write', child)).toBeUndefined();
      expect(root.tools.get('read', child)).toBe(shadow);
      unshadow();
      allow();
      remove();
      check();
      const replacement = definition('read');
      root.tools.register(replacement);
      check();
      expect(root.tools.get('read', child)).toBe(replacement);
    } finally {
      await root.fiber.dispose();
    }
  });

  it('packages existing handlers by provider without changing schemas or creating another executor', () => {
    const tools = [
      definition('knowledge.search'),
      definition('organization.people.search'),
      definition('project.create'),
      { ...definition('session.create'), display: { provider: '会话管理', operation: '创建' } },
      definition('browser.open')
    ];
    const plugins = capabilityPlugins(tools);
    expect(plugins.map((p) => p.provider.id)).toEqual([
      '@keeco/knowledge',
      '@keeco/identity-directory',
      '@keeco/plugins/projects',
      '@keeco/session-management',
      'browser-use'
    ]);
    for (const plugin of plugins)
      for (const tool of plugin.tools) {
        const original = tools.find((t) => t.name === tool.name)!;
        expect(tool.execute).toBe(original.execute);
        expect(tool.parameters).toBe(original.parameters);
        expect(tool.executionPin).toBe(original.executionPin);
        expect(tool.capabilityProvider).toEqual(plugin.provider);
      }
  });

  it('discovers, authorizes, executes and retracts the actual plugin tool in the same runtime', async () => {
    const ctx = new Context();
    try {
      await ctx.plugin(SystemPrompt);
      await ctx.plugin(ToolRuntime);
      const catalog = new SystemCapabilityCatalog(() => ctx.tools.definitions());
      let allowed = false;
      const check = vi.fn(async () =>
        allowed ? { kind: 'allow' as const } : { kind: 'deny' as const, reason: 'off' }
      );
      const request = vi.fn();
      const permission = { check, request };
      ctx.provide('approval', permission);
      expect(ctx.get('approval')).toBe(permission);
      expect(ctx.get('permission')).toBeUndefined();
      const execute = vi.fn(async () => ({ ok: true }));
      const tool = {
        ...definition('extension.search'),
        capabilityProvider: { id: 'example-search', name: '资料搜索插件', kind: 'plugin' as const },
        execute
      };
      const plugin = ctx.plugin({
        name: 'example-search',
        inject: ['tools'],
        apply(pluginCtx) {
          pluginCtx.tools.register(tool);
        }
      });
      await plugin;
      expect(catalog.list()).toMatchObject([
        { id: 'extension.search', registered: true, provider: tool.capabilityProvider }
      ]);
      const invoke = () =>
        ctx.tools.execute({
          callId: 'call' as never,
          name: tool.name,
          arguments: {},
          signal: new AbortController().signal
        });
      expect((await invoke()).isError).toBe(true);
      expect(execute).not.toHaveBeenCalled();
      allowed = true;
      expect((await invoke()).isError).not.toBe(true);
      expect(execute).toHaveBeenCalledTimes(1);
      expect(request).not.toHaveBeenCalled();
      allowed = false;
      expect((await invoke()).isError).toBe(true);
      expect(execute).toHaveBeenCalledTimes(1);
      await plugin.dispose();
      expect(catalog.list()).toEqual([]);
      expect((await invoke()).isError).toBe(true);
      expect(execute).toHaveBeenCalledTimes(1);
    } finally {
      await ctx.fiber.dispose();
    }
  });

  it('marks withdrawn declarations unavailable and rolls back a partially registered bundle', async () => {
    const ctx = new Context();
    try {
      await ctx.plugin(SystemPrompt);
      await ctx.plugin(ToolRuntime);
      const catalog = new SystemCapabilityCatalog(() => ctx.tools.definitions());
      const tool = definition('knowledge.search');
      catalog.register([tool]);
      expect(catalog.list()[0]?.registered).toBe(false);
      const remove = registerNativeTools(ctx, [tool]);
      expect(catalog.list()[0]?.registered).toBe(true);
      expect(() => registerNativeTools(ctx, [definition('project.create'), tool])).toThrow();
      expect(ctx.tools.get('project.create')).toBeUndefined();
      remove();
      expect(catalog.list()[0]?.registered).toBe(false);
    } finally {
      await ctx.fiber.dispose();
    }
  });

  it('uses one bootstrap entry for built-ins and plugin registrations across mount and withdrawal', async () => {
    const bootstrap = new HarnessBootstrap({ role: 'api', ownerId: 'capability-plugin-test' });
    const removeBuiltin = bootstrap.registerCapabilityTools([definition('project.create')]);
    try {
      const generation = await bootstrap.mount({
        role: 'api',
        ownerId: 'capability-plugin-test',
        publicationId: 'capability-plugin-test',
        entries: [],
        moduleResolver: fixtureResolver(new Map())
      });
      const runtime = generation.internalContext().get('tools') as ToolRuntime;
      expect(
        bootstrap.capabilityCatalog.list().find((c) => c.id === 'project.create')
      ).toMatchObject({ registered: true, provider: { id: '@keeco/plugins/projects' } });
      const removePlugin = bootstrap.registerCapabilityPlugin({
        provider: { id: 'search-plugin', name: '搜索插件', kind: 'plugin' },
        tools: [definition('extension.search')]
      });
      expect(runtime.schemas().map((c) => c.name)).toContain('extension.search');
      expect(
        bootstrap.capabilityCatalog.list().find((c) => c.id === 'extension.search')
      ).toMatchObject({ registered: true, provider: { id: 'search-plugin' } });
      removePlugin();
      expect(runtime.get('extension.search')).toBeUndefined();
      expect(bootstrap.capabilityCatalog.list().some((c) => c.id === 'extension.search')).toBe(
        false
      );
      removeBuiltin();
      expect(runtime.get('project.create')).toBeUndefined();
      expect(bootstrap.capabilityCatalog.list().some((c) => c.id === 'project.create')).toBe(false);
    } finally {
      removeBuiltin();
      await bootstrap.close();
    }
  });

  it('restores retained contributions after mount failure and generation replacement', async () => {
    const bootstrap = new HarnessBootstrap({ role: 'api', ownerId: 'remount-test' });
    const mount = () =>
      bootstrap.mount({
        role: 'api',
        ownerId: 'remount-test',
        publicationId: 'remount-test',
        entries: [],
        moduleResolver: fixtureResolver(new Map())
      });
    const keep = bootstrap.registerCapabilityTools([definition('project.create')]);
    const conflict = bootstrap.registerCapabilityTools([definition('project.create')]);
    try {
      await expect(mount()).rejects.toThrow();
      expect(bootstrap.capabilityCatalog.list()[0]?.registered).toBe(false);
      conflict();
      const first = await mount();
      expect(first.internalContext().tools.get('project.create')).toBeDefined();
      const withdrawn = bootstrap.registerCapabilityTools([definition('project.read')]);
      expect((await bootstrap.releaseDefault())?.released).toBe(true);
      expect(bootstrap.capabilityCatalog.list().every((c) => !c.registered)).toBe(true);
      withdrawn();
      const second = await mount();
      expect(second.internalContext().tools.get('project.create')).toBeDefined();
      expect(second.internalContext().tools.get('project.read')).toBeUndefined();
      expect(bootstrap.capabilityCatalog.list()).toMatchObject([
        { id: 'project.create', registered: true }
      ]);
    } finally {
      conflict();
      keep();
      await bootstrap.close();
    }
  });

  it('withdraws business plugin tools when their Cordis owner is unmounted', async () => {
    const ctx = new Context();
    const bootstrap = new HarnessBootstrap({ role: 'api', ownerId: 'owner-test' });
    try {
      const fiber = ctx.plugin(createNativeAgentToolsPlugin({ store: new InMemoryRunStore() }));
      await fiber;
      const owner = ctx.nativeAgentTools.target;
      const streaming: string[] = [];
      const dispose = owner.registerCapabilities({
        register: (tools) => {
          for (const tool of tools)
            if (tool.streamingRead && tool.sideEffect === 'none' && tool.isConcurrencySafe?.({}))
              streaming.push(tool.name);
          return bootstrap.registerCapabilityTools(tools);
        },
        runFor: async () => {
          throw new Error('no run');
        }
      });
      expect(streaming).toEqual(['tools.load']);
      expect(bootstrap.capabilityCatalog.list().length).toBeGreaterThan(0);
      await fiber.dispose();
      expect(bootstrap.capabilityCatalog.list()).toEqual([]);
      expect(owner.toolSpecs()).toEqual([]);
      expect(() =>
        owner.registerCapabilities({
          register: () => () => {},
          runFor: async () => {
            throw new Error('no run');
          }
        })
      ).toThrow('closed');
      dispose();
    } finally {
      await ctx.fiber.dispose();
      await bootstrap.close();
    }
  });

  it('never falls back to full access for a withdrawn tool or a changed operation/schema', async () => {
    const run = {
      id: 'run',
      tenantId: 'tenant',
      status: 'running',
      barrier: { active: false },
      input: { approvalMode: 'full_access', principal: { subject: { kind: 'user', id: 'owner' } } }
    };
    const registry: { live?: ReturnType<SystemCapabilityCatalog['list']>[number] } = {};
    const offer = vi.fn(async () => ({}));
    const policy = createRunToolApprovalPolicy(
      { getRun: async () => run as never },
      { waiver: async () => null },
      { definition: () => registry.live as never, offer: offer as never, allows: async () => true },
      permissionControl
    );
    const input = {
      runId: 'run',
      tenantId: 'tenant',
      toolName: 'extension.search',
      capabilityId: 'plugin.example',
      toolOperation: 'search',
      toolSchema: { type: 'object' },
      arguments: {},
      sideEffect: 'none' as const,
      signal: new AbortController().signal
    };
    expect((await policy(input)).kind).toBe('deny');
    const live = (registry.live = {
      id: input.toolName,
      title: 'search',
      description: 'search',
      domain: '插件',
      capability: 'plugin.example',
      operation: 'delete',
      schema: { type: 'object' } as Record<string, unknown>,
      sideEffect: 'none',
      registered: true
    });
    expect((await policy(input)).kind).toBe('deny');
    live.operation = 'search';
    live.schema = { type: 'object', properties: { changed: { type: 'string' } } };
    expect((await policy(input)).kind).toBe('deny');
    expect(offer).not.toHaveBeenCalled();
    live.schema = input.toolSchema;
    expect((await policy(input)).kind).toBe('allow');
    expect(offer).toHaveBeenCalledTimes(1);
  });
});
