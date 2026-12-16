import type { Pool } from 'pg';
import { AccountParticipationService } from '@keeco/identity';
import type { StorageTransaction } from '@keeco/storage';
import {
  usageLabelKey,
  type UsageLabelRef,
  type UsageLabels,
  type UsageStatisticsHost,
  type UsageStatisticsReader,
  type UsageTraceDetail
} from './usage-statistics-store.js';

/** A member's own budget view for a billing period. */
export interface MemberBudget {
  userView(tenantId: string, userId: string, month?: string): Promise<unknown>;
  /** The same view read on the caller's transaction. */
  userViewInTransaction(
    tx: StorageTransaction,
    tenantId: string,
    userId: string,
    month?: string
  ): Promise<unknown>;
}

/** The catalog lookups usage labels need; either host's model catalog store has them. */
export interface UsageLabelCatalog {
  readRecord(
    reader: UsageStatisticsReader,
    kind: UsageLabelRef['kind'],
    tenantId: string,
    id: string
  ): Promise<{ readonly name?: unknown } | null>;
}

const displayName = (name: unknown): string | null => {
  if (typeof name === 'string') return name || null;
  if (name && typeof name === 'object') {
    const localized = name as { zh?: unknown; en?: unknown };
    for (const value of [localized.zh, localized.en])
      if (typeof value === 'string' && value) return value;
  }
  return null;
};

/** Names from the host's model catalog, which may not be open yet. */
export function catalogUsageLabels(catalog: () => UsageLabelCatalog | null): UsageLabels {
  return async (reader, refs) => {
    const labels = new Map<string, string>();
    const store = catalog();
    if (!store) return labels;
    for (const ref of refs) {
      const record = await store.readRecord(reader, ref.kind, ref.tenantId, ref.id);
      const name = displayName(record?.name);
      if (name) labels.set(usageLabelKey(ref), name);
    }
    return labels;
  };
}

const traceDetail = (row: Record<string, unknown>): UsageTraceDetail => ({
  statusCode: row['statusCode'] == null ? null : Number(row['statusCode']),
  latencyMs: row['latencyMs'] == null ? null : Number(row['latencyMs']),
  errorReason: row['errorReason'] == null ? null : String(row['errorReason'])
});

/** The Web host: account participation, the gateway's request traces and the Web budget. */
export function webUsageStatisticsHost(
  pool: Pool,
  budget: MemberBudget,
  labels: UsageLabels
): UsageStatisticsHost {
  return {
    labels,
    // The account directory is read on its own connection; the budget below is not.
    async selfFilter(_reader, _tenantId, userId) {
      const accountId = await new AccountParticipationService(pool).accountOfUser(userId);
      return accountId ? { accountId } : null;
    },
    memberQuota: (tx, tenantId, userId, period) =>
      budget.userViewInTransaction(tx, tenantId, userId, period),
    async traces(reader, tenantId, requests) {
      const traces = new Map<string, UsageTraceDetail>();
      if (!requests.length) return traces;
      const users = new Map(requests.map((request) => [request.requestId, request.userId]));
      for (const row of (
        await reader.query(
          `SELECT request_id,user_id,status_code,latency_ms,error_reason FROM request_traces
            WHERE tenant_id=? AND request_id IN (${requests.map(() => '?').join(',')})`,
          [tenantId, ...requests.map((request) => request.requestId)]
        )
      ).rows)
        if (row['user_id'] !== null && users.get(String(row['request_id'])) === row['user_id'])
          traces.set(
            String(row['request_id']),
            traceDetail({
              statusCode: row['status_code'],
              latencyMs: row['latency_ms'],
              errorReason: row['error_reason']
            })
          );
      return traces;
    }
  };
}

/** The desktop host: its owner or a linked account member, the local data traces and the local budget. */
export function localUsageStatisticsHost(
  budget: MemberBudget,
  labels: UsageLabels
): UsageStatisticsHost {
  return {
    labels,
    async selfFilter(reader, tenantId, userId) {
      const owner = (
        await reader.query(
          `SELECT 1 FROM host_owners o JOIN identity_users u ON u.id=o.owner_user_id
            WHERE o.tenant_id=? AND o.owner_user_id=? AND u.status='active'`,
          [tenantId, userId]
        )
      ).rows[0];
      if (owner) return { userId };
      const membership = (
        await reader.query(
          `SELECT m.account_id FROM identity_account_memberships m JOIN identity_users u ON u.id=m.user_id
            WHERE u.tenant_id=? AND u.id=? AND u.status='active'`,
          [tenantId, userId]
        )
      ).rows[0];
      return membership ? { accountId: String(membership['account_id']) } : null;
    },
    memberQuota: (tx, tenantId, userId, period) =>
      budget.userViewInTransaction(tx, tenantId, userId, period),
    async traces(reader, tenantId, requests) {
      const traces = new Map<string, UsageTraceDetail>();
      if (!requests.length) return traces;
      // Receipts may predate the local trace table.
      if (
        !(
          await reader.query(
            "SELECT 1 FROM sqlite_master WHERE type='table' AND name='data_model_traces'"
          )
        ).rows.length
      )
        return traces;
      const users = new Map(requests.map((request) => [request.requestId, request.userId]));
      for (const row of (
        await reader.query(
          `SELECT request_id,record FROM data_model_traces
            WHERE request_id IN (${requests.map(() => '?').join(',')})`,
          requests.map((request) => request.requestId)
        )
      ).rows) {
        const record = JSON.parse(String(row['record'])) as Record<string, unknown>;
        if (
          record['tenantId'] === tenantId &&
          typeof record['userId'] === 'string' &&
          record['userId'] === users.get(String(row['request_id']))
        )
          traces.set(String(row['request_id']), traceDetail(record));
      }
      return traces;
    }
  };
}
