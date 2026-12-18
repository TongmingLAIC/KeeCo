import { spawn, spawnSync } from 'node:child_process';
import type { ChildProcess } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { SqliteDatabase, sqliteEngine } from '@keeco/storage';
import { RedisNamespace, connectRedis, createRateLimiter } from '@keeco/redis';
import {
  InMemoryRateWindow,
  MemoryBudgetReservations,
  QuotaExceededError,
  QuotaGuard,
  createInMemoryRateWindows,
  createSqlRateWindows,
  openSqliteBudgetReservations,
  type RateWindowFactory
} from '@keeco/quota';

/**
 * P09 batch 2: quota guard contract. The in-memory factory proves the policy
 * semantics; the Redis factory (P08 RateLimiter, structurally a RateWindow)
 * proves the multi-node path plugs in without an adapter and stays atomic
 * under concurrency. Redis tests spawn a real redis-server like the P08
 * suite and skip when the binary is absent.
 */

function quotaContract(name: string, make: () => Promise<RateWindowFactory>): void {
  describe(`quota guard (${name})`, () => {
    it('admits up to the limit inside one window, then denies with retryAfterMs', async () => {
      const guard = new QuotaGuard(await make());
      const req = { tenantId: 't1', subject: 'model:chat', limit: 2, windowMs: 10_000 };
      expect(await guard.checkRequest(req)).toMatchObject({
        allowed: true,
        remaining: 1,
        retryAfterMs: 0
      });
      expect(await guard.checkRequest(req)).toMatchObject({ allowed: true, remaining: 0 });
      const denied = await guard.checkRequest(req);
      expect(denied.allowed).toBe(false);
      expect(denied.remaining).toBe(0);
      expect(denied.retryAfterMs).toBeGreaterThan(0);
      expect(denied.retryAfterMs).toBeLessThanOrEqual(10_000);
    });

    it('isolates tenants and subjects', async () => {
      const guard = new QuotaGuard(await make());
      const base = { limit: 1, windowMs: 10_000 };
      await guard.checkRequest({ tenantId: 't1', subject: 'a', ...base });
      expect((await guard.checkRequest({ tenantId: 't1', subject: 'a', ...base })).allowed).toBe(
        false
      );
      expect((await guard.checkRequest({ tenantId: 't2', subject: 'a', ...base })).allowed).toBe(
        true
      );
      expect((await guard.checkRequest({ tenantId: 't1', subject: 'b', ...base })).allowed).toBe(
        true
      );
    });

    it('enforceRequest throws QuotaExceededError with retryAfterMs when denied', async () => {
      const guard = new QuotaGuard(await make());
      const req = { tenantId: 't1', subject: 'strict', limit: 1, windowMs: 10_000 };
      await guard.enforceRequest(req);
      await expect(guard.enforceRequest(req)).rejects.toSatisfy(
        (e: unknown) =>
          e instanceof QuotaExceededError && e.code === 'quota_exceeded' && e.retryAfterMs > 0
      );
    });

    it('spends exactly `limit` slots under a concurrent burst', async () => {
      const guard = new QuotaGuard(await make());
      const req = { tenantId: 't1', subject: 'burst', limit: 10, windowMs: 10_000 };
      const results = await Promise.all(Array.from({ length: 25 }, () => guard.checkRequest(req)));
      expect(results.filter((r) => r.allowed)).toHaveLength(10);
    });
  });
}

describe('in-memory rate window (unit)', () => {
  it('expires windows and validates arguments', async () => {
    let now = 1_000;
    const window = new InMemoryRateWindow(() => now);
    expect((await window.consume('b', 1, 500)).allowed).toBe(true);
    expect((await window.consume('b', 1, 500)).allowed).toBe(false);
    now += 501; // window expired: the bucket restarts
    expect((await window.consume('b', 1, 500)).allowed).toBe(true);
    await expect(window.consume('b', 0, 500)).rejects.toThrow(/positive integer/);
    await expect(window.consume('b', 1, 0)).rejects.toThrow(/positive ms/);
    await expect(window.status('b', 0, 500)).rejects.toThrow(/positive integer/);
    await expect(window.status('b', 1, 0)).rejects.toThrow(/positive ms/);
    await expect(window.status('b', 1, -100)).rejects.toThrow(/positive ms/);
    await expect(window.status('b', 1, Number.NaN)).rejects.toThrow(/positive ms/);
  });

  it('sweeps expired buckets on access and enforces a bounded bucket cap', async () => {
    let now = 1_000;
    const window = new InMemoryRateWindow(() => now, 50);
    for (let i = 0; i < 40; i += 1) {
      await window.consume(`short-${i}`, 5, 1_000);
    }
    await window.consume('long', 10, 60_000);
    expect(window.size).toBe(41);

    // Advance past the short windows: status() sweeps all expired entries while keeping 'long'.
    now = 5_000;
    expect(await window.status('long', 10, 60_000)).toMatchObject({
      allowed: true,
      consumed: 1,
      remaining: 9
    });
    expect(window.size).toBe(1);

    // Bursting more distinct active buckets than maxBuckets keeps memory bounded.
    for (let i = 0; i < 80; i += 1) {
      await window.consume(`burst-${i}`, 5, 60_000);
    }
    expect(window.size).toBeLessThanOrEqual(50);
  });

  it('isolates tenants with delimiter characters and shares state across forTenant calls', async () => {
    const now = 1_000;
    const factory = createInMemoryRateWindows(() => now);
    await factory.forTenant('a:b').consume('c', 1, 60_000);
    expect((await factory.forTenant('a').consume('b:c', 1, 60_000)).allowed).toBe(true);
    expect((await factory.forTenant('a:b').consume('c', 1, 60_000)).allowed).toBe(false);
  });
});

quotaContract('in-memory', async () => createInMemoryRateWindows());

const opened: { db: SqliteDatabase; directory: string }[] = [];
afterEach(async () => {
  for (const { db, directory } of opened.splice(0)) {
    await db.close();
    await rm(directory, { recursive: true, force: true });
  }
});

async function rateWindowDatabase(): Promise<SqliteDatabase> {
  const directory = await mkdtemp(join(tmpdir(), 'keeco-rate-windows-'));
  const db = await SqliteDatabase.open(join(directory, 'db.sqlite'));
  opened.push({ db, directory });
  // The Web host's table from migrations/0078; no SQLite host keeps shared windows.
  await db.query(`CREATE TABLE quota_rate_windows (tenant_id TEXT NOT NULL, bucket TEXT NOT NULL,
    window_ms INTEGER NOT NULL, window_start INTEGER NOT NULL, consumed INTEGER NOT NULL,
    PRIMARY KEY (tenant_id, bucket, window_ms))`);
  return db;
}

quotaContract('SQL', async () => createSqlRateWindows(sqliteEngine(await rateWindowDatabase())));

describe('SQL rate windows', () => {
  it('count a lagging clock against the newer window instead of reopening the older one', async () => {
    const engine = sqliteEngine(await rateWindowDatabase());
    const ahead = createSqlRateWindows(engine, undefined, () => 20_100).forTenant('t1');
    const behind = createSqlRateWindows(engine, undefined, () => 19_900).forTenant('t1');
    expect(await behind.consume('b', 2, 10_000)).toMatchObject({
      allowed: true,
      resetAtMs: 20_000
    });
    expect(await behind.consume('b', 2, 10_000)).toMatchObject({ allowed: true, remaining: 0 });
    expect(await ahead.consume('b', 2, 10_000)).toMatchObject({ allowed: true, resetAtMs: 30_000 });
    expect(await behind.consume('b', 2, 10_000)).toMatchObject({ allowed: true, remaining: 0 });
    expect(await behind.consume('b', 2, 10_000, 5)).toMatchObject({ allowed: false });
    expect(await ahead.status!('b', 2, 10_000)).toMatchObject({ consumed: 7, allowed: false });
  });

  it('never decreases consumed when a tighter limit or smaller amount hits the cap', async () => {
    const engine = sqliteEngine(await rateWindowDatabase());
    const tenant = createSqlRateWindows(engine, undefined, () => 20_100).forTenant('t1');

    expect(await tenant.consume('api', 10, 10_000, 10)).toMatchObject({
      allowed: true,
      remaining: 0
    });
    expect(await tenant.consume('api', 2, 10_000, 1)).toMatchObject({
      allowed: false,
      remaining: 0
    });
    expect(await tenant.status!('api', 10, 10_000)).toMatchObject({
      consumed: 10,
      allowed: false,
      remaining: 0
    });
    expect(await tenant.consume('api', 10, 10_000, 1)).toMatchObject({
      allowed: false,
      remaining: 0
    });

    expect(await tenant.consume('burst', 2, 10_000, 5)).toMatchObject({ allowed: false });
    expect(await tenant.consume('burst', 2, 10_000, 1)).toMatchObject({ allowed: false });
    expect(await tenant.status!('burst', 2, 10_000)).toMatchObject({
      consumed: 5,
      allowed: false
    });
  });

  it('aligns unconsumed and expired SQL status() resetAtMs with the fixed-window boundary', async () => {
    let at = 25_400;
    const engine = sqliteEngine(await rateWindowDatabase());
    const tenant = createSqlRateWindows(engine, undefined, () => at).forTenant('t1');

    expect(await tenant.status!('grid', 5, 10_000)).toEqual({
      allowed: true,
      remaining: 5,
      resetAtMs: 30_000,
      consumed: 0
    });
    expect(await tenant.consume('grid', 5, 10_000, 2)).toEqual({
      allowed: true,
      remaining: 3,
      resetAtMs: 30_000
    });

    at = 34_200;
    expect(await tenant.status!('grid', 5, 10_000)).toEqual({
      allowed: true,
      remaining: 5,
      resetAtMs: 40_000,
      consumed: 0
    });
  });
});

describe('QuotaGuard.peekRequest amount awareness and safe-integer bounds', () => {
  it('evaluates multi-unit request.amount in peekRequest and validates invalid amounts', async () => {
    const now = 1_000;
    const guard = new QuotaGuard(
      createInMemoryRateWindows(() => now),
      () => now
    );
    await guard.checkRequest({
      tenantId: 't1',
      subject: 'tpm',
      limit: 1_000,
      windowMs: 60_000,
      amount: 900
    });

    expect(
      await guard.peekRequest({
        tenantId: 't1',
        subject: 'tpm',
        limit: 1_000,
        windowMs: 60_000,
        amount: 100
      })
    ).toMatchObject({ allowed: true, remaining: 100, retryAfterMs: 0 });

    expect(
      await guard.peekRequest({
        tenantId: 't1',
        subject: 'tpm',
        limit: 1_000,
        windowMs: 60_000,
        amount: 101
      })
    ).toMatchObject({ allowed: false, remaining: 100, retryAfterMs: 60_000 });

    expect(
      await guard.peekRequest({
        tenantId: 't1',
        subject: 'fresh-over-limit',
        limit: 100,
        windowMs: 60_000,
        amount: 101
      })
    ).toMatchObject({ allowed: false, remaining: 100, retryAfterMs: 60_000 });

    await expect(
      guard.peekRequest({
        tenantId: 't1',
        subject: 'tpm',
        limit: 1_000,
        windowMs: 60_000,
        amount: 0
      })
    ).rejects.toThrow(/positive integer/);
    await expect(
      guard.peekRequest({
        tenantId: 't1',
        subject: 'tpm',
        limit: 1_000,
        windowMs: 60_000,
        amount: 1.5
      })
    ).rejects.toThrow(/positive integer/);
  });

  it('rejects unsafe integer limits/windows and saturates in-memory consumed counts at MAX_SAFE_INTEGER', async () => {
    const window = new InMemoryRateWindow(() => 1_000);
    await expect(window.consume('b', 1e20, 1_000)).rejects.toThrow(/positive integer/);
    await expect(window.consume('b', 10, 1e20)).rejects.toThrow(/positive ms/);
    await expect(window.status('b', 1e20, 1_000)).rejects.toThrow(/positive integer/);
    await expect(window.status('b', 10, 1e20)).rejects.toThrow(/positive ms/);
    expect(() => new InMemoryRateWindow(() => 1_000, 1e20)).toThrow(/positive integer/);

    await window.consume('huge', 10, 60_000, Number.MAX_SAFE_INTEGER - 5);
    await window.consume('huge', 10, 60_000, 100);
    const status = await window.status('huge', 10, 60_000);
    expect(status.consumed).toBe(Number.MAX_SAFE_INTEGER);
    expect(Number.isSafeInteger(status.consumed)).toBe(true);
    await expect(
      window.consume('huge', Number.MAX_SAFE_INTEGER, 60_000, 1)
    ).resolves.toMatchObject({ allowed: false, remaining: 0 });
  });

  it('rejects Date-overflowing reservation windowMs consistently and evicts oldest-expired memory holds first', async () => {
    let now = 10_000;
    const mem = new MemoryBudgetReservations(() => now);
    const sqlDb = await rateWindowDatabase();
    const sql = await openSqliteBudgetReservations(sqlDb, () => now);

    for (const store of [mem, sql]) {
      await expect(
        store.reserve({
          id: 'overflow-window',
          tenantId: 't1',
          bucket: 'tokens',
          limit: 100,
          amount: 10,
          windowMs: Number.MAX_SAFE_INTEGER
        })
      ).rejects.toThrow('invalid_budget_reservation');
    }

    await mem.reserve({
      id: 'later-expiry',
      tenantId: 't1',
      bucket: 'tokens',
      limit: 100,
      amount: 10,
      windowMs: 5_000
    });
    await mem.reserve({
      id: 'earlier-expiry',
      tenantId: 't1',
      bucket: 'tokens',
      limit: 100,
      amount: 10,
      windowMs: 1_000
    });
    await mem.settle('later-expiry', 10); // expiresAt = 15_000
    await mem.settle('earlier-expiry', 10); // expiresAt = 11_000

    let clockReads = 0;
    const trackedMem = new MemoryBudgetReservations(() => {
      clockReads += 1;
      return now;
    });
    await trackedMem.reserve({
      id: 'r-late',
      tenantId: 't1',
      bucket: 'tokens',
      limit: 100,
      amount: 10,
      windowMs: 5_000
    });
    await trackedMem.reserve({
      id: 'r-early',
      tenantId: 't1',
      bucket: 'tokens',
      limit: 100,
      amount: 10,
      windowMs: 1_000
    });
    await trackedMem.settle('r-late', 10);
    await trackedMem.settle('r-early', 10);

    now = 20_000;
    clockReads = 0;
    expect(await trackedMem.collectExpired(1)).toBe(1);
    expect(clockReads).toBe(1);

    // Move back to 12_000 so only r-late (expiresAt = 15_000) would still be active if r-early was collected first.
    now = 12_000;
    expect(await trackedMem.usage('t1', 'tokens')).toEqual({ charged: 10, reserved: 0 });
  });
});

const hasRedisServer = spawnSync('redis-server', ['--version'], { stdio: 'ignore' }).status === 0;
const describeRedis = hasRedisServer ? describe : describe.skip;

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

async function startRedis(port: number): Promise<ChildProcess> {
  const child = spawn(
    'redis-server',
    ['--port', String(port), '--bind', '127.0.0.1', '--save', '', '--appendonly', 'no'],
    { stdio: 'ignore' }
  );
  const deadline = Date.now() + 10_000;
  for (;;) {
    if (child.exitCode !== null)
      throw new Error(`redis-server exited early with code ${child.exitCode}`);
    try {
      const connection = await connectRedis({
        address: `127.0.0.1:${port}`,
        connectTimeoutMs: 300
      });
      await connection.close();
      return child;
    } catch {
      if (Date.now() > deadline) throw new Error('redis-server did not become ready');
      await new Promise((resolveWait) => setTimeout(resolveWait, 100));
    }
  }
}

function stopRedis(child: ChildProcess): Promise<void> {
  return new Promise((resolveStop) => {
    if (child.exitCode !== null) return resolveStop();
    child.once('exit', () => resolveStop());
    child.kill('SIGTERM');
    setTimeout(() => {
      if (child.exitCode === null) child.kill('SIGKILL');
    }, 3_000).unref();
  });
}

describeRedis('quota guard (spawned redis-server)', () => {
  let factory: RateWindowFactory | null = null;
  let teardown: (() => Promise<void>) | null = null;

  beforeAll(async () => {
    const port = await freePort();
    const server = await startRedis(port);
    const connection = await connectRedis({
      address: `127.0.0.1:${port}`,
      connectTimeoutMs: 1_000
    });
    teardown = async () => {
      await connection.close();
      await stopRedis(server);
    };
    // P08's RateLimiter structurally satisfies RateWindow: the contract suite
    // runs against the production Redis path with zero adaptation code.
    factory = createRateLimiter(connection, new RedisNamespace('keeco'));
  });

  afterAll(async () => {
    await teardown?.();
  });

  quotaContract('redis', async () => {
    if (!factory) throw new Error('redis factory was not initialized');
    return factory;
  });
});
