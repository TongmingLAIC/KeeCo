import {
  defineTable,
  type EngineValue,
  type StorageEngine,
  type StorageTransaction
} from '@keeco/storage/driver';
import {
  accountBudgetPolicy,
  accountBudgetRows,
  resolveBudgetAccount,
  POLICY_COLUMNS,
  policyRow
} from './account-budget.js';
import { decimalToPicos, formatPicos } from './money.js';
import { withUsageRollup } from './usage-rollup.js';
import type { BudgetOperation, BudgetRow, BudgetStorage } from './monthly-budget-storage.js';

const money = { type: 'decimal', precision: 38, scale: 12 } as const;

export const tenantQuotasTable = defineTable({
  name: 'tenant_quotas',
  columns: {
    tenant_id: { type: 'text', primaryKey: true },
    max_users: { type: 'integer' },
    max_instances: { type: 'integer' },
    max_running_instances: { type: 'integer' },
    billing_cycle_day: { type: 'integer' },
    monthly_token_limit: { type: 'integer' },
    monthly_cost_limit_cents: { type: 'integer' },
    member_monthly_token_limit: { type: 'integer' },
    member_monthly_cost_limit_cents: { type: 'integer' },
    created_at: { type: 'timestamp' },
    updated_at: { type: 'timestamp' },
    monthly_cost_limit: money,
    member_monthly_cost_limit: money
  }
});

export const teamsTable = defineTable({
  name: 'teams',
  columns: {
    id: { type: 'text', primaryKey: true },
    tenant_id: { type: 'text' },
    name: { type: 'text' },
    description: { type: 'text' },
    created_by: { type: 'text' },
    created_at: { type: 'timestamp' },
    updated_at: { type: 'timestamp' },
    parent_team_id: { type: 'text', nullable: true },
    status: { type: 'text' },
    deleted: { type: 'boolean' },
    monthly_token_limit: { type: 'integer' },
    monthly_cost_limit: money,
    member_monthly_token_limit: { type: 'integer' },
    member_monthly_cost_limit: money,
    // Generated for the sibling-name constraint; no store writes or reads it.
    retired_name_owner: { type: 'text', nullable: true, generated: true }
  }
});

export const teamMembersTable = defineTable({
  name: 'team_members',
  columns: {
    team_id: { type: 'text' },
    user_id: { type: 'text' },
    role: { type: 'text' },
    added_by: { type: 'text' },
    added_at: { type: 'timestamp' },
    is_primary: { type: 'boolean' }
  },
  unique: [['team_id', 'user_id']]
});

export const monthlyQuotaPoliciesTable = defineTable({
  name: 'monthly_quota_policies',
  columns: {
    id: { type: 'text', primaryKey: true },
    tenant_id: { type: 'text' },
    subject_type: { type: 'text' },
    subject_id: { type: 'text' },
    token_limit: { type: 'integer' },
    cost_limit: money,
    warning_levels: { type: 'json' },
    overage_policy: { type: 'text' },
    temporary_allowance_tokens: { type: 'integer' },
    temporary_allowance_cost: money,
    status: { type: 'text' },
    updated_by: { type: 'text', nullable: true },
    created_at: { type: 'timestamp' },
    updated_at: { type: 'timestamp' }
  },
  unique: [['tenant_id', 'subject_type', 'subject_id']]
});

export const monthlyQuotasTable = defineTable({
  name: 'monthly_quotas',
  columns: {
    id: { type: 'text', primaryKey: true },
    tenant_id: { type: 'text' },
    subject_type: { type: 'text' },
    subject_id: { type: 'text' },
    month: { type: 'text' },
    token_limit: { type: 'integer' },
    cost_limit: money,
    used_tokens: { type: 'integer' },
    used_cost: money,
    reserved_tokens: { type: 'integer' },
    reserved_cost: money,
    created_at: { type: 'timestamp' },
    updated_at: { type: 'timestamp' }
  },
  unique: [['tenant_id', 'subject_type', 'subject_id', 'month']]
});

export const monthlyQuotaReservationsTable = defineTable({
  name: 'monthly_quota_reservations',
  columns: {
    id: { type: 'text', primaryKey: true },
    tenant_id: { type: 'text' },
    user_id: { type: 'text' },
    request_id: { type: 'text' },
    state: { type: 'text' },
    currency: { type: 'text' },
    exchange_rate: money,
    estimated_tokens: { type: 'integer' },
    estimated_cost: money,
    actual_tokens: { type: 'integer', nullable: true },
    actual_cost: { ...money, nullable: true },
    created_at: { type: 'timestamp' },
    updated_at: { type: 'timestamp' },
    pricing_snapshot: { type: 'json', nullable: true },
    model_catalog_id: { type: 'text', nullable: true },
    dispatch_state: { type: 'text' },
    reconciliation_context: { type: 'json', nullable: true },
    upstream_request_id: { type: 'text', nullable: true },
    recovery_receipt: { type: 'json', nullable: true },
    reconciliation_state: { type: 'text' },
    reconciliation_attempts: { type: 'integer' },
    reconciliation_next_at: { type: 'timestamp' },
    reconciliation_lease: { type: 'text', nullable: true },
    reconciliation_lease_until: { type: 'timestamp', nullable: true },
    reconciliation_error: { type: 'text', nullable: true },
    reconciled_at: { type: 'timestamp', nullable: true },
    account_id: { type: 'text', nullable: true },
    funding_kind: { type: 'text', nullable: true },
    funding_owner_id: { type: 'text', nullable: true },
    rollup_revision: { type: 'integer' }
  },
  unique: [['tenant_id', 'request_id']]
});

export const monthlyQuotaReservationSubjectsTable = defineTable({
  name: 'monthly_quota_reservation_subjects',
  columns: {
    reservation_id: { type: 'text' },
    quota_id: { type: 'text' }
  },
  unique: [['reservation_id', 'quota_id']]
});

export const billingCurrencyRatesTable = defineTable({
  name: 'billing_currency_rates',
  columns: {
    base_currency: { type: 'text' },
    quote_currency: { type: 'text' },
    rate_date: { type: 'date' },
    rate: money,
    source: { type: 'text' }
  },
  unique: [['base_currency', 'quote_currency', 'rate_date']]
});

export const billingAccountSubjectsTable = defineTable({
  name: 'billing_account_subjects',
  columns: {
    user_id: { type: 'text', primaryKey: true },
    tenant_id: { type: 'text' },
    account_id: { type: 'text' }
  },
  indexes: [{ name: 'billing_account_subjects_account', columns: ['tenant_id', 'account_id'] }]
});

/**
 * Every writer of a tenant's quota periods, reservations, policies, tenant
 * quota and usage receipts holds this key for the whole transaction, so a
 * read of those rows under it decides the write that follows.
 */
export function monthlyBudgetLock(tenantId: string): string {
  return `monthly-budget/${tenantId}`;
}

/** Runs `work` in one transaction holding the tenant's budget key. */
export function budgetTransaction<T>(
  engine: StorageEngine,
  tenantId: string,
  work: (tx: StorageTransaction) => Promise<T>
): Promise<T> {
  return engine.transact(async (tx) => {
    await tx.lock(monthlyBudgetLock(tenantId));
    return work(tx);
  });
}

export interface BudgetStorageOptions {
  /** The schema carries `identity_tenant_migration_map` from a production import. */
  migratedTenants?: boolean;
}

const RESERVATION_JSON = ['pricing_snapshot', 'reconciliation_context', 'recovery_receipt'];

/** A reservation row with its JSON columns decoded. */
export function reservationRow(row: Record<string, EngineValue>): BudgetRow {
  const decoded: BudgetRow = { ...row };
  for (const column of RESERVATION_JSON)
    if (typeof decoded[column] === 'string') decoded[column] = JSON.parse(decoded[column]);
  return decoded;
}

const plus = (minutes: number) => new Date(Date.now() + minutes * 60_000).toISOString();
/** Shanghai has no daylight saving: its calendar day is UTC+8 throughout. */
const shanghaiDate = (at: Date) =>
  new Date(at.getTime() + 8 * 3_600_000).toISOString().slice(0, 10);

/**
 * The monthly budget ledger of every host. Spend arithmetic happens in code
 * on exact decimals, under the tenant key every ledger writer holds. A
 * reservation read that decides a write first writes the row itself, so the
 * dispatch and reconciliation statements, which do not take the tenant key,
 * wait for it rather than change it underneath.
 */
export class SqlBudgetStorage implements BudgetStorage<StorageTransaction> {
  constructor(
    readonly engine: StorageEngine,
    private readonly options: BudgetStorageOptions = {}
  ) {}

  transaction<T>(tenantId: string, work: (tx: StorageTransaction) => Promise<T>): Promise<T> {
    return budgetTransaction(this.engine, tenantId, work);
  }
  attribution = resolveBudgetAccount;
  accountPolicy = accountBudgetPolicy;
  accountRows = accountBudgetRows;

  async execute(
    tx: StorageTransaction | null,
    operation: BudgetOperation,
    values: unknown[]
  ): Promise<{ rows: BudgetRow[]; rowCount: number | null }> {
    const rows = await this.run(tx, operation, values as EngineValue[]);
    return { rows, rowCount: rows.length };
  }

  private async run(
    tx: StorageTransaction | null,
    operation: BudgetOperation,
    values: EngineValue[]
  ): Promise<BudgetRow[]> {
    const select = async (sql: string, params: EngineValue[]) =>
      (await (tx ?? this.engine).query(sql, params)).rows;
    if (!tx) {
      if (operation === 'hasTenantPolicy')
        return select('SELECT tenant_id FROM tenant_quotas WHERE tenant_id=?', values);
      if (operation === 'isMigratedTenant')
        return this.options.migratedTenants
          ? select(
              'SELECT identity_tenant_id FROM identity_tenant_migration_map WHERE identity_tenant_id=?',
              values
            )
          : [];
      if (operation === 'receiptPricing')
        return (
          await select(
            'SELECT pricing_snapshot,model_catalog_id FROM monthly_quota_reservations WHERE tenant_id=? AND request_id=?',
            values
          )
        ).map(reservationRow);
      throw new Error('budget_transaction_required');
    }
    const now = new Date().toISOString();
    const [a, b, c, d, e, f, g] = values;
    switch (operation) {
      case 'lockTenant':
        await tx.lock(monthlyBudgetLock(String(a)));
        return [];
      case 'hasTenantPolicy':
      case 'tenantPolicy':
        return select('SELECT * FROM tenant_quotas WHERE tenant_id=?', [a!]);
      case 'teamAncestors':
        return this.teamAncestors(tx, String(a), String(b));
      case 'savePeriodLimits':
      case 'ensurePeriod':
        await tx.query(
          `INSERT INTO monthly_quotas(id,tenant_id,subject_type,subject_id,month,token_limit,cost_limit,used_tokens,used_cost,reserved_tokens,reserved_cost,created_at,updated_at)
           VALUES (?,?,?,?,?,?,?,0,?,0,?,?,?) ON CONFLICT (tenant_id,subject_type,subject_id,month) ${
             operation === 'ensurePeriod'
               ? 'DO NOTHING'
               : 'DO UPDATE SET token_limit=excluded.token_limit,cost_limit=excluded.cost_limit,updated_at=excluded.updated_at'
           }`,
          [a!, b!, c!, d!, e!, f!, g!, formatPicos(0n), formatPicos(0n), now, now]
        );
        return [];
      case 'activeMembers': {
        const members = await select(
          `SELECT u.id FROM identity_users u JOIN identity_account_memberships m ON m.user_id=u.id AND m.tenant_id=u.tenant_id AND m.status='linked'
           WHERE u.tenant_id=? AND u.status='active' ORDER BY u.id`,
          [a!]
        );
        const only = values[1] as unknown as readonly string[] | null;
        return only ? members.filter((row) => only.includes(String(row['id']))) : members;
      }
      case 'hasReservation':
        return select(
          'SELECT id FROM monthly_quota_reservations WHERE tenant_id=? AND request_id=?',
          [a!, b!]
        );
      case 'exchangeRate':
        return select(
          `SELECT rate FROM billing_currency_rates WHERE base_currency=? AND quote_currency='CNY'
           AND rate_date<=? ORDER BY rate_date DESC LIMIT 1`,
          [a!, shanghaiDate(new Date(values[1] as unknown as Date))]
        );
      case 'insertReservation':
        await tx.query(
          `INSERT INTO monthly_quota_reservations(id,tenant_id,user_id,request_id,state,currency,exchange_rate,estimated_tokens,estimated_cost,
             pricing_snapshot,model_catalog_id,account_id,funding_kind,funding_owner_id,dispatch_state,reconciliation_state,
             reconciliation_attempts,reconciliation_next_at,created_at,updated_at)
           VALUES (?,?,?,?,'reserved',?,?,?,?,?,?,?,?,?,'untracked','pending',0,?,?,?)`,
          [...values, plus(15), now, now]
        );
        return [];
      case 'subjectPolicy':
        return (
          await select(
            `SELECT ${POLICY_COLUMNS} FROM monthly_quota_policies p WHERE p.tenant_id=? AND p.subject_type=? AND p.subject_id=?`,
            [a!, b!, c!]
          )
        ).map(policyRow);
      case 'periodForSubject':
        return select(
          'SELECT * FROM monthly_quotas WHERE tenant_id=? AND subject_type=? AND subject_id=? AND month=?',
          [a!, b!, c!, d!]
        );
      case 'reservePeriod':
        await this.adjustPeriods(
          tx,
          await select('SELECT * FROM monthly_quotas WHERE id=?', [a!]),
          { reservedTokens: BigInt(String(b)), reservedCost: decimalToPicos(String(c)) }
        );
        return [];
      case 'linkReservation':
        await tx.query(
          'INSERT INTO monthly_quota_reservation_subjects(reservation_id,quota_id) VALUES (?,?)',
          [a!, b!]
        );
        return [];
      case 'prepareReconciliation':
        await tx.query(
          "UPDATE monthly_quota_reservations SET dispatch_state='prepared',reconciliation_context=? WHERE id=?",
          [b!, a!]
        );
        return [];
      case 'reservationForRequest':
        return this.holdReservation(tx, '*', 'request_id', a!, b!);
      case 'reservationIdentity':
        return this.holdReservation(tx, 'id,user_id,currency', 'request_id', a!, b!);
      case 'dispatchState':
        return this.holdReservation(tx, 'dispatch_state,state', 'id', a!, b!);
      case 'reservationById':
        return this.holdReservation(tx, '*', 'id', a!, b!);
      case 'reservationPeriods':
        return this.periodsOf(tx, String(a));
      case 'extendReservation':
        await tx.query(
          'UPDATE monthly_quota_reservations SET estimated_tokens=?,estimated_cost=?,updated_at=?,reconciliation_next_at=? WHERE id=?',
          [b!, c!, now, plus(15), a!]
        );
        return [];
      case 'receiptForRequest':
      case 'receiptExempt':
        // An administrative waiver keeps the receipt but must not debit quotas.
        return (
          await tx.query(
            `SELECT cost_decimal,model_catalog_id,subject_user_id,currency,total_tokens,
               CASE WHEN legacy_quota_exempt THEN 1 ELSE 0 END AS exempt
             FROM usage_events WHERE tenant_id=? AND request_id=?`,
            [a!, b!]
          )
        ).rows.map((row) => ({ ...row, exempt: row['exempt'] === 1 }));
      case 'markReleased':
        await this.settlementChange(tx, a!, () =>
          tx.query(
            "UPDATE monthly_quota_reservations SET state='released',rollup_revision=rollup_revision+1 WHERE id=?",
            [a!]
          )
        );
        return [];
      case 'markUncertain':
        await this.settlementChange(tx, a!, () =>
          tx.query(
            "UPDATE monthly_quota_reservations SET state='uncertain',updated_at=?,rollup_revision=rollup_revision+1 WHERE id=?",
            [now, a!]
          )
        );
        return [];
      case 'settlePeriods':
      case 'releasePeriods':
        await this.adjustPeriods(tx, await this.periodsOf(tx, String(a)), {
          reservedTokens: -BigInt(String(b)),
          reservedCost: -decimalToPicos(String(c)),
          ...(operation === 'settlePeriods'
            ? { usedTokens: BigInt(String(d)), usedCost: decimalToPicos(String(e)) }
            : {})
        });
        return [];
      case 'finishSettlement':
        await this.settlementChange(tx, a!, () =>
          tx.query(
            `UPDATE monthly_quota_reservations SET state='settled',actual_tokens=?,actual_cost=?,updated_at=?,
             reconciliation_state='done',reconciled_at=?,reconciliation_error=NULL,
             rollup_revision=rollup_revision+1 WHERE id=?`,
            [b!, c!, now, now, a!]
          )
        );
        return [];
      case 'finishRelease':
        await this.settlementChange(tx, a!, () =>
          tx.query(
            `UPDATE monthly_quota_reservations SET state='released',updated_at=?,
             reconciliation_state='done',reconciled_at=?,reconciliation_error=NULL,
             rollup_revision=rollup_revision+1 WHERE id=?`,
            [now, now, a!]
          )
        );
        return [];
      case 'receiptPricing':
        return (
          await select(
            'SELECT pricing_snapshot,model_catalog_id FROM monthly_quota_reservations WHERE tenant_id=? AND request_id=?',
            [a!, b!]
          )
        ).map(reservationRow);
      case 'isMigratedTenant':
        return this.run(null, operation, values);
    }
  }

  /** A reservation's settled cost is part of its receipt's usage rollup row. */
  private async settlementChange(
    tx: StorageTransaction,
    id: EngineValue,
    change: () => Promise<unknown>
  ): Promise<void> {
    const row = (
      await tx.query('SELECT tenant_id,request_id FROM monthly_quota_reservations WHERE id=?', [id])
    ).rows[0];
    if (!row) {
      await change();
      return;
    }
    await withUsageRollup(tx, String(row['tenant_id']), String(row['request_id']), true, change);
  }

  /** Writes the reservation before reading it; see the class comment. */
  private async holdReservation(
    tx: StorageTransaction,
    columns: string,
    key: 'id' | 'request_id',
    tenantId: EngineValue,
    value: EngineValue
  ): Promise<BudgetRow[]> {
    return (
      await tx.query(
        `UPDATE monthly_quota_reservations SET updated_at=updated_at WHERE tenant_id=? AND ${key}=? RETURNING ${columns}`,
        [tenantId, value]
      )
    ).rows.map(reservationRow);
  }

  private async periodsOf(tx: StorageTransaction, reservationId: string): Promise<BudgetRow[]> {
    return (
      await tx.query(
        `SELECT q.* FROM monthly_quotas q JOIN monthly_quota_reservation_subjects s ON s.quota_id=q.id
         WHERE s.reservation_id=? ORDER BY q.id`,
        [reservationId]
      )
    ).rows;
  }

  private async adjustPeriods(
    tx: StorageTransaction,
    periods: readonly BudgetRow[],
    delta: { reservedTokens: bigint; reservedCost: bigint; usedTokens?: bigint; usedCost?: bigint }
  ): Promise<void> {
    const now = new Date().toISOString();
    for (const period of periods)
      await tx.query(
        'UPDATE monthly_quotas SET reserved_tokens=?,reserved_cost=?,used_tokens=?,used_cost=?,updated_at=? WHERE id=?',
        [
          (BigInt(period.reserved_tokens) + delta.reservedTokens).toString(),
          formatPicos(decimalToPicos(period.reserved_cost) + delta.reservedCost),
          (BigInt(period.used_tokens) + (delta.usedTokens ?? 0n)).toString(),
          formatPicos(decimalToPicos(period.used_cost) + (delta.usedCost ?? 0n)),
          now,
          period.id
        ]
      );
  }

  /**
   * The active teams above each primary membership, leaf first. A row whose
   * parent is already on its path, or that reaches depth 64, marks a broken
   * hierarchy for the caller to refuse.
   */
  private async teamAncestors(
    tx: StorageTransaction,
    userId: string,
    tenantId: string
  ): Promise<BudgetRow[]> {
    const teams = new Map(
      (
        await tx.query(
          "SELECT * FROM teams WHERE tenant_id=? AND NOT deleted AND status='active'",
          [tenantId]
        )
      ).rows.map((team) => [String(team['id']), team])
    );
    const leaves = (
      await tx.query(
        'SELECT m.team_id FROM team_members m JOIN teams t ON t.id=m.team_id WHERE m.user_id=? AND m.is_primary AND t.tenant_id=?',
        [userId, tenantId]
      )
    ).rows;
    const chain: BudgetRow[] = [];
    for (const leaf of leaves) {
      let team = teams.get(String(leaf['team_id']));
      const path: string[] = [];
      while (team && path.length <= 64 && !path.includes(String(team['id']))) {
        path.push(String(team['id']));
        chain.push({ ...team, depth: path.length - 1, path: [...path] });
        team =
          team['parent_team_id'] === null ? undefined : teams.get(String(team['parent_team_id']));
      }
    }
    return chain.sort((x, y) => x.depth - y.depth || String(x.id).localeCompare(String(y.id)));
  }
}
