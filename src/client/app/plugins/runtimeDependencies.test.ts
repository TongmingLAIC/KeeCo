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
                pluginKey: 'example',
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
