import type { Pool } from 'pg';
import { postgresEngine, type StorageEngine, type StorageTransaction } from '@keeco/storage';
import { MonthlyBudgetEngine } from './monthly-budget-engine.js';
import { SqlBudgetStorage } from './budget-store.js';
import { SqlNonModelUsageLedger } from './nonmodel-store.js';
import type { NonModelUsageLedger } from './nonmodel-metering.js';
import type {
  NonModelUsageEvent,
  NonModelUsageOutboxStore,
  NonModelUsagePage,
  NonModelUsagePageQuery,
  NonModelUsageQuery,
  NonModelUsageTotals,
  NonModelWriteResult
} from './nonmodel.js';
import { SqlMonthlyReconciliation } from './reconciliation.js';
import { SqlUsageStore, type DirectProviderOwnership } from './usage-store.js';
export { billingPeriod, MonthlyBudgetError } from './monthly-budget-engine.js';

/** The Web host's budget ledger over `engine`. */
export function pgBudgetStorage(engine: StorageEngine): SqlBudgetStorage {
  return new SqlBudgetStorage(engine, { migratedTenants: true });
}

/** The Web host's budget: each operation commits on its own connection. */
export class MonthlyBudgetService extends MonthlyBudgetEngine<StorageTransaction> {
  readonly ledger: SqlBudgetStorage;
  constructor(pool: Pool, now: () => Date = () => new Date()) {
    const ledger = pgBudgetStorage(postgresEngine(pool, { detached: true }));
    super(ledger, now);
    this.ledger = ledger;
  }
}

/** The Web host's catalog: a provider's owner is billed through their account. */
const webDirectProvider: DirectProviderOwnership = async (tx, input, accountId) => {
  const row = (
    await tx.query(
      `SELECT s.account_id FROM model_providers p JOIN billing_account_subjects s
         ON s.user_id=p.owner_user_id AND s.tenant_id=p.tenant_id
       WHERE p.id=? AND p.tenant_id=?`,
      [input.providerId ?? null, input.tenantId]
    )
  ).rows[0];
  return !!row && row['account_id'] === accountId;
};

/**
 * The Web host's usage ledger over its pool: model receipts settle the
 * monthly budget in their own transaction, and non-model facts share the
 * same authority.
 */
export class WebUsageLedger extends SqlUsageStore implements NonModelUsageLedger {
  readonly monthlyBudget: MonthlyBudgetService;
  readonly reconciliation: SqlMonthlyReconciliation;
  private readonly nonModel: SqlNonModelUsageLedger;
  constructor(pool: Pool) {
    const engine = postgresEngine(pool, { detached: true });
    const monthlyBudget = new MonthlyBudgetService(pool);
    super(engine, { budget: monthlyBudget, directProvider: webDirectProvider });
    this.monthlyBudget = monthlyBudget;
    this.reconciliation = new SqlMonthlyReconciliation(engine);
    this.nonModel = new SqlNonModelUsageLedger(engine);
  }
  recordNonModel(event: NonModelUsageEvent): Promise<NonModelWriteResult> {
    return this.nonModel.recordNonModel(event);
  }
  listNonModel(tenantId: string, query?: NonModelUsagePageQuery): Promise<NonModelUsagePage> {
    return this.nonModel.listNonModel(tenantId, query);
  }
  totalsNonModel(tenantId: string, query?: NonModelUsageQuery): Promise<NonModelUsageTotals> {
    return this.nonModel.totalsNonModel(tenantId, query);
  }
  nonModelOutbox(): NonModelUsageOutboxStore {
    return this.nonModel.nonModelOutbox();
  }
}
