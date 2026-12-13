import {
  defineTable,
  type EngineValue,
  type StorageEngine,
  type StorageTransaction
} from '@keeco/storage/driver';
import type { FundingSource } from './account-budget.js';
import { budgetTransaction } from './budget-store.js';
import { summarize } from './memory.js';
import { formatPicos } from './money.js';
import type { MonthlyBudgetEngine } from './monthly-budget-engine.js';
import type { UsageStore } from './port.js';
import { receiptAmount, resolveReceiptAttribution, validateReservedReceipt } from './receipt.js';
import type { UsageEventInput, UsageEventRecord, UsageRange, UsageTotals } from './types.js';
import { withUsageRollup } from './usage-rollup.js';

const optionalText = { type: 'text', nullable: true } as const;
const optionalInteger = { type: 'integer', nullable: true } as const;
const optionalBoolean = { type: 'boolean', nullable: true } as const;
const optionalMoney = { type: 'decimal', precision: 38, scale: 12, nullable: true } as const;

export const usageEventsTable = defineTable({
  name: 'usage_events',
  columns: {
    id: { type: 'text', primaryKey: true },
    tenant_id: { type: 'text' },
    request_id: { type: 'text' },
    subject_user_id: optionalText,
    model_catalog_id: optionalText,
    model_id: { type: 'text' },
    route_id: optionalText,
    provider_id: optionalText,
    protocol: { type: 'text' },
    status: { type: 'text' },
    error_code: optionalText,
    prompt_tokens: { type: 'integer' },
    completion_tokens: { type: 'integer' },
    total_tokens: { type: 'integer' },
    cost_micros: optionalInteger,
    currency: optionalText,
    created_at: { type: 'timestamp' },
    cost_decimal: optionalMoney,
    usage_detail: { type: 'json' },
    account_id: optionalText,
    funding_kind: optionalText,
    funding_owner_id: optionalText,
    billing_mode: { type: 'text' },
    logical_request_id: optionalText,
    attempt_index: optionalInteger,
    unit_usage: { type: 'json', nullable: true },
    // Imported history keeps its source fields; no writer of this store sets them.
    legacy_tenant_id: optionalText,
    legacy_user_id: optionalText,
    legacy_instance_id: optionalText,
    legacy_team_id: optionalText,
    legacy_status_code: optionalInteger,
    legacy_error_reason: optionalText,
    legacy_cost_cents: optionalInteger,
    legacy_cost: optionalMoney,
    legacy_application_id: optionalText,
    legacy_app_kind: optionalText,
    legacy_provider: optionalText,
    legacy_platform_model: optionalText,
    legacy_upstream_model: optionalText,
    legacy_operation: optionalText,
    legacy_streaming: optionalBoolean,
    legacy_cached_tokens: optionalInteger,
    legacy_latency_ms: optionalInteger,
    legacy_idempotency_key: optionalText,
    legacy_event_status: optionalText,
    legacy_has_usage: optionalBoolean,
    legacy_attribution_agent_key: optionalText,
    legacy_implicit_cache_hit_tokens: optionalInteger,
    legacy_explicit_cache_read_tokens: optionalInteger,
    legacy_explicit_cache_create_5m_tokens: optionalInteger,
    legacy_explicit_cache_create_1h_tokens: optionalInteger,
    legacy_client_id: optionalText,
    legacy_client_kind: optionalText,
    legacy_client_label: optionalText,
    legacy_agent_id: optionalText,
    legacy_agent_name: optionalText,
    legacy_model_name: optionalText,
    legacy_client_app: optionalText,
    legacy_client_version: optionalText,
    legacy_client_detection: optionalText,
    legacy_cache_creation_tokens: optionalInteger,
    legacy_reasoning_tokens: optionalInteger,
    legacy_output_image_tokens: optionalInteger,
    legacy_billing_status: optionalText,
    legacy_billing_error_code: optionalText,
    legacy_provider_key: optionalText,
    legacy_caller_type: optionalText,
    legacy_quota_exempt: optionalBoolean,
    legacy_metered_usage: { type: 'json', nullable: true },
    legacy_source_schema: optionalText,
    legacy_event_id: optionalText,
    legacy_model_catalog_id: optionalText,
    legacy_provider_id: optionalText,
    rollup_revision: optionalInteger
  },
  indexes: [
    { name: 'usage_events_request_idx', columns: ['tenant_id', 'request_id'], unique: true },
    { name: 'usage_events_tenant_time_idx', columns: ['tenant_id', 'created_at', 'id'] }
  ]
});

/**
 * Whether the provider that served a provider-direct receipt belongs to the
 * receipt's subject, as the host's model catalog records the provider owner.
 */
export type DirectProviderOwnership = (
  tx: StorageTransaction,
  input: UsageEventInput,
  accountId: string | null
) => Promise<boolean>;

export interface UsageStoreOptions {
  /** The budget every receipt settles in the receipt's own transaction. */
  budget?: MonthlyBudgetEngine<StorageTransaction>;
  directProvider?: DirectProviderOwnership;
  /** The schema has the budget's reservations, whose settled cost the rollup reads. */
  reservations?: boolean;
}

const RECORD_COLUMNS = `id,tenant_id,request_id,logical_request_id,attempt_index,unit_usage,
  subject_user_id,account_id,funding_kind,funding_owner_id,billing_mode,model_catalog_id,model_id,
  route_id,provider_id,protocol,status,error_code,prompt_tokens,completion_tokens,total_tokens,
  CAST(cost_micros AS TEXT) AS cost_micros,cost_decimal,usage_detail,currency,created_at`;

/** Rows a scan reads per statement, well inside every engine's result bound. */
const PAGE = 1000;

const text = (value: EngineValue | undefined): string | null =>
  value === null || value === undefined ? null : String(value);

function usageRecord(row: Record<string, EngineValue>): UsageEventRecord {
  const measurements = text(row['unit_usage']);
  const fundingKind = text(row['funding_kind']) as FundingSource['kind'] | null;
  const fundingOwner = text(row['funding_owner_id']);
  return {
    id: String(row['id']),
    tenantId: String(row['tenant_id']),
    requestId: String(row['request_id']),
    logicalRequestId: text(row['logical_request_id']),
    attemptIndex: row['attempt_index'] === null ? null : Number(row['attempt_index']),
    ...(measurements ? { measurements: JSON.parse(measurements) } : {}),
    subjectUserId: text(row['subject_user_id']),
    accountId: text(row['account_id']),
    fundingSource:
      fundingKind && fundingOwner ? { kind: fundingKind, ownerId: fundingOwner } : null,
    billingMode: String(row['billing_mode']) as NonNullable<UsageEventInput['billingMode']>,
    modelCatalogId: text(row['model_catalog_id']),
    modelId: String(row['model_id']),
    routeId: text(row['route_id']),
    providerId: text(row['provider_id']),
    protocol: String(row['protocol']),
    status: String(row['status']) as UsageEventRecord['status'],
    errorCode: text(row['error_code']),
    usage: {
      ...(JSON.parse(String(row['usage_detail'])) as Record<string, number>),
      promptTokens: Number(row['prompt_tokens']),
      completionTokens: Number(row['completion_tokens']),
      totalTokens: Number(row['total_tokens'])
    },
    costMicros: row['cost_micros'] === null ? null : BigInt(String(row['cost_micros'])),
    costDecimal: text(row['cost_decimal']),
    currency: text(row['currency']),
    createdAt: String(row['created_at'])
  };
}

function insertReceipt(
  input: UsageEventInput,
  attribution: {
    accountId: string | null;
    fundingSource: FundingSource | null;
    billingMode: NonNullable<UsageEventInput['billingMode']>;
  },
  cost: string | null
): { sql: string; params: EngineValue[] } {
  return {
    sql: `INSERT INTO usage_events (id,tenant_id,request_id,subject_user_id,model_catalog_id,model_id,
        route_id,provider_id,protocol,status,error_code,prompt_tokens,completion_tokens,total_tokens,
        cost_micros,currency,cost_decimal,usage_detail,account_id,funding_kind,funding_owner_id,
        billing_mode,logical_request_id,attempt_index,unit_usage,created_at,rollup_revision)
      VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,1)
      ON CONFLICT (tenant_id,request_id) DO NOTHING`,
    params: [
      input.id,
      input.tenantId,
      input.requestId,
      input.subjectUserId ?? null,
      input.modelCatalogId ?? null,
      input.modelId,
      input.routeId ?? null,
      input.providerId ?? null,
      input.protocol,
      input.status,
      input.errorCode ?? null,
      input.usage.promptTokens,
      input.usage.completionTokens,
      input.usage.totalTokens,
      input.costMicros == null ? null : input.costMicros.toString(),
      input.currency ?? null,
      cost,
      JSON.stringify(input.usage),
      attribution.accountId,
      attribution.fundingSource?.kind ?? null,
      attribution.fundingSource?.ownerId ?? null,
      attribution.billingMode,
      input.logicalRequestId ?? null,
      input.attemptIndex ?? null,
      input.measurements ? JSON.stringify(input.measurements) : null,
      new Date().toISOString()
    ]
  };
}

/**
 * The model usage ledger of every host; the host supplies the engine. One
 * receipt per (tenant, request): the first write wins, and only a reserved
 * receipt that arrived without an amount may later be completed by one.
 * Every receipt write moves its usage rollup contribution in its own
 * transaction. With a budget, the receipt and its quota settlement commit in one
 * transaction under the tenant's budget key, which every writer of a
 * tenant's receipts and quotas holds.
 */
export class SqlUsageStore implements UsageStore {
  constructor(
    readonly engine: StorageEngine,
    private readonly options: UsageStoreOptions = {}
  ) {}

  private get reservations(): boolean {
    return this.options.reservations ?? !!this.options.budget;
  }

  async record(input: UsageEventInput): Promise<{ outcome: 'recorded' | 'duplicate' }> {
    const amount = receiptAmount(input);
    const cost = amount === null ? null : formatPicos(amount);
    const budget = this.options.budget;
    if (!budget) {
      const insert = insertReceipt(
        input,
        {
          accountId: input.accountId ?? null,
          fundingSource: input.fundingSource ?? null,
          billingMode: input.billingMode ?? 'legacy'
        },
        cost
      );
      const changes = await this.engine.transact((tx) =>
        withUsageRollup(
          tx,
          input.tenantId,
          input.requestId,
          this.reservations,
          async () => (await tx.query(insert.sql, insert.params)).changes
        )
      );
      return { outcome: changes === 1 ? 'recorded' : 'duplicate' };
    }
    return budgetTransaction(this.engine, input.tenantId, async (tx) => {
      const reservation = (
        await tx.query(
          'SELECT account_id,funding_kind,funding_owner_id FROM monthly_quota_reservations WHERE tenant_id=? AND request_id=?',
          [input.tenantId, input.requestId]
        )
      ).rows[0];
      // A late receipt belongs to the original account and source even after departure.
      const subject = (
        await tx.query(
          `SELECT s.account_id,t.kind FROM billing_account_subjects s JOIN identity_tenants t ON t.id=s.tenant_id
           WHERE s.tenant_id=? AND s.user_id=?`,
          [input.tenantId, input.subjectUserId ?? null]
        )
      ).rows[0];
      const accountId = text(reservation?.['account_id']) ?? text(subject?.['account_id']);
      const personal = subject?.['kind'] === 'personal';
      const fundingKind =
        (text(reservation?.['funding_kind']) as FundingSource['kind'] | null) ??
        (subject ? (personal ? 'account' : 'enterprise') : null);
      const fundingOwner =
        text(reservation?.['funding_owner_id']) ??
        (subject ? (personal ? String(subject['account_id']) : input.tenantId) : null);
      const attribution = resolveReceiptAttribution(input, {
        reserved: !!reservation,
        accountId,
        fundingSource:
          fundingKind && fundingOwner ? { kind: fundingKind, ownerId: fundingOwner } : null,
        directProviderBelongsToSubject:
          input.billingMode === 'provider-direct' && !!this.options.directProvider
            ? await this.options.directProvider(tx, input, accountId)
            : false
      });
      const previousRow = (
        await tx.query(
          `SELECT ${RECORD_COLUMNS} FROM usage_events WHERE tenant_id=? AND request_id=?`,
          [input.tenantId, input.requestId]
        )
      ).rows[0];
      const previous = previousRow ? usageRecord(previousRow) : null;
      if (reservation && previous) validateReservedReceipt(input, previous);
      let recorded = false;
      const completes = !!reservation && previous?.costDecimal === null && cost !== null;
      if (!previous || completes)
        await withUsageRollup(tx, input.tenantId, input.requestId, this.reservations, async () => {
          if (!previous) {
            const insert = insertReceipt(input, attribution, cost);
            recorded = (await tx.query(insert.sql, insert.params)).changes === 1;
          } else {
            recorded =
              (
                await tx.query(
                  `UPDATE usage_events SET status=?,error_code=?,prompt_tokens=?,completion_tokens=?,
                 total_tokens=?,cost_micros=?,currency=?,cost_decimal=?,usage_detail=?,unit_usage=?,
                 rollup_revision=coalesce(rollup_revision,0)+1
               WHERE tenant_id=? AND request_id=? AND cost_decimal IS NULL`,
                  [
                    input.status,
                    input.errorCode ?? null,
                    input.usage.promptTokens,
                    input.usage.completionTokens,
                    input.usage.totalTokens,
                    input.costMicros == null ? null : input.costMicros.toString(),
                    input.currency ?? null,
                    cost,
                    JSON.stringify(input.usage),
                    input.measurements ? JSON.stringify(input.measurements) : null,
                    input.tenantId,
                    input.requestId
                  ]
                )
              ).changes === 1;
          }
        });
      const receipt = recorded || !previous ? input : previous;
      const settled = receiptAmount(receipt);
      await budget.settleReceiptInTransaction(tx, {
        tenantId: input.tenantId,
        requestId: input.requestId,
        userId: receipt.subjectUserId ?? null,
        currency: receipt.currency ?? null,
        tokens: BigInt(receipt.usage.totalTokens),
        cost: settled === null ? null : formatPicos(settled)
      });
      return { outcome: recorded ? 'recorded' : 'duplicate' };
    });
  }

  /**
   * Receipts in (created_at, id) order. A page resumes at the millisecond of
   * the last receipt read and skips the ones already read there: a stored
   * instant may be finer than the millisecond an engine reports.
   */
  async *scan(tenantId: string | null, range?: UsageRange): AsyncGenerator<UsageEventRecord> {
    const from = range?.from ?? null;
    const to = range?.to ?? null;
    let at: string | null = null;
    let seen = new Set<string>();
    for (;;) {
      const limit = PAGE + seen.size;
      const { rows } = await this.engine.query(
        `SELECT ${RECORD_COLUMNS} FROM usage_events
          WHERE (CAST(? AS TEXT) IS NULL OR tenant_id=?)
            AND (CAST(? AS TEXT) IS NULL OR created_at>=?) AND (CAST(? AS TEXT) IS NULL OR created_at<?)
            AND (CAST(? AS TEXT) IS NULL OR created_at>=?)
          ORDER BY created_at,id LIMIT ?`,
        [tenantId, tenantId, from, from, to, to, at, at, limit]
      );
      for (const row of rows) {
        const record = usageRecord(row);
        if (record.createdAt === at) {
          if (seen.has(record.id)) continue;
        } else {
          at = record.createdAt;
          seen = new Set();
        }
        seen.add(record.id);
        yield record;
      }
      if (rows.length < limit) return;
    }
  }

  async list(tenantId: string, range?: UsageRange): Promise<UsageEventRecord[]> {
    const rows: UsageEventRecord[] = [];
    for await (const row of this.scan(tenantId, range)) rows.push(row);
    return rows;
  }

  async totals(tenantId: string, range?: UsageRange): Promise<UsageTotals> {
    return summarize(await this.list(tenantId, range));
  }
}
