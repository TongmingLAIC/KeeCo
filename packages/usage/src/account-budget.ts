import {
  StorageEngineError,
  type EngineValue,
  type StorageTransaction
} from '@keeco/storage/driver';
import { MonthlyBudgetError } from './budget-error.js';
import { decimalToPicos } from './money.js';
import type { BudgetRow } from './monthly-budget-storage.js';

/** A source references its existing authoritative owner; it is not a wallet ID. */
export interface FundingSource {
  kind: 'enterprise' | 'account';
  ownerId: string;
}
export interface ChargeAttribution {
  accountId: string;
  fundingSource: FundingSource;
}

/** The legacy member is only a proof of current eligibility, never the billed person. */
export async function resolveBudgetAccount(
  tx: StorageTransaction,
  tenantId: string,
  userId: string,
  expectedAccountId?: string
): Promise<ChargeAttribution> {
  const { rows } = await tx.query(
    `SELECT m.id AS membership_id,m.linked_at_epoch,m.account_id,s.account_id AS historical_account,t.kind
     FROM identity_account_memberships m
     JOIN identity_accounts a ON a.id=m.account_id AND a.status='active'
     JOIN identity_users u ON u.id=m.user_id AND u.tenant_id=m.tenant_id AND u.status='active'
     JOIN identity_tenants t ON t.id=m.tenant_id AND t.status='active'
     LEFT JOIN billing_account_subjects s ON s.user_id=m.user_id AND s.tenant_id=m.tenant_id
     WHERE m.user_id=? AND m.tenant_id=? AND m.status='linked' LIMIT 2`,
    [userId, tenantId]
  );
  const row = rows[0];
  if (!row || rows.length !== 1) throw new MonthlyBudgetError('billing_subject_unavailable', 403);
  // Some membership writers only persist the link instant. Never fall back from an assigned ID.
  const withoutId = row['membership_id'] === null;
  const binding = withoutId ? row['linked_at_epoch'] : row['membership_id'];
  if (typeof binding !== 'string' || !binding.trim())
    throw new MonthlyBudgetError('billing_subject_unavailable', 403);
  const accountId = String(row['account_id']);
  // The charge stays bound to this membership, account, user and tenant until commit.
  try {
    await tx.guard([
      {
        sql: `SELECT id FROM identity_account_memberships
          WHERE ${withoutId ? 'id IS NULL AND linked_at_epoch=?' : 'id=?'}
            AND user_id=? AND tenant_id=? AND account_id=? AND status='linked'`,
        params: [binding, userId, tenantId, accountId],
        expectRows: 1
      },
      {
        sql: "SELECT id FROM identity_accounts WHERE id=? AND status='active'",
        params: [accountId],
        expectRows: 1
      },
      {
        sql: "SELECT id FROM identity_users WHERE id=? AND tenant_id=? AND status='active'",
        params: [userId, tenantId],
        expectRows: 1
      },
      {
        sql: "SELECT id FROM identity_tenants WHERE id=? AND status='active'",
        params: [tenantId],
        expectRows: 1
      }
    ]);
  } catch (error) {
    if (error instanceof StorageEngineError && error.code === 'engine_expectation_failed')
      throw new MonthlyBudgetError('billing_subject_unavailable', 403);
    throw error;
  }
  if (
    row['historical_account'] !== accountId ||
    (expectedAccountId && expectedAccountId !== accountId)
  )
    throw new MonthlyBudgetError('billing_account_attribution_conflict', 409);
  return {
    accountId,
    fundingSource:
      row['kind'] === 'personal'
        ? { kind: 'account', ownerId: accountId }
        : { kind: 'enterprise', ownerId: tenantId }
  };
}

export const POLICY_COLUMNS =
  'p.id,p.tenant_id,p.subject_type,p.subject_id,p.token_limit,p.cost_limit,p.warning_levels,p.overage_policy,p.temporary_allowance_tokens,p.temporary_allowance_cost,p.status,p.updated_by,p.created_at,p.updated_at';

/** A policy row as every reader sees it: the thresholds are a number array. */
export function policyRow(row: Record<string, EngineValue>): BudgetRow {
  const { warning_levels: levels, ...rest } = row;
  return { ...rest, warning_thresholds: JSON.parse(String(levels)) as number[] };
}

/** Preserve legacy policy rows. Conflicting grants require an explicit account policy. */
export async function accountBudgetPolicy(
  tx: StorageTransaction,
  tenantId: string,
  accountId: string
): Promise<BudgetRow | undefined> {
  const own = (
    await tx.query(
      `SELECT ${POLICY_COLUMNS} FROM monthly_quota_policies p WHERE p.tenant_id=? AND p.subject_type='account' AND p.subject_id=?`,
      [tenantId, accountId]
    )
  ).rows[0];
  if (own) return policyRow(own);
  const rows = (
    await tx.query(
      `SELECT ${POLICY_COLUMNS} FROM monthly_quota_policies p JOIN billing_account_subjects s
     ON s.tenant_id=p.tenant_id AND s.user_id=p.subject_id
     WHERE p.tenant_id=? AND p.subject_type='user' AND s.account_id=? ORDER BY p.id`,
      [tenantId, accountId]
    )
  ).rows.map(policyRow);
  const fields = [
    'token_limit',
    'cost_limit',
    'temporary_allowance_tokens',
    'temporary_allowance_cost',
    'overage_policy',
    'status',
    'warning_thresholds'
  ];
  if (
    rows.some((row) =>
      fields.some((field) => JSON.stringify(row[field]) !== JSON.stringify(rows[0]![field]))
    )
  )
    throw new MonthlyBudgetError('billing_legacy_policy_conflict', 409);
  return rows[0];
}

/** Historical rows remain authoritative for old consumption and late receipts.
 * New account rows contain only new consumption. Summing these disjoint rows
 * avoids copying balances and keeps outstanding old reservations effective. */
export async function accountBudgetRows(
  tx: StorageTransaction,
  tenantId: string,
  accountId: string,
  month: string
): Promise<BudgetRow[]> {
  return (
    await tx.query(
      `SELECT q.* FROM monthly_quotas q WHERE q.tenant_id=? AND q.month=? AND
     ((q.subject_type='account' AND q.subject_id=?) OR
      (q.subject_type='user' AND EXISTS (SELECT 1 FROM billing_account_subjects s
        WHERE s.tenant_id=q.tenant_id AND s.user_id=q.subject_id AND s.account_id=?)))
     ORDER BY q.subject_type,q.id`,
      [tenantId, month, accountId, accountId]
    )
  ).rows;
}

export function accountBudgetTotals(rows: readonly BudgetRow[]) {
  return rows.reduce(
    (sum, row) => ({
      usedTokens: sum.usedTokens + BigInt(row.used_tokens),
      usedCost: sum.usedCost + decimalToPicos(row.used_cost),
      reservedTokens: sum.reservedTokens + BigInt(row.reserved_tokens),
      reservedCost: sum.reservedCost + decimalToPicos(row.reserved_cost)
    }),
    { usedTokens: 0n, usedCost: 0n, reservedTokens: 0n, reservedCost: 0n }
  );
}

/** Preserve a historical period's effective limit, never add member limits. */
export function accountBudgetLimit(
  rows: readonly BudgetRow[],
  fallback: { tokens: bigint; cost: bigint }
) {
  const own = rows.find((row) => row.subject_type === 'account');
  if (own) return { tokens: BigInt(own.token_limit), cost: decimalToPicos(own.cost_limit) };
  if (!rows.length) return fallback;
  if (
    rows.some(
      (row) =>
        String(row.token_limit) !== String(rows[0]!.token_limit) ||
        row.cost_limit !== rows[0]!.cost_limit
    )
  )
    throw new MonthlyBudgetError('billing_legacy_limit_conflict', 409);
  return { tokens: BigInt(rows[0]!.token_limit), cost: decimalToPicos(rows[0]!.cost_limit) };
}
