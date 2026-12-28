import { createServer, type Server } from 'node:net';
import { afterEach, describe, expect, it } from 'vitest';
import { Context, Service, type Plugin } from '@keeco/cordis';
import { z } from 'zod';
import {
  createCompositionPlugin,
  createCompositionRevision,
  openComposition,
  type PluginRegistration
} from '@keeco/plugins';
import { monitorPlugin } from '@keeco/monitor';
import { InMemoryRunStore, defaultAgentDriver } from '@keeco/agent-runtime';
import { createAgentDriverPlugin, createAgentRunPlugin } from '@keeco/execution-plane';

const cleanup: (() => Promise<unknown>)[] = [];
afterEach(async () => {
  for (const close of cleanup.splice(0).reverse()) await close();
});

declare module '@keeco/cordis' {
  interface Context {
    revisionProbe: RevisionProbe;
    revisionConsumer: RevisionConsumer;
  }
}
class RevisionProbe extends Service {
  readonly instanceId = Symbol('revision-probe');
  constructor(
    ctx: Context,
    readonly value: string
  ) {
    super(ctx, 'revisionProbe');
  }
  async read(wait?: Promise<void>) {
    await wait;
    return this.value;
  }
}
class RevisionConsumer extends Service {
  constructor(
    ctx: Context,
    readonly probe: RevisionProbe
  ) {
    super(ctx, 'revisionConsumer');
  }
}
const config = z.strictObject({ value: z.string().min(1) });
const provider: Plugin.Object<z.infer<typeof config>> = {
  name: 'ordinary-provider-name',
  Config: config,
  apply(ctx, config) {
    new RevisionProbe(ctx, config.value);
  }
};
const consumer: Plugin.Object = {
  inject: ['revisionProbe'], // An unnamed ordinary Cordis plugin.
  apply(ctx) {
    new RevisionConsumer(ctx, ctx.revisionProbe);
  }
};
const registrations: PluginRegistration[] = [
  { name: '@example/provider-v1', plugin: provider },
  { name: '@example/consumer', plugin: consumer }
];
const base = [
  { id: 'reader', name: '@example/consumer' },
  { id: 'source', name: '@example/provider-v1', config: { value: 'original' } }
];
const scoped = (ctx: Context) => ctx.isolate('revisionProbe').isolate('revisionConsumer');

it('freezes independent revision data and refuses live resources or cyclic configuration', () => {
  const source = structuredClone(base);
  const original = createCompositionRevision('r1', source);
  source[1]!.config!.value = 'caller mutation';
  const next = createCompositionRevision('r2', original.entries, [
    { id: 'source', config: { value: 'next' } }
  ]);
  expect(original.entries[1]?.config).toEqual({ value: 'original' });
  expect(next.entries[1]?.config).toEqual({ value: 'next' });
  expect(() => {
    (original.entries[1]!.config as { value: string }).value = 'changed';
  }).toThrow();
  expect(() =>
    createCompositionRevision('bad', [{ id: 'bad', name: '@example/bad', config: new Map() }])
  ).toThrow('plain serializable');
  const cycle: Record<string, unknown> = {};
  cycle['self'] = cycle;
  expect(() =>
    createCompositionRevision('cycle', [{ id: 'bad', name: '@example/bad', config: cycle }])
  ).toThrow('cycles');
});

describe('ordinary Cordis presets, capability replacement and rollback', () => {
  it('lets Cordis satisfy dependencies regardless of profile or registration order', async () => {
    const root = new Context();
    const fiber = root.plugin(
      createCompositionPlugin(createCompositionRevision('r1', base), registrations)
    );
    cleanup.push(() => fiber.dispose());
    await fiber;
    expect(await root.revisionConsumer.probe.read()).toBe('original');
    await fiber.dispose();
    expect(root.registry.size).toBe(0);
  });

  it('keeps in-flight calls on their original instance while selecting and rolling back compositions', async () => {
    const root = new Context();
    const oldScope = scoped(root);
    const original = createCompositionRevision('r1', base);
    const first = oldScope.plugin(createCompositionPlugin(original, registrations));
    cleanup.push(() => first.dispose());
    await first;
    let finish!: () => void;
    const gate = new Promise<void>((resolve) => {
      finish = resolve;
    });
    let selected = oldScope.revisionConsumer;
    const inFlight = selected.probe.read(gate);
    const replacement: Plugin.Object<z.infer<typeof config>> = {
      Config: config,
      apply(ctx, config) {
        new RevisionProbe(ctx, `replacement:${config.value}`);
      }
    };
    const next = createCompositionRevision(
      'r2',
      original.entries.map((entry) =>
        entry.id === 'source'
          ? { id: 'source', name: '@example/provider-v2', config: { value: 'next' } }
          : entry
      )
    );
    const newScope = scoped(root);
    const second = newScope.plugin(
      createCompositionPlugin(next, [
        ...registrations,
        { name: '@example/provider-v2', plugin: replacement }
      ])
    );
    cleanup.push(() => second.dispose());
    await second;
    selected = newScope.revisionConsumer; // Application chooses the ready candidate for NEW calls.
    expect(await selected.probe.read()).toBe('replacement:next');
    finish();
    expect(await inFlight).toBe('original');
    selected = oldScope.revisionConsumer;
    expect(await selected.probe.read()).toBe('original');
    await second.dispose();
    await first.dispose();
    // Rollback can also recreate the old revision after its previous scope was released.
    const restoredScope = scoped(root);
    const restored = restoredScope.plugin(createCompositionPlugin(original, registrations));
    cleanup.push(() => restored.dispose());
    await restored;
    expect(await restoredScope.revisionConsumer.probe.read()).toBe('original');
    await restored.dispose();
    expect(root.registry.size).toBe(0);
  });

  it('rejects a broken candidate without changing the active capability or its resources', async () => {
    const root = new Context();
    const active = scoped(root);
    const revision = createCompositionRevision('r1', base);
    const first = active.plugin(createCompositionPlugin(revision, registrations));
    cleanup.push(() => first.dispose());
    await first;
    const original = active.revisionProbe;
    const bad = createCompositionRevision('r2', revision.entries, [
      { id: 'source', config: { value: '' } }
    ]);
    const candidate = scoped(root).plugin(createCompositionPlugin(bad, registrations));
    cleanup.push(() => candidate.dispose());
    await expect(candidate).rejects.toThrow();
    await candidate.dispose();
    expect(active.revisionProbe.instanceId).toBe(original.instanceId);
    expect(await active.revisionConsumer.probe.read()).toBe('original');
  });

  it('reports missing dependencies as failure, not a ready composition', async () => {
    const root = new Context();
    const broken = createCompositionRevision('missing', [base[0]!]);
    const fiber = root.plugin(createCompositionPlugin(broken, registrations));
    cleanup.push(() => fiber.dispose());
    await expect(fiber).rejects.toThrow('未处于激活状态');
    await fiber.dispose();
    expect(root.registry.size).toBe(0);
  });

  it('unplugs dependents and reactivates them through native Cordis dependency tracking', async () => {
    const root = new Context();
    const composition = openComposition(root, base);
    cleanup.push(() => composition.dispose());
    const fibers = await composition.mountAll(registrations);
    const reading = fibers.get('reader')!;
    const source = fibers.get('source')!;
    await source.dispose();
    await reading.await();
    expect(reading.state).not.toBe(2); // Cordis FiberState.ACTIVE
    const newProvider = root.plugin(provider, { value: 'reconnected' });
    cleanup.push(() => newProvider.dispose());
    await newProvider;
    await reading.await();
    expect(reading.state).toBe(2);
    expect(await root.revisionConsumer.probe.read()).toBe('reconnected');
  });
});

it('supports multiple instances of one package with official entry isolation', async () => {
  const root = new Context();
  const composition = openComposition(root, [
    { id: 'small', name: '@keeco/monitor', config: { capacity: 1 }, isolate: { monitor: true } },
    { id: 'large', name: '@keeco/monitor', config: { capacity: 3 }, isolate: { monitor: true } }
  ]);
  cleanup.push(() => composition.dispose());
  await expect(
    composition.mount({ name: '@keeco/monitor', plugin: monitorPlugin })
  ).rejects.toThrow('需要实例标识');
  const fibers = await composition.mountAll([
    { id: 'small', name: '@keeco/monitor', plugin: monitorPlugin },
    { id: 'large', name: '@keeco/monitor', plugin: monitorPlugin }
  ]);
  const small = fibers.get('small')!.ctx.monitor;
  const large = fibers.get('large')!.ctx.monitor;
  expect(small.instanceId).not.toBe(large.instanceId);
  expect(small.snapshot().capacity).toBe(1);
  expect(large.snapshot().capacity).toBe(3);
  small.subscribe(() => {});
  large.subscribe(() => {});
  await composition.dispose();
  expect(small.subscriptionsReleased).toBe(true);
  expect(large.subscriptionsReleased).toBe(true);
  expect(root.registry.size).toBe(0);
});

it('cleans up a real listening socket after a later plugin in the batch fails', async () => {
  const root = new Context();
  let server: Server | undefined;
  let closed = false;
  const socket: Plugin.Object = {
    async apply(ctx) {
      server = createServer();
      ctx.effect(
        () => () =>
          new Promise<void>((resolve, reject) => {
            server!.close((error) => {
              if (error) reject(error);
              else {
                closed = true;
                resolve();
              }
            });
          }),
        'test-listening-socket'
      );
      await new Promise<void>((resolve, reject) => {
        server!.once('error', reject);
        server!.listen(0, '127.0.0.1', resolve);
      });
      new RevisionProbe(ctx, 'socket-ready');
    }
  };
  const broken: Plugin.Object = {
    inject: ['revisionProbe'],
    apply() {
      throw new Error('candidate rejected');
    }
  };
  const composition = openComposition(root, [
    { id: 'socket', name: '@test/socket' },
    { id: 'broken', name: '@test/broken' }
  ]);
  cleanup.push(() => composition.dispose());
  await expect(
    composition.mountAll([
      { name: '@test/socket', plugin: socket },
      { name: '@test/broken', plugin: broken }
    ])
  ).rejects.toThrow('candidate rejected');
  expect(closed).toBe(true);
  expect(server?.listening).toBe(false);
  await composition.dispose();
  expect(root.registry.size).toBe(0);
});

it('closes admission during an accepted asynchronous mount and waits for actual cleanup', async () => {
  const root = new Context();
  let ready!: () => void;
  let finish!: () => void;
  const started = new Promise<void>((resolve) => {
    ready = resolve;
  });
  const gate = new Promise<void>((resolve) => {
    finish = resolve;
  });
  let released = false;
  const composition = openComposition(root, [{ id: 'slow', name: '@test/slow' }]);
  const mounting = composition.mount({
    name: '@test/slow',
    plugin: {
      async apply(ctx) {
        ctx.effect(
          () => () => {
            released = true;
          },
          'slow-resource'
        );
        ready();
        await gate;
      }
    }
  });
  await started;
  const closing = composition.dispose();
  cleanup.push(() => closing);
  await expect(composition.mount({ name: '@test/slow', plugin: provider })).rejects.toThrow(
    '已关闭'
  );
  expect(released).toBe(false);
  finish();
  await mounting;
  await closing;
  expect(released).toBe(true);
  expect(root.registry.size).toBe(0);
});

it('rejects unregistered modules and conflicting registrations before starting anything', async () => {
  const revision = createCompositionRevision('untrusted', [{ id: 'x', name: '@not/registered' }]);
  expect(() => createCompositionPlugin(revision, registrations)).toThrow('未找到为');
  const root = new Context();
  const composition = openComposition(root, [
    { id: 'a', name: '@example/provider-v1' },
    { id: 'b', name: '@example/provider-v1' }
  ]);
  cleanup.push(() => composition.dispose());
  await expect(
    composition.mountAll([
      { id: 'a', name: '@example/provider-v1', plugin: provider },
      { id: 'b', name: '@example/provider-v1', plugin: consumer }
    ])
  ).rejects.toThrow('不能在同一组合内变更');
  expect(root.registry.size).toBe(0);
});

it('does not activate disabled modules or silently satisfy required dependencies with them', async () => {
  const root = new Context();
  const revision = createCompositionRevision('disabled', base, [{ id: 'source', disabled: true }]);
  const fiber = root.plugin(
    createCompositionPlugin(revision, [{ name: '@example/consumer', plugin: consumer }])
  );
  cleanup.push(() => fiber.dispose());
  await expect(fiber).rejects.toThrow('未处于激活状态');
  await fiber.dispose();
  expect(root.registry.size).toBe(0);
});

it('cleans only the failed batch and permits retry without replacing a previously mounted capability', async () => {
  const root = new Context();
  const composition = openComposition(root, [...base, { id: 'bad', name: '@example/bad' }]);
  cleanup.push(() => composition.dispose());
  await composition.mount({ name: '@example/provider-v1', plugin: provider });
  const original = root.revisionProbe.instanceId;
  const broken: Plugin.Object = {
    apply() {
      throw new Error('batch failed');
    }
  };
  await expect(
    composition.mountAll([
      { name: '@example/consumer', plugin: consumer },
      { name: '@example/bad', plugin: broken }
    ])
  ).rejects.toThrow(/未处于激活状态|batch failed/);
  expect(root.revisionProbe.instanceId).toBe(original);
  const repaired = await composition.mount({ name: '@example/consumer', plugin: consumer });
  expect(repaired.state).toBe(2);
  expect(await root.revisionConsumer.probe.read()).toBe('original');
});

it('replaces the real Agent driver through preset composition and reuses its original execution ledger', async () => {
  const root = new Context();
  const store = new InMemoryRunStore();
  const scope = { tenantId: 'composition-test', workspaceId: 'default' };
  const modules = [
    {
      name: '@example/driver-v1',
      plugin: createAgentDriverPlugin({
        ...defaultAgentDriver,
        id: 'composition-v1',
        next: () => ({ action: 'complete', output: 'version-one' })
      })
    },
    {
      name: '@example/driver-v2',
      plugin: createAgentDriverPlugin({
        ...defaultAgentDriver,
        id: 'composition-v2',
        next: () => ({ action: 'complete', output: 'version-two' })
      })
    },
    {
      name: '@keeco/agent-runs',
      plugin: createAgentRunPlugin({ store, scope, authority: 'test', targets: [] })
    }
  ];
  const first = createCompositionRevision('agent-v1', [
    { id: 'runs', name: '@keeco/agent-runs' },
    { id: 'strategy', name: '@example/driver-v1' }
  ]);
  const second = createCompositionRevision(
    'agent-v2',
    first.entries.map((entry) =>
      entry.id === 'strategy' ? { id: 'strategy', name: '@example/driver-v2' } : entry
    )
  );
  for (const [index, revision] of [first, second, first].entries()) {
    const ctx = root.isolate('agentDriver').isolate('agentRuns');
    const fiber = ctx.plugin(createCompositionPlugin(revision, modules));
    cleanup.push(() => fiber.dispose());
    await fiber;
    const host = ctx.agentRuns;
    const result = await host.runs.submit({
      idempotencyKey: `selection-${index}`,
      prompt: 'Evaluate composition'
    });
    if (result.outcome !== 'created') throw new Error('Expected a real run record');
    expect((await store.getRun(result.run.id))?.output).toBe(
      index === 1 ? 'version-two' : 'version-one'
    );
    await fiber.dispose();
    expect(host.released).toBe(true);
  }
  expect(await store.listRuns(scope, { limit: 10 })).toHaveLength(3);
  expect(root.registry.size).toBe(0);
});

it('requires effective operator config in the revision instead of mutable registration defaults', () => {
  const revision = createCompositionRevision('unsealed', [
    { id: 'monitor', name: '@keeco/monitor' }
  ]);
  expect(() =>
    createCompositionPlugin(revision, [
      { name: '@keeco/monitor', plugin: monitorPlugin, config: { capacity: 10 } }
    ])
  ).toThrow('必须在修订中声明');
});
