import { readSqliteRuntimeEvents } from './sqlite-runtime-events.js';
import { authorizeMeetingResearch, releasedRunSql } from '@keeco/agent-runtime';
/**
 * SQLite RunLedgerPort over the personal-local owner file (T09; the SQLite
 * twin of `run-ledger.ts`, same semantics statement for statement):
 *
 * - intent rows land in `agent_call_correlations` BEFORE external dispatch
 *   with the same dispatch-state vocabulary (`in-flight`, `completed`,
 *   `external-unknown`, `refused`, `superseded`); recovery consumes
 *   recorded receipts instead of re-calling providers;
 * - writer ownership is a fenced lease in `agent_session_mappings`,
 *   evaluated with ONE clock in ONE atomic statement (the CTE upsert below)
 *   — a row with a live lease refuses; an absent, released, or expired
 *   lease adopts the fresh per-hold fence;
 * - run inputs are three-state (recordRunInput / acceptRunInput /
 *   acknowledgeInputProcessed) with the fixed P05 lock order (input row →
 *   mapping → session log) and the `expectedSessionEventCount` CAS.
 *
 * Table mapping (verified against the local DDL sources 2026-10-17):
 * - agent_call_correlations, agent_session_mappings, agent_run_inputs,
 *   agent_runs, agent_run_events, resource_run_dispatch_fairness: the
 *   agent-runtime domain schema
 *   (packages/agent-runtime/src/store/sqlite-schema.ts) mirrors PG
 *   0146+0147+0153 column for column;
 * - PG agent_session_events → `runtime_session_events` (session_id, seq,
 *   event; PK (session_id, seq));
 * - PG agent_session_logs → `runtime_sessions` (id, header, event_count,
 *   …). DEVIATION: the local table has no `revision` column — PG's
 *   `event_count + 1, revision + 1` bump becomes `event_count = event_count
 *   + 1` only. The concurrency gate is the event_count CAS in both.
 * - `keeco_owns_execution(execution_scope)` → `execution_scope IS NULL`
 *   (the personal-local owner owns only the default execution scope).
 *
 * Clock: SQLite has no server clock; the owner file is held by exactly one
 * process (the `.owner` EXCLUSIVE lock taken at open), so this port's host
 * clock IS the ledger clock — one authority, like PG's `now()`.
 *
 * Locking: PG serializes critical sections with row locks (agent_runs row →
 * mapping row → session log row) inside transactions. The owner worker runs
 * statement-array transactions with no async callbacks, so this port takes
 * the same logical sections under ONE per-run coordinate key
 * (`sqliteRunCoordinateKey` — the key SqliteRunStore's mutators already
 * coordinate on, so the bridge's claim and the store's dispatch claim
 * serialize exactly as PG's agent_runs row lock makes them), and
 * `acceptRunInput` additionally nests the `runtime-session:` key that
 * SqliteSessionPersistence serializes on, so the two session-log writers
 * cannot interleave. Multi-write sections run as one `transaction([...])`
 * batch (all-or-nothing).
 *
 * revalidateSessionRun is mirrored locally (the agent-runtime export is
 * Pool-based): `SqliteRunLedgerPort.revalidateRun` reproduces
 * packages/agent-runtime/src/store/session-authorization.ts verdict for
 * verdict on the SQLite session tables. The duplicate is deliberate and
 * cross-referenced; consolidation behind one export is an A01 freeze item.
 */
import {
  readNativeFinalization,
  runDeadlineExceeded,
  validNativeReferenceRevision,
  type RunRecord,
  type SqliteStoreDatabase
} from '@keeco/agent-runtime';
import { companionBindingAllowed } from '@keeco/contracts';
import type { SqliteValue } from '@keeco/storage';
import {
  AcceptRunInputRefusalError,
  LateWriteError,
  RunInputConflictError,
  mintWriterFence,
  foldInputProcessing,
  nativeModelBoundary,
  decisionRequestDigest,
  TOOL_EXECUTION_DECISION,
  toolReviewEventSeq,
  toolReviewModelRequest,
  validModelDispatchInput,
  sameModelDispatchInput,
  cancelledStreamedReadReceipt,
  isSessionPlanWaitIntent,
  validNativeModelEntry,
  validNativeInputContinuation,
  validNativeInputSuccessor,
  type AcceptRunInputInput,
  type AcceptRunInputResult,
  type BeginDispatchResult,
  type CallCorrelationRecord,
  type DispatchReceipt,
  type DispatchState,
  type ToolDispatchIntent,
  type ModelDispatchInput,
  type NativeInputContinuation,
  type QueuedRunClaim,
  type RunInputRecord,
  type RunInputResult,
  type RunLedgerPort,
  type SessionClaimInput,
  type SessionOwnershipRecord,
  type WriterClaim
} from '@keeco/harness';
import type { BridgeRunSettlement } from './run-ledger.js';

/**
 * The per-run critical-section key shared by every SQLite ledger writer:
 * this port, the tool-approval port, AND SqliteRunStore's mutators. The
 * string is the literal contract `SqliteRunStore.runLock` coordinates on
 * (packages/agent-runtime/src/store/sqlite.ts — `agent-run:<id>`); PG's
 * equivalence needs exactly this sharing, because there `agent_runs FOR
 * UPDATE` excludes both claimQueuedRun and the store's loadRunForUpdate
 * from each other. Changing either side's key silently reopens the
 * check-then-act window between a run-status read and its transition.
 */
export const sqliteRunCoordinateKey = (runId: string): string => `agent-run:${runId}`;

/**
 * The session-log key SqliteSessionPersistence appends under (same literal
 * contract; see its `runtime-session:${id}` coordinate calls).
 */
const sessionCoordinateKey = (runtimeSessionId: string): string =>
  `runtime-session:${runtimeSessionId}`;

export interface SqliteRunLedgerOptions {
  readonly now?: () => Date;
  /** Writer lease window; keep the default unless a role needs longer. */
  readonly leaseMs?: number;
}

interface CorrelationRow {
  readonly run_id: string;
  readonly call_id: string;
  readonly attempt_id: string;
  readonly runtime_call_id: string | null;
  readonly provider_or_tool: string;
  readonly kind: string;
  readonly dispatch_state: string;
  readonly writer_fence: string | null;
  readonly intent_recorded_at: string;
  readonly receipt_recorded_at: string | null;
  readonly receipt: string | null;
  readonly intent: string | null;
}

/** One `agent_run_inputs` row after migration 0153 (P05 three-state form). */
interface RunInputRow {
  readonly input_id: string;
  readonly input_seq: number;
  readonly role: string;
  readonly content: string;
  readonly delivery_boundary: string | null;
  readonly session_event_seq: number | null;
  readonly accepted_at: string | null;
  readonly processed_at: string | null;
  readonly processed_event_seq: number | null;
  readonly legacy_processed_at: string | null;
  readonly delivered_at: string | null;
  readonly created_at: string;
}

/** The agent_runs slice the dispatch paths decide on (JSON columns parsed). */
interface RunSnapshot {
  readonly barrier: RunRecord['barrier'];
  readonly status: string;
  readonly budget: RunRecord['budget'];
  readonly usage: RunRecord['usage'];
  readonly input: RunRecord['input'];
  readonly created_at: string;
}

const json = (value: unknown): string => JSON.stringify(value);
const parseJson = <T>(value: string | null): T | null =>
  value === null ? null : (JSON.parse(value) as T);

export class SqliteRunLedgerPort implements RunLedgerPort {
  readonly modelInputProtocol = 'native-model-input-v1' as const;
  readonly modelEntryProtocol = 'native-model-entry-v1' as const;
  readonly toolReceiptRecoveryProtocol = 'native-tool-receipt-v1' as const;
  readonly toolBatchRecoveryProtocol = 'native-tool-batch-v1' as const;
  readonly modelInputContinuationProtocol = 'native-input-continuation-v1' as const;
  private readonly leaseMs: number;
  private readonly now: () => Date;

  constructor(
    private readonly database: SqliteStoreDatabase,
    options: SqliteRunLedgerOptions = {}
  ) {
    this.leaseMs = options.leaseMs ?? 30_000;
    this.now = options.now ?? (() => new Date());
  }

  // ---- shared reads ----

  /** One correlation row with its intent/receipt JSON parsed. */
  private async readCorrelation(runId: string, callId: string): Promise<CorrelationRow | null> {
    const row = (
      await this.database.query(
        `SELECT run_id, call_id, attempt_id, runtime_call_id, provider_or_tool, kind,
                dispatch_state, writer_fence, intent_recorded_at, receipt_recorded_at, receipt, intent
         FROM agent_call_correlations WHERE run_id = ? AND call_id = ?`,
        [runId, callId]
      )
    ).rows[0];
    return row ? (row as unknown as CorrelationRow) : null;
  }

  private async readRunSnapshot(runId: string): Promise<RunSnapshot | null> {
    const row = (
      await this.database.query(
        'SELECT status, budget, usage, input, barrier, created_at FROM agent_runs WHERE id = ? AND execution_scope IS NULL',
        [runId]
      )
    ).rows[0] as
      | {
          status: string;
          budget: string;
          usage: string;
          input: string;
          barrier: string;
          created_at: string;
        }
      | undefined;
    if (!row) return null;
    return {
      status: row.status,
      budget: JSON.parse(row.budget),
      usage: JSON.parse(row.usage),
      input: JSON.parse(row.input),
      barrier: JSON.parse(row.barrier),
      created_at: row.created_at
    };
  }

  /**
   * Local mirror of agent-runtime's revalidateSessionRun (the exported one
   * is PG-Pool-based): verdict for verdict against session-authorization.ts
   * on the shared owner file's session tables (A03's domain). Fail-closed:
   * a missing sessions-domain migration surfaces as a SQL error, never as
   * an authorization.
   */
  private async revalidateRun(
    runId: string
  ): Promise<{ ok: true } | { ok: false; reason: string; message: string }> {
    const row = (
      await this.database.query(
        `SELECT tenant_id, workspace_id, session_id, session_stop_epoch, run_role, idempotency_key,
                input, binding,
                EXISTS(SELECT 1 FROM session_aliases a
                  WHERE a.session_id = agent_runs.session_id AND a.source_kind = 'personal-companion') AS h2h
         FROM agent_runs WHERE id = ?`,
        [runId]
      )
    ).rows[0] as
      | {
          tenant_id: string;
          workspace_id: string;
          session_id: string | null;
          session_stop_epoch: number | null;
          run_role: string | null;
          idempotency_key: string;
          input: string;
          binding: string | null;
          h2h: number;
        }
      | undefined;
    const denied = (reason: string) => ({
      ok: false as const,
      reason,
      message: '会话执行授权已失效，已停止继续派发。'
    });
    if (!row) return denied('run_missing');
    // Non-Session business runs keep their existing binding policy.
    if (!row.session_id) return { ok: true };
    const binding = parseJson<RunRecord['binding']>(row.binding);
    if (row.h2h) {
      const context = (JSON.parse(row.input) as RunRecord['input']).sessionContext;
      const facts = (
        await this.database.query(
          `SELECT i.authority_ceiling,c.settings,COALESCE(c.execution_revision,c.revision) AS revision,a.source_id AS owner_id,
 (SELECT h.owner_id FROM host_owner_legacy_accounts l JOIN host_owners h ON h.owner_id=l.owner_id
  JOIN sessions s ON s.id=a.session_id AND s.tenant_id=h.tenant_id AND s.owner_id=h.owner_user_id
  WHERE l.account_id=json_extract(i.authority_ceiling,'$.companionPolicy.accountId') AND h.owner_id=a.source_id) AS legacy_owner_id
 FROM session_aliases a JOIN session_inputs i ON i.session_id=a.session_id AND i.input_seq=?
 LEFT JOIN companion_settings c ON c.owner_id=a.source_id
 WHERE a.session_id=? AND a.source_kind='personal-companion'`,
          [context?.answeringInputSeq ?? context?.sourceInputSeq ?? -1, row.session_id]
        )
      ).rows[0];
      if (!companionBindingAllowed(binding, facts)) return denied('companion_policy_changed');
    }
    const input = JSON.parse(row.input) as RunRecord['input'];
    const principal = input.principal;
    const context = input.sessionContext;
    if (
      !principal ||
      principal.tenantId !== row.tenant_id ||
      principal.workspaceId !== row.workspace_id ||
      !context ||
      context.sessionId !== row.session_id ||
      !Number.isSafeInteger(context.sourceInputSeq) ||
      context.sourceInputSeq < 0
    )
      return denied('session_authorization_missing');
    const membership = await this.database.query(
      `SELECT 1 FROM sessions s JOIN session_memberships m
         ON m.session_id = s.id AND m.tenant_id = s.tenant_id
       WHERE s.id = ? AND s.tenant_id = ? AND s.lifecycle = 'open'
         -- The released task includes its descendants while the queue stays held.
         AND (NOT s.dispatch_paused OR ${releasedRunSql('s', '?')})
         AND s.stop_epoch IS ?
         AND m.principal_type = ? AND m.principal_id = ? AND m.status = 'active'
         AND m.role IN ('owner','editor')
         AND (m.history_grant OR COALESCE(m.history_from_input_seq, s.next_input_seq) <= ?)`,
      [
        row.session_id,
        row.tenant_id,
        runId,
        row.session_stop_epoch,
        principal.subject.kind === 'user' ? 'human' : 'service',
        principal.subject.id,
        context.sourceInputSeq
      ]
    );
    if (!membership.rows.length) return denied('session_authorization_revoked');
    if (
      !(await authorizeMeetingResearch(
        async (sql, values) => (await this.database.query(sql, values)).rows,
        row.session_id,
        context.answeringInputSeq ?? context.sourceInputSeq,
        context.executionOptions?.taskMode
      ))
    )
      return denied('meeting_research_source_changed');
    if (row.run_role === 'child') {
      const delegation = await this.database.query(
        `SELECT 1 FROM session_delegations d WHERE d.session_id = ? AND d.tenant_id = ?
         AND (d.child_run_id = ? OR (? = 'delegation:' || d.id AND d.child_run_id IS NULL))
         AND d.state IN ('pending','dispatched','waiting_question','awaiting_resolution')`,
        [row.session_id, row.tenant_id, runId, row.idempotency_key]
      );
      if (!delegation.rows.length) return denied('delegation_authorization_revoked');
    }
    return { ok: true };
  }

  /** Local writes are fenced by ownership, not by suspend-sensitive wall time. */
  private async assertLiveHold(ownership: SessionOwnershipRecord): Promise<void> {
    const row = (
      await this.database.query(
        `SELECT writer_fence, released_at, lease_expires_at FROM agent_session_mappings
         WHERE run_id = ? AND runtime_session_id = ?`,
        [ownership.runId, ownership.runtimeSessionId]
      )
    ).rows[0] as
      | { writer_fence: string; released_at: string | null; lease_expires_at: string | null }
      | undefined;
    if (!row)
      throw new LateWriteError({
        runId: ownership.runId,
        expectedFence: ownership.writerFence,
        cause: 'row-missing'
      });
    if (row.writer_fence !== ownership.writerFence)
      throw new LateWriteError({
        runId: ownership.runId,
        expectedFence: ownership.writerFence,
        currentFence: row.writer_fence,
        cause: 'fence-mismatch'
      });
    if (row.released_at !== null)
      throw new LateWriteError({
        runId: ownership.runId,
        expectedFence: ownership.writerFence,
        cause: 'released'
      });
  }

  private async modelBoundaryExists(
    ownership: SessionOwnershipRecord,
    callId: string,
    input: ModelDispatchInput
  ): Promise<boolean> {
    const boundary = input.request.boundary as
      import('@keeco/harness').NativeModelBoundary | undefined;
    if (
      !boundary ||
      boundary.version !== 'native-session-boundary-v1' ||
      !Number.isSafeInteger(boundary.seq) ||
      boundary.seq < 0 ||
      input.request.sessionId !== ownership.runtimeSessionId ||
      callId !== `dsh:${ownership.runtimeSessionId}:boundary:${boundary.seq}`
    )
      return false;
    const row = (
      await this.database.query(
        'SELECT event FROM runtime_session_events WHERE session_id = ? AND seq = ?',
        [ownership.runtimeSessionId, boundary.seq]
      )
    ).rows[0] as { event: string } | undefined;
    if (!row) return false;
    const event = JSON.parse(row.event) as import('@keeco/harness/runtime/session').SessionEvent;
    const actual = nativeModelBoundary([event]);
    const original =
      event.type === 'user/message'
        ? event.data
        : event.type === 'assistant/message' || event.type === 'tool/result'
          ? event.data.message
          : undefined;
    return (
      actual?.seq === boundary.seq &&
      actual.messageId === boundary.messageId &&
      Array.isArray(input.request.messages) &&
      input.request.messages.some(
        (message: { id?: unknown }) =>
          message?.id === boundary.messageId &&
          canonicalIntent(message) === canonicalIntent(original)
      )
    );
  }

  /** A review has no conversational entry. Its authority is the still-pending, pinned decision. */
  private async toolReviewEvidence(
    ownership: SessionOwnershipRecord,
    callId: string,
    input: ModelDispatchInput
  ) {
    const { provider, model, sessionId, contextEvidence } = input.request;
    const seq = toolReviewEventSeq(contextEvidence);
    if (
      seq === undefined ||
      input.entry ||
      sessionId !== ownership.runtimeSessionId ||
      typeof provider !== 'string' ||
      typeof model !== 'string' ||
      callId !== `dsh:${sessionId}:review:${seq}`
    )
      return null;
    const row = (
      await this.database.query(
        `SELECT event FROM runtime_session_events AS requested
       WHERE session_id = ? AND seq = ? AND json_extract(event,'$.type') = 'decision/requested'
       AND NOT EXISTS (SELECT 1 FROM runtime_session_events AS settled
         WHERE settled.session_id = requested.session_id AND settled.seq > requested.seq
         AND json_extract(settled.event,'$.type') = 'decision/resolved'
         AND json_extract(settled.event,'$.data.id') = json_extract(requested.event,'$.data.id'))`,
        [sessionId, seq]
      )
    ).rows[0];
    if (!row || typeof row.event !== 'string') return null;
    const event = JSON.parse(row.event) as import('@keeco/harness/runtime/session').SessionEvent;
    if (event.type !== 'decision/requested' || event.seq !== seq) return null;
    const { request, binding, providerKind, digest } = event.data;
    const state = request.state;
    if (
      request.point !== TOOL_EXECUTION_DECISION ||
      binding.point.id !== request.point ||
      binding.policy.provider.id !== 'keeco.session-tool-review' ||
      binding.policy.provider.version !== '1' ||
      providerKind !== 'llm' ||
      digest !== decisionRequestDigest(request, binding) ||
      !state ||
      typeof state !== 'object' ||
      !('invocation' in state) ||
      !('evidence' in state) ||
      !state.invocation ||
      typeof state.invocation !== 'object' ||
      !('approvalRevision' in state.invocation) ||
      request.occurrence !==
        `tool:${state.invocation.callId}:${state.invocation.approvalRevision}:${state.invocation.authorityDigest}` ||
      !Array.isArray(state.evidence) ||
      canonicalIntent(input.request) !==
        canonicalIntent(toolReviewModelRequest(provider, model, sessionId, seq, state))
    )
      return null;
    // The review quotes messages inside text. Revalidate their original resource sources as well.
    const messages = state.evidence.flatMap((entry) => {
      if (!entry || typeof entry !== 'object' || !('type' in entry) || !('data' in entry))
        return [];
      if (entry.type === 'user/message') return [entry.data];
      const data = entry.data;
      if (
        (entry.type === 'assistant/message' || entry.type === 'tool/result') &&
        data &&
        typeof data === 'object' &&
        'message' in data
      )
        return [data.message];
      return [];
    });
    return { seq, messages };
  }

  /** Read-only proof from the native writer/correlation authority; never consults legacy calls. */
  async readModelDispatch(
    ownership: SessionOwnershipRecord,
    callId: string
  ): Promise<{
    generation: number;
    bindingDigest: string;
    correlation: CallCorrelationRecord;
    reviewEvidence?: { seq: number; messages: readonly unknown[] };
  } | null> {
    return this.database.coordinate(sqliteRunCoordinateKey(ownership.runId), async () => {
      try {
        await this.assertLiveHold(ownership);
      } catch (error) {
        if (error instanceof LateWriteError) return null;
        throw error;
      }
      const run = await this.readRunSnapshot(ownership.runId);
      const seal = (
        await this.database.query(
          "SELECT lease_generation,json_extract(binding,'$.closureDigest') AS binding_digest,json_extract(barrier,'$.active') AS barrier FROM agent_runs WHERE id=? AND execution_scope IS NULL",
          [ownership.runId]
        )
      ).rows[0];
      const row = await this.readCorrelation(ownership.runId, callId);
      const input = parseJson<ModelDispatchInput>(row?.intent ?? null);
      if (
        !run ||
        run.status !== 'running' ||
        !seal ||
        seal.barrier ||
        typeof seal.binding_digest !== 'string' ||
        !(await this.revalidateRun(ownership.runId)).ok ||
        runDeadlineExceeded(
          {
            budget: { ...run.budget, runDeadlineMs: run.budget.runDeadlineMs ?? null },
            input: run.input,
            createdAt: new Date(run.created_at)
          },
          this.now()
        ) ||
        !row ||
        row.kind !== 'model' ||
        row.dispatch_state !== 'in-flight' ||
        row.receipt_recorded_at ||
        row.writer_fence !== ownership.writerFence ||
        !validModelDispatchInput(input)
      )
        return null;
      const review = input.request.purpose === 'tool-review';
      const reviewEvidence = review
        ? await this.toolReviewEvidence(ownership, callId, input)
        : null;
      if (
        review
          ? !reviewEvidence
          : !validNativeModelEntry(input) ||
            !(await this.modelBoundaryExists(ownership, callId, input))
      )
        return null;
      await this.assertLiveHold(ownership);
      return {
        generation: Number(seal.lease_generation),
        bindingDigest: seal.binding_digest,
        correlation: this.toRecord(row),
        ...(reviewEvidence ? { reviewEvidence } : {})
      };
    });
  }

  // ---- model-input prepared-entry transitions ----

  async replacePreparedModelInput(input: {
    ownership: SessionOwnershipRecord;
    callId: string;
    expectedDigest: string;
    sourceId: string;
    attemptId?: string;
    modelInput: ModelDispatchInput;
  }): Promise<boolean> {
    if (!validModelDispatchInput(input.modelInput) || input.modelInput.entry !== undefined)
      return false;
    input = { ...input, modelInput: structuredClone(input.modelInput) };
    const { ownership } = input;
    return this.database.coordinate(sqliteRunCoordinateKey(ownership.runId), async () => {
      const run = await this.readRunSnapshot(ownership.runId);
      await this.assertLiveHold(ownership);
      const authorization =
        run?.status === 'running' ? await this.revalidateRun(ownership.runId) : false;
      const row = await this.readCorrelation(ownership.runId, input.callId);
      const intent = parseJson<ModelDispatchInput>(row?.intent ?? null);
      if (
        !run ||
        !authorization ||
        !authorization.ok ||
        runDeadlineExceeded(
          {
            budget: { ...run.budget, runDeadlineMs: run.budget.runDeadlineMs ?? null },
            input: run.input,
            createdAt: new Date(run.created_at)
          },
          this.now()
        ) ||
        !row ||
        row.kind !== 'model' ||
        row.receipt_recorded_at ||
        !['in-flight', 'external-unknown'].includes(row.dispatch_state) ||
        (input.attemptId === undefined
          ? row.writer_fence === ownership.writerFence
          : row.writer_fence !== ownership.writerFence ||
            row.attempt_id !== input.attemptId ||
            row.dispatch_state !== 'in-flight') ||
        !validNativeModelEntry(intent) ||
        intent.entry.phase !== 'prepared' ||
        intent.requestDigest !== input.expectedDigest ||
        (intent.entry.revisions?.length ?? 0) >= 2 ||
        (input.attemptId === undefined &&
          intent.entry.attempts >= (run.budget.maxAttemptsPerCall ?? Infinity)) ||
        !validNativeReferenceRevision(intent.request, input.modelInput.request, input.sourceId) ||
        !(await this.modelBoundaryExists(ownership, input.callId, input.modelInput))
      ) {
        return false;
      }
      const { entry, ...previous } = intent;
      const revised: ModelDispatchInput = {
        ...input.modelInput,
        entry: {
          ...entry,
          revisions: [...(entry.revisions ?? []), { sourceId: input.sourceId, input: previous }]
        }
      };
      await this.assertLiveHold(ownership);
      await this.database.transaction([
        {
          sql: 'UPDATE agent_call_correlations SET intent = ? WHERE run_id = ? AND call_id = ?',
          params: [json(revised), ownership.runId, input.callId]
        }
      ]);
      return true;
    });
  }

  async enterModelDispatch(input: {
    ownership: SessionOwnershipRecord;
    callId: string;
    attemptId: string;
    requestDigest: string;
  }): Promise<boolean> {
    const { ownership } = input;
    return this.database.coordinate(sqliteRunCoordinateKey(ownership.runId), async () => {
      const run = await this.readRunSnapshot(ownership.runId);
      await this.assertLiveHold(ownership);
      const authorization =
        run?.status === 'running' ? await this.revalidateRun(ownership.runId) : false;
      const row = await this.readCorrelation(ownership.runId, input.callId);
      const intent = parseJson<ModelDispatchInput>(row?.intent ?? null);
      if (
        !run ||
        !authorization ||
        !authorization.ok ||
        runDeadlineExceeded(
          {
            budget: { ...run.budget, runDeadlineMs: run.budget.runDeadlineMs ?? null },
            input: run.input,
            createdAt: new Date(run.created_at)
          },
          this.now()
        ) ||
        !row ||
        row.kind !== 'model' ||
        row.dispatch_state !== 'in-flight' ||
        row.receipt_recorded_at ||
        row.writer_fence !== ownership.writerFence ||
        row.attempt_id !== input.attemptId ||
        !validNativeModelEntry(intent) ||
        intent.entry.phase !== 'prepared' ||
        intent.requestDigest !== input.requestDigest ||
        !(await this.modelBoundaryExists(ownership, input.callId, intent!))
      ) {
        return false;
      }
      const entered = { ...intent, entry: { ...intent.entry, phase: 'entered' as const } };
      await this.database.transaction([
        {
          sql: 'UPDATE agent_call_correlations SET intent = ? WHERE run_id = ? AND call_id = ?',
          params: [json(entered), ownership.runId, input.callId]
        }
      ]);
      return true;
    });
  }

  // ---- dispatch begin ----

  async beginDispatch(input: {
    readonly ownership: SessionOwnershipRecord;
    readonly callId: string;
    readonly attemptId: string;
    readonly providerOrTool: string;
    readonly kind: 'model' | 'tool';
    readonly intent?: ToolDispatchIntent;
    readonly replayOnly?: boolean;
    readonly reviewedResourceInputIds?: readonly string[];
    readonly modelInput?: ModelDispatchInput;
    readonly deferModelEntry?: boolean;
    readonly continuedFrom?: NativeInputContinuation;
  }): Promise<BeginDispatchResult> {
    if (
      input.intent?.childWait &&
      (input.kind !== 'tool' || !isSessionPlanWaitIntent(input.intent))
    )
      return { state: 'refused', reason: 'dispatch_child_wait_protocol_invalid' };
    if (
      input.continuedFrom &&
      (!input.deferModelEntry ||
        input.kind !== 'model' ||
        !validNativeInputContinuation(input.continuedFrom) ||
        input.continuedFrom.callId === input.callId)
    )
      return { state: 'refused', reason: 'native_model_continuation_invalid' };
    if (
      input.modelInput &&
      (input.kind !== 'model' ||
        input.intent ||
        input.modelInput.entry !== undefined ||
        !validModelDispatchInput(input.modelInput))
    )
      return { state: 'refused', reason: 'dispatch_model_input_invalid' };
    if (input.modelInput) input = { ...input, modelInput: structuredClone(input.modelInput) };
    if (input.continuedFrom)
      input = { ...input, continuedFrom: structuredClone(input.continuedFrom) };
    if (input.deferModelEntry && !input.modelInput)
      return { state: 'refused', reason: 'dispatch_model_input_invalid' };
    const evidence = input.deferModelEntry
      ? {
          ...input.modelInput!,
          entry: {
            version: 'native-model-entry-v1' as const,
            phase: 'prepared' as const,
            attempts: 1,
            priorAttempts: [],
            ...(input.continuedFrom ? { continuedFrom: input.continuedFrom } : {})
          }
        }
      : (input.modelInput ?? input.intent);
    const { ownership } = input;
    return this.database.coordinate(sqliteRunCoordinateKey(ownership.runId), async () => {
      // Match claimQueuedRun's lock order: Run, then writer mapping. The run
      // coordinate key serializes child reservations and every fresh native
      // dispatch.
      const runStatus = await this.readRunSnapshot(ownership.runId);
      await this.assertLiveHold(ownership);
      if (runStatus?.status !== 'running') {
        const replay = await this.readCorrelation(ownership.runId, input.callId);
        if (replay) return this.mapExisting(replay, ownership.writerFence, input);
        return { state: 'refused', reason: 'run-not-running' };
      }
      const authorization = await this.revalidateRun(ownership.runId);
      if (!authorization.ok) {
        // A completed effect stays replayable even after a grant is revoked.
        const replay = await this.readCorrelation(ownership.runId, input.callId);
        if (replay) return this.mapExisting(replay, ownership.writerFence, input);
        return { state: 'refused', reason: authorization.reason };
      }
      // Replays retain the exact effect without consuming budget twice.
      const replayRow = await this.readCorrelation(ownership.runId, input.callId);
      if (replayRow) {
        if (input.replayOnly) return this.mapExisting(replayRow, ownership.writerFence, input);
        const childIntent = parseJson<ToolDispatchIntent>(replayRow.intent);
        if (
          replayRow.kind === 'tool' &&
          isSessionPlanWaitIntent(childIntent) &&
          replayRow.writer_fence &&
          replayRow.writer_fence !== ownership.writerFence &&
          ['in-flight', 'external-unknown'].includes(replayRow.dispatch_state) &&
          !replayRow.receipt &&
          !replayRow.receipt_recorded_at
        ) {
          if (
            input.kind !== 'tool' ||
            replayRow.attempt_id !== input.attemptId ||
            replayRow.provider_or_tool !== input.providerOrTool ||
            canonicalIntent(childIntent) !== canonicalIntent(input.intent)
          )
            return { state: 'refused', reason: 'dispatch_identity_conflict' };
          if (!input.reviewedResourceInputIds)
            return { state: 'refused', reason: 'dispatch_child_wait_recovery_required' };
          if (
            runStatus.barrier?.active !== false ||
            runDeadlineExceeded(
              {
                budget: {
                  ...runStatus.budget,
                  runDeadlineMs: runStatus.budget.runDeadlineMs ?? null
                },
                input: runStatus.input,
                createdAt: new Date(runStatus.created_at)
              },
              this.now()
            )
          )
            return { state: 'refused', reason: 'budget_exhausted' };
          try {
            await this.database.transaction([
              {
                sql: `SELECT 1 WHERE NOT EXISTS (SELECT 1 FROM agent_run_inputs WHERE run_id=?
                  AND (processed_at IS NULL OR processed_event_seq IS NULL)
                  AND (session_event_seq IS NULL OR accepted_at IS NULL OR legacy_processed_at IS NOT NULL
                    OR input_id NOT IN (SELECT value FROM json_each(?))))`,
                params: [ownership.runId, json(input.reviewedResourceInputIds)],
                expectRows: 1
              },
              {
                sql: `SELECT 1 FROM agent_session_mappings WHERE run_id=? AND runtime_session_id=?
                  AND writer_fence=? AND released_at IS NULL AND julianday(lease_expires_at)>julianday('now')`,
                params: [ownership.runId, ownership.runtimeSessionId, ownership.writerFence],
                expectRows: 1
              },
              {
                sql: `UPDATE agent_call_correlations SET writer_fence=?,dispatch_state='in-flight'
                  WHERE run_id=? AND call_id=? AND writer_fence=? AND receipt IS NULL
                  AND receipt_recorded_at IS NULL RETURNING call_id`,
                params: [
                  ownership.writerFence,
                  ownership.runId,
                  input.callId,
                  replayRow.writer_fence
                ],
                expectRows: 1
              }
            ]);
          } catch (error) {
            if ((error as { code?: string }).code === 'sqlite_compare_and_swap_failed')
              return { state: 'refused', reason: 'input-pending' };
            throw error;
          }
          return { state: 'new', fence: ownership.writerFence };
        }
        const replayIntent = parseJson<ModelDispatchInput>(replayRow.intent);
        if (
          input.continuedFrom &&
          (!validNativeModelEntry(replayIntent) ||
            canonicalIntent(replayIntent!.entry.continuedFrom) !==
              canonicalIntent(input.continuedFrom))
        ) {
          return { state: 'refused', reason: 'native_model_continuation_conflict' };
        }
        if (
          input.deferModelEntry &&
          replayRow.writer_fence !== ownership.writerFence &&
          replayRow.kind === 'model' &&
          !replayRow.receipt_recorded_at &&
          ['in-flight', 'external-unknown'].includes(replayRow.dispatch_state) &&
          validNativeModelEntry(replayIntent) &&
          replayIntent.entry.phase === 'prepared'
        ) {
          if (
            !input.modelInput ||
            !sameModelDispatchInput(replayIntent, input.modelInput) ||
            replayRow.provider_or_tool !== input.providerOrTool ||
            !(await this.modelBoundaryExists(ownership, input.callId, input.modelInput))
          ) {
            return { state: 'refused', reason: 'dispatch_identity_conflict' };
          }
          if (
            replayIntent.entry.attempts >= (runStatus.budget.maxAttemptsPerCall ?? Infinity) ||
            runDeadlineExceeded(
              {
                budget: {
                  ...runStatus.budget,
                  runDeadlineMs: runStatus.budget.runDeadlineMs ?? null
                },
                createdAt: new Date(runStatus.created_at),
                input: runStatus.input
              },
              this.now()
            )
          ) {
            return { state: 'refused', reason: 'budget_exhausted' };
          }
          const recovered = {
            ...replayIntent,
            entry: {
              ...replayIntent.entry,
              attempts: replayIntent.entry.attempts + 1,
              priorAttempts: [
                ...replayIntent.entry.priorAttempts,
                { attemptId: replayRow.attempt_id, writerFence: replayRow.writer_fence }
              ]
            }
          };
          await this.database.transaction([
            {
              sql: "UPDATE agent_call_correlations SET writer_fence = ?, attempt_id = ?, intent = ?, dispatch_state = 'in-flight' WHERE run_id = ? AND call_id = ?",
              params: [
                ownership.writerFence,
                input.attemptId,
                json(recovered),
                ownership.runId,
                input.callId
              ]
            },
            {
              sql: 'UPDATE agent_runs SET usage = ? WHERE id = ?',
              params: [
                json({
                  ...runStatus.usage,
                  attemptsCreated: (runStatus.usage.attemptsCreated ?? 0) + 1
                }),
                ownership.runId
              ]
            }
          ]);
          return { state: 'new', fence: ownership.writerFence };
        }
        return this.mapExisting(replayRow, ownership.writerFence, input);
      }
      let superseded: CorrelationRow | undefined;
      if (input.replayOnly) return { state: 'refused', reason: 'dispatch_receipt_missing' };
      if (input.continuedFrom) {
        const link = input.continuedFrom;
        const row = await this.readCorrelation(ownership.runId, link.callId);
        const rowIntent = parseJson<ModelDispatchInput>(row?.intent ?? null);
        const otherPending = await this.database.query(
          `SELECT 1 FROM agent_call_correlations WHERE run_id = ? AND call_id <> ?
           AND dispatch_state <> 'superseded'
           AND (dispatch_state <> 'completed' OR receipt_recorded_at IS NULL OR receipt IS NULL
                OR json_extract(receipt, '$.outcome') = 'external-unknown') LIMIT 1`,
          [ownership.runId, link.callId]
        );
        if (
          !row ||
          row.kind !== 'model' ||
          row.receipt ||
          row.receipt_recorded_at ||
          !['in-flight', 'external-unknown'].includes(row.dispatch_state) ||
          !validNativeModelEntry(rowIntent) ||
          rowIntent.entry.phase !== 'prepared' ||
          rowIntent.entry.supersededBy ||
          rowIntent.request.purpose !== undefined ||
          rowIntent.requestDigest !== link.requestDigest ||
          otherPending.rows.length ||
          row.provider_or_tool !== input.providerOrTool ||
          !(await this.modelBoundaryExists(ownership, link.callId, rowIntent))
        ) {
          return { state: 'refused', reason: 'native_model_continuation_unproven' };
        }
        // Inbox acceptance and these reads serialize under the writer mapping.
        // Read all newly accepted inputs, so a caller cannot omit a correction.
        const accepted = (
          await this.database.query(
            `SELECT i.input_id, e.event FROM agent_run_inputs i
             JOIN runtime_session_events e ON e.session_id = ? AND e.seq = i.session_event_seq
             WHERE i.run_id = ? AND i.session_event_seq > ? AND i.accepted_at IS NOT NULL
               AND i.processed_at IS NULL AND i.processed_event_seq IS NULL
               AND i.legacy_processed_at IS NULL
             ORDER BY i.input_seq, i.created_at, i.input_id`,
            [
              ownership.runtimeSessionId,
              ownership.runId,
              (rowIntent.request.boundary as { seq: number }).seq
            ]
          )
        ).rows as unknown as { input_id: string; event: string }[];
        const acceptedEvents = accepted.map(
          (item) => JSON.parse(item.event) as import('@keeco/harness/runtime/session').SessionEvent
        );
        if (
          canonicalIntent(accepted.map((item) => item.input_id)) !==
            canonicalIntent(link.inputIds) ||
          !acceptedEvents.every(
            (event, index) =>
              event.type === 'user/message' &&
              event.data.source.kind === 'user' &&
              event.data.source.inputId === accepted[index]!.input_id
          ) ||
          !validNativeInputSuccessor(rowIntent, input.modelInput!, acceptedEvents)
        ) {
          return { state: 'refused', reason: 'native_model_continuation_inputs_invalid' };
        }
        superseded = row;
      }
      if (input.deferModelEntry) {
        if (!(await this.modelBoundaryExists(ownership, input.callId, input.modelInput!))) {
          return { state: 'refused', reason: 'native_model_boundary_invalid' };
        }
        const pending = await this.database.query(
          `SELECT 1 FROM agent_call_correlations WHERE run_id = ? AND kind = 'model'
           AND receipt_recorded_at IS NULL AND dispatch_state IN ('in-flight','external-unknown')
           AND json_extract(intent, '$.request.purpose') IS NULL
           AND (? IS NULL OR call_id <> ?) LIMIT 1`,
          [ownership.runId, superseded?.call_id ?? null, superseded?.call_id ?? null]
        );
        if (pending.rows.length) {
          return { state: 'refused', reason: 'native_model_prior_unsettled' };
        }
        // A pre-protocol ordinary model could belong to this same unfinished
        // turn. Do not invent a new stable identity alongside ambiguous history.
        const legacy = await this.database.query(
          `SELECT 1 FROM agent_call_correlations WHERE run_id = ? AND kind = 'model'
           AND provider_or_tool <> 'bridge-settlement' AND json_extract(intent, '$.request.purpose') IS NULL
           AND (json_extract(intent, '$.request.boundary.version') IS NULL
                OR json_extract(intent, '$.request.boundary.version') <> 'native-session-boundary-v1')
           LIMIT 1`,
          [ownership.runId]
        );
        if (legacy.rows.length) {
          return { state: 'refused', reason: 'native_model_legacy_run' };
        }
      }
      // Historical Harness dispatches predate usage accounting. Include them
      // before accepting either new dispatches or new child reservations.
      const count = (
        await this.database.query(
          'SELECT count(*) AS count FROM agent_call_correlations WHERE run_id = ?',
          [ownership.runId]
        )
      ).rows[0] as { count: number };
      const callsCreated = Math.max(runStatus.usage.callsCreated ?? 0, Number(count.count));
      if (
        (runStatus.budget.maxCalls != null &&
          callsCreated + (runStatus.usage.childCallsReserved ?? 0) >= runStatus.budget.maxCalls) ||
        runDeadlineExceeded(
          {
            budget: { ...runStatus.budget, runDeadlineMs: runStatus.budget.runDeadlineMs ?? null },
            createdAt: new Date(runStatus.created_at),
            input: runStatus.input
          },
          this.now()
        )
      ) {
        return { state: 'refused', reason: 'budget_exhausted' };
      }
      // INSERT + supersede + usage in ONE batch. The expectRows CAS on the
      // INSERT keeps a conflict from silently double-bumping usage: it rolls
      // the whole batch back instead. (PG handles the same case by falling
      // back to mapExisting after ON CONFLICT DO NOTHING; under the shared
      // run key + single owner the conflicting row is unreachable because
      // this section already read it as absent — fail closed, never silent.)
      await this.database.transaction([
        {
          sql: `INSERT INTO agent_call_correlations
                  (run_id, call_id, attempt_id, provider_or_tool, kind, writer_fence,
                   dispatch_state, intent_recorded_at${evidence ? ', intent' : ''})
                VALUES (?, ?, ?, ?, ?, ?, 'in-flight', ?${evidence ? ', ?' : ''})
                ON CONFLICT (run_id, call_id) DO NOTHING`,
          params: [
            ownership.runId,
            input.callId,
            input.attemptId,
            input.providerOrTool,
            input.kind,
            ownership.writerFence,
            this.now().toISOString(),
            ...(evidence ? [json(evidence)] : [])
          ],
          expectRows: 1
        },
        ...(superseded
          ? [
              {
                sql: "UPDATE agent_call_correlations SET dispatch_state = 'superseded', intent = ? WHERE run_id = ? AND call_id = ?",
                params: [
                  json({
                    ...parseJson<ModelDispatchInput>(superseded.intent)!,
                    entry: {
                      ...(parseJson<ModelDispatchInput>(superseded.intent)!.entry as object),
                      supersededBy: input.callId
                    }
                  }),
                  ownership.runId,
                  superseded.call_id
                ]
              }
            ]
          : []),
        {
          sql: 'UPDATE agent_runs SET usage = ? WHERE id = ?',
          params: [
            json({
              ...runStatus.usage,
              callsCreated: callsCreated + 1,
              attemptsCreated: (runStatus.usage.attemptsCreated ?? 0) + 1
            }),
            ownership.runId
          ]
        }
      ]);
      return { state: 'new', fence: ownership.writerFence };
    });
  }

  async recordReceipt(
    record: CallCorrelationRecord & { readonly writerFence: string },
    receipt: DispatchReceipt
  ): Promise<void> {
    await this.database.coordinate(sqliteRunCoordinateKey(record.runId), async () => {
      const now = this.now().toISOString();
      // Verify the live mapping BEFORE its correlation (same order as claim
      // and begin). A takeover cannot race a checked receipt into this hold.
      const holdRow = (
        await this.database.query(
          'SELECT released_at, lease_expires_at FROM agent_session_mappings WHERE run_id = ? AND writer_fence = ?',
          [record.runId, record.writerFence]
        )
      ).rows[0] as { released_at: string | null; lease_expires_at: string | null } | undefined;
      if (!holdRow || holdRow.released_at !== null)
        throw new LateWriteError({
          runId: record.runId,
          callId: record.callId,
          expectedFence: record.writerFence,
          cause: !holdRow ? 'fence-mismatch' : 'released'
        });
      const updated = await this.database.query(
        `UPDATE agent_call_correlations
         SET receipt = ?, receipt_recorded_at = ?,
             dispatch_state = CASE WHEN ? = 'external-unknown' THEN 'external-unknown' ELSE 'completed' END,
             runtime_call_id = COALESCE(?, runtime_call_id)
         WHERE run_id = ? AND call_id = ? AND writer_fence = ? AND attempt_id = ?
           AND dispatch_state = 'in-flight'`,
        [
          json(receipt),
          now,
          receipt.outcome,
          record.runtimeCallId ?? null,
          record.runId,
          record.callId,
          record.writerFence,
          record.attemptId
        ]
      );
      if (updated.changes !== 1) {
        // Replay check: PG compares jsonb-equal; the owner file compares the
        // stored TEXT with this port's canonical serialization (it is both
        // the writer and the reader of the column).
        const present = (
          await this.database.query(
            'SELECT receipt, writer_fence, attempt_id FROM agent_call_correlations WHERE run_id = ? AND call_id = ?',
            [record.runId, record.callId]
          )
        ).rows[0] as
          { receipt: string | null; writer_fence: string | null; attempt_id: string } | undefined;
        const matches =
          !!present &&
          present.receipt === json(receipt) &&
          present.writer_fence === record.writerFence &&
          present.attempt_id === record.attemptId;
        if (!matches)
          throw new LateWriteError({
            runId: record.runId,
            callId: record.callId,
            expectedFence: record.writerFence,
            cause: 'fence-mismatch'
          });
      }
    });
  }

  /** Existing intents/receipts (with payload) for recovery (C10.6, R04.3). */
  async loadCorrelations(
    runId: string,
    callIds?: readonly string[]
  ): Promise<readonly CallCorrelationRecord[]> {
    // `= ANY('{}')` in PG matches nothing; an empty ask here must too.
    if (callIds && callIds.length === 0) return [];
    const rows = (
      await this.database.query(
        `SELECT call_id FROM agent_call_correlations WHERE run_id = ?
       ${callIds?.length ? `AND call_id IN (${callIds.map(() => '?').join(',')})` : ''}
       ORDER BY intent_recorded_at, call_id`,
        [runId, ...(callIds ?? [])]
      )
    ).rows;
    return this.loadCorrelationsBatch(rows.map((row) => ({ runId, callId: String(row.call_id) })));
  }

  async loadCorrelationsBatch(
    calls: readonly { runId: string; callId: string }[]
  ): Promise<readonly CallCorrelationRecord[]> {
    const unique = [
      ...new Map(calls.map((call) => [JSON.stringify([call.runId, call.callId]), call])).values()
    ];
    const records: CallCorrelationRecord[] = [];
    const readBatch = async (
      batch: readonly { runId: string; callId: string }[]
    ): Promise<void> => {
      if (!batch.length) return;
      try {
        const values = batch.map(() => '(?, ?)').join(',');
        const rows = (
          await this.database.query(
            `SELECT run_id, call_id, attempt_id, runtime_call_id, provider_or_tool, kind,
                  dispatch_state, writer_fence, intent_recorded_at, receipt_recorded_at, receipt, intent
           FROM agent_call_correlations WHERE (run_id, call_id) IN (VALUES ${values})`,
            batch.flatMap((call) => [call.runId, call.callId])
          )
        ).rows;
        records.push(...rows.map((row) => this.toRecord(row as unknown as CorrelationRow)));
      } catch (error) {
        // Long writing Runs retain multiple full model inputs. Split the finite
        // requested set, without relaxing the owner's per-result byte bound.
        // A single oversized record remains an actionable storage failure.
        if (
          !(error instanceof Error) ||
          error.message !== 'sqlite_result_limit' ||
          batch.length === 1
        )
          throw error;
        const middle = Math.floor(batch.length / 2);
        await readBatch(batch.slice(0, middle));
        await readBatch(batch.slice(middle));
      }
    };
    for (let offset = 0; offset < unique.length; offset += 64)
      await readBatch(unique.slice(offset, offset + 64));
    records.sort((a, b) =>
      a.runId < b.runId
        ? -1
        : a.runId > b.runId
          ? 1
          : (a.intentRecordedAt ?? '') < (b.intentRecordedAt ?? '')
            ? -1
            : (a.intentRecordedAt ?? '') > (b.intentRecordedAt ?? '')
              ? 1
              : a.callId < b.callId
                ? -1
                : 1
    );
    return records;
  }

  async claimWriter(
    record: SessionClaimInput,
    options: { readonly leaseMs?: number } = {}
  ): Promise<WriterClaim> {
    return this.database.coordinate(sqliteRunCoordinateKey(record.runId), async () => {
      const statement = this.writerClaimStatement(record, options.leaseMs ?? this.leaseMs);
      const result = await this.database.transaction(statement);
      return this.toWriterClaim(
        result[1]?.rows[0] as unknown as
          { claimed: number; fence: string | null; lease_expires_at: string | null } | undefined,
        record.runtimeSessionId
      );
    });
  }

  /**
   * F02.1 — the bridge's atomic run claim. One critical section under the run
   * coordinate key: validate the run's state and sealed publication, perform
   * the legal `pending → running` transition (with the same `run.started`
   * event `initializeRun` emits, so UI tails see bridged runs start), demote
   * every stale foreign in-flight intent to `external-unknown` (0147
   * semantics — the dead holder's external effect is unknowable), and mint
   * the per-hold writer fence. The claim statement and the writes run as one
   * serialized section; a refused claim persists nothing.
   */
  async claimQueuedRun(
    record: SessionClaimInput,
    options: {
      readonly leaseMs?: number;
      readonly expectedExecution?: { readonly generation: number; readonly bindingDigest: string };
    } = {}
  ): Promise<QueuedRunClaim> {
    return this.database.coordinate(sqliteRunCoordinateKey(record.runId), async () => {
      const now = this.now();
      // Serialize against claimDispatch/loadRunForUpdate/settlement — all
      // share this run's coordinate key, so "check then act" windows collapse
      // (F02.2). (PG additionally holds a global dispatch-fair advisory lock;
      // the single-process owner makes the per-run key sufficient.)
      const row = (
        await this.database.query(
          "SELECT status, composition_publication_id, lease_generation, json_extract(binding,'$.closureDigest') AS binding_digest FROM agent_runs WHERE id = ? AND execution_scope IS NULL",
          [record.runId]
        )
      ).rows[0] as
        | {
            status: string;
            composition_publication_id: string | null;
            lease_generation: number | string;
            binding_digest: string | null;
          }
        | undefined;
      if (!row) return { claimed: false, reason: 'not-found' } as QueuedRunClaim;
      if (
        options.expectedExecution &&
        (Number(row.lease_generation) !== options.expectedExecution.generation ||
          row.binding_digest !== options.expectedExecution.bindingDigest)
      )
        return { claimed: false, reason: 'binding-changed' };
      if (row.status === 'succeeded' || row.status === 'failed' || row.status === 'canceled')
        return { claimed: false, reason: 'terminal' } as QueuedRunClaim;
      if (
        row.composition_publication_id !== null &&
        row.composition_publication_id !== record.publicationId
      ) {
        return {
          claimed: false,
          reason: 'wrong-publication',
          sealedPublicationId: row.composition_publication_id
        } as QueuedRunClaim;
      }
      // A mapping-less advancing run belongs to the legacy dispatch loop —
      // the bridge never takes a run the old loop is already stepping (the
      // in-process double-loop hole, closed I-12). A mapped run (any lease
      // state) is bridge authority: dead-fence takeover is legitimate.
      const mapped = await this.database.query(
        'SELECT run_id FROM agent_session_mappings WHERE run_id = ? AND runtime_session_id = ?',
        [record.runId, record.runtimeSessionId]
      );
      if (row.status !== 'pending' && mapped.rows.length === 0)
        return { claimed: false, reason: 'already-advancing' } as QueuedRunClaim;
      // The writer claim inside the same critical section: a live foreign
      // fence refuses everything atomically (run transition included).
      const fence = mintWriterFence('run');
      const statement = this.writerClaimStatement(record, options.leaseMs ?? this.leaseMs, fence);
      let nextEventSeq = 0;
      if (row.status === 'pending') {
        const seq = (
          await this.database.query(
            'SELECT COALESCE(MAX(event_seq), 0) + 1 AS event_seq FROM agent_run_events WHERE run_id = ?',
            [record.runId]
          )
        ).rows[0] as { event_seq: number };
        nextEventSeq = Number(seq.event_seq);
      }
      let committed: Awaited<ReturnType<SqliteStoreDatabase['transaction']>>;
      try {
        committed = await this.database.transaction([
          {
            sql: "SELECT 1 FROM agent_runs WHERE id=? AND execution_scope IS NULL AND status=? AND lease_generation=? AND json_extract(binding,'$.closureDigest') IS ? AND composition_publication_id IS ?",
            params: [
              record.runId,
              row.status,
              Number(row.lease_generation),
              row.binding_digest,
              row.composition_publication_id
            ],
            expectRows: 1
          },
          ...statement,
          {
            sql: 'SELECT 1 FROM agent_session_mappings WHERE run_id=? AND runtime_session_id=? AND writer_fence=? AND released_at IS NULL',
            params: [record.runId, record.runtimeSessionId, fence],
            expectRows: 1
          },
          {
            // Dispatch fairness marker (the run's effective actor).
            sql: `INSERT INTO resource_run_dispatch_fairness (actor, served_at)
                SELECT COALESCE(json_extract(binding, '$.principal.subject.id'),
                       json_extract(input, '$.principal.subject.id'), tenant_id), ?
                FROM agent_runs WHERE id = ?
                ON CONFLICT(actor) DO UPDATE SET served_at = excluded.served_at`,
            params: [now.toISOString(), record.runId]
          },
          {
            // The native claim is an execution attempt too. Its generation
            // comes from this ledger section, never a fabricated constant.
            sql: "UPDATE agent_runs SET lease_generation = lease_generation + 1 WHERE id = ? RETURNING lease_generation, json_extract(binding,'$.closureDigest') AS binding_digest",
            params: [record.runId]
          },
          ...(row.status === 'pending'
            ? [
                {
                  sql: "UPDATE agent_runs SET status = 'running', updated_at = ? WHERE id = ? AND status = 'pending'",
                  params: [now.toISOString(), record.runId]
                },
                {
                  // Event parity with initializeRun: bridged starts are visible
                  // on the same monotonic run event tail the UI reads.
                  sql: "INSERT INTO agent_run_events (run_id, event_seq, event_id, type, occurred_at, payload) VALUES (?, ?, ?, 'run.started', ?, '{}')",
                  params: [
                    record.runId,
                    nextEventSeq,
                    `${record.runId}:${nextEventSeq}`,
                    now.toISOString()
                  ]
                }
              ]
            : []),
          {
            sql: `UPDATE agent_call_correlations AS tool SET receipt=?, receipt_recorded_at=?,
              dispatch_state='completed', runtime_call_id=substr(call_id,6)
              WHERE run_id=? AND kind='tool' AND call_id LIKE 'tool:%' AND writer_fence<>?
                AND dispatch_state='in-flight' AND receipt IS NULL
                AND json_extract(intent,'$.sideEffect')='none'
                AND EXISTS (SELECT 1 FROM agent_call_correlations AS model
                  WHERE model.run_id=tool.run_id AND model.kind='model' AND model.writer_fence=tool.writer_fence
                    AND model.call_id=json_extract(tool.intent,'$.streamedRead.modelCallId')
                    AND json_extract(model.intent,'$.entry.phase')='entered'
                    AND json_extract(model.intent,'$.requestDigest')=json_extract(tool.intent,'$.streamedRead.requestDigest'))`,
            params: [
              JSON.stringify(cancelledStreamedReadReceipt()),
              now.toISOString(),
              record.runId,
              fence
            ]
          },
          {
            // The dead holder's unsettled intents are unknowable, not
            // retryable: demote them so settlement blocks (F02.6).
            sql: "UPDATE agent_call_correlations SET dispatch_state = 'external-unknown' WHERE run_id = ? AND dispatch_state = 'in-flight' AND writer_fence IS NOT ?",
            params: [record.runId, fence]
          }
        ]);
      } catch (error) {
        if ((error as { code?: unknown })?.code !== 'sqlite_compare_and_swap_failed') throw error;
        const current = (
          await this.database.query(
            "SELECT status,lease_generation,json_extract(binding,'$.closureDigest') AS binding_digest,composition_publication_id FROM agent_runs WHERE id=?",
            [record.runId]
          )
        ).rows[0];
        if (
          !current ||
          current.status !== row.status ||
          Number(current.lease_generation) !== Number(row.lease_generation) ||
          current.binding_digest !== row.binding_digest ||
          current.composition_publication_id !== row.composition_publication_id
        )
          return { claimed: false, reason: 'binding-changed' };
        const holder = await this.resolveRunForSession(record.runtimeSessionId);
        return {
          claimed: false,
          reason: 'writer-conflict',
          ...(holder ? { currentFence: holder.writerFence } : {})
        };
      }
      const claimRow = committed[2]!.rows[0] as { fence: string; lease_expires_at: string };
      const sealed = committed[5]!.rows[0] as {
        lease_generation: number;
        binding_digest: string | null;
      };
      return {
        claimed: true,
        fence: claimRow.fence!,
        leaseExpiresAt: claimRow.lease_expires_at ?? now.toISOString(),
        ...(sealed.binding_digest
          ? {
              executionSeal: {
                generation: Number(sealed.lease_generation),
                bindingDigest: sealed.binding_digest
              }
            }
          : {}),
        transitioned: row.status === 'pending'
      };
    });
  }

  /**
   * The conditional-upsert writer claim (R04.5) as one SQLite transaction, so
   * claimWriter and claimQueuedRun share the exact same atomic semantics.
   * Two statements in one transaction with the owner-process clock: INSERT for a fresh row, or
   * steal only when the current lease is absent/released/expired; the
   * DO UPDATE ... WHERE guard makes a live foreign fence a no-op and the
   * following SELECT reads the surviving holder. SQLite does not support a
   * data-modifying CTE, so the upsert and read share an atomic owner batch.
   */
  private writerClaimStatement(
    record: SessionClaimInput,
    leaseMs: number,
    fence = mintWriterFence('run')
  ): { readonly sql: string; readonly params: SqliteValue[] }[] {
    const now = this.now();
    return [
      {
        sql: `INSERT INTO agent_session_mappings
           (tenant_id, conversation_id, run_id, runtime_session_id, parent_session_id,
            publication_id, generation_id, writer_fence, lease_expires_at,
            released_at, created_at, updated_at)
         SELECT ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, ?, ?
         WHERE EXISTS (SELECT 1 FROM agent_runs r WHERE r.id = ? AND r.execution_scope IS NULL)
         ON CONFLICT (run_id, runtime_session_id) DO UPDATE
           SET writer_fence = excluded.writer_fence,
               lease_expires_at = excluded.lease_expires_at,
               released_at = NULL,
               publication_id = excluded.publication_id,
               generation_id = excluded.generation_id,
               updated_at = excluded.updated_at
           WHERE agent_session_mappings.writer_fence = excluded.writer_fence
              OR agent_session_mappings.released_at IS NOT NULL
              OR agent_session_mappings.lease_expires_at IS NULL
              OR agent_session_mappings.lease_expires_at < excluded.updated_at
`,
        params: [
          record.tenantId,
          record.conversationId,
          record.runId,
          record.runtimeSessionId,
          record.parentSessionId ?? null,
          record.publicationId,
          record.generationId,
          fence,
          new Date(now.getTime() + leaseMs).toISOString(),
          now.toISOString(),
          now.toISOString(),
          record.runId
        ]
      },
      {
        sql: `SELECT CASE WHEN writer_fence = ? THEN 1 ELSE 0 END AS claimed,
                   writer_fence AS fence, lease_expires_at
            FROM agent_session_mappings WHERE run_id = ? AND runtime_session_id = ?
            UNION ALL SELECT 0, NULL, NULL WHERE NOT EXISTS
              (SELECT 1 FROM agent_session_mappings WHERE run_id = ? AND runtime_session_id = ?)`,
        params: [
          fence,
          record.runId,
          record.runtimeSessionId,
          record.runId,
          record.runtimeSessionId
        ]
      }
    ];
  }

  private toWriterClaim(
    row: { claimed: number; fence: string | null; lease_expires_at: string | null } | undefined,
    runtimeSessionId: string
  ): WriterClaim {
    if (!row) throw new Error(`session mapping for ${runtimeSessionId} disappeared during claim`);
    if (row.claimed)
      return {
        claimed: true,
        fence: row.fence!,
        leaseExpiresAt: row.lease_expires_at ?? this.now().toISOString()
      };
    return {
      claimed: false,
      fence: row.fence ?? '(unknown)',
      leaseExpiresAt: row.lease_expires_at ?? new Date(0).toISOString(),
      ...(row.fence !== null && row.fence !== undefined ? { currentFence: row.fence } : {})
    };
  }

  async renewWriter(
    record: Pick<SessionOwnershipRecord, 'runId' | 'runtimeSessionId'> & {
      readonly writerFence: string;
    },
    leaseMs?: number
  ): Promise<boolean> {
    if (!(await this.revalidateRun(record.runId)).ok) return false;
    const now = this.now();
    const updated = await this.database.query(
      `UPDATE agent_session_mappings
       SET lease_expires_at = ?, updated_at = ?
       WHERE run_id = ? AND runtime_session_id = ? AND writer_fence = ?
         AND released_at IS NULL`,
      [
        new Date(now.getTime() + (leaseMs ?? this.leaseMs)).toISOString(),
        now.toISOString(),
        record.runId,
        record.runtimeSessionId,
        record.writerFence
      ]
    );
    return updated.changes === 1;
  }

  async isRunCancellationRequested(
    record: Pick<SessionOwnershipRecord, 'runId' | 'runtimeSessionId' | 'writerFence'>
  ): Promise<boolean> {
    const result = await this.database.query(
      `SELECT 1 FROM agent_runs r JOIN agent_session_mappings m ON m.run_id = r.id
       WHERE r.id = ? AND m.runtime_session_id = ? AND m.writer_fence = ?
         AND m.released_at IS NULL AND r.status IN ('canceling', 'canceled')`,
      [record.runId, record.runtimeSessionId, record.writerFence]
    );
    return result.rows.length > 0;
  }

  async releaseWriter(
    record: Pick<SessionOwnershipRecord, 'runId' | 'runtimeSessionId'> & {
      readonly writerFence: string;
    }
  ): Promise<void> {
    await this.database.coordinate(sqliteRunCoordinateKey(record.runId), async () => {
      const now = this.now().toISOString();
      await this.database.query(
        `UPDATE agent_session_mappings
         SET released_at = ?, lease_expires_at = NULL, updated_at = ?
         WHERE run_id = ? AND runtime_session_id = ? AND writer_fence = ?`,
        [now, now, record.runId, record.runtimeSessionId, record.writerFence]
      );
    });
  }

  async resolveRunForSession(runtimeSessionId: string): Promise<SessionOwnershipRecord | null> {
    const row = (
      await this.database.query(
        `SELECT tenant_id, conversation_id, run_id, runtime_session_id, parent_session_id,
                publication_id, generation_id, writer_fence, created_at
         FROM agent_session_mappings WHERE runtime_session_id = ?`,
        [runtimeSessionId]
      )
    ).rows[0] as
      | {
          tenant_id: string;
          conversation_id: string;
          run_id: string;
          runtime_session_id: string;
          parent_session_id: string | null;
          publication_id: string;
          generation_id: string;
          writer_fence: string;
          created_at: string;
        }
      | undefined;
    if (!row) return null;
    return {
      tenantId: row.tenant_id,
      conversationId: row.conversation_id,
      runId: row.run_id,
      runtimeSessionId: row.runtime_session_id,
      ...(row.parent_session_id !== null ? { parentSessionId: row.parent_session_id } : {}),
      publicationId: row.publication_id,
      generationId: row.generation_id,
      writerFence: row.writer_fence,
      createdAt: row.created_at
    };
  }

  /**
   * P05 — record one run input under its durable identity, assigning
   * `inputSeq` inside the run's critical section (the same section
   * claimQueuedRun/settleBridgedRun take), so concurrent recordings
   * serialize and `inputSeq` is the real arrival order — never `created_at`
   * + random-id ordering. The `(run_id, input_seq)` unique key (0153)
   * backstops any path that bypasses it: it errors loudly rather than
   * mis-ordering.
   *
   * A same-inputId replay with identical role and content returns the
   * ORIGINAL record; a replay whose role or content differs throws
   * {@link RunInputConflictError} — one inputId names one (role, content)
   * pair forever, and divergent text under a consumed identity is a caller
   * defect, not an update.
   */
  async recordRunInput(input: {
    readonly deliveryBoundary?: 'tool';
    readonly runId: string;
    readonly inputId: string;
    readonly content: string;
    readonly role?: string;
  }): Promise<RunInputResult> {
    return this.database.coordinate(sqliteRunCoordinateKey(input.runId), async () => {
      const role = input.role ?? 'user';
      const inserted = await this.database.query(
        `INSERT INTO agent_run_inputs (run_id, input_id, role, content, delivery_boundary, input_seq, created_at)
         VALUES (?, ?, ?, ?, ?, (SELECT COALESCE(MAX(input_seq), 0) + 1 FROM agent_run_inputs WHERE run_id = ?), ?)
         ON CONFLICT (run_id, input_id) DO NOTHING`,
        [
          input.runId,
          input.inputId,
          role,
          input.content,
          input.deliveryBoundary ?? null,
          input.runId,
          this.now().toISOString()
        ]
      );
      if (inserted.changes === 1) {
        const seq = (
          await this.database.query(
            'SELECT input_seq FROM agent_run_inputs WHERE run_id = ? AND input_id = ?',
            [input.runId, input.inputId]
          )
        ).rows[0] as { input_seq: number };
        return {
          created: true,
          inputSeq: Number(seq.input_seq),
          role,
          content: input.content,
          ...(input.deliveryBoundary ? { deliveryBoundary: input.deliveryBoundary } : {})
        };
      }
      const row = (
        await this.database.query(
          `SELECT input_id, input_seq, role, content, delivery_boundary, session_event_seq, accepted_at,
                  processed_at, processed_event_seq, legacy_processed_at, delivered_at, created_at
           FROM agent_run_inputs WHERE run_id = ? AND input_id = ?`,
          [input.runId, input.inputId]
        )
      ).rows[0] as unknown as RunInputRow | undefined;
      if (!row) throw new Error(`run input ${input.inputId} vanished mid-transaction`);
      if ((row.delivery_boundary ?? null) !== (input.deliveryBoundary ?? null))
        throw new Error('run_input_delivery_boundary_conflict');
      if (row.role !== role || row.content !== input.content) {
        const conflict = row.role !== role ? 'role' : 'content';
        throw new RunInputConflictError({
          runId: input.runId,
          inputId: input.inputId,
          conflict,
          recorded: { role: row.role, content: row.content },
          replayed: { role, content: input.content }
        });
      }
      return this.toInputResult(row, false);
    });
  }

  /**
   * P05/S01—S03 — the input-confirmation core section. One serialized
   * critical section in the fixed P05 writer order (input row → mapping →
   * session log), the session-log step additionally nested under the same
   * `runtime-session:` key SqliteSessionPersistence serializes on:
   *
   * 1. read the recorded input (its identity must already persist);
   * 2. verify the mapping's tenant, then fence, then lease (a stale holder
   *    throws {@link LateWriteError} and persists nothing);
   * 3. CAS `expectedSessionEventCount` against the stored `event_count` —
   *    a mismatch refuses `session-seq-stale` with the fresh count, so two
   *    writers can never both append at one seq;
   * 4. append the `user/message` event carrying the inputId (the
   *    `(session_id, seq)` primary key blocks a second insert — a crashed
   *    accept replayed re-derives the same verdict instead of duplicating);
   * 5. bump `event_count` and record the acceptance receipt on the input
   *    row (`session_event_seq`, `accepted_at`) — steps 4–5 in ONE
   *    transaction batch.
   *
   * A replay of an ALREADY-committed accept (input row carries
   * `session_event_seq`) skips the CAS and returns the stored verdict — the
   * caller syncs its cached seq from `nextSessionEventCount`. The caller
   * hands the input to the driver loop only after this commits.
   */
  async acceptRunInput(input: AcceptRunInputInput): Promise<AcceptRunInputResult> {
    const envelope = this.expectUserMessageEvent(input);
    return this.database.coordinate(sqliteRunCoordinateKey(input.runId), async () =>
      this.database.coordinate(sessionCoordinateKey(input.runtimeSessionId), async () => {
        const now = this.now().toISOString();
        const recorded = (
          await this.database.query(
            `SELECT input_id, input_seq, role, content, delivery_boundary, session_event_seq, accepted_at,
                    processed_at, processed_event_seq, legacy_processed_at, delivered_at, created_at
             FROM agent_run_inputs WHERE run_id = ? AND input_id = ?`,
            [input.runId, input.inputId]
          )
        ).rows[0] as unknown as RunInputRow | undefined;
        if (!recorded) {
          throw new AcceptRunInputRefusalError({
            runId: input.runId,
            runtimeSessionId: input.runtimeSessionId,
            inputId: input.inputId,
            reason: 'run-input-missing'
          });
        }
        const map = (
          await this.database.query(
            'SELECT tenant_id, writer_fence, released_at, lease_expires_at FROM agent_session_mappings WHERE run_id = ? AND runtime_session_id = ?',
            [input.runId, input.runtimeSessionId]
          )
        ).rows[0] as
          | {
              tenant_id: string;
              writer_fence: string;
              released_at: string | null;
              lease_expires_at: string | null;
            }
          | undefined;
        if (map && map.tenant_id !== input.tenantId) {
          throw new AcceptRunInputRefusalError({
            runId: input.runId,
            runtimeSessionId: input.runtimeSessionId,
            inputId: input.inputId,
            reason: 'tenant-mismatch',
            mappingTenantId: map.tenant_id
          });
        }
        if (!map) {
          throw new LateWriteError({
            runId: input.runId,
            expectedFence: input.writerFence,
            cause: 'row-missing'
          });
        }
        if (map.writer_fence !== input.writerFence) {
          throw new LateWriteError({
            runId: input.runId,
            expectedFence: input.writerFence,
            currentFence: map.writer_fence,
            cause: 'fence-mismatch'
          });
        }
        if (map.released_at !== null) {
          throw new LateWriteError({
            runId: input.runId,
            expectedFence: input.writerFence,
            cause: 'released'
          });
        }
        const logRow = (
          await this.database.query('SELECT event_count FROM runtime_sessions WHERE id = ?', [
            input.runtimeSessionId
          ])
        ).rows[0] as { event_count: number } | undefined;
        if (!logRow) {
          throw new AcceptRunInputRefusalError({
            runId: input.runId,
            runtimeSessionId: input.runtimeSessionId,
            inputId: input.inputId,
            reason: 'session-log-missing'
          });
        }
        // Replay of a committed accept: the stored receipt IS the verdict.
        if (recorded.session_event_seq !== null) {
          const stored = (
            await this.database.query(
              'SELECT event FROM runtime_session_events WHERE session_id = ? AND seq = ?',
              [input.runtimeSessionId, recorded.session_event_seq]
            )
          ).rows[0] as { event: string } | undefined;
          const event = stored
            ? (JSON.parse(stored.event) as {
                type?: string;
                data?: { source?: { inputId?: string } };
              })
            : undefined;
          if (event?.type !== 'user/message' || event.data?.source?.inputId !== input.inputId) {
            throw new AcceptRunInputRefusalError({
              runId: input.runId,
              runtimeSessionId: input.runtimeSessionId,
              inputId: input.inputId,
              reason: 'session-event-conflict'
            });
          }
          const sessionEventSeq = recorded.session_event_seq;
          const nextSessionEventCount = Number(logRow.event_count);
          return {
            inputSeq: Number(recorded.input_seq),
            sessionEventSeq,
            replay: true,
            nextSessionEventCount
          };
        }
        if (Number(logRow.event_count) !== input.expectedSessionEventCount) {
          throw new AcceptRunInputRefusalError({
            runId: input.runId,
            runtimeSessionId: input.runtimeSessionId,
            inputId: input.inputId,
            reason: 'session-seq-stale',
            actualEventCount: Number(logRow.event_count)
          });
        }
        // Occupied-slot pre-check: event_count says the slot is free but a
        // row occupies it — a state no serialized writer can produce. Fail
        // closed with PG's exact refusal (the batch's expectRows CAS below
        // is the belt-and-braces that keeps the writes atomic if the
        // impossible happens anyway).
        const occupied = await this.database.query(
          'SELECT 1 FROM runtime_session_events WHERE session_id = ? AND seq = ?',
          [input.runtimeSessionId, input.expectedSessionEventCount]
        );
        if (occupied.rows.length) {
          throw new AcceptRunInputRefusalError({
            runId: input.runId,
            runtimeSessionId: input.runtimeSessionId,
            inputId: input.inputId,
            reason: 'session-event-conflict'
          });
        }
        await this.database.transaction([
          {
            sql: 'INSERT INTO runtime_session_events (session_id, seq, event) VALUES (?, ?, ?) ON CONFLICT (session_id, seq) DO NOTHING',
            params: [input.runtimeSessionId, input.expectedSessionEventCount, json(envelope)],
            expectRows: 1
          },
          {
            // DEVIATION vs PG: no `revision` column exists locally — the
            // event_count CAS above is the concurrency gate in both.
            sql: 'UPDATE runtime_sessions SET event_count = event_count + 1 WHERE id = ?',
            params: [input.runtimeSessionId],
            expectRows: 1
          },
          {
            sql: 'UPDATE agent_run_inputs SET session_event_seq = ?, accepted_at = ? WHERE run_id = ? AND input_id = ?',
            params: [input.expectedSessionEventCount, now, input.runId, input.inputId]
          }
        ]);
        return {
          inputSeq: Number(recorded.input_seq),
          sessionEventSeq: input.expectedSessionEventCount,
          replay: false,
          nextSessionEventCount: input.expectedSessionEventCount + 1
        };
      })
    );
  }

  /**
   * P05 — the business-processing receipt, fenced (this REPLACES the
   * unfenced markInputDelivered). Lock order matches acceptRunInput (input
   * row → mapping): the mapping must still be held live by this fence — a
   * stale holder's acknowledgment throws {@link LateWriteError} and
   * persists nothing. Returns false for a missing or already-processed
   * input (an idempotent replay), true when this call recorded the receipt.
   */
  async acknowledgeInputProcessed(input: {
    readonly runId: string;
    readonly runtimeSessionId: string;
    readonly inputId: string;
    readonly writerFence: string;
  }): Promise<boolean> {
    return this.database.coordinate(sqliteRunCoordinateKey(input.runId), async () => {
      const now = this.now().toISOString();
      const recorded = (
        await this.database.query(
          'SELECT processed_at, delivered_at FROM agent_run_inputs WHERE run_id = ? AND input_id = ?',
          [input.runId, input.inputId]
        )
      ).rows[0] as { processed_at: string | null; delivered_at: string | null } | undefined;
      if (!recorded || recorded.processed_at !== null) return false;
      const map = (
        await this.database.query(
          'SELECT writer_fence, released_at, lease_expires_at FROM agent_session_mappings WHERE run_id = ? AND runtime_session_id = ?',
          [input.runId, input.runtimeSessionId]
        )
      ).rows[0] as
        | { writer_fence: string; released_at: string | null; lease_expires_at: string | null }
        | undefined;
      if (!map) {
        throw new LateWriteError({
          runId: input.runId,
          expectedFence: input.writerFence,
          cause: 'row-missing'
        });
      }
      if (map.writer_fence !== input.writerFence) {
        throw new LateWriteError({
          runId: input.runId,
          expectedFence: input.writerFence,
          currentFence: map.writer_fence,
          cause: 'fence-mismatch'
        });
      }
      if (map.released_at !== null) {
        throw new LateWriteError({
          runId: input.runId,
          expectedFence: input.writerFence,
          cause: 'released'
        });
      }
      const count = (
        await this.database.query('SELECT event_count FROM runtime_sessions WHERE id=?', [
          input.runtimeSessionId
        ])
      ).rows[0];
      const events = await readSqliteRuntimeEvents(
        this.database,
        input.runtimeSessionId,
        0,
        Number(count?.['event_count'] ?? 0)
      );
      const completedAt = foldInputProcessing(
        events.map(
          (row) => JSON.parse(row.event) as import('@keeco/harness/runtime/session').SessionEvent
        )
      ).completed.get(input.inputId);
      if (completedAt === undefined) return false;
      const updated = await this.database.query(
        'UPDATE agent_run_inputs SET processed_at = ?, processed_event_seq = ? WHERE run_id = ? AND input_id = ? AND processed_at IS NULL',
        [now, completedAt, input.runId, input.inputId]
      );
      return updated.changes === 1;
    });
  }

  /** Read one run's inputs in inputSeq order (P05), with all three states. */
  async loadRunInputs(runId: string): Promise<readonly RunInputRecord[]> {
    const rows = (
      await this.database.query(
        `SELECT input_id, input_seq, role, content, delivery_boundary, session_event_seq, accepted_at,
                processed_at, processed_event_seq, legacy_processed_at, delivered_at, created_at
         FROM agent_run_inputs WHERE run_id = ? ORDER BY input_seq, created_at, input_id`,
        [runId]
      )
    ).rows as unknown as RunInputRow[];
    return rows.map((row) => ({
      inputId: row.input_id,
      inputSeq: Number(row.input_seq),
      role: row.role,
      content: row.content,
      ...(row.delivery_boundary === 'tool' ? { deliveryBoundary: 'tool' as const } : {}),
      ...(row.session_event_seq !== null ? { sessionEventSeq: Number(row.session_event_seq) } : {}),
      ...(row.accepted_at !== null ? { acceptedAt: row.accepted_at } : {}),
      ...(row.processed_at !== null && row.processed_event_seq !== null
        ? { processedAt: row.processed_at }
        : {}),
      ...((row.legacy_processed_at != null ||
        (row.delivered_at !== null && row.session_event_seq === null)) &&
      row.processed_event_seq === null
        ? { recoveryRequired: true }
        : {}),
      ...(row.delivered_at !== null ? { deliveredAt: row.delivered_at } : {}),
      createdAt: row.created_at
    }));
  }

  /**
   * B08/F02.6 terminal projection: settle a bridge-served run's ledger row
   * from its durable receipts. Settlement is blocked while ANY dispatch
   * intent is still unsettled — `in-flight` or `external-unknown` — because
   * "the last completed receipt succeeded" proves nothing about a call that
   * crashed after its external effect. Only after every intent is completed
   * does the LAST recorded receipt decide. When `writerFence` is supplied
   * (the settling holder's claim-time fence) the write additionally verifies
   * that hold is still live — a fenced-out holder can never project a
   * terminal status over the new owner.
   */
  async failUnrecoverableRun(ownership: SessionOwnershipRecord, reason: string): Promise<boolean> {
    const result = await this.settleBridgedRun(ownership.runId, {
      output: null,
      failureCode: 'recovery_unavailable',
      failureMessage: reason,
      forceFailure: true,
      abandonUnresolved: true,
      writerFence: ownership.writerFence
    });
    return (
      result.settled || result.blocked === 'run-not-running' || result.blocked === 'writer-lost'
    );
  }

  async settleBridgedRun(
    runId: string,
    fallback: {
      readonly output: string | null;
      readonly failureCode?: string;
      readonly failureMessage?: string;
      readonly forceFailure?: boolean;
      readonly abandonUnresolved?: boolean;
      readonly writerFence?: string;
    }
  ): Promise<BridgeRunSettlement> {
    return this.database.coordinate(sqliteRunCoordinateKey(runId), async () => {
      const now = this.now().toISOString();
      const run = (await this.database.query('SELECT status FROM agent_runs WHERE id = ?', [runId]))
        .rows[0] as { status: string } | undefined;
      if (!run) return { settled: false, outcome: 'failed' } as BridgeRunSettlement;
      // P11/V94: an exists-but-not-running row is ALREADY terminal (a user
      // cancel settles it directly) — name it so the caller converges and
      // releases instead of retrying a settlement that can never apply.
      if (run.status !== 'running')
        return {
          settled: false,
          outcome: 'failed',
          blocked: 'run-not-running'
        } as BridgeRunSettlement;
      if (fallback.writerFence !== undefined) {
        const holdRow = (
          await this.database.query(
            'SELECT released_at, lease_expires_at FROM agent_session_mappings WHERE run_id = ? AND writer_fence = ?',
            [runId, fallback.writerFence]
          )
        ).rows[0] as { released_at: string | null; lease_expires_at: string | null } | undefined;
        if (!holdRow || holdRow.released_at !== null) {
          return {
            settled: false,
            outcome: 'failed',
            blocked: 'writer-lost'
          } as BridgeRunSettlement;
        }
      }
      // Unsettled intents block every outcome: an in-flight or
      // external-unknown call means the run's terminal state is not yet
      // knowable, however many earlier receipts succeeded.
      const unsettled = (
        await this.database.query(
          `SELECT dispatch_state FROM agent_call_correlations
           WHERE run_id = ?
             AND provider_or_tool <> 'bridge-settlement'
             AND dispatch_state IN ('in-flight', 'external-unknown')
           ORDER BY CASE WHEN dispatch_state = 'in-flight' THEN 0 ELSE 1 END LIMIT 1`,
          [runId]
        )
      ).rows[0] as { dispatch_state: string } | undefined;
      const blocking = unsettled?.dispatch_state as 'in-flight' | 'external-unknown' | undefined;
      const abandoning =
        fallback.forceFailure === true &&
        fallback.abandonUnresolved === true &&
        fallback.writerFence !== undefined;
      if (blocking && (!abandoning || blocking === 'in-flight'))
        return { settled: false, outcome: 'failed', blocked: blocking } as BridgeRunSettlement;
      const pendingInputs = await this.database.query(
        `SELECT 1 FROM agent_run_inputs
         WHERE run_id = ? AND (processed_at IS NULL OR processed_event_seq IS NULL)
           AND (delivery_boundary IS NOT 'tool' OR session_event_seq IS NOT NULL)
         LIMIT 1`,
        [runId]
      );
      // A fenced controller failure ends an unsuccessful attempt, not the
      // user's input. Preserve its unprocessed record for explicit recovery.
      // Unknown/in-flight effects above still block this path.
      const failedAttempt = fallback.forceFailure === true && fallback.writerFence !== undefined;
      if (pendingInputs.rows.length && !abandoning && !failedAttempt)
        return {
          settled: false,
          outcome: 'failed',
          blocked: 'input-pending'
        } as BridgeRunSettlement;
      const last = (
        await this.database.query(
          `SELECT kind, intent, receipt FROM agent_call_correlations
           WHERE run_id = ? AND receipt_recorded_at IS NOT NULL
             AND dispatch_state = 'completed'
             AND provider_or_tool <> 'bridge-settlement'
           ORDER BY receipt_recorded_at DESC,
             CASE WHEN provider_or_tool = 'agent.finish' THEN 0 ELSE 1 END, call_id DESC LIMIT 1`,
          [runId]
        )
      ).rows[0] as { kind: string; intent: string | null; receipt: string | null } | undefined;
      const receipt = last?.receipt
        ? (JSON.parse(last.receipt) as {
            outcome?: string;
            reason?: string;
            result?: { text?: unknown; outputText?: unknown; finish?: { kind?: string } } | null;
          })
        : undefined;
      // No durable receipts at all → the loop never produced a settled
      // external result; idle quiescence is NOT success (R01.4, R04.8).
      const finalization = last
        ? readNativeFinalization({
            kind: last.kind,
            intent: last.intent ? JSON.parse(last.intent) : undefined,
            receipt
          })
        : null;
      const failed =
        fallback.forceFailure === true ||
        !receipt ||
        receipt.outcome !== 'succeeded' ||
        receipt.result?.finish?.kind === 'max-tokens' ||
        finalization?.status === 'blocked';
      const output =
        !failed && finalization
          ? finalization.summary
          : !failed && typeof receipt?.result?.outputText === 'string'
            ? receipt.result.outputText
            : !failed && typeof receipt?.result?.text === 'string'
              ? receipt.result.text
              : (fallback.output ?? '');
      await this.database.transaction([
        failed
          ? {
              sql: "UPDATE agent_runs SET status = 'failed', failure = ?, updated_at = ? WHERE id = ?",
              params: [
                json({
                  code:
                    !fallback.forceFailure && finalization?.status === 'blocked'
                      ? 'task_blocked'
                      : (fallback.failureCode ?? 'bridge_receipt_failed'),
                  message:
                    fallback.failureMessage ??
                    (finalization?.status === 'blocked' ? finalization.summary : undefined) ??
                    receipt?.reason ??
                    'Execution ended without a successful receipt'
                }),
                now,
                runId
              ]
            }
          : {
              sql: "UPDATE agent_runs SET status = 'succeeded', output = ?, updated_at = ? WHERE id = ?",
              params: [output, now, runId]
            },
        {
          sql: `INSERT INTO agent_call_correlations
                  (run_id, call_id, attempt_id, provider_or_tool, kind, dispatch_state, intent_recorded_at, receipt, receipt_recorded_at)
                VALUES (?, ?, ?, 'bridge-settlement', 'model', 'completed', ?, ?, ?)
                ON CONFLICT (run_id, call_id) DO NOTHING`,
          params: [
            runId,
            `bridge:${runId}:settlement`,
            `bridge:${runId}:final`,
            now,
            json({ outcome: failed ? 'failed' : 'succeeded' }),
            now
          ]
        }
      ]);
      return { settled: true, outcome: failed ? 'failed' : 'succeeded' };
    });
  }

  /**
   * F01.5 startup adoption scan — the SQLite twin of the PG recovery scan
   * (execution-plane harness/recovery-scan.ts): the durable set of bridged
   * runs a restarting personal-local host may legitimately re-route. Same
   * predicates, same fairness-first ordering over the same marker the claim
   * path maintains, with the SQLite-parity notes: the clock is the owner
   * process's (no server now()), and the publication filter is optional — a
   * NULL pass admits every seal and lets the router's own wait/claim
   * refusals classify the ones this host cannot serve.
   * RunStore.listActiveRunIds can NEVER serve this scan: its
   * bridgeExclusion deliberately hides sealed runs from the legacy loop,
   * which is exactly the set adoption exists to find.
   *
   * Adoptable: pending harness runs (never started, or claimed then crashed
   * before any durable effect — inputs reconcile at claim time, F02.4), and
   * running harness runs whose mapping exists but holds no live lease (the
   * previous holder is gone; claimQueuedRun legitimizes the takeover and
   * demotes its unsettled intents). A live lease is somebody's active hold —
   * excluded, and a scan/route race collapses into claimQueuedRun's
   * writer-conflict refusal either way. The scan never starts anything: each
   * id feeds the router, which re-loads every durable fact before any side
   * effect.
   */
  async scanBridgeRecoverableRunIds(
    options: { readonly publicationId?: string; readonly limit?: number } = {}
  ): Promise<string[]> {
    const now = this.now().toISOString();
    const limit = options.limit ?? 100;
    const publication = options.publicationId ?? null;
    const sealFilter =
      publication === null
        ? ''
        : 'AND (r.composition_publication_id IS NULL OR r.composition_publication_id = ?)';
    const result = await this.database.query(
      `WITH clock AS (SELECT ? AS instant)
       SELECT r.id FROM agent_runs r CROSS JOIN clock
       LEFT JOIN resource_run_dispatch_fairness fair
         ON fair.actor = COALESCE(json_extract(r.binding, '$.principal.subject.id'),
                                  json_extract(r.input, '$.principal.subject.id'), r.tenant_id)
       WHERE r.execution_scope IS NULL AND r.execution_kind = 'harness'
         ${sealFilter}
         -- Mirror the PostgreSQL recovery scan: wake after the child finishes,
         -- or on new input/deadline; never block the scheduler inside resume().
         AND NOT EXISTS (
           SELECT 1 FROM agent_call_correlations c JOIN agent_runs child
             ON child.parent_run_id=r.id AND child.tenant_id=r.tenant_id
             AND json_extract(child.binding,'$.graph.fragment.callId')=substr(c.call_id,6)
           WHERE c.run_id=r.id AND c.kind='tool' AND c.receipt IS NULL
           AND c.dispatch_state IN ('in-flight','external-unknown')
             AND json_extract(c.intent,'$.childWait')='session-plan-v1'
             AND json_extract(c.intent,'$.executionPin.capability')='agent.executePlan'
             AND child.status IN ('pending','running')
             AND julianday(c.intent_recorded_at)>julianday(clock.instant,'-120 seconds')
             AND json_extract(r.barrier,'$.active')=0
             AND (json_extract(r.budget,'$.runDeadlineMs') IS NULL OR
               julianday(r.created_at)+json_extract(r.budget,'$.runDeadlineMs')/86400000.0>julianday(clock.instant))
             AND (json_extract(r.input,'$.sessionContext.budgetDeadlineAt') IS NULL OR
               json_extract(r.input,'$.sessionContext.budgetDeadlineAt')>(julianday(clock.instant)-2440587.5)*86400000.0)
             AND NOT EXISTS (SELECT 1 FROM agent_run_inputs i WHERE i.run_id=r.id AND i.created_at>=c.intent_recorded_at)
         )
         AND (
           r.status = 'pending'
           OR (
             r.status = 'running'
             AND EXISTS (SELECT 1 FROM agent_session_mappings m WHERE m.run_id = r.id)
             AND NOT EXISTS (
               SELECT 1 FROM agent_session_mappings live
               WHERE live.run_id = r.id
                 AND live.released_at IS NULL AND live.lease_expires_at > ?
             )
           )
         )
       ORDER BY fair.served_at NULLS FIRST, r.created_at, r.id
       LIMIT ?`,
      publication === null ? [now, now, limit] : [now, publication, now, limit]
    );
    return result.rows.map((row) => (row as { id: string }).id);
  }

  // ---- mapping helpers ----

  private mapExisting(
    row: CorrelationRow,
    callerFence: string,
    expected?: {
      providerOrTool: string;
      kind: string;
      intent?: ToolDispatchIntent;
      modelInput?: ModelDispatchInput;
      continuedFrom?: NativeInputContinuation;
    }
  ): BeginDispatchResult {
    const rowIntent = parseJson<ModelDispatchInput>(row.intent);
    if (
      expected?.continuedFrom &&
      (!validNativeModelEntry(rowIntent) ||
        canonicalIntent(rowIntent!.entry.continuedFrom) !== canonicalIntent(expected.continuedFrom))
    )
      return { state: 'refused', reason: 'native_model_continuation_conflict' };
    if (
      expected &&
      (row.provider_or_tool !== expected.providerOrTool ||
        row.kind !== expected.kind ||
        (expected.intent && canonicalIntent(rowIntent) !== canonicalIntent(expected.intent)) ||
        (expected.modelInput && !sameModelDispatchInput(rowIntent, expected.modelInput)) ||
        (row.kind === 'model' && rowIntent && !expected.modelInput))
    )
      return { state: 'refused', reason: 'dispatch_identity_conflict' };
    const state = row.dispatch_state as DispatchState;
    if (state === 'superseded') return { state: 'refused', reason: 'native_model_superseded' };
    if (state === 'completed')
      return { state: 'completed', receipt: this.toReceipt(parseJson(row.receipt)) };
    if (state === 'refused') return { state: 'refused', reason: 'policy refused this dispatch' };
    if (state === 'external-unknown')
      return { state: 'external-unknown', intentRecordedAt: row.intent_recorded_at };
    // in-flight: only distinguishable from our own fence by identity — a
    // replayed callId under the same live writer is still a duplicate.
    return { state: 'in-flight', holderFence: row.writer_fence ?? callerFence };
  }

  private toReceipt(raw: unknown): DispatchReceipt {
    if (raw === null || typeof raw !== 'object')
      return { outcome: 'external-unknown', reason: 'dispatch_receipt_missing' };
    const value = raw as Partial<DispatchReceipt>;
    if (!['succeeded', 'failed', 'cancelled', 'external-unknown'].includes(value.outcome ?? ''))
      return { outcome: 'external-unknown', reason: 'dispatch_receipt_invalid' };
    return {
      outcome: value.outcome!,
      ...(value.toolResultVersion === 'native-tool-result-v1'
        ? { toolResultVersion: value.toolResultVersion }
        : {}),
      ...(value.result !== undefined ? { result: value.result } : {}),
      ...(value.blocks !== undefined ? { blocks: value.blocks } : {}),
      ...(value.usage !== undefined ? { usage: value.usage } : {}),
      ...(value.reason !== undefined ? { reason: value.reason } : {})
    };
  }

  private toRecord(row: CorrelationRow): CallCorrelationRecord {
    const intent = parseJson<ToolDispatchIntent | ModelDispatchInput>(row.intent);
    return {
      runId: row.run_id,
      callId: row.call_id,
      attemptId: row.attempt_id,
      ...(row.runtime_call_id !== null ? { runtimeCallId: row.runtime_call_id } : {}),
      providerOrTool: row.provider_or_tool,
      ...(intent && row.kind === 'tool' ? { intent: intent as ToolDispatchIntent } : {}),
      ...(intent && row.kind === 'model' ? { modelInput: intent as ModelDispatchInput } : {}),
      kind: row.kind === 'tool' ? 'tool' : 'model',
      dispatchState: row.dispatch_state as DispatchState,
      ...(row.writer_fence !== null ? { writerFence: row.writer_fence } : {}),
      intentRecordedAt: row.intent_recorded_at,
      ...(row.receipt_recorded_at !== null ? { receiptRecordedAt: row.receipt_recorded_at } : {}),
      ...(row.receipt !== null && row.receipt !== undefined
        ? { receipt: this.toReceipt(parseJson(row.receipt)) }
        : {})
    };
  }

  /** Map one input row to the recordRunInput result shape (replay branch). */
  private toInputResult(row: RunInputRow, created: boolean): RunInputResult {
    const processedAt = row.processed_event_seq !== null ? row.processed_at : null;
    return {
      created,
      inputSeq: Number(row.input_seq),
      role: row.role,
      content: row.content,
      ...(row.delivery_boundary === 'tool' ? { deliveryBoundary: 'tool' as const } : {}),
      ...(row.session_event_seq !== null ? { sessionEventSeq: Number(row.session_event_seq) } : {}),
      ...(processedAt !== null ? { processedAt } : {}),
      ...((row.legacy_processed_at != null ||
        (row.delivered_at !== null && row.session_event_seq === null)) &&
      row.processed_event_seq === null
        ? { recoveryRequired: true }
        : {})
    };
  }

  /**
   * Envelope validation before any accept write (P05): the event must be a
   * `user/message` at exactly `expectedSessionEventCount` whose user source
   * carries THIS input's durable inputId. A malformed envelope is a caller
   * bug (not an operational refusal), so it fails as a plain invariant error.
   */
  private expectUserMessageEvent(input: AcceptRunInputInput): AcceptRunInputInput['event'] {
    const event = input.event as {
      type?: string;
      seq?: number;
      data?: { source?: { kind?: string; inputId?: string } };
    };
    if (
      event.type !== 'user/message' ||
      event.seq !== input.expectedSessionEventCount ||
      event.data?.source?.kind !== 'user' ||
      event.data.source.inputId !== input.inputId
    ) {
      throw new Error(
        `accept input ${input.inputId} on run ${input.runId}: event envelope must be user/message` +
          ` at seq ${String(input.expectedSessionEventCount)} carrying this inputId`
      );
    }
    return input.event;
  }
}

/** JSON key order is not invocation identity. */
function canonicalIntent(value: unknown): string {
  const normalize = (entry: unknown): unknown =>
    Array.isArray(entry)
      ? entry.map(normalize)
      : entry && typeof entry === 'object'
        ? Object.fromEntries(
            Object.entries(entry)
              .sort(([a], [b]) => a.localeCompare(b))
              .map(([key, nested]) => [key, normalize(nested)])
          )
        : entry;
  return JSON.stringify(normalize(value)) ?? '';
}
