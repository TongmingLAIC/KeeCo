import { mkdtemp, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { beforeEach, afterEach, describe, expect, it } from 'vitest';
import { SqliteDatabase } from '@keeco/storage';
import { MemoryBudgetReservations } from '../packages/quota/src/reservations.js';
import { openSqliteDelegationInboxStore } from '../packages/plugins/src/modules/sessions/service/src/delegation-inbox-store.js';
import { openSqliteDelegationOutboxStore } from '../packages/plugins/src/modules/sessions/service/src/delegation-outbox-store.js';
import {
  openSqliteDelegationUsageStore,
  type SqlDelegationUsageStore
} from '../packages/plugins/src/modules/sessions/service/src/delegation-usage-store.js';
import {
  createDelegationActualBillRecorder,
  modelBillMicrosToCents,
  settleDelegationBudgetActual,
  type DelegationModelBillPort
} from '../packages/plugins/src/modules/sessions/service/src/delegation-usage-actual.js';
import { DelegationNonCanonicalIntegerError } from '../packages/plugins/src/modules/sessions/service/src/delegation-canonical-integers.js';

const T0 = new Date('2026-10-18T04:00:00.000Z');

/**
 * R21 actual-bill chain (模型驱动/账单链): real model-call usage → durable
 * `kind:'actual'` facts under the delegation's budget association →
 * reservation true-up through the structural budget port. The recorder owns
 * NO pricing logic — the port decides priced/unpriced, and unpriced writes
 * nothing (never a guessed zero over a conservative charge).
 *
 * The micros→cents conversion is pinned at the cent boundary (half-up per
 * call) and at BOTH canonical refusals: negative micros and a cents value
 * outside the safe-integer range are typed errors, never clamped money.
 */
describe('execution: personal local delegation actual bills (R21 model usage → reservation true-up)', () => {
  let directory: string;
  let database: SqliteDatabase;
  let usage: SqlDelegationUsageStore;

  const pricing = (micros: bigint | null): DelegationModelBillPort => ({
    costMicrosFor: async () => micros
  });
  const association = {
    tenantId: 'tenant-9',
    budgetReference: 'resv-bill',
    orderKey: 'delegation:del_bill'
  };

  beforeEach(async () => {
    directory = await mkdtemp(join(tmpdir(), 'keeco-delegation-usage-actual-'));
    database = await SqliteDatabase.open(join(directory, 'bills.db'));
    // 'delegations' domain chain: v1 inbox → v2 outbox → v3 usage.
    await openSqliteDelegationInboxStore(database);
    await openSqliteDelegationOutboxStore(database);
    usage = await openSqliteDelegationUsageStore(database);
  });

  afterEach(async () => {
    try {
      await database.close();
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });

  it('micros→cents rounds half-up per call and refuses non-canonical money', () => {
    expect(modelBillMicrosToCents(0n)).toBe(0);
    expect(modelBillMicrosToCents(4_999n)).toBe(0);
    expect(modelBillMicrosToCents(5_000n)).toBe(1);
    expect(modelBillMicrosToCents(14_999n)).toBe(1);
    expect(modelBillMicrosToCents(15_000n)).toBe(2);
    expect(modelBillMicrosToCents(12_345_678n)).toBe(1235);
    // 1e20 micros → 1e16 cents: outside the safe-integer range — refused,
    // never clamped into a money fact.
    expect(() => modelBillMicrosToCents(10n ** 20n)).toThrow(DelegationNonCanonicalIntegerError);
    expect(() => modelBillMicrosToCents(-1n)).toThrow(DelegationNonCanonicalIntegerError);
  });

  it('a priced call records exactly one durable actual fact with the call identity as key', async () => {
    const recorder = createDelegationActualBillRecorder({
      usage,
      pricing: pricing(12_345_678n),
      now: () => T0
    });
    const outcome = await recorder.recordCallBill({
      association,
      requestId: 'run_bill1:call_1',
      subject: { modelId: 'glm-5.3', at: T0 },
      counts: { promptTokens: 1200, completionTokens: 340, totalTokens: 1540 }
    });
    expect(outcome).toEqual({ outcome: 'recorded', amountCents: 1235 });
    const rows = await usage.listByReference('tenant-9', 'resv-bill');
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      usageKey: 'usage:run_bill1:call_1',
      orderKey: 'delegation:del_bill',
      budgetReference: 'resv-bill',
      kind: 'actual',
      amountCents: 1235,
      basis: 'model:glm-5.3'
    });
  });

  it('an unpriced call writes nothing — the conservative settlement stands untouched', async () => {
    const recorder = createDelegationActualBillRecorder({
      usage,
      pricing: pricing(null),
      now: () => T0
    });
    const outcome = await recorder.recordCallBill({
      association,
      requestId: 'run_bill2:call_1',
      subject: { modelId: 'glm-5.3', at: T0 },
      counts: { promptTokens: 10, completionTokens: 5 }
    });
    expect(outcome).toEqual({ outcome: 'unpriced', amountCents: null });
    expect(await usage.listByReference('tenant-9', 'resv-bill')).toHaveLength(0);
  });

  it('same call re-billed replays; a divergent re-association conflicts — one row either way', async () => {
    const recorder = createDelegationActualBillRecorder({
      usage,
      pricing: pricing(50_000n),
      now: () => T0
    });
    const call = {
      requestId: 'run_bill3:call_7',
      subject: { modelId: 'glm-5.3', at: T0 },
      counts: { promptTokens: 8, completionTokens: 2 }
    };
    expect(await recorder.recordCallBill({ association, ...call })).toEqual({
      outcome: 'recorded',
      amountCents: 5
    });
    expect(await recorder.recordCallBill({ association, ...call })).toEqual({
      outcome: 'replay',
      amountCents: 5
    });
    expect(
      await recorder.recordCallBill({
        association: { ...association, budgetReference: 'resv-other' },
        ...call
      })
    ).toEqual({ outcome: 'conflict', amountCents: 5 });
    expect(await usage.listByReference('tenant-9', 'resv-bill')).toHaveLength(1);
    expect(await usage.listByReference('tenant-9', 'resv-other')).toHaveLength(0);
  });

  it('the true-up driver settles with the LEDGER total, and refuses to assert an empty bill', async () => {
    const settled: Array<{ id: string; amount: number | null }> = [];
    const budget = {
      settle: async (id: string, amount: number | null) => {
        settled.push({ id, amount });
      }
    };
    // No facts yet: settling 0 would assert an empty bill over a conservative
    // charge — the driver refuses instead.
    expect(
      await settleDelegationBudgetActual(budget, usage, {
        tenantId: 'tenant-9',
        budgetReference: 'resv-bill'
      })
    ).toEqual({ settled: false, actualCents: 0, reason: 'no-actual-facts' });
    expect(settled).toHaveLength(0);

    const recorder = createDelegationActualBillRecorder({
      usage,
      pricing: pricing(123_456_789n),
      now: () => T0
    });
    await recorder.recordCallBill({
      association,
      requestId: 'run_bill4:call_1',
      subject: { modelId: 'glm-5.3', at: T0 },
      counts: { promptTokens: 100, completionTokens: 40 }
    });
    await recorder.recordCallBill({
      association,
      requestId: 'run_bill4:call_2',
      subject: { modelId: 'glm-5.3', at: T0 },
      counts: { promptTokens: 100, completionTokens: 40 }
    });
    // 123_456_789n → 12346 cents per call; the reservation gets the SUM read
    // back from the ledger, never a caller-supplied number.
    expect(
      await settleDelegationBudgetActual(budget, usage, {
        tenantId: 'tenant-9',
        budgetReference: 'resv-bill'
      })
    ).toEqual({ settled: true, actualCents: 24692 });
    expect(settled).toEqual([{ id: 'resv-bill', amount: 24692 }]);
    // Re-running the driver after the facts are durable replays the same
    // settlement — the write is idempotent at the association level.
    expect(
      await settleDelegationBudgetActual(budget, usage, {
        tenantId: 'tenant-9',
        budgetReference: 'resv-bill'
      })
    ).toEqual({ settled: true, actualCents: 24692 });
    expect(settled).toHaveLength(2);
  });

  it('the structural budget port claim: A03 reservations true-up end to end', async () => {
    const budget = new MemoryBudgetReservations();
    expect(
      await budget.reserve({
        id: 'resv-bill',
        tenantId: 'tenant-9',
        bucket: 'delegation',
        limit: 10_000,
        amount: 2000,
        windowMs: 3_600_000
      })
    ).toBe(true);
    const pendingBefore = await budget.pending(100);
    expect(pendingBefore.some((row) => row.id === 'resv-bill' && row.tenantId === 'tenant-9')).toBe(
      true
    );
    const recorder = createDelegationActualBillRecorder({
      usage,
      pricing: pricing(50_000n),
      now: () => T0
    });
    await recorder.recordCallBill({
      association,
      requestId: 'run_bill5:call_1',
      subject: { modelId: 'glm-5.3', at: T0 },
      counts: { promptTokens: 30, completionTokens: 10 }
    });
    expect(
      await settleDelegationBudgetActual(budget, usage, {
        tenantId: 'tenant-9',
        budgetReference: 'resv-bill'
      })
    ).toEqual({ settled: true, actualCents: 5 });
    // Settled reservations leave the pending scan — verifyDelegationBudget
    // would now answer 'unprepared' for a REUSED reference, which is exactly
    // the renewal/reissue discipline (a new order mints a new reservation).
    const pendingAfter = await budget.pending(100);
    expect(pendingAfter.some((row) => row.id === 'resv-bill')).toBe(false);
    // The adjustment keeps BOTH halves on record: settled-conservative vs
    // actual, delta auditable forever.
    const adjustment = await usage.adjustmentFor('tenant-9', 'resv-bill');
    expect(adjustment).toMatchObject({
      budgetReference: 'resv-bill',
      actualCents: 5,
      actualCount: 1
    });
  });
});
