/**
 * EC-06b supplementary budget reconciliation — the INITIATOR-side
 * durable association ledger for a remote delegation's usage facts.
 *
 * R21: 预算保守结算后收到真实调用账单 — the adjustment is IDEMPOTENT under
 * the ORIGINAL association, and a settled conservative fact is never erased
 * by a later bill:
 *
 *  - Every usage fact is keyed by (tenant, usageKey). Recording the same
 *    key with the same association (order, budgetReference, kind, amount)
 *    replays; a divergent association CONFLICTS — never silently re-keyed
 *    (same discipline as orders, R07's rule at the ledger boundary).
 *  - `conservative` records (what the initiator settled on unknown usage —
 *    R04/R24's conservative settlement) and `actual` records (the real
 *    provider bill that arrives later) coexist forever: the adjustment is
 *    DERIVED (actual − settled), never a mutation of history. A settled
 *    budget therefore cannot erase the call-unknown / later-bill facts.
 *  - Amounts are integer minor units (cents). Floats never touch money.
 *
 * The quota/reservation ledger itself is A03's domain
 * (packages/quota/reservations) — this ledger records the DELEGATION
 * association facts the quota side consumes to adjust idempotently; no
 * cross-service transaction is assumed (delivery §2).
 */

/** One durable usage fact under a delegation's budget association. */
export interface DelegationUsageRecord {
  readonly usageKey: string;
  readonly orderKey: string | null;
  readonly budgetReference: string;
  readonly kind: 'conservative' | 'actual';
  readonly amountCents: number;
  readonly basis: string | null;
  readonly recordedAt: number;
}

export type RecordUsageOutcome =
  | { outcome: 'recorded' }
  /** Same key + same association — the standing fact answers. */
  | { outcome: 'replay' }
  /** Same key + divergent association: integrity anomaly, surfaced (R07). */
  | { outcome: 'conflict' };

/** Derived adjustment view — history is never mutated to produce it. */
export interface DelegationUsageAdjustment {
  readonly budgetReference: string;
  readonly settledCents: number;
  readonly actualCents: number;
  /** actual − settled; positive = the bill exceeds what was settled. */
  readonly deltaCents: number;
  readonly conservativeCount: number;
  readonly actualCount: number;
}

export interface DelegationUsageStore {
  /** Fail-closed probe: the v3 table must exist (this domain's migration ran). */
  initialize(): Promise<void>;
  record(
    tenantId: string,
    input: {
      usageKey: string;
      orderKey: string | null;
      budgetReference: string;
      kind: 'conservative' | 'actual';
      amountCents: number;
      basis: string | null;
    },
    now: Date
  ): Promise<RecordUsageOutcome>;
  listByReference(
    tenantId: string,
    budgetReference: string
  ): Promise<readonly DelegationUsageRecord[]>;
  adjustmentFor(tenantId: string, budgetReference: string): Promise<DelegationUsageAdjustment>;
}

/**
 * R21 facade over the usage ledger: the initiator's entry points for
 * conservative settlement and late bills. The conservative settlement of a
 * delegation is keyed `settle:{orderKey}` — idempotent per order, so a
 * re-converged settlement cannot double-record; late bills carry the
 * provider's usage key and are idempotent under the ORIGINAL association.
 */
export interface DelegationBudgetReconcilerOptions {
  readonly usage: DelegationUsageStore;
  readonly now?: () => Date;
}

export class DelegationBudgetReconciler {
  private readonly now: () => Date;

  constructor(private readonly options: DelegationBudgetReconcilerOptions) {
    this.now = options.now ?? (() => new Date());
  }

  /** Record what the initiator conservatively settled for one delegation
   *  (R04/R24: unknown usage settles conservatively; the reservation side
   *  is A03's quota domain — this records the association fact). */
  async settleConservatively(
    tenantId: string,
    input: { orderKey: string; budgetReference: string; amountCents: number; basis: string | null }
  ): Promise<RecordUsageOutcome> {
    return this.options.usage.record(
      tenantId,
      {
        usageKey: `settle:${input.orderKey}`,
        orderKey: input.orderKey,
        budgetReference: input.budgetReference,
        kind: 'conservative',
        amountCents: input.amountCents,
        basis: input.basis
      },
      this.now()
    );
  }

  /** Record a real usage bill that arrived after (or before) settlement —
   *  R21's "真实调用账单". Idempotent under the provider's usage key. */
  async recordActualBill(
    tenantId: string,
    input: {
      usageKey: string;
      budgetReference: string;
      amountCents: number;
      orderKey?: string | null;
      basis?: string | null;
    }
  ): Promise<RecordUsageOutcome> {
    return this.options.usage.record(
      tenantId,
      {
        usageKey: input.usageKey,
        orderKey: input.orderKey ?? null,
        budgetReference: input.budgetReference,
        kind: 'actual',
        amountCents: input.amountCents,
        basis: input.basis ?? null
      },
      this.now()
    );
  }

  /** The derived adjustment — settled and actual BOTH stay on record. */
  async adjustmentFor(
    tenantId: string,
    budgetReference: string
  ): Promise<DelegationUsageAdjustment> {
    return this.options.usage.adjustmentFor(tenantId, budgetReference);
  }

  async listByReference(
    tenantId: string,
    budgetReference: string
  ): Promise<readonly DelegationUsageRecord[]> {
    return this.options.usage.listByReference(tenantId, budgetReference);
  }
}
