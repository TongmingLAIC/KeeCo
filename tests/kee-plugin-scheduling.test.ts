import type { Context } from '@keeco/cordis';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { keeWorkspacePlugin } from '../apps/api/src/kee/plugin.js';

describe('Kee workspace scheduling', () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it('backs off while the inbox is idle and stops scheduling on dispose', async () => {
    vi.useFakeTimers();
    const store = {
      open: vi.fn(async () => {}),
      recover: vi.fn(async () => {}),
      next: vi.fn(async () => undefined)
    };
    let dispose: (() => Promise<void>) | undefined;
    const ctx = {
      logger: { warn: vi.fn() },
      effect: vi.fn((factory: () => () => Promise<void>) => {
        dispose = factory();
      })
    } as unknown as Context;
    const actor = { tenantId: 'tenant', userId: 'user', ownerId: 'owner' };

    await keeWorkspacePlugin(
      store as never,
      async () => actor,
      async () => ''
    ).apply(ctx);
    await Promise.resolve();
    await Promise.resolve();
    await Promise.resolve();
    await Promise.resolve();
    expect(store.next).toHaveBeenCalledTimes(1);

    await vi.advanceTimersByTimeAsync(3_000);
    expect(store.next).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(6_000);
    expect(store.next).toHaveBeenCalledTimes(3);
    await vi.advanceTimersByTimeAsync(12_000);
    expect(store.next).toHaveBeenCalledTimes(4);

    await dispose!();
    await vi.advanceTimersByTimeAsync(30_000);
    expect(store.next).toHaveBeenCalledTimes(4);
  });
});
