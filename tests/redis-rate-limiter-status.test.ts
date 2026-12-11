import { expect, it } from 'vitest';
import { RedisError, RedisNamespace, createRateLimiter, type RedisConnection } from '@keeco/redis';

function makeStubConnection(state: { value: string | null; ttl: number }): RedisConnection {
  return {
    client: {
      get: async () => state.value,
      pTTL: async () => state.ttl
    } as unknown as RedisConnection['client'],
    isReady: () => true,
    close: async () => {}
  };
}

it('reports allowed=false when status() sees consumed === limit', async () => {
  const connection = makeStubConnection({ value: '100', ttl: 45_000 });
  const limiter = createRateLimiter(connection, new RedisNamespace('keeco')).forTenant('t1');

  const exact = await limiter.status('tpm', 100, 60_000);
  expect(exact.allowed).toBe(false);
  expect(exact.remaining).toBe(0);
  expect(exact.consumed).toBe(100);
});

it('reports a full window resetAtMs for an absent bucket and validates status() bounds', async () => {
  const connection = makeStubConnection({ value: null, ttl: -2 });
  const limiter = createRateLimiter(connection, new RedisNamespace('keeco')).forTenant('t1');

  const before = Date.now();
  const empty = await limiter.status('tpm', 100, 60_000);
  expect(empty.allowed).toBe(true);
  expect(empty.remaining).toBe(100);
  expect(empty.consumed).toBe(0);
  expect(empty.resetAtMs).toBeGreaterThanOrEqual(before + 60_000);

  await expect(limiter.status('tpm', 0, 60_000)).rejects.toThrow(RedisError);
  await expect(limiter.status('tpm', 100, 0)).rejects.toThrow(RedisError);
});
