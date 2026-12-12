import type { ToolDispatchIntent } from '@keeco/harness';
import { mkdtemp, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { beforeEach, afterEach, describe, expect, it } from 'vitest';
import type { RunBudget } from '@keeco/contracts';
import type { SessionOwnershipRecord } from '@keeco/harness';
import { SqliteDatabase, sqliteEngine } from '@keeco/storage';
import type { SubmitRunInput } from '@keeco/agent-runtime';
// Pending A01 export request (same note as the harness/recovery suites): the
// T09 SQLite ledger ports ship from packages/plugin-platform/src/run-*-sqlite.ts.
import type { LocalRunLedger } from '@keeco/plugin-platform';
import { SqlRunToolApprovalPort } from '../packages/plugin-platform/src/run-tool-approvals.js';
import { SqliteRunStore } from '../packages/agent-runtime/src/store/sqlite.js';
import { migrateSessionLogs } from '../packages/plugin-platform/src/runtime-session-schema.js';
import { localRunLedger } from '../apps/api/src/local-run-ledger.js';

const BUDGET: RunBudget = { maxCalls: 10, maxAttemptsPerCall: 3, runDeadlineMs: 3_600_000 };
// Real-clock discipline (SQLite has no server now()): seeds and expiries are
// relative to the REAL current time; a lapsed lease is written as the exact
// durable state an expiry leaves, so no assertion races the wall clock.
const T0 = new Date();
const iso = (date: Date) => date.toISOString();

/**
 * Cancellation races across the bridge boundary (A04 goal item 6: 取消竞态;
 * implementation-plan L14 "取消与完成交错", P11/V94 bridged-cancel semantics).
 * Real SqliteRunStore + real T09 ledger/approval ports on one owner file.
 *
 * Designed facts this suite pins (from run-orchestrator.cancelBridgedRun and
 * both cancelRun twins — NOT new behavior, the race interleavings no other
 * suite asserts):
 * - store.cancelRun probes agent_attempts for in-flight work; a BRIDGED run's
 *   dispatches live in agent_call_correlations, so a user cancel flips the run
 *   row straight to 'canceled' and the holder's side converges by REFUSAL
 *   (next beginDispatch 'run-not-running'), approval sweep, and release;
 * - receipts are facts: a still-leased holder records the external outcome
 *   AFTER the cancel (bounded drain — 取消不销毁回执路径);
 * - a cancel that lands first is terminal — even a dead-fence takeover cannot
 *   resurrect the run (claim refuses 'terminal' before minting any fence).
 *
 * Store-level cancel convergence (canceling → canceled receipt on the legacy
 * dispatch loop) is asserted in tests/personal-local-run-store.test.ts; the
 * delegation cancel-first barrier in tests/personal-local-delegation-inbox.test.ts.
 */
describe('execution: personal local cancellation races (bridge takeover, receipts, approvals)', () => {
  let directory: string;
  let database: SqliteDatabase;
  let store: SqliteRunStore;
  let ledger: LocalRunLedger;
  let approvals: SqlRunToolApprovalPort;

  const seed = async (overrides: Partial<SubmitRunInput> = {}) => {
    const submitted = await store.submitRun({
      runId: 'run_c1',
      taskId: 'task_c1',
      tenantId: 'tenant-a',
      workspaceId: 'ws-1',
      authority: 'local',
      idempotencyKey: 'op-c-1',
      idempotencyDigest: 'digest-c-1',
      prompt: 'cancel me',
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
    createdAt: T0.toISOString()
  });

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

  const beginTool = (ownership: SessionOwnershipRecord, callId: string, attemptId: string) =>
    ledger.beginDispatch({
      ownership,
      callId,
      attemptId,
      providerOrTool: 'test.echo',
      kind: 'tool',
      intent: {
        executionPin: { capability: 'test.echo' },
        schemaDigest: 'sha256:' + 'a'.repeat(64),
        sideEffect: 'none' as const,
        arguments: {}
      }
    });

  beforeEach(async () => {
    directory = await mkdtemp(join(tmpdir(), 'keeco-cancel-races-'));
    database = await SqliteDatabase.open(join(directory, 'authority.db'));
    store = await SqliteRunStore.open(database);
    // The session-log tables of the runtime-sessions domain, and session_aliases
    // so revalidateRun's agent-execution alias lookup resolves at prepare time —
    // the port fails closed without them.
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

  it('a cancel that lands first is terminal: no takeover claim, no fence minted, no resurrection', async () => {
    const run = await seed({
      runId: 'run_cancel_pending',
      taskId: 'task_cp',
      idempotencyKey: 'op-cp',
      idempotencyDigest: 'd-cp'
    });
    // The queue is slow; the user cancels before any holder ever claims.
    const canceled = await store.cancelRun(run.id, new Date());
    expect(canceled.outcome).toBe('canceled');
    // The dead race: even a legitimate fresh claim cannot resurrect the run —
    // the terminal refusal precedes any fence minting.
    expect(await ledger.claimQueuedRun(claimInput(run.id))).toEqual({
      claimed: false,
      reason: 'terminal'
    });
    // No mapping row was ever created — nothing holds, nothing must drain.
    const mappings = await database.query(
      'SELECT count(*) AS count FROM agent_session_mappings WHERE run_id = ?',
      [run.id]
    );
    expect(Number((mappings.rows[0] as { count: number }).count)).toBe(0);
    // Idempotent re-cancel refuses on the terminal state, it does not rewrite.
    expect((await store.cancelRun(run.id, new Date())).outcome).toBe('rejected');
  });

  it('user cancel during a live bridged dispatch: the row flips, new work refuses, receipts still land as facts, approvals converge', async () => {
    const run = await seed({
      runId: 'run_cancel_live',
      taskId: 'task_cl',
      idempotencyKey: 'op-cl',
      idempotencyDigest: 'd-cl'
    });
    const { ownership } = await claimRun(run.id, 'rs-cl');
    // One completed fact, one open external call, one pending ask.
    const doneIntent: ToolDispatchIntent = {
      executionPin: { capability: 'test.echo' },
      schemaDigest: 'sha256:' + 'a'.repeat(64),
      sideEffect: 'none' as const,
      arguments: {}
    };
    await ledger.beginDispatch({
      ownership,
      callId: 'call_ok',
      attemptId: 'att_ok',
      providerOrTool: 'test.echo',
      kind: 'tool',
      intent: doneIntent
    });
    await ledger.recordReceipt(
      {
        runId: run.id,
        callId: 'call_ok',
        attemptId: 'att_ok',
        providerOrTool: 'test.echo',
        kind: 'tool',
        intent: doneIntent,
        dispatchState: 'in-flight',
        writerFence: ownership.writerFence,
        intentRecordedAt: iso(T0)
      },
      { outcome: 'succeeded', result: { text: 'already done' } }
    );
    expect((await beginTool(ownership, 'call_live', 'att_live')).state).toBe('new');
    const ask = {
      runId: run.id,
      runtimeSessionId: 'rs-cl',
      callId: 'call_ap',
      toolName: 'fs.write',
      argumentsDigest: 'digest-cr',
      argumentsJson: '{"path":"a.txt"}',
      reason: 'write file',
      writerFence: ownership.writerFence,
      expiresAt: new Date(T0.getTime() + 3_600_000)
    };
    expect((await approvals.recordPendingApproval(ask)).outcome).toBe('recorded');
    // The user cancels mid-dispatch. Bridged dispatches have no agent_attempts,
    // so the ledger flips the run row immediately (cancelBridgedRun's stated
    // precondition) and the holder converges BY REFUSAL.
    expect((await store.cancelRun(run.id, new Date())).outcome).toBe('canceled');
    // New work refuses — the designed convergence trigger.
    expect(await beginTool(ownership, 'call_after', 'att_after')).toEqual({
      state: 'refused',
      reason: 'run-not-running'
    });
    // Completed facts stay consumable after the cancel (no re-call).
    const replay = await beginTool(ownership, 'call_ok', 'att_ok');
    expect(replay.state).toBe('completed');
    if (replay.state === 'completed')
      expect(replay.receipt.result).toMatchObject({ text: 'already done' });
    // The open call's row is the durable fact of an in-flight external call.
    const live = await beginTool(ownership, 'call_live', 'att_live');
    expect(live.state).toBe('in-flight');
    if (live.state === 'in-flight') expect(live.holderFence).toBe(ownership.writerFence);
    // Bounded drain: the still-leased holder records the external outcome AFTER
    // the cancel — the receipt path is a fact ledger, cancel never destroys it.
    const liveIntent = {
      executionPin: { capability: 'test.echo' },
      schemaDigest: 'sha256:' + 'a'.repeat(64),
      sideEffect: 'none' as const,
      arguments: {}
    };
    await ledger.recordReceipt(
      {
        runId: run.id,
        callId: 'call_live',
        attemptId: 'att_live',
        providerOrTool: 'test.echo',
        kind: 'tool',
        intent: liveIntent,
        dispatchState: 'in-flight',
        writerFence: ownership.writerFence,
        intentRecordedAt: iso(T0)
      },
      { outcome: 'cancelled', reason: 'user' }
    );
    const recorded = await ledger.loadCorrelations(run.id, ['call_live']);
    expect(recorded[0]?.dispatchState).toBe('completed');
    expect(recorded[0]?.receipt?.outcome).toBe('cancelled');
    // Approval convergence (the orchestrator's sweep): the pending ask can
    // never apply — a cancelled operation does not execute.
    expect(await approvals.cancelPendingApprovals(run.id)).toBe(1);
    const controller = new AbortController();
    expect(await approvals.awaitApproval(run.id, 'call_ap', controller.signal)).toBe('cancelled');
    // 取消与完成交错: the cancel's terminal write landed first, so settlement
    // reports the convergence refusal — the run stays the user's 'canceled'.
    expect(await ledger.settleBridgedRun(run.id, { output: null })).toEqual({
      settled: false,
      outcome: 'failed',
      blocked: 'run-not-running'
    });
    const row = await database.query('SELECT status FROM agent_runs WHERE id = ?', [run.id]);
    expect((row.rows[0] as { status: string }).status).toBe('canceled');
  });

  it('cancel during the crash window beats the dead-fence takeover: terminal refusal first, durable history untouched', async () => {
    const run = await seed({
      runId: 'run_cancel_crash',
      taskId: 'task_cc',
      idempotencyKey: 'op-cc',
      idempotencyDigest: 'd-cc'
    });
    const { ownership } = await claimRun(run.id, 'rs-cc');
    expect((await beginTool(ownership, 'call_open', 'att_open')).state).toBe('new');
    // The holder dies mid-call (lease lapses); the user cancels during the
    // crash window, BEFORE any takeover arrives.
    await lapseLease('rs-cc');
    expect((await store.cancelRun(run.id, new Date())).outcome).toBe('canceled');
    // The takeover loses the race: the terminal refusal precedes the dead-fence
    // steal — no new holder, no fence mint, no resurrection.
    expect(await ledger.claimQueuedRun(claimInput(run.id, 'rs-cc'))).toEqual({
      claimed: false,
      reason: 'terminal'
    });
    const mapping = await database.query(
      'SELECT writer_fence, lease_expires_at FROM agent_session_mappings WHERE run_id = ?',
      [run.id]
    );
    expect((mapping.rows[0] as { writer_fence: string }).writer_fence).toBe(ownership.writerFence);
    // The open call stays exactly what it was — durable history for R04
    // reconciliation, never re-queued, never re-sent.
    const correlations = await ledger.loadCorrelations(run.id);
    expect(correlations).toHaveLength(1);
    expect(correlations[0]).toMatchObject({
      callId: 'call_open',
      dispatchState: 'in-flight',
      writerFence: ownership.writerFence
    });
    expect(await ledger.settleBridgedRun(run.id, { output: null })).toEqual({
      settled: false,
      outcome: 'failed',
      blocked: 'run-not-running'
    });
    // The dead mapping still releases cleanly (idempotent cleanup — the ledger
    // keeps its history, the hold does not linger).
    await ledger.releaseWriter(ownership);
    const released = await database.query(
      'SELECT released_at FROM agent_session_mappings WHERE run_id = ?',
      [run.id]
    );
    expect((released.rows[0] as { released_at: string | null }).released_at).not.toBeNull();
  });
});
