import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { InMemoryObjectStore, SqliteDatabase, sqliteEngine } from '@keeco/storage';
import { TraceStore, encodeTraceArchive, type TraceRow } from '@keeco/traces';

const SCHEMA_SQL = `
CREATE TABLE identity_users (
  id TEXT PRIMARY KEY,
  display_name TEXT,
  email TEXT
);

CREATE TABLE request_traces (
  request_id TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL,
  user_id TEXT NOT NULL,
  team_id TEXT,
  instance_id TEXT,
  model_catalog_id TEXT,
  provider_id TEXT,
  application_id TEXT,
  app_kind TEXT NOT NULL,
  operation TEXT NOT NULL,
  streaming INTEGER NOT NULL,
  provider TEXT,
  platform_model TEXT,
  upstream_model TEXT,
  model_name TEXT,
  status TEXT NOT NULL,
  stage TEXT NOT NULL,
  status_code INTEGER NOT NULL,
  error_reason TEXT,
  error_message TEXT,
  request_snapshot TEXT NOT NULL,
  response_snapshot TEXT NOT NULL,
  stage_events TEXT NOT NULL,
  spans TEXT NOT NULL,
  prompt_tokens INTEGER NOT NULL,
  completion_tokens INTEGER NOT NULL,
  total_tokens INTEGER NOT NULL,
  cached_tokens INTEGER NOT NULL,
  implicit_cache_hit_tokens INTEGER NOT NULL,
  explicit_cache_read_tokens INTEGER NOT NULL,
  explicit_cache_create_5m_tokens INTEGER NOT NULL,
  explicit_cache_create_1h_tokens INTEGER NOT NULL,
  cost_cents INTEGER NOT NULL,
  cost_currency TEXT NOT NULL,
  latency_ms INTEGER NOT NULL,
  first_chunk_latency_ms INTEGER NOT NULL,
  trace_id TEXT,
  caller_type TEXT NOT NULL,
  agent_id TEXT,
  listed_agent_id TEXT,
  agent_name TEXT NOT NULL,
  caller_name TEXT,
  caller_runtime TEXT,
  client_id TEXT,
  client_kind TEXT NOT NULL,
  client_label TEXT NOT NULL,
  client_app TEXT NOT NULL,
  client_version TEXT,
  client_detection TEXT NOT NULL,
  gateway_revision TEXT,
  gateway_instance TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  completed_at TEXT,
  created_hour TEXT GENERATED ALWAYS AS (substr(created_at, 1, 13)) STORED
);

CREATE TABLE trace_archive_ledger (
  tenant_id TEXT NOT NULL,
  request_id TEXT NOT NULL,
  archive_key TEXT NOT NULL,
  sha256 TEXT NOT NULL,
  bytes INTEGER NOT NULL,
  source TEXT NOT NULL,
  user_id TEXT NOT NULL,
  model_catalog_id TEXT,
  status TEXT NOT NULL,
  prompt_tokens INTEGER NOT NULL,
  completion_tokens INTEGER NOT NULL,
  total_tokens INTEGER NOT NULL,
  cost_cents INTEGER NOT NULL,
  cost_currency TEXT NOT NULL,
  latency_ms INTEGER NOT NULL,
  created_at TEXT NOT NULL,
  archived_at TEXT NOT NULL,
  logical_request_id TEXT,
  created_hour TEXT GENERATED ALWAYS AS (substr(created_at, 1, 13)) STORED,
  PRIMARY KEY (tenant_id, request_id)
);
`;

function makeTraceRow(overrides: Partial<TraceRow> = {}): TraceRow {
  const created = new Date('2026-12-10T10:15:00.000Z');
  return {
    request_id: 'req-1',
    tenant_id: 'tenant-a',
    user_id: 'user-1',
    team_id: null,
    instance_id: null,
    model_catalog_id: 'cat-1',
    provider_id: 'prov-1',
    application_id: null,
    app_kind: 'gateway',
    operation: 'chat.completions',
    streaming: false,
    provider: 'openai',
    platform_model: 'gpt-4o',
    upstream_model: 'gpt-4o',
    model_name: 'gpt-4o',
    status: 'succeeded',
    stage: 'completed',
    status_code: 200,
    error_reason: null,
    error_message: null,
    request_snapshot: { prompt: 'hi' },
    response_snapshot: { text: 'hello' },
    stage_events: [],
    spans: [],
    prompt_tokens: 100,
    completion_tokens: 50,
    total_tokens: 150,
    cached_tokens: 0,
    implicit_cache_hit_tokens: 0,
    explicit_cache_read_tokens: 0,
    explicit_cache_create_5m_tokens: 0,
    explicit_cache_create_1h_tokens: 0,
    cost_cents: 42,
    cost_currency: 'CNY',
    latency_ms: 320,
    first_chunk_latency_ms: 80,
    trace_id: 'trace-1',
    caller_type: 'platform',
    agent_id: null,
    agent_name: '',
    caller_name: null,
    caller_runtime: null,
    client_id: null,
    client_kind: 'keeco',
    client_label: 'model-gateway',
    client_app: 'keeco',
    client_version: null,
    client_detection: '',
    created_at: created,
    updated_at: new Date('2026-12-10T10:15:01.000Z'),
    completed_at: new Date('2026-12-10T10:15:01.000Z'),
    ...overrides
  };
}

describe('TraceStore write-order, tenant-isolation, and hot/cold deduplication', () => {
  const cleanups: (() => Promise<void>)[] = [];

  afterEach(async () => {
    while (cleanups.length > 0) await cleanups.pop()!();
  });

  async function openStore() {
    const dir = await mkdtemp(join(tmpdir(), 'keeco-traces-store-'));
    const db = await SqliteDatabase.open(join(dir, 'traces.sqlite3'));
    cleanups.push(async () => {
      await db.close();
      await rm(dir, { recursive: true, force: true });
    });
    await db.transaction([{ sql: SCHEMA_SQL, script: true }]);
    return { db, store: new TraceStore(sqliteEngine(db)) };
  }

  it('does not let an out-of-order started trace overwrite a settled trace', async () => {
    const { store } = await openStore();

    // Settled record lands first.
    await store.insertTrace(makeTraceRow());

    // Out-of-order started record arrives late with completed_at = null and zeroed counters.
    await store.insertTrace(
      makeTraceRow({
        status: 'running',
        stage: 'started',
        status_code: 0,
        response_snapshot: {},
        prompt_tokens: 0,
        completion_tokens: 0,
        total_tokens: 0,
        cost_cents: 0,
        latency_ms: 0,
        first_chunk_latency_ms: 0,
        updated_at: new Date('2026-12-10T10:15:00.000Z'),
        completed_at: null
      })
    );

    const page = await store.listTraces('tenant-a', { page: 1, pageSize: 10 });
    expect(page.data).toHaveLength(1);
    expect(page.data[0]).toMatchObject({
      requestId: 'req-1',
      status: 'succeeded',
      stage: 'completed',
      totalTokens: 150,
      costCents: 42,
      completedAt: '2026-12-10T10:15:01.000Z'
    });
  });

  it('does not let another tenant overwrite an existing trace on request_id collision', async () => {
    const { store } = await openStore();

    await store.insertTrace(makeTraceRow({ tenant_id: 'tenant-a', total_tokens: 150 }));
    await store.insertTrace(
      makeTraceRow({
        tenant_id: 'tenant-b',
        status: 'failed',
        total_tokens: 999,
        error_reason: 'hijacked'
      })
    );

    const page = await store.listTraces('tenant-a', { page: 1, pageSize: 10 });
    expect(page.data).toHaveLength(1);
    expect(page.data[0]).toMatchObject({
      requestId: 'req-1',
      status: 'succeeded',
      totalTokens: 150
    });
  });

  it('deduplicates rows present in both hot request_traces and cold trace_archive_ledger in listTraces and statistics', async () => {
    const { db, store } = await openStore();

    await store.insertTrace(
      makeTraceRow({ request_id: 'req-overlap', total_tokens: 150, cost_cents: 42 })
    );
    // Mirror the legacy-import coexistence case documented in archive.ts:
    // the same (tenant_id, request_id) exists in both request_traces and trace_archive_ledger.
    await db.query(
      `INSERT INTO trace_archive_ledger (
         tenant_id, request_id, archive_key, sha256, bytes, source, user_id,
         model_catalog_id, status, prompt_tokens, completion_tokens, total_tokens,
         cost_cents, cost_currency, latency_ms, created_at, archived_at, logical_request_id
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        'tenant-a',
        'req-overlap',
        'traces/tenant-a/2026-12-10/req-overlap.gz',
        'a'.repeat(64),
        128,
        'legacy',
        'user-1',
        'cat-1',
        'succeeded',
        100,
        50,
        150,
        42,
        'CNY',
        320,
        '2026-12-10T10:15:00.000Z',
        '2026-12-10T11:00:00.000Z',
        null
      ]
    );

    const page = await store.listTraces('tenant-a', { page: 1, pageSize: 10 });
    expect(page.pagination.total).toBe(1);
    expect(page.data).toHaveLength(1);
    expect(page.data[0]).toMatchObject({
      requestId: 'req-overlap',
      archived: false
    });

    const stats = await store.statistics(
      'tenant-a',
      {
        from: new Date('2026-12-10T00:00:00.000Z'),
        to: new Date('2026-12-11T00:00:00.000Z')
      },
      'hour'
    );
    expect(stats['totals']).toMatchObject({
      requestCount: 1,
      succeededCount: 1,
      totalTokens: 150,
      costCents: 42
    });
  });

  it('preserves legacy model_id when reading an archived cold trace via getTrace', async () => {
    const { db, store } = await openStore();
    const objectStore = new InMemoryObjectStore();
    const archiveKey = 'tenant=tenant-a/date=2026-12-10/req-legacy.json.gz';
    const legacyRow = {
      ...makeTraceRow({
        request_id: 'req-legacy',
        model_catalog_id: null,
        platform_model: 'gpt-4o'
      }),
      model_id: 'legacy-model-42'
    };
    const encoded = encodeTraceArchive(legacyRow, new Date('2026-12-10T11:00:00.000Z'));
    await objectStore.put(archiveKey, encoded.body);
    await db.query(
      `INSERT INTO trace_archive_ledger (
         tenant_id, request_id, archive_key, sha256, bytes, source, user_id,
         model_catalog_id, status, prompt_tokens, completion_tokens, total_tokens,
         cost_cents, cost_currency, latency_ms, created_at, archived_at, logical_request_id
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        'tenant-a',
        'req-legacy',
        archiveKey,
        encoded.sha256,
        encoded.bytes,
        'legacy',
        'user-1',
        null,
        'succeeded',
        100,
        50,
        150,
        42,
        'CNY',
        320,
        '2026-12-10T10:15:00.000Z',
        '2026-12-10T11:00:00.000Z',
        null
      ]
    );

    const detail = await store.getTrace(objectStore, 'tenant-a', 'req-legacy');
    expect(detail).not.toBeNull();
    expect(detail!['archived']).toBe(true);
    expect(detail!['modelId']).toBe('legacy-model-42');
  });

  it('escapes SQL LIKE wildcards in listTraces search queries', async () => {
    const { store } = await openStore();

    await store.insertTrace(
      makeTraceRow({
        request_id: 'req-literal-underscore',
        model_name: 'gpt_4_100%!',
        platform_model: 'gpt_4_100%!',
        upstream_model: 'gpt_4_100%!'
      })
    );
    await store.insertTrace(
      makeTraceRow({
        request_id: 'req-hyphen-other',
        model_name: 'gpt-4-1000',
        platform_model: 'gpt-4-1000',
        upstream_model: 'gpt-4-1000'
      })
    );

    const underscoreMatch = await store.listTraces('tenant-a', {
      page: 1,
      pageSize: 10,
      search: 'gpt_4'
    });
    expect(underscoreMatch.data.map((row) => row['requestId'])).toEqual(['req-literal-underscore']);

    const percentMatch = await store.listTraces('tenant-a', {
      page: 1,
      pageSize: 10,
      search: '100%!'
    });
    expect(percentMatch.data.map((row) => row['requestId'])).toEqual(['req-literal-underscore']);
  });
});
