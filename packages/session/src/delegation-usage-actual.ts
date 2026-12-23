/**
 * R21 actual-bill producer (模型驱动/账单链, 2026-10-18): turns REAL
 * model-call usage into durable `kind:'actual'` facts under the delegation's
 * budget association, and drives the reservation's real-settlement true-up
 * (`DelegationBudgetLedgerPort.settle(id, actualCents)` — the reservation id
 * IS the budgetReference the initiator sealed, see delegationReservationId).
 *
 * Division of labor (this domain imports NOTHING from other domains — every
 * collaborator is a structural seam defined here):
 * - WHO calls: the composition that wraps a model client. The personal-local
 *   lane threads the existing `wrap` option of createPersonalLocalModelTarget
 *   (execution-plane) into model-gateway's createMeteredModelClient; the
 *   bridge adapts the metering recorder input (MeteredModelContext carries
 *   requestId `<runId>:<callId>`, tenantId, modelId + usage counts) onto
 *   recordCallBill below. That bridge lives at composition level (the only
 *   layer above both model-gateway and this package), not in this file. The
 *   API lane already meters through assembleModelClient/createSpendCappedRecorder.
 * - WHAT this file owns: usage counts mirror, the pricing seam, the
 *   micros→cents canonical conversion, the idempotent fact write, and the
 *   reservation true-up driver reading the facts back through adjustmentFor.
 *
 * Honesty rules:
 * - Unpriced = NO fact. costMicrosFor returning null means the bill is
 *   genuinely unknown (no pricing resolved at call time): nothing is written,
 *   the conservative settlement stands untouched, and a later bill for the
 *   same requestId simply records then — never a guessed zero.
 * - The fact is recorded BEFORE budget.settle is attempted. A settle refusal
 *   (reservation already conservatively ended, ledger unavailable) never
 *   loses the durable bill; re-running the driver replays idempotently.
 * - micros→cents rounds HALF-UP per call ((micros + 5000n) / 10000n); the
 *   result must be a canonical non-negative amount (canonicalAmountCents) —
 *   a bill outside the canonical range is REFUSED with the typed error,
 *   never clamped or truncated into a money fact.
 */

import type { DelegationUsageStore } from './delegation-usage.js';
import type { DelegationBudgetLedgerPort } from './delegation-budget-ledger.js';
import {
  canonicalAmountCents,
  DelegationNonCanonicalIntegerError
} from './delegation-canonical-integers.js';

/**
 * Structural mirror of the metering usage counts (packages/usage TokenUsage
 * narrowed to what a bill prices on). `totalTokens`, when reported, already
 * includes prompt + completion; pricing adapters decide which fields they use.
 */
export interface DelegationModelUsageCounts {
  readonly promptTokens: number;
  readonly completionTokens: number;
  readonly totalTokens?: number;
}

/** The per-call model identity a bill is priced at. */
export interface DelegationModelBillSubject {
  readonly modelId: string;
  readonly at: Date;
}

/**
 * Pricing seam — composition adapts the model catalog (resolvePricingAt /
 * computeCostMicros over the live catalog record). null = unpriced: the bill
 * is unknown, never fabricated.
 */
export interface DelegationModelBillPort {
  costMicrosFor(
    subject: DelegationModelBillSubject,
    counts: DelegationModelUsageCounts
  ): Promise<bigint | null>;
}

/** The budget association a real bill is recorded under. */
export interface DelegationBillAssociation {
  readonly tenantId: string;
  readonly budgetReference: string;
  readonly orderKey: string | null;
}

export type DelegationActualBillOutcome =
  | { outcome: 'recorded'; amountCents: number }
  | { outcome: 'replay'; amountCents: number }
  /** Same requestId under a DIVERGENT association — integrity anomaly (R07). */
  | { outcome: 'conflict'; amountCents: number }
  /** Unpriced call: no fact written, conservative settlement untouched. */
  | { outcome: 'unpriced'; amountCents: null };

/** Per-call half-up rounding: 14_999n micros → 1 cent, 15_000n → 2 cents. */
export function modelBillMicrosToCents(micros: bigint, field = 'costMicros'): number {
  if (micros < 0n) {
    throw new DelegationNonCanonicalIntegerError(
      'model bill micros is negative',
      field,
      `${micros}n`
    );
  }
  // Exact in bigint, then refused (not clamped) if the cents leave the
  // canonical safe range — e.g. 10n**20n micros cannot become a money fact.
  return canonicalAmountCents(Number((micros + 5_000n) / 10_000n), 'amountCents');
}

export interface DelegationActualBillRecorder {
  /**
   * One real model call's bill. `requestId` follows the metering convention
   * `<runId>:<callId>` and is the deterministic idempotency key — the same
   * call billed twice replays, a divergent re-association conflicts.
   */
  recordCallBill(input: {
    association: DelegationBillAssociation;
    requestId: string;
    subject: DelegationModelBillSubject;
    counts: DelegationModelUsageCounts;
  }): Promise<DelegationActualBillOutcome>;
}

export function createDelegationActualBillRecorder(deps: {
  usage: Pick<DelegationUsageStore, 'record'>;
  pricing: DelegationModelBillPort;
  now?: () => Date;
}): DelegationActualBillRecorder {
  const now = deps.now ?? (() => new Date());
  return {
    async recordCallBill(input) {
      const micros = await deps.pricing.costMicrosFor(input.subject, input.counts);
      if (micros === null) return { outcome: 'unpriced', amountCents: null };
      const amountCents = modelBillMicrosToCents(micros);
      const settled = await deps.usage.record(
        input.association.tenantId,
        {
          usageKey: `usage:${input.requestId}`,
          orderKey: input.association.orderKey,
          budgetReference: input.association.budgetReference,
          kind: 'actual',
          amountCents,
          basis: `model:${input.subject.modelId}`
        },
        now()
      );
      if (settled.outcome === 'recorded') return { outcome: 'recorded', amountCents };
      if (settled.outcome === 'replay') return { outcome: 'replay', amountCents };
      return { outcome: 'conflict', amountCents };
    }
  };
}

/**
 * R21 true-up driver: after the bill facts are durable, settle the
 * reservation with the REAL total. The number is READ from the usage ledger
 * (adjustmentFor) — never caller-supplied — so the reservation and the facts
 * cannot diverge by construction.
 *
 * Ordering contract: compositions that already proved the run ended
 * conservatively (confirmEnded charged the FULL amount) surface the quota
 * ledger's own refusal here; the facts stay recorded either way, and the
 * adjustment (deltaCents) remains the auditable truth for the reconcile path.
 */
export async function settleDelegationBudgetActual(
  budget: Pick<DelegationBudgetLedgerPort, 'settle'>,
  usage: Pick<DelegationUsageStore, 'adjustmentFor'>,
  association: { tenantId: string; budgetReference: string }
): Promise<
  | { settled: true; actualCents: number }
  | { settled: false; actualCents: 0; reason: 'no-actual-facts' }
> {
  const adjustment = await usage.adjustmentFor(association.tenantId, association.budgetReference);
  // No real bill has arrived: settling 0 would ASSERT an empty bill over a
  // conservative charge — refuse instead, the conservative state stands.
  if (adjustment.actualCount === 0) {
    return { settled: false, actualCents: 0, reason: 'no-actual-facts' };
  }
  const actualCents = canonicalAmountCents(adjustment.actualCents, 'actualCents');
  await budget.settle(association.budgetReference, actualCents);
  return { settled: true, actualCents };
}
