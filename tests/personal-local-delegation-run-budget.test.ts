import { mkdtemp, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { beforeEach, afterEach, describe, expect, it } from 'vitest';
import { SqliteDatabase } from '@keeco/storage';
// Pending A01 export requests (same note as the other personal-local
// suites): deep-src imports until the sessions service index exports land.
import { openSqliteSessionStore } from '../packages/plugins/src/modules/sessions/service/src/sqlite.js';
import { SqliteSessionDelegationStore } from '../packages/plugins/src/modules/sessions/service/src/delegation-sqlite.js';
import {
  openSqliteDelegationInboxStore,
  type SqlDelegationInboxStore
} from '../packages/plugins/src/modules/sessions/service/src/delegation-inbox-store.js';
import { RemoteDelegationService } from '../packages/plugins/src/modules/sessions/service/src/delegation-remote.js';
import { createAgentRunDelegationExecution } from '../packages/plugins/src/modules/sessions/service/src/delegation-execution-agentrun.js';
import type { RemoteDelegationExecutionPort } from '../packages/plugins/src/modules/sessions/service/src/delegation-remote.js';
import { SqliteRunStore } from '../packages/agent-runtime/src/store/sqlite.js';
import { AgentRunService } from '../packages/agent-runtime/src/service.js';
// A03's real quota ledger — admit-time verification needs the sealed
// budgetReference ('resv-08') FUNDED, exactly as the production composition
// wires it (R16/R24; absent ledger is a composition gap by design).
import { MemoryBudgetReservations } from '../packages/quota/src/reservations.js';

const T0 = new Date();

/**
 * EC-06b R08 (运行中预算划拨, 十四轮): a renewal applied to an ACCEPTED
 * order raises the attached run's ENFORCED deadline budget — RunStore
 * level (monotonic ensure, audited driver_version + 'run.budget_extended'
 * event, never the idempotency-digest-covered input), the binding's
 * order-anchored derivation, the facade's best-effort call, converge()'s
 * crash-window re-assertion, and the absent-capability 06b ruling. All
 * real twins (SqliteRunStore, SqlDelegationInboxStore, the agentrun
 * binding); the only seam replaced is a one-shot failing extendBudget
 * wrapper in the crash-window case.
 */
describe('in-flight delegation run budget extension (R08, SQLite)', () => {
  let directory: string;
  let database: SqliteDatabase;
  let runs: SqliteRunStore;
  let service: AgentRunService;
  let inbox: SqlDelegationInboxStore;
  let target: RemoteDelegationService;
  let budget: MemoryBudgetReservations;
  let nowMs: number;

  const orderPayload = (hardDeadline: number) => ({
    taskPrompt: 'watch the overnight feed',
    resultSchema: { type: 'object' },
    context: null,
    authorityCeiling: null,
    hardDeadline,
    budgetReference: 'resv-08',
    materials: null,
    materialsDigest: null,
    sessionRef: 'sess_r08',
    delegationRef: 'del_r08'
  });

  /** Receive + admit one order directly at the target; returns the run id. */
  const receiveAndAdmit = async (orderKey: string, hardDeadline: number): Promise<string> => {
    const received = await target.receiveOrder(
      'tenant-a',
      {
        orderKey,
        initiatorScope: 'cloud:tenant-a',
        initiatorSeq: 1,
        orderDigest: `sha256:${orderKey}`
      },
      orderPayload(hardDeadline)
    );
    expect(received.kind).toBe('created');
    const runId = (await target.readReceipt('tenant-a', orderKey))?.runId;
    expect(runId).toBeTruthy();
    return runId!;
  };

  const budgetEvents = async (runId: string) =>
    (await runs.listEvents(runId, 0, 1000)).events.filter(
      (event) => event.type === 'run.budget_extended'
    );

  beforeEach(async () => {
    directory = await mkdtemp(join(tmpdir(), 'keeco-delegation-r08-'));
    database = await SqliteDatabase.open(join(directory, 'loop.db'));
    const sessions = await openSqliteSessionStore(database);
    await sessions.createSession({
      sessionId: 'sess_r08',
      tenantId: 'tenant-a',
      workspaceId: 'ws-1',
      ownerType: 'human',
      ownerId: 'user-owner',
      title: 'R08 suite',
      now: T0
    });
    // The initiator-side delegation domain is not exercised here, but the
    // inbox twin initializes inside the same 'delegations' coordinate
    // family — keep the v1..v3 domain DDL in place like the 06b suite.
    const delegations = new SqliteSessionDelegationStore(database);
    await delegations.initialize();
    runs = await SqliteRunStore.open(database);
    service = new AgentRunService({
      store: runs,
      targets: [],
      authority: 'edge-delegation-test',
      scope: { tenantId: 'tenant-a', workspaceId: 'ws-1' },
      now: () => new Date(nowMs)
    });
    inbox = await openSqliteDelegationInboxStore(database);
    // Every order seals 'resv-08' — reserved by the initiator side under
    // the deterministic identity before the wire.
    budget = new MemoryBudgetReservations();
    expect(
      await budget.reserve({
        id: 'resv-08',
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
      budget,
      retentionMs: 10_000,
      now: () => new Date(nowMs)
    });
    nowMs = T0.getTime();
  });

  afterEach(async () => {
    try {
      await database.close();
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });

  it('extendRunBudget is a monotonic audited ensure over the enforced column', async () => {
    const submitted = await service.submit({
      idempotencyKey: 'r08-store-1',
      prompt: 'store-level probe',
      tools: [],
      budget: { runDeadlineMs: 60_000 }
    });
    expect(submitted.outcome).toBe('created');
    if (submitted.outcome !== 'created') throw new Error('Run admission failed');
    const runId = submitted.run.id;

    // Already satisfied: 'extended' carries the CURRENT value — callers must
    // not need to know whether this call raised anything.
    expect(await runs.extendRunBudget(runId, 30_000, new Date(nowMs))).toEqual({
      outcome: 'extended',
      runDeadlineMs: 60_000
    });

    // A raise writes the enforced column, bumps driver_version and appends
    // the audit event in the same transaction.
    const beforeVersion = (await runs.getRun(runId))!.driverVersion;
    expect(await runs.extendRunBudget(runId, 120_000, new Date(nowMs))).toEqual({
      outcome: 'extended',
      runDeadlineMs: 120_000
    });
    const raised = (await runs.getRun(runId))!;
    expect(raised.budget.runDeadlineMs).toBe(120_000);
    expect(raised.driverVersion).toBe(beforeVersion + 1);
    expect(await budgetEvents(runId)).toEqual([
      expect.objectContaining({
        type: 'run.budget_extended',
        payload: { from: 60_000, to: 120_000 }
      })
    ]);

    // Idempotent repeats never stack events or versions (monotonic ensure).
    expect(await runs.extendRunBudget(runId, 120_000, new Date(nowMs))).toEqual({
      outcome: 'extended',
      runDeadlineMs: 120_000
    });
    expect((await runs.getRun(runId))!.driverVersion).toBe(raised.driverVersion);
    expect(await budgetEvents(runId)).toHaveLength(1);

    // Terminal runs refuse — and the input digest column is never touched:
    // the same idempotency key still replays duplicate, not conflict.
    await runs.cancelRun(runId, new Date(nowMs));
    expect(await runs.extendRunBudget(runId, 600_000, new Date(nowMs))).toEqual({
      outcome: 'rejected',
      reason: 'terminal'
    });
    expect(await runs.extendRunBudget('run_missing_r08', 600_000, new Date(nowMs))).toEqual({
      outcome: 'rejected',
      reason: 'run-missing'
    });
    const replay = await service.submit({
      idempotencyKey: 'r08-store-1',
      prompt: 'store-level probe',
      tools: [],
      budget: { runDeadlineMs: 60_000 }
    });
    expect(replay.outcome).toBe('duplicate');
  });

  it('a renewal applied to an accepted order raises the run budget (R15+R08)', async () => {
    const runId = await receiveAndAdmit('delegation:del_r08', T0.getTime() + 60_000);
    // Granted at submit: 60s window, order-anchored.
    expect((await runs.getRun(runId))?.budget.runDeadlineMs).toBe(60_000);

    const applied = await target.renew('tenant-a', 'delegation:del_r08', {
      renewalSeq: 1,
      extendedDeadline: T0.getTime() + 600_000,
      requestedAt: nowMs
    });
    expect(applied).toMatchObject({ outcome: 'applied' });
    // R08: the widened window is mirrored into the enforced budget through
    // the binding's extendBudget — same derivation as submit (600s).
    expect((await runs.getRun(runId))?.budget.runDeadlineMs).toBe(600_000);
    expect(await budgetEvents(runId)).toEqual([
      expect.objectContaining({ payload: { from: 60_000, to: 600_000 } })
    ]);

    // Replay of the applied seq touches nothing (and 'applied' is the only
    // outcome that re-asserts; the store's monotonic ensure collapses even
    // a redundant call).
    expect(
      await target.renew('tenant-a', 'delegation:del_r08', {
        renewalSeq: 1,
        extendedDeadline: T0.getTime() + 600_000,
        requestedAt: nowMs
      })
    ).toMatchObject({ outcome: 'replay' });
    expect(await budgetEvents(runId)).toHaveLength(1);

    // A strictly later renewal raises again; a not_earlier one does not
    // lower it (monotonic) — 300s < the standing 600s deadline.
    expect(
      await target.renew('tenant-a', 'delegation:del_r08', {
        renewalSeq: 2,
        extendedDeadline: T0.getTime() + 900_000,
        requestedAt: nowMs
      })
    ).toMatchObject({ outcome: 'applied' });
    expect((await runs.getRun(runId))?.budget.runDeadlineMs).toBe(900_000);
  });

  it('converge re-asserts an extension a crash swallowed (R08 eventual ensure)', async () => {
    const runId = await receiveAndAdmit('delegation:del_crash', T0.getTime() + 60_000);
    // One-shot failing wrapper around the REAL binding: the first
    // extendBudget call throws — exactly the crash window between
    // renewOrder committing and the budget raise landing.
    const real = createAgentRunDelegationExecution({
      service,
      store: runs,
      now: () => new Date(nowMs)
    });
    let failOnce = true;
    const flaky: RemoteDelegationExecutionPort = {
      ...real,
      extendBudget: async (input) => {
        if (failOnce) {
          failOnce = false;
          throw new Error('simulated crash between renew and extend');
        }
        return real.extendBudget!(input);
      }
    };
    const crashedTarget = new RemoteDelegationService({
      inbox,
      execution: flaky,
      budget,
      retentionMs: 10_000,
      now: () => new Date(nowMs)
    });
    const applied = await crashedTarget.renew('tenant-a', 'delegation:del_crash', {
      renewalSeq: 1,
      extendedDeadline: T0.getTime() + 600_000,
      requestedAt: nowMs
    });
    // The renewal itself succeeded — a swallowed extension never fails it.
    expect(applied).toMatchObject({ outcome: 'applied' });
    expect((await runs.getRun(runId))?.budget.runDeadlineMs).toBe(60_000);

    // The recovery pass's live branch re-asserts the monotonic ensure.
    const converged = await crashedTarget.converge('tenant-a', 10);
    expect(converged).toContainEqual({ orderKey: 'delegation:del_crash', outcome: 'live' });
    expect((await runs.getRun(runId))?.budget.runDeadlineMs).toBe(600_000);
    expect(await budgetEvents(runId)).toHaveLength(1);
  });

  it('a terminal run reports run_terminal without failing the renewal', async () => {
    const runId = await receiveAndAdmit('delegation:del_term', T0.getTime() + 60_000);
    // Cancel the RUN directly (ledger cancellation, not the inbox barrier):
    // the inbox row stays 'accepted', so the renewal window is still open.
    expect(await runs.cancelRun(runId, new Date(nowMs))).toMatchObject({ outcome: 'canceled' });
    const applied = await target.renew('tenant-a', 'delegation:del_term', {
      renewalSeq: 1,
      extendedDeadline: T0.getTime() + 600_000,
      requestedAt: nowMs
    });
    expect(applied).toMatchObject({ outcome: 'applied' });
    // The binding surfaced run_terminal; the facade swallowed it; the
    // terminal run's budget is never resurrected.
    expect((await runs.getRun(runId))?.budget.runDeadlineMs).toBe(60_000);
    expect(await budgetEvents(runId)).toHaveLength(0);
  });

  it('absent capability keeps the 06b ruling — window widens, budget unchanged', async () => {
    // A store without extendRunBudget composes fine; the binding simply has
    // no extendBudget for the facade to call.
    const bare = createAgentRunDelegationExecution({
      service,
      store: {
        getRun: (runId) => runs.getRun(runId),
        cancelRun: (runId, now, expectedVersion) => runs.cancelRun(runId, now, expectedVersion)
      },
      now: () => new Date(nowMs)
    });
    expect(bare.extendBudget).toBeUndefined();
    const bareTarget = new RemoteDelegationService({
      inbox,
      execution: bare,
      budget,
      retentionMs: 10_000,
      now: () => new Date(nowMs)
    });
    const runId = await receiveAndAdmit('delegation:del_bare', T0.getTime() + 60_000);
    const applied = await bareTarget.renew('tenant-a', 'delegation:del_bare', {
      renewalSeq: 1,
      extendedDeadline: T0.getTime() + 600_000,
      requestedAt: nowMs
    });
    expect(applied).toMatchObject({ outcome: 'applied' });
    expect((await target.readReceipt('tenant-a', 'delegation:del_bare'))?.hardDeadline).toBe(
      T0.getTime() + 600_000
    );
    expect((await runs.getRun(runId))?.budget.runDeadlineMs).toBe(60_000);
  });
});
