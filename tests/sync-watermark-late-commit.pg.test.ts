import { existsSync } from 'node:fs';
import { randomBytes } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { Pool, PoolClient } from 'pg';
import { loadConfig } from '@keeco/config';
import { createPool } from '@keeco/storage';
import {
  SyncHorizonUnprovenError,
  SyncWatermarkWindow,
  assertPgTransactionBound,
  inspectPgTransactionBound,
  pgDatabaseClock,
  pgTimeParam,
  type SyncClockQueryFn
} from '@keeco/session';

/**
 * S16 real-PostgreSQL window proof — WRITTEN, NOT RUN (A05 runs it in the
 * unified isolated verification).
 *
 * `tests/sync-watermark-window.test.ts` proves the theorem with a fake clock
 * and `tests/pg-sync-stamping.test.ts` pins the `now()` stamps against a
 * recording pool; neither exercises a real transaction that outlives its
 * stamp. This suite is the only assertion source for the two facts S16 is
 * gated on:
 *
 *  1. LATE COMMIT (provable when `commit - updated_at <= D`): a transaction
 *     that stamps `now()` and commits after its stamp is invisible while open,
 *     the lagging horizon has not yet reached its stamp, and a later pull with
 *     an advanced cursor still returns it — never a gap. The zero-lag control
 *     shows a position-based reader would already be past the row, which is
 *     exactly why the horizon lags.
 *  2. OVER-LIMIT (PostgreSQL 17+): with `transaction_timeout <= D` the server
 *     aborts a transaction that exceeds D, so it can never commit a stamp older
 *     than the horizon. On PostgreSQL 16 and older the same assertion records
 *     that the horizon is unprovable instead of pretending it holds.
 *
 * Runs in a throwaway schema, never the shared `keeco` schema. Skipped unless
 * `.local/test-database.yaml` exists (the standard `*.pg.test.ts` rule).
 */

const suite = existsSync('.local/test-database.yaml') ? describe : describe.skip;

const DDL = `
CREATE TABLE sync_window_rows (
  id TEXT PRIMARY KEY,
  updated_at TIMESTAMPTZ NOT NULL
);
CREATE INDEX sync_window_rows_updated_idx ON sync_window_rows(updated_at);
`;

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

let schema: string | undefined;
let admin: Pool | undefined;
let pool: Pool | undefined;
let serverVersionNum = 0;
let transactionTimeoutSettable = false;

const db = (): Pool => {
  if (!pool) throw new Error('PG test pool is not open');
  return pool;
};

const query: SyncClockQueryFn = async (sql, params) => {
  const result = await db().query(sql, [...params]);
  return result.rows;
};

beforeAll(async () => {
  const config = await loadConfig('.local/test-database.yaml');
  if (!config.database) throw new Error('Independent TEST database required');
  const name = `sync_window_${randomBytes(6).toString('hex')}`;
  schema = name;
  admin = createPool({ ...config.database, maxConnections: 2 }, () => {});
  const client = await admin.connect();
  try {
    await client.query(`CREATE SCHEMA "${name}"`);
    await client.query(`SET search_path TO "${name}"`);
    await client.query(DDL);
  } finally {
    client.release();
  }
  pool = createPool({ ...config.database, schema: name, maxConnections: 3 }, () => {});
  const version = await query(`SHOW server_version_num`, []);
  serverVersionNum = Number(version[0]?.['server_version_num'] ?? 0);
  // `transaction_timeout` is superuser-settable; probe once instead of failing
  // the whole suite on a client connection that cannot set it.
  const probe = await db().connect();
  try {
    await probe.query(`SET transaction_timeout = '1s'`);
    transactionTimeoutSettable = true;
  } catch {
    transactionTimeoutSettable = false;
  } finally {
    probe.release();
  }
  // S16 applicability facts (A01 #7-L, user-named 2026-10-18): the item log
  // must be able to READ which version branch applies instead of inferring it
  // from the skip count. This line changes no assertion and no skip condition;
  // the three mutually exclusive branches stay exactly as written.
  console.log(
    `[S16] server_version_num=${serverVersionNum} transaction_timeout_settable=${transactionTimeoutSettable}`
  );
});

afterAll(async () => {
  await pool?.end().catch(() => undefined);
  await admin?.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`).catch(() => undefined);
  await admin?.end().catch(() => undefined);
});

interface Pull {
  readonly through: number;
  readonly rows: readonly string[];
  /** Exhausted page advances to `through`; a truncated page stops at its row. */
  readonly nextCursor: number;
}

const LIMIT = 100;

/**
 * One pull, mirroring the production rule: read only `updated_at <= dbNow - D`,
 * and advance the cursor to the horizon only when the page is exhausted.
 */
const pull = async (cursor: number | null, maxTransactionDurationMs: number): Promise<Pull> => {
  const window = new SyncWatermarkWindow({
    clock: pgDatabaseClock(query),
    maxTransactionDurationMs,
    timeParam: pgTimeParam
  });
  const through = await window.through();
  const result = await db().query(
    `SELECT id, updated_at FROM sync_window_rows
      WHERE updated_at <= $1
        AND ($2::timestamptz IS NULL OR updated_at > $2::timestamptz)
      ORDER BY updated_at ASC, id ASC
      LIMIT ${LIMIT}`,
    [pgTimeParam(through), cursor === null ? null : pgTimeParam(cursor)]
  );
  const rows = result.rows.map((row) => String(row.id));
  const last = result.rows.at(-1) as { updated_at: Date } | undefined;
  const truncated = rows.length === LIMIT && last !== undefined;
  const nextCursor = truncated ? last.updated_at.getTime() : Math.max(cursor ?? 0, through);
  return { through, rows, nextCursor };
};

suite('S16 late commit on a real PostgreSQL transaction (isolated TEST)', () => {
  it('does not miss a row stamped early and committed late', async () => {
    // Generous horizon: the open-transaction read below must happen before
    // `dbNow - D` reaches the stamp even on a slow machine.
    const D = 1_500;
    const writer: PoolClient = await db().connect();
    let committed = false;
    try {
      await writer.query('BEGIN');
      // Stamped with the transaction start, exactly like sessions.updated_at.
      await writer.query(`INSERT INTO sync_window_rows (id, updated_at) VALUES ('late-1', now())`);
      const stampRow = await writer.query('SELECT now() AS at');
      const stampMs = (stampRow.rows[0].at as Date).getTime();

      // While the transaction is open the row is invisible, and the lagging
      // horizon has not reached its stamp, so the cursor cannot pass it.
      const lagging = await pull(null, D);
      expect(lagging.rows).toEqual([]);
      expect(lagging.through).toBeLessThan(stampMs);
      expect(lagging.nextCursor).toBeLessThan(stampMs);

      // Control: with no lag the same read would advance past the stamp a
      // position-based reader relies on — the hazard the window removes.
      const zeroLag = await pull(null, 0);
      expect(zeroLag.rows).toEqual([]);
      expect(zeroLag.nextCursor).toBeGreaterThanOrEqual(stampMs);

      await sleep(150);
      await writer.query('COMMIT');
      committed = true;

      // The row becomes visible once `dbNow - D` passes its stamp; it is
      // delayed by at most D and never lost behind the advanced cursor.
      const deadline = Date.now() + 10_000;
      let seen = await pull(lagging.nextCursor, D);
      while (seen.rows.length === 0 && Date.now() < deadline) {
        await sleep(50);
        seen = await pull(seen.nextCursor, D);
      }
      expect(seen.rows).toEqual(['late-1']);
      expect(seen.nextCursor).toBeGreaterThanOrEqual(stampMs);
    } finally {
      if (!committed) await writer.query('ROLLBACK').catch(() => undefined);
      writer.release();
    }
  });

  it('refuses to commit a transaction older than transaction_timeout (PostgreSQL 17+)', async (ctx) => {
    if (serverVersionNum < 170000 || !transactionTimeoutSettable) ctx.skip();
    const client: PoolClient = await db().connect();
    let failure: Error | undefined;
    try {
      await client.query(`SET transaction_timeout = '200ms'`);
      await client.query('BEGIN');
      await client.query(`INSERT INTO sync_window_rows (id, updated_at) VALUES ('over-1', now())`);
      await sleep(400);
      let committed = false;
      try {
        await client.query('COMMIT');
        committed = true;
      } catch (error) {
        failure = error instanceof Error ? error : new Error(String(error));
      }
      // The server aborts the transaction, so it can never commit a stamp that
      // the horizon has already passed.
      expect(committed).toBe(false);
      expect(failure).toBeDefined();
    } finally {
      client.release(failure);
    }
    const remaining = await db().query(
      `SELECT count(*)::int AS n FROM sync_window_rows WHERE id = 'over-1'`
    );
    expect(remaining.rows[0].n).toBe(0);
  });

  it('reports the horizon as unprovable where the server cannot enforce it', async (ctx) => {
    // PostgreSQL 16 and older: the setting does not exist at all.
    if (serverVersionNum >= 170000) ctx.skip();
    const facts = await inspectPgTransactionBound(query, 60_000);
    expect(facts.ok).toBe(false);
    expect(facts.reasons.length).toBeGreaterThan(0);
    await expect(assertPgTransactionBound(query, 60_000)).rejects.toBeInstanceOf(
      SyncHorizonUnprovenError
    );
  });

  // S16 B-case (A01 #7-L, user-named 2026-10-18): the PostgreSQL 16 refusal is
  // a property of the FACTS, not of the machine, and both entry points take an
  // injectable query. A 16.x fact row therefore pins the same semantics
  // deterministically on any server — the skipped real-PG branch above stays
  // as the PG<=16 applicability case (skip conditions untouched).
  it('reports the horizon as unprovable from PostgreSQL 16 facts (any server)', async () => {
    const sixteen: SyncClockQueryFn = async (sql) =>
      sql.includes('server_version_num') ? [{ version: '160000', timeout: null }] : [];
    const facts = await inspectPgTransactionBound(sixteen, 60_000);
    expect(facts.ok).toBe(false);
    expect(facts.reasons.length).toBeGreaterThan(0);
    await expect(assertPgTransactionBound(sixteen, 60_000)).rejects.toBeInstanceOf(
      SyncHorizonUnprovenError
    );
  });

  it('accepts a bounded PG 17 server and rejects a timeout wider than the horizon', async (ctx) => {
    if (serverVersionNum < 170000 || !transactionTimeoutSettable) ctx.skip();
    const client: PoolClient = await db().connect();
    try {
      const onClient: SyncClockQueryFn = async (sql, params) => {
        const result = await client.query(sql, [...params]);
        return result.rows;
      };
      await client.query(`SET transaction_timeout = '30s'`);
      const bounded = await assertPgTransactionBound(onClient, 60_000);
      expect(bounded).toMatchObject({ serverVersionNum, transactionTimeoutMs: 30_000, ok: true });

      await client.query(`SET transaction_timeout = '90s'`);
      const facts = await inspectPgTransactionBound(onClient, 60_000);
      expect(facts.ok).toBe(false);
      expect(facts.reasons.join(' ')).toContain('超出声明的时限');
      await expect(assertPgTransactionBound(onClient, 60_000)).rejects.toBeInstanceOf(
        SyncHorizonUnprovenError
      );
    } finally {
      client.release();
    }
  });
});
