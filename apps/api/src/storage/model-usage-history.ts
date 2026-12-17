import type {
  ModelUsageHistoryPage,
  ModelUsageHistoryQuery,
  ModelUsageHistoryRow
} from '@keeco/contracts/model-usage';
import { modelUsageFailureReasons } from '@keeco/contracts/model-usage';
import {
  isoTimestampText,
  timestampText,
  type EngineValue,
  type StorageEngine
} from '@keeco/storage';
import { formatPicos } from '@keeco/usage';
import {
  usageLabelKey,
  type UsageLabelRef,
  type UsageStatisticsHost
} from './usage-statistics-store.js';

export type UsageHistorySubject = { userId: string } | { accountId: string };

const PAGE_SIZE = 25;
const PROVIDER = "coalesce(e.provider_id,'')";
const MODEL = "coalesce(nullif(e.model_catalog_id,''),e.model_id,'')";

const text = (value: EngineValue | undefined) =>
  value === null || value === undefined ? null : String(value);
const number = (value: unknown) => (value === null || value === undefined ? null : Number(value));

/** One subject's own model calls, newest first, with the provider and model choices it can filter by. */
export async function readModelUsageHistory(
  engine: Pick<StorageEngine, 'query'>,
  host: Pick<UsageStatisticsHost, 'labels' | 'traces'>,
  tenantId: string,
  subject: UsageHistorySubject,
  filters: ModelUsageHistoryQuery
): Promise<ModelUsageHistoryPage> {
  const conditions = ['e.tenant_id=?'];
  const params: EngineValue[] = [tenantId];
  if ('userId' in subject) {
    conditions.push('e.subject_user_id=?');
    params.push(subject.userId);
  } else {
    conditions.push(`(e.account_id=? OR (e.account_id IS NULL AND EXISTS (
      SELECT 1 FROM billing_account_subjects s WHERE s.tenant_id=e.tenant_id
        AND s.user_id=e.subject_user_id AND s.account_id=?)))`);
    params.push(subject.accountId, subject.accountId);
  }
  const choices = await subjectChoices(engine, tenantId, subject);
  const labels = await host.labels(
    engine,
    choices.flatMap((choice) => [
      ...(choice.provider
        ? [{ kind: 'provider', tenantId, id: choice.provider } as UsageLabelRef]
        : []),
      ...(choice.catalog ? [{ kind: 'model', tenantId, id: choice.catalog } as UsageLabelRef] : [])
    ])
  );
  const providerLabel = (provider: string) =>
    labels.get(usageLabelKey({ kind: 'provider', tenantId, id: provider })) || provider || null;
  const modelLabel = (catalog: string, model: string) =>
    (catalog && labels.get(usageLabelKey({ kind: 'model', tenantId, id: catalog }))) ||
    model ||
    catalog ||
    null;
  const providers = options(
    choices.map((choice) => [choice.provider, providerLabel(choice.provider)])
  );
  if (filters.provider !== undefined) {
    conditions.push(`${PROVIDER}=?`);
    params.push(filters.provider);
  }
  const models = options(
    choices
      .filter((choice) => filters.provider === undefined || choice.provider === filters.provider)
      .map((choice) => [choice.catalog || choice.model, modelLabel(choice.catalog, choice.model)])
  );
  if (filters.model !== undefined) {
    conditions.push(`${MODEL}=?`);
    params.push(filters.model);
  }
  if (filters.before && filters.beforeId) {
    conditions.push('(e.created_at<? OR (e.created_at=? AND e.id<?))');
    params.push(filters.before, filters.before, filters.beforeId);
  }
  const records = (
    await engine.query(
      `SELECT e.id,e.request_id,e.subject_user_id,e.created_at,e.status,e.attempt_index,e.error_code,
         e.legacy_has_usage,e.prompt_tokens,e.completion_tokens,e.total_tokens,e.protocol,e.usage_detail,
         e.legacy_cached_tokens,e.legacy_implicit_cache_hit_tokens,e.legacy_explicit_cache_read_tokens,
         e.legacy_cache_creation_tokens,e.legacy_explicit_cache_create_5m_tokens,
         e.legacy_explicit_cache_create_1h_tokens,e.legacy_reasoning_tokens,e.legacy_status_code,
         e.legacy_error_reason,e.legacy_latency_ms,e.cost_decimal,CAST(e.cost_micros AS TEXT) AS cost_micros,
         e.currency,e.unit_usage,e.provider_id,e.model_catalog_id,e.model_id,
         ${timestampText('e.created_at')} AS created_text
       FROM usage_events e WHERE ${conditions.join(' AND ')}
       ORDER BY e.created_at DESC,e.id DESC LIMIT ?`,
      [...params, PAGE_SIZE + 1]
    )
  ).rows;
  const page = records.slice(0, PAGE_SIZE);
  const traces = await host.traces(
    engine,
    tenantId,
    page.map((row) => ({
      requestId: String(row['request_id']),
      userId: text(row['subject_user_id'])
    }))
  );
  const rows: ModelUsageHistoryRow[] = page.map((row) => {
    const missing =
      row['error_code'] === 'usage_unavailable' ||
      (row['legacy_has_usage'] !== null && Number(row['legacy_has_usage']) === 0);
    const count = (value: unknown) =>
      value === null || value === undefined || missing ? null : Number(value);
    const detail = JSON.parse(text(row['usage_detail']) ?? '{}') as Record<string, unknown>;
    const generic = count(detail['cacheReadTokens']);
    const anthropic = String(row['protocol']).startsWith('anthropic.');
    const implicit = count(detail['implicitCacheHitTokens']) ?? (anthropic ? null : generic);
    const explicit = count(detail['explicitCacheReadTokens']) ?? (anthropic ? generic : null);
    const cached =
      nullableSum(implicit, explicit) ??
      count(row['legacy_cached_tokens']) ??
      nullableSum(
        count(row['legacy_implicit_cache_hit_tokens']),
        count(row['legacy_explicit_cache_read_tokens'])
      );
    const split = [
      row['legacy_explicit_cache_create_5m_tokens'],
      row['legacy_explicit_cache_create_1h_tokens']
    ];
    const cacheWrite =
      number(detail['cacheWriteTokens']) ??
      number(row['legacy_cache_creation_tokens']) ??
      (split.some((value) => value !== null)
        ? split.reduce<number>((sum, value) => sum + (number(value) ?? 0), 0)
        : null);
    const trace = traces.get(String(row['request_id']));
    const httpStatus = (trace?.statusCode || null) ?? number(row['legacy_status_code']);
    const reason =
      trace?.errorReason ?? text(row['legacy_error_reason']) ?? text(row['error_code']);
    const micros = text(row['cost_micros']);
    const provider = text(row['provider_id']) ?? '';
    return {
      id: String(row['id']),
      createdAt: String(row['created_at']),
      providerLabel: providerLabel(provider),
      modelLabel: modelLabel(text(row['model_catalog_id']) ?? '', String(row['model_id'])),
      status: callStatus(row['status']),
      attemptIndex: number(row['attempt_index']),
      latencyMs: trace?.latencyMs ?? number(row['legacy_latency_ms']),
      httpStatus: httpStatus !== null && httpStatus >= 100 && httpStatus <= 599 ? httpStatus : null,
      failureReason: modelUsageFailureReasons.find((known) => known === reason) ?? null,
      promptTokens: count(row['prompt_tokens']),
      completionTokens: count(row['completion_tokens']),
      totalTokens: count(row['total_tokens']),
      cacheReadTokens: cached,
      cacheWriteTokens: missing ? null : cacheWrite,
      reasoningTokens: count(detail['reasoningTokens'] ?? row['legacy_reasoning_tokens']),
      characters: billedCharacters(row['unit_usage']),
      costDecimal:
        text(row['cost_decimal']) ??
        (micros === null ? null : formatPicos(BigInt(micros) * 1_000_000n)),
      currency: text(row['currency'])?.trim() || null
    };
  });
  const last = page.at(-1);
  return {
    providers,
    models,
    rows,
    // The cursor keeps the stored microseconds; a Date would round them and skip tied rows.
    next:
      records.length > rows.length && last
        ? {
            before: isoTimestampText(text(last['created_text']) ?? ''),
            beforeId: String(last['id'])
          }
        : null
  };
}

/** The distinct providers and models of the subject's receipts, from the usage rollup. */
async function subjectChoices(
  engine: Pick<StorageEngine, 'query'>,
  tenantId: string,
  subject: UsageHistorySubject
) {
  const filter =
    'userId' in subject
      ? { sql: 'subject_user_id=?', params: [subject.userId] }
      : {
          sql: `(account_id=? OR (account_id='' AND subject_user_id IN (
            SELECT s.user_id FROM billing_account_subjects s WHERE s.tenant_id=? AND s.account_id=?)))`,
          params: [subject.accountId, tenantId, subject.accountId]
        };
  return (
    await engine.query(
      `SELECT DISTINCT provider_id,model_catalog_id,model_id FROM usage_rollups
        WHERE tenant_id=? AND ${filter.sql}`,
      [tenantId, ...filter.params]
    )
  ).rows.map((row) => ({
    provider: String(row['provider_id']),
    catalog: String(row['model_catalog_id']),
    model: String(row['model_id'])
  }));
}

/** Distinct values, each with its greatest label, ordered by label then value. */
function options(entries: [string, string | null][]) {
  const labels = new Map<string, string | null>();
  for (const [value, label] of entries) {
    const known = labels.get(value);
    if (!labels.has(value) || (label !== null && (known === null || label > known!)))
      labels.set(value, label);
  }
  return [...labels]
    .map(([value, label]) => ({ value, label }))
    .sort(
      (a, b) =>
        (a.label === b.label
          ? 0
          : a.label === null
            ? 1
            : b.label === null
              ? -1
              : a.label < b.label
                ? -1
                : 1) || (a.value < b.value ? -1 : a.value > b.value ? 1 : 0)
    );
}

function nullableSum(a: number | null, b: number | null) {
  return a === null && b === null ? null : (a ?? 0) + (b ?? 0);
}

/**
 * The characters a record was metered in. Speech synthesis has no tokens; its
 * count sits in the unit measurements, which arrive parsed or as JSON text
 * depending on the engine.
 */
function billedCharacters(value: EngineValue | undefined): number | null {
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

function callStatus(value: EngineValue | undefined): ModelUsageHistoryRow['status'] {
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
