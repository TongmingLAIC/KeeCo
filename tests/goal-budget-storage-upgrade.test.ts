import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import { newEntityId } from '@keeco/ids';
import { openSqliteBudgetReservations } from '@keeco/quota';
import { SqliteDatabase } from '@keeco/storage';

it('serializes concurrent budget initializers on a fresh database', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'keeco-budget-init-'));
  const database = await SqliteDatabase.open(join(directory, 'authority.db'));
  try {
    await Promise.all(Array.from({ length: 12 }, () => openSqliteBudgetReservations(database)));
    expect(
      (
        await database.query('SELECT version FROM keeco_schema_versions WHERE domain=?', [
          'resource-budgets'
        ])
      ).rows
    ).toEqual([{ version: 4 }]);
  } finally {
    await database.close();
    await rm(directory, { recursive: true, force: true });
  }
});

it('preserves existing reservations during upgrade and lifetime charges after a real owner restart', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'keeco-budget-upgrade-'));
  const path = join(directory, 'authority.db');
  let database = await SqliteDatabase.open(path);
  try {
    // The historical migration is intentionally frozen, including its SQL text.
    await database.migrate('resource-budgets', 1, [
      {
        sql: `CREATE TABLE IF NOT EXISTS resource_budget_reservations (
        id TEXT PRIMARY KEY, tenant_id TEXT NOT NULL, bucket TEXT NOT NULL, request_id TEXT,
        amount INTEGER NOT NULL CHECK(amount>0), actual INTEGER CHECK(actual>=0),
        window_ms INTEGER NOT NULL CHECK(window_ms>0), settled INTEGER NOT NULL DEFAULT 0,
        expires_at INTEGER NOT NULL)`
      },
      {
        sql: 'CREATE INDEX IF NOT EXISTS resource_budget_reservations_expiry ON resource_budget_reservations(expires_at) WHERE settled=1'
      },
      {
        sql: 'CREATE INDEX IF NOT EXISTS resource_budget_reservations_active ON resource_budget_reservations(tenant_id,bucket,expires_at)'
      }
    ]);
    const tenantId = newEntityId();
    const expiresAt = Date.now() + 60000;
    const legacy = [
      { id: newEntityId(), amount: 80, actual: null, settled: 0 },
      { id: newEntityId(), amount: 70, actual: 30, settled: 1 }
    ];
    for (const row of legacy) {
      await database.query(
        `INSERT INTO resource_budget_reservations
        (id,tenant_id,bucket,request_id,amount,actual,window_ms,settled,expires_at)
        VALUES(?,?,?,?,?,?,?,?,?)`,
        [
          row.id,
          tenantId,
          'provider:legacy',
          row.id,
          row.amount,
          row.actual,
          60000,
          row.settled,
          expiresAt
        ]
      );
    }
    const before = (
      await database.query('SELECT * FROM resource_budget_reservations ORDER BY id')
    ).rows.map((row) => ({ ...row, expires_at: new Date(expiresAt).toISOString() }));
    await Promise.all(Array.from({ length: 8 }, () => openSqliteBudgetReservations(database)));
    expect(
      (await database.query('SELECT * FROM resource_budget_reservations ORDER BY id')).rows
    ).toEqual(before);
    const store = await openSqliteBudgetReservations(database);
    expect(await store.usage(tenantId, 'provider:legacy')).toEqual({ charged: 30, reserved: 80 });
    const request = {
      id: newEntityId(),
      tenantId,
      bucket: `goal:${newEntityId()}:tokens`,
      limit: 100,
      amount: 60,
      windowMs: null
    };
    expect(await store.reserve(request)).toBe(true);
    await store.settle(request.id, 40);
    const pending = { ...request, id: newEntityId() };
    expect(await store.reserve(pending)).toBe(true);
    await store.settle(pending.id, null);
    await database.close();
    database = await SqliteDatabase.open(path);
    const reopened = await openSqliteBudgetReservations(database);
    await reopened.collectExpired();
    expect(await reopened.reserve({ ...request, id: newEntityId(), amount: 1 })).toBe(false);
    expect(await reopened.findPending(pending.id)).toMatchObject({ id: pending.id, amount: 60 });
    expect(await reopened.findPending(legacy[0]!.id)).toMatchObject({ amount: 80 });
    expect(
      (
        await database.query(
          'SELECT * FROM resource_budget_reservations WHERE bucket=? ORDER BY id',
          ['provider:legacy']
        )
      ).rows
    ).toEqual(before);
  } finally {
    await database.close();
    await rm(directory, { recursive: true, force: true });
  }
});
