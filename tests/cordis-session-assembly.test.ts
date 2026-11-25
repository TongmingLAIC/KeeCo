import { describe, expect, it, vi } from 'vitest';
import { Context, Service, type Plugin } from '@keeco/cordis';
import { openComposition } from '@keeco/plugins';
import { buildExecutionBinding, BINDING_COMPILER_VERSION } from '@keeco/agent-runtime';
import { runBudgetSchema } from '@keeco/contracts';
import { sessionPluginComposition, GraphSessionCompositions } from '@keeco/execution-plane';
import { SystemPrompt } from '@keeco/harness/runtime/context';
import type { ExecutionBinding, BoundSessionPlugin } from '@keeco/agent-runtime';
import {
  oncePerComposition,
  resolveSessionPluginComposition
} from '../apps/api/src/cordis-session-binding.js';
import { bundledPluginCatalog } from '../apps/api/src/bundled-plugin-catalog.js';
import { withSessionExecutions, cordisSessionItems } from '../apps/api/src/cordis-plugin-views.js';
import { z } from 'zod';
import { ToolRuntime } from '@keeco/harness/runtime/tools';

describe('Cordis session composition (no tool projection)', () => {
  it('resolves an empty selection without enumerating the plugin catalog', async () => {
    const root = new Context();
    const application = openComposition(root, []);
    const catalog = vi.fn().mockRejectedValue(new Error('catalog unavailable'));
    try {
      const result = await resolveSessionPluginComposition(
        null,
        [],
        {
          subject: { kind: 'user', id: 'user' },
          tenantId: 'tenant',
          workspaceId: 'workspace',
          delegatedBy: null,
          source: 'http-session'
        },
        [],
        catalog,
        application
      );
      expect(result).toEqual({ tools: [], composition: [] });
      expect(catalog).not.toHaveBeenCalled();
    } finally {
      await application.dispose();
      await root.fiber.dispose();
    }
  });

  it('resolves a selected Bundle through its live owner on each dispatch without catalog discovery', async () => {
    const root = new Context();
    const application = openComposition(root, []);
    const selection = { installationId: 'installed-consult', controlVersion: 1, operations: [] };
    const principal = {
      subject: { kind: 'user' as const, id: 'user' },
      tenantId: 'tenant',
      workspaceId: 'workspace',
      delegatedBy: null,
      source: 'http-session' as const
    };
    const catalog = vi.fn().mockRejectedValue(new Error('unexpected catalog discovery'));
    const owner = {
      handles: vi.fn().mockResolvedValue(true),
      compose: vi
        .fn()
        .mockResolvedValueOnce({
          tools: [],
          composition: [
            {
              selection,
              entry: { id: 'consult', name: 'consult' },
              version: 'v1',
              provide: [],
              inject: []
            }
          ],
          product: {
            sourceNamespace: 'bundle',
            packageKey: 'consult',
            name: 'Consult',
            summary: '',
            publisher: 'Publisher'
          }
        })
        .mockRejectedValueOnce(new Error('Bundle installation changed'))
    };
    const resolve = () =>
      resolveSessionPluginComposition(
        null,
        [],
        principal,
        [selection],
        catalog,
        application,
        null,
        owner
      );
    try {
      const resolved = await resolve();
      expect(resolved.composition[0]?.sessionPluginProduct).toMatchObject({
        sourceNamespace: 'bundle',
        packageKey: 'consult',
        name: 'Consult'
      });
      await expect(resolve()).rejects.toThrow('Bundle installation changed');
      expect(owner.compose).toHaveBeenCalledTimes(2);
      expect(catalog).not.toHaveBeenCalled();
    } finally {
      await application.dispose();
      await root.fiber.dispose();
    }
  });

  it('keeps graph Agent plugin services and prompt hooks alive between rounds and releases the exact scope', async () => {
    let mounted = 0;
    let released = 0;
    const host = new Context();
    host.provide('hostOnly', 'private');
    const scopes = new GraphSessionCompositions({
      owner: host,
      active: async () => true,
      plugins: async () => [
        {
          inject: ['systemPrompt'],
          apply(ctx) {
            expect(ctx.get('hostOnly')).toBeUndefined();
            mounted++;
            (ctx.get('systemPrompt') as SystemPrompt).section({
              name: 'plugin:style',
              order: 1,
              text: 'Use the selected report style.'
            });
            ctx.effect(() => () => {
              released++;
            });
          }
        }
      ]
    });
    const binding = { bindingId: 'binding', tools: [] } as unknown as ExecutionBinding;
    try {
      expect((await scopes.project('run', 'node', binding)).instructions).toContain(
        'selected report style'
      );
      await scopes.project('run', 'node', binding);
      expect(mounted).toBe(1);
      await scopes.project('sibling', 'node', binding);
      expect(mounted).toBe(2);
      await scopes.release('run');
      expect(released).toBe(1);
    } finally {
      await host.fiber.dispose();
    }
    expect(released).toBe(2);
    await expect(scopes.project('late', 'node', binding)).rejects.toThrow('closed');
  });
  it('retains a partially mounted private graph scope until cleanup succeeds', async () => {
    const host = new Context();
    let fail = true;
    let releases = 0;
    const binding = { bindingId: 'graph-binding', tools: [] } as unknown as ExecutionBinding;
    const scopes = new GraphSessionCompositions({
      owner: host,
      active: async () => true,
      plugins: async () => [
        (ctx) => {
          ctx.effect(() => () => {
            if (fail) throw new Error('resource still held');
            releases++;
          });
        },
        () => {
          if (fail) throw new Error('node setup failed');
        }
      ]
    });
    try {
      await expect(scopes.project('run', 'node', binding)).rejects.toThrow(
        'Graph node setup and cleanup failed'
      );
      await expect(
        scopes.project('run', 'node', { ...binding, bindingId: 'replacement' })
      ).rejects.toThrow('binding_changed');
      fail = false;
      await scopes.release('run', 'node');
      expect(releases).toBe(1);
      await scopes.project('run', 'node', binding);
    } finally {
      fail = false;
      await host.fiber.dispose();
    }
    expect(releases).toBe(2);
  });
  it('loads original module entrypoints in one private service realm, configures each session and releases dependencies', async () => {
    const root = new Context();
    const application = openComposition(root, [
      { id: 'format', name: 'format' },
      { id: 'consumer', name: 'consumer' }
    ]);
    const seen: string[] = [];
    class Format extends Service {
      constructor(
        ctx: Context,
        readonly value: string
      ) {
        super(ctx, 'sessionFormat');
      }
    }
    const provider: Plugin.Object<{ value: string }> = {
      name: 'format-session',
      provide: 'sessionFormat',
      Config: z.strictObject({ value: z.string() }),
      apply(ctx, config) {
        new Format(ctx, config.value);
        ctx.effect(() => () => {
          seen.push(`release:${config.value}`);
        });
      }
    };
    const consumer: Plugin.Object = {
      name: 'consumer-session',
      inject: ['sessionFormat'],
      apply(ctx) {
        seen.push((ctx.get('sessionFormat') as Format).value);
      }
    };
    await application.mountAll([
      { name: 'format', plugin: { apply() {}, session: { plugin: provider } } },
      { name: 'consumer', plugin: { apply() {}, session: { plugin: consumer } } }
    ]);
    const build = (value: string): ExecutionBinding =>
      buildExecutionBinding({
        principal: {
          tenantId: 'test',
          workspaceId: 'default',
          subject: { kind: 'user', id: 'test' },
          source: 'http-session',
          delegatedBy: null
        },
        agent: null,
        model: null,
        skills: [],
        budget: runBudgetSchema.parse({
          maxCalls: 10,
          maxAttemptsPerCall: 1,
          runDeadlineMs: 30_000
        }),
        targetRequirements: { networkPolicy: null, deploymentTarget: null, sandboxProvider: null },
        compilerVersion: BINDING_COMPILER_VERSION,
        tools: [],
        pluginComposition: ['consumer', 'format'].map(
          (id) =>
            ({
              selection: { cordis: { sourceNamespace: 'test', packageKey: id }, operations: [] },
              version: '1',
              entry: { id, name: id, config: id === 'format' ? { value } : {} },
              provide: id === 'format' ? ['sessionFormat'] : [],
              inject: id === 'consumer' ? ['sessionFormat'] : []
            }) satisfies BoundSessionPlugin
        )
      });
    const load = async (value: string) => {
      const [plugin] = await sessionPluginComposition(
        build(value),
        [],
        async () => {
          throw Error('no tool');
        },
        async (row) => application.sessionRegistration(row.entry.id)!
      );
      return await root.plugin(plugin!);
    };
    try {
      const first = await load('first');
      const second = await load('second');
      expect(seen).toEqual(['first', 'second']);
      expect(root.get('sessionFormat')).toBeUndefined();
      await first.dispose();
      expect(seen).toEqual(['first', 'second', 'release:first']);
      expect(second.state).toBe(2);
      await second.dispose();
      expect(seen.at(-1)).toBe('release:second');
    } finally {
      await application.dispose();
      await root.fiber.dispose();
    }
  });

  it('keeps ungranted native registrations out of the Agent tool and prompt registries', async () => {
    const root = new Context();
    await root.plugin(SystemPrompt, { includeHarnessIdentity: false });
    await root.plugin(ToolRuntime);
    let registered = false;
    const plugin: Plugin.Object = {
      inject: ['tools'],
      apply(ctx) {
        (ctx.get('tools') as ToolRuntime).register({
          name: 'native.private',
          description: 'Private tool',
          parameters: { type: 'object' },
          output: { schema: { type: 'object' }, render: () => [] },
          execute: async () => ({})
        });
        registered = true;
      }
    };
    const binding = {
      bindingId: 'isolated-tools',
      tools: [],
      pluginComposition: [
        {
          selection: { installationId: 'installed', controlVersion: 1, operations: [] },
          version: '1',
          entry: { id: 'entry', name: 'module' },
          inject: ['tools'],
          provide: []
        }
      ]
    } as unknown as ExecutionBinding;
    try {
      for (const entry of await sessionPluginComposition(
        binding,
        [],
        async () => {
          throw Error('not granted');
        },
        async () => ({ id: 'entry', name: 'module', plugin })
      ))
        await root.plugin(entry);
      expect(registered).toBe(true);
      expect((root.get('tools') as ToolRuntime).get('native.private')).toBeUndefined();
      expect((await (root.get('systemPrompt') as SystemPrompt).assemble()).tools).toEqual([]);
    } finally {
      await root.fiber.dispose();
    }
  });

  it('preserves prompt suppression, name conflicts and receipt checks across source replacement', async () => {
    const root = new Context();
    const prompt = await root.plugin(SystemPrompt);
    const tools = await root.plugin(ToolRuntime);
    const binding = {
      bindingId: 'source-replacement',
      tools: [],
      pluginComposition: [
        { entry: { id: 'text', name: 'text' }, provide: [], inject: ['systemPrompt'] }
      ]
    } as unknown as ExecutionBinding;
    const sources: Context[] = [];
    let reads = 0;
    let checks = 0;
    const [composition] = await sessionPluginComposition(
      binding,
      [],
      async () => {
        throw Error('no dispatch');
      },
      async () => ({
        id: 'text',
        name: 'text',
        plugin: {
          inject: ['systemPrompt'],
          apply(ctx) {
            sources.push(ctx);
            ctx.systemPrompt.context({
              name: 'protected',
              order: 10,
              text: () => {
                reads++;
                return {
                  text: 'verified',
                  validate: async () => {
                    checks++;
                  },
                  evidence: { kind: 'source', value: 7 }
                };
              }
            });
            ctx.on('system-prompt/assemble', async (assembly, _context, next) => {
              await next();
              return {
                ...assembly,
                contexts: assembly.contexts.map(({ name, text }) => ({ name, text }))
              };
            });
          }
        }
      })
    );
    try {
      await root.plugin(composition!);
      const suppress = root.systemPrompt.suppressRuntimeContext();
      expect((await root.systemPrompt.assemble()).contexts).toEqual([]);
      expect(reads).toBe(0);
      await suppress();
      const active = await root.systemPrompt.assemble();
      expect(active.evidence).toEqual([{ kind: 'source', value: 7 }]);
      await active.validate?.();
      expect(checks).toBe(1);
      const duplicate = root.systemPrompt.context({ name: 'protected', order: 1, text: 'host' });
      await expect(root.systemPrompt.assemble()).rejects.toThrow('already registered');
      await duplicate();
      await tools.dispose();
      await expect(active.validate!()).rejects.toThrow('withdrawn');
      expect((await root.systemPrompt.assemble()).contexts).toEqual([]);
      await root.plugin(ToolRuntime);
      await expect
        .poll(async () => (await root.systemPrompt.assemble()).contexts.map((row) => row.text))
        .toEqual(['verified']);
      expect(sources).toHaveLength(2);
      expect(sources[0]!.root.fiber.uid).toBeNull();
    } finally {
      await prompt.dispose();
      await root.fiber.dispose();
    }
  });

  it('discovers and seals configurable plugins without tools through the same mounted catalog', async () => {
    const root = new Context();
    const application = openComposition(root, [{ id: 'format', name: 'format' }]);
    await application.mount({
      name: 'format',
      plugin: {
        apply() {},
        session: {
          plugin: { Config: z.strictObject({ value: z.string() }), apply() {} },
          config: { value: 'default' }
        }
      }
    });
    const documents = withSessionExecutions(bundledPluginCatalog(application.snapshot()), [], []);
    const item = cordisSessionItems(documents)[0]!;
    expect(item.selectable).toBe(true);
    expect(item.abilities).toEqual([]);
    expect(item.composition).toMatchObject({ name: 'format', configurable: true });
    const principal = {
      subject: { kind: 'user', id: 'user' },
      tenantId: 'tenant'
    } as ExecutionBinding['principal'];
    const resolve = (config: Record<string, unknown>) =>
      resolveSessionPluginComposition(
        {} as never,
        [],
        principal,
        [{ ...item.selection!, config } as never],
        async () => documents,
        application
      );
    try {
      const result = await resolve({ value: 'local' });
      expect(result.tools).toEqual([]);
      expect(result.composition[0]?.entry.config).toEqual({ value: 'local' });
      await expect(resolve({ value: 123 })).rejects.toThrow('configuration invalid');
      expect(application.snapshot()[0]?.session?.config).toEqual({ value: 'default' });
    } finally {
      await application.dispose();
      await root.fiber.dispose();
    }
  });
});

// #442: the entry resolver of sessionPluginComposition runs once per selected
// plugin, but its discovery catalog read only depends on the actor.
it('projects the discovery catalog once per composition, not once per plugin entry', async () => {
  const read = vi.fn(async () => ['plugin-a', 'plugin-b']);
  const catalogOnce = oncePerComposition(read);
  const projected = await Promise.all([catalogOnce(), catalogOnce(), catalogOnce()]);
  expect(read).toHaveBeenCalledTimes(1);
  expect(projected.every((rows) => rows.length === 2)).toBe(true);
  // The memo belongs to one composition: the next run projects again.
  await oncePerComposition(read)();
  expect(read).toHaveBeenCalledTimes(2);
});

it('does not let every plugin entry retry a failed catalog read', async () => {
  const read = vi.fn(async () => {
    throw new Error('catalog unavailable');
  });
  const catalogOnce = oncePerComposition(read);
  await expect(catalogOnce()).rejects.toThrow('catalog unavailable');
  await expect(catalogOnce()).rejects.toThrow('catalog unavailable');
  expect(read).toHaveBeenCalledTimes(1);
});
