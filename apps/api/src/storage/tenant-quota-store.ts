import type { StorageTransaction } from '@keeco/storage';
import {
  MonthlyBudgetError,
  formatPicos,
  type MonthlyBudgetEngine,
  type SqlBudgetStorage
} from '@keeco/usage';
import type { TenantQuotaEditor, QuotaActor } from '../tenant-quota-service.js';
import { tenantQuotaColumns } from '../tenant-quota-service.js';

/** The tenant quota a new organization starts with. */
export function insertDefaultTenantQuota(tenantId: string, now: string) {
  return {
    sql: `INSERT INTO tenant_quotas(tenant_id,max_users,max_instances,max_running_instances,billing_cycle_day,
      monthly_token_limit,monthly_cost_limit_cents,monthly_cost_limit,member_monthly_token_limit,
      member_monthly_cost_limit_cents,member_monthly_cost_limit,created_at,updated_at)
      VALUES (?,50,10,5,1,100000000,1000000,?,0,0,?,?,?) ON CONFLICT (tenant_id) DO NOTHING`,
    params: [tenantId, formatPicos(10_000n * 1_000_000_000_000n), formatPicos(0n), now, now]
  };
}

/** Tenant quota edits run under the tenant's budget key, like every ledger writer. */
export class SqlTenantQuotaEditor implements TenantQuotaEditor<StorageTransaction> {
  constructor(
    private readonly storage: SqlBudgetStorage,
    private readonly budget: Pick<
      MonthlyBudgetEngine<StorageTransaction>,
      'refreshCurrentLimitsInTransaction'
    >
  ) {}
  transaction<T>(actor: QuotaActor, work: (tx: StorageTransaction) => Promise<T>) {
    return this.storage.transaction(actor.tenantId, work);
  }
  async ensureOrganization(tx: StorageTransaction, id: string) {
    try {
      await tx.guard([
        {
          sql: "SELECT id FROM identity_tenants WHERE id=? AND kind='organization'",
          params: [id],
          expectRows: 1
        }
      ]);
    } catch (error) {
      if ((error as { code?: unknown }).code === 'engine_expectation_failed')
        throw new MonthlyBudgetError('quota_subject_unavailable', 404);
      throw error;
    }
    const insert = insertDefaultTenantQuota(id, new Date().toISOString());
    await tx.query(insert.sql, insert.params);
  }
  async get(tx: StorageTransaction, id: string) {
    return (await tx.query('SELECT * FROM tenant_quotas WHERE tenant_id=?', [id])).rows[0];
  }
  async update(tx: StorageTransaction, id: string, changes: Record<string, number>) {
    const before = await this.get(tx, id);
    if (!before) throw new MonthlyBudgetError('billing_policy_unavailable', 503);
    const sets: string[] = [];
    const values: (string | number)[] = [];
    for (const [key, value] of Object.entries(changes)) {
      if (!Object.values(tenantQuotaColumns).includes(key)) throw Error('invalid_quota_field');
      sets.push(`${key}=?`);
      values.push(value);
      // A changed cents limit sets the exact amount; an unchanged one keeps its precision.
      if (key.endsWith('_cost_limit_cents') && Number(before[key]) !== value) {
        sets.push(`${key.slice(0, -'_cents'.length)}=?`);
        values.push(formatPicos(BigInt(value) * 10_000_000_000n));
      }
    }
    await tx.query(`UPDATE tenant_quotas SET ${sets.join(',')},updated_at=? WHERE tenant_id=?`, [
      ...values,
      new Date().toISOString(),
      id
    ]);
  }
  refresh(tx: StorageTransaction, id: string, refresh: { tenant: boolean; members: boolean }) {
    return this.budget.refreshCurrentLimitsInTransaction(tx, id, refresh);
  }
  async audit(tx: StorageTransaction, actor: QuotaActor, payload: unknown) {
    await tx.query(
      "INSERT INTO identity_audit_log(tenant_id,actor_user_id,action,resource_type,resource_id,payload,created_at) VALUES(?,?,'quota.tenant.update','monthly_quota',?,?,?)",
      [
        actor.tenantId,
        actor.userId,
        actor.tenantId,
        JSON.stringify(payload),
        new Date().toISOString()
      ]
    );
  }
}
