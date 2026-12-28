import { deferred } from './helpers/resource-deferred.js';
import { describe, expect, it } from 'vitest';
import { Context } from '@keeco/cordis';

describe('resource cleanup confirmation', () => {
  it('continues nested cleanup after an earlier disposer never settles', async () => {
    const root = new Context();
    root.fiber.cleanupTimeoutMs = 20;
    const gate = deferred<void>();
    let released = 0,
      started = 0;
    root.effect(function* () {
      yield () => {
        released++;
      };
      yield () => {
        started++;
        return gate.promise;
      };
    });
    await expect(root.fiber.dispose()).rejects.toThrow();
    await new Promise((resolve) => setTimeout(resolve, 30));
    expect(released).toBe(1);
    expect(started).toBe(1);
    gate.resolve();
    await root.fiber.dispose();
    expect(started).toBe(1);
    expect(released).toBe(1);
  });
  it('attempts every nested disposer, rejects, and retries only failed work', async () => {
    const ctx = new Context();
    let released = 0,
      attempts = 0;
    ctx.effect(function* () {
      yield () => {
        released++;
      };
      yield () => {
        if (++attempts === 1) throw Error('release failed');
      };
    });
    await expect(ctx.fiber.dispose()).rejects.toThrow('Fiber 清理失败。');
    expect(released).toBe(1);
    expect(ctx.fiber.getEffects()).toHaveLength(1);
    await ctx.fiber.dispose();
    expect(released).toBe(1);
    expect(attempts).toBe(2);
    expect(ctx.fiber.getEffects()).toHaveLength(0);
  });
  it('propagates child cleanup failure through the actual plugin owner', async () => {
    const root = new Context();
    let fail = true;
    await root.plugin((ctx) => {
      ctx.effect(() => () => {
        if (fail) throw Error('child');
      });
    });
    await expect(root.fiber.dispose()).rejects.toThrow('Fiber 清理失败。');
    fail = false;
    await root.fiber.dispose();
  });
  it('bounds an uncooperative cleanup without starting another concurrent release', async () => {
    const root = new Context();
    root.fiber.cleanupTimeoutMs = 20;
    const gate = deferred<void>();
    let attempts = 0;
    root.effect(() => () => {
      attempts++;
      return gate.promise;
    });
    await expect(root.fiber.dispose()).rejects.toThrow('Fiber 清理失败。');
    await expect(root.fiber.dispose()).rejects.toThrow('Fiber 清理失败。');
    expect(attempts).toBe(1);
    gate.resolve();
    await root.fiber.dispose();
    expect(root.fiber.getEffects()).toHaveLength(0);
  });
});
