import { randomBytes } from 'node:crypto';
import { existsSync } from 'node:fs';
import { resolve } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { Pool } from 'pg';
import { loadConfig, type DatabaseConfig } from '@keeco/config';
import { createPool, InMemoryObjectStore, postgresEngine } from '@keeco/storage';
import {
  TraceStore,
  archiveDueTraces,
  decodeTraceArchive,
  traceArchiveKey,
  type TraceRow
} from '@keeco/traces';
import { migrateTestSchema } from './helpers/bounded-test-database.js';

/**
 * Rolling trace archiver — WRITTEN by the coding session, EXECUTED ONLY BY
 * ROOT against an exclusive test database. Everything lives in one throwaway
 * schema (trc_arc_<hex>) created for this run and dropped afterwards: no
 * shared schema, no public, no TRUNCATE. Object storage is in-memory.
 *
 * The archiver is one-way and idempotent, so the suite applies it ONCE in
 * beforeAll against a shared store; individual tests assert the converged
 * state or run extra no-op passes.
 */

const DATABASE = resolve('.local/test-database.yaml');
const describePg = existsSync(DATABASE) ? describe : describe.skip;

const TENANT = 't-trace-arc';
const OLD = '2026-08-01T00:00:00Z';
const RECENT = '2026-09-20T00:00:00Z';
const NOW = new Date('2026-09-21T00:00:00Z');
const RETENTION_DAYS = 7;
const DUE_KEY = traceArchiveKey(TENANT, new Date(OLD), 'req_due');

function traceRow(
  requestId: string,
  createdAt: string,
  overrides: Record<string, unknown> = {}
): Record<string, unknown> {
  return {
    request_id: requestId,
    tenant_id: TENANT,
    user_id: 'usr_a',
    team_id: null,
    instance_id: null,
    model_catalog_id: 'mcat_1',
    provider_id: null,
    application_id: null,
    app_kind: 'gateway',
    operation: 'chat.completions',
    streaming: true,
    provider: 'openai',
    platform_model: 'gpt-x',
    upstream_model: 'gpt-x-up',
    model_name: 'GPT X',
    status: 'succeeded',
    stage: 'completed',
    status_code: 200,
    error_reason: null,
    error_message: null,
    request_snapshot: {
      logicalRequestId: 'attempt:archive-fixture',
      model: 'gpt-x',
      messages: [{ role: 'user', content: `hi ${requestId}` }]
    },
    response_snapshot: { id: `resp-${requestId}` },
    stage_events: [{ stage: 'upstream', status: 'ok', latencyMs: 5, at: createdAt }],
    spans: [],
    prompt_tokens: 10,
    completion_tokens: 5,
    total_tokens: 15,
    cached_tokens: 0,
    implicit_cache_hit_tokens: 0,
    explicit_cache_read_tokens: 0,
    explicit_cache_create_5m_tokens: 0,
    explicit_cache_create_1h_tokens: 0,
    cost_cents: 3,
    cost_currency: 'CNY',
    latency_ms: 120,
    first_chunk_latency_ms: 42,
    trace_id: `trace-${requestId}`,
    caller_type: 'user',
    agent_id: null,
    agent_name: '',
    caller_name: null,
    caller_runtime: null,
    client_id: null,
    client_kind: 'api_key',
    client_label: 'test',
    client_app: 'keeco-test',
    client_version: null,
    client_detection: 'test',
    created_at: new Date(createdAt),
    updated_at: new Date(createdAt),
    completed_at: new Date(createdAt),
    ...overrides
  };
}

describePg('rolling trace archiver (PostgreSQL)', () => {
  let schemaName = '';
  let admin: Pool;
  let setup: Pool;
  let pool: Pool;
  let store: InMemoryObjectStore;
  let applyReport: Awaited<ReturnType<typeof archiveDueTraces>>;
  const cleanup: string[] = [];

  beforeAll(async () => {
    const fileConfig = await loadConfig(DATABASE);
    if (!fileConfig.database) throw new Error('Integration database is not configured');
    schemaName = `trc_arc_${randomBytes(5).toString('hex')}`;
    const scoped: DatabaseConfig = {
      ...fileConfig.database,
      schema: schemaName,
      maxConnections: 8
    };
    setup = createPool({ ...scoped, maxConnections: 2 }, () => {});
    admin = createPool({ ...fileConfig.database, maxConnections: 2 }, () => {});
    cleanup.push(schemaName);
    await migrateTestSchema(setup, schemaName);
    pool = createPool(scoped, () => {});

    await pool.query(
      `INSERT INTO identity_users
         (id, tenant_id, email, display_name, status, roles, password_hash, created_at, updated_at)
       VALUES ('usr_a', $1, 'a@example.com', 'Alice', 'active', '[]', 'hash-a', now(), now())`,
      [TENANT]
    );

    const columns = Object.keys(traceRow('x', OLD));
    const insert = `INSERT INTO request_traces (${columns.join(', ')})
                    VALUES (${columns.map((_, i) => `$${i + 1}`).join(',')})`;
    const params = (
      requestId: string,
      createdAt: string,
      overrides: Record<string, unknown> = {}
    ) =>
      Object.values(traceRow(requestId, createdAt, overrides)).map((value) =>
        value !== null && typeof value === 'object' ? JSON.stringify(value) : value
      );
    // Due: completed 20 days ago. Not due: completed 1 day ago. In flight:
    // old created_at but completed_at NULL — must never be touched.
    await pool.query(insert, params('req_due', OLD));
    await pool.query(insert, params('req_recent', RECENT));
    await pool.query(
      insert,
      params('req_flight', OLD, { status: 'started', stage: 'upstream', completed_at: null })
    );

    store = new InMemoryObjectStore();
    applyReport = await archiveDueTraces(
      { pool, store, tenantId: TENANT, hotRetentionDays: RETENTION_DAYS },
      { apply: true, now: NOW }
    );
  }, 120_000);

  afterAll(async () => {
    for (const schema of cleanup) {
      await admin?.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`).catch(() => {});
    }
    await pool?.end().catch(() => {});
    await setup?.end().catch(() => {});
    await admin?.end().catch(() => {});
  });

  it('apply moves only due completed rows and reconciles token sums', () => {
    expect(applyReport).toMatchObject({
      mode: 'apply',
      scanned: 1,
      uploaded: 1,
      ledgerRows: 1,
      deleted: 1,
      tokenSumSource: '15',
      tokenSumLedger: '15',
      reconciled: true
    });
    expect(applyReport.bytes).toBeGreaterThan(0);
  });

  it('hot table keeps the recent + in-flight rows only', async () => {
    const hot = await pool.query('SELECT request_id FROM request_traces ORDER BY request_id');
    expect(hot.rows.map((r) => r.request_id)).toEqual(['req_flight', 'req_recent']);
  });

  it('ledger row anchors the stored gzip bytes', async () => {
    const ledger = await pool.query(
      `SELECT archive_key, sha256, bytes, source, user_id, user_display_name, status, total_tokens, logical_request_id
         FROM trace_archive_ledger WHERE tenant_id = $1`,
      [TENANT]
    );
    expect(ledger.rows).toHaveLength(1);
    const entry = ledger.rows[0]!;
    expect(entry.source).toBe('hot');
    expect(entry.logical_request_id).toBe('attempt:archive-fixture');
    expect(entry.user_id).toBe('usr_a');
    expect(entry.user_display_name).toBeNull();
    expect(entry.status).toBe('succeeded');
    expect(entry.archive_key.startsWith(DUE_KEY + '.')).toBe(true);

    // Stored object round-trips verbatim and matches the ledger anchors.
    const body = await store.get(entry.archive_key);
    expect(body).not.toBeNull();
    expect(body!.length).toBe(entry.bytes);
    const trace = decodeTraceArchive<TraceRow>(body!);
    expect(trace.request_id).toBe('req_due');
    expect(trace.request_snapshot).toMatchObject({ model: 'gpt-x' });
    expect(trace.first_chunk_latency_ms).toBe(42);
  });

  it('dry-run and re-run converge (idempotent)', async () => {
    const dry = await archiveDueTraces(
      { pool, store, tenantId: TENANT, hotRetentionDays: RETENTION_DAYS },
      { apply: false, now: NOW }
    );
    expect(dry).toMatchObject({ mode: 'dry-run', scanned: 0, uploaded: 0 });
    const again = await archiveDueTraces(
      { pool, store, tenantId: TENANT, hotRetentionDays: RETENTION_DAYS },
      { apply: true, now: NOW }
    );
    expect(again).toMatchObject({ scanned: 0, uploaded: 0, ledgerRows: 0, deleted: 0 });
  });

  it('list keeps archived traces visible alongside hot rows', async () => {
    const pgStore = new TraceStore(postgresEngine(pool, { detached: true }));
    const page = await pgStore.listTraces(TENANT, { page: 1, pageSize: 10 });
    expect(page.pagination.total).toBe(3);
    const archived = page.data.find((t) => t['requestId'] === 'req_due');
    expect(archived).toMatchObject({ archived: true, status: 'succeeded', totalTokens: 15 });
    expect(archived?.['userDisplayName']).toBe('Alice');
    expect(archived?.['requestSnapshot']).toEqual({});
    const fresh = page.data.find((t) => t['requestId'] === 'req_recent');
    expect(fresh?.['archived']).toBe(false);
    expect(fresh?.['requestSnapshot']).toMatchObject({ model: 'gpt-x' });
  });

  it('detail falls back to the cold tier with verified bytes', async () => {
    const pgStore = new TraceStore(postgresEngine(pool, { detached: true }));
    const detail = await pgStore.getTrace(store, TENANT, 'req_due');
    expect(detail).toMatchObject({
      requestId: 'req_due',
      archived: true,
      userDisplayName: 'Alice'
    });
    expect(detail?.['requestSnapshot']).toMatchObject({ model: 'gpt-x' });
    expect(detail?.['stageEvents']).toEqual([
      { stage: 'upstream', status: 'ok', latencyMs: 5, at: OLD }
    ]);

    const absent = await pgStore.getTrace(store, TENANT, 'req_nope');
    expect(absent).toBeNull();
  });

  it('missing or corrupt cold objects fail loudly — no smoke data', async () => {
    const pgStore = new TraceStore(postgresEngine(pool, { detached: true }));
    const missing = new InMemoryObjectStore();
    await expect(pgStore.getTrace(missing, TENANT, 'req_due')).rejects.toThrow(
      'trace_archive_missing'
    );
    const corrupt = new InMemoryObjectStore();
    const ledger = await pool.query(
      'SELECT archive_key FROM trace_archive_ledger WHERE tenant_id=$1 AND request_id=$2',
      [TENANT, 'req_due']
    );
    await corrupt.put(ledger.rows[0].archive_key, Buffer.from('tampered'));
    await expect(pgStore.getTrace(corrupt, TENANT, 'req_due')).rejects.toThrow(
      'trace_archive_corrupt'
    );
  });

  it('statistics cover hot + archived rows', async () => {
    const pgStore = new TraceStore(postgresEngine(pool, { detached: true }));
    const stats = await pgStore.statistics(
      TENANT,
      { from: new Date('2026-07-01T00:00:00Z'), to: NOW },
      'day'
    );
    const totals = stats['totals'] as Record<string, number>;
    expect(totals['requestCount']).toBe(3);
    expect(totals['succeededCount']).toBe(2);
    expect(totals['totalTokens']).toBe(45);
  });
  it('uses the same search and status filters for the list, totals and time buckets', async () => {
    const store = new TraceStore(postgresEngine(pool, { detached: true }));
    const range = { from: new Date('2026-07-01T00:00:00Z'), to: NOW };
    const filters = { search: 'req_recent', status: 'succeeded' };
    const page = await store.listTraces(TENANT, { ...range, ...filters, page: 1, pageSize: 10 });
    expect(page.pagination.total).toBe(1);
    const stats = await store.statistics(TENANT, range, 'day', filters);
    expect(stats).toMatchObject({
      totals: { requestCount: 1, succeededCount: 1 },
      byStatus: [{ status: 'succeeded', count: 1 }],
      trend: [{ requestCount: 1 }]
    });
    const other = await store.statistics(TENANT, range, 'day', { agentId: 'absent-agent' });
    expect(other).toMatchObject({ totals: { requestCount: 0 }, byStatus: [], trend: [] });
  });
});
