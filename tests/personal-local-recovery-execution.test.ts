import { createUserMessage } from '@keeco/harness/runtime/types';
import type { ToolDispatchIntent } from '@keeco/harness';
import { SessionSeq, type SessionEvent } from '@keeco/harness/runtime/session';
import { mkdtemp, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { beforeEach, afterEach, describe, expect, it } from 'vitest';
import type { RunBudget } from '@keeco/contracts';
import { LateWriteError } from '@keeco/harness';
import { SqliteDatabase, sqliteEngine } from '@keeco/storage';
import type { SubmitRunInput } from '@keeco/agent-runtime';
// Pending A01 export request (same note as the harness suite): the T09
// SQLite ledger ports ship from packages/plugin-platform/src/run-*-sqlite.ts.
import type { LocalRunLedger } from '@keeco/plugin-platform';
import { SqlRunToolApprovalPort } from '../packages/plugin-platform/src/run-tool-approvals.js';
import { SqliteRunStore } from '../packages/agent-runtime/src/store/sqlite.js';
import { migrateSessionLogs } from '../packages/plugin-platform/src/runtime-session-schema.js';
import { localRunLedger } from '../apps/api/src/local-run-ledger.js';

const BUDGET: RunBudget = { maxCalls: 10, maxAttemptsPerCall: 3, runDeadlineMs: 3_600_000 };
// The ledger port reads the owner-process clock (SQLite has no server now()).
// Leases, deadlines and approval expiries are seeded relative to the REAL
// current time; a lapsed lease is produced by writing the exact durable state
// an expiry leaves (the same projection the harness suite's steal test uses)
// so the takeover assertions never race the wall clock.
const T0 = new Date();
const iso = (date: Date) => date.toISOString();

/**
 * T13 recovery, EXECUTION slice (implementation-plan L13/L14/L16 执行列, A2):
 * unknown-state recovery of Run/审批/预算 against the real SQLite owner file
 * through the real T09 ports, seeded by the real T08 SqliteRunStore.
 *
 * File split (A05 mailbox 2026-10-17): `tests/personal-local-recovery.test.ts`
 * is the DATA slice (A02 — verified backups/manifest/restore/drain); this file
 * is the execution half attributed to A04. NOT executed during development —
 * A05 runs it in the unified isolated verification stage.
 *
 * What is deliberately NOT repeated here: the ports' steady-state semantics
 * (claim refusal order, P05 input states, settlement blocking, approvals
 * idempotency) are asserted in `tests/personal-local-harness.test.ts`; the
 * delegation-side unknown-budget recovery (DelegationBudgetRecovery,
 * probeUnconfirmedEnd never releasing, settle-once) is asserted in
 * `tests/personal-local-delegation-budget.test.ts` and
 * `tests/personal-local-delegation-run-budget.test.ts`. This suite covers the
 * crash windows BETWEEN holder lifetimes: takeover after a dead lease, the
 * dead holder's late writes, replay of facts committed before the crash, and
 * the reservation an unproven external effect keeps across a restart.
 */
describe('execution: personal local unknown-state recovery (run, approvals, budget)', () => {
  let directory: string;
  let database: SqliteDatabase;
  let store: SqliteRunStore;
  let ledger: LocalRunLedger;
  let approvals: SqlRunToolApprovalPort;

  const seed = async (overrides: Partial<SubmitRunInput> = {}) => {
    const submitted = await store.submitRun({
      runId: 'run_r1',
      taskId: 'task_r1',
      tenantId: 'tenant-a',
      workspaceId: 'ws-1',
      authority: 'local',
      idempotencyKey: 'op-r-1',
      idempotencyDigest: 'digest-r-1',
      prompt: 'recover',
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

  const claimInput = (runId: string, runtimeSessionId = 'rs-1') => ({
    tenantId: 'tenant-a',
    conversationId: 'conv-1',
    runId,
    runtimeSessionId,
    publicationId: 'pub-local',
    generationId: 'gen-local',
    createdAt: iso(T0)
  });

  /** Claim and return the live ownership record for this holder generation. */
  const claimRun = async (runId: string, runtimeSessionId = 'rs-1') => {
    const claim = await ledger.claimQueuedRun(claimInput(runId, runtimeSessionId));
    if (!claim.claimed) throw new Error(`claim refused: ${JSON.stringify(claim)}`);
    const ownership = await ledger.resolveRunForSession(runtimeSessionId);
    if (!ownership) throw new Error('mapping missing after claim');
    return { claim, ownership };
  };

  /** The durable state a lapsed lease leaves (deterministic expiry). */
  const lapseLease = async (runtimeSessionId: string) => {
    await database.query(
      'UPDATE agent_session_mappings SET lease_expires_at = ? WHERE runtime_session_id = ?',
      [iso(new Date(T0.getTime() - 1)), runtimeSessionId]
    );
  };

  beforeEach(async () => {
    directory = await mkdtemp(join(tmpdir(), 'keeco-recovery-exec-'));
    database = await SqliteDatabase.open(join(directory, 'authority.db'));
    store = await SqliteRunStore.open(database);
    // The session-log tables of the runtime-sessions domain plus the
    // session_aliases projection revalidateRun's agent-execution lookup resolves
    // at prepare time — without the table the port fails closed by design.
    await migrateSessionLogs(database);
    await database.transaction([
      {
        sql: `CREATE TABLE IF NOT EXISTS session_aliases (
          session_id TEXT NOT NULL, source_kind TEXT NOT NULL
        )`,
        script: false
      }
    ]);
    ledger = localRunLedger(database);
    approvals = new SqlRunToolApprovalPort(sqliteEngine(database), { pollMs: 20 });
  });

  afterEach(async () => {
    await database.close();
    await rm(directory, { recursive: true, force: true });
  });

  it('L13 run crash: takeover demotes the dead in-flight intent, rejects its late receipt, never re-sends it, and settlement stays blocked', async () => {
    const run = await seed({
      runId: 'run_crash',
      taskId: 'task_crash',
      idempotencyKey: 'op-crash',
      idempotencyDigest: 'd-crash'
    });
    // Holder 1 claims, records the dispatch intent (the "发出请求" boundary),
    // then dies without any receipt.
    const first = await claimRun(run.id);
    const intent: ToolDispatchIntent = {
      executionPin: { capability: 'test.echo' },
      schemaDigest: 'sha256:' + 'a'.repeat(64),
      sideEffect: 'none',
      arguments: { text: 'side effect' }
    };
    const begun = await ledger.beginDispatch({
      ownership: first.ownership,
      callId: 'call_unk',
      attemptId: 'att_unk',
      providerOrTool: 'test.echo',
      kind: 'tool',
      intent
    });
    expect(begun.state).toBe('new');
    // Restart: the lease lapsed; the next claim is a legitimate dead-fence
    // takeover (mint a fresh fence, demote the foreign in-flight intent).
    await lapseLease('rs-1');
    const second = await claimRun(run.id);
    expect(second.claim.transitioned).toBe(false);
    expect(second.claim.fence).not.toBe(first.claim.fence);
    const demoted = await database.query(
      'SELECT dispatch_state, writer_fence FROM agent_call_correlations WHERE run_id = ? AND call_id = ?',
      [run.id, 'call_unk']
    );
    expect(demoted.rows[0]).toMatchObject({ dispatch_state: 'external-unknown' });
    expect((demoted.rows[0] as { writer_fence: string }).writer_fence).toBe(
      first.ownership.writerFence
    );
    // The dead holder's late receipt is rejected — never a write over the new
    // owner (the mapping row already carries the fresh fence).
    await expect(
      ledger.recordReceipt(
        {
          runId: run.id,
          callId: 'call_unk',
          attemptId: 'att_unk',
          providerOrTool: 'test.echo',
          kind: 'tool',
          intent,
          dispatchState: 'in-flight',
          writerFence: first.ownership.writerFence,
          intentRecordedAt: iso(T0)
        },
        { outcome: 'succeeded', result: { text: 'late' } }
      )
    ).rejects.toThrow(LateWriteError);
    // Replay of the unknown call answers 'external-unknown' — the effect is
    // unknowable, so it is never auto re-sent as a fresh dispatch.
    const replayed = await ledger.beginDispatch({
      ownership: second.ownership,
      callId: 'call_unk',
      attemptId: 'att_unk2',
      providerOrTool: 'test.echo',
      kind: 'tool',
      intent
    });
    expect(replayed.state).toBe('external-unknown');
    // And the run's terminal state is not yet knowable: settlement blocks on
    // the unknown intent instead of trusting the absence of failure.
    expect(await ledger.settleBridgedRun(run.id, { output: null })).toEqual({
      settled: false,
      outcome: 'failed',
      blocked: 'external-unknown'
    });
  });

  it('L13 receipt-survives-crash: the durable receipt replays to the next holder once, and settlement lands once without rewriting the settled outcome', async () => {
    const run = await seed({
      runId: 'run_receipt',
      taskId: 'task_receipt',
      idempotencyKey: 'op-receipt',
      idempotencyDigest: 'd-receipt'
    });
    const first = await claimRun(run.id, 'rs-rcpt');
    const intent: ToolDispatchIntent = {
      executionPin: { capability: 'test.echo' },
      schemaDigest: 'sha256:' + 'a'.repeat(64),
      sideEffect: 'none',
      arguments: { text: 'done' }
    };
    await ledger.beginDispatch({
      ownership: first.ownership,
      callId: 'call_rc1',
      attemptId: 'att_rc1',
      providerOrTool: 'test.echo',
      kind: 'tool',
      intent
    });
    // The result WAS durably recorded before the crash (收到结果已落盘).
    await ledger.recordReceipt(
      {
        runId: run.id,
        callId: 'call_rc1',
        attemptId: 'att_rc1',
        providerOrTool: 'test.echo',
        kind: 'tool',
        intent,
        dispatchState: 'in-flight',
        writerFence: first.ownership.writerFence,
        intentRecordedAt: iso(T0)
      },
      { outcome: 'succeeded', result: { text: 'done' } }
    );
    await lapseLease('rs-rcpt');
    const second = await claimRun(run.id, 'rs-rcpt');
    // Recovery consumes the recorded receipt instead of re-calling.
    const replayed = await ledger.beginDispatch({
      ownership: second.ownership,
      callId: 'call_rc1',
      attemptId: 'att_rc1',
      providerOrTool: 'test.echo',
      kind: 'tool',
      intent
    });
    expect(replayed.state).toBe('completed');
    if (replayed.state === 'completed') {
      expect(replayed.receipt.outcome).toBe('succeeded');
      expect(replayed.receipt.result).toMatchObject({ text: 'done' });
    }
    // The replay charged no second attempt: the run's usage is what holder 1
    // left behind.
    const usageRow = await database.query('SELECT usage FROM agent_runs WHERE id = ?', [run.id]);
    expect(JSON.parse((usageRow.rows[0] as { usage: string }).usage)).toMatchObject({
      callsCreated: 1,
      attemptsCreated: 1
    });
    // The recovered holder settles from the receipt, exactly once.
    const settled = await ledger.settleBridgedRun(run.id, {
      output: null,
      writerFence: second.ownership.writerFence
    });
    expect(settled).toEqual({ settled: true, outcome: 'succeeded' });
    // Repeated settlement converges and rewrites nothing (重复结算不得改写).
    expect(await ledger.settleBridgedRun(run.id, { output: 'overwritten' })).toEqual({
      settled: false,
      outcome: 'failed',
      blocked: 'run-not-running'
    });
    const after = await database.query('SELECT status, output FROM agent_runs WHERE id = ?', [
      run.id
    ]);
    expect(after.rows[0]).toMatchObject({ status: 'succeeded', output: 'done' });
    const settlements = await database.query(
      'SELECT count(*) AS settlements FROM agent_call_correlations WHERE run_id = ? AND call_id = ?',
      [run.id, `bridge:${run.id}:settlement`]
    );
    expect(Number((settlements.rows[0] as { settlements: number }).settlements)).toBe(1);
  });

  it('L13 accepted-input crash: the committed accept replays its stored verdict to the recovered holder, the dead holder is fenced out, and processing completes under the new owner', async () => {
    const run = await seed({
      runId: 'run_input',
      taskId: 'task_input',
      idempotencyKey: 'op-input',
      idempotencyDigest: 'd-input'
    });
    await database.query(
      "INSERT INTO agent_session_logs (runtime_session_id, header, inherited_event_count, materialized) VALUES ('rs-in', '{}', 0, 0)"
    );
    const first = await claimRun(run.id, 'rs-in');
    await ledger.recordRunInput({ runId: run.id, inputId: 'in-1', content: 'recover me' });
    const envelope: SessionEvent = {
      type: 'user/message',
      time: T0.getTime(),
      surfaceOp: 'append',
      seq: SessionSeq(0),
      data: createUserMessage({
        source: { kind: 'user', inputId: 'in-1' },
        content: [{ type: 'text', text: 'recover me' }]
      })
    };
    await ledger.acceptRunInput({
      runId: run.id,
      runtimeSessionId: 'rs-in',
      tenantId: 'tenant-a',
      inputId: 'in-1',
      writerFence: first.ownership.writerFence,
      expectedSessionEventCount: 0,
      event: envelope
    });
    // Crash after the accept committed (the 'accepted' boundary); restart.
    await lapseLease('rs-in');
    const second = await claimRun(run.id, 'rs-in');
    // The dead holder cannot push the recovered session log forward.
    await expect(
      ledger.acceptRunInput({
        runId: run.id,
        runtimeSessionId: 'rs-in',
        tenantId: 'tenant-a',
        inputId: 'in-1',
        writerFence: first.ownership.writerFence,
        expectedSessionEventCount: 1,
        event: { ...envelope, seq: SessionSeq(1) }
      })
    ).rejects.toThrow(LateWriteError);
    // The recovered holder replays the committed verdict — whatever expected
    // count a restarted caller recomputed, the stored receipt IS the answer.
    expect(
      await ledger.acceptRunInput({
        runId: run.id,
        runtimeSessionId: 'rs-in',
        tenantId: 'tenant-a',
        inputId: 'in-1',
        writerFence: second.ownership.writerFence,
        expectedSessionEventCount: 1,
        event: { ...envelope, seq: SessionSeq(1) }
      })
    ).toEqual({ inputSeq: 1, sessionEventSeq: 0, replay: true, nextSessionEventCount: 1 });
    // Durable turn completion lets the recovered holder finish processing.
    await database.transaction([
      {
        sql: "INSERT INTO agent_session_events (runtime_session_id, seq, event) VALUES ('rs-in', 1, ?)",
        params: [JSON.stringify({ type: 'turn/start', seq: 1, data: { turn: 1 } })]
      },
      {
        sql: "INSERT INTO agent_session_events (runtime_session_id, seq, event) VALUES ('rs-in', 2, ?)",
        params: [
          JSON.stringify({
            type: 'agent/inbox/spliced',
            seq: 2,
            data: {
              target: 'next-turn',
              start: 0,
              removedCount: 0,
              inserted: [{ source: { kind: 'user', inputId: 'in-1' } }]
            }
          })
        ]
      },
      {
        sql: "INSERT INTO agent_session_events (runtime_session_id, seq, event) VALUES ('rs-in', 3, ?)",
        params: [
          JSON.stringify({
            type: 'agent/inbox/spliced',
            seq: 3,
            data: { target: 'next-turn', start: 0, removedCount: 1, inserted: [] }
          })
        ]
      },
      {
        sql: "INSERT INTO agent_session_events (runtime_session_id, seq, event) VALUES ('rs-in', 4, ?)",
        params: [
          JSON.stringify({
            type: 'turn/end',
            seq: 4,
            data: { turn: 1, reason: { kind: 'completed' } }
          })
        ]
      },
      {
        sql: "UPDATE agent_session_logs SET event_count=5 WHERE runtime_session_id='rs-in'"
      }
    ]);
    expect(
      await ledger.acknowledgeInputProcessed({
        runId: run.id,
        runtimeSessionId: 'rs-in',
        inputId: 'in-1',
        writerFence: second.ownership.writerFence
      })
    ).toBe(true);
    expect(
      await ledger.acknowledgeInputProcessed({
        runId: run.id,
        runtimeSessionId: 'rs-in',
        inputId: 'in-1',
        writerFence: second.ownership.writerFence
      })
    ).toBe(false);
  });

  it('L14 approval crash: the ask survives restart, a decision committed during downtime replays exactly once, and terminal convergence cancels what stayed pending', async () => {
    const run = await seed({
      runId: 'run_ap',
      taskId: 'task_ap',
      idempotencyKey: 'op-ap-r',
      idempotencyDigest: 'd-ap-r'
    });
    const first = await claimRun(run.id, 'rs-ap');
    const ask = {
      runId: run.id,
      runtimeSessionId: 'rs-ap',
      callId: 'call_ap1',
      toolName: 'fs.write',
      argumentsDigest: 'digest-ap-r1',
      argumentsJson: '{"path":"a.txt"}',
      reason: 'write file',
      writerFence: first.ownership.writerFence,
      expiresAt: new Date(T0.getTime() + 3_600_000)
    };
    expect((await approvals.recordPendingApproval(ask)).outcome).toBe('recorded');
    const secondAsk = { ...ask, callId: 'call_ap2' };
    expect((await approvals.recordPendingApproval(secondAsk)).outcome).toBe('recorded');
    // Crash while waiting; the HUMAN decides during the downtime window — the
    // durable row takes the decision with no live holder involved.
    await lapseLease('rs-ap');
    const decided = await approvals.decideApproval({
      runId: run.id,
      callId: 'call_ap1',
      decision: 'approved',
      requestDigest: 'digest-ap-r1',
      decidedBy: 'user-1',
      now: new Date()
    });
    expect(decided.outcome).toBe('decided');
    const second = await claimRun(run.id, 'rs-ap');
    // The re-execution re-asks with the SAME digest under the NEW fence and
    // consumes the crash-window decision (至多一次有效消费).
    const replay = await approvals.recordPendingApproval({
      ...ask,
      writerFence: second.ownership.writerFence
    });
    expect(replay.outcome).toBe('replay');
    if (replay.outcome === 'replay') expect(replay.record.status).toBe('approved');
    const controller = new AbortController();
    expect(await approvals.awaitApproval(run.id, 'call_ap1', controller.signal)).toBe('approved');
    // A second decision on the consumed row refuses; a divergent-digest re-ask
    // (变更参数) never touches the original verdict.
    expect(
      (
        await approvals.decideApproval({
          runId: run.id,
          callId: 'call_ap1',
          decision: 'rejected',
          requestDigest: 'digest-ap-r1',
          decidedBy: 'user-1',
          now: new Date()
        })
      ).outcome
    ).toBe('refused');
    expect(
      (
        await approvals.recordPendingApproval({
          ...ask,
          writerFence: second.ownership.writerFence,
          argumentsDigest: 'digest-divergent',
          argumentsJson: '{"path":"b.txt"}'
        })
      ).outcome
    ).toBe('refused');
    // Terminal convergence: the run settles, the still-pending ask is
    // cancelled, and the cancelled verdict replays to any re-ask — a cancelled
    // operation cannot resume execution, and a late approval refuses.
    expect(await ledger.settleBridgedRun(run.id, { output: null })).toEqual({
      settled: true,
      outcome: 'failed'
    });
    expect(await approvals.cancelPendingApprovals(run.id)).toBe(1);
    const cancelled = await approvals.recordPendingApproval({
      ...secondAsk,
      writerFence: second.ownership.writerFence
    });
    expect(cancelled.outcome).toBe('replay');
    if (cancelled.outcome === 'replay') {
      expect(cancelled.record.status).toBe('cancelled');
      expect(cancelled.record.decidedBy).toBe('terminal-run');
    }
    expect(
      (
        await approvals.decideApproval({
          runId: run.id,
          callId: 'call_ap2',
          decision: 'approved',
          requestDigest: 'digest-ap-r1',
          decidedBy: 'user-1',
          now: new Date()
        })
      ).outcome
    ).toBe('refused');
    // The consumed approval decision is history — terminal cancel never
    // rewrites an already-decided row.
    const listed = await approvals.listApprovals(run.id);
    expect(listed.find((row) => row.callId === 'call_ap1')?.status).toBe('approved');
  });

  it('L16 budget unknown: an unproven external effect keeps its reservation across the restart — nothing at this port releases it without a receipt', async () => {
    const run = await seed({
      runId: 'run_bu',
      taskId: 'task_bu',
      idempotencyKey: 'op-bu',
      idempotencyDigest: 'd-bu',
      budget: { ...BUDGET, maxCalls: 1 }
    });
    const first = await claimRun(run.id, 'rs-bu');
    const intent: ToolDispatchIntent = {
      executionPin: { capability: 'test.echo' },
      schemaDigest: 'sha256:' + 'a'.repeat(64),
      sideEffect: 'none',
      arguments: { text: 'spent' }
    };
    expect(
      (
        await ledger.beginDispatch({
          ownership: first.ownership,
          callId: 'call_spent',
          attemptId: 'att_spent',
          providerOrTool: 'test.echo',
          kind: 'tool',
          intent
        })
      ).state
    ).toBe('new');
    // The provider accepted the call, then the holder died with no receipt
    // (供应商接收后进程退出 — the reservation is now UNKNOWN, not free).
    await lapseLease('rs-bu');
    const second = await claimRun(run.id, 'rs-bu');
    // The unknown call keeps its reservation: a fresh call is refused even
    // though the budget was never exceeded in receipts.
    expect(
      await ledger.beginDispatch({
        ownership: second.ownership,
        callId: 'call_fresh',
        attemptId: 'att_fresh',
        providerOrTool: 'test.echo',
        kind: 'tool',
        intent: {
          executionPin: { capability: 'test.echo' },
          schemaDigest: 'sha256:' + 'a'.repeat(64),
          sideEffect: 'none',
          arguments: {}
        }
      })
    ).toEqual({ state: 'refused', reason: 'budget_exhausted' });
    // Settlement is blocked on the unknown intent — no end proof, no release.
    expect(await ledger.settleBridgedRun(run.id, { output: null })).toEqual({
      settled: false,
      outcome: 'failed',
      blocked: 'external-unknown'
    });
    // The durable facts the R04 reconciler consumes: the unknown
    // state and the DEAD holder's fence survive the restart, so no path here
    // can mistake the reservation for released.
    const correlations = await ledger.loadCorrelations(run.id);
    expect(correlations).toHaveLength(1);
    expect(correlations[0]).toMatchObject({
      callId: 'call_spent',
      dispatchState: 'external-unknown',
      writerFence: first.ownership.writerFence
    });
    const usageRow = await database.query('SELECT usage FROM agent_runs WHERE id = ?', [run.id]);
    expect(JSON.parse((usageRow.rows[0] as { usage: string }).usage)).toMatchObject({
      callsCreated: 1,
      attemptsCreated: 1
    });
  });
});
