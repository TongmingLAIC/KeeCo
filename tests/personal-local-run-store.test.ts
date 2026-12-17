import { mkdtemp, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { beforeEach, afterEach, describe, expect, it } from 'vitest';
import type { RunBudget } from '@keeco/contracts';
import { SqliteDatabase } from '@keeco/storage';
import type { RunStore, SubmitRunInput } from '@keeco/agent-runtime';
import { SqliteRunStore } from '../packages/agent-runtime/src/store/sqlite.js';

const BUDGET = {
  maxCalls: 10,
  maxAttemptsPerCall: 3,
  runDeadlineMs: 3_600_000
} satisfies RunBudget;
const T0 = new Date('2026-10-17T00:00:00Z');
const later = (ms: number) => new Date(T0.getTime() + ms);

/** The store contract cases reused from tests/agent-runtime.test.ts, run
 * against the single-owner SQLite ledger (T08: SQLite/PG same assertions). */
describe('personal-local run store (SQLite owner)', () => {
  let directory: string;
  let database: SqliteDatabase;
  let store: SqliteRunStore;

  const seed = async (overrides: Partial<SubmitRunInput> = {}) => {
    const submitted = await store.submitRun({
      runId: 'run_local1',
      taskId: 'task_local1',
      tenantId: 'tenant-a',
      workspaceId: 'ws-1',
      authority: 'local',
      idempotencyKey: 'op-local-1',
      idempotencyDigest: 'digest-local-1',
      prompt: 'summarize',
      tools: [],
      budget: BUDGET,
      binding: null,
      principal: null,
      history: null,
      now: T0,
      ...overrides
    });
    if (submitted.outcome !== 'created') throw new Error(`submit rejected: ${submitted.outcome}`);
    return submitted.run;
  };

  const dispatch = async (runId: string, now = T0) => {
    const advanced = await store.advanceDriver(runId, 0, { status: 'running' }, now);
    if (!advanced) throw new Error('driver advance lost the version race');
    const created = await store.createCall({
      runId,
      callId: `call_${runId}`,
      kind: 'tool',
      capabilityId: 'test.echo',
      capabilityVersion: '1.0.0',
      input: { toolCallId: 'tc1', name: 'test.echo', arguments: '{"text":"hi"}' },
      idempotencyKey: `idem-${runId}`,
      sideEffect: 'none',
      deadlineAt: null,
      now
    });
    if (created.outcome !== 'created') throw new Error(`call rejected: ${created.reason}`);
    const claim = await store.claimDispatch({ workerId: 'w1', leaseTtlMs: 60_000, now });
    if (!claim) throw new Error('dispatch not claimed');
    return claim;
  };

  beforeEach(async () => {
    directory = await mkdtemp(join(tmpdir(), 'keeco-run-store-'));
    database = await SqliteDatabase.open(join(directory, 'authority.db'));
    store = await SqliteRunStore.open(database);
  });

  afterEach(async () => {
    await database.close();
    await rm(directory, { recursive: true, force: true });
  });

  it('pages runs for the requested owner with a bounded SQLite cursor', async () => {
    const scope = { tenantId: 'tenant-a', workspaceId: 'ws-1' };
    const submit = (suffix: string, ownerId: string, now: Date) =>
      seed({
        ...scope,
        runId: `run_page_${suffix}`,
        taskId: `task_page_${suffix}`,
        idempotencyKey: `page-${suffix}`,
        principal: {
          ...scope,
          subject: { kind: 'user', id: ownerId },
          source: 'trusted-local',
          delegatedBy: null
        },
        now
      });
    const first = await submit('first', 'owner-a', T0);
    const other = await submit('other', 'owner-b', later(1));
    const next = await submit('next', 'owner-a', later(2));
    const last = await submit('last', 'owner-a', later(3));

    expect((await store.listRuns(scope, { limit: 2 })).map((run) => run.id)).toEqual([
      first.id,
      other.id
    ]);
    const cursor = { afterCreatedAt: first.createdAt, afterRunId: first.id };
    expect((await store.listRuns(scope, { limit: 1, ...cursor })).map((run) => run.id)).toEqual([
      other.id
    ]);
    expect(
      (await store.listRuns(scope, { limit: 1, ownerId: 'owner-a' })).map((run) => run.id)
    ).toEqual([first.id]);
    expect(
      (await store.listRuns(scope, { limit: 1, ownerId: 'owner-a', ...cursor })).map(
        (run) => run.id
      )
    ).toEqual([next.id]);
    await store.advanceDriver(last.id, 0, { status: 'running' }, later(4));
    const recent = { limit: 1, newestFirst: true, ownerId: 'owner-a' };
    expect((await store.listRuns(scope, recent))[0]?.id).toBe(last.id);
    expect((await store.listRuns(scope, { ...recent, status: 'pending' }))[0]?.id).toBe(next.id);
    expect(
      (
        await store.listRuns(scope, {
          ...recent,
          afterCreatedAt: next.createdAt,
          afterRunId: next.id
        })
      )[0]?.id
    ).toBe(first.id);
  });

  it('deduplicates submissions by key and digest and detects conflicts (L11)', async () => {
    const first = await seed();
    expect(first.id).toBe('run_local1');
    const again = await store.submitRun({
      runId: 'run_local2',
      taskId: 'task_local2',
      tenantId: 'tenant-a',
      workspaceId: 'ws-1',
      authority: 'local',
      idempotencyKey: 'op-local-1',
      idempotencyDigest: 'digest-local-1',
      prompt: 'summarize',
      tools: [],
      budget: BUDGET,
      binding: null,
      principal: null,
      history: null,
      now: later(1000)
    });
    expect(again.outcome).toBe('duplicate');
    expect(again.outcome === 'duplicate' && again.run.id).toBe('run_local1');
    const conflict = await store.submitRun({
      runId: 'run_local3',
      taskId: 'task_local3',
      tenantId: 'tenant-a',
      workspaceId: 'ws-1',
      authority: 'local',
      idempotencyKey: 'op-local-1',
      idempotencyDigest: 'digest-other',
      prompt: 'different body',
      tools: [],
      budget: BUDGET,
      binding: null,
      principal: null,
      history: null,
      now: later(2000)
    });
    expect(conflict.outcome).toBe('conflict');
    // Restart-equivalent: a fresh store over the same owner file replays the
    // same idempotency answer — one Run per key, never two.
    const reopened = await SqliteRunStore.open(database);
    const replay = await reopened.submitRun({
      runId: 'run_local4',
      taskId: 'task_local4',
      tenantId: 'tenant-a',
      workspaceId: 'ws-1',
      authority: 'local',
      idempotencyKey: 'op-local-1',
      idempotencyDigest: 'digest-local-1',
      prompt: 'summarize',
      tools: [],
      budget: BUDGET,
      binding: null,
      principal: null,
      history: null,
      now: later(3000)
    });
    expect(replay.outcome).toBe('duplicate');
  });

  it('rejects session submissions fail-closed without a session ledger port (L11)', async () => {
    await expect(
      store.submitRun({
        runId: 'run_sess1',
        taskId: 'task_sess1',
        tenantId: 'tenant-a',
        workspaceId: 'ws-1',
        authority: 'local',
        idempotencyKey: 'op-sess-1',
        idempotencyDigest: 'digest-sess-1',
        prompt: 'hi',
        tools: [],
        budget: BUDGET,
        binding: null,
        principal: null,
        history: null,
        now: T0,
        sessionAdmission: {
          sessionId: 'sess-1',
          inputId: 'in-1',
          role: 'root',
          stopEpoch: 0
        }
      })
    ).rejects.toThrow('session_input_unavailable');
    // No Run row and no task may survive a failed admission.
    const runs = await database.query('SELECT count(*) AS count FROM agent_runs');
    expect(Number((runs.rows[0] as { count: number }).count)).toBe(0);
    const tasks = await database.query('SELECT count(*) AS count FROM agent_tasks');
    expect(Number((tasks.rows[0] as { count: number }).count)).toBe(0);
  });

  it('keeps Run creation one atomic unit — a failure after the insert leaves no Run (L11)', async () => {
    await database.query(
      "CREATE TRIGGER refuse_task BEFORE INSERT ON agent_tasks BEGIN SELECT RAISE(ABORT, 'task_refused'); END"
    );
    await expect(
      store.submitRun({
        runId: 'run_atomic1',
        taskId: 'task_atomic1',
        tenantId: 'tenant-a',
        workspaceId: 'ws-1',
        authority: 'local',
        idempotencyKey: 'op-atomic-1',
        idempotencyDigest: 'digest-atomic-1',
        prompt: 'hi',
        tools: [],
        budget: BUDGET,
        binding: null,
        principal: null,
        history: null,
        now: T0
      })
    ).rejects.toThrow('task_refused');
    const runs = await database.query('SELECT count(*) AS count FROM agent_runs');
    expect(Number((runs.rows[0] as { count: number }).count)).toBe(0);
  });

  it('guards driver writes with optimistic versions and rejects stale owners (L13)', async () => {
    const run = await seed();
    // submitRun leaves driver_version = 0, so a version-0 advance wins the
    // race; only a SECOND writer at the superseded version reads null.
    const first = await store.advanceDriver(run.id, 0, { output: 'x' }, T0);
    expect(first?.output).toBe('x');
    expect(first?.driverVersion).toBe(run.driverVersion + 1);
    const stale = await store.advanceDriver(run.id, 0, { output: 'y' }, later(1));
    expect(stale).toBeNull();
    const current = await store.advanceDriver(
      run.id,
      first!.driverVersion,
      { output: 'partial' },
      later(1)
    );
    expect(current?.output).toBe('partial');
    expect(current?.driverVersion).toBe(first!.driverVersion + 1);
    // A pending run has no direct edge to a terminal state (RUN_TRANSITIONS):
    // enter 'running' first, exactly like the canonical contract suite's
    // seedRun (tests/agent-runtime.test.ts) does before settling.
    const running = await store.advanceDriver(
      run.id,
      current!.driverVersion,
      { status: 'running' },
      later(2)
    );
    expect(running?.status).toBe('running');
    await expect(
      store.advanceDriver(run.id, running!.driverVersion, { status: 'succeeded' }, later(3))
    ).resolves.toMatchObject({ status: 'succeeded' });
    // Terminal runs are closed: the transition itself is refused even when
    // the calling writer holds the current version.
    await expect(
      store.advanceDriver(run.id, running!.driverVersion + 1, { status: 'running' }, later(4))
    ).rejects.toThrow(/Illegal run transition/);
  });

  it('claims, renews and releases dispatch leases with generation fencing', async () => {
    const run = await seed();
    const claim = await dispatch(run.id);
    expect(claim.attempt.status).toBe('in-flight');
    expect(claim.command.target.kind).toBe('local-trusted');
    expect(
      await store.renewDispatchLease({
        attemptId: claim.attempt.id,
        generation: claim.attempt.generation,
        leaseTtlMs: 30_000,
        now: later(10)
      })
    ).toBe(true);
    // Renewal after expiry belongs to the recovery scan, never to the old owner.
    expect(
      await store.renewDispatchLease({
        attemptId: claim.attempt.id,
        generation: claim.attempt.generation,
        leaseTtlMs: 30_000,
        now: later(120_000)
      })
    ).toBe(false);
  });

  it('settles receipts once, archives stale generations and late outcomes as facts (L13)', async () => {
    const run = await seed();
    const claim = await dispatch(run.id);
    const settled = await store.applyReceipt({
      attemptId: claim.attempt.id,
      receipt: {
        attemptId: claim.attempt.id,
        leaseGeneration: claim.attempt.generation,
        outcome: 'succeeded',
        output: { steps: [] }
      },
      now: later(5)
    });
    expect(settled.result).toBe('settled');
    const duplicate = await store.applyReceipt({
      attemptId: claim.attempt.id,
      receipt: {
        attemptId: claim.attempt.id,
        leaseGeneration: claim.attempt.generation,
        outcome: 'succeeded',
        output: { steps: [] }
      },
      now: later(6)
    });
    expect(duplicate.result).toBe('duplicate');
    const late = await store.applyReceipt({
      attemptId: claim.attempt.id,
      receipt: {
        attemptId: claim.attempt.id,
        leaseGeneration: claim.attempt.generation,
        outcome: 'failed',
        error: { code: 'x', message: 'late' }
      },
      now: later(7)
    });
    expect(late.result).toBe('archived');
    const events = await store.listEvents(run.id, 0, 100);
    expect(events.events.some((event) => event.type === 'attempt.late_receipt_archived')).toBe(
      true
    );
  });

  it('never fabricates failure for external-unknown side effects (R04)', async () => {
    const run = await seed();
    if (!(await store.advanceDriver(run.id, 0, { status: 'running' }, T0)))
      throw new Error('advance lost race');
    const created = await store.createCall({
      runId: run.id,
      callId: 'call_unknown',
      kind: 'tool',
      capabilityId: 'remote.act',
      capabilityVersion: '1.0.0',
      input: { toolCallId: 'tc2', name: 'remote.act', arguments: '{}' },
      idempotencyKey: 'idem-unknown',
      sideEffect: 'external-unknown',
      deadlineAt: null,
      // Recovery exercises an already authorized external operation. A call the
      // policy allowed records no approval and dispatches; an ask would hold it
      // pending and consume its outbox row instead.
      approvalVerdict: { kind: 'allow' },
      now: T0
    });
    if (created.outcome !== 'created') throw new Error(created.reason);
    const claim = await store.claimDispatch({ workerId: 'w9', leaseTtlMs: 60_000, now: T0 });
    if (!claim) throw new Error('dispatch not claimed');
    const settled = await store.applyReceipt({
      attemptId: claim.attempt.id,
      receipt: {
        attemptId: claim.attempt.id,
        leaseGeneration: claim.attempt.generation,
        outcome: 'external-unknown'
      },
      now: later(5)
    });
    expect(settled.result).toBe('settled');
    const [call] = await store.listCalls(run.id, ['unknown']);
    expect(call?.error).toMatchObject({ code: 'external_unknown' });
  });

  it('re-dispatches expired safe attempts but settles unknown effects without re-issue (L13)', async () => {
    const run = await seed();
    await dispatch(run.id);
    const actions = await store.recoverExpired({ now: later(120_000), limit: 10 });
    expect(actions).toEqual([
      { action: 're-dispatched', runId: run.id, callId: 'call_run_local1' }
    ]);
    const reclaimed = await store.claimDispatch({
      workerId: 'w2',
      leaseTtlMs: 60_000,
      now: later(121_000)
    });
    expect(reclaimed?.call.id).toBe('call_run_local1');

    const unknownRun = await seed({
      runId: 'run_unknown2',
      taskId: 'task_unknown2',
      idempotencyKey: 'op-unknown-2',
      idempotencyDigest: 'digest-unknown-2'
    });
    if (!(await store.advanceDriver(unknownRun.id, 0, { status: 'running' }, T0)))
      throw new Error('advance lost race');
    const created = await store.createCall({
      runId: unknownRun.id,
      callId: 'call_unknown2',
      kind: 'tool',
      capabilityId: 'remote.act',
      capabilityVersion: '1.0.0',
      input: { toolCallId: 'tc9', name: 'remote.act', arguments: '{}' },
      idempotencyKey: 'idem-unknown-2',
      sideEffect: 'external-unknown',
      deadlineAt: null,
      // Same allowed verdict as call_unknown above (canonical
      // tests/agent-runtime.test.ts recovery case).
      approvalVerdict: { kind: 'allow' },
      now: T0
    });
    if (created.outcome !== 'created') throw new Error(created.reason);
    const claim = await store.claimDispatch({ workerId: 'w3', leaseTtlMs: 60_000, now: T0 });
    expect(claim?.call.id).toBe('call_unknown2');
    const unknownActions = await store.recoverExpired({ now: later(120_000), limit: 10 });
    const forUnknown = unknownActions.filter((action) => action.runId === unknownRun.id);
    // A null (non-graph) driver cannot absorb an unknown side effect: the run
    // itself fails with the honest code — the call is never re-issued.
    expect(forUnknown).toEqual([
      {
        action: 'run-failed',
        runId: unknownRun.id,
        code: 'unknown_side_effect',
        message: 'Call call_unknown2 expired with unknown external side effect'
      }
    ]);
    // The unknown call was never re-queued for execution.
    const requeue = await database.query(
      'SELECT count(*) AS count FROM agent_outbox WHERE call_id = ? AND claimed = 0',
      ['call_unknown2']
    );
    expect(Number((requeue.rows[0] as { count: number }).count)).toBe(0);
  });

  it('converges cancellation with in-flight receipts and blocks new work (L14)', async () => {
    const run = await seed();
    const claim = await dispatch(run.id);
    const requested = await store.cancelRun(run.id, later(10));
    if (requested.outcome !== 'canceling') throw new Error(requested.outcome);
    const settled = await store.applyReceipt({
      attemptId: claim.attempt.id,
      receipt: {
        attemptId: claim.attempt.id,
        leaseGeneration: claim.attempt.generation,
        outcome: 'canceled'
      },
      now: later(20)
    });
    expect(settled.result).toBe('settled');
    if (settled.result !== 'settled') throw new Error('unreachable');
    expect(settled.runFinalized).toBe(true);
    expect(settled.run.status).toBe('canceled');
    // A settled run accepts no further calls or claims.
    const rejected = await store.createCall({
      runId: run.id,
      callId: 'call_after_cancel',
      kind: 'tool',
      capabilityId: 'test.echo',
      capabilityVersion: '1.0.0',
      input: {},
      idempotencyKey: 'idem-after-cancel',
      sideEffect: 'none',
      deadlineAt: null,
      now: later(21)
    });
    expect(rejected.outcome).toBe('rejected');
  });

  it('rewinds to a checkpoint under a new lease generation while archiving old attempts (L13)', async () => {
    const run = await seed();
    const claim = await dispatch(run.id);
    const checkpoint = await store.saveCheckpoint({
      id: 'cp1',
      runId: run.id,
      generation: run.leaseGeneration,
      state: { iteration: 1, transcript: [], pendingTools: [], phase: 'model', finalOutput: null },
      reason: 'before-branch',
      now: later(5)
    });
    const rewound = await store.rewindRun(run.id, checkpoint.id, later(30));
    if (rewound.outcome !== 'rewound') throw new Error(rewound.outcome);
    expect(rewound.run.leaseGeneration).toBe(run.leaseGeneration + 1);
    expect(rewound.run.driverState).toMatchObject({ phase: 'model' });
    // Old in-flight attempts stay settled-open: late receipts archive as facts.
    const attemptRows = await database.query('SELECT id FROM agent_attempts WHERE run_id = ?', [
      run.id
    ]);
    const oldAttemptId = (attemptRows.rows[0] as { id: string }).id;
    const oldAttempt = await store.applyReceipt({
      attemptId: oldAttemptId,
      receipt: {
        attemptId: claim.attempt.id,
        leaseGeneration: claim.attempt.generation,
        outcome: 'succeeded',
        output: {}
      },
      now: later(31)
    });
    expect(oldAttempt.result).toBe('archived');
  });

  it('fails a run whose approval wait outlives the deadline, without touching in-flight work (L14)', async () => {
    const run = await seed();
    if (!(await store.advanceDriver(run.id, 0, { status: 'running' }, T0)))
      throw new Error('advance lost race');
    const created = await store.createCall({
      runId: run.id,
      callId: 'call_approval',
      kind: 'tool',
      capabilityId: 'test.echo',
      capabilityVersion: '1.0.0',
      input: { toolCallId: 'tc3', name: 'test.echo', arguments: '{}' },
      idempotencyKey: 'idem-approval',
      sideEffect: 'none',
      deadlineAt: null,
      now: T0
    });
    if (created.outcome !== 'created') throw new Error(created.reason);
    // Force the call into pending approval directly: the domain layer owns the
    // digest; here the recovery contract is under test.
    await database.transaction([
      {
        sql: 'UPDATE agent_calls SET approval = ? WHERE id = ?',
        params: [
          JSON.stringify({ status: 'pending', requestDigest: 'd', waiver: null }),
          'call_approval'
        ]
      }
    ]);
    const claim = await store.claimDispatch({
      workerId: 'w4',
      leaseTtlMs: 60_000,
      now: later(BUDGET.runDeadlineMs + 1)
    });
    expect(claim).toBeNull();
    const failed = await store.getRun(run.id);
    expect(failed?.status).toBe('failed');
    expect(failed?.failure).toMatchObject({ code: 'budget_exhausted' });
  });

  it('round-trips checkpoints, events and the outbox across a reopen (L13/L19)', async () => {
    const run = await seed();
    await store.saveCheckpoint({
      id: 'cp_rt',
      runId: run.id,
      generation: 1,
      state: { marker: 'keep' },
      reason: 'test',
      now: T0
    });
    await store.appendEvent(run.id, { type: 'note.added', payload: { note: 'x' } }, later(1));
    const migrationHistory = async () =>
      (
        await database.query(
          'SELECT version, checksum FROM keeco_domain_migrations WHERE domain=? ORDER BY version',
          ['agent-runtime']
        )
      ).rows;
    const beforeReopen = await migrationHistory();
    expect(beforeReopen.length).toBeGreaterThan(0);
    const reopened = await SqliteRunStore.open(database);
    expect((await reopened.getCheckpoint('cp_rt'))?.state).toEqual({ marker: 'keep' });
    const page = await reopened.listEvents(run.id, 0, 50);
    expect(page.events.map((event) => event.type)).toContain('note.added');
    expect(page.events[0]!.eventId).toBe(`${run.id}:1`);
    expect(await migrationHistory()).toEqual(beforeReopen);
  });
});

// Compile-time contract reminder: the SQLite store must remain a full RunStore.
export type PersonalLocalStoreIsRunStore = SqliteRunStore extends RunStore ? true : never;
export const satisfiesRunStore: PersonalLocalStoreIsRunStore = true;
