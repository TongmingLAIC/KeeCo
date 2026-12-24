import { expect, it } from 'vitest';
import type { Context } from '@keeco/cordis';
import { createApplicationUI } from './runtime';
import type { ClientModuleDescriptor } from './clientModules';

function descriptor(
  index: number,
  dependencies: string[] = [],
  generation = 'one'
): ClientModuleDescriptor {
  return {
    installationId: `01960d4d-6400-7000-8000-${String(index).padStart(12, '0')}`,
    moduleId: `example-${index}`,
    version: '1.0.0',
    generation,
    format: 'keeco-client-v1',
    entry: 'client.js',
    assets: [],
    dependencies,
    external: dependencies
  };
}

it('rebinds transitive consumers on provider upgrade and removes them when that provider is revoked', async () => {
  const trace: string[] = [];
  const loaded = new Map<string, string>();
  const loader = {
    async load(input: ClientModuleDescriptor) {
      if (input.dependencies.some((name) => !loaded.has(name)))
        throw new Error('missing dependency');
      const value = [input.generation, ...input.dependencies.map((name) => loaded.get(name))].join(
        '/'
      );
      loaded.set(input.moduleId, value);
      trace.push(`load:${input.moduleId}:${value}`);
      return {
        exports: {
          apply(ctx: Context) {
            ctx.effect(() => () => {
              trace.push(`fiber:${input.moduleId}`);
            });
          }
        },
        dispose() {
          trace.push(`module:${input.moduleId}`);
          loaded.delete(input.moduleId);
        }
      };
    },
    dispose() {}
  };
  const a = descriptor(1),
    b = descriptor(2, [a.moduleId]),
    c = descriptor(3, [b.moduleId]);
  const runtime = createApplicationUI(undefined, { loader });
  try {
    await runtime.ready;
    await runtime.reconcile({ bindings: [], modules: [c, b, a] });
    expect(loaded.get(c.moduleId)).toBe('one/one/one');
    trace.length = 0;
    await runtime.reconcile({ bindings: [], modules: [c, b, { ...a, generation: 'two' }] });
    expect(trace).toEqual([
      'fiber:example-3',
      'module:example-3',
      'fiber:example-2',
      'module:example-2',
      'fiber:example-1',
      'module:example-1',
      'load:example-1:two',
      'load:example-2:one/two',
      'load:example-3:one/one/two'
    ]);
    trace.length = 0;
    await runtime.reconcile({ bindings: [], modules: [c, b, { ...a, generation: 'two' }] });
    expect(trace).toEqual([]);
    await runtime.reconcile({ bindings: [], modules: [c, b] });
    expect(loaded.size).toBe(0);
    expect(runtime.clientFailures().size).toBe(2);
  } finally {
    await runtime.dispose();
  }
});

it('rejects unsupported UI API versions without activating their slots', async () => {
  let activated = false,
    disposed = false;
  const runtime = createApplicationUI(
    { bindings: [], modules: [descriptor(8)] },
    {
      loader: {
        async load() {
          return {
            exports: {
              uiApiVersion: 100,
              apply() {
                activated = true;
              }
            },
            dispose() {
              disposed = true;
            }
          };
        },
        dispose() {}
      }
    }
  );
  try {
    await runtime.ready;
    expect(activated).toBe(false);
    expect(disposed).toBe(true);
    expect(runtime.clientFailures().size).toBe(1);
  } finally {
    await runtime.dispose();
  }
});

it('publishes member views only while their required Cordis service is active', async () => {
  const provider = descriptor(4);
  const consumer = descriptor(5, [provider.moduleId]);
  consumer.members = [{ id: 'review', kind: 'agent' }];
  const runtime = createApplicationUI(undefined, {
    loader: {
      async load(input) {
        const plugin =
          input.moduleId === provider.moduleId
            ? {
                apply(ctx: Context) {
                  ctx.provide('reviewService', {});
                }
              }
            : { inject: ['reviewService'], apply() {}, members: { review: () => null } };
        return { exports: plugin, dispose() {} };
      },
      dispose() {}
    }
  });
  try {
    await runtime.reconcile({ bindings: [], modules: [consumer] });
    expect(runtime.clientFailures().get(consumer.installationId)).toBe('client_load_failed');
    expect(runtime.memberViews().size).toBe(0);
    await runtime.reconcile({ bindings: [], modules: [consumer, provider] });
    expect(runtime.clientFailures().size).toBe(0);
    const [view] = runtime.memberViews().values();
    expect(view?.signal.aborted).toBe(false);
    await runtime.reconcile({ bindings: [], modules: [consumer] });
    expect(view?.signal.aborted).toBe(true);
    expect(runtime.memberViews().size).toBe(0);
  } finally {
    await runtime.dispose();
  }
});

it('never publishes either legacy or typed contributions from an activation that fails', async () => {
  let disposed = false;
  const runtime = createApplicationUI(undefined, {
    loader: {
      async load() {
        return {
          exports: {
            async apply(ctx: Context) {
              ctx.slots.register({ name: 'project.panel', id: 'pending' }, async () => () => null);
              ctx.uiSurfaces.register(ctx, {
                id: 'legacy-pending',
                slot: 'legacy',
                pluginKey: 'example-9',
                version: '1.0.0',
                contractVersion: 1,
                load: async () => () => null
              });
              await Promise.resolve();
              throw new Error('activation failed');
            }
          },
          dispose() {
            disposed = true;
          }
        };
      },
      dispose() {}
    }
  });
  try {
    await runtime.ready;
    const observed: number[] = [];
    runtime.registry.core.subscribe(() => {
      observed.push(runtime.registry.core.snapshot().length);
    });
    await runtime.reconcile({ bindings: [], modules: [descriptor(9)] });
    expect(observed.every((count) => count === 0)).toBe(true);
    expect(runtime.registry.core.snapshot()).toEqual([]);
    expect(disposed).toBe(true);
    expect(runtime.clientFailures().size).toBe(1);
  } finally {
    await runtime.dispose();
  }
});

it('fences bundled client names and drains installed consumers when their bundled provider changes', async () => {
  const binding = {
    pluginKey: 'keeco.model-routing',
    version: '0.1.0',
    active: true,
    generation: 'one'
  };
  const consumer = descriptor(1);
  consumer.requires = [{ id: binding.pluginKey, version: '^0.1.0' }];
  const impostor = { ...descriptor(2), moduleId: binding.pluginKey, version: '0.1.0' };
  const trace: string[] = [];
  const runtime = createApplicationUI(undefined, {
    loader: {
      async load(module, _signal, _visibility, imports) {
        trace.push(module.moduleId + ':' + imports?.get(binding.pluginKey)?.version);
        return {
          exports: { apply() {} },
          dispose() {
            trace.push('release');
          }
        };
      },
      dispose() {}
    }
  });
  try {
    const modules = [consumer, impostor];
    await runtime.reconcile({ bindings: [], modules });
    expect(trace).toEqual([]);
    expect(runtime.clientFailures().get(impostor.installationId)).toBe('client_module_conflict');
    await runtime.reconcile({ bindings: [binding], modules });
    await runtime.reconcile({ bindings: [{ ...binding, generation: 'two' }], modules });
    await runtime.reconcile({ bindings: [{ ...binding, active: false }], modules });
    expect(trace).toEqual(['example-1:0.1.0', 'release', 'example-1:0.1.0', 'release']);
    expect(runtime.clientFailures().has(consumer.installationId)).toBe(true);
  } finally {
    await runtime.dispose();
  }
});

it('switches a shipped provider to one approved installation and rebinds both module names', async () => {
  const pluginKey = 'keeco.model-routing';
  const shipped = { pluginKey, version: '0.1.0', active: true, generation: 'factory' };
  const provider = descriptor(1);
  const consumer = descriptor(2, [pluginKey, provider.moduleId]);
  const trace: string[] = [];
  const runtime = createApplicationUI(undefined, {
    loader: {
      async load(module, _signal, _visibility, imports) {
        trace.push('load:' + module.moduleId + ':' + [...imports!.keys()].join(','));
        return {
          exports: {
            apply(ctx: Context) {
              if (module.moduleId === provider.moduleId)
                ctx.slots.register(
                  { name: 'plugin.settings', key: 'model-routing' },
                  async () => () => null
                );
            }
          },
          dispose() {
            trace.push('release:' + module.moduleId);
          }
        };
      },
      dispose() {}
    }
  });
  const slots = () =>
    runtime.registry.core.snapshot().filter((item) => item.key === 'model-routing');
  const update = (generation: string) =>
    runtime.reconcile(
      {
        bindings: [
          {
            pluginKey,
            installationId: provider.installationId,
            moduleId: provider.moduleId,
            version: provider.version,
            active: true,
            generation
          }
        ],
        modules: [consumer, { ...provider, generation }]
      },
      'owner',
      new Set([consumer.installationId])
    );
  try {
    await runtime.reconcile({ bindings: [shipped] }, 'owner');
    expect(slots()[0]?.source?.bundledPluginKey).toBe(pluginKey);
    await update('first');
    await update('first');
    expect(slots()).toHaveLength(1);
    expect(slots()[0]?.source?.installationId).toBe(provider.installationId);
    expect(slots()[0]?.source?.bundledPluginKey).toBeUndefined();
    await update('second');
    expect(slots()[0]?.source?.generation).toBe('second');
    await runtime.reconcile({ bindings: [shipped] }, 'owner');
    expect(slots()[0]?.source?.bundledPluginKey).toBe(pluginKey);
    const cycle = [
      'load:example-1:',
      'load:example-2:keeco.model-routing,example-1',
      'release:example-2',
      'release:example-1'
    ];
    expect(trace).toEqual([...cycle, ...cycle]);
    expect(runtime.clientFailures().size).toBe(0);
  } finally {
    await runtime.dispose();
  }
});

it('rejects mismatched or ambiguous replacements without falling back to factory code', async () => {
  const pluginKey = 'keeco.model-routing';
  const module = { ...descriptor(1), moduleId: pluginKey, version: '0.1.0' };
  const binding = {
    pluginKey,
    active: true,
    version: module.version,
    generation: module.generation,
    moduleId: module.moduleId,
    installationId: module.installationId
  };
  const loaded: string[] = [];
  const runtime = createApplicationUI(undefined, {
    loader: {
      async load(input) {
        loaded.push(input.installationId);
        return { exports: { apply() {} }, dispose() {} };
      },
      dispose() {}
    }
  });
  try {
    for (const bindings of [
      [{ ...binding, installationId: descriptor(2).installationId }],
      [{ ...binding, generation: 'stale' }],
      [{ ...binding, active: false }],
      [{ ...binding, version: '0.1.1' }],
      [{ ...binding, moduleId: 'other' }],
      [binding, binding]
    ]) {
      await runtime.reconcile({ bindings, modules: [module] });
      expect(runtime.clientFailures().get(module.installationId)).toBe('client_module_conflict');
      expect(runtime.registry.core.snapshot()).toEqual([]);
    }
    await runtime.reconcile({ bindings: [binding] });
    expect(runtime.registry.core.snapshot()).toEqual([]);
    expect(loaded).toEqual([]);
    const snapshot = { bindings: [binding], modules: [module] };
    await runtime.reconcile(snapshot, 'owner', new Set());
    expect(loaded).toEqual([]);
    await runtime.reconcile(snapshot, 'owner', new Set([module.installationId]));
    expect(loaded).toEqual([module.installationId]);
  } finally {
    await runtime.dispose();
  }
});

it('rebinds optional consumers only when a compatible provider becomes usable or disappears', async () => {
  const provider = descriptor(1),
    consumer = descriptor(2, [provider.moduleId]);
  consumer.requires = [{ id: provider.moduleId, version: '^1.0.0', optional: true }];
  const trace: string[] = [];
  let failing = true;
  const runtime = createApplicationUI(undefined, {
    loader: {
      async load(module, _signal, _visibility, imports) {
        if (module === provider && failing) throw new Error('not ready');
        trace.push(module.moduleId + ':' + (imports?.get(provider.moduleId)?.version ?? 'none'));
        return {
          exports: { apply() {} },
          dispose() {
            trace.push('release:' + module.moduleId);
          }
        };
      },
      dispose() {}
    }
  });
  try {
    const active = new Set([consumer.installationId]);
    const update = (...modules: ClientModuleDescriptor[]) =>
      runtime.reconcile({ bindings: [], modules: [consumer, ...modules] }, 'owner', active);
    await update();
    await update(provider);
    expect(trace).toEqual(['example-2:none']);
    failing = false;
    await update(provider);
    expect(trace.splice(0)).toEqual([
      'example-2:none',
      'example-1:none',
      'release:example-2',
      'example-2:1.0.0'
    ]);
    await update({ ...provider, version: '2.0.0' });
    await update();
    expect(trace).toEqual(['release:example-2', 'release:example-1', 'example-2:none']);
    expect(runtime.clientFailures().size).toBe(0);
  } finally {
    await runtime.dispose();
  }
});

it('does not evaluate missing, ambiguous or cyclic dependencies, and recovers on the next snapshot', async () => {
  const provider = descriptor(1),
    consumer = descriptor(2),
    other = descriptor(3);
  consumer.requires = [{ id: provider.moduleId, version: '~1.0' }];
  const trace: string[] = [];
  const runtime = createApplicationUI(undefined, {
    loader: {
      async load(module) {
        trace.push(module.moduleId);
        return { exports: { apply() {} }, dispose() {} };
      },
      dispose() {}
    }
  });
  try {
    const update = (...modules: ClientModuleDescriptor[]) =>
      runtime.reconcile(
        { bindings: [], modules: [consumer, other, ...modules] },
        'owner',
        new Set([consumer.installationId, other.installationId])
      );
    await update({ ...provider, version: '1.1.0' });
    await update(provider, { ...provider, installationId: descriptor(4).installationId });
    await update({ ...provider, dependencies: [consumer.moduleId] });
    expect(runtime.clientFailures().get(consumer.installationId)).toBe('client_dependency_cycle');
    expect(trace).toEqual([other.moduleId]);
    await update(provider);
    expect(trace).toEqual([other.moduleId, provider.moduleId, consumer.moduleId]);
    expect(runtime.clientFailures().size).toBe(0);
  } finally {
    await runtime.dispose();
  }
});

it('breaks only the optional link inside a cycle, preserving downstream optional bindings', async () => {
  const consumer = descriptor(1),
    a = descriptor(2),
    b = descriptor(3, [a.moduleId]);
  consumer.requires = [{ id: a.moduleId, version: '1.x', optional: true }];
  a.requires = [{ id: b.moduleId, version: '1.x', optional: true }];
  const imports: string[][] = [];
  const runtime = createApplicationUI(undefined, {
    loader: {
      async load(module, _signal, _visibility, providers) {
        imports.push([module.moduleId, ...providers!.keys()]);
        return { exports: { apply() {} }, dispose() {} };
      },
      dispose() {}
    }
  });
  try {
    await runtime.reconcile({ bindings: [], modules: [consumer, b, a] });
    expect(imports).toEqual([
      [a.moduleId],
      [consumer.moduleId, a.moduleId],
      [b.moduleId, a.moduleId]
    ]);
  } finally {
    await runtime.dispose();
  }
});
