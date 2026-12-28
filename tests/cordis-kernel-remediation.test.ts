import { afterEach, describe, expect, it } from 'vitest';
import {
  Context,
  DisposableList,
  FiberState,
  Logger,
  Service,
  symbols,
  type Message,
  type Plugin
} from '@keeco/cordis';
import { Loader } from '@keeco/cordis-plugin-loader';
import { openComposition } from '@keeco/plugins';

const roots: Context[] = [];
function root() {
  const ctx = new Context();
  roots.push(ctx);
  return ctx;
}
afterEach(async () => {
  for (const ctx of roots.splice(0).reverse()) await ctx.fiber.dispose();
});

describe('Cordis diagnostics', () => {
  it('does not recursively re-enter an exporter that itself emits a diagnostic', () => {
    const ctx = root();
    let calls = 0;
    ctx.logger.exporter({
      export() {
        calls++;
        ctx.logger.warn('nested');
      }
    });
    ctx.logger.info('outer');
    expect(calls).toBe(1);
    expect(ctx.logger.buffer.map((message) => message.args[0])).toEqual(['outer', 'nested']);
  });
  it('retains warnings by default and rolls a chronological bounded buffer', () => {
    const ctx = root();
    ctx.logger.bufferSize = 3;
    const logger = ctx.logger('review');
    logger.debug('hidden');
    logger.warn('warning');
    expect(ctx.logger.buffer.map((message) => message.type)).toEqual(['warn']);
    logger.info('one');
    logger.error('two');
    logger.info('three');
    expect(ctx.logger.buffer.map((message) => message.args[0])).toEqual(['one', 'two', 'three']);
    expect(ctx.logger.buffer.map((message) => message.sn)).toEqual([3, 4, 5]);
    ctx.logger.bufferSize = 2;
    logger.info('four');
    expect(ctx.logger.buffer.map((message) => message.args[0])).toEqual(['three', 'four']);
    ctx.logger.bufferSize = 0;
    logger.error('not retained');
    expect(ctx.logger.buffer).toEqual([]);
  });

  it('does not retain mutable plugin arguments and tolerates cyclic log objects', () => {
    const ctx = root();
    const value: { text: string; self?: unknown } = { text: 'before' };
    ctx.logger.info(value);
    value.text = 'after';
    expect(ctx.logger.buffer[0]!.args).toEqual(['{"text":"before"}']);
    value.self = value;
    expect(() => ctx.logger.error(value)).not.toThrow();
    expect(ctx.logger.buffer[1]!.args).toEqual(['[unformattable log record]']);
    ctx.logger.info('x'.repeat(20000));
    expect(String(ctx.logger.buffer[2]!.args[0])).toHaveLength(10240);
    ctx.logger.info('%s', 'literal %s and %d');
    expect(Logger.safeFormat(ctx.logger.buffer[3]!)).toBe('literal %s and %d');
  });

  it('continues delivering diagnostics and teardown when one exporter throws', async () => {
    const ctx = root();
    const messages: Message[] = [];
    ctx.logger.exporter({
      export() {
        throw new Error('sink unavailable');
      }
    });
    ctx.logger.exporter({
      async export() {
        throw new Error('async sink unavailable');
      }
    });
    ctx.logger.exporter({
      export(message) {
        messages.push(message);
      }
    });
    const fiber = ctx.plugin((scope) => {
      scope.effect(() => () => scope.logger.warn('released'));
    });
    await fiber;
    await expect(fiber.dispose()).resolves.toBeUndefined();
    expect(messages.map((message) => Logger.safeFormat(message))).toContain('released');
    expect(ctx.logger.exporterErrors).toBe(2);
  });
});

describe('Loader ownership', () => {
  it('rejects executable configuration during trusted composition updates', async () => {
    const ctx = root();
    const composition = openComposition(ctx, [
      { id: 'literal', name: 'literal', config: { value: 1 } }
    ]);
    const observed: unknown[] = [];
    try {
      const fiber = await composition.mount({
        name: 'literal',
        plugin: {
          apply(_scope: Context, config: unknown) {
            observed.push(config);
          }
        }
      });
      fiber.update({ value: 2 });
      await fiber.await();
      expect(observed).toEqual([{ value: 1 }, { value: 2 }]);
      expect(() => fiber.update({ value: { __jsExpr: '1 + 2' } })).toThrow(
        '组合 JSON 不能包含 __jsExpr。'
      );
      await fiber.await();
      expect(fiber.state).toBe(FiberState.ACTIVE);
      expect(observed).toHaveLength(2);
    } finally {
      await composition.dispose();
    }
  });

  it('keeps equal isolation labels independent across loaders and writes each update once', async () => {
    const ctx = root();
    let simplified = 0;
    const Config = {
      '~standard': {
        version: 1 as const,
        vendor: 'kernel-review',
        validate(value: unknown) {
          return { value: value as { value: number } };
        }
      },
      simplify(value: unknown) {
        simplified++;
        return value;
      }
    };
    const provider: Plugin.Object<{ value: number }> = {
      name: 'review-provider',
      Config,
      apply(scope, config) {
        scope.provide('reviewService', config.value);
      }
    };
    const seen: number[] = [];
    const consumer: Plugin = {
      name: 'review-consumer',
      inject: ['reviewService'],
      apply(scope) {
        seen.push(scope.get('reviewService') as number);
      }
    };
    class ReviewLoader extends Loader {
      writes = 0;
      override write() {
        this.writes++;
      }
      override import(name: string) {
        return name === 'provider' ? provider : consumer;
      }
    }
    const firstFiber = ctx.isolate('loader').plugin(ReviewLoader);
    const secondFiber = ctx.isolate('loader').plugin(ReviewLoader);
    await firstFiber;
    await secondFiber;
    const first = firstFiber.ctx.loader as ReviewLoader;
    const second = secondFiber.ctx.loader as ReviewLoader;
    const isolate = { reviewService: 'shared' };
    for (const [loader, value] of [
      [first, 1],
      [second, 2]
    ] as const) {
      const providerOptions = { id: 'provider', name: 'provider', config: { value }, isolate };
      const consumerOptions = { id: 'consumer', name: 'consumer', isolate };
      await loader.create(providerOptions);
      await loader.create(consumerOptions);
      await loader.await();
      await loader.resolve('consumer').fiber;
    }
    expect(seen).toEqual([1, 2]);
    expect(first.owns(first.resolve('provider'))).toBe(true);
    expect(first.owns(second.resolve('provider'))).toBe(false);
    const writes = [first.writes, second.writes];
    const providerFiber = first.resolve('provider').fiber!;
    providerFiber.update({ value: 3 });
    await providerFiber.await();
    await first.await();
    expect(simplified).toBe(1);
    expect(first.writes).toBe(writes[0]! + 1);
    expect(second.writes).toBe(writes[1]);
    expect(second.resolve('consumer').fiber!.state).toBe(FiberState.ACTIVE);
    await firstFiber.dispose();
    expect(second.resolve('consumer').fiber!.ctx.get('reviewService')).toBe(2);
  });
});

describe('observe-only events', () => {
  it('contains synchronous and asynchronous failures while preserving dispatch this and order', async () => {
    const ctx = root();
    const carrier = { value: 7 };
    const seen: number[] = [];
    const on = ctx.events.on.bind(ctx.events);
    on('review/notification', () => {
      throw new Error('sync observer');
    });
    on('review/notification', async () => {
      throw new Error('async observer');
    });
    on('review/notification', function (this: typeof carrier, value: number) {
      seen.push(this.value + value);
    });
    ctx.events.emitSafe(carrier, 'review/notification', 2);
    expect(seen).toEqual([9]);
    await Promise.resolve();
    expect(ctx.logger.buffer.filter((message) => message.type === 'error')).toHaveLength(2);
  });

  it('keeps fallible assembly publication and rollback instead of silently accepting it', async () => {
    const ctx = root();
    const stop = ctx.on('internal/plugin', (fiber) => {
      if (fiber.uid) throw new Error('assembly denied');
    });
    let applied = false;
    expect(() =>
      ctx.plugin(() => {
        applied = true;
      })
    ).toThrow('assembly denied');
    stop();
    await ctx.fiber.dispose();
    expect(applied).toBe(false);
    expect(ctx.registry.size).toBe(0);
  });

  it('does not let a status observer prevent dependency activation or release', async () => {
    const ctx = root();
    const seen: string[] = [];
    ctx.on('internal/status', () => {
      throw new Error('observer failed');
    });
    const consumer = ctx.plugin({
      inject: ['reviewService'],
      apply(scope) {
        seen.push('active');
        scope.effect(() => () => {
          seen.push('released');
        });
      }
    });
    const provider = ctx.plugin((scope) => {
      scope.provide('reviewService', 1);
    });
    await provider;
    await consumer;
    expect(consumer.state).toBe(FiberState.ACTIVE);
    await provider.dispose();
    expect(seen).toEqual(['active', 'released']);
  });
});

describe('service resolution and lifecycle fast paths', () => {
  it('keeps list order and live iteration when values are deleted, prepended, or cleared', () => {
    const list = new DisposableList<object>();
    const a = {},
      b = {},
      c = {};
    const removeA = list.push(a);
    list.push(b);
    list.unshift(c);
    expect([...list]).toEqual([c, a, b]);
    const visited: object[] = [];
    for (const item of list) {
      visited.push(item);
      if (item === c) list.delete(a);
    }
    expect(visited).toEqual([c, b]);
    expect(removeA()).toBe(false);
    expect(list.clear()).toEqual([b, c]);
    expect(list.length).toBe(0);
    const removeB = list.push(b);
    expect(removeB()).toBe(true);
    expect(removeB()).toBe(false);
  });

  it('caches traced services by calling context without sharing intercepts or replacement instances', async () => {
    const ctx = root();
    class ReviewService extends Service<{ value: number }> {
      constructor(scope: Context) {
        super(scope, 'reviewService');
      }
      value() {
        return this[Service.resolveConfig]().value;
      }
    }
    const provider = ctx.plugin(ReviewService);
    await provider;
    const first = ctx.intercept('reviewService', { value: 1 });
    const second = ctx.intercept('reviewService', { value: 2 });
    const a = first.get('reviewService') as ReviewService;
    expect(first.get('reviewService')).toBe(a);
    expect(second.get('reviewService')).not.toBe(a);
    expect(a.value()).toBe(1);
    expect((second.get('reviewService') as ReviewService).value()).toBe(2);
    await provider.restart();
    expect(first.get('reviewService')).not.toBe(a);
  });

  it('keeps get interception and custom accessor diagnostics while enforcing undeclared reads', async () => {
    const ctx = root();
    const provider = ctx.plugin((scope) => {
      scope.provide('reviewService', 7);
    });
    await provider;
    let reads = 0;
    const observer = ctx.on('internal/get', (_scope, name, error, next) => {
      expect(error).toBeInstanceOf(Error);
      if (name === 'reviewService') reads++;
      return next();
    });
    const consumer = ctx.plugin({
      inject: ['reviewService'],
      apply(scope) {
        expect(Reflect.get(scope, 'reviewService')).toBe(7);
      }
    });
    await consumer;
    expect(reads).toBe(1);
    observer();
    await consumer.restart();
    expect(reads).toBe(1);
    const invalid = ctx.plugin((scope) => {
      Reflect.get(scope, 'reviewService');
    });
    await expect(invalid.await()).rejects.toThrow('without inject');
    await invalid.dispose();
    ctx.accessor('reviewAccessor', {
      get(_receiver, error) {
        expect(error).toBeInstanceOf(Error);
        return 8;
      }
    });
    expect(Reflect.get(ctx, 'reviewAccessor')).toBe(8);
  });

  it('tracks late injection declarations and does not retain disposed consumers', async () => {
    const ctx = root();
    let activations = 0;
    const consumer = ctx.plugin(() => {
      activations++;
    });
    await consumer;
    consumer.inject['reviewService'] = null;
    const provider = ctx.plugin((scope) => {
      scope.provide('reviewService', 1);
    });
    await provider;
    await consumer;
    expect(activations).toBe(2);
    await consumer.dispose();
    await provider.restart();
    expect(activations).toBe(2);
    expect(ctx.reflect.notify(['reviewService'])).toEqual([]);
  });

  it('does not cache Logger across effective configuration changes', () => {
    const ctx = root();
    const left = ctx.intercept('logger', { name: 'left', level: 3 });
    const right = ctx.intercept('logger', { name: 'right', level: 0 });
    expect(left.logger()).toBe(left.logger());
    expect(left.logger()).not.toBe(right.logger());
    left.logger.debug('visible');
    right.logger.warn('hidden');
    expect(ctx.logger.buffer.map((message) => message.name)).toEqual(['left']);
    left[symbols.intercept]['logger'] = { name: 'changed', level: 0 };
    left.logger.info('hidden');
    left.logger.error('visible');
    expect(ctx.logger.buffer.map((message) => message.name)).toEqual(['left', 'changed']);
  });

  it('preserves prepend, filtering and dynamic this while skipping removed listeners and deferring new ones', () => {
    const ctx = root();
    const seen: string[] = [];
    let removeSecond = () => {};
    ctx.events.on(
      'review/order',
      function (this: { tag: string }) {
        seen.push(`first:${this.tag}`);
        removeSecond();
        ctx.events.on('review/order', () => {
          seen.push('late');
        });
      },
      { prepend: true }
    );
    removeSecond = ctx.events.on('review/order', () => {
      seen.push('second');
    });
    ctx.events.emit({ tag: 'one' }, 'review/order');
    expect(seen).toEqual(['first:one']);
    seen.length = 0;
    ctx.events.emit({ tag: 'two', [Context.filter]: () => false }, 'review/order');
    expect(seen).toEqual([]);
    ctx.events.emit({ tag: 'three' }, 'review/order');
    expect(seen).toEqual(['first:three', 'late']);
  });
});
