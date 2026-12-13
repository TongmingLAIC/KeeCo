import { newEntityId } from '@keeco/ids';
import type { StorageEngine, StorageTransaction } from '@keeco/storage/driver';
import { reservationRow } from './budget-store.js';
import type { MonthlyBudgetEngine } from './monthly-budget-engine.js';
import { decimalToPicos, formatPicos } from './money.js';
import type { UsageMeter } from './service.js';
import type { TokenUsage, UsageEventInput } from './types.js';

export type RecoveryReceipt = Omit<UsageEventInput, 'costMicros' | 'costDecimal' | 'currency'>;
export interface ReconciliationContext {
  event: Omit<RecoveryReceipt, 'status' | 'errorCode' | 'usage'>;
  providerTenantId: string;
  upstreamModel: string;
}
export interface UsageLookupRequest {
  context: ReconciliationContext;
  upstreamRequestId: string;
}
export type UsageLookupResult =
  | { status: 'confirmed'; usage: TokenUsage; evidence: string }
  | { status: 'pending' | 'manual'; code: string };
export type UsageLookup = (request: UsageLookupRequest) => Promise<UsageLookupResult>;

export interface ReconciliationClaim {
  id: string;
  tenant_id: string;
  request_id: string;
  dispatch_state: string;
  reconciliation_context: ReconciliationContext | null;
  recovery_receipt: RecoveryReceipt | null;
  upstream_request_id: string | null;
  reconciliation_lease: string;
  reconciliation_attempts: number;
}

const PENDING = "state IN ('reserved','uncertain')";
const DUE = `${PENDING} AND reconciliation_state IN ('pending','retry') AND reconciliation_next_at<=?
  AND (reconciliation_lease_until IS NULL OR reconciliation_lease_until<?)`;

/**
 * Dispatch and reconciliation progress of reservations, for every host. Each
 * write is one conditional statement, or follows a write to the same row, so
 * it applies to the reservation as committed and never undoes a settlement.
 */
export class SqlMonthlyReconciliation {
  constructor(private readonly engine: StorageEngine) {}

  async markDispatched(tenantId: string, requestId: string): Promise<void> {
    const result = await this.engine.query(
      `UPDATE monthly_quota_reservations SET dispatch_state='dispatched',updated_at=?
       WHERE tenant_id=? AND request_id=? AND state='reserved' AND dispatch_state='prepared'
       RETURNING id`,
      [new Date().toISOString(), tenantId, requestId]
    );
    if (!result.rows.length)
      throw Object.assign(new Error('billing_dispatch_expired'), {
        code: 'billing_dispatch_expired',
        httpStatus: 409
      });
  }

  async observeResponse(
    tenantId: string,
    requestId: string,
    upstreamRequestId: string
  ): Promise<void> {
    if (!/^[\x21-\x7e]{1,256}$/.test(upstreamRequestId)) return;
    await this.engine.query(
      `UPDATE monthly_quota_reservations SET upstream_request_id=?
       WHERE tenant_id=? AND request_id=? AND dispatch_state='dispatched'
       AND (upstream_request_id IS NULL OR upstream_request_id=?)`,
      [upstreamRequestId, tenantId, requestId, upstreamRequestId]
    );
  }

  async saveReceipt(receipt: RecoveryReceipt): Promise<void> {
    await this.engine.transact(async (tx) => {
      const row = (
        await tx.query(
          `UPDATE monthly_quota_reservations SET updated_at=updated_at
           WHERE tenant_id=? AND request_id=? AND ${PENDING}
           RETURNING reconciliation_context,recovery_receipt`,
          [receipt.tenantId, receipt.requestId]
        )
      ).rows[0];
      if (!row) return;
      const { reconciliation_context: context, recovery_receipt: previous } = reservationRow(row);
      if (
        (context as ReconciliationContext | null)?.event?.id !== receipt.id ||
        (previous && (previous as RecoveryReceipt).errorCode !== 'usage_unavailable')
      )
        return;
      await tx.query(
        `UPDATE monthly_quota_reservations SET recovery_receipt=?,reconciliation_next_at=?,
         reconciliation_state='pending',reconciliation_error=NULL WHERE tenant_id=? AND request_id=?`,
        [JSON.stringify(receipt), new Date().toISOString(), receipt.tenantId, receipt.requestId]
      );
    });
  }

  /** Each due row is claimed by a statement that re-checks it is still due and unleased. */
  async claim(limit = 25): Promise<ReconciliationClaim[]> {
    if (!Number.isInteger(limit) || limit < 1 || limit > 1000)
      throw new Error('invalid_reconciliation_limit');
    const now = new Date().toISOString();
    const lease = newEntityId();
    const due = (
      await this.engine.query(
        `SELECT id FROM monthly_quota_reservations WHERE ${DUE}
         ORDER BY reconciliation_next_at,id LIMIT ?`,
        [now, now, limit]
      )
    ).rows;
    const claimed: ReconciliationClaim[] = [];
    for (const { id } of due) {
      const row = (
        await this.engine.query(
          `UPDATE monthly_quota_reservations SET reconciliation_lease=?,reconciliation_lease_until=?,
           reconciliation_attempts=reconciliation_attempts+1 WHERE id=? AND ${DUE} RETURNING *`,
          [lease, new Date(Date.parse(now) + 600_000).toISOString(), id!, now, now]
        )
      ).rows[0];
      if (row) claimed.push(reservationRow(row) as ReconciliationClaim);
    }
    return claimed;
  }

  async finish(
    id: string,
    lease: string,
    state: 'done' | 'retry' | 'manual',
    code: string | null,
    attempts: number
  ): Promise<'done' | 'retry' | 'manual' | undefined> {
    const now = Date.now();
    const terminal = "state IN ('settled','released')";
    const result = await this.engine.query(
      `UPDATE monthly_quota_reservations SET reconciliation_state=CASE WHEN ${terminal} THEN 'done' ELSE ? END,
       reconciliation_error=CASE WHEN ${terminal} THEN ? ELSE ? END,
       reconciliation_next_at=?,reconciliation_lease=NULL,reconciliation_lease_until=NULL
       ${state === 'done' ? ',reconciled_at=?' : ''}
       WHERE id=? AND reconciliation_lease=? RETURNING reconciliation_state`,
      [
        state,
        state === 'done' ? code : null,
        code,
        new Date(now + Math.min(3_600_000, 30_000 * 2 ** Math.min(attempts - 1, 7))).toISOString(),
        ...(state === 'done' ? [new Date(now).toISOString()] : []),
        id,
        lease
      ]
    );
    return result.rows[0]?.['reconciliation_state'] as 'done' | 'retry' | 'manual' | undefined;
  }

  async list(tenantId: string, after: string | null = null) {
    const items = (
      await this.engine.query(
        `SELECT id,request_id,user_id,account_id,state,estimated_cost,created_at,dispatch_state,
         upstream_request_id,reconciliation_state,reconciliation_attempts,reconciliation_error,
         reconciliation_next_at,reconciled_at
         FROM monthly_quota_reservations WHERE tenant_id=? AND ${PENDING}
         AND (CAST(? AS TEXT) IS NULL OR id>?) ORDER BY id LIMIT 201`,
        [tenantId, after, after]
      )
    ).rows;
    const groups = new Map<string, { count: number; reserved: bigint }>();
    for (const row of (
      await this.engine.query(
        `SELECT reconciliation_state,estimated_cost FROM monthly_quota_reservations
         WHERE tenant_id=? AND ${PENDING}`,
        [tenantId]
      )
    ).rows) {
      const group = groups.get(String(row['reconciliation_state'])) ?? { count: 0, reserved: 0n };
      group.count++;
      group.reserved += decimalToPicos(String(row['estimated_cost']));
      groups.set(String(row['reconciliation_state']), group);
    }
    return {
      items: items.slice(0, 200),
      nextCursor: items.length > 200 ? String(items[199]!['id']) : null,
      summary: Array.from(groups, ([state, group]) => ({
        reconciliation_state: state,
        count: group.count,
        reserved_cost: formatPicos(group.reserved)
      }))
    };
  }
}

export type MonthlyReconciliationStore = Pick<
  SqlMonthlyReconciliation,
  'markDispatched' | 'observeResponse' | 'saveReceipt' | 'claim' | 'finish' | 'list'
>;

export class MonthlyQuotaReconciler {
  private timer: ReturnType<typeof setInterval> | undefined;
  private inFlight: Promise<void> | undefined;
  private closed = false;
  constructor(
    private readonly store: MonthlyReconciliationStore,
    private readonly monthly: Pick<
      MonthlyBudgetEngine<StorageTransaction>,
      'recoverStoredReceipt' | 'releaseUndispatched'
    >,
    private readonly meter: UsageMeter,
    private readonly lookup?: UsageLookup,
    private readonly onError?: (message: string) => void
  ) {}

  flushOnce(): Promise<void> {
    if (this.closed) return Promise.resolve();
    this.inFlight ??= this.flush().finally(() => {
      this.inFlight = undefined;
    });
    return this.inFlight;
  }

  private async flush(): Promise<void> {
    for (const row of await this.store.claim()) {
      let outcome: 'done' | 'retry' | 'manual' = 'done';
      let code: string | null = null;
      try {
        if (!(await this.monthly.recoverStoredReceipt(row.tenant_id, row.request_id))) {
          if (row.dispatch_state === 'prepared') {
            await this.monthly.releaseUndispatched(row.tenant_id, row.id);
          } else if (
            row.recovery_receipt &&
            row.recovery_receipt.errorCode !== 'usage_unavailable'
          ) {
            await this.meter.record(row.recovery_receipt);
          } else if (!row.reconciliation_context || !row.upstream_request_id || !this.lookup) {
            outcome = 'manual';
            code = !row.upstream_request_id
              ? 'upstream_request_id_missing'
              : 'usage_lookup_unavailable';
          } else {
            const result = await this.lookup({
              context: row.reconciliation_context,
              upstreamRequestId: row.upstream_request_id
            });
            if (result.status === 'confirmed') {
              const receipt: RecoveryReceipt = {
                ...row.reconciliation_context.event,
                status: row.recovery_receipt?.status ?? 'failed',
                errorCode: 'usage_reconciled',
                usage: result.usage
              };
              await this.store.saveReceipt(receipt);
              await this.meter.record(receipt);
              code = result.evidence;
            } else {
              outcome = result.status === 'manual' ? 'manual' : 'retry';
              code = result.code;
            }
          }
          if (
            outcome === 'done' &&
            !(await this.monthly.recoverStoredReceipt(row.tenant_id, row.request_id))
          ) {
            outcome = 'retry';
            code = 'billing_receipt_unconfirmed';
          }
        }
      } catch (error) {
        const errorCode = (error as { code?: unknown })?.code;
        code =
          typeof errorCode === 'string' && /^[a-z_]{1,80}$/.test(errorCode)
            ? errorCode
            : 'reconciliation_failed';
        outcome = 'retry';
      }
      if (outcome === 'retry' && row.reconciliation_attempts >= 12) outcome = 'manual';
      const persisted = await this.store.finish(
        row.id,
        row.reconciliation_lease,
        outcome,
        code,
        row.reconciliation_attempts
      );
      if (persisted === 'manual')
        this.onError?.(
          `monthly_quota_reconciliation_manual requestId=${row.request_id} code=${code}`
        );
    }
  }

  start(): void {
    if (this.closed || this.timer) return;
    const tick = () => {
      void this.flushOnce().catch(() => this.onError?.('monthly_quota_reconciliation_failed'));
    };
    this.timer = setInterval(tick, 30_000);
    this.timer.unref?.();
    tick();
  }
  stop(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = undefined;
  }
  async close(): Promise<void> {
    this.closed = true;
    this.stop();
    await this.inFlight;
  }
}
