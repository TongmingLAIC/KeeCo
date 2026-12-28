import { deferred } from './helpers/resource-deferred.js';
import { it, expect } from 'vitest';
import { Context, FiberState } from '@keeco/cordis';
it('settles an empty plugin during unload', async () => {
  const root = new Context();
  const fiber = root.plugin(() => {});
  await fiber.await();
  await fiber.dispose();
  await root.fiber.dispose();
});
it('awaits each disposer before releasing its dependency', async () => {
  const root = new Context();
  const entered = deferred<void>();
  const release = deferred<void>();
  const events: string[] = [];
  root.effect(() => () => {
    events.push('connection closed');
  });
  root.effect(() => async () => {
    events.push('flush started');
    entered.resolve();
    await release.promise;
    events.push('flush finished');
  });
  const closing = root.fiber.dispose();
  await entered.promise;
  expect(events).toEqual(['flush started']);
  release.resolve();
  await closing;
  expect(events).toEqual(['flush started', 'flush finished', 'connection closed']);
});

it('retries failed disposers in reverse registration order', async () => {
  const root = new Context();
  let failing = true;
  const events: string[] = [];
  for (const name of ['connection', 'writer'])
    root.effect(() => () => {
      events.push(name);
      if (failing) throw new Error(name);
    });
  await expect(root.fiber.dispose()).rejects.toThrow('Fiber 清理失败。');
  failing = false;
  await root.fiber.dispose();
  expect(events).toEqual(['writer', 'connection', 'writer', 'connection']);
});

it('activates the latest config after updates during asynchronous loading', async () => {
  const root = new Context(),
    entered = deferred<void>(),
    release = deferred<void>();
  const seen: number[] = [];
  const fiber = root.plugin(
    async (_ctx, config: { value: number }) => {
      seen.push(config.value);
      if (config.value === 1) {
        entered.resolve();
        await release.promise;
      }
    },
    { value: 1 }
  );
  await entered.promise;
  fiber.update({ value: 2 });
  fiber.update({ value: 3 });
  release.resolve();
  await fiber.await();
  expect(seen).toEqual([1, 3]);
  expect(fiber.config.value).toBe(3);
  await root.fiber.dispose();
});
it('releases update hooks and dynamic event buckets across 1000 restarts', async () => {
  const root = new Context();
  const fiber = root.plugin(
    (ctx, config: { iteration: number }) => {
      ctx.on('internal/update', (_config, _save, next) => next());
      (ctx.on as unknown as (name: string, callback: () => void) => void)(
        'temporary-' + config.iteration,
        () => {}
      );
    },
    { iteration: 0 }
  );
  await fiber.await();
  for (let i = 1; i <= 1000; i++) {
    await fiber.update({ iteration: i });
    await fiber.await();
  }
  expect([...fiber._hooks['internal/update']!]).toHaveLength(1);
  expect(
    Object.keys(root.events._hooks).filter((key) => key.startsWith('temporary-'))
  ).toHaveLength(1);
  await fiber.dispose();
  expect(
    Object.keys(root.events._hooks).filter((key) => key.startsWith('temporary-'))
  ).toHaveLength(0);
  await root.fiber.dispose();
});
it('rejects repeated next without running the terminal twice', async () => {
  const root = new Context();
  let calls = 0;
  (root.on as unknown as (name: string, callback: (next: () => void) => void) => void)(
    'chain',
    (next: () => void) => {
      next();
      next();
    }
  );
  expect(() =>
    (root.waterfall as unknown as (name: string, next: () => void) => void)('chain', () => calls++)
  ).toThrow('already called');
  expect(calls).toBe(1);
  await root.fiber.dispose();
});

it('fences failed dependency cleanup until explicit recovery without withdrawing its replacement', async () => {
  const root = new Context();
  let failing = true,
    live = 0,
    starts = 0;
  const original = { value: 1 };
  const withdraw = root.provide('lifecycleDependency', original);
  const consumer = root.plugin({
    inject: ['lifecycleDependency'],
    apply(ctx) {
      live++;
      starts++;
      const dependency = ctx.get('lifecycleDependency');
      ctx.effect(() => () => {
        // Cleanup retries retain the activation's injected service snapshot.
        expect(Reflect.get(ctx, 'lifecycleDependency')).toBe(dependency);
        if (failing) throw new Error('resource still held');
        live--;
      });
    }
  });
  try {
    await consumer;
    await expect(withdraw()).rejects.toThrow('效果清理失败');
    expect(consumer.state).toBe(FiberState.FAILED);
    const replacement = { value: 2 };
    root.provide('lifecycleDependency', replacement);
    await expect(consumer.await()).rejects.toThrow('Fiber 清理失败。');
    consumer.update({ revision: 2 });
    await expect(consumer.await()).rejects.toThrow('Fiber 清理失败。');
    expect({ starts, live }).toEqual({ starts: 1, live: 1 });
    failing = false;
    await withdraw();
    expect(root.get('lifecycleDependency')).toBe(replacement);
    expect(live).toBe(0);
    await consumer.restart();
    expect({ starts, live, state: consumer.state }).toEqual({
      starts: 2,
      live: 1,
      state: FiberState.ACTIVE
    });
  } finally {
    failing = false;
    await root.fiber.dispose();
  }
  expect(live).toBe(0);
});

it('does not treat a dependent startup error as a failed resource release', async () => {
  const root = new Context();
  const withdraw = root.provide('failedStartupDependency', {});
  const consumer = root.plugin({
    inject: ['failedStartupDependency'],
    apply() {
      throw new Error('startup refused');
    }
  });
  await expect(consumer.await()).rejects.toThrow('startup refused');
  await withdraw();
  await root.fiber.dispose();
});
