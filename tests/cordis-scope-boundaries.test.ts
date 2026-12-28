import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it, onTestFinished } from 'vitest';
import { Context, FiberState, mountServiceScope, type Plugin } from '@keeco/cordis';
import { openComposition } from '@keeco/plugins';
import { GraphSessionCompositions } from '@keeco/execution-plane';
import { ModuleResolver } from '@keeco/harness';
import { createLocalPlatformRuntime, createPlatformRuntime } from '../apps/api/src/runtime.js';
import { deferred } from './helpers/resource-deferred.js';
import type { ExecutionBinding } from '@keeco/agent-runtime';

declare module '@keeco/cordis' {
  interface Events {
    'scope/probe'(): void;
  }
}

// Dispatch the same event in three spaces, including global and raw dispatch listeners.
async function verifyEventBoundaries(...roots: Context[]) {
  const deliveries: string[] = [];
  const stops = roots.flatMap((ctx, i) => [
    ctx.on('scope/probe', () => {
      deliveries.push('local' + i);
    }),
    ctx.on(
      'scope/probe',
      () => {
        deliveries.push('global' + i);
      },
      { global: true }
    ),
    ctx.on(
      'internal/dispatch',
      (_mode, event) => {
        if (event === 'scope/probe') deliveries.push('dispatch' + i);
      },
      { global: true }
    )
  ]);
  try {
    for (const [i, ctx] of roots.entries()) {
      await ctx.parallel('scope/probe');
      expect(deliveries.splice(0)).toEqual(['dispatch' + i, 'local' + i, 'global' + i]);
      for (const fn of ctx.events.dispatch('emit', ['scope/probe'])) fn();
      expect(deliveries.splice(0)).toEqual(['dispatch' + i, 'local' + i, 'global' + i]);
    }
  } finally {
    for (const stop of stops) await stop();
  }
}

describe('Cordis service and event namespaces', () => {
  it('exposes only declared operations to the real Loader and follows source withdrawal and replacement', async () => {
    const host = new Context();
    host.accessor('hostAccessor', { get: () => 'private' });
    const service = (value: number) =>
      host.plugin((ctx) => {
        ctx.provide('hostCounter', { value, secret: 'private' });
      });
    const first = await service(1);
    const left = mountServiceScope(host, 'left', [
      {
        from: 'hostCounter',
        name: 'counter',
        methods: { read: (source) => source.value }
      }
    ]);
    const right = mountServiceScope(host, 'right');
    const nested = mountServiceScope(left.context, 'nested');
    const app = openComposition(left.context, [{ id: 'reader', name: 'reader' }]);
    const siblingApp = openComposition(right.context, [{ id: 'reader', name: 'reader' }]);
    const seen: number[] = [];
    const reader: Plugin.Object = {
      inject: ['counter'],
      apply(ctx) {
        expect(ctx.get('hostCounter')).toBeUndefined();
        expect(() => Reflect.get(ctx, 'hostCounter')).toThrow();
        expect(ctx.root.get('hostCounter')).toBeUndefined();
        expect(ctx.reflect.get('hostCounter', false)).toBeUndefined();
        expect('hostAccessor' in ctx).toBe(false);
        seen.push(Reflect.get(ctx, 'counter').read());
      }
    };
    try {
      await left.ready;
      await expect(left.context.fiber.restart()).rejects.toThrow('不能重启命名空间根节点。');
      const raw = left.context.get('counter');
      expect(Object.keys(raw)).toEqual(['read']);
      expect(left.context.root.fiber.parent.get('hostCounter')).toBeUndefined();
      expect(left.context.registry.has(first.runtime!.callback)).toBe(false);
      expect(nested.context.get('counter')).toBeUndefined();
      await app.mount({ name: 'reader', plugin: reader });
      await expect(siblingApp.mount({ name: 'reader', plugin: reader })).rejects.toThrow();
      const never = right.context.inject(['hostCounter'], () => {
        throw new Error('leaked');
      });
      expect((await never).state).toBe(FiberState.PENDING);
      await verifyEventBoundaries(host, left.context, right.context);
      await first.dispose();
      expect(left.context.get('counter')).toBeUndefined();
      expect(() => raw.read()).toThrow('withdrawn');
      await service(2);
      await expect.poll(() => seen).toEqual([1, 2]);
      expect(() => raw.read()).toThrow('withdrawn');
      const second = left.context.get('counter');
      await left.dispose();
      expect(() => second.read()).toThrow('withdrawn');
      expect(() => left.context.provide('late', 1)).toThrow();
      expect(host.get('hostCounter').value).toBe(2);
      expect(right.context.fiber.state).toBe(FiberState.ACTIVE);
    } finally {
      await host.fiber.dispose();
    }
  });

  it('activates late exports and retracts their host subscriptions when a branch closes', async () => {
    const owner = new Context();
    const port = { from: 'clock', name: 'time', methods: { read: (value: number) => value } };
    const branch = mountServiceScope(owner, 'clock reader', [port]);
    const duplicate = mountServiceScope(owner, 'conflicting aliases', [port, port]);
    try {
      await expect(duplicate.ready).rejects.toThrow('Invalid scope export');
      await duplicate.dispose();
      const cancelled = mountServiceScope(owner, 'cancelled setup', [port]);
      const stopped = expect(cancelled.ready).rejects.toThrow();
      await cancelled.dispose();
      await stopped;
      port.methods.read = () => 99;
      await branch.ready;
      expect(branch.context.get('time')).toBeUndefined();
      const calls: number[] = [];
      const consumer = branch.context.inject(['time'], (ctx) => {
        calls.push(ctx.get('time').read());
      });
      expect((await consumer).state).toBe(FiberState.PENDING);
      const withdraw = owner.provide('clock', 17);
      await expect.poll(() => calls).toEqual([17]);
      const cached = branch.context.get('time');
      await branch.dispose();
      expect(() => cached.read()).toThrow('withdrawn');
      expect(owner.registry.size).toBe(0);
      await withdraw();
      owner.provide('clock', 18);
      expect(calls).toEqual([17]);
    } finally {
      await owner.fiber.dispose();
    }
  });

  it('joins graph setup during host shutdown and prevents late plugin registration', async () => {
    const owner = new Context();
    const entered = deferred<void>();
    const resume = deferred<void>();
    let late = false;
    const graph = new GraphSessionCompositions({
      owner,
      active: async () => true,
      plugins: async () => {
        entered.resolve();
        await resume.promise;
        return [
          () => {
            late = true;
          }
        ];
      }
    });
    const binding = { bindingId: 'binding', tools: [] } as unknown as ExecutionBinding;
    const project = graph.project('run', 'pending', binding);
    const rejected = expect(project).rejects.toThrow();
    await entered.promise;
    const closing = owner.fiber.dispose();
    try {
      await expect.poll(() => owner.fiber.state).toBe(FiberState.UNLOADING);
      // Let the owned node enter unload before the external plugin lookup settles.
      await new Promise<void>((resolve) => setImmediate(resolve));
    } finally {
      resume.resolve();
      await closing;
    }
    await rejected;
    expect(late).toBe(false);
    await expect(graph.project('run', 'pending', binding)).rejects.toThrow('closed');
  });

  it('mounts graph nodes on the host fiber with separate services, registries and buses', async () => {
    const host = new Context();
    host.provide('hostOnly', 'private');
    const nodes: Context[] = [];
    const graph = new GraphSessionCompositions({
      owner: host,
      active: async () => true,
      plugins: async () => [
        (ctx) => {
          nodes.push(ctx.root);
          ctx.provide('nodeValue', nodes.length);
          expect(ctx.root.get('hostOnly')).toBeUndefined();
        }
      ]
    });
    const binding = { bindingId: 'binding', tools: [] } as unknown as ExecutionBinding;
    try {
      await graph.project('run', 'a', binding);
      await graph.project('run', 'b', binding);
      const [a, b] = nodes;
      expect([a!.get('nodeValue'), b!.get('nodeValue'), host.get('nodeValue')]).toEqual([
        1,
        2,
        undefined
      ]);
      expect(
        host.fiber
          .getEffects()
          .filter((e) => e.label.startsWith('graph node'))
          .map((e) => e.children.length)
      ).toEqual([1, 1]);
      await verifyEventBoundaries(host, a!, b!);
      await graph.release('run', 'a');
      expect(a!.fiber.state).toBe(FiberState.DISPOSED);
      await graph.project('run', 'b', binding);
      expect(nodes).toHaveLength(2);
      expect(b!.get('nodeValue')).toBe(2);
    } finally {
      await host.fiber.dispose();
    }
    expect(nodes.every((ctx) => ctx.fiber.state === FiberState.DISPOSED)).toBe(true);
  });

  it.each(['api', 'personal-local'])(
    'isolates two generations and two graph nodes and honors a held lease on %s',
    async (host) => {
      const createLocal = async () => {
        const directory = await mkdtemp(join(tmpdir(), 'keeco-scope-'));
        onTestFinished(() => rm(directory, { recursive: true, force: true }));
        return createLocalPlatformRuntime({
          monitorCapacity: 30,
          sqliteFilename: join(directory, 'owner.sqlite')
        });
      };
      const runtime = await (host === 'api' ? createPlatformRuntime(30) : createLocal());
      const privateService = host === 'api' ? 'monitor' : 'sqliteDatabase';
      const { context: owner, harness: bootstrap } = runtime;
      const nodes: Context[] = [];
      const graph = new GraphSessionCompositions({
        owner,
        active: async () => true,
        plugins: async () => [
          (ctx) => {
            nodes.push(ctx.root);
            expect(ctx.get(privateService)).toBeUndefined();
            expect(ctx.get('slot')).toBeUndefined();
          }
        ]
      });
      const binding = { bindingId: 'bound', tools: [] } as unknown as ExecutionBinding;
      const mount = (slot: string, installationId?: string) =>
        bootstrap.mount({
          role: 'api',
          ownerId: bootstrap.ownerId,
          publicationId: 'shared',
          ...(installationId ? { installationId } : {}),
          entries: [],
          moduleResolver: new ModuleResolver({ mode: 'release' }),
          spec: {
            hostServices: [
              (ctx) => {
                ctx.provide('slot', slot);
              }
            ]
          }
        });
      try {
        const a = await mount('default');
        const b = await mount('installed', 'installed');
        const left = a.internalContext();
        const right = b.internalContext();
        expect([left.get('slot'), right.get('slot'), owner.get('slot')]).toEqual([
          'default',
          'installed',
          undefined
        ]);
        expect(owner.get(privateService)).toBeDefined();
        expect([left.get(privateService), right.get(privateService)]).toEqual([
          undefined,
          undefined
        ]);
        await graph.project('run', 'a', binding);
        await graph.project('run', 'b', binding);
        expect(nodes).toHaveLength(2);
        await verifyEventBoundaries(owner, left, right, ...nodes);
        const lease = await bootstrap.acquire({
          publicationId: 'shared',
          bindingId: 'bound',
          kind: 'background'
        });
        try {
          expect(a.admission.inFlightCount).toBe(1);
          expect((await bootstrap.releaseInstallation('installed'))?.released).toBe(true);
          expect(right.fiber.state).toBe(FiberState.DISPOSED);
          expect(() => right.provide('late', true)).toThrow();
          expect(left.get('slot')).toBe('default');
          expect((await bootstrap.releaseDefault({ deadlineMs: 1 }))?.released).toBe(false);
          expect(left.get('slot')).toBe('default');
        } finally {
          await lease.release();
        }
        expect((await bootstrap.releaseDefault())?.released).toBe(true);
        expect(left.fiber.state).toBe(FiberState.DISPOSED);
      } finally {
        await runtime.close();
      }
      expect(nodes.every((ctx) => ctx.fiber.state === FiberState.DISPOSED)).toBe(true);
    }
  );
});
