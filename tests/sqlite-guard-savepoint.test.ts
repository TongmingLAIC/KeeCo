import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { SqliteDatabase, sqliteEngine, type StorageOperationMetric } from '@keeco/storage';

let root: string;
let db: SqliteDatabase;
beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'keeco-guard-savepoint-'));
  db = await SqliteDatabase.open(join(root, 'owner.sqlite'));
  await db.query('CREATE TABLE grants (id INTEGER PRIMARY KEY, token BLOB)');
  await db.query('INSERT INTO grants VALUES (1, ?)', [Uint8Array.of(7)]);
});
afterEach(async () => {
  await db?.close();
  if (root) await rm(root, { recursive: true, force: true });
});

const guard = { sql: 'SELECT id FROM grants WHERE id=?', params: [1], expectRows: 1 };

it('dispatches the checked predicate and its savepoint together even if the caller mutates it', async () => {
  const token = Uint8Array.of(7);
  const stmt = { sql: 'SELECT id FROM grants WHERE token=?', params: [token], expectRows: 1 };
  const events: StorageOperationMetric[] = [];
  const stop = db.observeOperations((event) => {
    events.push(event);
  });
  await sqliteEngine(db).transact(async (tx) => {
    const held = tx.guard([stmt]);
    stmt.sql = 'DELETE FROM grants';
    stmt.params = [];
    stmt.expectRows = 0;
    token.fill(0);
    expect((await held)[0]?.rows).toEqual([{ id: 1 }]);
  });
  stop();
  expect(events.map((e) => [e.operation, e.statements])).toEqual([
    ['begin', 0],
    ['run', 3],
    ['commit', 0]
  ]);
  expect((await db.query('SELECT id FROM grants')).rows).toEqual([{ id: 1 }]);
});

it('keeps the full guard budget and the parent savepoint after caught refusals', async () => {
  const engine = sqliteEngine(db);
  await engine.transact(async (tx) => {
    expect(await tx.guard(Array(1000).fill(guard))).toHaveLength(1000);
    await expect(tx.guard(Array(1001).fill(guard))).rejects.toMatchObject({
      code: 'sqlite_request_limit'
    });
    await expect(
      tx.transact(async (nested) => {
        await nested.query('INSERT INTO grants(id) VALUES (2)');
        await expect(nested.guard([guard, { ...guard, params: [3] }])).rejects.toMatchObject({
          code: 'engine_expectation_failed'
        });
        expect((await nested.guard([{ ...guard, params: [2] }]))[0]?.rows).toEqual([{ id: 2 }]);
        throw new Error('undo nested');
      })
    ).rejects.toThrow('undo nested');
    await tx.guard([{ ...guard, params: [2], expectRows: 0 }]);
    await tx.query('INSERT INTO grants(id) VALUES (3)');
  });
  expect((await db.query('SELECT id FROM grants ORDER BY id')).rows).toEqual([
    { id: 1 },
    { id: 3 }
  ]);
});

it('rolls back a failed worker batch and refuses commit after savepoint recovery fails', async () => {
  const failed: number[] = [];
  const stop = db.observeOperations((event) => {
    if (event.failed) failed.push(event.statements);
  });
  await db.transact(async (tx) => {
    await expect(
      tx.runInSavepoint!([{ sql: 'INSERT INTO grants(id) VALUES(2)' }, { ...guard, params: [3] }])
    ).rejects.toMatchObject({ code: 'sqlite_compare_and_swap_failed' });
    await tx.run([{ sql: 'INSERT INTO grants(id) VALUES(2)' }]);
  });
  stop();
  expect(failed).toEqual([5]);
  await expect(
    db.transact(async (tx) => {
      await tx.run([{ sql: 'INSERT INTO grants(id) VALUES(3)' }]);
      await expect(
        tx.runInSavepoint!([{ sql: 'INSERT OR ROLLBACK INTO grants(id) VALUES(1)' }])
      ).rejects.toThrow();
    })
  ).rejects.toMatchObject({ code: 'sqlite_transaction_ended' });
  expect((await db.query('SELECT id FROM grants ORDER BY id')).rows).toEqual([
    { id: 1 },
    { id: 2 }
  ]);
});

it('cannot commit enclosing work after a caught lifecycle revocation', async () => {
  let revoke!: () => void;
  const lifecycle = {
    active: true,
    onDispose(callback: () => void) {
      revoke = callback;
      return () => {};
    }
  };
  await expect(
    sqliteEngine(db).transact(async (tx) => {
      await tx.query('INSERT INTO grants(id) VALUES(2)');
      await expect(
        db.withLifecycleCommitGuard(lifecycle, async () => {
          revoke();
          await tx.guard([guard]);
        })
      ).rejects.toThrow('sqlite_lifecycle_revoked');
    })
  ).rejects.toThrow('sqlite_transaction_ended');
  expect((await db.query('SELECT id FROM grants')).rows).toEqual([{ id: 1 }]);
});

it('never opens a stand-alone savepoint after an implicit transaction rollback', async () => {
  await expect(
    db.transact(async (tx) => {
      await expect(
        tx.run([{ sql: 'INSERT OR ROLLBACK INTO grants(id) VALUES(1)' }])
      ).rejects.toThrow();
      await expect(
        tx.runInSavepoint!([{ sql: 'INSERT INTO grants(id) VALUES(2)' }])
      ).rejects.toMatchObject({ code: 'sqlite_transaction_ended' });
    })
  ).rejects.toMatchObject({ code: 'sqlite_transaction_ended' });
  expect((await db.query('SELECT id FROM grants')).rows).toEqual([{ id: 1 }]);
});
