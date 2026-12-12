import { mkdtemp, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { beforeEach, afterEach, describe, expect, it } from 'vitest';
import { SqliteDatabase } from '@keeco/storage';
// Pending A01 export requests (same note as the other personal-local
// suites): deep-src imports until the sessions service index exports land.
import {
  openSqliteDelegationInboxStore,
  type SqlDelegationInboxStore
} from '../packages/plugins/src/modules/sessions/service/src/delegation-inbox-store.js';
import { openSqliteDelegationOutboxStore } from '../packages/plugins/src/modules/sessions/service/src/delegation-outbox-store.js';
import { DelegationBudgetReconciler } from '../packages/plugins/src/modules/sessions/service/src/delegation-usage.js';
import {
  openSqliteDelegationUsageStore,
  type SqlDelegationUsageStore
} from '../packages/plugins/src/modules/sessions/service/src/delegation-usage-store.js';
import { RemoteDelegationService } from '../packages/plugins/src/modules/sessions/service/src/delegation-remote.js';
import type { RemoteDelegationExecutionPort } from '../packages/plugins/src/modules/sessions/service/src/delegation-remote.js';
import type {
  DelegationOrderIdentity,
  DelegationOrderPayload
} from '../packages/plugins/src/modules/sessions/service/src/delegation-inbox.js';
import {
  delegationReservationId,
  verifyDelegationBudget,
  DelegationBudgetUnavailableError,
  DelegationBudgetRecovery,
  type DelegationBudgetLedgerPort
} from '../packages/plugins/src/modules/sessions/service/src/delegation-budget-ledger.js';
// A03's real implementation — importing it against MY structural port is the
// compile-time compatibility proof (no adapter shim should ever be needed).
import { MemoryBudgetReservations } from '../packages/quota/src/reservations.js';

const T0 = new Date();

function executionMock() {
  const state = { submits: 0 };
  const port: RemoteDelegationExecutionPort = {
    submit: async () => {
      state.submits += 1;
      return { outcome: 'submitted', runId: 'run_b1' };
    },
    cancel: async () => ({ outcome: 'requested' as const }),
    inspect: async () => ({ status: 'live' as const, phase: 'executing' }),
    loadResult: async () => null
  };
  return { port, state };
}

/**
 * EC-06b R16/R24: the budget seam — target-side accept verification (funded /
 * unprepared / unknown), deterministic reservation identity, and the
 * initiator-side recovery (idempotent assert, proof-of-end settlement,
 * no-release probe, orphan registration). A03's MemoryBudgetReservations
 * plays the quota ledger: the structural port claim is under test too.
 */
describe('delegation budget ledger seam (R16/R24)', () => {
  let directory: string;
  let database: SqliteDatabase;
  let inbox: SqlDelegationInboxStore;
  let usage: SqlDelegationUsageStore;
  let reconciler: DelegationBudgetReconciler;
  let budget: MemoryBudgetReservations;
  let nowMs: number;

  const identity = (overrides: Partial<DelegationOrderIdentity> = {}): DelegationOrderIdentity => ({
    orderKey: 'delegation:del_b1',
    initiatorScope: 'cloud:tenant-9',
    initiatorSeq: 7,
    orderDigest: 'sha256:order-b1',
    ...overrides
  });
  const payload = (overrides: Partial<DelegationOrderPayload> = {}): DelegationOrderPayload => ({
    taskPrompt: 'transcribe the meeting',
    resultSchema: { type: 'object' },
    context: { taskPrompt: 'transcribe the meeting', inputs: {} },
    authorityCeiling: null,
    hardDeadline: T0.getTime() + 60_000,
    budgetReference: 'resv-1',
    materials: null,
    materialsDigest: null,
    sessionRef: 'sess_cloud_1',
    delegationRef: 'del_b1',
    ...overrides
  });

  beforeEach(async () => {
    directory = await mkdtemp(join(tmpdir(), 'keeco-delegation-budget-'));
    database = await SqliteDatabase.open(join(directory, 'ledger.db'));
    // 'delegations' domain chain: v1 inbox → v2 outbox → v3 usage.
    inbox = await openSqliteDelegationInboxStore(database);
    await openSqliteDelegationOutboxStore(database);
    usage = await openSqliteDelegationUsageStore(database);
    reconciler = new DelegationBudgetReconciler({ usage, now: () => new Date(nowMs) });
    budget = new MemoryBudgetReservations();
    nowMs = T0.getTime();
  });

  afterEach(async () => {
    try {
      await database.close();
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });

  it('derives a bijective, stable reservation identity', () => {
    const direct = delegationReservationId('tenant-a', 'delegation:del_1');
    expect(delegationReservationId('tenant-a', 'delegation:del_1')).toBe(direct);
    // Percent-escaping keeps (tenant, order) pairs from colliding onto one id.
    expect(delegationReservationId('tenant-a', 'x:y')).not.toBe(
      delegationReservationId('tenant-a:x', 'y')
    );
    expect(delegationReservationId('a%3A', 'b')).not.toBe(delegationReservationId('a', '3A:b'));
    expect(direct.startsWith('delrs:')).toBe(true);
  });

  it('admits a funded order and durably rejects an unprepared one (R24)', async () => {
    await budget.reserve({
      id: 'resv-1',
      tenantId: 'tenant-a',
      bucket: 'delegations',
      limit: 10_000,
      amount: 5_000,
      windowMs: 60_000
    });
    const exec = executionMock();
    const service = new RemoteDelegationService({
      inbox,
      execution: exec.port,
      budget,
      now: () => new Date(nowMs)
    });

    const funded = await service.receiveOrder('tenant-a', identity(), payload());
    expect(funded).toMatchObject({
      kind: 'created',
      receipt: { state: 'accepted', runId: 'run_b1' }
    });
    expect(exec.state.submits).toBe(1);

    // Never reserved (initiator crashed before reserve — R16's window): a
    // DURABLE budget_unprepared, zero submits, and the row records it.
    const unprepared = await service.receiveOrder(
      'tenant-a',
      identity({ orderKey: 'delegation:del_b2', initiatorSeq: 8, orderDigest: 'sha256:order-b2' }),
      payload({
        budgetReference: 'resv-none',
        sessionRef: 'sess_cloud_1',
        delegationRef: 'del_b2'
      })
    );
    expect(unprepared).toMatchObject({
      kind: 'rejected',
      receipt: { state: 'rejected', rejectReason: 'budget_unprepared' }
    });
    expect(exec.state.submits).toBe(1);
    const row = await inbox.getReceipt('tenant-a', 'delegation:del_b2');
    expect(row).toMatchObject({ state: 'rejected', rejectReason: 'budget_unprepared' });
  });

  it('treats an unreadable or missing ledger as UNKNOWN: throws, order stays received, replay recovers', async () => {
    const failing: DelegationBudgetLedgerPort = {
      reserve: async () => true,
      settle: async () => undefined,
      confirmEnded: async () => undefined,
      pending: async () => [],
      findPending: async () => {
        throw new Error('quota unreachable');
      }
    };
    const exec = executionMock();
    const service = new RemoteDelegationService({
      inbox,
      execution: exec.port,
      budget: failing,
      now: () => new Date(nowMs)
    });

    await expect(service.receiveOrder('tenant-a', identity(), payload())).rejects.toBeInstanceOf(
      DelegationBudgetUnavailableError
    );
    // NOT durably rejected — the durable row still says received…
    expect(await inbox.getReceipt('tenant-a', 'delegation:del_b1')).toMatchObject({
      state: 'received'
    });
    expect(exec.state.submits).toBe(0);

    // …and a referenced order with NO ledger wired fails the same way.
    const unwired = new RemoteDelegationService({
      inbox,
      execution: exec.port,
      now: () => new Date(nowMs)
    });
    await expect(unwired.receiveOrder('tenant-a', identity(), payload())).rejects.toBeInstanceOf(
      DelegationBudgetUnavailableError
    );

    // The initiator's retry IS the recovery: same order, ledger healed →
    // the replay re-drives admission and the run submits exactly once. The
    // healed service shares the inbox and the execution seam — only the
    // budget port changed.
    await budget.reserve({
      id: 'resv-1',
      tenantId: 'tenant-a',
      bucket: 'delegations',
      limit: 10_000,
      amount: 5_000,
      windowMs: 60_000
    });
    const healedService = new RemoteDelegationService({
      inbox,
      execution: exec.port,
      budget,
      now: () => new Date(nowMs)
    });
    const healed = await healedService.receiveOrder('tenant-a', identity(), payload());
    expect(healed).toMatchObject({ kind: 'created', receipt: { state: 'accepted' } });
    expect(exec.state.submits).toBe(1);
  });

  it('asserts exactly one reservation per order across crash replays (R16)', async () => {
    const recovery = new DelegationBudgetRecovery({
      budget,
      reconciler,
      now: () => new Date(nowMs)
    });
    const input = {
      orderKey: 'delegation:del_b1',
      bucket: 'delegations',
      limit: 10_000,
      amount: 5_000,
      windowMs: 60_000
    };
    // Crash before the first reserve, then re-run: same deterministic id,
    // same outcome — and the ledger holds exactly ONE unsettled row.
    expect(await recovery.assertReservation('tenant-a', input)).toEqual({ outcome: 'reserved' });
    expect(await recovery.assertReservation('tenant-a', input)).toEqual({ outcome: 'reserved' });
    expect(await budget.pending(10)).toEqual([
      expect.objectContaining({
        id: delegationReservationId('tenant-a', 'delegation:del_b1'),
        tenantId: 'tenant-a',
        amount: 5_000
      })
    ]);
    // Over-limit NOW: the assert honestly reports it — never assumes.
    expect(
      await recovery.assertReservation('tenant-a', {
        orderKey: 'delegation:del_b9',
        bucket: 'delegations',
        limit: 6_000,
        amount: 5_000,
        windowMs: 60_000
      })
    ).toEqual({ outcome: 'over_limit' });
  });

  it('settles on end proof conservatively and keeps unconfirmed ends reserved (R24)', async () => {
    const recovery = new DelegationBudgetRecovery({
      budget,
      reconciler,
      now: () => new Date(nowMs)
    });
    const reservationId = delegationReservationId('tenant-a', 'delegation:del_b1');
    await recovery.assertReservation('tenant-a', {
      orderKey: 'delegation:del_b1',
      bucket: 'delegations',
      limit: 10_000,
      amount: 5_000,
      windowMs: 60_000
    });

    // No proof yet: the probe NEVER releases — the row stays unsettled.
    expect(await recovery.probeUnconfirmedEnd(reservationId)).toBe(true);
    expect(await budget.pending(10)).toHaveLength(1);

    // End proof (terminal receipt): conservative full-amount release + the
    // R21 conservative usage fact under the settle:{orderKey} association.
    await recovery.settleOnEndProof('tenant-a', {
      orderKey: 'delegation:del_b1',
      budgetReference: reservationId,
      amountCents: 5_000,
      basis: 'receipt:completed'
    });
    expect(await budget.pending(10)).toHaveLength(0);
    const adjustment = await reconciler.adjustmentFor('tenant-a', reservationId);
    expect(adjustment).toMatchObject({ settledCents: 5_000, conservativeCount: 1 });
    // Re-running the same proof converges (usage replay, no double settle).
    await recovery.settleOnEndProof('tenant-a', {
      orderKey: 'delegation:del_b1',
      budgetReference: reservationId,
      amountCents: 5_000,
      basis: 'receipt:completed'
    });
    expect(await reconciler.adjustmentFor('tenant-a', reservationId)).toMatchObject({
      conservativeCount: 1
    });
    // After settlement the probe honestly reports there is nothing unsettled.
    expect(await recovery.probeUnconfirmedEnd(reservationId)).toBe(false);
  });

  it('registers orphans for reconciliation instead of releasing them (R16)', async () => {
    const recovery = new DelegationBudgetRecovery({
      budget,
      reconciler,
      now: () => new Date(nowMs)
    });
    await recovery.assertReservation('tenant-a', {
      orderKey: 'delegation:del_orphan',
      bucket: 'delegations',
      limit: 10_000,
      amount: 2_000,
      windowMs: 60_000
    });
    const orphans = await recovery.collectOrphans(10);
    expect(orphans).toEqual([
      expect.objectContaining({
        reservationId: delegationReservationId('tenant-a', 'delegation:del_orphan'),
        amount: 2_000
      })
    ]);
    // Registration only: the reservation is still unsettled, and the basis
    // line names it for the pending-reconciliation log (R24 无追加对账能力).
    expect(await budget.pending(10)).toHaveLength(1);
    expect(recovery.orphanBasis(orphans[0]!, 'no_terminal_receipt')).toContain(
      delegationReservationId('tenant-a', 'delegation:del_orphan')
    );
  });

  it('asks the ledger by exact identity — a busy queue never hides a funded reference', async () => {
    // The reference sits past any first page and the listing is a cursorless
    // bounded LISTING: a scan could never reach it, a point lookup must.
    let pendingCalls = 0;
    const busy: DelegationBudgetLedgerPort = {
      reserve: async () => true,
      settle: async () => undefined,
      confirmEnded: async () => undefined,
      pending: async (limit?: number) => {
        pendingCalls += 1;
        return Array.from({ length: limit ?? 100 }, (_, index) => ({
          id: `filler:${index}`,
          tenantId: 'tenant-a',
          bucket: 'delegations',
          amount: 1,
          requestId: null
        }));
      },
      findPending: async (id) =>
        id === 'resv-1'
          ? {
              id: 'resv-1',
              tenantId: 'tenant-a',
              bucket: 'delegations',
              amount: 5_000,
              requestId: null
            }
          : null
    };
    expect(await verifyDelegationBudget(busy, 'tenant-a', 'resv-1')).toBe('funded');
    expect(pendingCalls).toBe(0); // the listing is never scanned for funding

    // Missing and settled both answer null: durable 'unprepared'.
    const settled = { ...busy, findPending: async () => null };
    expect(await verifyDelegationBudget(settled, 'tenant-a', 'resv-1')).toBe('unprepared');

    // A row under the id always belongs to one tenant; a mismatch is an
    // integrity anomaly, never funding for the asking tenant.
    const foreign = {
      ...busy,
      findPending: async () => ({
        id: 'resv-1',
        tenantId: 'tenant-b',
        bucket: 'delegations',
        amount: 5_000,
        requestId: null
      })
    };
    expect(await verifyDelegationBudget(foreign, 'tenant-a', 'resv-1')).toBe('unprepared');

    // An unreadable lookup stays UNKNOWN: transient, never a durable verdict.
    const unreadable = {
      ...busy,
      findPending: async () => {
        throw new Error('quota unreachable');
      }
    };
    await expect(verifyDelegationBudget(unreadable, 'tenant-a', 'resv-1')).rejects.toBeInstanceOf(
      DelegationBudgetUnavailableError
    );
  });

  it('findOrderByRun resolves the R21 bill association of an accepted run — and nothing else', async () => {
    const now = new Date(nowMs);
    const received = await inbox.receiveOrder('tenant-9', identity(), payload(), now);
    expect(received.outcome).toBe('created');
    // Crash-window read: a `received` order carries no run yet — null, never
    // a guessed association.
    expect(await inbox.findOrderByRun('tenant-9', 'run_assoc_1')).toBeNull();
    const accepted = await inbox.acceptOrder('tenant-9', identity().orderKey, 'run_assoc_1', now);
    expect(accepted?.runId).toBe('run_assoc_1');
    // The bill bridge's association: order key + the budget reference the
    // initiator sealed, read from the order that owns the run.
    const order = await inbox.findOrderByRun('tenant-9', 'run_assoc_1');
    expect(order).toMatchObject({
      orderKey: 'delegation:del_b1',
      budgetReference: 'resv-1',
      runId: 'run_assoc_1'
    });
    // Tenant isolation and unknown runs stay honestly null.
    expect(await inbox.findOrderByRun('tenant-a', 'run_assoc_1')).toBeNull();
    expect(await inbox.findOrderByRun('tenant-9', 'run_never')).toBeNull();
  });
});
