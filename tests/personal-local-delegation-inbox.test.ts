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
import { RemoteDelegationService } from '../packages/plugins/src/modules/sessions/service/src/delegation-remote.js';
import type {
  DelegationOrderIdentity,
  DelegationOrderPayload
} from '../packages/plugins/src/modules/sessions/service/src/delegation-inbox.js';
import type { RemoteDelegationExecutionPort } from '../packages/plugins/src/modules/sessions/service/src/delegation-remote.js';
// A03's real quota ledger, wired the way the production composition wires it
// (local-entry: R16/R24 admit-time verification needs a FUNDED reservation —
// a target without the ledger refuses a referenced order by design).
import { MemoryBudgetReservations } from '../packages/quota/src/reservations.js';

const T0 = new Date();

/** Deterministic execution seam: records every call so the assertions can
 * prove "the target never re-submitted / never submitted a barred order". */
function executionMock(overrides: Partial<RemoteDelegationExecutionPort> = {}) {
  const state = {
    submits: 0,
    cancels: 0,
    result: { done: true } as unknown
  };
  const port: RemoteDelegationExecutionPort = {
    submit: async () => {
      state.submits += 1;
      return { outcome: 'submitted', runId: 'run_t1' };
    },
    cancel: async () => {
      state.cancels += 1;
      return { outcome: 'requested' as const };
    },
    inspect: async () => ({ status: 'live' as const, phase: 'executing' }),
    loadResult: async () => state.result,
    ...overrides
  };
  return { port, state };
}

/**
 * EC-06a target-side inbox + facade (06a first remote half):
 * R01 same-key same-run replays, R06 hard deadline at receive and between,
 * R07 divergent-digest conflict, R17 cancel-before-submit barrier and
 * cancel-after-accept, R18 watermark survives retention GC, R20 retention
 * window and result_expired.
 */
describe('remote delegation inbox (SQLite target)', () => {
  let directory: string;
  let database: SqliteDatabase;
  let inbox: SqlDelegationInboxStore;
  let nowMs: number;
  let exec: ReturnType<typeof executionMock>;
  let budget: MemoryBudgetReservations;
  let service: RemoteDelegationService;

  const identity = (overrides: Partial<DelegationOrderIdentity> = {}): DelegationOrderIdentity => ({
    orderKey: 'delegation:del_r1',
    initiatorScope: 'cloud:tenant-9',
    initiatorSeq: 7,
    orderDigest: 'sha256:order-1',
    ...overrides
  });
  const payload = (overrides: Partial<DelegationOrderPayload> = {}): DelegationOrderPayload => ({
    taskPrompt: 'summarize the quarterly report',
    resultSchema: { type: 'object' },
    context: { taskPrompt: 'summarize the quarterly report', inputs: {} },
    authorityCeiling: null,
    hardDeadline: T0.getTime() + 60_000,
    budgetReference: 'resv-1',
    materials: null,
    materialsDigest: 'sha256:materials-1',
    sessionRef: 'sess_cloud_1',
    delegationRef: 'del_r1',
    ...overrides
  });

  beforeEach(async () => {
    directory = await mkdtemp(join(tmpdir(), 'keeco-delegation-inbox-'));
    database = await SqliteDatabase.open(join(directory, 'target.db'));
    inbox = await openSqliteDelegationInboxStore(database);
    nowMs = T0.getTime();
    exec = executionMock();
    // The default payload seals budgetReference 'resv-1'; the initiator side
    // reserves it under the DETERMINISTIC identity before sending, so the
    // target fixture seeds exactly that funded reservation.
    budget = new MemoryBudgetReservations();
    expect(
      await budget.reserve({
        id: 'resv-1',
        tenantId: 'tenant-a',
        bucket: 'delegation',
        limit: 1000,
        amount: 100,
        windowMs: 60_000
      })
    ).toBe(true);
    service = new RemoteDelegationService({
      inbox,
      execution: exec.port,
      budget,
      retentionMs: 1000,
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

  it('persists dependency waiting across reopening without attaching a Run, and cancel wins late preparation', async () => {
    exec.port.submit = async () => ({ outcome: 'waiting', reason: 'materials' });
    await service.receiveOrder('tenant-a', identity(), payload());
    await inbox.initialize();
    const reopened = await openSqliteDelegationInboxStore(database);
    expect(await reopened.getOrder('tenant-a', identity().orderKey)).toMatchObject({
      state: 'received',
      runId: null,
      preparationWaiting: 'materials'
    });
    await service.receiveCancel('tenant-a', identity().orderKey);
    await reopened.recordPreparationWaiting(
      'tenant-a',
      identity().orderKey,
      'tools',
      new Date(nowMs)
    );
    expect(await reopened.getOrder('tenant-a', identity().orderKey)).toMatchObject({
      state: 'cancel_barred',
      runId: null,
      preparationWaiting: null
    });
  });

  it('accepts once and replays the SAME run for the same key and digest (R01)', async () => {
    const first = await service.receiveOrder('tenant-a', identity(), payload());
    expect(first).toMatchObject({
      kind: 'created',
      receipt: { state: 'accepted', runId: 'run_t1', rejectReason: null }
    });
    expect(exec.state.submits).toBe(1);
    // Initiator retries after losing the accepted receipt: same run, no new
    // model plan, exactly one submit in total.
    const replay = await service.receiveOrder('tenant-a', identity(), payload());
    expect(replay).toMatchObject({
      kind: 'receipt',
      receipt: { state: 'accepted', runId: 'run_t1' }
    });
    expect(exec.state.submits).toBe(1);
    // A divergent digest under the same key is a conflict, still one run.
    const conflict = await service.receiveOrder(
      'tenant-a',
      identity({ orderDigest: 'sha256:other-order' }),
      payload()
    );
    expect(conflict).toMatchObject({ kind: 'receipt', receipt: { state: 'accepted' } });
    expect(exec.state.submits).toBe(1);
  });

  it('rejects past-deadline orders durably at receive (R06)', async () => {
    const late = await service.receiveOrder(
      'tenant-a',
      identity(),
      payload({ hardDeadline: T0.getTime() - 1 })
    );
    expect(late).toMatchObject({
      kind: 'rejected',
      receipt: { state: 'rejected', rejectReason: 'hard_deadline_passed', runId: null }
    });
    expect(exec.state.submits).toBe(0);
    // The rejection itself replays — same verdict, never a second chance.
    const again = await service.receiveOrder(
      'tenant-a',
      identity(),
      payload({ hardDeadline: T0.getTime() - 1 })
    );
    expect(again).toMatchObject({
      kind: 'receipt',
      receipt: { state: 'rejected', rejectReason: 'hard_deadline_passed' }
    });
    expect(exec.state.submits).toBe(0);
  });

  it('rejects when the deadline crosses between receive and submit (R06 second half)', async () => {
    // Durable receive WITHOUT admission (the transport crash window).
    const received = await inbox.receiveOrder(
      'tenant-a',
      identity(),
      payload({ hardDeadline: T0.getTime() + 1000 }),
      new Date(nowMs)
    );
    expect(received).toEqual({ outcome: 'created' });
    nowMs += 2000;
    // The initiator's retry re-drives admission and finds the deadline gone.
    const retried = await service.receiveOrder(
      'tenant-a',
      identity(),
      payload({ hardDeadline: T0.getTime() + 1000 })
    );
    expect(retried).toMatchObject({
      kind: 'rejected',
      receipt: { state: 'rejected', rejectReason: 'hard_deadline_passed' }
    });
    expect(exec.state.submits).toBe(0);
  });

  it('bars an order cancelled before submit and never executes it (R17)', async () => {
    await inbox.receiveOrder('tenant-a', identity(), payload(), new Date(nowMs));
    const cancel = await service.receiveCancel('tenant-a', 'delegation:del_r1');
    expect(cancel).toMatchObject({
      outcome: 'barred',
      receipt: { state: 'cancel_barred', runId: null }
    });
    const replay = await service.receiveOrder('tenant-a', identity(), payload());
    expect(replay).toMatchObject({
      kind: 'receipt',
      receipt: { state: 'cancel_barred' }
    });
    expect(exec.state.submits).toBe(0);
    expect(exec.state.cancels).toBe(0);
  });

  it('moves an accepted order to canceling and forwards the cancel (R17/R05)', async () => {
    await service.receiveOrder('tenant-a', identity(), payload());
    const cancel = await service.receiveCancel('tenant-a', 'delegation:del_r1');
    expect(cancel).toMatchObject({
      outcome: 'canceling',
      receipt: { state: 'canceling', runId: 'run_t1' }
    });
    expect(exec.state.cancels).toBe(1);
    // Cancelling again is idempotent; a terminal order reports facts instead.
    const again = await service.receiveCancel('tenant-a', 'delegation:del_r1');
    expect(again.outcome).toBe('canceling');
    expect(exec.state.cancels).toBe(2);
  });

  it('rejects unavailable execution durably instead of guessing', async () => {
    exec = executionMock({
      submit: async () => ({ outcome: 'unavailable' })
    });
    service = new RemoteDelegationService({
      inbox,
      execution: exec.port,
      budget,
      now: () => new Date(nowMs)
    });
    const result = await service.receiveOrder('tenant-a', identity(), payload());
    expect(result).toMatchObject({
      kind: 'rejected',
      receipt: { state: 'rejected', rejectReason: 'execution_unavailable' }
    });
  });

  it('recovers the crash window through the retry and settles from ledger facts', async () => {
    await inbox.receiveOrder('tenant-a', identity(), payload(), new Date(nowMs));
    const outcomes = await service.recover('tenant-a', 10);
    // The crash window converges (submit+accept), then the same pass reports
    // the attached run as live work — both facts, one bounded pass.
    expect(outcomes).toEqual([
      { orderKey: 'delegation:del_r1', outcome: 'submitted' },
      { orderKey: 'delegation:del_r1', outcome: 'live' }
    ]);
    expect(exec.state.submits).toBe(1);
    expect((await inbox.getReceipt('tenant-a', 'delegation:del_r1'))?.state).toBe('accepted');

    // Ledger reports success: convergence settles with a retention window.
    exec = executionMock({
      submit: async () => ({ outcome: 'submitted', runId: 'run_t1' }),
      inspect: async () => ({ status: 'succeeded', outputDigest: 'sha256:out' }),
      loadResult: async () => ({ summary: 'done' })
    });
    service = new RemoteDelegationService({
      inbox,
      execution: exec.port,
      budget,
      retentionMs: 5000,
      now: () => new Date(nowMs)
    });
    const converged = await service.converge('tenant-a', 10);
    expect(converged).toEqual([{ orderKey: 'delegation:del_r1', outcome: 'settled' }]);
    const receipt = await service.readReceipt('tenant-a', 'delegation:del_r1');
    expect(receipt).toMatchObject({
      state: 'completed',
      resultDigest: 'sha256:out',
      resultRetainedUntil: nowMs + 5000
    });
    expect(await service.readResult('tenant-a', 'delegation:del_r1')).toEqual({ summary: 'done' });
    // After the window: minimal result_expired receipt, no payload, and
    // a cancel now reports the terminal facts.
    nowMs += 6000;
    expect(await service.readResult('tenant-a', 'delegation:del_r1')).toBeNull();
    expect(await service.readReceipt('tenant-a', 'delegation:del_r1')).toMatchObject({
      state: 'result_expired',
      resultDigest: 'sha256:out'
    });
    const late = await service.receiveCancel('tenant-a', 'delegation:del_r1');
    expect(late).toMatchObject({ outcome: 'terminal', receipt: { state: 'result_expired' } });
  });

  it('keeps the closed watermark durable across retention GC (R18)', async () => {
    await service.receiveOrder('tenant-a', identity(), payload());
    await inbox.settleOrder(
      'tenant-a',
      'delegation:del_r1',
      { status: 'completed', resultDigest: 'sha256:out', retainedUntil: nowMs + 1000 },
      new Date(nowMs)
    );
    nowMs += 2000;
    await inbox.expireResult('tenant-a', 'delegation:del_r1', new Date(nowMs));
    const collected = await inbox.collectRetained('tenant-a', new Date(nowMs), 10);
    expect(collected).toBe(1);
    expect(await inbox.getReceipt('tenant-a', 'delegation:del_r1')).toBeNull();
    // Replaying the collected window is rejected by the watermark — "no row"
    // never means "create one".
    const replay = await service.receiveOrder('tenant-a', identity(), payload());
    expect(replay).toMatchObject({
      kind: 'rejected',
      receipt: { state: 'rejected', rejectReason: 'window_closed' }
    });
    expect(await inbox.getOrder('tenant-a', 'delegation:del_r1')).toBeNull();
    // A genuinely NEW window (higher seq, new key) is admitted.
    const fresh = await service.receiveOrder(
      'tenant-a',
      identity({ orderKey: 'delegation:del_r2', initiatorSeq: 8 }),
      payload()
    );
    expect(fresh).toMatchObject({
      kind: 'created',
      receipt: { state: 'accepted', runId: 'run_t1' }
    });
  });
});
