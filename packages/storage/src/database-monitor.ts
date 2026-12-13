import type { Pool, QueryResultRow } from 'pg';
import type { SqliteDatabase } from './sqlite.js';

export interface DatabaseMetric {
  key: string;
  title: string;
  unit: '%' | 'MB' | 'count' | 'qps';
  group: 'main' | 'more';
}

/** Observes the application's existing connection; never opens another database. */
export interface DatabaseMonitor {
  readonly id: string;
  readonly containerServices: string[];
  readonly metrics: DatabaseMetric[];
  metadata(): Promise<{ version: string | null; startedAt: string | null }>;
  reachable(): Promise<boolean>;
  sample(): Promise<Record<string, number>>;
}

export class SqliteDatabaseMonitor implements DatabaseMonitor {
  readonly id = 'sqlite';
  readonly containerServices: string[] = [];
  readonly metrics: DatabaseMetric[] = [
    { key: 'dbsize', title: '数据库页大小', unit: 'MB', group: 'main' },
    { key: 'freepages', title: '可复用页', unit: 'count', group: 'more' }
  ];
  constructor(private readonly database: SqliteDatabase) {}
  async metadata() {
    const row = (await this.database.query('SELECT sqlite_version() AS version')).rows[0];
    return { version: String(row!.version), startedAt: null };
  }
  async reachable() {
    return this.database.query('SELECT 1').then(
      () => true,
      () => false
    );
  }
  async sample() {
    const row = (
      await this.database.query(`SELECT page_count, page_size, freelist_count
      FROM pragma_page_count(), pragma_page_size(), pragma_freelist_count()`)
    ).rows[0]!;
    return {
      dbsize: (Number(row.page_count) * Number(row.page_size)) / 1048576,
      freepages: Number(row.freelist_count)
    };
  }
}

const POSTGRES_METRICS: DatabaseMetric[] = [
  { key: 'conns', title: '连接数', unit: 'count', group: 'main' },
  { key: 'active', title: '活跃连接数', unit: 'count', group: 'main' },
  { key: 'txn', title: '事务速率', unit: 'qps', group: 'main' },
  { key: 'cachehit', title: '缓存命中率', unit: '%', group: 'more' },
  { key: 'rollback', title: '回滚事务', unit: 'qps', group: 'more' },
  { key: 'rowio', title: '读写吞吐（行/秒）', unit: 'qps', group: 'more' },
  { key: 'dbsize', title: '数据库大小', unit: 'MB', group: 'more' },
  { key: 'locks', title: '锁数量', unit: 'count', group: 'more' }
];

// Scoped to the platform's own database (current_database()); bounded by a
// local statement timeout so a loaded shared instance cannot stall the loop.
const POSTGRES_STATS_SQL = `
    SELECT
      (SELECT count(*)::int FROM pg_stat_activity WHERE datname = current_database()) AS backends,
      (SELECT count(*)::int FROM pg_stat_activity WHERE datname = current_database() AND state = 'active') AS active,
      (SELECT setting::int FROM pg_settings WHERE name = 'max_connections') AS max_connections,
      coalesce(sum(xact_commit), 0)::bigint AS commits,
      coalesce(sum(xact_rollback), 0)::bigint AS rollbacks,
      coalesce(sum(blks_hit), 0)::bigint AS hits,
      coalesce(sum(blks_read), 0)::bigint AS reads,
      coalesce(sum(tup_fetched + tup_inserted + tup_updated + tup_deleted), 0)::bigint AS rowops,
      coalesce(sum(deadlocks), 0)::bigint AS deadlocks,
      pg_database_size(current_database())::bigint AS dbsize,
      (SELECT count(*)::int FROM pg_locks
        WHERE database = (SELECT oid FROM pg_database WHERE datname = current_database())) AS locks
    FROM pg_stat_database
    WHERE datname = current_database()`;

interface PostgresStats extends QueryResultRow {
  backends: number;
  active: number;
  max_connections: number;
  commits: string;
  rollbacks: string;
  hits: string;
  reads: string;
  rowops: string;
  dbsize: string;
  locks: number;
}

export class PgDatabaseMonitor implements DatabaseMonitor {
  readonly id = 'postgres';
  readonly containerServices = ['postgres', 'keeco-postgres'];
  readonly metrics = POSTGRES_METRICS;
  private previous: {
    commits: number;
    rollbacks: number;
    hits: number;
    reads: number;
    rowops: number;
    at: number;
  } | null = null;
  constructor(private readonly pool: Pool) {}
  async metadata() {
    const row = (
      await this.pool.query(
        "SELECT current_setting('server_version') AS version, pg_postmaster_start_time() AS started_at"
      )
    ).rows[0];
    return {
      version: row?.version ? String(row.version) : null,
      startedAt: row?.started_at ? new Date(row.started_at).toISOString() : null
    };
  }
  async reachable() {
    return this.pool.query('SELECT 1').then(
      () => true,
      () => false
    );
  }
  async sample(): Promise<Record<string, number>> {
    // PostgreSQL starts the statement timer before evaluating the query, so
    // set its budget in a separate command on this sampling connection. A
    // private read-only transaction restores the pooled connection's defaults.
    const client = await this.pool.connect();
    let row: PostgresStats | undefined;
    let releaseError: Error | undefined;
    try {
      await client.query('BEGIN READ ONLY');
      await client.query("SET LOCAL statement_timeout = '15s'");
      row = (await client.query<PostgresStats>(POSTGRES_STATS_SQL)).rows[0];
      await client.query('COMMIT');
    } catch (error) {
      try {
        await client.query('ROLLBACK');
      } catch (rollbackError) {
        releaseError =
          rollbackError instanceof Error ? rollbackError : new Error('Monitoring rollback failed');
      }
      throw error;
    } finally {
      client.release(releaseError);
    }
    if (!row) throw new Error('empty statistics');
    const values: Record<string, number> = {
      conns: row.backends,
      active: row.active,
      dbsize: Number(row.dbsize) / 1048576,
      locks: row.locks
    };
    if (row.max_connections > 0) values['connratio'] = (row.backends / row.max_connections) * 100;
    const now = Date.now();
    if (this.previous) {
      const seconds = (now - this.previous.at) / 1000;
      const rate = (current: number, previous: number) =>
        seconds > 0 && current >= previous ? (current - previous) / seconds : null;
      const txn = rate(Number(row.commits), this.previous.commits);
      if (txn !== null) values['txn'] = txn;
      const rollback = rate(Number(row.rollbacks), this.previous.rollbacks);
      if (rollback !== null) values['rollback'] = rollback;
      const hits = Number(row.hits);
      const reads = Number(row.reads);
      const totalDelta = hits + reads - this.previous.hits - this.previous.reads;
      if (totalDelta > 0) values['cachehit'] = ((hits - this.previous.hits) / totalDelta) * 100;
      const rowio = rate(Number(row.rowops), this.previous.rowops);
      if (rowio !== null) values['rowio'] = rowio;
    }
    this.previous = {
      commits: Number(row.commits),
      rollbacks: Number(row.rollbacks),
      hits: Number(row.hits),
      reads: Number(row.reads),
      rowops: Number(row.rowops),
      at: now
    };
    return values;
  }
}
