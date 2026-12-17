import type { Pool } from 'pg';
import type { EngineValue, StorageEngine } from '@keeco/storage';
import { TRACE_AGENT_ID_SQL } from '@keeco/traces';
import { decimalToPicos, formatPicos } from '@keeco/usage';
import type { CostGovernanceStore, CostGroup } from '../cost-governance.js';
import { usageLabelKey, type UsageLabels } from './usage-statistics-store.js';

export interface TracedAgent {
  readonly id: string | null;
  readonly name: string | null;
}

/** What a host knows about receipts that the ledger does not carry. */
export interface CostGovernanceHost {
  readonly labels: UsageLabels;
  /** The agent each traced request of the tenant ran for. */
  agents(tenantId: string, requestIds: readonly string[]): Promise<Map<string, TracedAgent>>;
}

const PAGE = 1000;
const COLUMNS = `id,request_id,logical_request_id,attempt_index,status,created_at,model_catalog_id,
  model_id,legacy_model_name,legacy_agent_id,legacy_agent_name,legacy_quota_exempt,error_code,
  legacy_has_usage,currency,cost_decimal,CAST(cost_micros AS TEXT) AS cost_micros,billing_mode,
  prompt_tokens,completion_tokens,total_tokens,protocol,CAST(usage_detail AS TEXT) AS usage_detail,
  legacy_implicit_cache_hit_tokens,legacy_explicit_cache_read_tokens,
  legacy_explicit_cache_create_5m_tokens,legacy_explicit_cache_create_1h_tokens`;

type Row = Record<string, EngineValue>;
const text = (value: EngineValue | undefined) =>
  value === null || value === undefined ? null : String(value);
const filled = (value: EngineValue | undefined) => text(value) || null;
const integer = (value: unknown) =>
  value === null || value === undefined ? null : Number(value as number);
const flag = (value: EngineValue | undefined) =>
  value === null || value === undefined ? null : Number(value) === 1;
const instant = (value: EngineValue | undefined) =>
  value instanceof Date ? value.toISOString() : String(value);
const add = (sum: number | null, value: number | null) =>
  value === null ? sum : (sum ?? 0) + value;

interface Accumulator {
  group: CostGroup;
  costs: Map<string, bigint>;
  missingRate: Set<string>;
  logical: Map<string, { attempt: number | null; at: string; status: string }>;
}

/** Cost governance of every host, read from the receipts in the range. */
export class SqlCostGovernanceStore implements CostGovernanceStore {
  constructor(
    private readonly engine: StorageEngine,
    private readonly host: CostGovernanceHost
  ) {}

  async read(tenantId: string, from: string, to: string, interval: 'hour' | 'day') {
    const rated = new Set(
      (
        await this.engine.query(
          "SELECT DISTINCT base_currency FROM billing_currency_rates WHERE quote_currency='CNY'"
        )
      ).rows.map((row) => String(row['base_currency']))
    );
    const quota = (
      await this.engine.query('SELECT billing_cycle_day FROM tenant_quotas WHERE tenant_id=?', [
        tenantId
      ])
    ).rows[0];
    const groups = new Map<string, Accumulator>();
    const modelNames = new Map<string, string | null>();
    let at: string | null = null;
    let seen = new Set<string>();
    for (;;) {
      const limit = PAGE + seen.size;
      const { rows } = await this.engine.query(
        `SELECT ${COLUMNS} FROM usage_events
          WHERE tenant_id=? AND created_at>=? AND created_at<?
            AND (CAST(? AS TEXT) IS NULL OR created_at>=?)
          ORDER BY created_at,id LIMIT ?`,
        [tenantId, from, to, at, at, limit]
      );
      const page: Row[] = [];
      for (const row of rows) {
        const createdAt = instant(row['created_at']);
        const id = String(row['id']);
        if (createdAt === at) {
          if (seen.has(id)) continue;
        } else {
          at = createdAt;
          seen = new Set();
        }
        seen.add(id);
        if (!flag(row['legacy_quota_exempt'])) page.push(row);
      }
      await this.collect(tenantId, page, interval, rated, groups, modelNames);
      if (rows.length < limit) break;
    }
    return {
      groups: Array.from(groups.values(), finish).sort(
        (a, b) =>
          a.dimension.localeCompare(b.dimension) ||
          b.requests - a.requests ||
          (a.id ?? '').localeCompare(b.id ?? '')
      ),
      cycleDay: quota ? Number(quota['billing_cycle_day']) : null
    };
  }

  private async collect(
    tenantId: string,
    rows: readonly Row[],
    interval: 'hour' | 'day',
    rated: ReadonlySet<string>,
    groups: Map<string, Accumulator>,
    modelNames: Map<string, string | null>
  ) {
    if (!rows.length) return;
    const agents = await this.host.agents(
      tenantId,
      rows.map((row) => String(row['request_id']))
    );
    const unnamed = [
      ...new Set(rows.map((row) => filled(row['model_catalog_id'])).filter((id) => id !== null))
    ].filter((id) => !modelNames.has(id));
    if (unnamed.length) {
      const refs = unnamed.map((id) => ({ kind: 'model' as const, tenantId, id }));
      const labels = await this.host.labels(this.engine, refs);
      for (const ref of refs) modelNames.set(ref.id, labels.get(usageLabelKey(ref)) ?? null);
    }
    for (const row of rows) {
      const createdAt = instant(row['created_at']);
      const local = new Date(Date.parse(createdAt) + 8 * 3_600_000).toISOString();
      const bucket =
        interval === 'hour'
          ? `${local.slice(0, 10)} ${local.slice(11, 13)}:00`
          : local.slice(0, 10);
      const traced = agents.get(String(row['request_id']));
      const agent = filled(row['legacy_agent_id']) ?? (traced?.id || null);
      const agentLabel = filled(row['legacy_agent_name']) ?? (traced?.name || null);
      const catalogId = filled(row['model_catalog_id']);
      const model = catalogId ?? filled(row['model_id']);
      const modelLabel =
        (catalogId ? modelNames.get(catalogId) : null) ??
        filled(row['legacy_model_name']) ??
        text(row['model_id']);
      const dimensions: [CostGroup['dimension'], string | null, string | null][] = [
        ['summary', null, null],
        ['trend', bucket, bucket],
        ['agent', agent, agent === null ? null : agentLabel],
        ['model', model, modelLabel]
      ];
      for (const [dimension, id, label] of dimensions)
        record(group(groups, dimension, id), row, createdAt, label, rated);
    }
  }
}

function group(
  groups: Map<string, Accumulator>,
  dimension: CostGroup['dimension'],
  id: string | null
): Accumulator {
  const key = JSON.stringify([dimension, id]);
  let entry = groups.get(key);
  if (!entry) {
    entry = {
      group: {
        dimension,
        id,
        label: null,
        requests: 0,
        attempts: 0,
        success: 0,
        failure: 0,
        input: null,
        output: null,
        tokens: null,
        implicitRead: null,
        explicitRead: null,
        cacheWrite: null,
        missingTokens: 0,
        missingCost: 0,
        missingRate: 0,
        missingRateCurrencies: [],
        directBilling: 0,
        costs: []
      },
      costs: new Map(),
      missingRate: new Set(),
      logical: new Map()
    };
    groups.set(key, entry);
  }
  return entry;
}

function record(
  entry: Accumulator,
  row: Row,
  createdAt: string,
  label: string | null,
  rated: ReadonlySet<string>
) {
  const group = entry.group;
  if (label !== null && (group.label === null || label > group.label)) group.label = label;
  group.attempts = (group.attempts ?? 0) + 1;
  const request = text(row['logical_request_id']) ?? String(row['request_id']);
  const attempt = integer(row['attempt_index']);
  const status = String(row['status']);
  const latest = entry.logical.get(request);
  if (
    !latest ||
    (attempt ?? -Infinity) > (latest.attempt ?? -Infinity) ||
    ((attempt ?? -Infinity) === (latest.attempt ?? -Infinity) && createdAt > latest.at)
  )
    entry.logical.set(request, { attempt, at: createdAt, status });

  const unit = text(row['currency'])?.trim().toUpperCase() || null;
  const decimal = text(row['cost_decimal']);
  const micros = text(row['cost_micros']);
  const amount =
    decimal !== null
      ? decimalToPicos(decimal)
      : micros !== null
        ? BigInt(micros) * 1_000_000n
        : null;
  const direct = row['billing_mode'] === 'provider-direct';
  const hasTokens =
    row['error_code'] !== 'usage_unavailable' && flag(row['legacy_has_usage']) !== false;
  group.missingTokens += Number(!hasTokens);
  group.directBilling += Number(direct);
  if (!direct) {
    if (amount === null || unit === null) group.missingCost++;
    else {
      if (unit !== 'CNY' && !rated.has(unit)) {
        group.missingRate++;
        entry.missingRate.add(unit);
      }
      entry.costs.set(unit, (entry.costs.get(unit) ?? 0n) + amount);
    }
  }
  if (!hasTokens) return;
  const detail = JSON.parse(text(row['usage_detail']) ?? '{}') as Record<string, unknown>;
  const anthropic = String(row['protocol']).startsWith('anthropic.');
  group.input = add(group.input, integer(row['prompt_tokens']));
  group.output = add(group.output, integer(row['completion_tokens']));
  group.tokens = add(group.tokens, integer(row['total_tokens']));
  group.implicitRead = add(
    group.implicitRead,
    integer(detail['implicitCacheHitTokens']) ??
      (anthropic ? null : integer(detail['cacheReadTokens'])) ??
      integer(row['legacy_implicit_cache_hit_tokens'])
  );
  group.explicitRead = add(
    group.explicitRead,
    integer(detail['explicitCacheReadTokens']) ??
      (anthropic ? integer(detail['cacheReadTokens']) : null) ??
      integer(row['legacy_explicit_cache_read_tokens'])
  );
  const fiveMinutes = integer(row['legacy_explicit_cache_create_5m_tokens']);
  const hour = integer(row['legacy_explicit_cache_create_1h_tokens']);
  group.cacheWrite = add(
    group.cacheWrite,
    integer(detail['cacheWriteTokens']) ??
      (fiveMinutes === null && hour === null ? null : (fiveMinutes ?? 0) + (hour ?? 0))
  );
}

function finish(entry: Accumulator): CostGroup {
  const logical = [...entry.logical.values()];
  return {
    ...entry.group,
    requests: logical.length,
    success: logical.filter((row) => row.status === 'succeeded').length,
    failure: logical.filter((row) => row.status === 'failed').length,
    missingRateCurrencies: [...entry.missingRate].sort(),
    costs: Array.from(entry.costs, ([currency, amount]) => ({
      currency,
      amount: formatPicos(amount)
    })).sort((a, b) => a.currency.localeCompare(b.currency))
  };
}

/** The Web host's agents: the gateway's request traces. */
export function webCostGovernanceHost(pool: Pool, labels: UsageLabels): CostGovernanceHost {
  return {
    labels,
    async agents(tenantId, requestIds) {
      const agents = new Map<string, TracedAgent>();
      if (!requestIds.length) return agents;
      const { rows } = await pool.query<{
        request_id: string;
        agent_id: string | null;
        agent_name: string | null;
      }>(
        `SELECT t.request_id, ${TRACE_AGENT_ID_SQL} AS agent_id, t.agent_name
          FROM request_traces t WHERE t.tenant_id=$1 AND t.request_id = ANY($2::text[])`,
        [tenantId, [...new Set(requestIds)]]
      );
      for (const row of rows)
        agents.set(row.request_id, { id: row.agent_id, name: row.agent_name });
      return agents;
    }
  };
}

/** The desktop host's agents: the local data model traces, which may not exist yet. */
export function localCostGovernanceHost(
  engine: StorageEngine,
  labels: UsageLabels
): CostGovernanceHost {
  return {
    labels,
    async agents(tenantId, requestIds) {
      const agents = new Map<string, TracedAgent>();
      if (
        !requestIds.length ||
        !(
          await engine.query(
            "SELECT 1 FROM sqlite_master WHERE type='table' AND name='data_model_traces'"
          )
        ).rows.length
      )
        return agents;
      const ids = [...new Set(requestIds)];
      for (let start = 0; start < ids.length; start += 500) {
        const part = ids.slice(start, start + 500);
        for (const row of (
          await engine.query(
            `SELECT request_id,record FROM data_model_traces
              WHERE request_id IN (${part.map(() => '?').join(',')})`,
            part
          )
        ).rows) {
          const trace = JSON.parse(String(row['record'])) as Record<string, unknown>;
          if (trace['tenantId'] !== tenantId) continue;
          agents.set(String(row['request_id']), {
            id: typeof trace['agentId'] === 'string' ? trace['agentId'] : null,
            name: typeof trace['agentName'] === 'string' ? trace['agentName'] : null
          });
        }
      }
      return agents;
    }
  };
}
