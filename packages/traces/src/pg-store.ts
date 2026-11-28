import { readVerifiedTraceArchive } from './archive-object.js';
import type { Pool, QueryResultRow } from 'pg';
import type { ObjectStore } from '@keeco/storage';
import { decodeTraceArchiveAsync } from './codec.js';

/**
 * PostgreSQL store for the 追踪板块 hot plane + cold-tier fallback reads.
 * List/statistics UNION the hot table with the archive ledger so archived
 * traces stay visible; detail falls back to object storage by the
 * deterministic key convention when the hot row is gone.
 */

export interface TraceRow extends QueryResultRow {
  request_id: string;
  tenant_id: string;
  user_id: string;
  team_id: string | null;
  instance_id: string | null;
  model_catalog_id: string | null;
  provider_id: string | null;
  application_id: string | null;
  app_kind: string;
  operation: string;
  streaming: boolean;
  provider: string | null;
  platform_model: string | null;
  upstream_model: string | null;
  model_name: string | null;
  status: string;
  stage: string;
  status_code: number;
  error_reason: string | null;
  error_message: string | null;
  request_snapshot: unknown;
  response_snapshot: unknown;
  stage_events: unknown;
  spans: unknown;
  prompt_tokens: number;
  completion_tokens: number;
  total_tokens: number;
  cached_tokens: number;
  implicit_cache_hit_tokens: number;
  explicit_cache_read_tokens: number;
  explicit_cache_create_5m_tokens: number;
  explicit_cache_create_1h_tokens: number;
  cost_cents: number;
  cost_currency: string;
  latency_ms: number;
  first_chunk_latency_ms: number;
  trace_id: string | null;
  caller_type: string;
  agent_id: string | null;
  agent_name: string;
  caller_name: string | null;
  caller_runtime: string | null;
  client_id: string | null;
  client_kind: string;
  client_label: string;
  client_app: string;
  client_version: string | null;
  client_detection: string;
  created_at: Date;
  updated_at: Date;
  completed_at: Date | null;
}

export interface TraceListQuery {
  readonly requestId?: string | undefined;
  readonly traceId?: string | undefined;
  readonly search?: string | undefined;
  readonly status?: string | undefined;
  readonly callerType?: string | undefined;
  readonly agentId?: string | undefined;
  readonly model?: string | undefined;
  readonly gatewayRevision?: string;
  readonly gatewayInstance?: string;
  readonly from?: Date | undefined;
  readonly to?: Date | undefined;
  readonly userId?: string | undefined;
  readonly page: number;
  readonly pageSize: number;
}

const LIST_COLUMNS = `
  s.request_id, s.tenant_id, s.user_id, s.team_id, s.instance_id, s.model_catalog_id,
  s.provider_id, s.application_id, s.app_kind, s.operation, s.streaming, s.provider,
  s.platform_model, s.upstream_model, s.model_name, s.status, s.stage, s.status_code,
  s.error_reason, s.error_message, s.request_snapshot, s.response_snapshot,
  s.stage_events, s.spans, s.prompt_tokens, s.completion_tokens, s.total_tokens,
  s.cached_tokens, s.implicit_cache_hit_tokens, s.explicit_cache_read_tokens,
  s.explicit_cache_create_5m_tokens, s.explicit_cache_create_1h_tokens, s.cost_cents,
  s.cost_currency, s.latency_ms, s.first_chunk_latency_ms, s.trace_id, s.caller_type,
  s.agent_id, s.agent_name, s.caller_name, s.caller_runtime, s.client_id, s.client_kind,
  s.client_label, s.client_app, s.client_version, s.client_detection, s.created_at,
  s.updated_at, s.completed_at, s.archived`;

// Older native traces stored the run ID in agent_id. Resolve it only against
// the sealed binding in the same tenant; an unresolved run is not an agent.
export const TRACE_AGENT_ID_SQL = `CASE WHEN t.caller_type='platform' AND NOT (t.request_snapshot ? 'runId')
  THEN (SELECT r.binding#>>'{agent,agentId}' FROM agent_runs r WHERE r.tenant_id=t.tenant_id AND r.id=t.agent_id)
  ELSE t.agent_id END`;
const UNION_SOURCE = `
  SELECT t.request_id, t.tenant_id, t.user_id, t.team_id, t.instance_id, t.model_catalog_id,
         t.provider_id, t.application_id, t.app_kind, t.operation, t.streaming, t.provider,
         t.platform_model, t.upstream_model, t.model_name, t.status, t.stage, t.status_code,
         t.error_reason, t.error_message, t.request_snapshot, t.response_snapshot,
         t.stage_events, t.spans, t.prompt_tokens, t.completion_tokens, t.total_tokens,
         t.cached_tokens, t.implicit_cache_hit_tokens, t.explicit_cache_read_tokens,
         t.explicit_cache_create_5m_tokens, t.explicit_cache_create_1h_tokens, t.cost_cents,
         t.cost_currency, t.latency_ms, t.first_chunk_latency_ms, t.trace_id, t.caller_type,
         ${TRACE_AGENT_ID_SQL} AS agent_id, t.agent_name, t.caller_name, t.caller_runtime, t.client_id, t.client_kind,
         t.client_label, t.client_app, t.client_version, t.client_detection, t.created_at,
         t.updated_at, t.completed_at, false AS archived
    FROM request_traces t
   WHERE t.tenant_id = $1
  UNION ALL
  SELECT l.request_id, l.tenant_id, l.user_id, NULL, NULL, l.model_catalog_id,
         NULL, NULL, 'gateway', 'chat.completions', false, NULL,
         NULL, NULL, NULL, l.status, 'archived', 0,
         NULL, NULL, '{}'::jsonb, '{}'::jsonb, '[]'::jsonb, '[]'::jsonb,
         l.prompt_tokens, l.completion_tokens, l.total_tokens,
         0, 0, 0, 0, 0, l.cost_cents,
         l.cost_currency, l.latency_ms, 0, NULL, 'unknown',
         NULL, '', NULL, NULL, NULL, '', '', '', NULL, '', l.created_at,
         l.archived_at, l.archived_at, true
    FROM trace_archive_ledger l
   WHERE l.tenant_id = $1`;

interface ListConditions {
  readonly where: string;
  readonly params: unknown[];
}

function listConditions(
  tenantId: string,
  query: TraceListQuery,
  baseParams: number
): ListConditions {
  const conditions: string[] = [];
  const params: unknown[] = [];
  let n = baseParams;
  const push = (value: unknown, clause: string) => {
    n += 1;
    params.push(value);
    conditions.push(clause.replaceAll('?', `$${n}`));
  };
  if (query.requestId) push(query.requestId, 's.request_id = ?');
  if (query.traceId) push(query.traceId, 's.trace_id = ?');
  if (query.status) push(query.status, 's.status = ?');
  if (query.callerType) push(query.callerType, 's.caller_type = ?');
  if (query.agentId) push(query.agentId, 's.agent_id = ?');
  if (query.model)
    push(
      query.model,
      '(s.model_catalog_id = ? OR (s.model_catalog_id IS NULL AND (s.platform_model = ? OR s.upstream_model = ?)))'
    );
  if (query.gatewayRevision)
    push(query.gatewayRevision, "s.request_snapshot#>>'{routeDecision,gatewayRevision}' = ?");
  if (query.gatewayInstance)
    push(query.gatewayInstance, "s.request_snapshot#>>'{routeDecision,gatewayInstance}' = ?");
  if (query.userId) push(query.userId, 's.user_id = ?');
  if (query.from) push(query.from.toISOString(), 's.created_at >= ?');
  if (query.to) push(query.to.toISOString(), 's.created_at < ?');
  if (query.search)
    push(
      `%${query.search}%`,
      '(s.trace_id ILIKE ? OR s.request_id ILIKE ? OR s.agent_name ILIKE ? OR s.agent_id ILIKE ? OR s.model_name ILIKE ? OR s.platform_model ILIKE ? OR s.upstream_model ILIKE ?)'
    );
  void tenantId;
  return { where: conditions.length > 0 ? ` WHERE ${conditions.join(' AND ')}` : '', params };
}

export interface TraceListPage {
  readonly data: Record<string, unknown>[];
  readonly pagination: { current: number; pageSize: number; total: number };
}

function toView(
  row: QueryResultRow & {
    archived: boolean;
    user_display_name?: string | null;
    email?: string | null;
  },
  payload?: Pick<TraceRow, 'request_snapshot' | 'response_snapshot' | 'stage_events' | 'spans'>
): Record<string, unknown> {
  const payloadRow = row as {
    request_snapshot?: unknown;
    response_snapshot?: unknown;
    stage_events?: unknown;
    spans?: unknown;
  };
  return {
    requestId: row.request_id,
    traceId: row.trace_id ?? undefined,
    tenantId: row.tenant_id,
    userId: row.user_id,
    userDisplayName: row.user_display_name ?? undefined,
    userEmail: row.email ?? undefined,
    teamId: row.team_id ?? undefined,
    instanceId: row.instance_id ?? undefined,
    modelCatalogId: row.model_catalog_id ?? undefined,
    providerId: row.provider_id ?? undefined,
    clientId: row.client_id ?? undefined,
    clientKind: row.client_kind,
    clientLabel: row.client_label,
    clientApp: row.client_app,
    clientVersion: row.client_version ?? undefined,
    clientDetection: row.client_detection,
    applicationId: row.application_id ?? undefined,
    appKind: row.app_kind,
    callerType: row.caller_type,
    agentId: row.agent_id ?? undefined,
    agentName: row.agent_name || undefined,
    callerName: row.caller_name ?? undefined,
    callerRuntime: row.caller_runtime ?? undefined,
    operation: row.operation,
    streaming: row.streaming,
    provider: row.provider ?? undefined,
    modelId: undefined,
    modelName: row.model_name ?? undefined,
    platformModel: row.platform_model ?? undefined,
    upstreamModel: row.upstream_model ?? undefined,
    status: row.status,
    stage: row.stage,
    statusCode: row.status_code,
    errorReason: row.error_reason ?? undefined,
    errorMessage: row.error_message ?? undefined,
    requestSnapshot:
      (payload?.request_snapshot as object | undefined) ??
      (payloadRow.request_snapshot as object | undefined) ??
      (row.archived ? {} : undefined),
    routeDecision:
      row.route_decision ??
      (payloadRow.request_snapshot as { routeDecision?: unknown } | null)?.routeDecision,
    responseSnapshot:
      (payload?.response_snapshot as object | undefined) ??
      (payloadRow.response_snapshot as object | undefined) ??
      (row.archived ? {} : undefined),
    stageEvents:
      (payload?.stage_events as unknown[] | undefined) ??
      (payloadRow.stage_events as unknown[] | undefined) ??
      (row.archived ? [] : undefined),
    spans:
      (payload?.spans as unknown[] | undefined) ??
      (payloadRow.spans as unknown[] | undefined) ??
      (row.archived ? [] : undefined),
    promptTokens: row.prompt_tokens,
    completionTokens: row.completion_tokens,
    totalTokens: row.total_tokens,
    cachedTokens: row.cached_tokens,
    implicitCacheHitTokens: row.implicit_cache_hit_tokens,
    explicitCacheReadTokens: row.explicit_cache_read_tokens,
    explicitCacheCreate5mTokens: row.explicit_cache_create_5m_tokens,
    explicitCacheCreate1hTokens: row.explicit_cache_create_1h_tokens,
    costCents: row.cost_cents,
    costCurrency: row.cost_currency,
    latencyMs: row.latency_ms,
    // Cold envelopes round-trip through JSON: dates arrive as ISO strings.
    createdAt: iso(row.created_at),
    updatedAt: iso(row.updated_at),
    completedAt: row.completed_at ? iso(row.completed_at) : undefined,
    archived: row.archived
  };
}

function iso(value: unknown): string {
  return value instanceof Date ? value.toISOString() : String(value);
}

export class PgTraceStore {
  constructor(private readonly pool: Pool) {}

  async insertTrace(row: TraceRow): Promise<void> {
    await this.pool.query(
      `INSERT INTO request_traces (
         request_id, tenant_id, user_id, team_id, instance_id, model_catalog_id, provider_id,
         application_id, app_kind, operation, streaming, provider, platform_model, upstream_model,
         model_name, status, stage, status_code, error_reason, error_message, request_snapshot,
         response_snapshot, stage_events, spans, prompt_tokens, completion_tokens, total_tokens,
         cached_tokens, implicit_cache_hit_tokens, explicit_cache_read_tokens,
         explicit_cache_create_5m_tokens, explicit_cache_create_1h_tokens, cost_cents,
         cost_currency, latency_ms, first_chunk_latency_ms, trace_id, caller_type, agent_id,
         agent_name, caller_name, caller_runtime, client_id, client_kind, client_label,
         client_app, client_version, client_detection, created_at, updated_at, completed_at
       ) VALUES (
         $1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,$20,$21,$22,$23,$24,
         $25,$26,$27,$28,$29,$30,$31,$32,$33,$34,$35,$36,$37,$38,$39,$40,$41,$42,$43,$44,$45,$46,
         $47,$48,$49,$50,$51
       ) ON CONFLICT (request_id) DO UPDATE SET
         status = EXCLUDED.status, stage = EXCLUDED.stage, status_code = EXCLUDED.status_code,
         error_reason = EXCLUDED.error_reason, error_message = EXCLUDED.error_message,
         request_snapshot = EXCLUDED.request_snapshot,
         response_snapshot = EXCLUDED.response_snapshot, stage_events = EXCLUDED.stage_events,
         spans = EXCLUDED.spans, prompt_tokens = EXCLUDED.prompt_tokens,
         completion_tokens = EXCLUDED.completion_tokens, total_tokens = EXCLUDED.total_tokens,
         cached_tokens = EXCLUDED.cached_tokens, latency_ms = EXCLUDED.latency_ms,
         first_chunk_latency_ms = EXCLUDED.first_chunk_latency_ms,
         cost_cents = EXCLUDED.cost_cents, updated_at = EXCLUDED.updated_at,
         completed_at = EXCLUDED.completed_at`,
      [
        row.request_id,
        row.tenant_id,
        row.user_id,
        row.team_id,
        row.instance_id,
        row.model_catalog_id,
        row.provider_id,
        row.application_id,
        row.app_kind,
        row.operation,
        row.streaming,
        row.provider,
        row.platform_model,
        row.upstream_model,
        row.model_name,
        row.status,
        row.stage,
        row.status_code,
        row.error_reason,
        row.error_message,
        JSON.stringify(row.request_snapshot ?? {}),
        JSON.stringify(row.response_snapshot ?? {}),
        JSON.stringify(row.stage_events ?? []),
        JSON.stringify(row.spans ?? []),
        row.prompt_tokens,
        row.completion_tokens,
        row.total_tokens,
        row.cached_tokens,
        row.implicit_cache_hit_tokens,
        row.explicit_cache_read_tokens,
        row.explicit_cache_create_5m_tokens,
        row.explicit_cache_create_1h_tokens,
        row.cost_cents,
        row.cost_currency,
        row.latency_ms,
        row.first_chunk_latency_ms,
        row.trace_id,
        row.caller_type,
        row.agent_id,
        row.agent_name,
        row.caller_name,
        row.caller_runtime,
        row.client_id,
        row.client_kind,
        row.client_label,
        row.client_app,
        row.client_version,
        row.client_detection,
        row.created_at,
        row.updated_at,
        row.completed_at
      ]
    );
  }

  async listTraces(tenantId: string, query: TraceListQuery): Promise<TraceListPage> {
    const { where, params } = listConditions(tenantId, query, 1);
    const total = await this.pool.query<{ count: string }>(
      `SELECT count(*)::text AS count FROM (${UNION_SOURCE}) s${where}`,
      [tenantId, ...params]
    );
    const rows = await this.pool.query<
      QueryResultRow & { archived: boolean; user_display_name: string | null; email: string | null }
    >(
      `SELECT ${LIST_COLUMNS}, u.display_name AS user_display_name, u.email
         FROM (${UNION_SOURCE}) s
         LEFT JOIN identity_users u ON u.id = s.user_id${where}
        ORDER BY s.created_at DESC, s.request_id
        LIMIT $${params.length + 2} OFFSET $${params.length + 3}`,
      [tenantId, ...params, query.pageSize, (query.page - 1) * query.pageSize]
    );
    return {
      data: rows.rows.map((row) => toView(row)),
      pagination: {
        current: query.page,
        pageSize: query.pageSize,
        total: Number(total.rows[0]!.count)
      }
    };
  }

  /** Hot row first; on a miss, the ledger points at the cold object whose
   *  bytes are verified against the recorded sha256 before returning. */
  async getTrace(
    store: ObjectStore,
    tenantId: string,
    requestId: string,
    userId?: string
  ): Promise<Record<string, unknown> | null> {
    const hot = await this.pool.query<
      TraceRow & { user_display_name: string | null; email: string | null }
    >(
      `SELECT t.*, ${TRACE_AGENT_ID_SQL} AS agent_id, u.display_name AS user_display_name, u.email
         FROM request_traces t LEFT JOIN identity_users u ON u.id = t.user_id
        WHERE t.tenant_id = $1 AND t.request_id = $2${userId ? ' AND t.user_id = $3' : ''}`,
      userId ? [tenantId, requestId, userId] : [tenantId, requestId]
    );
    if (hot.rows[0]) {
      const row = hot.rows[0];
      return toView({ ...row, archived: false }, row);
    }
    const ledger = await this.pool.query<{
      archive_key: string;
      sha256: string;
      bytes: number;
      user_display_name: string | null;
      email: string | null;
    }>(
      `SELECT l.archive_key, l.sha256, l.bytes, u.display_name AS user_display_name, u.email
         FROM trace_archive_ledger l LEFT JOIN identity_users u ON u.id = l.user_id
        WHERE l.tenant_id = $1 AND l.request_id = $2${userId ? ' AND l.user_id = $3' : ''}`,
      userId ? [tenantId, requestId, userId] : [tenantId, requestId]
    );
    const entry = ledger.rows[0];
    if (!entry) return null;
    const body = await readVerifiedTraceArchive(store, entry.archive_key, entry);
    const trace = await decodeTraceArchiveAsync<TraceRow>(body);
    const legacy = trace as TraceRow & { model_id?: string };
    return toView(
      {
        ...trace,
        archived: true,
        user_display_name: entry.user_display_name,
        email: entry.email,
        // Legacy envelopes preserved the gateway's model_id column verbatim.
        ...(legacy.model_id ? { model_id: legacy.model_id } : {})
      },
      trace
    );
  }

  async statistics(
    tenantId: string,
    range: { from: Date; to: Date },
    interval: 'hour' | 'day',
    filters: Partial<TraceListQuery> = {}
  ): Promise<Record<string, unknown>> {
    const bucket =
      interval === 'hour'
        ? `to_char(date_trunc('hour', s.created_at), 'YYYY-MM-DD"-HH24"')`
        : `to_char(date_trunc('day', s.created_at), 'YYYY-MM-DD')`;
    const conditions = listConditions(tenantId, { page: 1, pageSize: 1, ...filters, ...range }, 1);
    const params = [tenantId, ...conditions.params];
    const totals = await this.pool.query<{
      request_count: number;
      succeeded_count: number;
      failed_count: number;
      avg_latency_ms: number;
      avg_first_chunk_ms: number;
      total_tokens: string;
      cost_cents: string;
      cost_currency: string;
    }>(
      `SELECT count(*)::int AS request_count,
              count(*) FILTER (WHERE s.status = 'succeeded')::int AS succeeded_count,
              count(*) FILTER (WHERE s.status = 'failed')::int AS failed_count,
              coalesce(avg(s.latency_ms), 0)::float8 AS avg_latency_ms,
              coalesce(avg(s.first_chunk_latency_ms), 0)::float8 AS avg_first_chunk_ms,
              coalesce(sum(s.total_tokens), 0)::text AS total_tokens,
              coalesce(sum(s.cost_cents), 0)::text AS cost_cents,
              max(s.cost_currency) AS cost_currency
         FROM (${UNION_SOURCE}) s
        ${conditions.where}`,
      params
    );
    const trend = await this.pool.query<{
      bucket: string;
      request_count: number;
      succeeded_count: number;
      failed_count: number;
    }>(
      `SELECT ${bucket} AS bucket,
              count(*)::int AS request_count,
              count(*) FILTER (WHERE s.status = 'succeeded')::int AS succeeded_count,
              count(*) FILTER (WHERE s.status = 'failed')::int AS failed_count
         FROM (${UNION_SOURCE}) s
        ${conditions.where}
        GROUP BY 1 ORDER BY 1`,
      params
    );
    const byStatus = await this.pool.query<{ status: string; count: number }>(
      `SELECT s.status, count(*)::int AS count
         FROM (${UNION_SOURCE}) s
        ${conditions.where}
        GROUP BY s.status ORDER BY count DESC`,
      params
    );
    const t = totals.rows[0]!;
    return {
      totals: {
        requestCount: t.request_count,
        succeededCount: t.succeeded_count,
        failedCount: t.failed_count,
        successRate: t.request_count > 0 ? t.succeeded_count / t.request_count : 0,
        avgLatencyMs: Math.round(t.avg_latency_ms),
        avgFirstChunkLatencyMs: Math.round(t.avg_first_chunk_ms),
        totalTokens: Number(t.total_tokens),
        costCents: Number(t.cost_cents),
        costCurrency: t.cost_currency ?? 'CNY',
        // abnormal = failed requests (no separate legacy abnormal taxonomy).
        abnormalCount: t.failed_count
      },
      // The frontend contract (GatewayRequestTraceTrendPoint / ...StatusCount)
      // is camelCase; map here so charts render.
      trend: trend.rows.map((row) => ({
        bucket: row.bucket,
        requestCount: row.request_count,
        succeededCount: row.succeeded_count,
        failedCount: row.failed_count
      })),
      byStatus: byStatus.rows.map((row) => ({ status: row.status, count: row.count }))
    };
  }
}
