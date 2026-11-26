import type { Context } from '@keeco/cordis';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { keeWorkspacePlugin } from '../apps/api/src/kee/plugin.js';

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((settle) => {
    resolve = settle;
  });
  return { promise, resolve };
}

function harness() {
  let subscribed = false;
  let trigger = () => {};
  const next = vi.fn(async (): Promise<string | undefined> => undefined);
  const claim = vi.fn(async () => false);
  const source = vi.fn(async () => ({ revision: 'r1', before: 'before', after: 'after' }));
  const attestRead = vi.fn(async () => {});
  const finish = vi.fn(async () => {});
  const generate = vi.fn(async () => '{"action":"quiet"}');
  const warn = vi.fn();
  const store = {
    open: vi.fn(async () => {}),
    recover: vi.fn(async () => {}),
    next,
    claim,
    source,
    attestRead,
    finish,
    withRead: async (_actor: unknown, read: () => Promise<unknown>) => read(),
    onInboxChange: vi.fn((wake: () => void) => {
      subscribed = true;
      trigger = () => {
        if (subscribed) wake();
      };
      return () => {
        subscribed = false;
      };
    })
  };
  let dispose: (() => Promise<void>) | undefined;
  const ctx = {
    logger: { warn },
    effect: vi.fn((factory: () => () => Promise<void>) => {
      dispose = factory();
    })
  } as unknown as Context;
  const actor = { tenantId: 'tenant', userId: 'user', ownerId: 'owner' };
  const flush = async () => {
    for (let turn = 0; turn < 8; turn += 1) await Promise.resolve();
  };
  const start = () => keeWorkspacePlugin(store as never, async () => actor, generate).apply(ctx);
  return {
    next,
    claim,
    warn,
    source,
    attestRead,
    finish,
    generate,
    flush,
    start,
    trigger: () => trigger(),
    dispose: () => dispose!()
  };
}

describe('Kee workspace event wake', () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it('wakes immediately on an inbox change and keeps a fallback timer', async () => {
    vi.useFakeTimers();
    const { next, flush, start, trigger, dispose } = harness();

    await start();
    await flush();
    expect(next).toHaveBeenCalledTimes(1);

    trigger();
    await flush();
    expect(next).toHaveBeenCalledTimes(2);

    await vi.advanceTimersByTimeAsync(30_000);
    expect(next).toHaveBeenCalledTimes(3);

    await dispose();
    trigger();
    await flush();
    await vi.advanceTimersByTimeAsync(30_000);
    expect(next).toHaveBeenCalledTimes(3);
  });

  it('re-arms the fallback from the wake instead of firing on the old deadline', async () => {
    vi.useFakeTimers();
    const { next, flush, start, trigger } = harness();

    await start();
    await flush();
    expect(next).toHaveBeenCalledTimes(1);

    // The wake at t = 20 s must replace the t = 30 s deadline with t = 50 s.
    await vi.advanceTimersByTimeAsync(20_000);
    trigger();
    await flush();
    expect(next).toHaveBeenCalledTimes(2);

    // Exactly at the original deadline: only an unreplaced timer could fire.
    await vi.advanceTimersByTimeAsync(10_000);
    expect(next).toHaveBeenCalledTimes(2);

    // Exactly at the re-armed deadline: the wake's own timer fires.
    await vi.advanceTimersByTimeAsync(20_000);
    expect(next).toHaveBeenCalledTimes(3);
  });

  it('re-reads the inbox when a commit lands while the drain is mid-read', async () => {
    vi.useFakeTimers();
    const { next, flush, start, trigger } = harness();
    const pending = deferred<string | undefined>();
    next.mockImplementationOnce(() => pending.promise);

    await start();
    await flush();
    expect(next).toHaveBeenCalledTimes(1);

    // A commit arrives after next() was issued but before it resolved.
    trigger();
    expect(next).toHaveBeenCalledTimes(1);
    pending.resolve(undefined);
    await flush();

    expect(next).toHaveBeenCalledTimes(2);
  });

  it('stops without another pass when disposed during an active drain', async () => {
    vi.useFakeTimers();
    const { next, warn, flush, start, trigger, dispose } = harness();
    const pending = deferred<string | undefined>();
    next.mockImplementationOnce(() => pending.promise);

    await start();
    await flush();
    expect(next).toHaveBeenCalledTimes(1);

    // The commit lands while next() is pending, then disposal aborts. The
    // drain must stop instead of scheduling the remembered rerun.
    trigger();
    const disposal = dispose();
    pending.resolve(undefined);
    await disposal;
    await flush();
    await vi.advanceTimersByTimeAsync(60_000);

    expect(next).toHaveBeenCalledTimes(1);
    expect(warn).not.toHaveBeenCalled();
  });

  it('releases a claim completed during disposal without starting a source read', async () => {
    const { next, claim, source, finish, warn, flush, start, dispose } = harness();
    const pending = deferred<boolean>();
    next.mockResolvedValueOnce('event-1');
    claim.mockImplementationOnce(() => pending.promise);
    await start();
    await flush();
    expect(claim).toHaveBeenCalledOnce();
    const disposal = dispose();
    pending.resolve(true);
    await disposal;
    expect(source).not.toHaveBeenCalled();
    expect(finish).toHaveBeenCalledWith(
      expect.anything(),
      'event-1',
      expect.any(String),
      'unknown'
    );
    expect(warn).not.toHaveBeenCalled();
  });

  it('does not dispatch a model read when disposal starts during attestation', async () => {
    const { next, claim, source, attestRead, finish, generate, flush, start, dispose } = harness();
    const pending = deferred<void>();
    next.mockResolvedValueOnce('event-1');
    claim.mockResolvedValueOnce(true);
    attestRead.mockImplementationOnce(() => pending.promise);
    await start();
    await vi.waitFor(() => expect(attestRead).toHaveBeenCalledOnce());
    const disposal = dispose();
    pending.resolve();
    await disposal;
    await flush();
    expect(generate).not.toHaveBeenCalled();
    expect(source).toHaveBeenCalledOnce();
    expect(finish).toHaveBeenCalledWith(
      expect.anything(),
      'event-1',
      expect.any(String),
      'unknown'
    );
  });

  it('does not claim an item that next() returns after disposal started', async () => {
    vi.useFakeTimers();
    const { next, claim, flush, start, dispose } = harness();
    const pending = deferred<string | undefined>();
    next.mockImplementationOnce(() => pending.promise);

    await start();
    await flush();
    expect(next).toHaveBeenCalledTimes(1);

    const disposal = dispose();
    // next() hands over an item after shutdown began: it stays unclaimed.
    pending.resolve('event-1');
    await disposal;
    await flush();

    expect(claim).not.toHaveBeenCalled();
  });
});
