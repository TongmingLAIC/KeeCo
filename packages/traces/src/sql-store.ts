import { readVerifiedTraceArchive } from './archive-object.js';
import type { QueryResultRow } from 'pg';
import type { EngineValue, ObjectStore, StorageEngine } from '@keeco/storage';
import { decodeTraceArchiveAsync } from './codec.js';

/**
 * The 追踪板块 hot plane + cold-tier fallback reads. List/statistics UNION the
 * hot table with the archive ledger so archived traces stay visible; detail
 * falls back to object storage by the deterministic key convention when the
 * hot row is gone. The schema derives gateway_revision, gateway_instance,
 * listed_agent_id and created_hour from each row for every writer.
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

const HOT_COLUMNS = `t.request_id, t.tenant_id, t.user_id, t.team_id, t.instance_id, t.model_catalog_id,
         t.provider_id, t.application_id, t.app_kind, t.operation, t.streaming, t.provider,
         t.platform_model, t.upstream_model, t.model_name, t.status, t.stage, t.status_code,
         t.error_reason, t.error_message, t.request_snapshot, t.response_snapshot,
         t.stage_events, t.spans, t.prompt_tokens, t.completion_tokens, t.total_tokens,
         t.cached_tokens, t.implicit_cache_hit_tokens, t.explicit_cache_read_tokens,
         t.explicit_cache_create_5m_tokens, t.explicit_cache_create_1h_tokens, t.cost_cents,
         t.cost_currency, t.latency_ms, t.first_chunk_latency_ms, t.trace_id, t.caller_type,
         t.listed_agent_id AS agent_id, t.agent_name, t.caller_name, t.caller_runtime, t.client_id, t.client_kind,
         t.client_label, t.client_app, t.client_version, t.client_detection, t.created_at,
         t.updated_at, t.completed_at`;

const UNION_SOURCE = `
  SELECT ${HOT_COLUMNS}, false AS archived,
         t.gateway_revision, t.gateway_instance, t.created_hour
    FROM request_traces t
   WHERE t.tenant_id = ?
  UNION ALL
  SELECT l.request_id, l.tenant_id, l.user_id, NULL, NULL, l.model_catalog_id,
         NULL, NULL, 'gateway', 'chat.completions', false, NULL,
         NULL, NULL, NULL, l.status, 'archived', 0,
         NULL, NULL, '{}', '{}', '[]', '[]',
         l.prompt_tokens, l.completion_tokens, l.total_tokens,
         0, 0, 0, 0, 0, l.cost_cents,
         l.cost_currency, l.latency_ms, 0, NULL, 'unknown',
         NULL, '', NULL, NULL, NULL, '', '', '', NULL, '', l.created_at,
         l.archived_at, l.archived_at, true,
         NULL, NULL, l.created_hour
    FROM trace_archive_ledger l
   WHERE l.tenant_id = ?
     AND NOT EXISTS (
       SELECT 1 FROM request_traces t
        WHERE t.tenant_id = l.tenant_id AND t.request_id = l.request_id
     )`;

interface ListConditions {
  readonly where: string;
  readonly params: EngineValue[];
}

function listConditions(query: Partial<TraceListQuery>): ListConditions {
  const conditions: string[] = [];
  const params: EngineValue[] = [];
  const push = (value: string, clause: string) => {
    params.push(...Array.from(clause.matchAll(/\?/g), () => value));
    conditions.push(clause);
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
  if (query.gatewayRevision) push(query.gatewayRevision, 's.gateway_revision = ?');
  if (query.gatewayInstance) push(query.gatewayInstance, 's.gateway_instance = ?');
  if (query.userId) push(query.userId, 's.user_id = ?');
  if (query.from) push(query.from.toISOString(), 's.created_at >= ?');
  if (query.to) push(query.to.toISOString(), 's.created_at < ?');
  if (query.search)
    push(
      `%${query.search.replace(/[!%_]/g, '!$&')}%`,
      `(${[
        'trace_id',
        'request_id',
        'agent_name',
        'agent_id',
        'model_name',
        'platform_model',
        'upstream_model'
      ]
        .map((column) => `lower(s.${column}) LIKE lower(?) ESCAPE '!'`)
        .join(' OR ')})`
    );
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
    modelId: row.model_id ?? undefined,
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

const JSON_COLUMNS = ['request_snapshot', 'response_snapshot', 'stage_events', 'spans'] as const;

/** An engine row with its JSON and boolean columns read back into values. */
function stored(row: Record<string, EngineValue>): QueryResultRow & { archived: boolean } {
  const value: QueryResultRow = { ...row };
  for (const column of JSON_COLUMNS)
    if (typeof row[column] === 'string') value[column] = JSON.parse(row[column]);
  value['streaming'] = Boolean(row['streaming']);
  value['archived'] = Boolean(row['archived']);
  return value as QueryResultRow & { archived: boolean };
}

const TRACE_COLUMNS = [
  'request_id',
  'tenant_id',
  'user_id',
  'team_id',
  'instance_id',
  'model_catalog_id',
  'provider_id',
  'application_id',
  'app_kind',
  'operation',
  'streaming',
  'provider',
  'platform_model',
  'upstream_model',
  'model_name',
  'status',
  'stage',
  'status_code',
  'error_reason',
  'error_message',
  'request_snapshot',
  'response_snapshot',
  'stage_events',
  'spans',
  'prompt_tokens',
  'completion_tokens',
  'total_tokens',
  'cached_tokens',
  'implicit_cache_hit_tokens',
  'explicit_cache_read_tokens',
  'explicit_cache_create_5m_tokens',
  'explicit_cache_create_1h_tokens',
  'cost_cents',
  'cost_currency',
  'latency_ms',
  'first_chunk_latency_ms',
  'trace_id',
  'caller_type',
  'agent_id',
  'agent_name',
  'caller_name',
  'caller_runtime',
  'client_id',
  'client_kind',
  'client_label',
  'client_app',
  'client_version',
  'client_detection',
  'created_at',
  'updated_at',
  'completed_at'
] as const;

const UPSERTED_COLUMNS = [
  'status',
  'stage',
  'status_code',
  'error_reason',
  'error_message',
  'request_snapshot',
  'response_snapshot',
  'stage_events',
  'spans',
  'prompt_tokens',
  'completion_tokens',
  'total_tokens',
  'cached_tokens',
  'latency_ms',
  'first_chunk_latency_ms',
  'cost_cents',
  'updated_at',
  'completed_at'
] as const;

const INSERT_TRACE_SQL = `INSERT INTO request_traces (${TRACE_COLUMNS.join(', ')})
  VALUES (${TRACE_COLUMNS.map(() => '?').join(', ')})
  ON CONFLICT (request_id) DO UPDATE SET
  ${UPSERTED_COLUMNS.map((column) => `${column} = excluded.${column}`).join(', ')}
  WHERE request_traces.tenant_id = excluded.tenant_id
    AND request_traces.updated_at <= excluded.updated_at
    AND (request_traces.completed_at IS NULL OR excluded.completed_at IS NOT NULL)`;

function traceValue(row: TraceRow, column: (typeof TRACE_COLUMNS)[number]): EngineValue {
  switch (column) {
    case 'request_snapshot':
    case 'response_snapshot':
      return JSON.stringify(row[column] ?? {});
    case 'stage_events':
    case 'spans':
      return JSON.stringify(row[column] ?? []);
    case 'streaming':
      return row.streaming ? 1 : 0;
    case 'created_at':
    case 'updated_at':
    case 'completed_at': {
      const value = row[column];
      return value === null ? null : new Date(value).toISOString();
    }
    default:
      return row[column] as EngineValue;
  }
}

export class TraceStore {
  constructor(private readonly engine: StorageEngine) {}

  async insertTrace(row: TraceRow): Promise<void> {
    await this.engine.query(
      INSERT_TRACE_SQL,
      TRACE_COLUMNS.map((column) => traceValue(row, column))
    );
  }

  async listTraces(tenantId: string, query: TraceListQuery): Promise<TraceListPage> {
    const { where, params } = listConditions(query);
    const source = [tenantId, tenantId, ...params];
    const total = await this.engine.query(
      `SELECT count(*) AS count FROM (${UNION_SOURCE}) s${where}`,
      source
    );
    const rows = await this.engine.query(
      `SELECT ${LIST_COLUMNS}, u.display_name AS user_display_name, u.email
         FROM (${UNION_SOURCE}) s
         LEFT JOIN identity_users u ON u.id = s.user_id${where}
        ORDER BY s.created_at DESC, s.request_id
        LIMIT ? OFFSET ?`,
      [...source, query.pageSize, (query.page - 1) * query.pageSize]
    );
    return {
      data: rows.rows.map((row) => toView(stored(row))),
      pagination: {
        current: query.page,
        pageSize: query.pageSize,
        total: Number(total.rows[0]!['count'])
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
    const owner = userId ? ' AND t.user_id = ?' : '';
    const scope = userId ? [tenantId, requestId, userId] : [tenantId, requestId];
    const [hot] = (
      await this.engine.query(
        `SELECT ${HOT_COLUMNS}, u.display_name AS user_display_name, u.email
           FROM request_traces t LEFT JOIN identity_users u ON u.id = t.user_id
          WHERE t.tenant_id = ? AND t.request_id = ?${owner}`,
        scope
      )
    ).rows;
    if (hot) {
      const row = stored({ ...hot, archived: 0 });
      return toView(row, row as unknown as TraceRow);
    }
    const [entry] = (
      await this.engine.query(
        `SELECT l.archive_key, l.sha256, l.bytes, u.display_name AS user_display_name, u.email
           FROM trace_archive_ledger l LEFT JOIN identity_users u ON u.id = l.user_id
          WHERE l.tenant_id = ? AND l.request_id = ?${owner.replace('t.', 'l.')}`,
        scope
      )
    ).rows;
    if (!entry) return null;
    const body = await readVerifiedTraceArchive(store, String(entry['archive_key']), {
      sha256: String(entry['sha256']),
      bytes: Number(entry['bytes'])
    });
    const trace = await decodeTraceArchiveAsync<TraceRow>(body);
    const legacy = trace as TraceRow & { model_id?: string };
    return toView(
      {
        ...trace,
        archived: true,
        user_display_name: entry['user_display_name'] as string | null,
        email: entry['email'] as string | null,
        // Legacy envelopes preserved the gateway's model_id column verbatim.
        ...(legacy.model_id ? { model_id: legacy.model_id } : {})
      },
      trace
    );
  }

  /** Buckets are UTC days, or UTC hours as the instant each hour starts. */
  async statistics(
    tenantId: string,
    range: { from: Date; to: Date },
    interval: 'hour' | 'day',
    filters: Partial<TraceListQuery> = {}
  ): Promise<Record<string, unknown>> {
    const bucket = interval === 'hour' ? 's.created_hour' : 'substr(s.created_hour, 1, 10)';
    const conditions = listConditions({ ...filters, ...range });
    const params = [tenantId, tenantId, ...conditions.params];
    const outcome = `SUM(CASE WHEN s.status = 'succeeded' THEN 1 ELSE 0 END) AS succeeded_count,
              SUM(CASE WHEN s.status = 'failed' THEN 1 ELSE 0 END) AS failed_count`;
    const [t] = (
      await this.engine.query(
        `SELECT count(*) AS request_count, ${outcome},
              coalesce(avg(s.latency_ms), 0) AS avg_latency_ms,
              coalesce(avg(s.first_chunk_latency_ms), 0) AS avg_first_chunk_ms,
              coalesce(sum(s.total_tokens), 0) AS total_tokens,
              coalesce(sum(s.cost_cents), 0) AS cost_cents,
              max(s.cost_currency) AS cost_currency
         FROM (${UNION_SOURCE}) s
        ${conditions.where}`,
        params
      )
    ).rows;
    const trend = await this.engine.query(
      `SELECT ${bucket} AS bucket, count(*) AS request_count, ${outcome}
         FROM (${UNION_SOURCE}) s
        ${conditions.where}
        GROUP BY ${bucket} ORDER BY ${bucket}`,
      params
    );
    const byStatus = await this.engine.query(
      `SELECT s.status, count(*) AS count
         FROM (${UNION_SOURCE}) s
        ${conditions.where}
        GROUP BY s.status ORDER BY count(*) DESC`,
      params
    );
    const requestCount = Number(t!['request_count']);
    const succeededCount = Number(t!['succeeded_count'] ?? 0);
    const failedCount = Number(t!['failed_count'] ?? 0);
    return {
      totals: {
        requestCount,
        succeededCount,
        failedCount,
        successRate: requestCount > 0 ? succeededCount / requestCount : 0,
        avgLatencyMs: Math.round(Number(t!['avg_latency_ms'])),
        avgFirstChunkLatencyMs: Math.round(Number(t!['avg_first_chunk_ms'])),
        totalTokens: Number(t!['total_tokens']),
        costCents: Number(t!['cost_cents']),
        costCurrency: (t!['cost_currency'] as string | null) ?? 'CNY',
        // abnormal = failed requests (no separate legacy abnormal taxonomy).
        abnormalCount: failedCount
      },
      // The frontend contract (GatewayRequestTraceTrendPoint / ...StatusCount)
      // is camelCase; map here so charts render.
      trend: trend.rows.map((row) => ({
        bucket: interval === 'hour' ? `${String(row['bucket'])}:00:00.000Z` : String(row['bucket']),
        requestCount: Number(row['request_count']),
        succeededCount: Number(row['succeeded_count']),
        failedCount: Number(row['failed_count'])
      })),
      byStatus: byStatus.rows.map((row) => ({
        status: String(row['status']),
        count: Number(row['count'])
      }))
    };
  }
}
