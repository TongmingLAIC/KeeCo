import { randomBytes } from 'node:crypto';
import { existsSync } from 'node:fs';
import { resolve } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { Pool } from 'pg';
import { loadConfig, type DatabaseConfig } from '@keeco/config';
import { createPool, InMemoryObjectStore, postgresEngine } from '@keeco/storage';
import {
  ProviderHttpError,
  type ModelClient,
  type ModelGenerateRequest
} from '@keeco/agent-runtime';
import { createTracedModelClient, type GatewayTraceRecord } from '@keeco/model-gateway';
import {
  TraceStore,
  archiveDueTraces,
  createGatewayTraceSink,
  gatewayTraceToRow
} from '@keeco/traces';
import { migrateTestSchema } from './helpers/bounded-test-database.js';

/**
 * Gateway request-trace writer (追踪板块) — WRITTEN by the coding session,
 * EXECUTED ONLY BY ROOT against an exclusive test database. Everything lives
 * in one throwaway schema (trc_wr_<hex>) created for this run and dropped
 * afterwards. Object storage for the rolling-archiver leg is in-memory.
 */

const DATABASE = resolve('.local/test-database.yaml');
const describePg = existsSync(DATABASE) ? describe : describe.skip;

const TENANT = 't-trace-wr';
const USER = 'usr_a';
const CONTEXT = {
  tenantId: TENANT,
  userId: USER,
  requestId: 'api:req-writer-1',
  modelCatalogId: 'mcat_1',
  modelId: 'sophnet/qwen3.7-plus',
  upstreamModel: 'qwen3.7-plus-up',
  providerId: 'prov_1',
  providerName: 'sophnet',
  protocol: 'openai.chat'
};

const REQUEST: ModelGenerateRequest = {
  transcript: [
    { role: 'user', content: 'hello' },
    { role: 'assistant', content: 'hi there' }
  ],
  tools: [{ id: 'search' }]
};

function successClient(usage?: {
  promptTokens: number;
  completionTokens: number;
  totalTokens: number;
}): ModelClient {
  return {
    id: 'fake:success',
    async generate() {
      return { content: 'done', toolCalls: [], ...(usage !== undefined ? { usage } : {}) };
    }
  };
}

function failingClient(error: unknown): ModelClient {
  return {
    id: 'fake:failing',
    async generate() {
      throw error;
    }
  };
}

describePg('gateway trace writer (PostgreSQL)', () => {
  let schemaName = '';
  let admin: Pool;
  let setup: Pool;
  let pool: Pool;

  beforeAll(async () => {
    const fileConfig = await loadConfig(DATABASE);
    if (!fileConfig.database) throw new Error('Integration database is not configured');
    schemaName = `trc_wr_${randomBytes(5).toString('hex')}`;
    const scoped: DatabaseConfig = {
      ...fileConfig.database,
      schema: schemaName,
      maxConnections: 8
    };
    setup = createPool({ ...scoped, maxConnections: 2 }, () => {});
    admin = createPool({ ...fileConfig.database, maxConnections: 2 }, () => {});
    await migrateTestSchema(setup, schemaName);
    pool = createPool(scoped, () => {});
    await pool.query(
      `INSERT INTO identity_users
         (id, tenant_id, email, display_name, status, roles, password_hash, created_at, updated_at)
       VALUES ($1, $2, 'a@example.com', 'Alice', 'active', '[]', 'hash-a', now(), now())`,
      [USER, TENANT]
    );
  }, 120_000);

  afterAll(async () => {
    await admin?.query(`DROP SCHEMA IF EXISTS ${schemaName} CASCADE`).catch(() => {});
    await pool?.end().catch(() => {});
    await setup?.end().catch(() => {});
    await admin?.end().catch(() => {});
  });

  it('started → succeeded writes converge into one hot row', async () => {
    const sink = createGatewayTraceSink(postgresEngine(pool, { detached: true }));
    const client = createTracedModelClient(
      successClient({ promptTokens: 10, completionTokens: 5, totalTokens: 15 }),
      CONTEXT,
      { sink }
    );
    const response = await client.generate(REQUEST);
    expect(response.content).toBe('done');

    const row = await pool.query(
      `SELECT * FROM request_traces WHERE tenant_id = $1 AND request_id = $2`,
      [TENANT, CONTEXT.requestId]
    );
    expect(row.rows).toHaveLength(1);
    const trace = row.rows[0]!;
    expect(trace.status).toBe('succeeded');
    expect(trace.stage).toBe('completed');
    expect(trace.status_code).toBe(200);
    expect(trace.error_reason).toBeNull();
    expect(trace.prompt_tokens).toBe(10);
    expect(trace.total_tokens).toBe(15);
    expect(trace.completed_at).not.toBeNull();
    expect(trace.latency_ms).toBeGreaterThanOrEqual(0);
    expect(trace.first_chunk_latency_ms).toBe(0);
    expect(trace.caller_type).toBe('unknown');
    expect(trace.agent_id).toBeNull();
    expect(trace.model_catalog_id).toBe('mcat_1');
    expect(trace.platform_model).toBe('sophnet/qwen3.7-plus');
    expect(trace.upstream_model).toBe('qwen3.7-plus-up');
    expect(trace.provider).toBe('sophnet');
    expect(trace.app_kind).toBe('gateway');
    expect(trace.operation).toBe('chat.completions');
    const events = trace.stage_events as { stage: string; status: string }[];
    expect(events.map((event) => event.stage)).toEqual([
      'request_received',
      'provider',
      'completed'
    ]);
    expect(events.every((event) => event.status === 'ok')).toBe(true);
    const spans = trace.spans as {
      name: string;
      kind: string;
      endedAt?: string;
      durationMs: number;
    }[];
    const root = spans.find((span) => span.name === 'gateway.request')!;
    expect(root.kind).toBe('server');
    expect(root.endedAt).toBeDefined();
    expect(root.durationMs).toBeGreaterThanOrEqual(0);
    expect(spans.find((span) => span.name === 'provider')).toBeDefined();
    const summary = trace.request_snapshot as Record<string, unknown>;
    expect(summary.messageCount).toBe(2);
    expect(summary.toolCount).toBe(1);
    expect(summary.transcriptChars).toBe(13);
    const responseSummary = trace.response_snapshot as Record<string, unknown>;
    expect(responseSummary.contentChars).toBe(4);
    expect(responseSummary.toolCallCount).toBe(0);
  });

  it('a capturing sink observes exactly two writes sharing requestId and traceId', async () => {
    const records: GatewayTraceRecord[] = [];
    const inner = createGatewayTraceSink(postgresEngine(pool, { detached: true }));
    const sink = {
      write: async (record: GatewayTraceRecord) => {
        records.push(record);
        await inner.write(record);
      }
    };
    const client = createTracedModelClient(
      successClient(),
      { ...CONTEXT, requestId: 'api:req-writer-2' },
      { sink }
    );
    await client.generate(REQUEST);

    expect(records).toHaveLength(2);
    expect(records[0]!.status).toBe('started');
    expect(records[0]!.completedAt).toBeNull();
    expect(records[0]!.stage).toBe('provider');
    expect(records[1]!.status).toBe('succeeded');
    expect(records[1]!.completedAt).not.toBeNull();
    expect(records[0]!.requestId).toBe(records[1]!.requestId);
    expect(records[0]!.traceId).toBe(records[1]!.traceId);
    expect(records[1]!.latencyMs).toBeGreaterThanOrEqual(records[0]!.latencyMs);
  });

  it('streaming first chunk latency is measured from the first onDelta', async () => {
    const streamClient: ModelClient = {
      id: 'fake:stream',
      async generate(request) {
        request.onDelta?.({ text: 'hel' });
        request.onDelta?.({ text: 'lo' });
        return {
          content: 'hello',
          toolCalls: [],
          usage: { promptTokens: 3, completionTokens: 2, totalTokens: 5 }
        };
      }
    };
    const sink = createGatewayTraceSink(postgresEngine(pool, { detached: true }));
    const client = createTracedModelClient(
      streamClient,
      { ...CONTEXT, requestId: 'api:req-writer-3' },
      { sink }
    );
    const deltas: string[] = [];
    await client.generate({
      ...REQUEST,
      stream: true,
      onDelta: (delta) => deltas.push(delta.text ?? '')
    });

    expect(deltas).toEqual(['hel', 'lo']);
    const row = await pool.query(
      `SELECT streaming, first_chunk_latency_ms, latency_ms FROM request_traces WHERE request_id = $1`,
      ['api:req-writer-3']
    );
    const trace = row.rows[0]!;
    expect(trace.streaming).toBe(true);
    expect(trace.first_chunk_latency_ms).toBeGreaterThanOrEqual(0);
    expect(trace.first_chunk_latency_ms).toBeLessThanOrEqual(trace.latency_ms);
  });

  it('provider failure records status, upstream status code and error spans', async () => {
    const sink = createGatewayTraceSink(postgresEngine(pool, { detached: true }));
    const client = createTracedModelClient(
      failingClient(new ProviderHttpError('provider_timeout', 504, 'upstream timeout')),
      { ...CONTEXT, requestId: 'api:req-writer-4' },
      { sink }
    );
    await expect(client.generate(REQUEST)).rejects.toThrow('upstream timeout');

    const row = await pool.query(`SELECT * FROM request_traces WHERE request_id = $1`, [
      'api:req-writer-4'
    ]);
    const trace = row.rows[0]!;
    expect(trace.status).toBe('failed');
    expect(trace.stage).toBe('failed');
    expect(trace.status_code).toBe(504);
    expect(trace.error_reason).toBe('provider_timeout');
    expect(trace.error_message).toBe('upstream timeout');
    expect(trace.completed_at).not.toBeNull();
    const events = trace.stage_events as { stage: string; status: string }[];
    expect(events.find((event) => event.stage === 'provider')!.status).toBe('error');
    const spans = trace.spans as { name: string; status: string; errorReason?: string }[];
    expect(spans.find((span) => span.name === 'gateway.request')!.status).toBe('error');
    expect(spans.find((span) => span.name === 'gateway.request')!.errorReason).toBe(
      'provider_timeout'
    );
  });

  it('cancellation settles as cancelled, not failed', async () => {
    const sink = createGatewayTraceSink(postgresEngine(pool, { detached: true }));
    const client = createTracedModelClient(
      failingClient(new ProviderHttpError('provider_cancelled', 0, 'run cancelled')),
      { ...CONTEXT, requestId: 'api:req-writer-5' },
      { sink }
    );
    await expect(client.generate(REQUEST)).rejects.toThrow('run cancelled');
    const row = await pool.query(`SELECT status, stage FROM request_traces WHERE request_id = $1`, [
      'api:req-writer-5'
    ]);
    expect(row.rows[0]).toMatchObject({ status: 'cancelled', stage: 'cancelled' });
  });

  it('trace write failure is reported and never alters model semantics', async () => {
    const errors: string[] = [];
    const sink = {
      write: async () => {
        throw new Error('database unavailable');
      }
    };
    const client = createTracedModelClient(
      successClient(),
      { ...CONTEXT, requestId: 'api:req-writer-6' },
      {
        sink,
        onError: (message) => errors.push(message)
      }
    );
    const response = await client.generate(REQUEST);
    expect(response.content).toBe('done');
    expect(errors).toHaveLength(2);
    expect(errors.every((message) => message.includes('trace write failed'))).toBe(true);
    const row = await pool.query(
      `SELECT count(*)::int AS count FROM request_traces WHERE request_id = $1`,
      ['api:req-writer-6']
    );
    expect(row.rows[0]!.count).toBe(0);
  });

  it('keeps the bound agent, run and session distinct in the settled trace', async () => {
    const sink = createGatewayTraceSink(postgresEngine(pool, { detached: true }));
    const client = createTracedModelClient(
      successClient(),
      { ...CONTEXT, requestId: 'api:req-writer-7' },
      { sink }
    );
    const invocation = {
      runId: 'run_123',
      agentId: 'agent_bound',
      sessionId: 'session_123',
      callId: 'call_1',
      attemptId: 'att_1',
      generation: 1,
      bindingDigest: null,
      principal: { tenantId: TENANT, workspaceId: 'ws_1', subjectId: USER, subjectKind: 'user' },
      modelIdentifier: 'sophnet/qwen3.7-plus',
      modelSemanticDigest: 'digest',
      agentReleaseId: null,
      tool: null
    } as unknown as NonNullable<ModelGenerateRequest['invocation']>;
    await client.generate({ ...REQUEST, invocation });

    const row = await pool.query(
      `SELECT caller_type, agent_id, request_snapshot FROM request_traces WHERE request_id = $1`,
      ['api:req-writer-7']
    );
    expect(row.rows[0]).toMatchObject({
      caller_type: 'platform',
      agent_id: 'agent_bound',
      request_snapshot: { runId: 'run_123', sessionId: 'session_123' }
    });
  });

  it('writer-produced row rolls into cold storage and detail falls back to it', async () => {
    const sink = createGatewayTraceSink(postgresEngine(pool, { detached: true }));
    const requestId = 'api:req-writer-8';
    const client = createTracedModelClient(
      successClient({ promptTokens: 7, completionTokens: 3, totalTokens: 10 }),
      { ...CONTEXT, requestId },
      { sink }
    );
    await client.generate(REQUEST);

    const store = new InMemoryObjectStore();
    const report = await archiveDueTraces(
      { pool, store, tenantId: TENANT, hotRetentionDays: 7 },
      { apply: true, now: new Date(Date.now() + 8 * 24 * 3600 * 1000) }
    );
    expect(report.deleted).toBeGreaterThanOrEqual(1);

    const hot = await pool.query(
      `SELECT count(*)::int AS count FROM request_traces WHERE request_id = $1`,
      [requestId]
    );
    expect(hot.rows[0]!.count).toBe(0);

    const detail = await new TraceStore(postgresEngine(pool, { detached: true })).getTrace(
      store,
      TENANT,
      requestId
    );
    expect(detail).not.toBeNull();
    expect(detail).toMatchObject({
      requestId,
      status: 'succeeded',
      totalTokens: 10,
      archived: true,
      userDisplayName: 'Alice'
    });
    expect(detail!.stageEvents).toHaveLength(3);
  });

  it('gatewayTraceToRow maps every hot-plane column explicitly', () => {
    const record: GatewayTraceRecord = {
      requestId: 'api:row-map',
      traceId: 'trc_1',
      tenantId: TENANT,
      userId: USER,
      status: 'started',
      stage: 'provider',
      statusCode: 0,
      errorReason: null,
      errorMessage: null,
      modelCatalogId: 'mcat_9',
      providerId: 'prov_9',
      platformModel: 'm',
      upstreamModel: 'm-up',
      providerName: 'p',
      protocol: 'openai.chat',
      streaming: true,
      callerType: 'platform',
      agentId: 'run_9',
      promptTokens: 0,
      completionTokens: 0,
      totalTokens: 0,
      latencyMs: 0,
      firstChunkLatencyMs: 0,
      requestSummary: { messageCount: 1 },
      responseSummary: {},
      stageEvents: [
        { stage: 'request_received', status: 'ok', latencyMs: 0, at: '2026-09-21T00:00:00Z' }
      ],
      spans: [],
      startedAt: new Date('2026-09-21T00:00:00Z'),
      completedAt: null
    };
    const row = gatewayTraceToRow(record);
    expect(row).toMatchObject({
      request_id: 'api:row-map',
      tenant_id: TENANT,
      user_id: USER,
      model_catalog_id: 'mcat_9',
      provider_id: 'prov_9',
      platform_model: 'm',
      upstream_model: 'm-up',
      provider: 'p',
      status: 'started',
      stage: 'provider',
      app_kind: 'gateway',
      operation: 'chat.completions',
      cost_cents: 0,
      cached_tokens: 0,
      caller_type: 'platform',
      agent_id: 'run_9',
      completed_at: null,
      client_app: 'keeco'
    });
    expect(row.created_at).toEqual(new Date('2026-09-21T00:00:00Z'));
    expect(row.updated_at).toEqual(row.created_at);
    expect(row.stage_events).toHaveLength(1);
  });
});
