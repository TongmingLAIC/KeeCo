import type { Pool } from 'pg';
import type { SqliteDatabase, SqliteStatement, SqliteResult } from './sqlite.js';

export interface SchedulingRequest {
  id: string;
  /** Resource identity, never a caller-selected workspace. */
  resource: string;
  actor: string;
  requestId?: string;
  limit: number;
  actorLimit: number;
  waitMs?: number;
}
export interface FairScheduler {
  enqueue(input: SchedulingRequest): Promise<boolean>;
  claim(id: string): Promise<boolean>;
  /** Only call after confirmed completion, or before dispatch. No TTL on active work. */
  release(id: string): Promise<void>;
}
const ddl = [
  `CREATE TABLE IF NOT EXISTS resource_dispatch_policy (
    resource TEXT PRIMARY KEY, capacity INTEGER NOT NULL CHECK(capacity>0),
    actor_capacity INTEGER NOT NULL CHECK(actor_capacity>0), serial BIGINT NOT NULL DEFAULT 0)`,
  `CREATE TABLE IF NOT EXISTS resource_dispatch_actors (
    resource TEXT NOT NULL, actor TEXT NOT NULL, served BIGINT NOT NULL DEFAULT 0,
    PRIMARY KEY(resource,actor))`,
  `CREATE TABLE IF NOT EXISTS resource_dispatch_queue (
    id TEXT PRIMARY KEY, resource TEXT NOT NULL, actor TEXT NOT NULL, request_id TEXT,
    state TEXT NOT NULL CHECK(state IN ('queued','active')), expires BIGINT NOT NULL)`,
  'CREATE INDEX IF NOT EXISTS resource_dispatch_queue_resource ON resource_dispatch_queue(resource,state,actor,expires,id)'
];

/** All decision statements execute in one transaction. Pollers only claim their
 * own request; actor round-robin and per-actor FIFO are decided by the database.
 * A dead queued poller expires. A dead active owner requires an external receipt. */
abstract class SqlFairScheduler implements FairScheduler {
  protected abstract readonly nowSql: string;
  protected abstract batch(statements: SqliteStatement[]): Promise<SqliteResult[]>;
  async enqueue(input: SchedulingRequest): Promise<boolean> {
    const wait = input.waitMs ?? 30_000;
    if (
      ![input.limit, input.actorLimit, wait].every((n) => Number.isSafeInteger(n) && n > 0) ||
      wait > 60_000 ||
      !input.id ||
      input.resource.length > 256 ||
      input.actor.length > 256
    )
      throw new Error('invalid_scheduling_request');
    const rows = await this.batch([
      {
        sql: `DELETE FROM resource_dispatch_queue WHERE state='queued' AND expires<=${this.nowSql}`
      },
      // Garbage collect actor clocks only when the actor has no waiting/active work.
      {
        sql: `DELETE FROM resource_dispatch_actors WHERE NOT EXISTS
        (SELECT 1 FROM resource_dispatch_queue q WHERE q.resource=resource_dispatch_actors.resource AND q.actor=resource_dispatch_actors.actor)`
      },
      {
        sql: `INSERT INTO resource_dispatch_policy(resource,capacity,actor_capacity,serial) VALUES(?,?,?,1)
        ON CONFLICT(resource) DO UPDATE SET capacity=MIN(resource_dispatch_policy.capacity,excluded.capacity),
        actor_capacity=MIN(resource_dispatch_policy.actor_capacity,excluded.actor_capacity),
        serial=resource_dispatch_policy.serial+1`,
        params: [input.resource, input.limit, input.actorLimit]
      },
      {
        sql: `INSERT INTO resource_dispatch_queue(id,resource,actor,request_id,state,expires,position)
        SELECT ?,?,?,?,'queued',${this.nowSql}+?,(SELECT serial FROM resource_dispatch_policy WHERE resource=?) WHERE
        (SELECT count(*) FROM resource_dispatch_queue)<1000 AND
        (SELECT count(*) FROM resource_dispatch_queue WHERE resource=?)<128 AND
        (SELECT count(*) FROM resource_dispatch_queue WHERE resource=? AND actor=?)<32
        ON CONFLICT(id) DO NOTHING RETURNING id`,
        params: [
          input.id,
          input.resource,
          input.actor,
          input.requestId ?? input.id,
          wait,
          input.resource,
          input.resource,
          input.resource,
          input.actor
        ]
      },
      {
        sql: `INSERT INTO resource_dispatch_actors(resource,actor)
        SELECT resource,actor FROM resource_dispatch_queue WHERE id=?
        ON CONFLICT(resource,actor) DO NOTHING`,
        params: [input.id]
      }
    ]);
    return rows[3]!.rows.length === 1;
  }
  async claim(id: string): Promise<boolean> {
    const rows = await this.batch([
      {
        sql: `DELETE FROM resource_dispatch_queue WHERE state='queued' AND expires<=${this.nowSql}`
      },
      {
        // Mark newly promoted rows with expires=-1 inside this transaction so a
        // duplicate claim() on an already-active id never advances serial/served.
        sql: `UPDATE resource_dispatch_queue SET state='active', expires=-1 WHERE id=? AND state='queued'
        AND (SELECT count(*) FROM resource_dispatch_queue active WHERE active.resource=resource_dispatch_queue.resource AND active.state='active')
          < (SELECT capacity FROM resource_dispatch_policy WHERE resource=resource_dispatch_queue.resource)
        AND id=(SELECT q.id FROM resource_dispatch_queue q
          JOIN resource_dispatch_actors a ON a.resource=q.resource AND a.actor=q.actor
          JOIN resource_dispatch_policy p ON p.resource=q.resource
          WHERE q.resource=resource_dispatch_queue.resource AND q.state='queued'
          AND (SELECT count(*) FROM resource_dispatch_queue busy WHERE busy.resource=q.resource AND busy.actor=q.actor AND busy.state='active')<p.actor_capacity
          ORDER BY a.served,q.position,q.id LIMIT 1) RETURNING id`,
        params: [id]
      },
      {
        sql: `UPDATE resource_dispatch_policy SET serial=serial+1 WHERE resource IN
        (SELECT resource FROM resource_dispatch_queue WHERE id=? AND state='active' AND expires=-1)`,
        params: [id]
      },
      {
        sql: `UPDATE resource_dispatch_actors SET served=(SELECT serial FROM resource_dispatch_policy p WHERE p.resource=resource_dispatch_actors.resource)
        WHERE EXISTS(SELECT 1 FROM resource_dispatch_queue q WHERE q.id=? AND q.state='active' AND q.expires=-1 AND q.resource=resource_dispatch_actors.resource AND q.actor=resource_dispatch_actors.actor)`,
        params: [id]
      },
      {
        sql: `UPDATE resource_dispatch_queue SET expires=0 WHERE id=? AND state='active' AND expires=-1`,
        params: [id]
      }
    ]);
    return rows[1]!.rows.length === 1;
  }
  async release(id: string): Promise<void> {
    await this.batch([{ sql: 'DELETE FROM resource_dispatch_queue WHERE id=?', params: [id] }]);
  }
}

export class PgFairScheduler extends SqlFairScheduler {
  protected readonly nowSql = 'floor(extract(epoch FROM clock_timestamp())*1000)::bigint';
  constructor(private readonly pool: Pool) {
    super();
  }
  protected async batch(statements: SqliteStatement[]): Promise<SqliteResult[]> {
    const client = await this.pool.connect();
    try {
      await client.query('BEGIN');
      // Includes queue admission and release: no replica may enlarge the bound.
      await client.query(
        "SELECT pg_advisory_xact_lock(hashtextextended(current_schema()||':resource-dispatch',0))"
      );
      const results: SqliteResult[] = [];
      for (const statement of statements) {
        let index = 0;
        const sql = statement.sql.replaceAll('MIN(', 'LEAST(').replace(/\?/g, () => `$${++index}`);
        const result = await client.query(sql, statement.params);
        results.push({ rows: result.rows, changes: result.rowCount ?? 0 });
      }
      await client.query('COMMIT');
      return results;
    } catch (error) {
      await client.query('ROLLBACK').catch(() => {});
      throw error;
    } finally {
      client.release();
    }
  }
}
export class SqliteFairScheduler extends SqlFairScheduler {
  protected readonly nowSql = "CAST(unixepoch('subsec')*1000 AS INTEGER)";
  constructor(private readonly database: SqliteDatabase) {
    super();
  }
  async initialize(): Promise<void> {
    const version = Number(
      (
        await this.database.query('SELECT version FROM keeco_schema_versions WHERE domain=?', [
          'resource-dispatch'
        ])
      ).rows[0]?.['version'] ?? 0
    );
    // `<=` per the A01 repo-wide convention (2026-10-18, five-terminal
    // ruling): an equal-version step is re-handed to the driver, whose
    // no-op path re-verifies the recorded checksum — a rewritten applied
    // step surfaces loudly instead of silently drifting.
    if (version <= 1)
      await this.database.migrate(
        'resource-dispatch',
        1,
        ddl.map((sql) => ({ sql }))
      );
    // Same gate for v2: the ungated call rode the
    // driver's equal-version no-op while v2 stayed the LAST step — a future
    // v3 would have made it throw the no-downgrade guard at previous=3.
    if (version <= 2)
      await this.database.migrate('resource-dispatch', 2, [
        {
          sql: 'ALTER TABLE resource_dispatch_queue ADD COLUMN position BIGINT NOT NULL DEFAULT 0'
        },
        {
          sql: 'CREATE INDEX resource_dispatch_queue_order ON resource_dispatch_queue(resource,state,actor,position,id)'
        }
      ]);
  }
  protected batch(statements: SqliteStatement[]): Promise<SqliteResult[]> {
    return this.database.transaction(statements);
  }
}

export class SchedulingCapacityError extends Error {
  readonly httpStatus = 429;
  constructor() {
    super('resource_dispatch_capacity_exceeded');
  }
}
function waitForPoll(ms: number, signal?: AbortSignal): Promise<void> {
  if (signal?.aborted) return Promise.reject(signal.reason);
  return new Promise<void>((resolve, reject) => {
    const onAbort = () => {
      clearTimeout(timer);
      reject(signal!.reason);
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

/** Cancellation while queued releases only this request, before any side effect. */
export async function awaitScheduling(
  scheduler: FairScheduler,
  input: SchedulingRequest,
  signal?: AbortSignal
): Promise<() => Promise<void>> {
  signal?.throwIfAborted();
  if (!(await scheduler.enqueue(input))) throw new SchedulingCapacityError();
  const deadline = Date.now() + (input.waitMs ?? 30_000);
  let pollMs = 50;
  try {
    for (;;) {
      signal?.throwIfAborted();
      if (await scheduler.claim(input.id)) {
        signal?.throwIfAborted();
        return () => scheduler.release(input.id);
      }
      if (Date.now() >= deadline) throw new SchedulingCapacityError();
      await waitForPoll(Math.min(pollMs, Math.max(1, deadline - Date.now())), signal);
      pollMs = Math.min(250, pollMs * 1.5);
    }
  } catch (error) {
    await scheduler.release(input.id);
    throw error;
  }
}
