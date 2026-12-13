import { randomBytes } from 'node:crypto';
import { existsSync } from 'node:fs';
import { resolve } from 'node:path';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import type { Pool } from 'pg';
import { loadConfig, type DatabaseConfig } from '@keeco/config';
import { createPool, InMemoryObjectStore, postgresEngine } from '@keeco/storage';
import {
  LegacyTraceArchiveError,
  TraceStore,
  archiveLegacyTraces,
  decodeTraceArchive
} from '@keeco/traces';
import { migrateTestSchema } from './helpers/bounded-test-database.js';

/**
 * Legacy trace cold-archive rehearsal — WRITTEN by the coding session,
 * EXECUTED ONLY BY ROOT against an exclusive test database. The migrated
 * baseline lives in a throwaway schema (trc_leg_<hex>); the fake legacy
 * source lives in trc_src_<hex>. Both are dropped afterwards: no shared
 * schema, no public, no TRUNCATE. Object storage is in-memory; the fake
 * source table is verified untouched after apply.
 */

const DATABASE = resolve('.local/test-database.yaml');
const describePg = existsSync(DATABASE) ? describe : describe.skip;

const TENANT = 't-trace-leg';

// Column subset that mirrors the real legacy table's shape (including the
// llm_capture_* block the cold envelope must preserve verbatim).
const LEGACY_DDL = `CREATE TABLE %S%.gateway_request_traces (
  request_id text PRIMARY KEY,
  tenant_id text NOT NULL,
  user_id text NOT NULL,
  team_id text,
  instance_id text,
  model_catalog_id text,
  provider_id text,
  application_id text,
  app_kind text NOT NULL DEFAULT 'gateway',
  operation text NOT NULL DEFAULT 'chat.completions',
  streaming boolean NOT NULL DEFAULT false,
  provider text,
  platform_model text,
  upstream_model text,
  model_id text NOT NULL DEFAULT '',
  model_name text NOT NULL DEFAULT '',
  status text NOT NULL DEFAULT 'started',
  stage text NOT NULL DEFAULT 'request_received',
  status_code integer NOT NULL DEFAULT 0,
  error_reason text,
  error_message text,
  request_snapshot jsonb NOT NULL DEFAULT '{}',
  response_snapshot jsonb NOT NULL DEFAULT '{}',
  stage_events jsonb NOT NULL DEFAULT '[]',
  spans jsonb NOT NULL DEFAULT '[]',
  prompt_tokens integer NOT NULL DEFAULT 0,
  completion_tokens integer NOT NULL DEFAULT 0,
  total_tokens integer NOT NULL DEFAULT 0,
  cached_tokens integer NOT NULL DEFAULT 0,
  implicit_cache_hit_tokens integer NOT NULL DEFAULT 0,
  explicit_cache_read_tokens integer NOT NULL DEFAULT 0,
  explicit_cache_create_5m_tokens integer NOT NULL DEFAULT 0,
  explicit_cache_create_1h_tokens integer NOT NULL DEFAULT 0,
  cost_cents integer NOT NULL DEFAULT 0,
  cost_currency text NOT NULL DEFAULT 'CNY',
  latency_ms integer NOT NULL DEFAULT 0,
  created_at timestamptz NOT NULL,
  updated_at timestamptz NOT NULL,
  completed_at timestamptz,
  trace_id text,
  caller_type text NOT NULL DEFAULT 'unknown',
  agent_id text,
  caller_name text,
  caller_runtime text,
  client_id text,
  client_kind text NOT NULL DEFAULT '',
  client_label text NOT NULL DEFAULT '',
  agent_name text NOT NULL DEFAULT '',
  client_app text NOT NULL DEFAULT 'unknown',
  client_version text NOT NULL DEFAULT '',
  client_detection text NOT NULL DEFAULT 'unknown',
  route_decision jsonb NOT NULL DEFAULT '{}',
  llm_capture_status text NOT NULL DEFAULT 'unavailable',
  llm_request_bytes bigint NOT NULL DEFAULT 0,
  llm_response_bytes bigint NOT NULL DEFAULT 0,
  llm_response_chunks bigint NOT NULL DEFAULT 0,
  llm_capture_completed_at timestamptz
)`;

const LEGACY_COLUMNS = `request_id, tenant_id, user_id, model_catalog_id, model_id, model_name,
  status, prompt_tokens, completion_tokens, total_tokens, cost_cents, cost_currency,
  latency_ms, created_at, updated_at, completed_at, trace_id, caller_type, agent_id,
  agent_name, client_app, request_snapshot, response_snapshot, stage_events, spans,
  llm_capture_status, llm_request_bytes, llm_response_bytes, llm_response_chunks,
  llm_capture_completed_at`;

const LEGACY_VALUES = `($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,$20,
  $21,$22,$23,$24,$25,$26,$27,$28,$29,$30)`;

function legacyRow(
  requestId: string,
  userId: string,
  overrides: Record<string, unknown> = {}
): unknown[] {
  const base: Record<string, unknown> = {
    request_id: requestId,
    tenant_id: 'legacy-tenant-1',
    user_id: userId,
    model_catalog_id: 'mcat_1',
    model_id: 'vendor/model-a',
    model_name: 'Model A',
    status: 'succeeded',
    prompt_tokens: 10,
    completion_tokens: 5,
    total_tokens: 15,
    cost_cents: 7,
    cost_currency: 'CNY',
    latency_ms: 321,
    created_at: new Date('2026-08-15T08:00:00Z'),
    updated_at: new Date('2026-08-15T08:00:01Z'),
    completed_at: new Date('2026-08-15T08:00:02Z'),
    trace_id: `trace-${requestId}`,
    caller_type: 'user',
    agent_id: null,
    agent_name: '',
    client_app: 'legacy-app',
    request_snapshot: { model: 'model-a', messages: [{ role: 'user', content: requestId }] },
    response_snapshot: { id: `resp-${requestId}` },
    stage_events: [{ stage: 'upstream', status: 'ok', latencyMs: 9, at: '2026-08-15T08:00:01Z' }],
    spans: [{ spanId: 's1', name: 'upstream', kind: 'client', status: 'ok' }],
    llm_capture_status: 'complete',
    llm_request_bytes: 512,
    llm_response_bytes: 2048,
    llm_response_chunks: 4,
    llm_capture_completed_at: new Date('2026-08-15T08:00:03Z')
  };
  const merged = { ...base, ...overrides };
  return LEGACY_COLUMNS.split(',').map((column) => {
    const key = column.trim();
    const value = merged[key];
    if (value !== null && typeof value === 'object') return JSON.stringify(value);
    return value ?? null;
  });
}

describePg('legacy trace cold-archive (PostgreSQL)', () => {
  let schemaName = '';
  let sourceSchema = '';
  let admin: Pool;
  let setup: Pool;
  let pool: Pool;
  const cleanup: string[] = [];

  beforeAll(async () => {
    const fileConfig = await loadConfig(DATABASE);
    if (!fileConfig.database) throw new Error('Integration database is not configured');
    schemaName = `trc_leg_${randomBytes(5).toString('hex')}`;
    sourceSchema = `trc_src_${randomBytes(5).toString('hex')}`;
    const scoped: DatabaseConfig = {
      ...fileConfig.database,
      schema: schemaName,
      maxConnections: 8
    };
    setup = createPool({ ...scoped, maxConnections: 2 }, () => {});
    admin = createPool({ ...fileConfig.database, maxConnections: 2 }, () => {});
    await admin.query(`CREATE SCHEMA ${sourceSchema}`);
    cleanup.push(sourceSchema, schemaName);
    await migrateTestSchema(setup, schemaName);
    pool = createPool(scoped, () => {});

    await pool.query(
      `INSERT INTO identity_users
         (id, tenant_id, email, display_name, status, roles, password_hash, created_at, updated_at)
       VALUES ('usr_a', $1, 'a@example.com', 'Alice', 'active', '[]', 'hash-a', now(), now())`,
      [TENANT]
    );
    await pool.query(
      `INSERT INTO identity_migration_map
         (legacy_user_id, identity_user_id, email, action, reason)
       VALUES ('leg_a', 'usr_a', 'a@example.com', 'migrated', 'pbkdf2-preserved')`
    );

    await admin.query(LEGACY_DDL.replace('%S%', sourceSchema));
    const insert = `INSERT INTO ${sourceSchema}.gateway_request_traces (${LEGACY_COLUMNS})
                    VALUES ${LEGACY_VALUES}`;
    await admin.query(insert, legacyRow('req_a', 'leg_a'));
    await admin.query(
      insert,
      legacyRow('req_b', 'leg_a', {
        status: 'failed',
        total_tokens: 20,
        cost_cents: 0,
        llm_capture_status: 'unavailable'
      })
    );
    await admin.query(insert, legacyRow('req_x', 'leg_x', { total_tokens: 100 }));
  }, 120_000);

  afterAll(async () => {
    for (const schema of cleanup) {
      await admin?.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`).catch(() => {});
    }
    await pool?.end().catch(() => {});
    await setup?.end().catch(() => {});
    await admin?.end().catch(() => {});
  });

  it('dry-runs against the snapshot and prints a plan digest', async () => {
    const store = new InMemoryObjectStore();
    const report = await archiveLegacyTraces(pool, store, {
      sourceSchema,
      tenantId: TENANT,
      mode: 'dry-run'
    });
    expect(report.mode).toBe('dry-run');
    expect(report.counts).toEqual({
      scanned: 3,
      archivable: 2,
      uploaded: 0,
      ledgerRows: 0,
      skippedUnmapped: 1,
      conflicts: 0
    });
    expect(report.tokenSums.source).toBe('135');
    expect(report.skippedSample).toEqual([
      { requestId: 'req_x', reason: 'no identity mapping for legacy user leg_x' }
    ]);
    expect(report.planDigest).toMatch(/^[0-9a-f]{64}$/);
    expect(await store.list('')).toEqual([]);
  });

  it('refuses apply without a plan digest and on source drift', async () => {
    const store = new InMemoryObjectStore();
    await expect(
      archiveLegacyTraces(pool, store, { sourceSchema, tenantId: TENANT, mode: 'apply' })
    ).rejects.toMatchObject({ code: 'plan_digest_required' });
    await expect(
      archiveLegacyTraces(pool, store, {
        sourceSchema,
        tenantId: TENANT,
        mode: 'apply',
        planDigest: '0'.repeat(64)
      })
    ).rejects.toMatchObject({ code: 'source_drift' });
    expect(LegacyTraceArchiveError).toBeDefined();
  });

  it('apply archives mapped rows verbatim and leaves the source untouched', async () => {
    const store = new InMemoryObjectStore();
    const dry = await archiveLegacyTraces(pool, store, {
      sourceSchema,
      tenantId: TENANT,
      mode: 'dry-run'
    });
    const report = await archiveLegacyTraces(pool, store, {
      sourceSchema,
      tenantId: TENANT,
      mode: 'apply',
      planDigest: dry.planDigest
    });
    expect(report.mode).toBe('apply');
    expect(report.counts).toEqual({
      scanned: 3,
      archivable: 2,
      uploaded: 2,
      ledgerRows: 2,
      skippedUnmapped: 1,
      conflicts: 0
    });
    expect(report.tokenSums).toEqual({ source: '35', ledger: '35' });
    expect(report.reconciled).toBe(true);
    expect(report.bytes).toBeGreaterThan(0);

    // Ledger rows: target tenant stamped, legacy source, display snapshot.
    const ledger = await pool.query(
      `SELECT request_id, source, user_id, user_display_name, status, total_tokens, archive_key
         FROM trace_archive_ledger WHERE tenant_id = $1 ORDER BY request_id`,
      [TENANT]
    );
    expect(ledger.rows).toHaveLength(2);
    expect(ledger.rows[0]).toMatchObject({
      request_id: 'req_a',
      source: 'legacy',
      user_id: 'usr_a',
      user_display_name: 'Alice',
      status: 'succeeded',
      total_tokens: 15
    });
    expect(ledger.rows[1]).toMatchObject({
      request_id: 'req_b',
      status: 'failed',
      total_tokens: 20
    });

    // Envelope preserves the full legacy row, including payloads + llm capture.
    const body = await store.get(ledger.rows[0]!.archive_key);
    expect(body).not.toBeNull();
    const trace = decodeTraceArchive<Record<string, unknown>>(body!);
    expect(trace['request_id']).toBe('req_a');
    expect(trace['tenant_id']).toBe('legacy-tenant-1');
    expect(trace['model_id']).toBe('vendor/model-a');
    expect(trace['request_snapshot']).toMatchObject({ model: 'model-a' });
    expect(trace['llm_capture_status']).toBe('complete');
    // bigint columns survive JSON verbatim as strings (lossless).
    expect(trace['llm_response_bytes']).toBe('2048');

    // Source table untouched: all three rows still there.
    const sourceCount = await admin.query(
      `SELECT count(*)::int AS count, sum(total_tokens)::text AS token_sum
         FROM ${sourceSchema}.gateway_request_traces`
    );
    expect(sourceCount.rows[0]).toEqual({ count: 3, token_sum: '135' });

    // Hot table receives nothing: legacy rows are cold-only.
    const hotCount = await pool.query('SELECT count(*)::int AS count FROM request_traces');
    expect(hotCount.rows[0]!.count).toBe(0);
  });

  it('keeps committed traces readable when overlapping imports upload different envelopes', async () => {
    const store = new InMemoryObjectStore();
    const target = { sourceSchema, tenantId: 'overlapping-imports' };
    const { planDigest } = await archiveLegacyTraces(pool, store, target);
    const apply = () => archiveLegacyTraces(pool, store, { ...target, mode: 'apply', planDigest });
    const put = store.put.bind(store);

    // Both imports see an empty ledger. Let the second commit while the first
    // still holds its earlier envelope, then resume that upload.
    vi.useFakeTimers({ toFake: ['Date'] });
    try {
      vi.setSystemTime(new Date('2026-09-01T00:00:00Z'));
      vi.spyOn(store, 'put').mockImplementationOnce(async (key, body) => {
        vi.setSystemTime(new Date('2026-09-01T00:01:00Z'));
        const winner = await apply();
        expect(winner.counts.ledgerRows).toBe(2);
        await put(key, body);
      });
      const late = await apply();
      expect(late.counts.uploaded).toBe(2);
      expect(late.counts.ledgerRows).toBe(0);
      expect(late.reconciled).toBe(true);
    } finally {
      vi.useRealTimers();
    }

    expect((await apply()).counts.uploaded).toBe(0);
    const traces = new TraceStore(postgresEngine(pool, { detached: true }));
    for (const requestId of ['req_a', 'req_b']) {
      expect(await traces.getTrace(store, target.tenantId, requestId)).toMatchObject({
        archived: true,
        requestId,
        responseSnapshot: { id: `resp-${requestId}` }
      });
    }
  });

  it('re-run converges (idempotent)', async () => {
    const store = new InMemoryObjectStore();
    const dry = await archiveLegacyTraces(pool, store, {
      sourceSchema,
      tenantId: TENANT,
      mode: 'dry-run'
    });
    await archiveLegacyTraces(pool, store, {
      sourceSchema,
      tenantId: TENANT,
      mode: 'apply',
      planDigest: dry.planDigest
    });
    const again = await archiveLegacyTraces(pool, store, {
      sourceSchema,
      tenantId: TENANT,
      mode: 'apply',
      planDigest: dry.planDigest
    });
    expect(again.counts.uploaded).toBe(0);
    expect(again.counts.ledgerRows).toBe(0);
    expect(again.counts.conflicts).toBe(2);
    expect(again.reconciled).toBe(true);
  });
});
