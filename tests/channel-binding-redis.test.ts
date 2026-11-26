import { spawn, spawnSync } from 'node:child_process';
import type { ChildProcess } from 'node:child_process';
import { createServer } from 'node:net';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { InMemoryChannelBindingCodeStore, CHANNEL_BINDING_CODE_INVALID } from '@keeco/identity';
import { RedisNamespace, connectRedis, type RedisConnection } from '@keeco/redis';
import { RedisChannelBindingCodeStore } from '../apps/api/src/channel-binding-redis.js';

/**
 * P19 batch 41: the Redis channel binding code store is a fidelity port of
 * the legacy repository/redis/channel_binding.go scripts. A real
 * `redis-server` binary is spawned on a loopback port (no persistence); the
 * same honesty rule as the P08 suite applies — machines without the binary
 * report "not tested".
 *
 * Assertions pin the legacy semantics: put replaces the previous in-flight
 * code, claim is single-use, the failure counter locks after the threshold
 * WITHOUT consuming a valid code (the legitimate holder keeps the code), a
 * successful claim clears the counter, and crossing the threshold locks on
 * the NEXT claim.
 */

const REDIS_PASSWORD = 'p41-test-password';
const hasRedisServer = spawnSync('redis-server', ['--version'], { stdio: 'ignore' }).status === 0;
const describeRedis = hasRedisServer ? describe : describe.skip;

const cleanup: (() => Promise<unknown>)[] = [];
afterEach(async () => {
  for (const close of cleanup.splice(0).reverse()) await close();
});

function freePort(): Promise<number> {
  return new Promise((resolvePort, reject) => {
    const server = createServer();
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const address = server.address();
      if (!address || typeof address === 'string') {
        server.close(() => reject(new Error('no port')));
        return;
      }
      server.close(() => resolvePort(address.port));
    });
  });
}

async function startRedis(): Promise<{ connection: RedisConnection; port: number }> {
  const port = await freePort();
  const child: ChildProcess = spawn(
    'redis-server',
    [
      '--port',
      String(port),
      '--bind',
      '127.0.0.1',
      '--requirepass',
      REDIS_PASSWORD,
      '--save',
      '',
      '--appendonly',
      'no'
    ],
    { stdio: 'ignore' }
  );
  cleanup.push(async () => {
    if (child.exitCode !== null || child.signalCode !== null) return;
    await new Promise((resolveWait) => {
      child.once('exit', resolveWait);
      child.kill('SIGKILL');
    });
  });
  // Production connections deliberately fail on the first error. Wait for
  // this test-owned child to finish booting before exercising that contract.
  const deadline = Date.now() + 5000;
  for (;;) {
    if (child.exitCode !== null || child.signalCode !== null)
      throw new Error('redis-server exited before becoming ready');
    try {
      const connection = await connectRedis({
        address: `127.0.0.1:${port}`,
        password: REDIS_PASSWORD,
        connectTimeoutMs: 500
      });
      cleanup.push(() => connection.close());
      return { connection, port };
    } catch (error) {
      if (Date.now() >= deadline) throw error;
      await new Promise((resolveWait) => setTimeout(resolveWait, 25));
    }
  }
}

it.each([undefined, 'installation:3:host'])(
  'round-trips the code owner through the Redis wire format with pin %s',
  async (authorizationKey) => {
    let stored = '';
    const evaluate = vi.fn(async (_script: string, request: { arguments: string[] }) => {
      if (!stored) {
        stored = request.arguments[0]!;
        return 1;
      }
      return [1, stored, 0, 0];
    });
    const connection = {
      isReady: () => true,
      client: { eval: evaluate }
    } as unknown as RedisConnection;
    const store = new RedisChannelBindingCodeStore(connection, new RedisNamespace('test-wire'));
    const owner = {
      tenantId: 'tenant-1',
      userId: 'user-1',
      ...(authorizationKey ? { authorizationKey } : {})
    };
    await store.put('telegram', owner, 'aaaaaaaaaa', 600_000);
    await expect(store.claim('telegram', 'tg-1', 'aaaaaaaaaa')).resolves.toEqual(owner);
  }
);

describeRedis('Redis channel binding code store — legacy fidelity', () => {
  it('persists the installation pin with the issuing actor', async () => {
    const { connection } = await startRedis();
    const store = new RedisChannelBindingCodeStore(
      connection,
      new RedisNamespace('test-installation')
    );
    const owner = {
      tenantId: 'tenant-1',
      userId: 'user-1',
      authorizationKey: 'installation:3:host'
    };
    await store.put('telegram', owner, 'aaaaaaaaaa', 600_000);
    await expect(store.claim('telegram', 'tg-1', 'aaaaaaaaaa')).resolves.toEqual(owner);
  });

  it('puts, claims single-use, replaces in-flight codes, and clears the counter on success', async () => {
    const { connection } = await startRedis();
    const store = new RedisChannelBindingCodeStore(connection, new RedisNamespace('test-b41'));

    await store.put('telegram', { tenantId: 'tenant-1', userId: 'user-1' }, 'aaaaaaaaaa', 600_000);
    await expect(store.claim('telegram', 'tg-1', 'aaaaaaaaaa')).resolves.toEqual({
      tenantId: 'tenant-1',
      userId: 'user-1'
    });
    // Single-use: the second claim misses.
    await expect(store.claim('telegram', 'tg-1', 'aaaaaaaaaa')).rejects.toBe(
      CHANNEL_BINDING_CODE_INVALID
    );

    // Re-issue explicitly invalidates the previous in-flight code.
    await store.put('telegram', { tenantId: 'tenant-1', userId: 'user-1' }, 'bbbbbbbbbb', 600_000);
    await store.put('telegram', { tenantId: 'tenant-1', userId: 'user-1' }, 'cccccccccc', 600_000);
    await expect(store.claim('telegram', 'tg-1', 'bbbbbbbbbb')).rejects.toBe(
      CHANNEL_BINDING_CODE_INVALID
    );
    await expect(store.claim('telegram', 'tg-1', 'cccccccccc')).resolves.toEqual({
      tenantId: 'tenant-1',
      userId: 'user-1'
    });

    // A successful claim clears the failure counter: one miss then a hit
    // must not accumulate lockout history.
    await store.put('telegram', { tenantId: 'tenant-1', userId: 'user-1' }, 'dddddddddd', 600_000);
    await expect(store.claim('telegram', 'tg-2', 'nope000000')).rejects.toBe(
      CHANNEL_BINDING_CODE_INVALID
    );
    await expect(store.claim('telegram', 'tg-2', 'dddddddddd')).resolves.toEqual({
      tenantId: 'tenant-1',
      userId: 'user-1'
    });
  });

  it('locks the claimant after the threshold WITHOUT consuming a valid code', async () => {
    const { connection } = await startRedis();
    const store = new RedisChannelBindingCodeStore(connection, new RedisNamespace('test-b41'));

    await store.put('wechat', { tenantId: 'tenant-1', userId: 'user-1' }, 'eeeeeeeeee', 600_000);
    // Four misses: below the threshold — no lock yet.
    for (let i = 0; i < 4; i += 1)
      await expect(store.claim('wechat', 'wx-attacker', 'miss00000x'.slice(0, 10))).rejects.toBe(
        CHANNEL_BINDING_CODE_INVALID
      );
    // The fifth miss crosses the counter to the threshold; per the legacy
    // check-before-consume order, THIS claim still evaluates the code.
    await expect(store.claim('wechat', 'wx-attacker', 'miss000001')).rejects.toBe(
      CHANNEL_BINDING_CODE_INVALID
    );
    // Still unlocked at exactly threshold-minus-lock: the lock engages on the
    // NEXT claim from this identity, and the valid code is NOT consumed.
    await store.put('wechat', { tenantId: 'tenant-1', userId: 'user-1' }, 'ffffffffff', 600_000);
    // Five misses now (counter = 5): claim attempts lock the identity...
    await expect(store.claim('wechat', 'wx-attacker', 'ffffffffff')).rejects.toBe(
      CHANNEL_BINDING_CODE_INVALID
    );
    // ...and the code survives for the legitimate holder.
    await expect(store.claim('wechat', 'wx-legit', 'ffffffffff')).resolves.toEqual({
      tenantId: 'tenant-1',
      userId: 'user-1'
    });
  });

  it('a different claimant identity is not affected by another identity lockout', async () => {
    const { connection } = await startRedis();
    const store = new RedisChannelBindingCodeStore(connection, new RedisNamespace('test-b41'));
    await store.put('telegram', { tenantId: 'tenant-1', userId: 'user-1' }, 'aaaaaaaaaa', 600_000);
    for (let i = 0; i < 6; i += 1)
      await expect(store.claim('telegram', 'tg-locked', 'miss00000x'.slice(0, 10))).rejects.toBe(
        CHANNEL_BINDING_CODE_INVALID
      );
    // The locked identity stays locked (its own counter keeps extending)...
    await expect(store.claim('telegram', 'tg-locked', 'aaaaaaaaaa')).rejects.toBe(
      CHANNEL_BINDING_CODE_INVALID
    );
    // ...but the failure counter is per provider identity: a distinct
    // claimant can still consume the code.
    await expect(store.claim('telegram', 'tg-other', 'aaaaaaaaaa')).resolves.toEqual({
      tenantId: 'tenant-1',
      userId: 'user-1'
    });
  });
});

describe('in-memory store parity with the Redis lockout semantics', () => {
  it('locks on the next claim after the threshold and preserves the code', async () => {
    const store = new InMemoryChannelBindingCodeStore();
    await store.put('wechat', { tenantId: 't', userId: 'u' }, 'aaaaaaaaaa', 600_000);
    for (let i = 0; i < 5; i += 1)
      await expect(store.claim('wechat', 'wx-1', 'miss00000x'.slice(0, 10))).rejects.toBe(
        CHANNEL_BINDING_CODE_INVALID
      );
    // Locked: the valid code is not consumed.
    await expect(store.claim('wechat', 'wx-1', 'aaaaaaaaaa')).rejects.toBe(
      CHANNEL_BINDING_CODE_INVALID
    );
    await expect(store.claim('wechat', 'wx-2', 'aaaaaaaaaa')).resolves.toEqual({
      tenantId: 't',
      userId: 'u'
    });
  });
});
