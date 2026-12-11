import type {
  ModelUsageHistoryPage,
  ModelUsageHistoryQuery,
  ModelUsageHistoryRow
} from '@keeco/contracts/model-usage';
import { modelUsageFailureReasons } from '@keeco/contracts/model-usage';
import { formatPicos } from '@keeco/usage';
import { ORIGINAL_COST, MISSING_USAGE } from './usage-statistics-sql.js';

export type UsageHistorySubject = { userId: string } | { accountId: string };
type Cell = string | number | boolean | null;
type Query = (sql: string, params: (string | number)[]) => Promise<Record<string, Cell>[]>;

const postgres = {
  provider: "coalesce(nullif(e.provider_id,''),'')",
  model: "coalesce(nullif(e.model_catalog_id,''),e.model_id,'')",
  providerLabel: "coalesce(nullif(p.name,''),nullif(e.provider_id,''))",
  modelLabel:
    "coalesce(nullif(m.name->>'zh',''),nullif(m.name->>'en',''),nullif(e.model_id,''),e.model_catalog_id)",
  joins:
    'LEFT JOIN model_providers p ON p.id=e.provider_id AND p.tenant_id=e.tenant_id LEFT JOIN models m ON m.id=e.model_catalog_id AND m.tenant_id=e.tenant_id',
  user: 'e.subject_user_id',
  account: 'e.account_id',
  detail: `to_char(e.created_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS stamp,
    e.status, e.attempt_index AS attempt, ${MISSING_USAGE} AS missing,
    e.prompt_tokens AS input, e.completion_tokens AS output, e.total_tokens AS tokens,
    e.protocol, e.usage_detail->>'cacheReadTokens' AS cache_read,
    e.usage_detail->>'implicitCacheHitTokens' AS implicit_read,
    e.usage_detail->>'explicitCacheReadTokens' AS explicit_read,
    e.legacy_cached_tokens AS legacy_cached, e.legacy_implicit_cache_hit_tokens AS legacy_implicit,
    e.legacy_explicit_cache_read_tokens AS legacy_explicit,
    coalesce((e.usage_detail->>'cacheWriteTokens')::bigint, e.legacy_cache_creation_tokens,
      CASE WHEN e.legacy_explicit_cache_create_5m_tokens IS NOT NULL OR e.legacy_explicit_cache_create_1h_tokens IS NOT NULL
      THEN coalesce(e.legacy_explicit_cache_create_5m_tokens,0)::bigint + coalesce(e.legacy_explicit_cache_create_1h_tokens,0) END) AS cache_write,
    coalesce((e.usage_detail->>'reasoningTokens')::bigint,e.legacy_reasoning_tokens) AS reasoning,
    coalesce(nullif(t.status_code,0),e.legacy_status_code) AS http_status,
    coalesce(t.error_reason,e.legacy_error_reason,e.error_code) AS reason,
    coalesce(t.latency_ms,e.legacy_latency_ms) AS latency,
    ${ORIGINAL_COST}::text AS cost, NULL AS micros, e.currency AS currency,
    e.unit_usage AS unit_usage`
};
const sqlite = {
  provider: "coalesce(e.record->>'$.providerId','')",
  model: "coalesce(nullif(e.record->>'$.modelCatalogId',''),e.record->>'$.modelId','')",
  providerLabel: "coalesce(nullif(p.record->>'$.name',''),nullif(e.record->>'$.providerId',''))",
  modelLabel:
    "coalesce(nullif(m.record->>'$.name.zh',''),nullif(m.record->>'$.name.en',''),CASE WHEN json_type(m.record,'$.name')='text' THEN m.record->>'$.name' END,nullif(e.record->>'$.modelId',''),e.record->>'$.modelCatalogId')",
  joins:
    "LEFT JOIN model_catalog_entries p ON p.id=e.record->>'$.providerId' AND p.entity='provider' AND p.tenant_id=e.tenant_id LEFT JOIN model_catalog_entries m ON m.id=e.record->>'$.modelCatalogId' AND m.entity='model' AND m.tenant_id=e.tenant_id",
  user: "e.record->>'$.subjectUserId'",
  account: "e.record->>'$.accountId'",
  detail: `e.created_at AS stamp, e.record->>'$.status' AS status, e.record->>'$.attemptIndex' AS attempt,
    e.record->>'$.errorCode'='usage_unavailable' AS missing,
    e.record->>'$.usage.promptTokens' AS input, e.record->>'$.usage.completionTokens' AS output,
    e.record->>'$.usage.totalTokens' AS tokens, e.record->>'$.protocol' AS protocol,
    e.record->>'$.usage.cacheReadTokens' AS cache_read, e.record->>'$.usage.implicitCacheHitTokens' AS implicit_read,
    e.record->>'$.usage.explicitCacheReadTokens' AS explicit_read, e.record->>'$.usage.cacheWriteTokens' AS cache_write,
    e.record->>'$.usage.reasoningTokens' AS reasoning, e.record->>'$.costDecimal' AS cost,
    e.record->>'$.costMicros' AS micros, e.record->>'$.currency' AS currency,
    e.record->>'$.measurements' AS unit_usage`
};

export async function readModelUsageHistory(
  engine: 'postgresql' | 'sqlite',
  query: Query,
  tenantId: string,
  subject: UsageHistorySubject,
  filters: ModelUsageHistoryQuery
): Promise<ModelUsageHistoryPage> {
  const pg = engine === 'postgresql';
  const fields = pg ? postgres : sqlite;
  const params: (string | number)[] = [];
  const bind = (value: string | number) => {
    params.push(value);
    return (pg ? '$' : '?') + params.length;
  };
  const conditions = [`e.tenant_id=${bind(tenantId)}`];
  if ('userId' in subject) conditions.push(`${fields.user}=${bind(subject.userId)}`);
  else {
    const account = bind(subject.accountId);
    conditions.push(`(${fields.account}=${account} OR (${fields.account} IS NULL AND EXISTS (
      SELECT 1 FROM billing_account_subjects s WHERE s.tenant_id=e.tenant_id AND s.user_id=${fields.user} AND s.account_id=${account})))`);
  }
  const source = (detailJoin = '') =>
    `FROM usage_events e ${fields.joins} ${detailJoin} WHERE ${conditions.join(' AND ')}`;
  async function choices(id: string, label: string) {
    const rows = await query(
      `SELECT ${id} AS value, max(${label}) AS label ${source()} GROUP BY 1 ORDER BY 2,1`,
      params
    );
    return rows.map((row) => ({
      value: String(row.value),
      label: row.label == null ? null : String(row.label)
    }));
  }
  const providers = await choices(fields.provider, fields.providerLabel);
  if (filters.provider !== undefined)
    conditions.push(`${fields.provider}=${bind(filters.provider)}`);
  const models = await choices(fields.model, fields.modelLabel);
  if (filters.model !== undefined) conditions.push(`${fields.model}=${bind(filters.model)}`);
  if (filters.before && filters.beforeId)
    conditions.push(`(e.created_at,e.id)<(${bind(filters.before)},${bind(filters.beforeId)})`);

  // Local hosts may have receipts from before tracing was initialized.
  const hasLocalTraces =
    !pg &&
    (await query("SELECT 1 FROM sqlite_master WHERE type='table' AND name='data_model_traces'", []))
      .length > 0;
  const traceJoin = pg
    ? 'LEFT JOIN request_traces t ON t.request_id=e.request_id AND t.tenant_id=e.tenant_id AND t.user_id=e.subject_user_id'
    : hasLocalTraces
      ? "LEFT JOIN data_model_traces t ON t.request_id=e.request_id AND t.record->>'$.tenantId'=e.tenant_id AND t.record->>'$.userId'=e.record->>'$.subjectUserId'"
      : '';
  const traceFields = pg
    ? ''
    : hasLocalTraces
      ? ", t.record->>'$.statusCode' AS http_status, t.record->>'$.latencyMs' AS latency, coalesce(t.record->>'$.errorReason',e.record->>'$.errorCode') AS reason"
      : ", e.record->>'$.errorCode' AS reason";
  const records = await query(
    `SELECT e.id,${fields.detail},${fields.providerLabel} AS provider_label,${fields.modelLabel} AS model_label${traceFields}
    ${source(traceJoin)} ORDER BY e.created_at DESC,e.id DESC LIMIT 26`,
    params
  );
  const rows: ModelUsageHistoryRow[] = records.slice(0, 25).map((row) => {
    const count = (value: Cell | undefined) =>
      value == null || row.missing ? null : Number(value);
    const generic = count(row.cache_read);
    const anthropic = String(row.protocol).startsWith('anthropic.');
    const implicit = count(row.implicit_read) ?? (anthropic ? null : generic);
    const explicit = count(row.explicit_read) ?? (anthropic ? generic : null);
    const cached =
      nullableSum(implicit, explicit) ??
      count(row.legacy_cached) ??
      nullableSum(count(row.legacy_implicit), count(row.legacy_explicit));
    return {
      id: String(row.id),
      createdAt: String(row.stamp),
      providerLabel: row.provider_label == null ? null : String(row.provider_label),
      modelLabel: row.model_label == null ? null : String(row.model_label),
      status: callStatus(row.status),
      attemptIndex: row.attempt == null ? null : Number(row.attempt),
      latencyMs: row.latency == null ? null : Number(row.latency),
      httpStatus:
        Number(row.http_status) >= 100 && Number(row.http_status) <= 599
          ? Number(row.http_status)
          : null,
      failureReason: modelUsageFailureReasons.find((reason) => reason === row.reason) ?? null,
      promptTokens: count(row.input),
      completionTokens: count(row.output),
      totalTokens: count(row.tokens),
      cacheReadTokens: cached,
      cacheWriteTokens: count(row.cache_write),
      reasoningTokens: count(row.reasoning),
      characters: billedCharacters(row.unit_usage),
      costDecimal:
        row.cost != null
          ? String(row.cost)
          : row.micros == null
            ? null
            : formatPicos(BigInt(row.micros) * 1_000_000n),
      currency: row.currency == null ? null : String(row.currency).trim() || null
    };
  });
  const last = rows.at(-1);
  return {
    providers,
    models,
    rows,
    next:
      records.length > rows.length && last ? { before: last.createdAt, beforeId: last.id } : null
  };
}

function nullableSum(a: number | null, b: number | null) {
  return a === null && b === null ? null : (a ?? 0) + (b ?? 0);
}

/**
 * The characters a record was metered in. Speech synthesis has no tokens; its
 * count sits in the unit measurements, which arrive parsed or as JSON text
 * depending on the engine.
 */
function billedCharacters(value: Cell | undefined): number | null {
  if (value == null) return null;
  let measurements: unknown = value;
  if (typeof value === 'string') {
    try {
      measurements = JSON.parse(value);
    } catch {
      return null;
    }
  }
  if (!Array.isArray(measurements)) return null;
  const characters = measurements.find(
    (entry): entry is { unit: string; quantity: string | number } =>
      typeof entry === 'object' &&
      entry !== null &&
      (entry as { unit?: unknown }).unit === 'character' &&
      ['string', 'number'].includes(typeof (entry as { quantity?: unknown }).quantity)
  );
  if (!characters) return null;
  const quantity = Number(characters.quantity);
  return Number.isSafeInteger(quantity) && quantity >= 0 ? quantity : null;
}

function callStatus(value: Cell | undefined): ModelUsageHistoryRow['status'] {
  switch (value) {
    case 'succeeded':
    case 'failed':
    case 'cancelled':
    case 'truncated':
    case 'refused':
      return value;
    default:
      return null;
  }
}
