/**
 * EC-06b R16/R24 budget seam — the delegation side of the quota ledger
 * (packages/quota/src/reservations.ts, A03's domain). NO import of
 * @keeco/quota: the port below is structural over A03's
 * BudgetReservationStore + BudgetReservationMaintenance surfaces, so the
 * composition wires A03's Memory/Pg/SQLite reservations in directly and the
 * compile-time compatibility is proven by the test importing A03's
 * MemoryBudgetReservations against this port.
 *
 * Vocabulary ruling (06b): an order's `budgetReference` NAMES the quota
 * reservation — it is the reservation id. R16's crash windows ("预算服务
 * 提交后断网或协调端崩溃") converge because the id is DERIVED, never minted:
 *
 *  - delegationReservationId(tenant, orderKey) is deterministic, so the
 *    reserve call before/after a crash, from either side of the wire, is
 *    the SAME reservation — "无第二笔预留" is a property of the identity,
 *    not of careful sequencing.
 *  - reserve is idempotent by id (same shape replays, divergent shape
 *    conflicts) — the assert-after-crash call cannot double-reserve.
 *  - An orphan reservation (its order never landed / never admitted) is
 *    REPORTED by collectOrphans, never released without end proof — R16's
 *    "孤儿可对账" is a registration, and R24's "未确认结束保持预留" bars
 *    time-based release (A03's store already keeps unsettled rows past
 *    expiry; only collectExpired reaps SETTLED rows).
 *
 * R24's three states at the TARGET accept path (verifyDelegationBudget):
 *  - funded: findPending(reference) returns the live reservation → admit
 *    proceeds. The answer is a POINT LOOKUP, never a scan: pending() is a
 *    bounded, cursorless listing, so re-calling it can only observe the same
 *    first page and a busy tenant would turn "funded" into a false
 *    'unprepared' at the page seam;
 *  - unprepared: findPending(reference) is null (or names another tenant) —
 *    either never created (initiator crashed before reserving) or already
 *    settled (it cannot fund new execution) → DURABLE reject
 *    'budget_unprepared';
 *  - unknown: the ledger call itself failed (or no ledger is wired where
 *    the order carries a reference) → throw DelegationBudgetUnavailableError
 *    — the order STAYS in 'received', the transport surfaces a transient
 *    failure, and recovery re-drives admission. Never accept on unknown,
 *    never durably reject on unknown.
 *
 * R08 vs quota, frozen (a): extendRunBudget lifts
 * the TIME authorization window (run.budget.runDeadlineMs) — the granted
 * AMOUNT stays as submitted, so a renewal today creates NO incremental
 * spend and the initiator reserves nothing new ("执行预算有、发起配额无"
 * is two budget kinds, not a gap). IF a future renewal ever grants new
 * money, each segment mints its OWN reservation under the deterministic
 * segment identity `delrs:<esc(tenant)>:<esc(orderKey)>:seg:<segmentSeq>`
 * (escape() already turns every ':' into %3A, so the `:seg:<digits>` tail
 * cannot collide with any base id; segmentSeq = the R15 persisted renewal
 * allocator's renewalSeq — a crashed replay of the same segment derives the
 * same id and reserve replays), settles/confirmsEnded independently, and
 * associates its usage facts per segment. A MUTABLE adjust(id, amount) is
 * refused: it would break the same-id-divergent-shape identity rule, the
 * full-amount uniqueness of confirmEnded's conservative settlement, the
 * append-only audit of money facts, and settle(id, actual)'s idempotency
 * judgment. Amount changes go through a new segment, never a reshaped one.
 */
import type { DelegationBudgetReconciler } from './delegation-usage.js';

/** Deterministic reservation identity — the value the initiator seals as
 *  budgetReference. Bijective under percent-escaping, so two different
 *  (tenant, orderKey) pairs can never collide onto one reservation id. */
export function delegationReservationId(tenantId: string, orderKey: string): string {
  const escape = (value: string): string => value.replaceAll('%', '%25').replaceAll(':', '%3A');
  return `delrs:${escape(tenantId)}:${escape(orderKey)}`;
}

/** Structural mirror of A03's BudgetReservation (reserve input). */
export interface DelegationBudgetReservationInput {
  readonly id: string;
  readonly tenantId: string;
  readonly bucket: string;
  readonly limit: number;
  readonly amount: number;
  readonly windowMs: number;
  readonly requestId?: string;
}

/** Structural mirror of A03's PendingBudgetReservation. */
export interface DelegationPendingReservation {
  readonly id: string;
  readonly tenantId: string;
  readonly bucket: string;
  readonly amount: number;
  readonly requestId: string | null;
}

/**
 * Structural over A03's BudgetReservationStore + BudgetReservationMaintenance
 * — implemented today by MemoryBudgetReservations and SqlBudgetReservations;
 * any divergence is a mailbox item, not a second ledger.
 */
export interface DelegationBudgetLedgerPort {
  /** Idempotent by id: same shape replays, divergent shape throws, false =
   *  over the bucket limit (never an assumed reservation). */
  reserve(input: DelegationBudgetReservationInput): Promise<boolean>;
  /** actual=null is the unconfirmed-end PROBE (never a release); a number
   *  settles; unknown actual must go through confirmEnded instead. */
  settle(id: string, actual: number | null): Promise<void>;
  /** Proof-of-end conservative settlement — charges the FULL amount. */
  confirmEnded(id: string): Promise<void>;
  /** Unsettled reservations, bounded LISTING (no cursor) — the orphan pass
   *  reports whichever rows the first page holds; funded checks must use
   *  findPending instead of re-calling this. */
  pending(limit?: number): Promise<readonly DelegationPendingReservation[]>;
  /** Exact-identity lookup: the UNSETTLED reservation under `id`, or null
   *  when absent, unknown or already settled. Mirrors A03's
   *  BudgetReservationMaintenance.findPending. */
  findPending(id: string): Promise<DelegationPendingReservation | null>;
}

/** R24 "quota 调用未知": transient, never a durable verdict. The facade
 *  lets this propagate — the order stays `received` and recovery re-drives. */
export class DelegationBudgetUnavailableError extends Error {
  constructor(
    message: string,
    readonly cause?: unknown
  ) {
    super(message);
    this.name = 'DelegationBudgetUnavailableError';
  }
}

/**
 * Target accept-path verification. `budget` absent while the order carries a
 * reference is a composition gap — fail-closed exactly like an unknown call.
 *
 * One exact-identity lookup, never a scan over pending(): that listing has no
 * cursor, so a busy tenant cannot be paged and the reference's presence must
 * be asked of the ledger directly.
 */
export async function verifyDelegationBudget(
  budget: DelegationBudgetLedgerPort | undefined,
  tenantId: string,
  budgetReference: string
): Promise<'funded' | 'unprepared'> {
  if (!budget) {
    throw new DelegationBudgetUnavailableError(
      'delegation budget ledger not wired for a referenced order'
    );
  }
  let hit: DelegationPendingReservation | null;
  try {
    hit = await budget.findPending(budgetReference);
  } catch (error) {
    throw new DelegationBudgetUnavailableError('budget ledger unreadable', error);
  }
  // The id is globally unique, so a row under it can only belong to one
  // tenant; a mismatch is an integrity anomaly, not funding.
  return hit && hit.tenantId === tenantId ? 'funded' : 'unprepared';
}

/**
 * Initiator-side R16/R24 recovery over the same ledger. Every method is
 * idempotent under the deterministic identity — a crashed coordinator
 * re-running any pass converges instead of double-booking.
 */
export interface DelegationBudgetRecoveryOptions {
  readonly budget: DelegationBudgetLedgerPort;
  /** R21 usage ledger (delegation-usage.ts) — the durable association facts. */
  readonly reconciler: DelegationBudgetReconciler;
  readonly now?: () => Date;
}

export type DelegationBudgetAssertOutcome =
  | {
      /** Created OR same-shape replay — the ledger's reserve answers both
       *  with true and callers must not need the distinction (R16: either
       *  way exactly ONE reservation stands under the id). */
      outcome: 'reserved';
    }
  /** The bucket limit is exceeded NOW — the order cannot be funded. */
  | { outcome: 'over_limit' };

export interface DelegationOrphanReport {
  readonly reservationId: string;
  readonly tenantId: string;
  readonly bucket: string;
  readonly amount: number;
  readonly requestId: string | null;
}

export class DelegationBudgetRecovery {
  private readonly now: () => Date;

  constructor(private readonly options: DelegationBudgetRecoveryOptions) {
    this.now = options.now ?? (() => new Date());
  }

  /**
   * R16 assert: (re-)drive the reservation for one dispatched order. The id
   * is derived unless the caller sealed a different reference on the wire —
   * then THAT id is asserted, so the pass never mints a second reservation
   * behind the initiator's back. Divergent shape surfaces as the ledger's
   * conflict (integrity anomaly, R07's rule at the budget boundary).
   */
  async assertReservation(
    tenantId: string,
    input: {
      orderKey: string;
      bucket: string;
      limit: number;
      amount: number;
      windowMs: number;
      /** Explicit when the sealed order carried a non-derived reference. */
      reservationId?: string;
    }
  ): Promise<DelegationBudgetAssertOutcome> {
    const id = input.reservationId ?? delegationReservationId(tenantId, input.orderKey);
    // Idempotency needs the id in hand first: one probe reserve with the
    // derived/declared id; a false (limit) or replay both come back from the
    // SAME call — the ledger's conflict throw distinguishes divergent shape.
    const first = await this.options.budget.reserve({
      id,
      tenantId,
      bucket: input.bucket,
      limit: input.limit,
      amount: input.amount,
      windowMs: input.windowMs,
      requestId: input.orderKey
    });
    if (first) return { outcome: 'reserved' };
    // false ⇒ over the bucket limit: a same-shape row replays true, and a
    // divergent shape throws the ledger's conflict — neither reaches here.
    return { outcome: 'over_limit' };
  }

  /**
   * R24 settlement WITH end proof (call this only on a terminal receipt):
   * conservatively releases the reservation (unknown actual charges the full
   * amount — confirmEnded) and records the conservative usage fact under the
   * R21 association. Late real bills ride recordActualBill separately; the
   * adjustment stays derived forever.
   */
  async settleOnEndProof(
    tenantId: string,
    input: {
      orderKey: string;
      budgetReference: string;
      amountCents: number;
      basis: string | null;
      reservationId?: string;
    }
  ): Promise<void> {
    const id = input.reservationId ?? delegationReservationId(tenantId, input.orderKey);
    await this.options.budget.confirmEnded(id);
    await this.options.reconciler.settleConservatively(tenantId, {
      orderKey: input.orderKey,
      budgetReference: input.budgetReference,
      amountCents: input.amountCents,
      basis: input.basis
    });
  }

  /**
   * R24 "确认结束但金额未知" BEFORE proof: the no-release probe. Keeps the
   * reservation exactly as it is; surfaces whether the reservation still
   * exists unsettled (true) or is missing/already settled (false).
   */
  async probeUnconfirmedEnd(reservationId: string): Promise<boolean> {
    try {
      await this.options.budget.settle(reservationId, null);
      return true;
    } catch {
      return false;
    }
  }

  /**
   * R16 orphan pass: unsettled reservations REPORTED for reconciliation —
   * released only through settleOnEndProof's end proof, never here, never on
   * time alone.
   */
  async collectOrphans(limit = 100): Promise<readonly DelegationOrphanReport[]> {
    const rows = await this.options.budget.pending(limit);
    return rows.map((row) => ({
      reservationId: row.id,
      tenantId: row.tenantId,
      bucket: row.bucket,
      amount: row.amount,
      requestId: row.requestId
    }));
  }

  /** Recording hook for R24 "无追加对账能力时登记待处理" — the basis line the
   *  composition logs when it cannot reconcile an orphan yet. */
  orphanBasis(report: DelegationOrphanReport, reason: string): string {
    return `unreconciled:${report.reservationId}:${reason}:${this.now().getTime()}`;
  }
}
