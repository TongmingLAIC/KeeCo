import { defineTable, type EngineValue, type StorageTransaction } from '@keeco/storage/driver';
import { decimalToPicos, formatPicos } from './money.js';

const money = { type: 'decimal', precision: 38, scale: 12 } as const;
const count = { type: 'integer' } as const;
const dimension = { type: 'text' } as const;

/**
 * Model usage summed per UTC hour and per every dimension the statistics
 * group or filter by. A receipt's row is decided by its own columns and the
 * settled reservation of its request; every writer of either moves the
 * receipt's contribution in the same transaction (PostgreSQL triggers do it
 * for writers that leave `rollup_revision` unchanged).
 */
export const usageRollupsTable = defineTable({
  name: 'usage_rollups',
  columns: {
    id: { type: 'text', primaryKey: true },
    tenant_id: dimension,
    hour: dimension,
    subject_user_id: dimension,
    account_id: dimension,
    provider_id: dimension,
    model_catalog_id: dimension,
    model_id: dimension,
    agent_id: dimension,
    agent_name: dimension,
    status: dimension,
    operation: dimension,
    instance_id: dimension,
    application_id: dimension,
    team_id: dimension,
    currency: dimension,
    exempt: count,
    latency_bucket: count,
    request_count: count,
    prompt_tokens: count,
    completion_tokens: count,
    total_tokens: count,
    cached_tokens: count,
    implicit_cache_hit_tokens: count,
    explicit_cache_read_tokens: count,
    explicit_cache_create_tokens: count,
    unpriced_count: count,
    missing_usage_count: count,
    open_count: count,
    cost_amount: money,
    open_amount: money,
    reserved_cost: money,
    last_at: { type: 'timestamp', nullable: true }
  },
  indexes: [{ name: 'usage_rollups_tenant_hour_idx', columns: ['tenant_id', 'hour'] }]
});

export const ROLLUP_DIMENSIONS = [
  'tenant_id',
  'hour',
  'subject_user_id',
  'account_id',
  'provider_id',
  'model_catalog_id',
  'model_id',
  'agent_id',
  'agent_name',
  'status',
  'operation',
  'instance_id',
  'application_id',
  'team_id',
  'currency',
  'exempt',
  'latency_bucket'
] as const;
const COUNTS = [
  'request_count',
  'prompt_tokens',
  'completion_tokens',
  'total_tokens',
  'cached_tokens',
  'implicit_cache_hit_tokens',
  'explicit_cache_read_tokens',
  'explicit_cache_create_tokens',
  'unpriced_count',
  'missing_usage_count',
  'open_count'
] as const;
const AMOUNTS = ['cost_amount', 'open_amount', 'reserved_cost'] as const;

export type RollupDimension = (typeof ROLLUP_DIMENSIONS)[number];
export type RollupCount = (typeof COUNTS)[number];
export type RollupAmount = (typeof AMOUNTS)[number];

/** One rollup row, or one receipt's contribution to it; amounts are picos. */
export interface UsageRollupRow {
  readonly id: string;
  readonly dimensions: Record<Exclude<RollupDimension, 'exempt' | 'latency_bucket'>, string> & {
    exempt: number;
    latency_bucket: number;
  };
  readonly counts: Record<RollupCount, number>;
  readonly amounts: Record<RollupAmount, bigint>;
  readonly lastAt: string | null;
}

/**
 * Latency in at most 6% wide buckets: exact below 8 ms, then eight per
 * power of two. The PostgreSQL function `usage_rollup_latency_bucket` is the
 * same mapping.
 */
export function latencyBucket(ms: number | null): number {
  if (ms === null || !Number.isFinite(ms)) return -1;
  const value = Math.min(Math.max(Math.trunc(ms), 0), 0x7fffffff);
  if (value < 8) return value;
  const exponent = 31 - Math.clz32(value);
  return 8 + (exponent - 3) * 8 + ((value >> (exponent - 3)) - 8);
}

/** The midpoint of a latency bucket. */
export function latencyBucketValue(bucket: number): number {
  if (bucket < 8) return bucket;
  const exponent = 3 + Math.floor((bucket - 8) / 8);
  const width = 2 ** (exponent - 3);
  const low = (8 + ((bucket - 8) % 8)) * width;
  return low + (width - 1) / 2;
}

/** The receipt columns, with its settled reservation cost, that decide its contribution. */
export const USAGE_ROLLUP_SOURCE = `e.id,e.tenant_id,e.request_id,e.created_at,e.subject_user_id,e.account_id,e.provider_id,
  e.model_catalog_id,e.model_id,e.legacy_agent_id,e.legacy_agent_name,e.status,e.legacy_operation,
  e.legacy_instance_id,e.legacy_application_id,e.legacy_team_id,e.currency,e.legacy_quota_exempt,
  e.legacy_latency_ms,e.prompt_tokens,e.completion_tokens,e.total_tokens,e.protocol,e.usage_detail,
  e.legacy_cached_tokens,e.legacy_implicit_cache_hit_tokens,e.legacy_explicit_cache_read_tokens,
  e.legacy_explicit_cache_create_5m_tokens,e.legacy_explicit_cache_create_1h_tokens,e.error_code,
  e.legacy_has_usage,e.cost_decimal,CAST(e.cost_micros AS TEXT) AS cost_micros`;

const SETTLED_JOIN = `LEFT JOIN monthly_quota_reservations r ON r.tenant_id=e.tenant_id
  AND r.request_id=e.request_id AND r.state='settled'`;

/** Receipts with the settled reservation cost of their request as `reserved_cost`. */
export function usageRollupSourceSql(reservations: boolean): string {
  return reservations
    ? `SELECT ${USAGE_ROLLUP_SOURCE},r.actual_cost AS reserved_cost FROM usage_events e ${SETTLED_JOIN}`
    : `SELECT ${USAGE_ROLLUP_SOURCE},NULL AS reserved_cost FROM usage_events e`;
}

const zero = formatPicos(0n);
const text = (value: EngineValue | undefined): string | null =>
  value === null || value === undefined ? null : String(value);
const integer = (value: EngineValue | undefined): number | null =>
  value === null || value === undefined ? null : Number(value);
const flag = (value: EngineValue | undefined): boolean | null =>
  value === null || value === undefined ? null : Number(value) === 1;

function detailCount(detail: Record<string, unknown>, key: string): number | null {
  const value = detail[key];
  return value === null || value === undefined ? null : Number(value);
}

/** One receipt's contribution, from a row of `usageRollupSourceSql`. */
export function usageRollupContribution(row: Record<string, EngineValue>): UsageRollupRow {
  const detail = JSON.parse(text(row['usage_detail']) ?? '{}') as Record<string, unknown>;
  const anthropic = String(row['protocol']).startsWith('anthropic.');
  const generic = detailCount(detail, 'cacheReadTokens');
  const hasDetailCache = [
    'cacheReadTokens',
    'implicitCacheHitTokens',
    'explicitCacheReadTokens'
  ].some((key) => key in detail);
  const implicit = hasDetailCache
    ? (detailCount(detail, 'implicitCacheHitTokens') ?? (anthropic ? 0 : generic) ?? 0)
    : (integer(row['legacy_implicit_cache_hit_tokens']) ?? 0);
  const explicit = hasDetailCache
    ? (detailCount(detail, 'explicitCacheReadTokens') ?? (anthropic ? generic : 0) ?? 0)
    : (integer(row['legacy_explicit_cache_read_tokens']) ?? 0);
  const cached = hasDetailCache ? implicit + explicit : (integer(row['legacy_cached_tokens']) ?? 0);
  const created =
    detailCount(detail, 'cacheWriteTokens') ??
    (integer(row['legacy_explicit_cache_create_5m_tokens']) ?? 0) +
      (integer(row['legacy_explicit_cache_create_1h_tokens']) ?? 0);
  const micros = text(row['cost_micros']);
  const decimal = text(row['cost_decimal']);
  const amount =
    decimal !== null
      ? decimalToPicos(decimal)
      : micros !== null
        ? BigInt(micros) * 1_000_000n
        : null;
  const currency = text(row['currency']) ?? '';
  const unpriced = amount === null || currency.trim() === '';
  const reservedCost = text(row['reserved_cost']);
  const open = reservedCost === null && !unpriced;
  const createdAt = String(row['created_at']);
  const dimensions = {
    tenant_id: String(row['tenant_id']),
    hour: createdAt.slice(0, 13),
    subject_user_id: text(row['subject_user_id']) ?? '',
    account_id: text(row['account_id']) ?? '',
    provider_id: text(row['provider_id']) ?? '',
    model_catalog_id: text(row['model_catalog_id']) ?? '',
    model_id: String(row['model_id']),
    agent_id: text(row['legacy_agent_id']) ?? '',
    agent_name: text(row['legacy_agent_name']) ?? '',
    status: String(row['status']),
    operation: text(row['legacy_operation']) ?? '',
    instance_id: text(row['legacy_instance_id']) ?? '',
    application_id: text(row['legacy_application_id']) ?? '',
    team_id: text(row['legacy_team_id']) ?? '',
    currency,
    exempt: flag(row['legacy_quota_exempt']) ? 1 : 0,
    latency_bucket: latencyBucket(integer(row['legacy_latency_ms']))
  };
  return {
    id: rollupId(dimensions),
    dimensions,
    counts: {
      request_count: 1,
      prompt_tokens: Number(row['prompt_tokens']),
      completion_tokens: Number(row['completion_tokens']),
      total_tokens: Number(row['total_tokens']),
      cached_tokens: cached,
      implicit_cache_hit_tokens: implicit,
      explicit_cache_read_tokens: explicit,
      explicit_cache_create_tokens: created,
      unpriced_count: unpriced ? 1 : 0,
      missing_usage_count:
        row['error_code'] === 'usage_unavailable' || flag(row['legacy_has_usage']) === false
          ? 1
          : 0,
      open_count: open ? 1 : 0
    },
    amounts: {
      cost_amount: amount ?? 0n,
      open_amount: open ? amount! : 0n,
      reserved_cost: reservedCost === null ? 0n : decimalToPicos(reservedCost)
    },
    lastAt: createdAt
  };
}

/** The key PostgreSQL's `usage_rollup_row` spells as `concat_ws(chr(31), …)`. */
function rollupId(dimensions: UsageRollupRow['dimensions']): string {
  return ROLLUP_DIMENSIONS.map((name) => String(dimensions[name])).join('\u001f');
}

/** A stored rollup row. */
export function usageRollupRow(row: Record<string, EngineValue>): UsageRollupRow {
  const dimensions = Object.fromEntries(
    ROLLUP_DIMENSIONS.map((name) => [
      name,
      name === 'exempt' || name === 'latency_bucket' ? Number(row[name]) : String(row[name])
    ])
  ) as UsageRollupRow['dimensions'];
  return {
    id: String(row['id']),
    dimensions,
    counts: Object.fromEntries(COUNTS.map((name) => [name, Number(row[name])])) as Record<
      RollupCount,
      number
    >,
    amounts: Object.fromEntries(
      AMOUNTS.map((name) => [name, decimalToPicos(String(row[name]))])
    ) as Record<RollupAmount, bigint>,
    lastAt: text(row['last_at'])
  };
}

async function contributionOf(
  tx: StorageTransaction,
  tenantId: string,
  requestId: string,
  reservations: boolean
): Promise<UsageRollupRow | null> {
  const row = (
    await tx.query(`${usageRollupSourceSql(reservations)} WHERE e.tenant_id=? AND e.request_id=?`, [
      tenantId,
      requestId
    ])
  ).rows[0];
  return row ? usageRollupContribution(row) : null;
}

async function add(
  tx: StorageTransaction,
  row: UsageRollupRow,
  sign: 1 | -1,
  base?: UsageRollupRow
): Promise<void> {
  const dims = ROLLUP_DIMENSIONS.map((name) => row.dimensions[name]);
  await tx.query(
    `INSERT INTO usage_rollups (id,${ROLLUP_DIMENSIONS.join(',')},${COUNTS.join(',')},${AMOUNTS.join(',')})
     VALUES (?,${dims.map(() => '?').join(',')},${COUNTS.map(() => '0').join(',')},${AMOUNTS.map(() => '?').join(',')})
     ON CONFLICT (id) DO NOTHING`,
    [row.id, ...dims, ...AMOUNTS.map(() => formatPicos(0n))]
  );
  const delta = (name: RollupCount) => sign * (row.counts[name] - (base?.counts[name] ?? 0));
  const later = sign > 0 && row.lastAt !== null;
  // The first write takes the row: a concurrent writer of it waits for this commit.
  await tx.query(
    `UPDATE usage_rollups SET ${COUNTS.map((name) => `${name}=${name}+?`).join(',')}
       ${later ? ',last_at=CASE WHEN last_at IS NULL OR last_at<? THEN ? ELSE last_at END' : ''}
     WHERE id=?`,
    [...COUNTS.map(delta), ...(later ? [row.lastAt, row.lastAt] : []), row.id]
  );
  const amounts = AMOUNTS.map(
    (name) => BigInt(sign) * (row.amounts[name] - (base?.amounts[name] ?? 0n))
  );
  if (!amounts.every((value) => value === 0n)) {
    const stored = (
      await tx.query(`SELECT ${AMOUNTS.join(',')} FROM usage_rollups WHERE id=?`, [row.id])
    ).rows[0]!;
    await tx.query(
      `UPDATE usage_rollups SET ${AMOUNTS.map((name) => `${name}=?`).join(',')} WHERE id=?`,
      [
        ...AMOUNTS.map((name, index) =>
          formatPicos(decimalToPicos(String(stored[name])) + amounts[index]!)
        ),
        row.id
      ]
    );
  }
  if (sign > 0) return;
  // A rebuild sums before it writes, so it keeps no row a moved receipt emptied.
  // SQLite keeps a decimal as canonical text, so the zero is spelled the same way.
  await tx.query(
    `DELETE FROM usage_rollups WHERE id=? AND ${COUNTS.map((name) => `${name}=0`).join(' AND ')}
       AND ${AMOUNTS.map((name) => `${name}='${zero}'`).join(' AND ')}`,
    [row.id]
  );
}

/**
 * Runs `change`, a write of the receipt or of the reservation of
 * (`tenantId`, `requestId`), and moves the receipt's rollup contribution
 * with it. The receipt and reservation rows are written first, so a writer
 * of either waits; every statement of `change` that writes either row must
 * change its `rollup_revision`, or PostgreSQL's triggers move it again.
 */
export async function withUsageRollup<T>(
  tx: StorageTransaction,
  tenantId: string,
  requestId: string,
  reservations: boolean,
  change: () => Promise<T>
): Promise<T> {
  await tx.query(
    'UPDATE usage_events SET rollup_revision=coalesce(rollup_revision,0)+1 WHERE tenant_id=? AND request_id=?',
    [tenantId, requestId]
  );
  if (reservations)
    await tx.query(
      'UPDATE monthly_quota_reservations SET rollup_revision=rollup_revision+1 WHERE tenant_id=? AND request_id=?',
      [tenantId, requestId]
    );
  const before = await contributionOf(tx, tenantId, requestId, reservations);
  const result = await change();
  const after = await contributionOf(tx, tenantId, requestId, reservations);
  if (before && after && before.id === after.id) {
    if (
      COUNTS.some((name) => before.counts[name] !== after.counts[name]) ||
      AMOUNTS.some((name) => before.amounts[name] !== after.amounts[name])
    )
      await add(tx, after, 1, before);
  } else
    for (const [row, sign] of (
      [
        [before, -1],
        [after, 1]
      ] as const
    )
      .filter((entry): entry is [UsageRollupRow, -1 | 1] => entry[0] !== null)
      .sort((a, b) => (a[0].id < b[0].id ? -1 : 1)))
      await add(tx, row, sign);
  return result;
}

/** Rows a rebuild reads per statement. */
const PAGE = 1000;

/** Recomputes every rollup row from the receipts. */
export async function rebuildUsageRollups(
  tx: StorageTransaction,
  reservations: boolean
): Promise<void> {
  await tx.query('DELETE FROM usage_rollups');
  const rows = new Map<string, UsageRollupRow>();
  for (let after = ''; ;) {
    const page = (
      await tx.query(`${usageRollupSourceSql(reservations)} WHERE e.id>? ORDER BY e.id LIMIT ?`, [
        after,
        PAGE
      ])
    ).rows;
    for (const source of page) {
      const contribution = usageRollupContribution(source);
      rows.set(contribution.id, mergeUsageRollup(rows.get(contribution.id), contribution));
    }
    if (page.length < PAGE) break;
    after = String(page.at(-1)!['id']);
  }
  for (const row of rows.values()) await add(tx, row, 1);
}

/** The sum of two contributions to the same row. */
export function mergeUsageRollup(
  into: UsageRollupRow | undefined,
  row: UsageRollupRow
): UsageRollupRow {
  if (!into) return row;
  return {
    id: row.id,
    dimensions: row.dimensions,
    counts: Object.fromEntries(
      COUNTS.map((name) => [name, into.counts[name] + row.counts[name]])
    ) as Record<RollupCount, number>,
    amounts: Object.fromEntries(
      AMOUNTS.map((name) => [name, into.amounts[name] + row.amounts[name]])
    ) as Record<RollupAmount, bigint>,
    lastAt:
      into.lastAt === null || (row.lastAt !== null && row.lastAt > into.lastAt)
        ? row.lastAt
        : into.lastAt
  };
}
