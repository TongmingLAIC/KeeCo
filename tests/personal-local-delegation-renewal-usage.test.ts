import { mkdtemp, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { beforeEach, afterEach, describe, expect, it } from 'vitest';
import { SqliteDatabase } from '@keeco/storage';
// Pending A01 export requests (same note as the other personal-local
// suites): deep-src imports until the sessions service index exports land.
import { openSqliteSessionStore } from '../packages/plugins/src/modules/sessions/service/src/sqlite.js';
import {
  openSqliteDelegationInboxStore,
  type SqlDelegationInboxStore
} from '../packages/plugins/src/modules/sessions/service/src/delegation-inbox-store.js';
import {
  openSqliteDelegationOutboxStore,
  type SqlDelegationOutboxStore
} from '../packages/plugins/src/modules/sessions/service/src/delegation-outbox-store.js';
import { DelegationBudgetReconciler } from '../packages/plugins/src/modules/sessions/service/src/delegation-usage.js';
import {
  openSqliteDelegationUsageStore,
  type SqlDelegationUsageStore
} from '../packages/plugins/src/modules/sessions/service/src/delegation-usage-store.js';
import { RemoteDelegationService } from '../packages/plugins/src/modules/sessions/service/src/delegation-remote.js';
import { createAgentRunDelegationExecution } from '../packages/plugins/src/modules/sessions/service/src/delegation-execution-agentrun.js';
import { RemoteDelegationInitiator } from '../packages/plugins/src/modules/sessions/service/src/delegation-initiator.js';
import type { DelegationTransportPort } from '../packages/plugins/src/modules/sessions/service/src/delegation-initiator.js';
import type { CreateDelegationInput } from '../packages/plugins/src/modules/sessions/service/src/delegation.js';
import { SqliteRunStore } from '../packages/agent-runtime/src/store/sqlite.js';
import { AgentRunService } from '../packages/agent-runtime/src/service.js';
// A03's real quota ledger — admit-time verification needs the sealed
// budgetReference ('resv-06b') FUNDED (R16/R24, production composition shape).
import { MemoryBudgetReservations } from '../packages/quota/src/reservations.js';
import { localSessionDelegations } from './helpers/local-stores.js';
import { applySessionDelegationSchema } from '@keeco/local-schema';
import type { SqlSessionDelegationStore } from '@keeco/session';

const T0 = new Date();
const SCOPE = { tenantId: 'tenant-a' };

/**
 * EC-06b: R15 renewal (续签) and R21 supplementary budget reconciliation
 * (追加对账) over the REAL 'delegations' domain twins — store-level verdicts
 * plus the initiator→transport→target facade loop, zero mocks below the
 * transport seam.
 */
describe('remote delegation renewal and usage reconciliation (SQLite)', () => {
  let directory: string;
  let database: SqliteDatabase;
  let delegations: SqlSessionDelegationStore;
  let runs: SqliteRunStore;
  let inbox: SqlDelegationInboxStore;
  let outbox: SqlDelegationOutboxStore;
  let target: RemoteDelegationService;
  let targetBudget: MemoryBudgetReservations;
  let initiator: RemoteDelegationInitiator;
  let transport: DelegationTransportPort;
  let usage: SqlDelegationUsageStore;
  let reconciler: DelegationBudgetReconciler;
  let nowMs: number;
  let reachable: boolean;
  let renewalSeqSeen: number[];

  const input = (overrides: Partial<CreateDelegationInput> = {}): CreateDelegationInput => ({
    delegationId: 'del_b1',
    parentRunId: 'run_parent_b',
    kind: 'task',
    taskPrompt: 'watch the overnight feed',
    resultSchema: {
      type: 'object',
      required: ['summary'],
      properties: { summary: { type: 'string' } }
    },
    context: { taskPrompt: 'watch the overnight feed', inputs: {} },
    recoveryCapability: null,
    depth: 1,
    resourceKeys: [],
    waitFor: [],
    createdByType: 'human',
    createdById: 'user-owner',
    authorityCeiling: null,
    now: new Date(nowMs),
    ...overrides
  });

  const delegate = async (overrides: Partial<CreateDelegationInput> = {}, hardDeadline: number) =>
    initiator.delegate(SCOPE, 'sess_b', input(overrides), 'edge:device-3', {
      hardDeadline,
      budgetReference: 'resv-06b'
    });

  beforeEach(async () => {
    directory = await mkdtemp(join(tmpdir(), 'keeco-delegation-06b-'));
    database = await SqliteDatabase.open(join(directory, 'loop.db'));
    const sessions = await openSqliteSessionStore(database);
    await sessions.createSession({
      sessionId: 'sess_b',
      tenantId: 'tenant-a',
      workspaceId: 'ws-1',
      ownerType: 'human',
      ownerId: 'user-owner',
      title: '06b suite',
      now: T0
    });
    delegations = localSessionDelegations(database);
    await applySessionDelegationSchema(database);
    runs = await SqliteRunStore.open(database);
    const service = new AgentRunService({
      store: runs,
      targets: [],
      authority: 'edge-delegation-test',
      scope: { tenantId: 'tenant-a', workspaceId: 'ws-1' },
      now: () => new Date(nowMs)
    });
    // 'delegations' domain: v1 (inbox) → v2 (outbox) → v3 (usage).
    inbox = await openSqliteDelegationInboxStore(database);
    outbox = await openSqliteDelegationOutboxStore(database);
    usage = await openSqliteDelegationUsageStore(database);
    reconciler = new DelegationBudgetReconciler({ usage, now: () => new Date(nowMs) });
    // Every order this suite seals carries budgetReference 'resv-06b' — the
    // initiator reserves under that deterministic identity before the wire.
    targetBudget = new MemoryBudgetReservations();
    expect(
      await targetBudget.reserve({
        id: 'resv-06b',
        tenantId: 'tenant-a',
        bucket: 'delegation',
        limit: 1000,
        amount: 100,
        windowMs: 60_000
      })
    ).toBe(true);
    target = new RemoteDelegationService({
      inbox,
      execution: createAgentRunDelegationExecution({
        service,
        store: runs,
        now: () => new Date(nowMs)
      }),
      budget: targetBudget,
      retentionMs: 10_000,
      now: () => new Date(nowMs)
    });
    nowMs = T0.getTime();
    reachable = true;
    renewalSeqSeen = [];
    transport = {
      receiveOrder: async (tenantId, identity, payload) =>
        reachable ? target.receiveOrder(tenantId, identity, payload) : { kind: 'unreachable' },
      receiveCancel: async (tenantId, orderKey) =>
        reachable ? target.receiveCancel(tenantId, orderKey) : { outcome: 'unreachable' },
      readReceipt: async (tenantId, orderKey) => {
        if (!reachable) return 'unreachable';
        return target.readReceipt(tenantId, orderKey);
      },
      readResult: async (tenantId, orderKey) => {
        if (!reachable) return 'unreachable';
        const value = await target.readResult(tenantId, orderKey);
        return value === null ? { status: 'unavailable' } : { status: 'loaded', value };
      },
      renewOrder: async (tenantId, orderKey, renewal) => {
        if (!reachable) return { outcome: 'unreachable' };
        renewalSeqSeen.push(renewal.renewalSeq);
        return target.renew(tenantId, orderKey, renewal);
      }
    } satisfies DelegationTransportPort;
    initiator = new RemoteDelegationInitiator({
      delegations,
      outbox,
      transport,
      initiatorScope: 'cloud:tenant-a',
      now: () => new Date(nowMs)
    });
  });

  afterEach(async () => {
    try {
      await database.close();
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });

  it('extends a live window durably; seq-keyed replays never stack (R15)', async () => {
    const sent = await delegate({}, T0.getTime() + 60_000);
    expect(sent.status).toBe('dispatched');
    const runId = (await target.readReceipt('tenant-a', 'delegation:del_b1'))?.runId;
    expect(runId).toBeTruthy();
    // Granted compute at submit: deadline − receivedAt = 60s.
    expect((await runs.getRun(runId!))?.budget.runDeadlineMs).toBe(60_000);

    const extended = T0.getTime() + 600_000;
    const first = await initiator.renew(SCOPE, 'sess_b', 'del_b1', extended);
    expect(first).toMatchObject({ outcome: 'applied' });
    expect((await target.readReceipt('tenant-a', 'delegation:del_b1'))?.hardDeadline).toBe(
      extended
    );
    // The renewal moved the AUTHORIZATION window, and — since 十四轮 —
    // the facade's best-effort extendBudget mirrors it into the ACCEPTED
    // run's enforced deadline budget (same order-anchored derivation as
    // submit: 600s), without touching the idempotency-digest-covered input.
    // The full R08 matrix (audit event, crash-window re-assertion, terminal,
    // absent capability) lives in personal-local-delegation-run-budget.test.ts.
    expect((await runs.getRun(runId!))?.budget.runDeadlineMs).toBe(600_000);

    // The facade allocates a FRESH seq per call — an identical repeat is not
    // an error, the window is simply already at that deadline (not_earlier),
    // and the monotonic ensure leaves the budget where it stands.
    const repeat = await initiator.renew(SCOPE, 'sess_b', 'del_b1', extended);
    expect(repeat).toMatchObject({ outcome: 'rejected', reason: 'not_earlier' });
    const later = await initiator.renew(SCOPE, 'sess_b', 'del_b1', extended + 300_000);
    expect(later).toMatchObject({ outcome: 'applied' });
    expect(renewalSeqSeen).toEqual([1, 2, 3]);
    expect((await runs.getRun(runId!))?.budget.runDeadlineMs).toBe(900_000);

    // TRUE idempotency is at the store boundary, keyed by (orderKey,
    // renewalSeq): the applied seq replays with the same deadline and
    // CONFLICTS with a divergent one — regardless of later renewals, the
    // prior-row check answers first.
    expect(
      await target.renew('tenant-a', 'delegation:del_b1', {
        renewalSeq: 1,
        extendedDeadline: extended,
        requestedAt: nowMs
      })
    ).toMatchObject({ outcome: 'replay' });
    expect(
      await target.renew('tenant-a', 'delegation:del_b1', {
        renewalSeq: 1,
        extendedDeadline: extended + 1,
        requestedAt: nowMs
      })
    ).toMatchObject({ outcome: 'conflict' });
  });

  it('never resurrects an expired window and stops at revocation (R15/R06)', async () => {
    await delegate({}, T0.getTime() + 60_000);
    nowMs += 61_000;
    const late = await initiator.renew(SCOPE, 'sess_b', 'del_b1', nowMs + 600_000);
    expect(late).toMatchObject({ outcome: 'rejected', reason: 'expired' });
    // A cancel in flight on the target: renewal stops (撤销停止新动作).
    await delegate({ delegationId: 'del_b2' }, T0.getTime() + 600_000);
    await target.receiveCancel('tenant-a', 'delegation:del_b2');
    const barred = await initiator.renew(SCOPE, 'sess_b', 'del_b2', nowMs + 900_000);
    expect(barred).toMatchObject({ outcome: 'rejected', reason: 'terminal' });
    // A shorter-or-equal extension is not a renewal.
    await delegate({ delegationId: 'del_b3' }, T0.getTime() + 600_000);
    const shorter = await initiator.renew(SCOPE, 'sess_b', 'del_b3', T0.getTime() + 300_000);
    expect(shorter).toMatchObject({ outcome: 'rejected', reason: 'not_earlier' });
  });

  it('widens the window a pending admit uses — and with it the granted budget', async () => {
    // A `received` order not yet admitted is the crash window: drive the
    // store directly, renew, then admit through the facade's recover pass.
    await inbox.receiveOrder(
      'tenant-a',
      {
        orderKey: 'delegation:del_w1',
        initiatorScope: 'cloud:tenant-a',
        initiatorSeq: 1,
        orderDigest: 'sha256:w1'
      },
      {
        taskPrompt: 'watch the overnight feed',
        resultSchema: { type: 'object' },
        context: null,
        authorityCeiling: null,
        hardDeadline: T0.getTime() + 60_000,
        budgetReference: 'resv-06b',
        materials: null,
        materialsDigest: null,
        sessionRef: 'sess_b',
        delegationRef: 'del_w1'
      },
      new Date(nowMs)
    );
    const applied = await target.renew('tenant-a', 'delegation:del_w1', {
      renewalSeq: 1,
      extendedDeadline: T0.getTime() + 600_000,
      requestedAt: nowMs
    });
    expect(applied).toMatchObject({ outcome: 'applied' });
    // Past the ORIGINAL deadline but inside the extended window: the
    // recover pass admits (no hard_deadline_passed) — R15's "跨 token 期限
    // 运行" for a not-yet-started order.
    nowMs = T0.getTime() + 120_000;
    const recovered = await target.recover('tenant-a', 10);
    expect(recovered).toContainEqual({
      // RemoteRecoveryOutcome facts are {orderKey, outcome} (same shape the
      // inbox suite pins on recover()); the admit verdict is the `outcome`.
      outcome: 'submitted',
      orderKey: 'delegation:del_w1'
    });
    const runId = (await target.readReceipt('tenant-a', 'delegation:del_w1'))?.runId;
    expect(runId).toBeTruthy();
    // The budget is derived from the order's EFFECTIVE deadline at submit
    // (delegation-execution-agentrun.ts: hardDeadline − receivedAt): a
    // renewal before admit grants proportionally more compute — 600s, not
    // the original 60s the wire first carried.
    expect((await runs.getRun(runId!))?.budget.runDeadlineMs).toBe(600_000);
  });

  it('enforces the durable renewal cap locally — the wire never carries it (R15)', async () => {
    // 在持久委托上限内续签: count cap first. The shared (uncapped) initiator
    // creates the order; a capped initiator over the SAME durable facts
    // refuses past its cap before a seq is even allocated.
    await delegate({}, T0.getTime() + 60_000);
    const countCapped = new RemoteDelegationInitiator({
      delegations,
      outbox,
      transport,
      initiatorScope: 'cloud:tenant-a',
      renewalPolicy: { maxRenewals: 1 },
      now: () => new Date(nowMs)
    });
    expect(
      await countCapped.renew(SCOPE, 'sess_b', 'del_b1', T0.getTime() + 120_000)
    ).toMatchObject({ outcome: 'applied' });
    const sentBefore = renewalSeqSeen.length;
    expect(await countCapped.renew(SCOPE, 'sess_b', 'del_b1', T0.getTime() + 180_000)).toEqual({
      outcome: 'rejected',
      reason: 'renewal_cap_reached',
      receipt: null
    });
    expect(renewalSeqSeen).toHaveLength(sentBefore);
    // Lifetime cap: the extended deadline may not pass createdAt + cap.
    await delegate({ delegationId: 'del_b4' }, T0.getTime() + 60_000);
    const lifetimeCapped = new RemoteDelegationInitiator({
      delegations,
      outbox,
      transport,
      initiatorScope: 'cloud:tenant-a',
      renewalPolicy: { maxLifetimeMs: 300_000 },
      now: () => new Date(nowMs)
    });
    expect(
      await lifetimeCapped.renew(SCOPE, 'sess_b', 'del_b4', T0.getTime() + 250_000)
    ).toMatchObject({ outcome: 'applied' });
    const sentBeforeLifetime = renewalSeqSeen.length;
    expect(await lifetimeCapped.renew(SCOPE, 'sess_b', 'del_b4', T0.getTime() + 400_000)).toEqual({
      outcome: 'rejected',
      reason: 'renewal_cap_reached',
      receipt: null
    });
    expect(renewalSeqSeen).toHaveLength(sentBeforeLifetime);
  });

  it('adjusts conservatively-settled budgets idempotently under the original association (R21)', async () => {
    const settle = await reconciler.settleConservatively('tenant-a', {
      orderKey: 'delegation:del_b1',
      budgetReference: 'resv-06b',
      amountCents: 500,
      basis: 'run ended with unknown tail usage (R24)'
    });
    expect(settle).toEqual({ outcome: 'recorded' });
    // Idempotent per order: a re-converged settlement cannot double-record.
    expect(
      await reconciler.settleConservatively('tenant-a', {
        orderKey: 'delegation:del_b1',
        budgetReference: 'resv-06b',
        amountCents: 500,
        basis: 'run ended with unknown tail usage (R24)'
      })
    ).toEqual({ outcome: 'replay' });
    // Divergent amount under the same settle key: surfaced, never folded.
    expect(
      await reconciler.settleConservatively('tenant-a', {
        orderKey: 'delegation:del_b1',
        budgetReference: 'resv-06b',
        amountCents: 700,
        basis: null
      })
    ).toEqual({ outcome: 'conflict' });
    // The real bill arrives later, under the provider's own usage key.
    nowMs += 1000;
    expect(
      await reconciler.recordActualBill('tenant-a', {
        usageKey: 'provider-bill-41',
        budgetReference: 'resv-06b',
        amountCents: 650
      })
    ).toEqual({ outcome: 'recorded' });
    expect(
      await reconciler.recordActualBill('tenant-a', {
        usageKey: 'provider-bill-41',
        budgetReference: 'resv-06b',
        amountCents: 650
      })
    ).toEqual({ outcome: 'replay' });
    expect(
      await reconciler.recordActualBill('tenant-a', {
        usageKey: 'provider-bill-41',
        budgetReference: 'resv-06b',
        amountCents: 999
      })
    ).toEqual({ outcome: 'conflict' });
    // The adjustment is DERIVED; BOTH facts stay on record (settled is
    // never erased by the bill).
    const adjustment = await reconciler.adjustmentFor('tenant-a', 'resv-06b');
    expect(adjustment).toEqual({
      budgetReference: 'resv-06b',
      settledCents: 500,
      actualCents: 650,
      deltaCents: 150,
      conservativeCount: 1,
      actualCount: 1
    });
    const history = await reconciler.listByReference('tenant-a', 'resv-06b');
    expect(history.map((record) => record.kind)).toEqual(['conservative', 'actual']);
  });
});
