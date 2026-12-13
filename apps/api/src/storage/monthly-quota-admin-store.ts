import type { EngineValue, StorageTransaction } from '@keeco/storage';
import {
  POLICY_COLUMNS,
  SqlMonthlyReconciliation,
  decimalToPicos,
  formatPicos,
  policyRow,
  type BudgetRow,
  type BudgetStorage,
  type MonthlyBudgetEngine,
  type MonthlyReconciliationStore,
  type SqlBudgetStorage
} from '@keeco/usage';
import type { TenantQuotaEditor } from '../tenant-quota-service.js';
import { tenantCostGovernance, type CostGovernanceStore } from '../cost-governance.js';
import { SqlTenantQuotaEditor } from './tenant-quota-store.js';
export type MonthlyQuotaOperation =
  | 'audit'
  | 'memberSubject'
  | 'tenantQuota'
  | 'reconciliationError'
  | 'retryReconciliation'
  | 'policy'
  | 'upsertPolicy'
  | 'savePeriodLimits'
  | 'period'
  | 'resetPeriod'
  | 'riskRows'
  | 'ratesPage';
export interface MonthlyQuotaAdminStore<Tx> {
  budget: BudgetStorage<Tx>;
  editor: TenantQuotaEditor<Tx>;
  reconciliation: Pick<MonthlyReconciliationStore, 'list'>;
  transaction<T>(tenantId: string, work: (tx: Tx) => Promise<T>): Promise<T>;
  subjectExists(tx: Tx, tenantId: string, type: 'tenant' | 'team', id: string): Promise<boolean>;
  execute(
    tx: Tx | null,
    operation: MonthlyQuotaOperation,
    values: unknown[]
  ): Promise<{ rows: BudgetRow[]; rowCount: number | null }>;
  costGovernance(tenantId: string, query: Record<string, unknown>): Promise<unknown>;
}

const RETURNED_POLICY = POLICY_COLUMNS.replaceAll('p.', '');

/** Monthly quota administration of every host, under the tenant's budget key. */
export class SqlMonthlyQuotaAdmin implements MonthlyQuotaAdminStore<StorageTransaction> {
  readonly editor: SqlTenantQuotaEditor;
  readonly reconciliation: SqlMonthlyReconciliation;
  constructor(
    readonly budget: SqlBudgetStorage,
    service: Pick<MonthlyBudgetEngine<StorageTransaction>, 'refreshCurrentLimitsInTransaction'>,
    private readonly costs: CostGovernanceStore
  ) {
    this.editor = new SqlTenantQuotaEditor(budget, service);
    this.reconciliation = new SqlMonthlyReconciliation(budget.engine);
  }
  transaction<T>(tenantId: string, work: (tx: StorageTransaction) => Promise<T>) {
    return this.budget.transaction(tenantId, work);
  }
  async subjectExists(
    tx: StorageTransaction,
    tenantId: string,
    type: 'tenant' | 'team',
    id: string
  ) {
    return !!(
      await tx.query(
        type === 'tenant'
          ? 'SELECT id FROM identity_tenants WHERE id=? AND id=?'
          : "SELECT id FROM teams WHERE id=? AND tenant_id=? AND NOT deleted AND status='active'",
        [id, tenantId]
      )
    ).rows.length;
  }
  costGovernance(tenantId: string, query: Record<string, unknown>) {
    return tenantCostGovernance(this.costs, tenantId, query);
  }
  async execute(
    tx: StorageTransaction | null,
    operation: MonthlyQuotaOperation,
    values: unknown[]
  ): Promise<{ rows: BudgetRow[]; rowCount: number | null }> {
    const rows = await this.run(tx, operation, values as EngineValue[]);
    return { rows, rowCount: rows.length };
  }

  private async run(
    tx: StorageTransaction | null,
    operation: MonthlyQuotaOperation,
    values: EngineValue[]
  ): Promise<BudgetRow[]> {
    const [a, b, c, d, e, f, g] = values;
    if (!tx) {
      if (operation === 'tenantQuota')
        return (
          await this.budget.engine.query('SELECT * FROM tenant_quotas WHERE tenant_id=?', [a!])
        ).rows;
      if (operation === 'ratesPage') return this.ratesPage(Number(a), Number(b));
      return this.transaction(String(a), (inner) => this.run(inner, operation, values));
    }
    const now = new Date().toISOString();
    switch (operation) {
      case 'audit':
        await tx.query(
          "INSERT INTO identity_audit_log(tenant_id,actor_user_id,action,resource_type,resource_id,payload,created_at) VALUES(?,?,?,'monthly_quota',?,?,?)",
          [b!, c!, d!, e!, f!, now]
        );
        return [];
      case 'memberSubject':
        if (b !== 'user' && b !== 'account') return [];
        return (
          await tx.query(
            `SELECT m.user_id FROM identity_account_memberships m JOIN identity_users u
             ON u.id=m.user_id AND u.tenant_id=m.tenant_id AND u.status='active'
             WHERE m.tenant_id=? AND m.status='linked' AND m.${b === 'user' ? 'user_id' : 'account_id'}=?`,
            [a!, c!]
          )
        ).rows;
      case 'tenantQuota':
        return (await tx.query('SELECT * FROM tenant_quotas WHERE tenant_id=?', [a!])).rows;
      case 'reconciliationError':
        return (
          await tx.query(
            'UPDATE monthly_quota_reservations SET updated_at=updated_at WHERE tenant_id=? AND id=? RETURNING reconciliation_error',
            [a!, b!]
          )
        ).rows;
      case 'retryReconciliation':
        return (
          await tx.query(
            `UPDATE monthly_quota_reservations SET reconciliation_state='pending',reconciliation_attempts=0,
             reconciliation_next_at=?,reconciliation_error=NULL,reconciliation_lease=NULL,reconciliation_lease_until=NULL
             WHERE tenant_id=? AND id=? AND reconciliation_state='manual' AND state IN ('reserved','uncertain')
             AND (reconciliation_lease_until IS NULL OR reconciliation_lease_until<?) RETURNING id`,
            [now, a!, b!, now]
          )
        ).rows;
      case 'policy':
        return (
          await tx.query(
            `SELECT ${POLICY_COLUMNS} FROM monthly_quota_policies p WHERE p.tenant_id=? AND p.subject_type=? AND p.subject_id=?`,
            [a!, b!, c!]
          )
        ).rows.map(policyRow);
      case 'upsertPolicy': {
        const [, , , , , , thresholds, overage, temporaryTokens, temporaryCost, status, updatedBy] =
          values as unknown[];
        return (
          await tx.query(
            `INSERT INTO monthly_quota_policies(id,tenant_id,subject_type,subject_id,token_limit,cost_limit,warning_levels,overage_policy,
             temporary_allowance_tokens,temporary_allowance_cost,status,updated_by,created_at,updated_at)
             VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?) ON CONFLICT (tenant_id,subject_type,subject_id) DO UPDATE SET
             token_limit=excluded.token_limit,cost_limit=excluded.cost_limit,warning_levels=excluded.warning_levels,
             overage_policy=excluded.overage_policy,temporary_allowance_tokens=excluded.temporary_allowance_tokens,
             temporary_allowance_cost=excluded.temporary_allowance_cost,status=excluded.status,
             updated_by=excluded.updated_by,updated_at=excluded.updated_at RETURNING ${RETURNED_POLICY}`,
            [
              a!,
              b!,
              c!,
              d!,
              e!,
              f!,
              JSON.stringify(thresholds),
              overage as EngineValue,
              temporaryTokens as EngineValue,
              temporaryCost as EngineValue,
              status as EngineValue,
              updatedBy as EngineValue,
              now,
              now
            ]
          )
        ).rows.map(policyRow);
      }
      case 'savePeriodLimits':
        return (await this.budget.execute(tx, 'savePeriodLimits', [g, a, b, c, d, e, f])).rows;
      case 'period':
        return (await this.budget.execute(tx, 'periodForSubject', values)).rows;
      case 'resetPeriod':
        await tx.query(
          'UPDATE monthly_quotas SET used_tokens=0,used_cost=?,updated_at=? WHERE id=?',
          [formatPicos(0n), now, a!]
        );
        return [];
      case 'riskRows':
        return this.riskRows(tx, String(a), String(b));
      case 'ratesPage':
        return this.ratesPage(Number(a), Number(b));
    }
  }

  /** A page of rates and the count it was cut from, read by one statement. */
  private async ratesPage(limit: number, page: number): Promise<BudgetRow[]> {
    const rows = (
      await this.budget.engine.query(
        `SELECT base_currency,quote_currency,rate_date,rate,source,total,current FROM (
           SELECT base_currency,quote_currency,rate_date,rate,source,total,position,
             CASE WHEN ? < total + ? THEN ? ELSE (total + ? - 1) / ? END AS current
           FROM (SELECT base_currency,quote_currency,rate_date,rate,source,count(*) OVER () AS total,
             row_number() OVER (ORDER BY rate_date DESC,base_currency,quote_currency) AS position
             FROM billing_currency_rates) counted) paged
         WHERE position > (current - 1) * ? AND position <= current * ? ORDER BY position`,
        [page * limit, limit, page, limit, limit, limit, limit]
      )
    ).rows;
    return rows.length ? rows : [{ total: 0, current: 1, base_currency: null }];
  }

  /**
   * One row per budget subject for the month. A legacy user period bound to
   * an account counts toward that account: their usage and holds add up, and
   * the limit is the account's own or else the smallest non-zero legacy one.
   */
  private async riskRows(tx: StorageTransaction, tenantId: string, month: string) {
    const periods = (
      await tx.query('SELECT * FROM monthly_quotas WHERE tenant_id=? AND month=? ORDER BY id', [
        tenantId,
        month
      ])
    ).rows;
    const bindings = new Map(
      (
        await tx.query(
          'SELECT user_id,account_id FROM billing_account_subjects WHERE tenant_id=?',
          [tenantId]
        )
      ).rows.map((row) => [String(row['user_id']), String(row['account_id'])])
    );
    const groups = new Map<string, { type: string; id: string; rows: BudgetRow[] }>();
    for (const row of periods) {
      const bound =
        row['subject_type'] === 'user' ? bindings.get(String(row['subject_id'])) : undefined;
      const type =
        bound || row['subject_type'] === 'account' ? 'account' : String(row['subject_type']);
      const id = bound ?? String(row['subject_id']);
      const key = JSON.stringify([type, id]);
      const group = groups.get(key) ?? { type, id, rows: [] };
      group.rows.push(row);
      groups.set(key, group);
    }
    const policies = (
      await tx.query(
        `SELECT ${POLICY_COLUMNS} FROM monthly_quota_policies p WHERE p.tenant_id=? ORDER BY p.id`,
        [tenantId]
      )
    ).rows.map(policyRow);
    const labels = new Map<string, string>();
    const label = (rows: Record<string, EngineValue>[], type: string, id: string, name: string) => {
      for (const row of rows) labels.set(`${type}:${String(row[id])}`, String(row[name]));
    };
    const accounts = [...groups.values()].filter((g) => g.type === 'account').map((g) => g.id);
    if (accounts.length)
      label(
        (
          await tx.query(
            `SELECT account_id,display_name FROM identity_account_credentials WHERE account_id IN (${accounts.map(() => '?').join(',')})`,
            accounts
          )
        ).rows,
        'account',
        'account_id',
        'display_name'
      );
    label(
      (await tx.query('SELECT id,display_name FROM identity_users WHERE tenant_id=?', [tenantId]))
        .rows,
      'user',
      'id',
      'display_name'
    );
    label(
      (await tx.query('SELECT id,name FROM teams WHERE tenant_id=?', [tenantId])).rows,
      'team',
      'id',
      'name'
    );
    label(
      (await tx.query('SELECT id,name FROM identity_tenants WHERE id=?', [tenantId])).rows,
      'tenant',
      'id',
      'name'
    );
    return [...groups.values()].map(({ type, id, rows }) => {
      const own = rows.filter((row) => row['subject_type'] === type);
      const limit = (column: string, value: (row: BudgetRow) => bigint) => {
        if (type !== 'account' || rows.length === 1) return own[0]?.[column] ?? rows[0]![column];
        if (own.length)
          return own.reduce((max, row) => (value(row) > value(max) ? row : max))[column];
        const positive = rows.filter((row) => value(row) > 0n);
        return positive.length
          ? positive.reduce((min, row) => (value(row) < value(min) ? row : min))[column]
          : 0;
      };
      const tokenLimit = limit('token_limit', (row) => BigInt(row.token_limit));
      const costLimit = limit('cost_limit', (row) => decimalToPicos(String(row.cost_limit)));
      const policy =
        policies.find((p) => p.subject_type === type && p.subject_id === id) ??
        (type === 'account'
          ? policies.find((p) => p.subject_type === 'user' && bindings.get(p.subject_id) === id)
          : undefined);
      const active = policy?.status === 'active';
      const sum = (column: string, parse: (value: string) => bigint) =>
        rows.reduce((total, row) => total + parse(String(row[column])), 0n);
      return {
        ...(own[0] ?? rows[0]!),
        subject_type: type,
        subject_id: id,
        token_limit: tokenLimit,
        cost_limit: typeof costLimit === 'string' ? costLimit : formatPicos(0n),
        used_tokens: sum('used_tokens', BigInt).toString(),
        used_cost: formatPicos(sum('used_cost', decimalToPicos)),
        reserved_tokens: sum('reserved_tokens', BigInt).toString(),
        reserved_cost: formatPicos(sum('reserved_cost', decimalToPicos)),
        subject_label: labels.get(`${type}:${id}`) ?? id,
        overage_policy: active ? policy.overage_policy : 'block',
        warning_thresholds: active ? policy.warning_thresholds : [80, 90, 100]
      };
    });
  }
}
