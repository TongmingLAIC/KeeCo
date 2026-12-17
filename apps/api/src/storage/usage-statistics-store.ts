import type { ModelUsageHistoryPage, ModelUsageHistoryQuery } from '@keeco/contracts/model-usage';
import type { StorageEngine, StorageTransaction } from '@keeco/storage';
import {
  decimalToPicos,
  formatPicos,
  latencyBucketValue,
  mergeUsageRollup,
  usageRollupContribution,
  usageRollupRow,
  usageRollupSourceSql,
  type UsageRollupRow
} from '@keeco/usage';
import { readModelUsageHistory, type UsageHistorySubject } from './model-usage-history.js';
import type { CurrencyRow, TotalsRow } from '../usage-statistics-projection.js';
import { tenantSummary } from '../tenant-summary-projection.js';
import type { TenantSummaryReader } from './tenant-store.js';

type UsageReader = Pick<StorageEngine, 'query'>;
type MemberQuotaRequest = { tenantId: string; userId: string; period: string };

export type UsageDimension =
  | 'tenant'
  | 'provider'
  | 'model'
  | 'user'
  | 'agent'
  | 'status'
  | 'operation'
  | 'instance'
  | 'application'
  | 'team'
  | 'api_key';
export interface UsageStatisticsFilter {
  tenantId: string | null;
  from: string;
  to: string;
  accountId?: string;
  userId?: string;
  teamId?: string;
}
export type UsageGroup = TotalsRow & { id: string; label: string; currency?: string | null };
export interface UsageStatisticsData {
  memberQuota?: unknown;
  totals: CurrencyRow[];
  currencies: Partial<Record<UsageDimension, UsageGroup[]>>;
  breakdowns: Partial<Record<UsageDimension, UsageGroup[]>>;
  trend: (TotalsRow & {
    bucket: string;
    success_count: number;
    failure_count: number;
    active_user_count: number;
    latency_p50_ms: number | null;
    latency_p95_ms: number | null;
  })[];
  trendCurrencies: (CurrencyRow & { id: string; label: string })[];
  activeUsers: number;
  tenantActiveUsers: Map<string, number>;
  evidence: {
    last: Date | null;
    successful: Date | null;
    missing_usage: number;
    unpriced: number;
    unconverted: number;
  };
  delivery: { pending: number; failed: number; oldest: Date | null };
}
export interface UsageStatisticsSnapshot {
  history(
    tenantId: string,
    subject: UsageHistorySubject,
    filters: ModelUsageHistoryQuery
  ): Promise<ModelUsageHistoryPage>;
  cycleDay(tenantId: string): Promise<number | null>;
  selfFilter(
    tenantId: string,
    userId: string
  ): Promise<{ accountId: string } | { userId: string } | null>;
  read(
    filter: UsageStatisticsFilter,
    sections: Set<string>,
    interval: string,
    platform: boolean,
    member?: MemberQuotaRequest
  ): Promise<UsageStatisticsData>;
}
export interface UsageStatisticsStore {
  snapshot<T>(
    work: (view: UsageStatisticsSnapshot) => Promise<T>,
    tenantId?: string | null
  ): Promise<T>;
}

export interface UsageLabelRef {
  readonly kind: 'model' | 'provider';
  readonly tenantId: string;
  readonly id: string;
}
/** Display names of catalog models and providers; a ref without one is absent. */
export type UsageLabels = (refs: readonly UsageLabelRef[]) => Promise<Map<string, string>>;
export const usageLabelKey = (ref: UsageLabelRef) =>
  `${ref.kind}\u001f${ref.tenantId}\u001f${ref.id}`;

export interface UsageTraceDetail {
  readonly statusCode: number | null;
  readonly latencyMs: number | null;
  readonly errorReason: string | null;
}

/** What differs between hosts: identities, catalog names, traces and the member budget. */
export interface UsageStatisticsHost {
  readonly labels: UsageLabels;
  selfFilter(
    tenantId: string,
    userId: string
  ): Promise<{ accountId: string } | { userId: string } | null>;
  memberQuota(tx: StorageTransaction, member: MemberQuotaRequest): Promise<unknown>;
  /** Traces of the tenant's requests, matched on the request and its subject. */
  traces(
    tenantId: string,
    requests: readonly { requestId: string; userId: string | null }[]
  ): Promise<Map<string, UsageTraceDetail>>;
}

const PAGE = 1000;
const HOUR = 3_600_000;
const SHANGHAI = 8 * HOUR;
const PICO = 1_000_000_000_000n;

/** Shanghai local time of a rollup hour, as ISO text. */
const localTime = (hour: string) =>
  new Date(Date.parse(`${hour}:00:00.000Z`) + SHANGHAI).toISOString();
const hourOf = (instant: number) => new Date(instant).toISOString().slice(0, 13);

/** Every receipt of [from, to): whole hours from the rollup, the partial hours at the ends from the receipts. */
export async function usageRollupRows(
  engine: UsageReader,
  scope: { tenantIds: readonly string[] | null; from: string; to: string; subjectUserId?: string }
): Promise<UsageRollupRow[]> {
  const from = Date.parse(scope.from);
  const to = Date.parse(scope.to);
  const rows = new Map<string, UsageRollupRow>();
  if (!(from < to)) return [];
  const first = Math.ceil(from / HOUR) * HOUR;
  const last = Math.floor(to / HOUR) * HOUR;
  const tenants = scope.tenantIds;
  const tenantSql = (column: string) =>
    tenants === null ? '1=1' : `${column} IN (${tenants.map(() => '?').join(',')})`;
  const subject = scope.subjectUserId ?? null;
  const edges: [number, number][] =
    first < last
      ? [
          [from, first],
          [last, to]
        ]
      : [[from, to]];
  if (first < last)
    for (let after = ''; ;) {
      const page = (
        await engine.query(
          `SELECT * FROM usage_rollups WHERE ${tenantSql('tenant_id')} AND hour>=? AND hour<? AND request_count>0
             AND (CAST(? AS TEXT) IS NULL OR subject_user_id=?) AND id>? ORDER BY id LIMIT ?`,
          [...(tenants ?? []), hourOf(first), hourOf(last), subject, subject, after, PAGE]
        )
      ).rows;
      for (const row of page) rows.set(String(row['id']), usageRollupRow(row));
      if (page.length < PAGE) break;
      after = String(page.at(-1)!['id']);
    }
  for (const [start, end] of edges) {
    if (!(start < end)) continue;
    for (let after = ''; ;) {
      const page = (
        await engine.query(
          `${usageRollupSourceSql(true)} WHERE ${tenantSql('e.tenant_id')} AND e.created_at>=? AND e.created_at<?
             AND (CAST(? AS TEXT) IS NULL OR e.subject_user_id=?) AND e.id>? ORDER BY e.id LIMIT ?`,
          [
            ...(tenants ?? []),
            new Date(start).toISOString(),
            new Date(end).toISOString(),
            subject,
            subject,
            after,
            PAGE
          ]
        )
      ).rows;
      for (const source of page) {
        const contribution = usageRollupContribution(source);
        rows.set(contribution.id, mergeUsageRollup(rows.get(contribution.id), contribution));
      }
      if (page.length < PAGE) break;
      after = String(page.at(-1)!['id']);
    }
  }
  return [...rows.values()];
}

type Rate = { date: string; rate: bigint };
/** CNY conversion as the reservation ledger does it: the latest rate on or before the day, else the earliest. */
async function currencyRates(engine: UsageReader) {
  const rates = new Map<string, Rate[]>();
  for (const row of (
    await engine.query(
      "SELECT base_currency,rate_date,rate FROM billing_currency_rates WHERE quote_currency='CNY' ORDER BY rate_date"
    )
  ).rows) {
    const list = rates.get(String(row['base_currency'])) ?? [];
    list.push({ date: String(row['rate_date']), rate: decimalToPicos(String(row['rate'])) });
    rates.set(String(row['base_currency']), list);
  }
  const cache = new Map<string, bigint | null>();
  return (currency: string, hour: string): bigint | null => {
    if (currency.trim().toUpperCase() === 'CNY') return PICO;
    const key = `${currency}\u001f${hour.slice(0, 10)}`;
    if (cache.has(key)) return cache.get(key)!;
    const day = localTime(hour).slice(0, 10);
    const list = rates.get(currency.toUpperCase()) ?? [];
    const rate = (list.filter((entry) => entry.date <= day).at(-1) ?? list[0])?.rate ?? null;
    cache.set(key, rate);
    return rate;
  };
}

/** Exact sums; `settled` is in 1e-24 units until it is rounded to 12 places once per group. */
interface Sum {
  request_count: number;
  prompt_tokens: number;
  completion_tokens: number;
  total_tokens: number;
  cached_tokens: number;
  implicit_cache_hit_tokens: number;
  explicit_cache_read_tokens: number;
  explicit_cache_create_tokens: number;
  unpriced_count: number;
  missing_usage_count: number;
  unconverted_count: number;
  cost: bigint;
  settled: bigint;
}
const TOKENS = [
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
  'unconverted_count'
] as const;
const emptySum = (): Sum => ({
  request_count: 0,
  prompt_tokens: 0,
  completion_tokens: 0,
  total_tokens: 0,
  cached_tokens: 0,
  implicit_cache_hit_tokens: 0,
  explicit_cache_read_tokens: 0,
  explicit_cache_create_tokens: 0,
  unpriced_count: 0,
  missing_usage_count: 0,
  unconverted_count: 0,
  cost: 0n,
  settled: 0n
});
function addSum(into: Sum, from: Sum) {
  for (const field of TOKENS) into[field] += from[field];
  into.cost += from.cost;
  into.settled += from.settled;
}
function rowSum(row: UsageRollupRow, rate: (currency: string, hour: string) => bigint | null): Sum {
  const counts = row.counts;
  const converted = counts.open_count ? rate(row.dimensions.currency, row.dimensions.hour) : null;
  return {
    request_count: counts.request_count,
    prompt_tokens: counts.prompt_tokens,
    completion_tokens: counts.completion_tokens,
    total_tokens: counts.total_tokens,
    cached_tokens: counts.cached_tokens,
    implicit_cache_hit_tokens: counts.implicit_cache_hit_tokens,
    explicit_cache_read_tokens: counts.explicit_cache_read_tokens,
    explicit_cache_create_tokens: counts.explicit_cache_create_tokens,
    unpriced_count: counts.unpriced_count,
    missing_usage_count: counts.missing_usage_count,
    unconverted_count: counts.open_count && converted === null ? counts.open_count : 0,
    cost: row.amounts.cost_amount,
    settled:
      row.amounts.reserved_cost * PICO +
      (converted === null ? 0n : row.amounts.open_amount * converted)
  };
}
const roundSettled = (settled: bigint) =>
  (settled < 0n ? settled - PICO / 2n : settled + PICO / 2n) / PICO;
function totals(sum: Sum): TotalsRow {
  return {
    request_count: sum.request_count,
    prompt_tokens: sum.prompt_tokens,
    completion_tokens: sum.completion_tokens,
    total_tokens: sum.total_tokens,
    cached_tokens: sum.cached_tokens,
    implicit_cache_hit_tokens: sum.implicit_cache_hit_tokens,
    explicit_cache_read_tokens: sum.explicit_cache_read_tokens,
    explicit_cache_create_tokens: sum.explicit_cache_create_tokens,
    cost_decimal: formatPicos(sum.cost),
    settled_cost: formatPicos(roundSettled(sum.settled)),
    unconverted_count: sum.unconverted_count,
    unpriced_count: sum.unpriced_count,
    missing_usage_count: sum.missing_usage_count
  };
}
function addTotals(into: TotalsRow, row: TotalsRow) {
  for (const field of TOKENS) into[field] += row[field];
  into.cost_decimal = formatPicos(
    decimalToPicos(into.cost_decimal) + decimalToPicos(row.cost_decimal)
  );
  into.settled_cost = formatPicos(
    decimalToPicos(into.settled_cost) + decimalToPicos(row.settled_cost)
  );
}

/** Groups of rows keyed by `key`; each keeps the greatest label of its rows. */
class Groups<K> {
  private readonly entries = new Map<string, { key: K; label: string | null; sum: Sum }>();
  add(key: K, label: string | null, sum: Sum) {
    const identity = JSON.stringify(key);
    const entry = this.entries.get(identity) ?? { key, label: null, sum: emptySum() };
    if (label !== null && (entry.label === null || label > entry.label)) entry.label = label;
    addSum(entry.sum, sum);
    this.entries.set(identity, entry);
  }
  values() {
    return [...this.entries.values()];
  }
}

async function namesOf(
  engine: StorageEngine,
  table: 'identity_users' | 'identity_tenants',
  column: 'display_name' | 'name',
  ids: Iterable<string>
): Promise<Map<string, string>> {
  const names = new Map<string, string>();
  const list = [...new Set(ids)];
  for (let index = 0; index < list.length; index += 500) {
    const chunk = list.slice(index, index + 500);
    for (const row of (
      await engine.query(
        `SELECT id,${column} AS name FROM ${table} WHERE id IN (${chunk.map(() => '?').join(',')})`,
        chunk
      )
    ).rows)
      if (row['name'] !== null) names.set(String(row['id']), String(row['name']));
  }
  return names;
}

/** The members of a tenant's team and of every live team below it. */
async function teamUsers(engine: UsageReader, tenantId: string | null, teamId: string) {
  const teams = (
    await engine.query('SELECT id,parent_team_id FROM teams WHERE tenant_id=? AND NOT deleted', [
      tenantId
    ])
  ).rows;
  const ids = new Set(teams.some((team) => team['id'] === teamId) ? [teamId] : []);
  for (let changed = true; changed;) {
    changed = false;
    for (const team of teams)
      if (ids.has(String(team['parent_team_id'])) && !ids.has(String(team['id']))) {
        ids.add(String(team['id']));
        changed = true;
      }
  }
  const users = new Set<string>();
  const list = [...ids];
  for (let index = 0; index < list.length; index += 500) {
    const chunk = list.slice(index, index + 500);
    for (const member of (
      await engine.query(
        `SELECT user_id FROM team_members WHERE team_id IN (${chunk.map(() => '?').join(',')})`,
        chunk
      )
    ).rows)
      users.add(String(member['user_id']));
  }
  return users;
}

/** Whether a receipt of (tenant, account, subject) is in the filter's population. */
async function populationOf(engine: UsageReader, filter: UsageStatisticsFilter) {
  const billed = new Set<string>();
  if (filter.accountId)
    for (const row of (
      await engine.query(
        'SELECT tenant_id,user_id FROM billing_account_subjects WHERE account_id=?',
        [filter.accountId]
      )
    ).rows)
      billed.add(`${row['tenant_id']}\u001f${row['user_id']}`);
  const team = filter.teamId ? await teamUsers(engine, filter.tenantId, filter.teamId) : null;
  return (tenantId: string, accountId: string, subjectUserId: string) =>
    (!filter.accountId ||
      accountId === filter.accountId ||
      (accountId === '' && billed.has(`${tenantId}\u001f${subjectUserId}`))) &&
    (!!filter.accountId || !filter.userId || subjectUserId === filter.userId) &&
    (!team || team.has(subjectUserId));
}

/** `percentile_cont` over the latency histogram's bucket midpoints. */
function percentile(histogram: Map<number, number>, fraction: number): number | null {
  const buckets = [...histogram].filter(([, n]) => n > 0).sort((a, b) => a[0] - b[0]);
  const total = buckets.reduce((sum, [, n]) => sum + n, 0);
  if (!total) return null;
  const position = fraction * (total - 1);
  const at = (rank: number) => {
    let seen = 0;
    for (const [bucket, n] of buckets) {
      seen += n;
      if (rank < seen) return latencyBucketValue(bucket);
    }
    return latencyBucketValue(buckets.at(-1)![0]);
  };
  const low = Math.floor(position);
  const lower = at(low);
  return Math.round(lower + (at(Math.ceil(position)) - lower) * (position - low));
}

const unattributed: Record<'provider' | 'model' | 'api_key', [string, string]> = {
  provider: ['usage:unattributed-provider', '未归属供应商'],
  model: ['usage:unattributed-model', '未记录模型'],
  api_key: ['usage:unattributed-api-key', '未归属 API Key']
};

class SqlUsageStatisticsSnapshot implements UsageStatisticsSnapshot {
  constructor(
    private readonly engine: StorageEngine,
    private readonly host: UsageStatisticsHost
  ) {}

  history(tenantId: string, subject: UsageHistorySubject, filters: ModelUsageHistoryQuery) {
    return readModelUsageHistory(this.engine, this.host, tenantId, subject, filters);
  }

  async cycleDay(tenantId: string): Promise<number | null> {
    const row = (
      await this.engine.query('SELECT billing_cycle_day FROM tenant_quotas WHERE tenant_id=?', [
        tenantId
      ])
    ).rows[0];
    return row ? Number(row['billing_cycle_day']) : null;
  }

  selfFilter(tenantId: string, userId: string) {
    return this.host.selfFilter(tenantId, userId);
  }

  private async receipts(engine: UsageReader, filter: UsageStatisticsFilter) {
    const inPopulation = await populationOf(engine, filter);
    const rows = (
      await usageRollupRows(engine, {
        tenantIds: filter.tenantId === null ? null : [filter.tenantId],
        from: filter.from,
        to: filter.to,
        ...(!filter.accountId && filter.userId ? { subjectUserId: filter.userId } : {})
      })
    ).filter(
      (row) =>
        row.dimensions.exempt === 0 &&
        inPopulation(
          row.dimensions.tenant_id,
          row.dimensions.account_id,
          row.dimensions.subject_user_id
        )
    );
    const rate = await currencyRates(engine);
    const delivery = await this.delivery(engine, filter, inPopulation);
    return { rows, rate, delivery };
  }

  async read(
    filter: UsageStatisticsFilter,
    wanted: Set<string>,
    interval: string,
    platform: boolean,
    member?: MemberQuotaRequest
  ): Promise<UsageStatisticsData> {
    // A concurrent refund must affect both the receipt totals and the member ledger.
    // Resolve catalog labels after releasing the snapshot, even with a one-connection pool.
    const engine = this.engine;
    const { rows, rate, delivery, memberQuota } = member
      ? await (engine.readSnapshot ?? engine.transact)(async (tx) => ({
          ...(await this.receipts(tx, filter)),
          memberQuota: await this.host.memberQuota(tx, member)
        }))
      : { ...(await this.receipts(engine, filter)), memberQuota: undefined };
    const data: UsageStatisticsData = {
      memberQuota,
      totals: [],
      currencies: {},
      breakdowns: {},
      trend: [],
      trendCurrencies: [],
      activeUsers: 0,
      tenantActiveUsers: new Map(),
      evidence: { last: null, successful: null, missing_usage: 0, unpriced: 0, unconverted: 0 },
      delivery
    };
    const byCurrency = new Groups<string>();
    const currencyGroups = new Map<UsageDimension | 'trend', Groups<[string, string]>>();
    const breakdowns = new Map<UsageDimension, Groups<string | null>>();
    const trends = new Map<
      string,
      {
        sum: Sum;
        success: number;
        failure: number;
        users: Set<string>;
        latency: Map<number, number>;
      }
    >();
    const users = new Set<string>();
    const tenantUsers = new Map<string, Set<string>>();
    const labelRefs = new Map<string, UsageLabelRef>();
    const pending: [UsageRollupRow, Sum][] = [];
    for (const row of rows) {
      const sum = rowSum(row, rate);
      const d = row.dimensions;
      pending.push([row, sum]);
      byCurrency.add(d.currency, null, sum);
      if (d.subject_user_id) users.add(d.subject_user_id);
      if (row.lastAt) {
        const at = new Date(row.lastAt);
        if (!data.evidence.last || at > data.evidence.last) data.evidence.last = at;
        if (
          d.status === 'succeeded' &&
          (!data.evidence.successful || at > data.evidence.successful)
        )
          data.evidence.successful = at;
      }
      data.evidence.missing_usage += sum.missing_usage_count;
      data.evidence.unpriced += sum.unpriced_count;
      data.evidence.unconverted += sum.unconverted_count;
      if (d.model_catalog_id)
        labelRefs.set(`model\u001f${d.tenant_id}\u001f${d.model_catalog_id}`, {
          kind: 'model',
          tenantId: d.tenant_id,
          id: d.model_catalog_id
        });
      if (d.provider_id)
        labelRefs.set(`provider\u001f${d.tenant_id}\u001f${d.provider_id}`, {
          kind: 'provider',
          tenantId: d.tenant_id,
          id: d.provider_id
        });
    }
    const labels =
      wanted.has('by_model') || wanted.has('by_provider')
        ? await this.host.labels([...labelRefs.values()])
        : new Map<string, string>();
    const label = (kind: 'model' | 'provider', tenantId: string, id: string) =>
      labels.get(usageLabelKey({ kind, tenantId, id })) ?? null;
    const currencyGroup = (dimension: UsageDimension | 'trend') => {
      let groups = currencyGroups.get(dimension);
      if (!groups) currencyGroups.set(dimension, (groups = new Groups()));
      return groups;
    };
    const breakdown = (dimension: UsageDimension) => {
      let groups = breakdowns.get(dimension);
      if (!groups) breakdowns.set(dimension, (groups = new Groups()));
      return groups;
    };
    for (const [row, sum] of pending) {
      const d = row.dimensions;
      const model = d.model_catalog_id || d.model_id || null;
      const modelLabel =
        (d.model_catalog_id ? label('model', d.tenant_id, d.model_catalog_id) : null) ??
        (d.model_id || null);
      if (wanted.has('by_tenant')) {
        currencyGroup('tenant').add([d.tenant_id, d.currency], null, sum);
        if (platform && d.subject_user_id) {
          let members = tenantUsers.get(d.tenant_id);
          if (!members) tenantUsers.set(d.tenant_id, (members = new Set()));
          members.add(d.subject_user_id);
        }
      }
      if (platform && wanted.has('by_provider'))
        currencyGroup('provider').add(
          [d.provider_id || unattributed.provider[0], d.currency],
          (d.provider_id ? label('provider', d.tenant_id, d.provider_id) : null) ??
            (d.provider_id || unattributed.provider[1]),
          sum
        );
      if (platform && wanted.has('by_model'))
        currencyGroup('model').add(
          [model ?? unattributed.model[0], d.currency],
          modelLabel ?? unattributed.model[1],
          sum
        );
      if (platform && wanted.has('by_api_key'))
        currencyGroup('api_key').add(
          [unattributed.api_key[0], d.currency],
          unattributed.api_key[1],
          sum
        );
      if (!platform && wanted.has('by_model')) breakdown('model').add(model, modelLabel, sum);
      if (wanted.has('by_agent'))
        breakdown('agent').add(d.agent_id || null, d.agent_name || null, sum);
      if (!platform && wanted.has('by_provider') && d.provider_id)
        breakdown('provider').add(
          d.provider_id,
          label('provider', d.tenant_id, d.provider_id),
          sum
        );
      if (wanted.has('by_user') && d.subject_user_id)
        breakdown('user').add(d.subject_user_id, null, sum);
      if (wanted.has('by_status')) breakdown('status').add(d.status, null, sum);
      for (const [section, value] of [
        ['operation', d.operation],
        ['instance', d.instance_id],
        ['application', d.application_id],
        ['team', d.team_id]
      ] as const)
        if (wanted.has(`by_${section}`) && value) breakdown(section).add(value, null, sum);
      if (wanted.has('trend_basic')) {
        const local = localTime(d.hour);
        const bucket =
          interval === 'month'
            ? local.slice(0, 7)
            : interval === 'hour'
              ? `${local.slice(0, 13)}:00:00`
              : local.slice(0, 10);
        let trend = trends.get(bucket);
        if (!trend)
          trends.set(
            bucket,
            (trend = {
              sum: emptySum(),
              success: 0,
              failure: 0,
              users: new Set(),
              latency: new Map()
            })
          );
        addSum(trend.sum, sum);
        if (d.status === 'succeeded') trend.success += sum.request_count;
        if (d.status === 'failed') trend.failure += sum.request_count;
        if (d.subject_user_id) trend.users.add(d.subject_user_id);
        if (d.latency_bucket >= 0)
          trend.latency.set(
            d.latency_bucket,
            (trend.latency.get(d.latency_bucket) ?? 0) + sum.request_count
          );
        if (platform) currencyGroup('trend').add([bucket, d.currency], '', sum);
      }
    }

    if (wanted.has('totals'))
      data.totals = byCurrency
        .values()
        .map((entry) => ({ ...totals(entry.sum), currency: entry.key || null }));
    const tenantNames = wanted.has('by_tenant')
      ? await namesOf(
          engine,
          'identity_tenants',
          'name',
          currencyGroup('tenant')
            .values()
            .map((entry) => entry.key[0])
        )
      : new Map<string, string>();
    for (const [dimension, groups] of currencyGroups) {
      const list = groups.values().map((entry) => ({
        ...totals(entry.sum),
        id: entry.key[0],
        label:
          dimension === 'tenant'
            ? (tenantNames.get(entry.key[0]) ?? entry.key[0])
            : (entry.label ?? entry.key[0]),
        currency: entry.key[1] || null
      }));
      if (dimension === 'trend') data.trendCurrencies = list;
      else data.currencies[dimension] = list;
    }
    if (wanted.has('by_tenant')) data.currencies.tenant ??= [];
    for (const [id, members] of tenantUsers) data.tenantActiveUsers.set(id, members.size);
    if (platform)
      for (const dimension of ['provider', 'model', 'api_key'] as const)
        if (wanted.has(`by_${dimension}`)) data.currencies[dimension] ??= [];
    if (!platform && wanted.has('by_api_key')) data.currencies.api_key = [];

    const userNames = wanted.has('by_user')
      ? await namesOf(engine, 'identity_users', 'display_name', users)
      : new Map<string, string>();
    for (const dimension of [
      'user',
      'provider',
      'status',
      'operation',
      'instance',
      'application',
      'team'
    ] as const) {
      if (!wanted.has(`by_${dimension}`) || (platform && dimension === 'provider')) continue;
      data.breakdowns[dimension] = (breakdowns.get(dimension)?.values() ?? [])
        .map((entry) => ({
          ...totals(entry.sum),
          id: entry.key!,
          label: (dimension === 'user' ? userNames.get(entry.key!) : entry.label) ?? entry.key!
        }))
        .sort((a, b) => b.total_tokens - a.total_tokens || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))
        .slice(0, 100);
    }
    for (const dimension of ['model', 'agent'] as const) {
      if (!wanted.has(`by_${dimension}`) || (platform && dimension === 'model')) continue;
      data.breakdowns[dimension] = completeBreakdown(
        dimension,
        (breakdowns.get(dimension)?.values() ?? []).map((entry) => ({
          id: entry.key,
          label: entry.label,
          row: totals(entry.sum)
        }))
      );
    }
    if (wanted.has('by_user')) data.activeUsers = users.size;
    if (wanted.has('trend_basic'))
      data.trend = [...trends]
        .map(([bucket, trend]) => ({
          ...totals(trend.sum),
          bucket,
          success_count: trend.success,
          failure_count: trend.failure,
          active_user_count: trend.users.size,
          latency_p50_ms: percentile(trend.latency, 0.5),
          latency_p95_ms: percentile(trend.latency, 0.95)
        }))
        .sort((a, b) => (a.bucket < b.bucket ? -1 : a.bucket > b.bucket ? 1 : 0));
    return data;
  }

  /** Queued receipts that have not reached the ledger. */
  private async delivery(
    engine: UsageReader,
    filter: UsageStatisticsFilter,
    inPopulation: (tenantId: string, accountId: string, subjectUserId: string) => boolean
  ): Promise<UsageStatisticsData['delivery']> {
    const delivery: UsageStatisticsData['delivery'] = { pending: 0, failed: 0, oldest: null };
    for (let after = ''; ;) {
      const page = (
        await engine.query(
          `SELECT o.id,o.tenant_id,o.account_id,o.subject_user_id,o.attempts,o.created_at FROM usage_outbox o
            WHERE o.created_at>=? AND o.created_at<? AND (CAST(? AS TEXT) IS NULL OR o.tenant_id=?)
              AND NOT EXISTS (SELECT 1 FROM usage_events d WHERE d.tenant_id=o.tenant_id AND d.request_id=o.request_id)
              AND o.id>? ORDER BY o.id LIMIT ?`,
          [filter.from, filter.to, filter.tenantId, filter.tenantId, after, PAGE]
        )
      ).rows;
      for (const row of page) {
        if (
          !inPopulation(
            String(row['tenant_id']),
            String(row['account_id'] ?? ''),
            String(row['subject_user_id'] ?? '')
          )
        )
          continue;
        delivery.pending++;
        delivery.failed += Number(Number(row['attempts']) > 0);
        const at = new Date(String(row['created_at']));
        if (!delivery.oldest || at < delivery.oldest) delivery.oldest = at;
      }
      if (page.length < PAGE) break;
      after = String(page.at(-1)!['id']);
    }
    return delivery;
  }
}

/** Every receipt stays counted: missing attribution and everything past the 98th group are buckets of their own. */
function completeBreakdown(
  dimension: 'agent' | 'model',
  groups: { id: string | null; label: string | null; row: TotalsRow }[]
): UsageGroup[] {
  const ranked = groups.sort(
    (a, b) =>
      b.row.total_tokens - a.row.total_tokens ||
      (a.id === b.id ? 0 : a.id === null ? -1 : b.id === null ? 1 : a.id < b.id ? -1 : 1)
  );
  const combined = new Map<string, UsageGroup>();
  for (const [index, group] of ranked.entries()) {
    const id =
      group.id === null
        ? `usage:unattributed-${dimension}`
        : index >= 98
          ? `usage:other-${dimension}`
          : group.id;
    const label =
      group.id === null
        ? dimension === 'agent'
          ? '未归属智能体的调用'
          : '未记录模型'
        : index >= 98
          ? dimension === 'agent'
            ? '其他智能体'
            : '其他模型'
          : (group.label ?? group.id);
    const entry = combined.get(id);
    if (entry) addTotals(entry, group.row);
    else combined.set(id, { ...group.row, id, label });
  }
  return [...combined.values()].sort(
    (a, b) => b.total_tokens - a.total_tokens || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0)
  );
}

/** Usage statistics over the usage rollup; the host supplies the engine and its own ports. */
export class SqlUsageStatisticsStore implements UsageStatisticsStore {
  constructor(
    private readonly engine: StorageEngine,
    private readonly host: UsageStatisticsHost
  ) {}
  snapshot<T>(work: (view: UsageStatisticsSnapshot) => Promise<T>): Promise<T> {
    return work(new SqlUsageStatisticsSnapshot(this.engine, this.host));
  }
}

/**
 * Tenant list summaries: this Shanghai month's usage from the rollup, the
 * execution ledger's admitted and running runs where the host has one, and
 * the latest identity audit of each tenant. Missing FX or pricing stays
 * unknown; it is never reported as free usage.
 */
export function usageTenantSummaries(
  engine: StorageEngine,
  options: { runs(): Promise<boolean> }
): TenantSummaryReader {
  return async (ids, includeAudit) => {
    const result = new Map<string, Record<string, unknown>>();
    if (!ids.length) return result;
    const local = new Date(Date.parse(await engine.now()) + SHANGHAI);
    const from = new Date(Date.UTC(local.getUTCFullYear(), local.getUTCMonth(), 1) - SHANGHAI);
    const to = new Date(Date.UTC(local.getUTCFullYear(), local.getUTCMonth() + 1, 1) - SHANGHAI);
    const placeholders = ids.map(() => '?').join(',');
    const rows = await usageRollupRows(engine, {
      tenantIds: ids,
      from: from.toISOString(),
      to: to.toISOString()
    });
    const rate = await currencyRates(engine);
    const billed = new Map<string, string>();
    for (const row of (
      await engine.query(
        `SELECT tenant_id,user_id,account_id FROM billing_account_subjects WHERE tenant_id IN (${placeholders})`,
        ids
      )
    ).rows)
      billed.set(`${row['tenant_id']}\u001f${row['user_id']}`, String(row['account_id']));
    const usage = new Map<string, { sum: Sum; members: Set<string> }>();
    for (const row of rows) {
      const d = row.dimensions;
      const entry = usage.get(d.tenant_id) ?? { sum: emptySum(), members: new Set<string>() };
      addSum(entry.sum, rowSum(row, rate));
      const member =
        d.account_id || billed.get(`${d.tenant_id}\u001f${d.subject_user_id}`) || d.subject_user_id;
      if (member) entry.members.add(member);
      usage.set(d.tenant_id, entry);
    }
    const hasRuns = await options.runs();
    const runs = new Map<string, { running: number; pending: number }>();
    if (hasRuns)
      for (const row of (
        await engine.query(
          `SELECT tenant_id,status,count(*) AS n FROM agent_runs
            WHERE tenant_id IN (${placeholders}) AND status IN ('pending','running') GROUP BY tenant_id,status`,
          ids
        )
      ).rows) {
        const entry = runs.get(String(row['tenant_id'])) ?? { running: 0, pending: 0 };
        entry[row['status'] === 'running' ? 'running' : 'pending'] = Number(row['n']);
        runs.set(String(row['tenant_id']), entry);
      }
    for (const id of ids) {
      const entry = usage.get(id);
      const sum = entry?.sum ?? emptySum();
      // An audit of a listed tenant resource belongs to that tenant, not to the actor's.
      const audit = includeAudit
        ? (
            await engine.query(
              `SELECT id,coalesce(actor_subject_id,actor_user_id) AS actor_id,action,resource_type,resource_id,created_at
                 FROM identity_audit_log
                WHERE (resource_type='tenant' AND resource_id=?)
                   OR (tenant_id=? AND CASE WHEN resource_type='tenant' AND resource_id IN (${placeholders}) THEN 0 ELSE 1 END=1)
                ORDER BY created_at DESC,id DESC LIMIT 1`,
              [id, id, ...ids]
            )
          ).rows[0]
        : undefined;
      result.set(
        id,
        tenantSummary(
          id,
          {
            activeMembers: entry?.members.size ?? 0,
            tokens: sum.total_tokens,
            cost: formatPicos(roundSettled(sum.settled)),
            unknownCost: sum.unpriced_count > 0 || sum.unconverted_count > 0,
            missingUsage: sum.missing_usage_count > 0
          },
          hasRuns ? (runs.get(id) ?? { running: 0, pending: 0 }) : null,
          audit
            ? {
                id: String(audit['id']),
                actorId: audit['actor_id'] === null ? null : String(audit['actor_id']),
                action: String(audit['action']),
                resourceType: String(audit['resource_type']),
                resourceId: String(audit['resource_id']),
                createdAt: new Date(String(audit['created_at']))
              }
            : null
        )
      );
    }
    return result;
  };
}
