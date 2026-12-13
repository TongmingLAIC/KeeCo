import type { ChargeAttribution } from './account-budget.js';
/** Named budget persistence operations. Parameters are bound values. */
export type BudgetOperation =
  | 'hasTenantPolicy'
  | 'isMigratedTenant'
  | 'receiptPricing'
  | 'tenantPolicy'
  | 'teamAncestors'
  | 'lockTenant'
  | 'savePeriodLimits'
  | 'activeMembers'
  | 'hasReservation'
  | 'exchangeRate'
  | 'insertReservation'
  | 'subjectPolicy'
  | 'ensurePeriod'
  | 'periodForSubject'
  | 'reservePeriod'
  | 'linkReservation'
  | 'prepareReconciliation'
  | 'reservationForRequest'
  | 'reservationPeriods'
  | 'extendReservation'
  | 'receiptForRequest'
  | 'dispatchState'
  | 'markReleased'
  | 'reservationById'
  | 'markUncertain'
  | 'receiptExempt'
  | 'settlePeriods'
  | 'finishSettlement'
  | 'reservationIdentity'
  | 'releasePeriods'
  | 'finishRelease';
// eslint-disable-next-line @typescript-eslint/no-explicit-any -- ledger rows are read by column name across the budget rules.
export type BudgetRow = Record<string, any>;
export interface BudgetStorage<Tx> {
  execute(
    tx: Tx | null,
    operation: BudgetOperation,
    values: unknown[]
  ): Promise<{ rows: BudgetRow[]; rowCount: number | null }>;
  transaction<T>(tenantId: string, work: (tx: Tx) => Promise<T>): Promise<T>;
  attribution(tx: Tx, tenantId: string, userId: string): Promise<ChargeAttribution>;
  accountPolicy(tx: Tx, tenantId: string, accountId: string): Promise<BudgetRow | undefined>;
  accountRows(tx: Tx, tenantId: string, accountId: string, month: string): Promise<BudgetRow[]>;
}
