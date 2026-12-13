import { mkdtemp, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { describe, expect, it } from 'vitest';
import { SqliteDatabase } from '@keeco/storage';
import {
  SessionSyncDomain,
  SyncEngine,
  SyncHorizonUnprovenError,
  assertPgTransactionBound,
  cloudSyncHorizon,
  cursorFor,
  decodeCursor,
  inspectPgTransactionBound,
  laggingBoundary,
  parsePgIntervalMs,
  type SyncAuthorizationSnapshot,
  type SyncDomainPort,
  type SyncScope,
  type SyncStateStore,
  openSqliteSessionStore
} from '@keeco/session';

/**
 * EC-05b S16 lagging watermark window (A01 ruling (a); source only, executed
 * by A05 in the unified isolated verification).
 *
 * The incremental stream is ordered by a timestamp stamped while the writing
 * transaction is still OPEN. Advancing a cursor past such a stamp loses the row
 * forever once it commits. These tests pin the fix at every layer it must hold:
 *
 *   - `through = dbNow - D` bounds the read, and the cursor watermark advances
 *     to `through` only on an exhausted page;
 *   - a row above the horizon is served by a LATER pull, never skipped;
 *   - the snapshot cut is `min(MAX(updated_at), through)`, so a baseline can
 *     never sit above a row it did not see;
 *   - an unreadable clock fails closed (`sync_gap`), never guesses;
 *   - the PG horizon enforcement facts (17+, finite `transaction_timeout`)
 *     are read and refused when unprovable;
 *   - the engine refuses a domain cursor minted ahead of its own high-water.
 *
 * The SQLite fixture uses an injected clock, so the assertions are exact
 * rather than dependent on the host's wall clock.
 */

const scope: SyncScope = {
  tenantId: 't1',
  principal: { type: 'user', id: 'u1' },
  resourceKind: 'session',
  resourceId: ''
};

const authorizationFor = (domain: SessionSyncDomain): SyncAuthorizationSnapshot => ({
  generation: '0',
  projection: domain.projectionGeneration
});

const baseline = (domain: SessionSyncDomain, watermark: number, position: string): string =>
  cursorFor(scope, authorizationFor(domain), String(watermark), position, undefined, watermark);

interface Fixture {
  readonly query: (
    sql: string,
    params: readonly (string | number | null)[]
  ) => Promise<Record<string, unknown>[]>;
  close(): Promise<void>;
}

/** A real SQLite owner with exactly the rows the test names. */
async function openFixture(stamps: ReadonlyArray<readonly [string, number]>): Promise<Fixture> {
  const dir = await mkdtemp(join(tmpdir(), 'keeco-sync-s16-'));
  const db = await SqliteDatabase.open(join(dir, 's16.db'));
  await openSqliteSessionStore(db);
  await db.transaction([
    ...stamps.map(([id, stamp]) => ({
      sql: `INSERT INTO sessions (id,tenant_id,workspace_id,owner_id,title,created_at,updated_at) VALUES
        (?,'t1','w1','u1',?,?,?)`,
      params: [id, id, new Date(stamp).toISOString(), new Date(stamp).toISOString()]
    }))
  ]);
  return {
    query: (sql, params) => db.query(sql, [...params]).then((result) => result.rows),
    close: async () => {
      await db.close();
      await rm(dir, { recursive: true, force: true });
    }
  };
}

const domainOver = (
  fixture: Fixture,
  clock: () => Promise<number>,
  maxTransactionDurationMs = 1000
): SessionSyncDomain =>
  new SessionSyncDomain(fixture.query, {
    placeholder: () => '?',
    clock,
    maxTransactionDurationMs
  });

describe('lagging window arithmetic', () => {
  it('bounds the read at now minus the horizon', () => {
    expect(laggingBoundary(100_000, 1_000)).toBe(99_000);
    expect(laggingBoundary(100_000, 0)).toBe(100_000);
    // A negative bound is clamped, never "the future".
    expect(laggingBoundary(1_000, 5_000)).toBe(0);
  });

  it('parses PostgreSQL interval settings, including the disabled form', () => {
    expect(parsePgIntervalMs('0')).toBeNull();
    expect(parsePgIntervalMs(0)).toBeNull();
    expect(parsePgIntervalMs('250ms')).toBe(250);
    expect(parsePgIntervalMs('30s')).toBe(30_000);
    expect(parsePgIntervalMs('1min 30s')).toBe(90_000);
    expect(parsePgIntervalMs('1h')).toBe(3_600_000);
    expect(parsePgIntervalMs('2d')).toBe(172_800_000);
    expect(parsePgIntervalMs('')).toBeNaN();
    expect(parsePgIntervalMs('soon')).toBeNaN();
    expect(parsePgIntervalMs(undefined)).toBeNaN();
  });
});

describe('SessionSyncDomain S16 horizon', () => {
  it('withholds rows above the horizon and serves them on a later pull', async () => {
    const fixture = await openFixture([
      ['s1', 1000],
      ['s2', 5000]
    ]);
    try {
      let dbNow = 3000; // through = 2000
      const domain = domainOver(fixture, async () => dbNow);
      const first = await domain.incremental(scope, {
        cursor: baseline(domain, 1000, '1000|s1'),
        limit: 10,
        authorization: authorizationFor(domain)
      });
      // s2 is stamped 5000: its commit could still be in flight, so it is not
      // served yet — and the watermark stops at the horizon, not at 5000.
      expect(first.changes).toHaveLength(0);
      expect(first.highWater.value).toBe('2000');
      expect(decodeCursor(first.nextCursor!).watermarkOrdinal).toBe(2000);

      dbNow = 7000; // through = 6000; the writer has long committed
      const second = await domain.incremental(scope, {
        cursor: first.nextCursor!,
        limit: 10,
        authorization: authorizationFor(domain)
      });
      expect(second.changes.map((change) => change.resourceId)).toEqual(['s2']);
      expect(second.highWater.value).toBe('6000');
    } finally {
      await fixture.close();
    }
  });

  it('keeps a truncated page behind its last row and only then advances', async () => {
    const fixture = await openFixture([
      ['s1', 1000],
      ['s2', 5000]
    ]);
    try {
      const dbNow = 3000; // through = 2000
      const domain = domainOver(fixture, async () => dbNow);
      const truncated = await domain.incremental(scope, {
        cursor: baseline(domain, 0, ''),
        limit: 1,
        authorization: authorizationFor(domain)
      });
      expect(truncated.hasMore).toBe(true);
      expect(truncated.changes.map((change) => change.resourceId)).toEqual(['s1']);
      // Advancing to the horizon here would step over unread rows.
      expect(decodeCursor(truncated.nextCursor!).watermarkOrdinal).toBe(1000);
      expect(truncated.highWater.value).toBe('2000');

      const resumed = await domain.incremental(scope, {
        cursor: truncated.nextCursor!,
        limit: 1,
        authorization: authorizationFor(domain)
      });
      // Nothing readable above the last row: the exhausted page advances to
      // the horizon so the next pull is a genuine no-op.
      expect(resumed.changes).toHaveLength(0);
      expect(resumed.hasMore).toBe(false);
      expect(decodeCursor(resumed.nextCursor!).watermarkOrdinal).toBe(2000);
    } finally {
      await fixture.close();
    }
  });

  it('cuts the snapshot at the smaller of the visible maximum and the horizon', async () => {
    const fixture = await openFixture([
      ['s1', 1000],
      ['s2', 5000]
    ]);
    try {
      const cutDomain = domainOver(fixture, async () => 3000); // through = 2000
      const cut = await cutDomain.snapshot(scope, {
        cursor: null,
        limit: 10,
        authorization: authorizationFor(cutDomain)
      });
      expect(cut.items.map((item) => item.id)).toEqual(['s1']);
      expect(cut.highWater.value).toBe('2000');

      const lateDomain = domainOver(fixture, async () => 100_000); // through = 99_000
      const late = await lateDomain.snapshot(scope, {
        cursor: null,
        limit: 10,
        authorization: authorizationFor(lateDomain)
      });
      expect(late.items.map((item) => item.id)).toEqual(['s1', 's2']);
      expect(late.highWater.value).toBe('5000'); // the data maximum, not the horizon
    } finally {
      await fixture.close();
    }
  });

  it('delivers a row that commits after the pull that advanced past its stamp', async () => {
    const fixture = await openFixture([['s1', 1000]]);
    try {
      let dbNow = 3000; // through = 2000
      const domain = domainOver(fixture, async () => dbNow);
      const first = await domain.incremental(scope, {
        cursor: baseline(domain, 1000, '1000|s1'),
        limit: 10,
        authorization: authorizationFor(domain)
      });
      expect(first.changes).toHaveLength(0);
      expect(first.highWater.value).toBe('2000');

      // A transaction stamped 2500 was open at the first read; it commits
      // afterwards. The theorem guarantees 2500 > 2000, so the next pull finds
      // it after the advanced position instead of losing it.
      await fixture.query(
        `INSERT INTO sessions (id,tenant_id,workspace_id,owner_id,title,created_at,updated_at) VALUES ('s3','t1','w1','u1','s3','1970-01-01T00:00:02.500Z','1970-01-01T00:00:02.500Z')`,
        []
      );
      dbNow = 4000; // through = 3000
      const second = await domain.incremental(scope, {
        cursor: first.nextCursor!,
        limit: 10,
        authorization: authorizationFor(domain)
      });
      expect(second.changes.map((change) => change.resourceId)).toEqual(['s3']);
    } finally {
      await fixture.close();
    }
  });

  it('fails closed when the database clock is unreadable', async () => {
    const fixture = await openFixture([['s1', 1000]]);
    try {
      const domain = domainOver(fixture, async () => {
        throw new Error('clock unavailable');
      });
      await expect(
        domain.incremental(scope, {
          cursor: baseline(domain, 0, ''),
          limit: 10,
          authorization: authorizationFor(domain)
        })
      ).rejects.toMatchObject({ code: 'sync_gap', status: 502 });

      const nanDomain = domainOver(fixture, async () => Number.NaN);
      await expect(
        nanDomain.snapshot(scope, {
          cursor: null,
          limit: 10,
          authorization: authorizationFor(nanDomain)
        })
      ).rejects.toMatchObject({ code: 'sync_gap', status: 502 });
    } finally {
      await fixture.close();
    }
  });
});

describe('PG horizon enforcement facts', () => {
  const factsFrom = (version: string, timeout: string | null) =>
    inspectPgTransactionBound(
      async (_sql: string, _params: readonly (string | number | null)[]) => [{ version, timeout }],
      60_000
    );

  it('accepts PostgreSQL 17 with a finite transaction_timeout inside the horizon', async () => {
    const facts = await factsFrom('170000', '30s');
    expect(facts).toMatchObject({
      serverVersionNum: 170000,
      transactionTimeoutMs: 30_000,
      ok: true
    });
  });

  it('refuses a server that cannot enforce the bound', async () => {
    expect((await factsFrom('160000', '30s')).ok).toBe(false);
    expect((await factsFrom('170000', '0')).ok).toBe(false);
    expect((await factsFrom('170000', '120s')).ok).toBe(false);
    expect((await factsFrom('170000', 'garbage')).ok).toBe(false);
  });

  it('throws with the facts instead of claiming an unproven horizon', async () => {
    await expect(
      assertPgTransactionBound(
        async (_sql: string, _params: readonly (string | number | null)[]) => [
          { version: '160000', timeout: '30s' }
        ],
        60_000
      )
    ).rejects.toBeInstanceOf(SyncHorizonUnprovenError);
  });
});

describe('cloudSyncHorizon wiring', () => {
  const query = (
    version: string,
    timeout: string | null,
    now: Date | string = new Date('2026-10-18T00:00:05.000Z')
  ) => {
    const calls: string[] = [];
    const fn = async (sql: string, _params: readonly (string | number | null)[]) => {
      calls.push(sql);
      return sql.includes('clock_timestamp') ? [{ now }] : [{ version, timeout }];
    };
    return { fn, calls };
  };

  it('proves the bound and hands back the database clock with ISO-8601 binds', async () => {
    const { fn, calls } = query('170000', '30s');
    const horizon = await cloudSyncHorizon(fn, 60_000);
    expect(horizon.maxTransactionDurationMs).toBe(60_000);
    expect(horizon.timeParam(0)).toBe('1970-01-01T00:00:00.000Z');
    expect(await horizon.clock()).toBe(Date.parse('2026-10-18T00:00:05.000Z'));
    // The proof is a boot-time read; the clock query is the only per-pull one.
    expect(calls[0]).toContain('transaction_timeout');
    expect(calls[1]).toContain('clock_timestamp');
  });

  it('refuses to hand back a wiring when the server cannot enforce the bound', async () => {
    await expect(cloudSyncHorizon(query('160000', '30s').fn, 60_000)).rejects.toBeInstanceOf(
      SyncHorizonUnprovenError
    );
    await expect(cloudSyncHorizon(query('170000', '120s').fn, 60_000)).rejects.toBeInstanceOf(
      SyncHorizonUnprovenError
    );
  });

  it('defaults the declared horizon to one minute', async () => {
    const horizon = await cloudSyncHorizon(query('170000', '59s').fn);
    expect(horizon.maxTransactionDurationMs).toBe(60_000);
  });
});

describe('engine refuses a cursor ahead of the reported high-water', () => {
  const stored = (projection: string): string =>
    cursorFor(scope, { generation: 'g', projection }, '1000', '1000|s1', undefined, 1000);

  const state = (projection: string): SyncStateStore =>
    ({
      cursorState: async () => ({ cursor: stored(projection), updatedAt: new Date() }),
      readCursor: async () => stored(projection),
      authorizationGeneration: async () => 'g',
      commitCursor: async () => 'committed' as const
    }) as unknown as SyncStateStore;

  const fakeDomain = (minted: number, reported: number): SyncDomainPort => ({
    projectionGeneration: 'p1',
    async snapshot() {
      throw new Error('snapshot is not used by this test');
    },
    async incremental() {
      return {
        changes: [],
        nextCursor: cursorFor(
          scope,
          { generation: 'g', projection: 'p1' },
          String(minted),
          `${minted}|x`,
          undefined,
          minted
        ),
        hasMore: false,
        highWater: { value: String(reported), committedAt: '', ordinal: reported }
      };
    },
    async highWater() {
      return { value: String(reported), committedAt: '', ordinal: reported };
    }
  });

  it('rejects a minted watermark above the page high-water', async () => {
    const engine = new SyncEngine(state('p1'));
    await expect(engine.incrementalPage(scope, fakeDomain(9000, 5000), 'cp')).rejects.toMatchObject(
      {
        code: 'sync_cursor_regression',
        status: 502
      }
    );
  });

  it('accepts a cursor inside the reported high-water', async () => {
    const engine = new SyncEngine(state('p1'));
    const page = await engine.incrementalPage(scope, fakeDomain(2000, 2000), 'cp');
    expect(decodeCursor(page.page.nextCursor!).watermarkOrdinal).toBe(2000);
  });
});
