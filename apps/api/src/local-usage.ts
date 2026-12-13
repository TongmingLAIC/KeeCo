import { openSqliteMonthlyBudget } from './storage/budget-store-sqlite.js';
import type { SqliteDatabase } from '@keeco/storage/local';
import {
  UsageMeter,
  ResilientUsageStore,
  UsageOutboxFlusher,
  MonthlyQuotaReconciler,
  SqlMonthlyReconciliation,
  SqlUsageOutbox,
  type UsageLookup
} from '@keeco/usage';
import { sqliteEngine } from '@keeco/storage/driver';
import { openSqliteUsageStore } from './storage/usage-store-sqlite.js';

const lookups = new WeakMap<SqliteDatabase, UsageLookup>();
export function configureLocalUsageLookup(database: SqliteDatabase, lookup: UsageLookup) {
  lookups.set(database, lookup);
}

const ledgers = new WeakMap<SqliteDatabase, Promise<UsageMeter>>();
/** One ledger, outbox and delivery loop per application database. */
export function localUsageMeter(database: SqliteDatabase): Promise<UsageMeter> {
  const existing = ledgers.get(database);
  if (existing) return existing;
  const opening = (async () => {
    const budget = await openSqliteMonthlyBudget(database);
    const ledger = await openSqliteUsageStore(database, budget);
    const outbox = new SqlUsageOutbox(sqliteEngine(database));
    const flusher = new UsageOutboxFlusher(outbox, ledger);
    database.beforeClose(() => flusher.close());
    flusher.start();
    const reconciliation = new SqlMonthlyReconciliation(budget.storage.engine);
    const meter = new UsageMeter(
      new ResilientUsageStore(ledger, outbox),
      {
        pricingFor: async ({ tenantId, modelCatalogId, modelId, providerId }) => {
          const row = (
            await database.query(
              `SELECT pricing FROM models WHERE tenant_id=?1
          AND NOT deleted AND ((?2 IS NOT NULL AND id=?2) OR (?2 IS NULL AND model_id=?3 AND provider_id=?4)) ORDER BY id LIMIT 1`,
              [tenantId, modelCatalogId, modelId, providerId ?? null]
            )
          ).rows[0];
          return typeof row?.['pricing'] === 'string' ? JSON.parse(row['pricing']) : null;
        }
      },
      budget.service,
      () => new Date(),
      reconciliation
    );
    const reconciler = new MonthlyQuotaReconciler(
      reconciliation,
      budget.service,
      meter,
      (request) =>
        lookups.get(database)?.(request) ??
        Promise.resolve({ status: 'manual', code: 'usage_lookup_unavailable' })
    );
    database.beforeClose(() => reconciler.close());
    reconciler.start();
    return meter;
  })();
  ledgers.set(database, opening);
  void opening.catch(() => {
    if (ledgers.get(database) === opening) ledgers.delete(database);
  });
  return opening;
}
