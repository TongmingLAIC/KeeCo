import { createUserMessage } from '@keeco/harness/runtime/types';
import type { ToolDispatchIntent } from '@keeco/harness';
import { SessionSeq, type SessionEvent } from '@keeco/harness/runtime/session';
import { mkdtemp, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { beforeEach, afterEach, describe, expect, it, vi } from 'vitest';
import type { RunBudget } from '@keeco/contracts';
import {
  LateWriteError,
  RunInputConflictError,
  type RunLedgerPort,
  type RunToolApprovalPort
} from '@keeco/harness';
import { SqliteDatabase, sqliteEngine } from '@keeco/storage';
import type { SubmitRunInput } from '@keeco/agent-runtime';
// The T09 SQLite ledger ports and the T08 store now resolve through the
// package indexes (dist) like every other backend test; the earlier direct
// ../packages/*/src imports made this whole file fail at module load whenever
// a source path moved (the T1259 H04/H11/H18/H19 signature).
import { SqlRunToolApprovalPort, type LocalRunLedger, runLedgerKey } from '@keeco/plugin-platform';
import { buildExecutionBinding, SqliteRunStore } from '@keeco/agent-runtime';
import { newEntityId } from '@keeco/ids';
import { agentRuntimeTools } from '@keeco/plugins/sessions';
import { SessionItemProjection, openSqliteSessionStore } from '@keeco/session';
import { SessionModelMessages, SqlSessionMessageEvidenceSource } from '@keeco/execution-plane';
import { migrateSessionLogs } from '../packages/plugin-platform/src/runtime-session-schema.js';
import { localRunLedger } from '../apps/api/src/local-run-ledger.js';

const BUDGET: RunBudget = { maxCalls: 10, maxAttemptsPerCall: 3, runDeadlineMs: 3_600_000 };
// The ledger port reads the owner-process clock (SQLite has no server now(),
// exactly like PG's now()) — there is no injectable clock. So run deadlines
// and leases must be seeded relative to the REAL current time, never a fixed
// historical timestamp, or every dispatch would refuse budget_exhausted.
const T0 = new Date();
const iso = (date: Date) => date.toISOString();

/**
 * T09 assertion source: the SQLite RunLedger + tool-approval
 * ports against the single owner file, seeded through the real T08
 * SqliteRunStore. The session-log tables come from the runtime-sessions
 * domain migration, so accept/ack run against the true column contract. NOT executed during development —
 * A05 runs it in the unified isolated verification stage.
 */
describe('personal-local harness ledger (SQLite owner)', () => {
  let directory: string;
  let database: SqliteDatabase;
  let store: SqliteRunStore;
  let ledger: LocalRunLedger;
  let approvals: SqlRunToolApprovalPort;

  const seed = async (overrides: Partial<SubmitRunInput> = {}) => {
    const submitted = await store.submitRun({
      runId: 'run_h1',
      taskId: 'task_h1',
      tenantId: 'tenant-a',
      workspaceId: 'ws-1',
      authority: 'local',
      idempotencyKey: 'op-h-1',
      idempotencyDigest: 'digest-h-1',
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

  const claimInput = (runId: string, runtimeSessionId = 'rs-1') => ({
    tenantId: 'tenant-a',
    conversationId: 'conv-1',
    runId,
    runtimeSessionId,
    publicationId: 'pub-local',
    generationId: 'gen-local',
    createdAt: iso(T0)
  });

  /** Claim a seeded pending run and return the live ownership record. */
  const claimRun = async (runId: string, runtimeSessionId = 'rs-1') => {
    const claim = await ledger.claimQueuedRun(claimInput(runId, runtimeSessionId));
    if (!claim.claimed) throw new Error(`claim refused: ${JSON.stringify(claim)}`);
    const ownership = await ledger.resolveRunForSession(runtimeSessionId);
    if (!ownership) throw new Error('mapping missing after claim');
    return { claim, ownership };
  };

  beforeEach(async () => {
    directory = await mkdtemp(join(tmpdir(), 'keeco-harness-ledger-'));
    database = await SqliteDatabase.open(join(directory, 'authority.db'));
    store = await SqliteRunStore.open(database);
    // The session-log tables of the runtime-sessions domain, plus the
    // minimal projection of A03's session_aliases its agent-execution lookup reads. The
    // deployed owner file carries both domains; revalidateRun's EXISTS on
    // session_aliases resolves at prepare time even for non-session runs, so
    // the table must exist or the port fails closed (by design).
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

  it('shares the run coordinate key with SqliteRunStore (L18)', async () => {
    // The literal contract: SqliteRunStore.runLock coordinates on
    // `agent-run:<id>`; the ledger port must use the SAME key or the
    // bridge claim and the store's dispatch claim stop excluding each
    // other (PG closes this with the agent_runs row lock).
    expect(runLedgerKey('run_x')).toBe('agent-run:run_x');
    await seed({
      runId: 'run_x',
      taskId: 'task_x',
      idempotencyKey: 'op-x',
      idempotencyDigest: 'd-x'
    });
    // Deterministic serialization probe: a store-key section held open must
    // gate claimQueuedRun's transition — no check-then-act interleave.
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    void database
      .coordinate('agent-run:run_x', async () => {
        await gate;
      })
      .catch(() => {});
    await new Promise((resolve) => setTimeout(resolve, 30));
    const claimPromise = ledger.claimQueuedRun(claimInput('run_x'));
    await new Promise((resolve) => setTimeout(resolve, 30));
    const mid = await database.query('SELECT status FROM agent_runs WHERE id = ?', ['run_x']);
    expect((mid.rows[0] as { status: string }).status).toBe('pending');
    release();
    const claim = await claimPromise;
    expect(claim.claimed).toBe(true);
    const after = await database.query('SELECT status FROM agent_runs WHERE id = ?', ['run_x']);
    expect((after.rows[0] as { status: string }).status).toBe('running');
  });

  it('claimQueuedRun walks the refusal order and only then transitions (L13)', async () => {
    expect(await ledger.claimQueuedRun(claimInput('run_missing'))).toEqual({
      claimed: false,
      reason: 'not-found'
    });
    const terminal = await seed({
      runId: 'run_term',
      taskId: 'task_term',
      idempotencyKey: 'op-term',
      idempotencyDigest: 'd-term'
    });
    // pending → succeeded is not a legal transition (RUN_TRANSITIONS): the
    // terminal fixture walks pending → running → succeeded like real settles.
    const terminalRunning = await store.advanceDriver(terminal.id, 0, { status: 'running' }, T0);
    if (!terminalRunning) throw new Error('advance lost race');
    if (
      !(await store.advanceDriver(
        terminal.id,
        terminalRunning.driverVersion,
        { status: 'succeeded' },
        T0
      ))
    )
      throw new Error('advance lost race');
    expect(await ledger.claimQueuedRun(claimInput('run_term'))).toEqual({
      claimed: false,
      reason: 'terminal'
    });
    const advancing = await seed({
      runId: 'run_adv',
      taskId: 'task_adv',
      idempotencyKey: 'op-adv',
      idempotencyDigest: 'd-adv'
    });
    if (!(await store.advanceDriver(advancing.id, 0, { status: 'running' }, T0)))
      throw new Error('advance lost race');
    // Mapping-less advancing run = legacy dispatch loop property (I-12).
    expect(await ledger.claimQueuedRun(claimInput('run_adv'))).toEqual({
      claimed: false,
      reason: 'already-advancing'
    });
    const sealed = await seed({
      runId: 'run_sealed',
      taskId: 'task_sealed',
      idempotencyKey: 'op-sealed',
      idempotencyDigest: 'd-sealed'
    });
    await database.query('UPDATE agent_runs SET composition_publication_id = ? WHERE id = ?', [
      'sha256:other',
      sealed.id
    ]);
    expect(await ledger.claimQueuedRun(claimInput('run_sealed'))).toEqual({
      claimed: false,
      reason: 'wrong-publication',
      sealedPublicationId: 'sha256:other'
    });
    const conflicted = await seed({
      runId: 'run_conf',
      taskId: 'task_conf',
      idempotencyKey: 'op-conf',
      idempotencyDigest: 'd-conf'
    });
    await database.query(
      `INSERT INTO agent_session_mappings
         (tenant_id, conversation_id, run_id, runtime_session_id, publication_id, generation_id,
          writer_fence, lease_expires_at, released_at, created_at, updated_at)
       VALUES ('tenant-a', 'conv-1', ?, 'rs-conf', 'pub-local', 'gen-local', 'f-foreign', ?, NULL, ?, ?)`,
      [conflicted.id, iso(new Date(T0.getTime() + 60_000)), iso(T0), iso(T0)]
    );
    const refusal = await ledger.claimQueuedRun(claimInput('run_conf', 'rs-conf'));
    expect(refusal.claimed).toBe(false);
    if (refusal.claimed) throw new Error('Expected writer conflict');
    expect(refusal.reason).toBe('writer-conflict');
    if (!refusal.claimed && refusal.reason === 'writer-conflict')
      expect(refusal.currentFence).toBe('f-foreign');
  });

  it('claimQueuedRun transitions, records run.started, bumps generation, demotes foreign in-flight (L13)', async () => {
    const run = await seed({
      runId: 'run_claim',
      taskId: 'task_claim',
      idempotencyKey: 'op-claim',
      idempotencyDigest: 'd-claim'
    });
    const before = await store.getRun(run.id);
    await database.query(
      `INSERT INTO agent_call_correlations
         (run_id, call_id, attempt_id, provider_or_tool, kind, dispatch_state, writer_fence, intent_recorded_at)
       VALUES (?, 'call_stale', 'att_stale', 'model', 'model', 'in-flight', 'f-dead', ?)`,
      [run.id, iso(T0)]
    );
    const { claim, ownership } = await claimRun(run.id);
    expect(claim.transitioned).toBe(true);
    expect(claim.fence).not.toBe('f-dead');
    expect(ownership.writerFence).toBe(claim.fence);
    const row = await database.query(
      'SELECT status, lease_generation FROM agent_runs WHERE id = ?',
      [run.id]
    );
    expect((row.rows[0] as { status: string }).status).toBe('running');
    expect(Number((row.rows[0] as { lease_generation: number }).lease_generation)).toBe(
      (before?.leaseGeneration ?? 0) + 1
    );
    const events = await database.query(
      "SELECT event_seq FROM agent_run_events WHERE run_id = ? AND type = 'run.started'",
      [run.id]
    );
    expect(events.rows.length).toBe(1);
    const demoted = await database.query(
      'SELECT dispatch_state FROM agent_call_correlations WHERE run_id = ? AND call_id = ?',
      [run.id, 'call_stale']
    );
    expect((demoted.rows[0] as { dispatch_state: string }).dispatch_state).toBe('external-unknown');
    const fairness = await database.query(
      'SELECT actor FROM resource_run_dispatch_fairness WHERE actor = ?',
      ['tenant-a']
    );
    expect(fairness.rows.length).toBe(1);
  });

  it('claimWriter refuses a live foreign lease and steals released/expired rows (L13)', async () => {
    const run = await seed({
      runId: 'run_w',
      taskId: 'task_w',
      idempotencyKey: 'op-w',
      idempotencyDigest: 'd-w'
    });
    const first = await ledger.claimWriter(claimInput(run.id, 'rs-w'));
    expect(first.claimed).toBe(true);
    const second = await ledger.claimWriter(claimInput(run.id, 'rs-w'));
    expect(second.claimed).toBe(false);
    if (!second.claimed) expect(second.currentFence).toBe(first.fence);
    // The live holder renews; a fence that is not ours never does.
    const holding = await ledger.resolveRunForSession('rs-w');
    expect(
      await ledger.renewWriter({
        runId: run.id,
        runtimeSessionId: 'rs-w',
        writerFence: holding!.writerFence
      })
    ).toBe(true);
    expect(
      await ledger.renewWriter({
        runId: run.id,
        runtimeSessionId: 'rs-w',
        writerFence: 'f-not-ours'
      })
    ).toBe(false);
    // Released rows adopt a fresh fence.
    await ledger.releaseWriter(holding!);
    const reclaimed = await ledger.claimWriter(claimInput(run.id, 'rs-w'));
    expect(reclaimed.claimed).toBe(true);
    if (reclaimed.claimed) expect(reclaimed.fence).not.toBe(first.fence);
    // Expired leases are stealable too.
    await database.query(
      'UPDATE agent_session_mappings SET lease_expires_at = ? WHERE runtime_session_id = ?',
      [iso(new Date(T0.getTime() - 1)), 'rs-w']
    );
    const stolen = await ledger.claimWriter(claimInput(run.id, 'rs-w'));
    expect(stolen.claimed).toBe(true);
  });

  it('reads a failed native SQLite receipt in pages without exposing it as successful evidence', async () => {
    const run = await seed({
      runId: newEntityId(),
      taskId: newEntityId(),
      executionKind: 'harness'
    });
    const { ownership } = await claimRun(run.id);
    const intent: ToolDispatchIntent = {
      executionPin: { capability: 'workspace.files.read' },
      schemaDigest: 'sha256:' + 'a'.repeat(64),
      sideEffect: 'none',
      arguments: { path: 'source.ts' }
    };
    const record = {
      runId: run.id,
      callId: 'tool:failure-page',
      attemptId: 'failure-attempt',
      providerOrTool: 'workspace.files.read',
      kind: 'tool' as const,
      intent,
      dispatchState: 'in-flight' as const,
      writerFence: ownership.writerFence,
      intentRecordedAt: iso(T0)
    };
    await ledger.beginDispatch({ ownership, ...record });
    const text = 'Error: failed read\n字😀\r\n'.repeat(4000);
    await ledger.recordReceipt(record, {
      outcome: 'failed',
      result: { isError: true, content: [{ type: 'text', text }] }
    });
    expect(await store.readToolEvidence(run.id, record.callId)).toBeNull();
    const reader = agentRuntimeTools({ store, catalog: { describeCapability: () => null } }).find(
      (tool) => tool.id === 'agent.result'
    )!;
    const first = await reader.run(
      reader.schema.parse({
        part: 'failure',
        callId: 'failure-page',
        maxCharacters: 31
      }),
      run
    );
    expect(first).toMatchObject({
      part: 'failure',
      outcome: 'failed',
      callId: record.callId,
      content: text.slice(0, 31),
      nextOffset: 31
    });
    const rest = await reader.run(
      reader.schema.parse({
        part: 'failure',
        callId: record.callId,
        offset: first.nextOffset,
        maxCharacters: first.totalCharacters,
        expectedDigest: first.contentDigest
      }),
      run
    );
    expect(String(first.content) + String(rest.content)).toBe(text);
    expect(rest.nextOffset).toBeNull();
    expect(await store.readNativeToolFailure(newEntityId(), record.callId)).toBeNull();
    expect(await store.readToolEvidence(run.id, record.callId)).toBeNull();
  });

  it('beginDispatch records intents before dispatch and replays recorded receipts (L13)', async () => {
    const run = await seed({
      runId: 'run_d',
      taskId: 'task_d',
      idempotencyKey: 'op-d',
      idempotencyDigest: 'd-d'
    });
    const { ownership } = await claimRun(run.id);
    const intent: ToolDispatchIntent = {
      executionPin: { capability: 'test.echo' },
      schemaDigest: 'sha256:' + 'a'.repeat(64),
      sideEffect: 'none',
      arguments: { text: 'hi' }
    };
    const begun = await ledger.beginDispatch({
      ownership,
      callId: 'call_d1',
      attemptId: 'att_d1',
      providerOrTool: 'test.echo',
      kind: 'tool',
      intent
    });
    expect(begun).toEqual({ state: 'new', fence: ownership.writerFence });
    await ledger.recordReceipt(
      {
        runId: run.id,
        callId: 'call_d1',
        attemptId: 'att_d1',
        providerOrTool: 'test.echo',
        kind: 'tool',
        intent,
        dispatchState: 'in-flight',
        writerFence: ownership.writerFence,
        intentRecordedAt: iso(T0)
      },
      { outcome: 'succeeded', result: { text: 'echo:hi' } }
    );
    const replay = await ledger.beginDispatch({
      ownership,
      callId: 'call_d1',
      attemptId: 'att_d1',
      providerOrTool: 'test.echo',
      kind: 'tool',
      intent
    });
    expect(replay.state).toBe('completed');
    if (replay.state === 'completed') expect(replay.receipt.outcome).toBe('succeeded');
    // The receipt write itself is idempotent under the same identity.
    await ledger.recordReceipt(
      {
        runId: run.id,
        callId: 'call_d1',
        attemptId: 'att_d1',
        providerOrTool: 'test.echo',
        kind: 'tool',
        intent,
        dispatchState: 'completed',
        writerFence: ownership.writerFence,
        intentRecordedAt: iso(T0)
      },
      { outcome: 'succeeded', result: { text: 'echo:hi' } }
    );
    // A fenced-out holder's late receipt is a LateWriteError, not a write.
    await ledger.releaseWriter(ownership);
    await expect(
      ledger.recordReceipt(
        {
          runId: run.id,
          callId: 'call_d1',
          attemptId: 'att_d1',
          providerOrTool: 'test.echo',
          kind: 'tool',
          intent,
          dispatchState: 'completed',
          writerFence: ownership.writerFence,
          intentRecordedAt: iso(T0)
        },
        { outcome: 'failed', reason: 'late' }
      )
    ).rejects.toThrow(LateWriteError);
  });

  it('beginDispatch refuses once the call budget is exhausted (L13)', async () => {
    const run = await seed({
      runId: 'run_b',
      taskId: 'task_b',
      idempotencyKey: 'op-b',
      idempotencyDigest: 'd-b',
      budget: { ...BUDGET, maxCalls: 1 }
    });
    const { ownership } = await claimRun(run.id);
    const first = await ledger.beginDispatch({
      ownership,
      callId: 'call_b1',
      attemptId: 'att_b1',
      providerOrTool: 'test.echo',
      kind: 'tool',
      intent: {
        executionPin: { capability: 'test.echo' },
        schemaDigest: 'sha256:' + 'a'.repeat(64),
        sideEffect: 'none',
        arguments: {}
      }
    });
    expect(first.state).toBe('new');
    const second = await ledger.beginDispatch({
      ownership,
      callId: 'call_b2',
      attemptId: 'att_b2',
      providerOrTool: 'test.echo',
      kind: 'tool',
      intent: {
        executionPin: { capability: 'test.echo' },
        schemaDigest: 'sha256:' + 'a'.repeat(64),
        sideEffect: 'none',
        arguments: {}
      }
    });
    expect(second).toEqual({ state: 'refused', reason: 'budget_exhausted' });
  });

  it.each(['completed', 'blocked'] as const)(
    'run inputs retain CAS and fence guards after a %s turn (L13)',
    async (ending) => {
      const run = await seed({
        runId: 'run_in',
        taskId: 'task_in',
        idempotencyKey: 'op-in',
        idempotencyDigest: 'd-in'
      });
      const { ownership } = await claimRun(run.id, 'rs-in');
      await database.query(
        "INSERT INTO agent_session_logs (runtime_session_id, header, inherited_event_count, materialized) VALUES ('rs-in', '{}', 0, 0)"
      );
      const recorded = await ledger.recordRunInput({
        runId: run.id,
        inputId: 'in-1',
        content: 'first ask'
      });
      expect(recorded.created).toBe(true);
      expect(recorded.inputSeq).toBe(1);
      const replayed = await ledger.recordRunInput({
        runId: run.id,
        inputId: 'in-1',
        content: 'first ask'
      });
      expect(replayed.created).toBe(false);
      expect(replayed.inputSeq).toBe(1);
      await expect(
        ledger.recordRunInput({ runId: run.id, inputId: 'in-1', content: 'different' })
      ).rejects.toThrow(RunInputConflictError);
      const envelope: SessionEvent = {
        type: 'user/message',
        time: T0.getTime(),
        surfaceOp: 'append',
        seq: SessionSeq(0),
        data: createUserMessage({
          source: { kind: 'user', inputId: 'in-1' },
          content: [{ type: 'text', text: 'first ask' }]
        })
      };
      // Stale expected count refuses with the fresh count.
      await expect(
        ledger.acceptRunInput({
          runId: run.id,
          runtimeSessionId: 'rs-in',
          tenantId: 'tenant-a',
          inputId: 'in-1',
          writerFence: ownership.writerFence,
          expectedSessionEventCount: 5,
          event: { ...envelope, seq: SessionSeq(5) }
        })
      ).rejects.toThrow(/session-seq-stale/);
      const accepted = await ledger.acceptRunInput({
        runId: run.id,
        runtimeSessionId: 'rs-in',
        tenantId: 'tenant-a',
        inputId: 'in-1',
        writerFence: ownership.writerFence,
        expectedSessionEventCount: 0,
        event: envelope
      });
      expect(accepted).toEqual({
        inputSeq: 1,
        sessionEventSeq: 0,
        replay: false,
        nextSessionEventCount: 1
      });
      // Committed-accept replay: the stored receipt IS the verdict, whatever
      // expected count a crashed caller recomputed.
      expect(
        await ledger.acceptRunInput({
          runId: run.id,
          runtimeSessionId: 'rs-in',
          tenantId: 'tenant-a',
          inputId: 'in-1',
          writerFence: ownership.writerFence,
          expectedSessionEventCount: 1,
          event: { ...envelope, seq: SessionSeq(1) }
        })
      ).toEqual({ inputSeq: 1, sessionEventSeq: 0, replay: true, nextSessionEventCount: 1 });
      // A fenced-out writer cannot accept further inputs.
      await database.query(
        'UPDATE agent_session_mappings SET writer_fence = ? WHERE runtime_session_id = ?',
        ['f-other', 'rs-in']
      );
      await expect(
        ledger.acceptRunInput({
          runId: run.id,
          runtimeSessionId: 'rs-in',
          tenantId: 'tenant-a',
          inputId: 'in-1',
          writerFence: ownership.writerFence,
          expectedSessionEventCount: 1,
          event: { ...envelope, seq: SessionSeq(1) }
        })
      ).rejects.toThrow(LateWriteError);
      await database.query(
        'UPDATE agent_session_mappings SET writer_fence = ? WHERE runtime_session_id = ?',
        [ownership.writerFence, 'rs-in']
      );
      // Durable turn completion proves processing (foldInputProcessing shape).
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
              data: { turn: 1, reason: { kind: ending } }
            })
          ]
        },
        {
          // Raw fixture inserts must advance the same authoritative cursor as
          // the real Session append transaction; readers page only committed events.
          sql: "UPDATE agent_session_logs SET event_count=5 WHERE runtime_session_id='rs-in'"
        }
      ]);
      expect(
        await ledger.acknowledgeInputProcessed({
          runId: run.id,
          runtimeSessionId: 'rs-in',
          inputId: 'in-1',
          writerFence: ownership.writerFence
        })
      ).toBe(ending === 'completed');
      expect(
        await ledger.acknowledgeInputProcessed({
          runId: run.id,
          runtimeSessionId: 'rs-in',
          inputId: 'in-1',
          writerFence: ownership.writerFence
        })
      ).toBe(false);
      const inputs = await ledger.loadRunInputs(run.id);
      expect(inputs).toHaveLength(1);
      expect(inputs[0]).toMatchObject({
        inputId: 'in-1',
        inputSeq: 1,
        sessionEventSeq: 0,
        ...(ending === 'completed' ? { processedAt: expect.any(String) as string } : {})
      });
      if (ending === 'blocked') expect(inputs[0]!.processedAt).toBeUndefined();
    }
  );

  it('settlement refuses a live writer fence belonging to another run', async () => {
    const run = await seed();
    const { ownership } = await claimRun(run.id);
    const otherRunId = newEntityId();
    const other = await seed({
      runId: otherRunId,
      taskId: newEntityId(),
      idempotencyKey: otherRunId,
      idempotencyDigest: otherRunId
    });
    const { ownership: otherOwner } = await claimRun(other.id, newEntityId());
    expect(
      await ledger.settleBridgedRun(run.id, { output: null, writerFence: otherOwner.writerFence })
    ).toMatchObject({ settled: false, blocked: 'writer-lost' });
    expect((await store.getRun(run.id))?.status).toBe('running');
    expect(await ledger.loadCorrelations(run.id)).toHaveLength(0);
    await ledger.releaseWriter(ownership);
    await ledger.releaseWriter(otherOwner);
  });

  it.each(['max-tokens', 'stop'] as const)(
    'settles %s receipts honestly and preserves the complete continued answer',
    async (kind) => {
      const run = await seed();
      const { ownership } = await claimRun(run.id);
      const dispatch = {
        ownership,
        callId: newEntityId(),
        attemptId: newEntityId(),
        kind: 'model' as const,
        providerOrTool: 'model'
      };
      expect((await ledger.beginDispatch(dispatch)).state).toBe('new');
      const receipt = {
        outcome: 'succeeded' as const,
        result: { text: 'tail', outputText: 'prefix tail', finish: { kind } }
      };
      await ledger.recordReceipt(
        { ...dispatch, runId: run.id, writerFence: ownership.writerFence },
        receipt
      );
      for (let replay = 0; replay < 3; replay++) {
        expect(await ledger.beginDispatch({ ...dispatch, attemptId: newEntityId() })).toMatchObject(
          { state: 'completed', receipt }
        );
      }
      await ledger.settleBridgedRun(run.id, { output: null, writerFence: ownership.writerFence });
      expect(await store.getRun(run.id)).toMatchObject(
        kind === 'stop' ? { status: 'succeeded', output: 'prefix tail' } : { status: 'failed' }
      );
      expect(await ledger.loadCorrelations(run.id)).toHaveLength(2); // One model call and one settlement receipt.
    }
  );

  it.each(['succeeded', 'failed', 'cancelled'])(
    'preserves the user answer when a trailing internal review is %s',
    async (outcome) => {
      const run = await seed();
      const { ownership } = await claimRun(run.id);
      const settle = () =>
        ledger.settleBridgedRun(run.id, { output: null, writerFence: ownership.writerFence });
      await database.query(
        `INSERT INTO agent_call_correlations
           (run_id, call_id, attempt_id, provider_or_tool, kind, dispatch_state, writer_fence,
            intent, intent_recorded_at, receipt, receipt_recorded_at)
         VALUES (?, 'answer', 'a1', 'model', 'model', 'completed', ?, NULL, ?, ?, ?),
                (?, 'review', 'a2', 'model', 'model', 'in-flight', ?, ?, ?, NULL, NULL)`,
        [
          run.id,
          ownership.writerFence,
          iso(T0),
          JSON.stringify({ outcome: 'succeeded', result: { text: 'File saved' } }),
          iso(T0),
          run.id,
          ownership.writerFence,
          JSON.stringify({ request: { purpose: 'tool-review' } }),
          iso(T0)
        ]
      );
      expect(await settle()).toMatchObject({ settled: false, blocked: 'in-flight' });
      await database.query(
        `UPDATE agent_call_correlations SET dispatch_state='completed', receipt=?, receipt_recorded_at=?
         WHERE run_id=? AND call_id='review'`,
        [
          JSON.stringify({ outcome, result: { text: 'internal review' } }),
          iso(new Date(+T0 + 1)),
          run.id
        ]
      );
      expect(await settle()).toEqual({ settled: true, outcome: 'succeeded' });
      expect((await store.getRun(run.id))?.output).toBe('File saved');
    }
  );

  it('writer release cannot overtake a settlement that already verified its fence', async () => {
    const run = await seed();
    const { ownership } = await claimRun(run.id);
    let open!: () => void;
    let reached!: () => void;
    const gate = new Promise<void>((resolve) => {
      open = resolve;
    });
    const entered = new Promise<void>((resolve) => {
      reached = resolve;
    });
    const transact = database.transact.bind(database);
    const spy = vi.spyOn(database, 'transact').mockImplementation(((work) =>
      transact((tx) =>
        work({
          run: async (statements) => {
            const result = await tx.run(statements);
            if (
              statements.some(
                ({ sql }) =>
                  sql.includes('FROM agent_session_mappings') && sql.includes('writer_fence = ?')
              )
            ) {
              reached();
              await gate;
            }
            return result;
          }
        })
      )) as typeof database.transact);
    const settlement = ledger.settleBridgedRun(run.id, {
      output: null,
      writerFence: ownership.writerFence
    });
    let release: Promise<void> | undefined;
    try {
      await entered;
      let released = false;
      release = ledger.releaseWriter(ownership).then(() => {
        released = true;
      });
      await new Promise((resolve) => setTimeout(resolve, 50));
      expect(released).toBe(false);
      open();
      expect(await settlement).toMatchObject({ settled: true });
      await release;
      expect(await ledger.renewWriter(ownership)).toBe(false);
      expect(
        (await ledger.loadCorrelations(run.id)).filter(
          (row) => row.providerOrTool === 'bridge-settlement'
        )
      ).toHaveLength(1);
    } finally {
      open();
      await settlement;
      await release;
      spy.mockRestore();
    }
  });

  it('settleBridgedRun blocks on unknown intents, pending inputs and lost holds (L14)', async () => {
    const run = await seed({
      runId: 'run_s',
      taskId: 'task_s',
      idempotencyKey: 'op-s',
      idempotencyDigest: 'd-s'
    });
    const { ownership } = await claimRun(run.id, 'rs-s');
    await database.query(
      `INSERT INTO agent_call_correlations
         (run_id, call_id, attempt_id, provider_or_tool, kind, dispatch_state, writer_fence, intent_recorded_at)
       VALUES (?, 'call_s1', 'att_s1', 'test.echo', 'tool', 'in-flight', ?, ?)`,
      [run.id, ownership.writerFence, iso(T0)]
    );
    expect(await ledger.settleBridgedRun(run.id, { output: null })).toEqual({
      settled: false,
      outcome: 'failed',
      blocked: 'in-flight'
    });
    await database.query(
      "UPDATE agent_call_correlations SET dispatch_state = 'external-unknown' WHERE run_id = ? AND call_id = 'call_s1'",
      [run.id]
    );
    expect(await ledger.settleBridgedRun(run.id, { output: null })).toEqual({
      settled: false,
      outcome: 'failed',
      blocked: 'external-unknown'
    });
    await database.query(
      "UPDATE agent_call_correlations SET dispatch_state = 'completed', receipt = ?, receipt_recorded_at = ? WHERE run_id = ? AND call_id = 'call_s1'",
      [JSON.stringify({ outcome: 'succeeded', result: { text: 'done' } }), iso(T0), run.id]
    );
    // An accepted-but-unprocessed input also blocks settlement.
    await database.query(
      `INSERT INTO agent_run_inputs
         (run_id, input_id, role, content, input_seq, session_event_seq, accepted_at, created_at)
       VALUES (?, 'in-s', 'user', 'later ask', 1, 3, ?, ?)`,
      [run.id, iso(T0), iso(T0)]
    );
    expect(await ledger.settleBridgedRun(run.id, { output: null })).toEqual({
      settled: false,
      outcome: 'failed',
      blocked: 'input-pending'
    });
    // The last completed receipt decides; a lost hold can never project.
    await database.query(
      "UPDATE agent_call_correlations SET dispatch_state = 'completed', receipt = ?, receipt_recorded_at = ? WHERE run_id = ? AND call_id = 'call_s1'",
      [JSON.stringify({ outcome: 'succeeded', result: { text: 'done' } }), iso(T0), run.id]
    );
    await database.query('DELETE FROM agent_run_inputs WHERE run_id = ?', [run.id]);
    await ledger.releaseWriter(ownership);
    expect(
      await ledger.settleBridgedRun(run.id, { output: null, writerFence: ownership.writerFence })
    ).toEqual({ settled: false, outcome: 'failed', blocked: 'writer-lost' });
    const settled = await ledger.settleBridgedRun(run.id, { output: null });
    expect(settled).toEqual({ settled: true, outcome: 'succeeded' });
    const row = await database.query('SELECT status, output FROM agent_runs WHERE id = ?', [
      run.id
    ]);
    expect(row.rows[0] as { status: string; output: string | null }).toMatchObject({
      status: 'succeeded',
      output: 'done'
    });
    // Already-terminal runs converge instead of retrying.
    expect(await ledger.settleBridgedRun(run.id, { output: null })).toEqual({
      settled: false,
      outcome: 'failed',
      blocked: 'run-not-running'
    });
  });

  it('settles failed when no durable receipt exists — idle quiescence is not success (L14)', async () => {
    const run = await seed({
      runId: 'run_q',
      taskId: 'task_q',
      idempotencyKey: 'op-q',
      idempotencyDigest: 'd-q'
    });
    await claimRun(run.id, 'rs-q');
    expect(await ledger.settleBridgedRun(run.id, { output: null })).toEqual({
      settled: true,
      outcome: 'failed'
    });
    const row = await database.query('SELECT status, failure FROM agent_runs WHERE id = ?', [
      run.id
    ]);
    expect((row.rows[0] as { status: string }).status).toBe('failed');
    expect(JSON.parse((row.rows[0] as { failure: string }).failure)).toEqual({
      code: 'bridge_receipt_failed',
      message: 'Execution ended without a successful receipt'
    });
  });

  it.each([
    { code: 'bridge_settled_failed', message: 'provider_authentication_failed' },
    { code: 'provider_service_unavailable', message: 'model provider HTTP 503', retryCount: 10 }
  ])('stores the reason and optional retry count for $code', async (failure) => {
    const run = await seed();
    await claimRun(run.id);
    await ledger.settleBridgedRun(run.id, {
      output: null,
      failureCode: failure.code,
      failureMessage: failure.message,
      ...(failure.retryCount === undefined ? {} : { failureRetryCount: failure.retryCount }),
      forceFailure: true
    });
    const row = await database.query('SELECT failure FROM agent_runs WHERE id = ?', [run.id]);
    expect(JSON.parse(String(row.rows[0]?.['failure']))).toEqual(failure);
  });

  it('settles a fenced controller failure while retaining unprocessed input and refusing unknown effects', async () => {
    const run = await seed();
    const { ownership } = await claimRun(run.id);
    await database.query(
      `INSERT INTO agent_run_inputs
      (run_id,input_id,role,content,input_seq,session_event_seq,accepted_at,created_at)
      VALUES (?,'pending','user','unfinished writing',1,0,?,?)`,
      [run.id, iso(T0), iso(T0)]
    );
    await database.query(
      `INSERT INTO agent_call_correlations
      (run_id,call_id,attempt_id,provider_or_tool,kind,dispatch_state,writer_fence,intent_recorded_at)
      VALUES (?,'edit','attempt','office.transact','tool','external-unknown',?,?)`,
      [run.id, ownership.writerFence, iso(T0)]
    );
    const failure = {
      output: null,
      forceFailure: true,
      failureMessage: 'tool_recovery_exhausted',
      writerFence: ownership.writerFence
    };
    expect(await ledger.settleBridgedRun(run.id, failure)).toMatchObject({
      settled: false,
      blocked: 'external-unknown'
    });
    await database.query(
      "UPDATE agent_call_correlations SET dispatch_state='completed',receipt=?,receipt_recorded_at=? WHERE run_id=?",
      [JSON.stringify({ outcome: 'failed', reason: 'invalid digest' }), iso(T0), run.id]
    );
    expect(
      await ledger.settleBridgedRun(run.id, {
        output: failure.output,
        forceFailure: failure.forceFailure,
        failureMessage: failure.failureMessage
      })
    ).toMatchObject({ settled: false, blocked: 'input-pending' });
    expect(await ledger.settleBridgedRun(run.id, failure)).toEqual({
      settled: true,
      outcome: 'failed'
    });
    const input = (
      await database.query(
        'SELECT processed_at,processed_event_seq FROM agent_run_inputs WHERE run_id=?',
        [run.id]
      )
    ).rows[0];
    expect(input).toMatchObject({ processed_at: null, processed_event_seq: null });
    const saved = (
      await database.query('SELECT status,failure FROM agent_runs WHERE id=?', [run.id])
    ).rows[0]!;
    expect(saved.status).toBe('failed');
    expect(JSON.parse(String(saved.failure)).message).toBe(failure.failureMessage);
  });

  it('blocks a new call id for an unconfirmed external write but permits a separate lookup', async () => {
    const run = await seed();
    const { ownership } = await claimRun(run.id);
    const write = {
      runId: run.id,
      callId: 'tool:post',
      attemptId: 'post-attempt',
      kind: 'tool' as const,
      providerOrTool: 'counter.post',
      writerFence: ownership.writerFence,
      intent: {
        sideEffect: 'external-unknown' as const,
        schemaDigest: 'fixture-schema',
        executionPin: { capability: 'plugin.counter', operation: 'post' },
        arguments: { reference: 'A', amount: 1 }
      }
    };
    expect((await ledger.beginDispatch({ ...write, ownership })).state).toBe('new');
    await ledger.recordReceipt(write, { outcome: 'external-unknown', reason: 'host_interrupted' });
    const retry = {
      ...write,
      ownership,
      callId: 'tool:retry',
      attemptId: 'retry-attempt',
      intent: { ...write.intent, arguments: { amount: 1, reference: 'A' } }
    };
    expect(await ledger.beginDispatch(retry)).toEqual({
      state: 'refused',
      reason: 'prior-effect-unconfirmed'
    });
    expect(
      await ledger.beginDispatch({
        ...retry,
        providerOrTool: 'counter.post_alias',
        intent: { ...retry.intent, arguments: { ...retry.intent.arguments, note: 'retry' } }
      })
    ).toEqual({ state: 'refused', reason: 'prior-effect-unconfirmed' });
    expect(
      (
        await ledger.beginDispatch({
          ...retry,
          intent: { ...retry.intent, notDispatched: true }
        })
      ).state
    ).toBe('new');
    await ledger.recordReceipt(retry, { outcome: 'failed', reason: 'prior-effect-unconfirmed' });
    const lookup = {
      ...write,
      callId: 'tool:check',
      attemptId: 'check-attempt',
      providerOrTool: 'counter.lookup',
      intent: {
        ...write.intent,
        executionPin: { capability: 'plugin.counter', operation: 'lookup' }
      }
    };
    expect((await ledger.beginDispatch({ ...lookup, ownership })).state).toBe('new');
    await ledger.recordReceipt(lookup, { outcome: 'succeeded', result: { count: 1 } });
    expect(
      await ledger.settleBridgedRun(run.id, { output: null, writerFence: ownership.writerFence })
    ).toEqual({ settled: true, outcome: 'failed' });
  });

  function operationFixture() {
    const owner = newEntityId();
    const installation = newEntityId();
    const capability = 'plugin.counter';
    const next = async (accountId = owner, installationId = installation) => {
      const runId = newEntityId();
      const principal = {
        tenantId: 'tenant-a',
        workspaceId: 'ws-1',
        subject: { kind: 'user' as const, id: newEntityId() },
        source: 'http-session' as const,
        delegatedBy: null,
        accountAuthentication: {
          kind: 'account-session' as const,
          accountId,
          sessionId: newEntityId()
        }
      };
      const binding = buildExecutionBinding({
        principal,
        agent: null,
        model: null,
        skills: [],
        budget: BUDGET,
        tools: [
          {
            capability,
            capabilityVersion: '1.0.0',
            operations: ['post', 'submit', 'lookup'],
            plugin: {
              installationId,
              installationControlVersion: 1,
              packageKey: 'counter',
              packageVersion: '1.0.0',
              packageDigest: 'sha256:' + '1'.repeat(64)
            }
          }
        ],
        targetRequirements: { networkPolicy: null, deploymentTarget: null, sandboxProvider: null },
        compilerVersion: 'execution-binding-compiler/v1'
      });
      await seed({
        runId,
        taskId: newEntityId(),
        idempotencyKey: runId,
        idempotencyDigest: runId,
        principal,
        binding,
        tools: [capability],
        executionKind: 'harness'
      });
      const { ownership } = await claimRun(runId, newEntityId());
      return {
        runId,
        ownership,
        writerFence: ownership.writerFence,
        callId: newEntityId(),
        attemptId: newEntityId(),
        providerOrTool: 'counter.post',
        kind: 'tool' as const,
        intent: {
          arguments: { reference: 'A', amount: 1 },
          executionPin: { capability, operation: 'post' },
          schemaDigest: 'fixture-schema',
          sideEffect: 'external-unknown' as const
        }
      };
    };
    return { owner, next, capability };
  }

  it('fences the same outstanding operation across tasks without sharing results or blocking other business', async () => {
    const { owner, next, capability } = operationFixture();
    const a = await next();
    const b = await next();
    const refused = { state: 'refused', reason: 'prior-effect-unconfirmed' };
    const attempts = await Promise.all([ledger.beginDispatch(a), ledger.beginDispatch(b)]);
    expect(attempts.map((result) => result.state).sort()).toEqual(['new', 'refused']);
    expect(attempts).toContainEqual(refused);
    const [first, again] = attempts[0].state === 'new' ? [a, b] : [b, a];
    await ledger.recordReceipt(first, { outcome: 'external-unknown', reason: 'host_interrupted' });
    await ledger.settleBridgedRun(first.runId, { output: null, writerFence: first.writerFence });
    const retry = {
      ...again,
      providerOrTool: 'post_alias',
      intent: { ...again.intent, arguments: { amount: 1, reference: 'A' } }
    };
    expect(await ledger.beginDispatch(retry)).toEqual(refused);
    const unsent = {
      ...retry,
      intent: {
        ...retry.intent,
        notDispatched: true as const,
        priorEffectUnconfirmed: true as const
      }
    };
    expect((await ledger.beginDispatch(unsent)).state).toBe('new');
    await ledger.recordReceipt(unsent, { outcome: 'failed' });
    const lookup = {
      ...again,
      callId: newEntityId(),
      attemptId: newEntityId(),
      intent: { ...again.intent, executionPin: { capability, operation: 'lookup' } }
    };
    expect((await ledger.beginDispatch(lookup)).state).toBe('new');
    await ledger.recordReceipt(lookup, { outcome: 'succeeded', result: { count: 1 } });
    await ledger.settleBridgedRun(again.runId, { output: null, writerFence: again.writerFence });
    expect((await store.getRun(again.runId))?.failure?.code).toBe('unknown_side_effect');
    expect((await ledger.beginDispatch(await next(newEntityId()))).state).toBe('new');
    expect((await ledger.beginDispatch(await next(owner, newEntityId()))).state).toBe('new');
    const other = await next();
    other.intent.arguments.reference = 'B';
    expect((await ledger.beginDispatch(other)).state).toBe('new');
    await ledger.recordReceipt(other, { outcome: 'succeeded' });
    const known = await next();
    known.intent.arguments.reference = 'B';
    expect((await ledger.beginDispatch(known)).state).toBe('new');
  });

  it('binds approval to the operation and reconciles a different tool only on exact provider evidence', async () => {
    const { next, capability } = operationFixture();
    const operation = {
      scope: 'counter.register',
      objectFields: ['reference'],
      checkTool: 'lookup'
    };
    const call = async (action: string, reference = 'A', amount = 1) => {
      const base = await next();
      return {
        ...base,
        providerOrTool: action,
        intent: {
          ...base.intent,
          arguments: { reference, amount },
          executionPin: { capability, operation: action },
          sideEffect: action === 'lookup' ? ('none' as const) : ('external-unknown' as const),
          businessOperation:
            action === 'lookup' ? { ...operation, check: true as const } : operation
        }
      };
    };
    const live = await call('post', 'live');
    const dispatched = await ledger.beginDispatch(live);
    if (dispatched.state !== 'new' || !dispatched.businessOperation)
      throw new Error('missing operation');
    const binding = dispatched.businessOperation;
    for (const proof of [
      { ...binding, status: 'not_applied' as const, noLateEffect: true as const },
      { ...binding, status: 'applied' as const, postconditionsVerified: true as const }
    ]) {
      const read = await call('lookup', 'live');
      expect(await ledger.beginDispatch(read)).toMatchObject({
        state: 'new',
        businessOperation: binding
      });
      await ledger.recordReceipt(read, { outcome: 'succeeded', operationEvidence: proof });
      if (proof.status === 'not_applied')
        expect(await ledger.beginDispatch(await call('submit', 'live'))).toEqual({
          state: 'refused',
          reason: 'prior-effect-unconfirmed'
        });
    }
    await ledger.recordReceipt(live, { outcome: 'external-unknown' });
    expect((await ledger.loadCorrelations(live.runId))[0]?.reviewedEffect).toBe('applied');
    const original = await call('post');
    const registration = {
      ownership: original.ownership,
      callId: original.callId,
      tool: 'post',
      capability,
      operation: 'post',
      arguments: original.intent.arguments,
      declaration: operation
    };
    const ref = (await ledger.prepareOperation(registration))!;
    expect(ref.operationId).toBeTruthy();
    expect(await ledger.prepareOperation(registration)).toEqual(ref);
    await expect(
      ledger.prepareOperation({ ...registration, arguments: { reference: 'B' } })
    ).rejects.toThrow('identity_changed');
    expect(await ledger.beginDispatch(original)).toMatchObject({
      state: 'new',
      businessOperation: ref
    });
    await ledger.recordReceipt(original, { outcome: 'external-unknown' });
    const blocked = { state: 'refused', reason: 'prior-effect-unconfirmed' };
    expect(await ledger.beginDispatch(await call('submit', 'A', 2))).toEqual(blocked);
    const other = await call('submit', 'B');
    expect((await ledger.beginDispatch(other)).state).toBe('new');
    await ledger.recordReceipt(other, { outcome: 'succeeded' });
    for (const digest of ['wrong', ref.inputDigest]) {
      const check = await call('lookup');
      expect(await ledger.beginDispatch(check)).toMatchObject({
        state: 'new',
        businessOperation: ref
      });
      await ledger.recordReceipt(check, {
        outcome: 'succeeded',
        operationEvidence: {
          ...ref,
          inputDigest: digest,
          status: 'applied',
          postconditionsVerified: true
        }
      });
      if (digest === 'wrong')
        expect(await ledger.beginDispatch(await call('submit'))).toEqual(blocked);
    }
    expect(await ledger.beginDispatch(await call('submit'))).toMatchObject({
      state: 'refused',
      reason: 'prior-operation-confirmation-required'
    });
    expect(await ledger.beginDispatch(await call('post'))).toMatchObject({
      state: 'completed',
      receipt: { outcome: 'succeeded', previouslyApplied: true }
    });
    expect((await ledger.loadCorrelations(original.runId))[0]?.reviewedEffect).toBe('applied');
    const reply = {
      runId: original.runId,
      ownership: original.ownership,
      writerFence: original.writerFence,
      kind: 'model' as const,
      callId: newEntityId(),
      attemptId: newEntityId(),
      providerOrTool: 'model'
    };
    expect((await ledger.beginDispatch(reply)).state).toBe('new');
    await ledger.recordReceipt(reply, { outcome: 'succeeded', result: { text: '核对完成' } });
    expect(
      await ledger.settleBridgedRun(original.runId, {
        writerFence: original.writerFence,
        output: '核对完成'
      })
    ).toMatchObject({ settled: true, outcome: 'succeeded' });
  });

  it('requires the initiating account and an explicit risk acknowledgement to release a pending operation', async () => {
    const { owner, next } = operationFixture();
    const original = await next();
    await ledger.beginDispatch(original);
    await ledger.recordReceipt(original, { outcome: 'external-unknown' });
    const sessionId = newEntityId();
    await database.query('UPDATE agent_runs SET session_id=? WHERE id=?', [
      sessionId,
      original.runId
    ]);
    const [pending] = await ledger.listPendingOperations(sessionId, owner);
    expect(pending?.state).toBe('unknown');
    expect(await ledger.listPendingOperations(sessionId, newEntityId())).toEqual([]);
    const request = {
      operationId: pending!.operationId,
      decision: 'release' as const,
      evidence: 'checked the original request'
    };
    expect(await ledger.resolvePendingOperation(sessionId, owner, request)).toBe(false);
    const confirmed = { ...request, acknowledgeRisk: true };
    expect(await ledger.resolvePendingOperation(sessionId, newEntityId(), confirmed)).toBe(false);
    expect(await ledger.resolvePendingOperation(newEntityId(), owner, confirmed)).toBe(false);
    expect(await ledger.resolvePendingOperation(sessionId, owner, confirmed)).toBe(true);
    expect(await ledger.resolvePendingOperation(sessionId, owner, confirmed)).toBe(true);
    expect(
      await ledger.resolvePendingOperation(sessionId, owner, { ...confirmed, decision: 'applied' })
    ).toBe(false);
    expect(await ledger.listPendingOperations(sessionId, owner)).toEqual([]);
    expect((await ledger.beginDispatch(await next())).state).toBe('new');
  });

  it.each(['failed', 'external-unknown'] as const)(
    'settles corrected work with an earlier %s shell receipt according to its effect certainty',
    async (outcome) => {
      const run = await seed();
      const { ownership } = await claimRun(run.id);
      for (const [id, tool, receipt] of [
        [
          'invalid',
          'shell.run',
          {
            outcome,
            result: {
              isError: true,
              error: {
                info: { code: outcome === 'failed' ? 'DISPATCH_REFUSED' : 'EXTERNAL_UNKNOWN' }
              }
            }
          }
        ],
        [
          'corrected',
          'shell.run',
          {
            outcome: 'succeeded',
            result: { isError: false, value: { status: 'completed', exitCode: 0 } }
          }
        ],
        [
          'finish',
          'agent.finish',
          {
            outcome: 'succeeded',
            result: {
              isError: false,
              concludesTurn: true,
              value: { status: 'completed', summary: 'Verified corrected work' }
            }
          }
        ]
      ] as const) {
        const record = {
          runId: run.id,
          callId: `tool:${id}`,
          attemptId: `${id}-attempt`,
          kind: 'tool' as const,
          providerOrTool: tool,
          writerFence: ownership.writerFence
        };
        expect(
          (
            await ledger.beginDispatch({
              ...record,
              ownership,
              intent: {
                arguments: tool === 'shell.run' ? { command: id } : {},
                schemaDigest: 'fixture-schema',
                sideEffect: tool === 'agent.finish' ? 'none' : 'external-unknown',
                executionPin: { capability: tool }
              }
            })
          ).state
        ).toBe('new');
        await ledger.recordReceipt(record, receipt);
      }
      expect(
        await ledger.settleBridgedRun(run.id, { output: null, writerFence: ownership.writerFence })
      ).toEqual({ settled: true, outcome: outcome === 'failed' ? 'succeeded' : 'failed' });
      const saved = (
        await database.query('SELECT status, output, failure FROM agent_runs WHERE id = ?', [
          run.id
        ])
      ).rows[0]!;
      if (outcome === 'failed')
        expect(saved).toMatchObject({ status: 'succeeded', output: 'Verified corrected work' });
      else {
        expect(saved.status).toBe('failed');
        expect(JSON.parse(String(saved.failure))).toMatchObject({ code: 'unknown_side_effect' });
      }
      // A successful correction must not erase the original attempt or turn
      // uncertain historical writes into known failures.
      expect(
        (await ledger.loadCorrelations(run.id)).find((call) => call.callId === 'tool:invalid')
          ?.receipt?.outcome
      ).toBe(outcome);
    }
  );

  it.each([
    {
      reason: 'an unknown effect',
      finalization: undefined,
      options: {},
      code: 'unknown_side_effect',
      message:
        'run run_ku ended with an unconfirmed external effect: test.effect call tool:lost (connection lost after effect)'
    },
    {
      reason: 'a blocked finalization ahead of an unknown effect',
      finalization: 'blocked' as const,
      options: {},
      code: 'task_blocked',
      message: '已核验的最终答复'
    },
    {
      reason: 'a forced controller failure ahead of an unknown effect',
      finalization: undefined,
      options: {
        failureCode: 'bridge_settled_failed',
        failureMessage: 'control failed',
        forceFailure: true
      },
      code: 'bridge_settled_failed',
      message: 'control failed'
    }
  ])(
    'settles a finished run at once and names $reason as why it failed (L14)',
    async ({ finalization, options, code, message }) => {
      const run = await seed({
        runId: 'run_ku',
        taskId: 'task_ku',
        idempotencyKey: 'op-ku',
        idempotencyDigest: 'd-ku'
      });
      const { ownership } = await claimRun(run.id, 'rs-ku');
      const calls = [
        [
          'lost',
          'test.effect',
          {
            arguments: {},
            schemaDigest: 'fixture-schema',
            sideEffect: 'external-unknown' as const,
            executionPin: { capability: 'test.effect' }
          },
          {
            outcome: 'external-unknown',
            reason: 'connection lost after effect',
            result: { isError: true }
          }
        ],
        [
          'finish',
          'agent.finish',
          {
            arguments: {},
            schemaDigest: 'test-finalization',
            sideEffect: 'none' as const,
            executionPin: { capability: 'agent.finish' }
          },
          {
            outcome: 'succeeded',
            result: {
              isError: false,
              concludesTurn: true,
              value: { status: finalization ?? 'completed', summary: '已核验的最终答复' }
            }
          }
        ]
      ] as const;
      for (const [id, tool, intent, receipt] of calls) {
        const record = {
          runId: run.id,
          callId: `tool:${id}`,
          attemptId: `${id}-attempt`,
          kind: 'tool' as const,
          providerOrTool: tool,
          writerFence: ownership.writerFence
        };
        expect((await ledger.beginDispatch({ ...record, ownership, intent })).state).toBe('new');
        await ledger.recordReceipt(record, receipt);
      }
      expect(
        await ledger.settleBridgedRun(run.id, {
          output: null,
          writerFence: ownership.writerFence,
          ...options
        })
      ).toEqual({ settled: true, outcome: 'failed' });
      const saved = (
        await database.query('SELECT status, failure FROM agent_runs WHERE id = ?', [run.id])
      ).rows[0]!;
      expect(saved.status).toBe('failed');
      // The code and the message name the same reason.
      expect(JSON.parse(String(saved.failure))).toEqual({ code, message });
      expect(
        (await ledger.loadCorrelations(run.id)).find((call) => call.callId === 'tool:lost')
      ).toMatchObject({
        dispatchState: 'external-unknown',
        receipt: { outcome: 'external-unknown' }
      });
      // The verdict is terminal: a later settlement neither retries nor rewrites it.
      expect(
        await ledger.settleBridgedRun(run.id, { output: null, writerFence: ownership.writerFence })
      ).toEqual({ settled: false, outcome: 'failed', blocked: 'run-not-running' });
    }
  );

  it.each(['completed', 'blocked', 'forced'] as const)(
    'settles a durable %s finalization without another model reply',
    async (status) => {
      const run = await seed();
      const { ownership } = await claimRun(run.id);
      const record = {
        runId: run.id,
        callId: 'tool:finish',
        attemptId: 'finish-attempt',
        kind: 'tool' as const,
        providerOrTool: 'agent.finish',
        writerFence: ownership.writerFence
      };
      await ledger.beginDispatch({
        ...record,
        ownership,
        intent: {
          arguments: {},
          schemaDigest: 'test-finalization',
          sideEffect: 'none',
          executionPin: { capability: 'agent.finish' }
        }
      });
      await ledger.recordReceipt(record, {
        outcome: 'succeeded',
        result: {
          isError: false,
          concludesTurn: true,
          value: { status: status === 'forced' ? 'completed' : status, summary: '已核验的最终答复' }
        }
      });
      expect(
        await ledger.settleBridgedRun(run.id, {
          output: null,
          writerFence: ownership.writerFence,
          ...(status === 'forced' ? { forceFailure: true, failureMessage: 'control failed' } : {})
        })
      ).toEqual({ settled: true, outcome: status === 'completed' ? 'succeeded' : 'failed' });
      const result = await store.getRun(run.id);
      if (status === 'blocked') expect(result?.failure?.code).toBe('task_blocked');
      if (status === 'completed') expect(result?.output).toBe('已核验的最终答复');
      else
        expect(result?.failure?.message).toBe(
          status === 'forced' ? 'control failed' : '已核验的最终答复'
        );
    }
  );

  it('recovers and hydrates a terminal control reply from SQLite exactly once', async () => {
    // This test needs the actual session schema rather than the ledger-only alias stub.
    await database.query('DROP TABLE session_aliases');
    const sessions = await openSqliteSessionStore(database);
    const scope = { tenantId: 'tenant-a' },
      sessionId = 'session-final';
    await sessions.createSession({
      ...scope,
      sessionId,
      workspaceId: 'ws-1',
      ownerType: 'human',
      ownerId: 'owner',
      title: '',
      now: new Date()
    });
    const run = await seed();
    await database.query("UPDATE agent_runs SET session_id=?, run_role='root' WHERE id=?", [
      sessionId,
      run.id
    ]);
    for (const [id, capability, concludesTurn, outcome] of [
      ['finish', 'agent.finish', true, 'succeeded'],
      ['lookalike', 'plugin.finish', true, 'succeeded'],
      ['old-finish', 'agent.finish', false, 'succeeded'],
      ['failed-finish', 'agent.finish', true, 'failed']
    ] as const) {
      await database.query(
        `INSERT INTO agent_call_correlations(call_id,run_id,attempt_id,kind,provider_or_tool,dispatch_state,intent,receipt,intent_recorded_at,receipt_recorded_at)
        VALUES (?,?,?,'tool',?,'completed',?,?,?,?)`,
        [
          id,
          run.id,
          id,
          capability,
          JSON.stringify({
            arguments: {},
            schemaDigest: 'test-finalization',
            sideEffect: 'none',
            executionPin: { capability }
          }),
          JSON.stringify({
            outcome,
            result: {
              isError: outcome !== 'succeeded',
              concludesTurn,
              value: { status: 'completed', summary: '最终核验结果' }
            }
          }),
          new Date().toISOString(),
          new Date().toISOString()
        ]
      );
    }
    const evidence = new SqlSessionMessageEvidenceSource(sqliteEngine(database));
    const recovered = new SessionModelMessages(evidence, ledger, sessions);
    expect(await evidence.runsAwaitingProjection(scope, sessionId, '', 100)).toHaveLength(1);
    await recovered.reconcile(scope, sessionId);
    await recovered.reconcile(scope, sessionId);
    await new SessionItemProjection({ store: sessions }).advance(scope, sessionId);
    expect((await sessions.listItems(scope, sessionId)).map((item) => item.itemId)).toEqual([
      `message:${run.id}:finish`
    ]);
    expect(await evidence.runsAwaitingProjection(scope, sessionId, '', 100)).toEqual([]);
    expect(await recovered.getMessage(scope.tenantId, sessionId, run.id, 'finish')).toBe(
      '最终核验结果'
    );
    expect(await recovered.getMessage('other', sessionId, run.id, 'finish')).toBeNull();
    expect(await recovered.getMessage(scope.tenantId, 'other', run.id, 'finish')).toBeNull();
    for (const id of ['lookalike', 'old-finish', 'failed-finish'])
      expect(await recovered.getMessage(scope.tenantId, sessionId, run.id, id)).toBeNull();
  });

  it('records one approval for concurrent calls of the same selected operation', async () => {
    const run = await seed();
    const { ownership } = await claimRun(run.id);
    const ask = {
      runId: run.id,
      runtimeSessionId: ownership.runtimeSessionId,
      toolName: 'agenda.events.update',
      argumentsDigest: 'selected',
      argumentsJson: '{}',
      reason: 'mandatory-confirmation',
      writerFence: ownership.writerFence,
      expiresAt: new Date(Date.now() + 60_000),
      oncePerRun: true as const
    };
    const calls = [newEntityId(), newEntityId()];
    const requests = await Promise.all(
      calls.map((callId) => approvals.recordPendingApproval({ ...ask, callId }))
    );
    expect(requests.map((r) => r.outcome).sort()).toEqual(['recorded', 'refused']);
    const recorded = requests.find((r) => r.outcome === 'recorded');
    if (recorded?.outcome !== 'recorded') throw Error('selected approval missing');
    expect(
      (await approvals.recordPendingApproval({ ...ask, callId: recorded.record.callId })).outcome
    ).toBe('resumed');
    expect(await approvals.listApprovals(run.id)).toHaveLength(1);
  });

  it('tool approvals: record idempotency, live recheck, decisions, expiry, terminal cancel (L14)', async () => {
    const run = await seed({
      runId: 'run_ap',
      taskId: 'task_ap',
      idempotencyKey: 'op-ap',
      idempotencyDigest: 'd-ap'
    });
    const { ownership } = await claimRun(run.id, 'rs-ap');
    const ask = {
      runId: run.id,
      runtimeSessionId: 'rs-ap',
      callId: 'call_ap1',
      toolName: 'fs.write',
      argumentsDigest: 'digest-ap-1',
      argumentsJson: '{"path":"a.txt"}',
      reason: 'write file',
      writerFence: ownership.writerFence,
      expiresAt: new Date(T0.getTime() + 3_600_000)
    };
    const recorded = await approvals.recordPendingApproval(ask);
    expect(recorded.outcome).toBe('recorded');
    if (recorded.outcome === 'recorded') expect(recorded.record.status).toBe('pending');
    const resumed = await approvals.recordPendingApproval(ask);
    expect(resumed.outcome).toBe('resumed');
    expect(
      (
        await approvals.recordPendingApproval({
          ...ask,
          argumentsDigest: 'digest-other',
          argumentsJson: '{"path":"b.txt"}'
        })
      ).outcome
    ).toBe('refused');
    const decided = await approvals.decideApproval({
      runId: run.id,
      callId: 'call_ap1',
      decision: 'approved',
      requestDigest: 'digest-ap-1',
      decidedBy: 'user-1',
      now: T0
    });
    expect(decided.outcome).toBe('decided');
    // A decided row replays its verdict to the next holder.
    expect((await approvals.recordPendingApproval(ask)).outcome).toBe('replay');
    expect(
      (
        await approvals.decideApproval({
          runId: run.id,
          callId: 'call_ap1',
          decision: 'rejected',
          requestDigest: 'digest-ap-1',
          decidedBy: 'user-1',
          now: T0
        })
      ).outcome
    ).toBe('refused');
    // Expiry: the durable deadline decides, the waiter only observes.
    const expiring = await approvals.recordPendingApproval({
      ...ask,
      callId: 'call_ap2',
      expiresAt: new Date(Date.now() + 80)
    });
    if (expiring.outcome !== 'recorded') throw new Error(expiring.outcome);
    const controller = new AbortController();
    const waited = await approvals.awaitApproval(run.id, 'call_ap2', controller.signal);
    expect(waited).toBe('expired');
    expect(await approvals.awaitApproval(run.id, 'call_ap2', controller.signal)).toBe('expired');
    expect(
      (
        await approvals.decideApproval({
          runId: run.id,
          callId: 'call_ap2',
          decision: 'approved',
          requestDigest: 'digest-ap-1',
          decidedBy: 'user-1',
          now: new Date()
        })
      ).outcome
    ).toBe('refused');
    // A stored level never approves a card; the permission policy's live recheck does.
    await database.query('UPDATE agent_runs SET approval_policy = ? WHERE id = ?', [
      JSON.stringify({ mode: 'full_access', updatedBy: 'owner-1' }),
      run.id
    ]);
    const automatic = await approvals.recordPendingApproval({
      ...ask,
      callId: 'call_ap3',
      policyRevision: 7
    });
    expect(automatic.outcome).toBe('recorded');
    if (automatic.outcome === 'recorded') expect(automatic.record.status).toBe('pending');
    expect(
      (
        await approvals.decideApproval({
          runId: run.id,
          callId: 'call_ap3',
          decision: 'approved',
          requestDigest: 'digest-ap-1',
          decidedBy: 'policy:recheck:0',
          now: new Date()
        })
      ).outcome
    ).toBe('decided');
    // Terminal runs cancel every actionable ask.
    await approvals.recordPendingApproval({ ...ask, callId: 'call_ap4' });
    const cancelled = await approvals.cancelPendingApprovals(run.id);
    expect(cancelled).toBeGreaterThanOrEqual(1);
    const listed = await approvals.listApprovals(run.id);
    expect(listed.every((row) => row.status !== 'pending')).toBe(true);
  });

  it('keeps bridged runs out of the legacy dispatch loop (L18)', async () => {
    const run = await seed({
      runId: 'run_ex',
      taskId: 'task_ex',
      idempotencyKey: 'op-ex',
      idempotencyDigest: 'd-ex'
    });
    await claimRun(run.id, 'rs-ex');
    if (!(await store.advanceDriver(run.id, 0, { status: 'running' }, T0)))
      throw new Error('advance lost race');
    await store.createCall({
      runId: run.id,
      callId: 'call_ex1',
      kind: 'tool',
      capabilityId: 'test.echo',
      capabilityVersion: '1.0.0',
      input: { toolCallId: 'tc', name: 'test.echo', arguments: '{}' },
      idempotencyKey: 'idem-ex',
      sideEffect: 'none',
      deadlineAt: null,
      now: T0
    });
    // The bridge mapping excludes the run from the store's dispatch claim.
    expect(await store.claimDispatch({ workerId: 'w1', leaseTtlMs: 60_000, now: T0 })).toBeNull();
  });
});

// Compile-time contract reminders: the SQLite ports must remain full ports.
export type PersonalLocalLedgerIsRunLedgerPort = LocalRunLedger extends RunLedgerPort
  ? true
  : never;
export const satisfiesRunLedgerPort: PersonalLocalLedgerIsRunLedgerPort = true;
export type PersonalLocalApprovalsIsRunToolApprovalPort =
  SqlRunToolApprovalPort extends RunToolApprovalPort ? true : never;
export const satisfiesRunToolApprovalPort: PersonalLocalApprovalsIsRunToolApprovalPort = true;
