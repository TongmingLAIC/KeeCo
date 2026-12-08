import { describe, expect, it } from 'vitest';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  SqliteDatabase,
  assertSqliteDriverShape,
  sqliteDriverConformanceChecks,
  type SqliteDriverHandle,
  type SqliteDriverPort
} from '@keeco/storage';

/**
 * The portable SQLite driver conformance suite (E 批/EC-07) run against the
 * Node owner transport itself: the reference implementation must pass the
 * same checks a mobile/restricted-device host will run against its native
 * bridge, proving the port contract and the desktop authority carry
 * identical owner semantics. Sources only, never executed during
 * development; one temporary owner database per check.
 */

async function openNodeDriver(): Promise<SqliteDriverHandle> {
  const directory = await mkdtemp(join(tmpdir(), 'keeco-driver-conf-'));
  const db = await SqliteDatabase.open(join(directory, 'keeco.sqlite3'), {
    transactionIdleMs: 250
  });
  // Compile-time structural proof: the Node transport satisfies the portable
  // port without an adapter — method bivariance accepts its mutable arrays
  // where the port declares readonly statement lists.
  const driver: SqliteDriverPort = db;
  return {
    driver,
    async cleanup() {
      try {
        await db.close();
      } finally {
        await rm(directory, { recursive: true, force: true });
      }
    }
  };
}

describe('data: sqlite driver port shape checks', () => {
  it('accepts the Node transport and rejects incomplete driver objects', async () => {
    const handle = await openNodeDriver();
    try {
      expect(() => assertSqliteDriverShape(handle.driver)).not.toThrow();
      let caught: unknown;
      try {
        assertSqliteDriverShape({});
      } catch (error) {
        caught = error;
      }
      expect(caught).toMatchObject({ code: 'sqlite_driver_shape' });
      expect(() =>
        assertSqliteDriverShape({ path: '/tmp/x', query: async () => ({ rows: [], changes: 0 }) })
      ).toThrow(/transaction/);
    } finally {
      await handle.cleanup();
    }
  });
});

describe('data: sqlite driver conformance (Node owner transport)', () => {
  for (const check of sqliteDriverConformanceChecks()) {
    it(`${check.group}: ${check.name}`, async () => {
      const handle = await openNodeDriver();
      try {
        await check.run(handle.driver);
      } finally {
        await handle.cleanup();
      }
    });
  }
});

it('verifies commit guards inside an interactive transaction, at its start and at its commit', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'keeco-driver-guard-'));
  const db = await SqliteDatabase.open(join(directory, 'keeco.sqlite3'));
  try {
    await db.transaction([
      { sql: 'CREATE TABLE admission(active INTEGER NOT NULL)' },
      { sql: 'INSERT INTO admission VALUES(1)' },
      { sql: 'CREATE TABLE guarded_content(value TEXT)' }
    ]);
    const guards = [
      {
        sql: 'SELECT active FROM admission WHERE active=1',
        expectRows: 1,
        beforeCommit: true as const
      }
    ];
    const write = (value: string, revoke = false) =>
      db.withCommitGuard(guards, () =>
        db.transact(async (tx) => {
          await tx.run([{ sql: 'INSERT INTO guarded_content VALUES(?)', params: [value] }]);
          if (revoke) await tx.run([{ sql: 'UPDATE admission SET active=0' }]);
        })
      );
    await write('admitted');
    await expect(write('revoked before commit', true)).rejects.toMatchObject({
      code: 'sqlite_compare_and_swap_failed'
    });
    await db.query('UPDATE admission SET active=0');
    await expect(write('refused at start')).rejects.toMatchObject({
      code: 'sqlite_compare_and_swap_failed'
    });
    expect((await db.query('SELECT value FROM guarded_content')).rows).toEqual([
      { value: 'admitted' }
    ]);
    expect((await db.query('SELECT active FROM admission')).rows).toEqual([{ active: 0 }]);
  } finally {
    await db.close();
    await rm(directory, { recursive: true, force: true });
  }
});
