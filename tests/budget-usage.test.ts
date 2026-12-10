import { mkdtemp, rm } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { randomBytes } from 'node:crypto';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { it, expect } from 'vitest';
import { newEntityId } from '@keeco/ids';
import {
  MemoryBudgetReservations,
  SqlBudgetReservations,
  openSqliteBudgetReservations,
  type BudgetReservationStore
} from '@keeco/quota';
import { SqliteDatabase, createPool, migrate, postgresEngine } from '@keeco/storage';
import { loadConfig } from '@keeco/config';
import { dropTestSchema } from './helpers/bounded-test-database.js';

async function verify(store: BudgetReservationStore) {
  const tenantId = newEntityId(),
    bucket = `goal:${newEntityId()}:tokens`;
  const request = { tenantId, bucket, amount: 60, limit: 1000, windowMs: null };
  expect(await store.usage!(tenantId, bucket)).toEqual({ charged: 0, reserved: 0 });
  const first = newEntityId();
  await store.reserve({ ...request, id: first });
  await store.settle(first, 40);
  const unknown = newEntityId();
  await store.reserve({ ...request, id: unknown });
  await store.settle(unknown, null);
  await store.reserve({ ...request, id: newEntityId(), tenantId: newEntityId() });
  await store.reserve({ ...request, id: newEntityId(), bucket: 'other' });
  expect(await store.usage!(tenantId, bucket)).toEqual({ charged: 40, reserved: 60 });
  // A read cannot release the unknown hold or spend remaining capacity.
  expect(await store.usage!(tenantId, bucket)).toEqual({ charged: 40, reserved: 60 });
  await store.settle(unknown, 0);
  expect(await store.usage!(tenantId, bucket)).toEqual({ charged: 40, reserved: 0 });
  return { tenantId, bucket };
}
it('reads separate charges and unresolved holds from memory with tenant and bucket isolation', async () => {
  await verify(new MemoryBudgetReservations());
});
it('excludes expired settled windows but retains old unknown holds and lifetime charges', async () => {
  let now = 0;
  const store = new MemoryBudgetReservations(() => now);
  const input = { tenantId: newEntityId(), bucket: 'timed', amount: 10, limit: 100, windowMs: 1 };
  const settled = newEntityId();
  await store.reserve({ ...input, id: settled });
  await store.settle(settled, 5);
  await store.reserve({ ...input, id: newEntityId() });
  now = 1_000_000;
  expect(await store.usage(input.tenantId, input.bucket)).toEqual({ charged: 0, reserved: 10 });
});
it('preserves the SQLite usage snapshot after closing and reopening its real database', async () => {
  const root = await mkdtemp(join(tmpdir(), 'keeco-budget-view-'));
  const path = join(root, 'isolated.sqlite');
  let db = await SqliteDatabase.open(path);
  try {
    let store = await openSqliteBudgetReservations(db);
    const key = await verify(store);
    await db.close();
    db = await SqliteDatabase.open(path);
    store = await openSqliteBudgetReservations(db);
    expect(await store.usage(key.tenantId, key.bucket)).toEqual({ charged: 40, reserved: 0 });
  } finally {
    await db.close();
    await rm(root, { recursive: true, force: true });
  }
});
it('never collects a hold, frees a window only after its settled expiry and settles once', async () => {
  const root = await mkdtemp(join(tmpdir(), 'keeco-budget-ledger-'));
  const db = await SqliteDatabase.open(join(root, 'isolated.sqlite'));
  try {
    let now = Date.parse('2026-01-01T00:00:00.000Z');
    const store = await openSqliteBudgetReservations(db, () => now);
    const other = await openSqliteBudgetReservations(db, () => now);
    const input = {
      tenantId: newEntityId(),
      bucket: 'timed',
      amount: 60,
      limit: 100,
      windowMs: 1000
    };
    const hold = newEntityId();
    expect(await store.reserve({ ...input, id: hold })).toBe(true);
    expect(await other.reserve({ ...input, id: hold })).toBe(true);
    expect(await store.usage(input.tenantId, input.bucket)).toEqual({ charged: 0, reserved: 60 });

    // Time alone releases nothing.
    now += 365 * 86_400_000;
    expect(await store.collectExpired()).toBe(0);
    expect(await other.reserve({ ...input, id: newEntityId() })).toBe(false);
    expect(await store.findPending(hold)).toMatchObject({ id: hold, amount: 60 });

    // Settlements race each other and the collector: one charge, and the window starts at settlement.
    const settled = await Promise.allSettled([
      store.settle(hold, 50),
      other.settle(hold, 50),
      other.settle(hold, 49),
      store.collectExpired(),
      other.collectExpired()
    ]);
    expect(settled.map((result) => result.status)).toEqual([
      'fulfilled',
      'fulfilled',
      'rejected',
      'fulfilled',
      'fulfilled'
    ]);
    expect(await store.usage(input.tenantId, input.bucket)).toEqual({ charged: 50, reserved: 0 });
    expect(
      (await db.query('SELECT expires_at FROM resource_budget_reservations WHERE id=?', [hold]))
        .rows
    ).toEqual([{ expires_at: new Date(now + 1000).toISOString() }]);
    await expect(store.confirmEnded(hold)).rejects.toThrow('budget_settlement');
    expect(await other.reserve({ ...input, id: newEntityId(), amount: 51 })).toBe(false);

    now += 999;
    expect(await store.collectExpired()).toBe(0);
    now += 1;
    expect(await store.usage(input.tenantId, input.bucket)).toEqual({ charged: 0, reserved: 0 });
    expect(await Promise.all([store.collectExpired(), other.collectExpired()])).toEqual(
      expect.arrayContaining([1, 0])
    );
    await expect(store.settle(hold, 50)).rejects.toThrow('budget_settlement');

    // The freed window is spent once, whichever adapter asks.
    const admitted = await Promise.all(
      Array.from({ length: 12 }, (_, index) =>
        (index % 2 ? store : other).reserve({ ...input, id: newEntityId(), amount: 30 })
      )
    );
    expect(admitted.filter(Boolean)).toHaveLength(3);
    const full = newEntityId();
    await expect(store.reserve({ ...input, id: full, amount: 10 })).resolves.toBe(true);
    await store.confirmEnded(full);
    await other.confirmEnded(full);
    expect(await store.usage(input.tenantId, input.bucket)).toEqual({ charged: 10, reserved: 90 });
  } finally {
    await db.close();
    await rm(root, { recursive: true, force: true });
  }
});
it.skipIf(!existsSync('.local/test-database.yaml'))(
  'reads the PostgreSQL ledger in an isolated schema',
  async () => {
    const config = await loadConfig('.local/test-database.yaml');
    if (!config.database) throw Error('Missing isolated database');
    const schema = `goal_usage_${randomBytes(8).toString('hex')}`;
    const pool = createPool({ ...config.database, schema }, () => {});
    try {
      await migrate(pool, resolve('migrations'), schema);
      await verify(new SqlBudgetReservations(postgresEngine(pool, { detached: true })));
    } finally {
      try {
        await dropTestSchema(pool, schema);
      } finally {
        await pool.end();
      }
    }
  }
);
