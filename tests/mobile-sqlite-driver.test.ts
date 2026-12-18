import { AsyncLocalStorage } from 'node:async_hooks';
import { createHash } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { DatabaseSync } from 'node:sqlite';
import { describe, expect, it } from 'vitest';
import {
  sqliteDriverConformanceChecks,
  sqliteEngine,
  storageEngineConformanceChecks,
  type SqliteDriverHandle,
  type SqliteDriverPort
} from '@keeco/storage';

import type { MobileSqliteBinding } from '../apps/mobile/host/sqlite-binding.js';
import { MobileSqliteDriver, MobileSqliteOpenError } from '../apps/mobile/host/sqlite-driver.js';
import { sha256Hex } from '../apps/mobile/host/sqlite-sha256.js';
import { NodeSqliteBinding } from './helpers/mobile-sqlite-binding.js';

/**
 * Mobile / restricted-device portable SQLite bridge (E 批 / EC-07, M1).
 *
 * The bridge is the host-side implementation of A02's frozen
 * `SqliteDriverPort`; the assertions below are:
 *
 * 1. the SAME conformance suite A02 pins the desktop Node authority
 *    against, run against the mobile bridge over a host binding;
 * 2. digest parity with `node:crypto` (the desktop transport's checksum) so
 *    migration bookkeeping means the same thing on both hosts;
 * 3. the refusals the bridge adds on top of the port — non-exclusive hosts,
 *    unsafe integer reads, and the pre-migration host hook ordering.
 *
 * `NodeSqliteBinding` (`tests/helpers/mobile-sqlite-binding.ts`) is a TEST
 * ADAPTER, not a product host: it implements the same synchronous binding
 * contract a native shell adapter will. Sources only; nothing here runs during
 * development.
 */

async function openMobileDriver(
  options?: Parameters<typeof MobileSqliteDriver.open>[1]
): Promise<SqliteDriverHandle & { driver: MobileSqliteDriver }> {
  const directory = await mkdtemp(join(tmpdir(), 'keeco-mobile-driver-'));
  const path = join(directory, 'keeco.sqlite3');
  const binding = new NodeSqliteBinding(path, new DatabaseSync(path));
  const driver = MobileSqliteDriver.open(binding, options);
  // Compile-time proof: the mobile bridge satisfies the frozen port.
  const port: SqliteDriverPort = driver;
  return {
    driver: port as MobileSqliteDriver,
    async cleanup() {
      try {
        await driver.close();
      } finally {
        await rm(directory, { recursive: true, force: true });
      }
    }
  };
}

const errorCode = async (work: () => Promise<unknown>): Promise<string> => {
  let caught: unknown;
  try {
    await work();
  } catch (error) {
    caught = error;
  }
  expect(caught).toBeDefined();
  return (caught as { code?: string }).code ?? 'missing-code';
};

it('wakes once after session commits and never for reads, row locks or rollbacks', async () => {
  const driver = MobileSqliteDriver.open(
    new NodeSqliteBinding(':memory:', new DatabaseSync(':memory:'))
  );
  try {
    let changes = 0;
    driver.onSessionCommit = () => {
      changes++;
    };
    await driver.query('CREATE TABLE sessions(id INTEGER PRIMARY KEY, revision INTEGER)');
    await driver.transaction([
      { sql: 'INSERT INTO sessions VALUES (1, 1)' },
      { sql: 'UPDATE sessions SET revision=2 WHERE id=1' }
    ]);
    expect(changes).toBe(1);
    await driver.query('SELECT * FROM sessions');
    await driver.query('UPDATE sessions SET revision=revision WHERE id=1 RETURNING *');
    await driver.query('DELETE FROM sessions WHERE id=2');
    await expect(
      driver.transact(async (tx) => {
        await tx.run([{ sql: 'DELETE FROM sessions WHERE id=1' }]);
        throw new Error('rollback');
      })
    ).rejects.toThrow('rollback');
    await driver.transact(async (tx) => {
      await tx.run([{ sql: 'UPDATE sessions SET revision=3 WHERE id=1 RETURNING *' }]);
      expect(changes).toBe(1);
    });
    expect(changes).toBe(2);
  } finally {
    await driver.close();
  }
});

it('admits a full legal memory revision transaction but rejects requests above the fixed 8 MiB bound before any write', async () => {
  const handle = await openMobileDriver();
  try {
    await handle.driver.query('CREATE TABLE transfer_budget (id INTEGER PRIMARY KEY, body TEXT)');
    const legal = '忆'.repeat(1_000_000);
    await handle.driver.transaction([
      { sql: 'INSERT INTO transfer_budget VALUES (?, ?)', params: [1, legal] },
      { sql: 'INSERT INTO transfer_budget VALUES (?, ?)', params: [2, legal] }
    ]);
    expect(
      (await handle.driver.query('SELECT length(body) AS size FROM transfer_budget')).rows
    ).toEqual([{ size: 1_000_000 }, { size: 1_000_000 }]);
    expect(
      await errorCode(() =>
        handle.driver.transaction([
          { sql: 'INSERT INTO transfer_budget VALUES (?, ?)', params: [3, '先写入也应回绝'] },
          { sql: 'INSERT INTO transfer_budget VALUES (?, ?)', params: [4, '会'.repeat(3_000_000)] }
        ])
      )
    ).toBe('sqlite_request_limit');
    expect(
      (await handle.driver.query('SELECT count(*) AS count FROM transfer_budget')).rows
    ).toEqual([{ count: 2 }]);
  } finally {
    await handle.cleanup();
  }
});

describe('data: mobile sqlite driver conformance', () => {
  for (const check of sqliteDriverConformanceChecks()) {
    it(`${check.group}: ${check.name}`, async () => {
      const handle = await openMobileDriver({ transactionIdleMs: 250 });
      try {
        await check.run(handle.driver);
      } finally {
        await handle.cleanup();
      }
    });
  }
});

describe('data: mobile storage engine contract', () => {
  for (const check of storageEngineConformanceChecks()) {
    it(check.name, async () => {
      const handle = await openMobileDriver({
        transactionIdleMs: 250,
        createAsyncContext: <T>() => new AsyncLocalStorage<T>()
      });
      try {
        await check.run(sqliteEngine(handle.driver));
      } finally {
        await handle.cleanup();
      }
    });
  }
});

it('verifies commit guards inside an interactive transaction, at its start and at its commit', async () => {
  const handle = await openMobileDriver({
    createAsyncContext: <T>() => new AsyncLocalStorage<T>()
  });
  const db = handle.driver;
  try {
    await db.transaction([
      { sql: 'CREATE TABLE admission(active INTEGER NOT NULL)' },
      { sql: 'INSERT INTO admission VALUES(1)' },
      { sql: 'CREATE TABLE guarded_content(value TEXT)' }
    ]);
    const guards = [{ sql: 'SELECT active FROM admission WHERE active=1', expectRows: 1 }];
    const write = (value: string, revoke = false) =>
      db.withCommitGuard(guards, () =>
        db.transact(async (tx) => {
          await tx.run([{ sql: 'INSERT INTO guarded_content VALUES(?)', params: [value] }]);
          if (revoke) await tx.run([{ sql: 'UPDATE admission SET active=0' }]);
        })
      );
    await write('admitted');
    expect(await errorCode(() => write('revoked before commit', true))).toBe(
      'sqlite_compare_and_swap_failed'
    );
    await db.query('UPDATE admission SET active=0');
    expect(await errorCode(() => write('refused at start'))).toBe('sqlite_compare_and_swap_failed');
    expect((await db.query('SELECT value FROM guarded_content')).rows).toEqual([
      { value: 'admitted' }
    ]);
    expect((await db.query('SELECT active FROM admission')).rows).toEqual([{ active: 0 }]);
  } finally {
    await handle.cleanup();
  }
});

it('fences writes after asynchronous plugin revocation and refuses escaped work without leaking authority', async () => {
  const handle = await openMobileDriver({
    createAsyncContext: <T>() => new AsyncLocalStorage<T>()
  });
  const db = handle.driver;
  try {
    await db.transaction([
      { sql: 'CREATE TABLE admission(active INTEGER NOT NULL)' },
      { sql: 'INSERT INTO admission VALUES(1)' },
      { sql: 'CREATE TABLE guarded_content(value TEXT)' }
    ]);
    const guards = [{ sql: 'SELECT active FROM admission WHERE active=1', expectRows: 1 }];
    const gate = Promise.withResolvers<void>();
    const entered = Promise.withResolvers<void>();
    const work = db.withCommitGuard(guards, async () => {
      entered.resolve();
      await gate.promise;
      await db.query("INSERT INTO guarded_content VALUES('stale')");
    });
    const rejected = expect(work).rejects.toMatchObject({ code: 'sqlite_compare_and_swap_failed' });
    await entered.promise;
    // This independent operation must not inherit the suspended call's guard.
    await db.query('UPDATE admission SET active=0');
    gate.resolve();
    await rejected;
    expect((await db.query('SELECT * FROM guarded_content')).rows).toEqual([]);
    await db.query('UPDATE admission SET active=1');
    // Both pre- and post-statement guards run in the same native transaction.
    await expect(
      db.withCommitGuard(guards, () =>
        db.transaction([
          { sql: "INSERT INTO guarded_content VALUES('rolled back')" },
          { sql: 'UPDATE admission SET active=0' }
        ])
      )
    ).rejects.toMatchObject({ code: 'sqlite_compare_and_swap_failed' });
    expect((await db.query('SELECT * FROM guarded_content')).rows).toEqual([]);
    expect((await db.query('SELECT active FROM admission')).rows).toEqual([{ active: 1 }]);
    const detachedGate = Promise.withResolvers<void>();
    let detached!: Promise<unknown>;
    await db.withCommitGuard(guards, async () => {
      detached = detachedGate.promise.then(() =>
        db.query("INSERT INTO guarded_content VALUES('escaped')")
      );
      await db.query("INSERT INTO guarded_content VALUES('current')");
    });
    const escaped = expect(detached).rejects.toMatchObject({
      code: 'sqlite_compare_and_swap_failed'
    });
    detachedGate.resolve();
    await escaped;
    expect((await db.query('SELECT * FROM guarded_content')).rows).toEqual([{ value: 'current' }]);
  } finally {
    await handle.cleanup();
  }
});

describe('data: mobile sqlite driver host refusals', () => {
  it('refuses a host that cannot claim exclusive ownership', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'keeco-mobile-owner-'));
    const path = join(directory, 'keeco.sqlite3');
    const database = new DatabaseSync(path);
    const binding = new NodeSqliteBinding(path, database);
    Object.defineProperty(binding, 'exclusive', { value: false });
    try {
      let caught: unknown;
      try {
        MobileSqliteDriver.open(binding);
      } catch (error) {
        caught = error;
      }
      expect(caught).toMatchObject({ code: 'sqlite_owner_locked' });
    } finally {
      database.close();
      await rm(directory, { recursive: true, force: true });
    }
  });

  it('refuses a binding without a database path', () => {
    expect(() => MobileSqliteDriver.open({} as MobileSqliteBinding)).toThrow();
  });

  it('rejects unsafe integer reads instead of rounding (R22)', async () => {
    const handle = await openMobileDriver();
    try {
      expect(await errorCode(() => handle.driver.query('SELECT 9223372036854775807 AS n'))).toBe(
        'sqlite_integer_out_of_range'
      );
      // A failed guarded batch leaves nothing behind.
      expect(
        await errorCode(() =>
          handle.driver.transaction([
            { sql: 'CREATE TABLE r22_t(n INTEGER)' },
            { sql: 'INSERT INTO r22_t(n) VALUES (1)' },
            { sql: 'SELECT 9223372036854775807 AS n' }
          ])
        )
      ).toBe('sqlite_integer_out_of_range');
      const tables = await handle.driver.query(
        "SELECT count(*) AS n FROM sqlite_master WHERE name='r22_t'"
      );
      expect(tables.rows[0]?.['n']).toBe(0);
    } finally {
      await handle.cleanup();
    }
  });
});

describe('data: mobile sqlite driver native release honesty', () => {
  /** Wraps the world's binding with armable native failures (test-only). */
  const armableBinding = (
    binding: NodeSqliteBinding
  ): { facility: MobileSqliteBinding; arms: { script: boolean; close: boolean } } => {
    const arms = { script: false, close: false };
    return {
      arms,
      facility: {
        path: binding.path,
        exclusive: true,
        execute: (sql, params) => binding.execute(sql, params),
        executeScript(sql) {
          if (arms.script) throw new Error('/Users/secret exploded');
          binding.executeScript(sql);
        },
        close() {
          if (arms.close) throw new Error('native close failed');
          binding.close();
        }
      }
    };
  };

  it('keeps a failed native close retryable: rejected, closed to new work, retry releases', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'keeco-mobile-close-retry-'));
    const path = join(directory, 'keeco.sqlite3');
    const binding = new NodeSqliteBinding(path, new DatabaseSync(path));
    const { facility, arms } = armableBinding(binding);
    try {
      const driver = MobileSqliteDriver.open(facility);
      expect((await driver.query('SELECT 1 AS one')).rows[0]?.['one']).toBe(1);
      arms.close = true;
      await expect(driver.close()).rejects.toThrow(/native close failed/u);
      // Honest: not closed, but closed TO NEW WORK until the retry releases.
      expect(await errorCode(() => driver.query('SELECT 1 AS one'))).toBe('sqlite_owner_closed');
      arms.close = false;
      await driver.close(); // the explicit retry reaches the native release
      await expect(driver.close()).resolves.toBeUndefined(); // idempotent now
    } finally {
      binding.close();
      await rm(directory, { recursive: true, force: true });
    }
  });

  it('still leaves the driver usable after a failed dependent drain (pre-release barrier)', async () => {
    const handle = await openMobileDriver();
    try {
      const remove = handle.driver.beforeClose(async () => {
        throw new Error('dependent busy');
      });
      await expect(handle.driver.close()).rejects.toMatchObject({
        code: 'sqlite_dependents_not_drained'
      });
      // Usable: a failed barrier releases nothing and closes nothing.
      expect((await handle.driver.query('SELECT 1 AS one')).rows[0]?.['one']).toBe(1);
      remove();
      await handle.cleanup(); // a later close without the barrier releases
    } finally {
      await handle.cleanup();
    }
  });

  it('reports a failed open honestly, including a failed native cleanup', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'keeco-mobile-open-fail-'));
    try {
      const retained = new NodeSqliteBinding(
        join(directory, 'retained.sqlite3'),
        new DatabaseSync(join(directory, 'retained.sqlite3'))
      );
      const retainedWrap = armableBinding(retained);
      retainedWrap.arms.script = true;
      retainedWrap.arms.close = true; // the driver's own release fails too
      let caught: unknown;
      try {
        MobileSqliteDriver.open(retainedWrap.facility);
      } catch (error) {
        caught = error;
      }
      const open = caught instanceof MobileSqliteOpenError ? caught : null;
      expect(open).not.toBeNull();
      expect(open?.bindingRetained).toBe(true); // the caller must retry release
      expect(open?.code).toBe('sqlite_query_failed'); // the real failure, typed
      retainedWrap.arms.close = false;
      retainedWrap.facility.close(); // the owner retries the retained handle

      const released = new NodeSqliteBinding(
        join(directory, 'released.sqlite3'),
        new DatabaseSync(join(directory, 'released.sqlite3'))
      );
      const releasedWrap = armableBinding(released);
      releasedWrap.arms.script = true; // open fails, but the release succeeds
      let second: unknown;
      try {
        MobileSqliteDriver.open(releasedWrap.facility);
      } catch (error) {
        second = error;
      }
      const openTwo = second instanceof MobileSqliteOpenError ? second : null;
      expect(openTwo).not.toBeNull();
      expect(openTwo?.bindingRetained).toBe(false); // nothing left to retry
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });
});

describe('data: mobile sqlite migration bookkeeping', () => {
  it('produces the desktop transport’s SHA-256 digest for statement sets', () => {
    const vectors = [
      '',
      'abc',
      'a'.repeat(55),
      'a'.repeat(56),
      'a'.repeat(64),
      '数据 · ünïcode · 📱',
      JSON.stringify([
        { sql: 'CREATE TABLE t(id TEXT PRIMARY KEY)', script: true },
        { sql: 'INSERT INTO t(id) VALUES (?)', params: ['a'] }
      ])
    ];
    for (const vector of vectors) {
      const expected = createHash('sha256').update(vector).digest('hex');
      expect(sha256Hex(vector)).toBe(expected);
    }
  });

  it('records the same checksum the desktop transport would', async () => {
    const handle = await openMobileDriver({
      sha256Hex: (text) => createHash('sha256').update(text).digest('hex')
    });
    try {
      const statements = [
        { sql: 'CREATE TABLE conf_mig(id TEXT PRIMARY KEY)', script: true },
        { sql: 'CREATE INDEX conf_mig_i ON conf_mig(id)', script: true }
      ];
      await handle.driver.migrate('conf_mobile', 1, statements);
      const recorded = await handle.driver.query(
        'SELECT checksum FROM keeco_domain_migrations WHERE domain=? AND version=?',
        ['conf_mobile', 1]
      );
      expect(recorded.rows[0]?.['checksum']).toBe(
        createHash('sha256').update(JSON.stringify(statements)).digest('hex')
      );
      // Idempotent re-run: same version, same statements.
      await handle.driver.migrate('conf_mobile', 1, statements);
      await expect(
        handle.driver.migrate('conf_mobile', 1, statements.slice(1))
      ).rejects.toMatchObject({
        code: 'sqlite_migration_checksum_mismatch'
      });
    } finally {
      await handle.cleanup();
    }
  });

  it('runs the host pre-migration hook before the version is written', async () => {
    const seen: { domain: string; version: number; recorded: unknown }[] = [];
    const holder: { current?: MobileSqliteDriver } = {};
    const handle = await openMobileDriver({
      beforeMigrate: async (facts) => {
        const current = await holder.current!.query(
          'SELECT version FROM keeco_schema_versions WHERE domain=?',
          [facts.domain]
        );
        seen.push({ ...facts, recorded: current.rows[0]?.['version'] ?? null });
      }
    });
    holder.current = handle.driver;
    try {
      await handle.driver.migrate('conf_hook', 1, [
        { sql: 'CREATE TABLE conf_hook_t(id TEXT PRIMARY KEY)', script: true }
      ]);
      expect(seen).toHaveLength(1);
      expect(seen[0]).toMatchObject({ domain: 'conf_hook', version: 1, recorded: null });
    } finally {
      await handle.cleanup();
    }
  });
});
