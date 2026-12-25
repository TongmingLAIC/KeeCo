import {
  executionValueDigest,
  prepareBusinessOperation,
  claimBusinessOperation,
  settleBusinessOperation,
  listPendingOperations,
  resolvePendingOperation,
  type BusinessDisposition,
  isBindingIntact,
  readNativeFinalization,
  recordCallResources,
  runDeadlineExceeded,
  validNativeReferenceRevision,
  type ExecutionBinding,
  type ResourceUses,
  type RunRecord
} from '@keeco/agent-runtime';
import {
  isStorageResultLimit,
  ownsExecution,
  StorageEngineError,
  type EngineValue,
  type StorageEngine,
  type StorageTransaction
} from '@keeco/storage/driver';
import {
  AcceptRunInputRefusalError,
  LateWriteError,
  RunInputConflictError,
  mintWriterFence,
  foldInputProcessing,
  nativeModelBoundary,
  decisionRequestDigest,
  GOAL_COMPLETION_DECISION,
  TOOL_EXECUTION_DECISION,
  toolReviewEventSeq,
  toolReviewModelRequest,
  sealModelDispatchInput,
  validModelDispatchInput,
  sameModelDispatchInput,
  cancelledFinishReceipt,
  cancelledStreamedReadReceipt,
  HOST_INTERRUPTED,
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
import type { SessionEvent } from '@keeco/harness/runtime/session';
import { loadModelInputs, storeModelInput } from '@keeco/agent-runtime';
import { unknownSideEffectFailure } from './unknown-effect.js';

/**
 * The run ledger the agent bridge persists through.
 *
 * - An intent lands in `agent_call_correlations` before its external
 *   dispatch, `in-flight` under a live writer; a receipt completes it, and a
 *   dead holder's unsettled intents become `external-unknown`. Recovery
 *   consumes recorded receipts instead of calling a provider again.
 * - Writer ownership is a fenced lease in `agent_session_mappings`: a live
 *   foreign fence refuses a claim, an absent, released or expired lease
 *   adopts a fresh fence, and every receipt verifies the fence again.
 * - Run inputs are recorded, accepted into the session log in the same
 *   transaction as their acceptance receipt, and acknowledged under the
 *   writer's fence.
 *
 * Every writer of a run holds the run's coordinate key and then the run row,
 * which it writes first; readers of a writer mapping hold that row against a
 * takeover. Accepting an input holds the input row, the mapping and then the
 * session log, in that order.
 */

/** The coordinate key of one run, shared with every writer of that run on every host. */
export const runLedgerKey = (runId: string): string => `agent-run:${runId}`;

/**
 * A settlement verdict. `blocked` names why a running run did not
 * settle: an unsettled dispatch makes the terminal state unknowable,
 * `writer-lost` means the settling holder's fence no longer owns the run,
 * and `run-not-running` means the run is already terminal, so the holder
 * converges and releases instead of retrying.
 */
export interface BridgeRunSettlement {
  readonly settled: boolean;
  readonly outcome: 'succeeded' | 'failed';
  readonly blocked?:
    'in-flight' | 'external-unknown' | 'writer-lost' | 'run-not-running' | 'input-pending';
}

/**
 * The session log, which the host's session persistence owns. Every step
 * runs in the caller's transaction.
 */
export interface RunSessionLog {
  /** The key the host's session writers append under, which accepting an input holds as well. */
  readonly appendKey?: (runtimeSessionId: string) => string;
  /** Holds the log against other appends until the transaction ends; its event count, or undefined without a log. */
  hold(tx: StorageTransaction, runtimeSessionId: string): Promise<number | undefined>;
  event(
    tx: StorageTransaction,
    runtimeSessionId: string,
    seq: number
  ): Promise<SessionEvent | undefined>;
  /** The events from `from` to the end of the log, in sequence order. */
  events(tx: StorageTransaction, runtimeSessionId: string, from: number): Promise<SessionEvent[]>;
  /** Appends `event` at `seq` and counts it; false, writing nothing, when the slot is taken. */
  append(
    tx: StorageTransaction,
    runtimeSessionId: string,
    seq: number,
    event: unknown
  ): Promise<boolean>;
}

export type RunAuthorizationVerdict = { ok: true } | { ok: false; reason: string; message: string };

/** Whether a run may still dispatch, decided by the host's session authority inside the caller's transaction. */
export type RunAuthorization = (
  tx: StorageTransaction,
  runId: string
) => Promise<RunAuthorizationVerdict>;

export interface SqlRunLedgerOptions {
  readonly sessionLog: RunSessionLog;
  readonly authorize: RunAuthorization;
  /**
   * Whether a writer whose lease has expired is refused even while no one
   * else has claimed its mapping. A host whose clock may stop with the
   * machine fences by ownership alone.
   */
  readonly expiredLeaseRefuses: boolean;
  /** The host's resource owners join `commitResourceResult` on this engine. */
  readonly canCommitResource?: (capability: string) => boolean;
  /** Kept in `agent_call_resources` with every tool receipt this ledger records. */
  readonly resourceUses?: ResourceUses | undefined;
  /** Writer lease window; keep the default unless a role needs longer. */
  readonly leaseMs?: number;
  /** The clock of leases and timestamps; the database clock when absent. */
  readonly now?: () => Date;
  /** Runs once before the first dispatch, for schema the host applies lazily. */
  readonly prepare?: () => Promise<void>;
  /** The host's schema has `agent_model_input_parts`; new model inputs share their parts. */
  readonly modelInputParts?: boolean;
}

type Row = Record<string, EngineValue>;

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
  readonly receipt: unknown;
  readonly intent: ToolDispatchIntent | ModelDispatchInput | null;
  readonly intentProof?: string;
  /** The model intent as the row holds it, for updates that leave its request alone. */
  readonly stored?: ModelDispatchInput;
}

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

interface RunSnapshot {
  readonly status: string;
  readonly budget: RunRecord['budget'];
  readonly usage: RunRecord['usage'];
  readonly inheritedDeadline: number | null;
  readonly barrier: RunRecord['barrier'];
  readonly bindingDigest: string | null;
  readonly created_at: string;
  readonly lease_generation: number;
  readonly composition_publication_id: string | null;
}

const INHERITED_DEADLINE = `CAST(input -> 'sessionContext' -> 'budgetDeadlineAt' AS TEXT) AS inherited_deadline`;
const RUN_EVIDENCE = {
  dispatch: INHERITED_DEADLINE,
  verify: `${INHERITED_DEADLINE}, closure_digest`,
  // A claim preserves the legacy JSON text comparison. Model proof requires a string.
  claim: `CAST(binding -> 'closureDigest' AS TEXT) AS claim_digest`
};

const RECEIPT_COLUMNS = `run_id, call_id, attempt_id, runtime_call_id, provider_or_tool, kind,
  dispatch_state, writer_fence, intent_recorded_at, receipt_recorded_at, receipt`;
const CORRELATION_COLUMNS = `${RECEIPT_COLUMNS}, intent`;
const PROGRESS_COLUMNS = `${RECEIPT_COLUMNS},
  CASE WHEN kind = 'tool' THEN intent END AS intent,
  CASE WHEN kind = 'model' THEN request_purpose END AS request_purpose`;

const INPUT_COLUMNS = `input_id, input_seq, role, content, delivery_boundary, session_event_seq,
  accepted_at, processed_at, processed_event_seq, legacy_processed_at, delivered_at, created_at`;

const json = (value: unknown): string => JSON.stringify(value);
const parse = <T>(value: EngineValue | undefined): T | null =>
  value === null || value === undefined ? null : (JSON.parse(String(value)) as T);
const text = (value: EngineValue | undefined): string | null =>
  value === null || value === undefined ? null : String(value);
const integer = (value: EngineValue | undefined): number | null =>
  value === null || value === undefined ? null : Number(value);

function correlation(row: Row): CorrelationRow {
  return {
    run_id: String(row['run_id']),
    call_id: String(row['call_id']),
    attempt_id: String(row['attempt_id']),
    runtime_call_id: text(row['runtime_call_id']),
    provider_or_tool: String(row['provider_or_tool']),
    kind: String(row['kind']),
    dispatch_state: String(row['dispatch_state']),
    writer_fence: text(row['writer_fence']),
    intent_recorded_at: String(row['intent_recorded_at']),
    receipt_recorded_at: text(row['receipt_recorded_at']),
    receipt: parse(row['receipt']),
    intent: parse(row['intent'])
  };
}

function runInput(row: Row): RunInputRow {
  return {
    input_id: String(row['input_id']),
    input_seq: Number(row['input_seq']),
    role: String(row['role']),
    content: String(row['content']),
    delivery_boundary: text(row['delivery_boundary']),
    session_event_seq: integer(row['session_event_seq']),
    accepted_at: text(row['accepted_at']),
    processed_at: text(row['processed_at']),
    processed_event_seq: integer(row['processed_event_seq']),
    legacy_processed_at: text(row['legacy_processed_at']),
    delivered_at: text(row['delivered_at']),
    created_at: String(row['created_at'])
  };
}

/** A JSON value as PostgreSQL's `->>` and SQLite's `json_extract` compare it. */
const jsonText = (value: unknown): string | null =>
  value === null || value === undefined
    ? null
    : typeof value === 'string'
      ? value
      : JSON.stringify(value);

const field = (value: unknown, ...path: string[]): unknown => {
  let current = value;
  for (const key of path) {
    if (current === null || typeof current !== 'object') return undefined;
    current = (current as Record<string, unknown>)[key];
  }
  return current;
};

/** Undoes a transaction whose work decided to refuse, and resolves the refusal. */
class Refusal<T> {
  constructor(readonly value: T) {}
}

const deadlineOf = (run: RunSnapshot) => ({
  budget: { ...run.budget, runDeadlineMs: run.budget.runDeadlineMs ?? null },
  input: { sessionContext: { budgetDeadlineAt: run.inheritedDeadline } },
  createdAt: new Date(run.created_at)
});

export class SqlRunLedger implements RunLedgerPort {
  readonly modelInputProtocol = 'native-model-input-v1' as const;
  readonly modelEntryProtocol = 'native-model-entry-v1' as const;
  readonly toolReceiptRecoveryProtocol = 'native-tool-receipt-v1' as const;
  readonly toolBatchRecoveryProtocol = 'native-tool-batch-v1' as const;
  readonly modelInputContinuationProtocol = 'native-input-continuation-v1' as const;
  readonly resourceCommitProtocol?: 'pg-atomic-v1';
  private readonly canCommitResource?: (capability: string) => boolean;
  private readonly resourceUses: ResourceUses | undefined;
  readonly commitResourceResult?: (
    record: CallCorrelationRecord & { readonly writerFence: string },
    execute: () => Promise<DispatchReceipt>
  ) => Promise<DispatchReceipt>;
  private readonly leaseMs: number;
  private readonly sessionLog: RunSessionLog;
  private readonly authorize: RunAuthorization;
  private readonly expiredLeaseRefuses: boolean;
  private readonly clock: (() => Date) | undefined;
  private readonly prepare: (() => Promise<void>) | undefined;
  private prepared: Promise<void> | undefined;
  private readonly modelInputParts: boolean;
  private readonly intentProofs = new WeakMap<
    ModelDispatchInput['request'],
    { digest: string; envelope: string }
  >();

  constructor(
    private readonly engine: StorageEngine,
    options: SqlRunLedgerOptions
  ) {
    this.leaseMs = options.leaseMs ?? 30_000;
    this.sessionLog = options.sessionLog;
    this.authorize = options.authorize;
    this.expiredLeaseRefuses = options.expiredLeaseRefuses;
    this.clock = options.now;
    this.prepare = options.prepare;
    this.modelInputParts = options.modelInputParts === true;
    this.resourceUses = options.resourceUses;
    if (options.canCommitResource) {
      this.canCommitResource = options.canCommitResource;
      this.resourceCommitProtocol = 'pg-atomic-v1';
      this.commitResourceResult = (record, execute) => this.resourceResult(record, execute);
    }
  }

  // ---- shared steps ----

  private prepareRequestColumns() {
    return (this.prepared ??= this.prepare?.().catch((error: unknown) => {
      this.prepared = undefined;
      throw error;
    }));
  }

  private async storedInput(
    tx: StorageTransaction,
    runId: string,
    input: ModelDispatchInput
  ): Promise<object> {
    return this.modelInputParts ? storeModelInput(tx, runId, input) : input;
  }

  /** The ledger clock: the host's when it supplies one, else the database's. */
  private async now(on: Pick<StorageTransaction, 'now'>): Promise<Date> {
    return this.clock ? this.clock() : new Date(await on.now());
  }

  /** Run deadlines are judged on the host clock. */
  private hostNow(): Date {
    return this.clock ? this.clock() : new Date();
  }

  private exclusive<T>(runId: string, work: (tx: StorageTransaction) => Promise<T>): Promise<T> {
    return this.engine.coordinate(runLedgerKey(runId), async () => {
      try {
        return await this.engine.transact(work);
      } catch (error) {
        if (error instanceof Refusal) return error.value as T;
        throw error;
      }
    });
  }

  private owns(column: string) {
    return ownsExecution(this.engine, column);
  }

  prepareOperation(input: Parameters<NonNullable<RunLedgerPort['prepareOperation']>>[0]) {
    const { ownership, ...operation } = input;
    return this.exclusive(ownership.runId, async (tx) => {
      await this.assertLiveHold(tx, ownership);
      return prepareBusinessOperation(tx, {
        ...operation,
        runId: ownership.runId,
        source: 'native'
      });
    });
  }

  listPendingOperations(sessionId: string, accountId: string) {
    return this.engine.transact((tx) => listPendingOperations(tx, sessionId, accountId));
  }

  listOperationReviews(sessionId: string, accountId: string) {
    return this.engine.transact(async (tx) => {
      const reviewed = (
        await tx.query(
          `SELECT b.run_id,b.call_id,b.state FROM agent_business_operations b
        JOIN agent_runs r ON r.id=b.run_id WHERE r.session_id=? AND b.actor_id=?
          AND b.evidence IS NOT NULL AND b.state IN ('applied','not-applied','released')`,
          [sessionId, accountId]
        )
      ).rows.map((row) => ({
        runId: String(row['run_id']),
        callId: String(row['call_id']),
        state: row['state'] as 'applied' | 'not-applied' | 'released'
      }));
      return { operations: await listPendingOperations(tx, sessionId, accountId), reviewed };
    });
  }

  resolvePendingOperation(sessionId: string, accountId: string, input: BusinessDisposition) {
    return this.engine.transact((tx) => resolvePendingOperation(tx, sessionId, accountId, input));
  }

  private async pendingExternalRequest(
    tx: StorageTransaction,
    runId: string,
    intent: ToolDispatchIntent
  ): Promise<boolean> {
    const pin = intent.executionPin;
    if (!pin) return false;
    const owned = this.owns('r.execution_scope');
    // Filter out other principals before reading any arguments. The sealed target is checked below.
    const owner = (alias: 'target' | 'r') =>
      `COALESCE(CAST(${alias}.input -> 'principal' -> 'accountAuthentication' -> 'accountId' AS TEXT),
                CAST(${alias}.input -> 'enterpriseMembership' -> 'accountId' AS TEXT),
                CAST(${alias}.input -> 'principal' -> 'localOwnerAuthentication' -> 'ownerId' AS TEXT))`;
    const candidates = await tx.query(
      `SELECT c.run_id, c.intent
         FROM agent_call_correlations c
         JOIN agent_runs r ON r.id = c.run_id
         JOIN agent_runs target ON target.id = ?
          AND target.tenant_id = r.tenant_id AND target.workspace_id = r.workspace_id
        WHERE c.kind = 'tool' AND c.dispatch_state IN ('in-flight', 'external-unknown')
          AND NOT EXISTS (SELECT 1 FROM agent_business_operations b WHERE b.run_id=c.run_id AND b.call_id=c.call_id AND b.source='native')
          AND c.pin_capability = ? AND c.run_id <> target.id AND ${owned.sql}
          AND ${owner('target')} = ${owner('r')}`,
      [runId, pin.capability, ...owned.params]
    );
    let target: string | undefined;
    for (const row of candidates.rows) {
      const prior = parse<ToolDispatchIntent>(row['intent']);
      if (
        !prior ||
        prior.notDispatched ||
        prior.withinWorkspace ||
        prior.sideEffect !== 'external-unknown' ||
        prior.executionPin?.operation !== pin.operation ||
        !sameRequestArguments(prior, intent)
      )
        continue;
      target ??= await externalTarget(tx, runId, pin);
      if (!target) return false;
      if (target === (await externalTarget(tx, String(row['run_id']), pin))) return true;
    }
    return false;
  }

  /** Writes the run row first so that it is held until the transaction ends; false when there is none. */
  private async holdRun(tx: StorageTransaction, runId: string, owned: boolean): Promise<boolean> {
    const scope = this.owns('execution_scope');
    const { changes } = await tx.query(
      `UPDATE agent_runs SET status = status WHERE id = ?${owned ? ` AND ${scope.sql}` : ''}`,
      [runId, ...(owned ? scope.params : [])]
    );
    return changes === 1;
  }

  private async readRun(
    on: Pick<StorageTransaction, 'query'>,
    runId: string,
    purpose: keyof typeof RUN_EVIDENCE = 'dispatch'
  ): Promise<RunSnapshot | null> {
    const scope = this.owns('execution_scope');
    const row = (
      await on.query(
        `SELECT status, budget, usage, barrier, created_at, lease_generation,
                composition_publication_id, ${RUN_EVIDENCE[purpose]}
           FROM agent_runs WHERE id = ? AND ${scope.sql}`,
        [runId, ...scope.params],
        'ledger.readRun'
      )
    ).rows[0];
    if (!row) return null;
    return {
      status: String(row['status']),
      budget: parse<RunRecord['budget']>(row['budget']) ?? ({} as RunRecord['budget']),
      usage: parse<RunRecord['usage']>(row['usage']) ?? ({} as RunRecord['usage']),
      inheritedDeadline: parse<number>(row['inherited_deadline']),
      barrier: parse<RunRecord['barrier']>(row['barrier']) as RunRecord['barrier'],
      bindingDigest:
        purpose === 'claim' ? jsonText(parse(row['claim_digest'])) : text(row['closure_digest']),
      created_at: String(row['created_at']),
      lease_generation: Number(row['lease_generation']),
      composition_publication_id: text(row['composition_publication_id'])
    };
  }

  private async readCorrelation(
    on: Pick<StorageTransaction, 'query'>,
    runId: string,
    callId: string,
    verification?: { previousRequest: ModelDispatchInput['request'] | undefined }
  ): Promise<CorrelationRow | null> {
    // The model digest omits transport IDs. Only equality of the entire stored
    // intent, including entry and IDs, permits reuse under the current fence.
    const proof = verification && this.engine.textSha256?.('intent');
    const request = verification?.previousRequest;
    const prior = proof && request ? this.intentProofs.get(request) : undefined;
    const columns = prior
      ? `${RECEIPT_COLUMNS}, intent IS NULL AS missing, CASE WHEN ${proof} = ? THEN NULL ELSE intent END AS intent`
      : proof
        ? `${CORRELATION_COLUMNS}, ${proof} AS intent_proof`
        : CORRELATION_COLUMNS;
    const row = (
      await on.query(
        `SELECT ${columns} FROM agent_call_correlations WHERE run_id = ? AND call_id = ?`,
        prior ? [prior.digest, runId, callId] : [runId, callId],
        'ledger.readCorrelation'
      )
    ).rows[0];
    if (!row) return null;
    const current = correlation(row);
    if (prior && row['intent'] === null && row['missing'] === 0)
      return { ...current, intent: { ...JSON.parse(prior.envelope), request } };
    const digest = row['intent_proof'];
    const proven = typeof digest === 'string' ? { ...current, intentProof: digest } : current;
    if (current.kind !== 'model' || !current.intent) return proven;
    const [intent] = await loadModelInputs(on, runId, [current.intent]);
    return { ...proven, intent: intent!, stored: current.intent as ModelDispatchInput };
  }

  private leaseLive(leaseExpiresAt: string | null, now: Date): boolean {
    return leaseExpiresAt !== null && Date.parse(leaseExpiresAt) > now.getTime();
  }

  /**
   * Holds the writer mapping against a takeover until the transaction ends
   * and reads it; undefined when there is none.
   */
  private async holdMapping(
    tx: StorageTransaction,
    where: 'session' | 'fence',
    runId: string,
    key: string
  ): Promise<Row | undefined> {
    try {
      const [held] = await tx.guard([
        {
          sql: `SELECT tenant_id, writer_fence, released_at, lease_expires_at FROM agent_session_mappings
                 WHERE run_id = ? AND ${where === 'session' ? 'runtime_session_id' : 'writer_fence'} = ?`,
          params: [runId, key],
          expectRows: 1
        }
      ]);
      return held?.rows[0];
    } catch (error) {
      if (error instanceof StorageEngineError && error.code === 'engine_expectation_failed')
        return undefined;
      throw error;
    }
  }

  /** The mapping must be held by this fence with an unreleased (and, where leases refuse, live) lease. */
  private async assertLiveHold(
    tx: StorageTransaction,
    ownership: Pick<SessionOwnershipRecord, 'runId' | 'runtimeSessionId' | 'writerFence'>
  ): Promise<void> {
    const row = await this.holdMapping(tx, 'session', ownership.runId, ownership.runtimeSessionId);
    if (!row)
      throw new LateWriteError({
        runId: ownership.runId,
        expectedFence: ownership.writerFence,
        cause: 'row-missing'
      });
    if (row['writer_fence'] !== ownership.writerFence)
      throw new LateWriteError({
        runId: ownership.runId,
        expectedFence: ownership.writerFence,
        currentFence: String(row['writer_fence']),
        cause: 'fence-mismatch'
      });
    if (row['released_at'] !== null)
      throw new LateWriteError({
        runId: ownership.runId,
        expectedFence: ownership.writerFence,
        cause: 'released'
      });
    if (
      this.expiredLeaseRefuses &&
      !this.leaseLive(text(row['lease_expires_at']), await this.now(tx))
    )
      throw new LateWriteError({
        runId: ownership.runId,
        expectedFence: ownership.writerFence,
        cause: 'lease-expired'
      });
  }

  private async modelBoundaryExists(
    tx: StorageTransaction,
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
    const event = await this.sessionLog.event(tx, ownership.runtimeSessionId, boundary.seq);
    if (!event) return false;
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
    tx: StorageTransaction,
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
      callId !== `dsh:${sessionId}:review:${seq}` ||
      !(await this.toolInputCurrent(tx, ownership.runId, seq))
    )
      return null;
    const [event, ...later] = await this.sessionLog.events(tx, sessionId, seq);
    if (!event || event.type !== 'decision/requested' || event.seq !== seq) return null;
    const id = jsonText(field(event, 'data', 'id'));
    if (
      later.some(
        (settled) =>
          settled.type === 'decision/resolved' && jsonText(field(settled, 'data', 'id')) === id
      )
    )
      return null;
    const { request, binding, providerKind, digest } = event.data;
    const state = request.state;
    if (
      (request.point !== TOOL_EXECUTION_DECISION && request.point !== GOAL_COMPLETION_DECISION) ||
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
      (request.point === GOAL_COMPLETION_DECISION
        ? !('runId' in state.invocation) ||
          state.invocation.runId !== ownership.runId ||
          request.occurrence.replace(/^delivery:/, 'finish:') !==
            `finish:${ownership.runId}:${state.invocation.callId}`
        : !('approvalRevision' in state.invocation) ||
          request.occurrence !==
            `tool:${state.invocation.callId}:${state.invocation.approvalRevision}:${state.invocation.authorityDigest}`) ||
      !Array.isArray(state.evidence) ||
      canonicalIntent(input.request) !==
        canonicalIntent(
          toolReviewModelRequest(provider, model, sessionId, seq, state, request.point)
        )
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

  // ---- model dispatch ----

  /** Read-only proof from the native writer/correlation authority; never consults legacy calls. */
  async readModelDispatch(
    ownership: SessionOwnershipRecord,
    callId: string,
    previousRequest?: ModelDispatchInput['request']
  ): Promise<{
    generation: number;
    bindingDigest: string;
    correlation: CallCorrelationRecord;
    reviewEvidence?: { seq: number; messages: readonly unknown[] };
  } | null> {
    return this.engine.coordinate(runLedgerKey(ownership.runId), () =>
      this.engine.transact(async (tx) => {
        try {
          await this.assertLiveHold(tx, ownership);
        } catch (error) {
          if (error instanceof LateWriteError) return null;
          throw error;
        }
        const run = await this.readRun(tx, ownership.runId, 'verify');
        const row = await this.readCorrelation(tx, ownership.runId, callId, { previousRequest });
        const recorded = row?.intent as ModelDispatchInput | null | undefined;
        const bindingDigest = run?.bindingDigest;
        if (
          !run ||
          run.status !== 'running' ||
          field(run.barrier, 'active') ||
          typeof bindingDigest !== 'string' ||
          !(await this.authorize(tx, ownership.runId)).ok ||
          runDeadlineExceeded(deadlineOf(run), this.hostNow()) ||
          !row ||
          row.kind !== 'model' ||
          row.dispatch_state !== 'in-flight' ||
          row.receipt_recorded_at ||
          row.writer_fence !== ownership.writerFence ||
          !recorded ||
          recorded.version !== 'native-model-input-v1'
        )
          return null;
        // Re-read the row and its entry under the live fence. Only the exact
        // request payload can share a seal with an earlier check in this validation.
        let input: ModelDispatchInput;
        try {
          const sealed = sealModelDispatchInput(recorded.request, previousRequest);
          if (sealed.requestDigest !== recorded.requestDigest) return null;
          input = { ...recorded, request: sealed.request };
        } catch {
          return null;
        }
        const review = input.request.purpose === 'tool-review';
        const reviewEvidence = review
          ? await this.toolReviewEvidence(tx, ownership, callId, input)
          : null;
        if (
          review
            ? !reviewEvidence
            : !validNativeModelEntry(input) ||
              !(await this.modelBoundaryExists(tx, ownership, callId, input))
        )
          return null;
        await this.assertLiveHold(tx, ownership);
        if (row.intentProof && !input.entry?.revisions?.length) {
          // Never retain a revision history or a mutable entry returned to a caller.
          const { request, ...rest } = input;
          const envelope = json(rest);
          if (envelope.length <= 4096)
            this.intentProofs.set(request, { digest: row.intentProof, envelope });
        }
        return {
          generation: run.lease_generation,
          bindingDigest,
          correlation: this.toRecord({ ...row, intent: input }),
          ...(reviewEvidence ? { reviewEvidence } : {})
        };
      })
    );
  }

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
    if (this.prepare) await this.prepareRequestColumns();
    const { ownership } = input;
    return this.exclusive(ownership.runId, async (tx) => {
      const run = (await this.holdRun(tx, ownership.runId, true))
        ? await this.readRun(tx, ownership.runId)
        : null;
      await this.assertLiveHold(tx, ownership);
      const authorization =
        run?.status === 'running' && (await this.authorize(tx, ownership.runId));
      const row = await this.readCorrelation(tx, ownership.runId, input.callId);
      const intent = row?.intent as ModelDispatchInput | null | undefined;
      if (
        !run ||
        !authorization ||
        !authorization.ok ||
        runDeadlineExceeded(deadlineOf(run), this.hostNow()) ||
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
        !(await this.modelBoundaryExists(tx, ownership, input.callId, input.modelInput))
      )
        return false;
      const { entry, ...previous } = intent;
      const revised: ModelDispatchInput = {
        ...input.modelInput,
        entry: {
          ...entry,
          revisions: [...(entry.revisions ?? []), { sourceId: input.sourceId, input: previous }]
        }
      };
      await this.assertLiveHold(tx, ownership);
      await tx.query(
        'UPDATE agent_call_correlations SET intent = ? WHERE run_id = ? AND call_id = ?',
        [json(await this.storedInput(tx, ownership.runId, revised)), ownership.runId, input.callId],
        'ledger.replacePrepared'
      );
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
    return this.exclusive(ownership.runId, async (tx) => {
      const run = (await this.holdRun(tx, ownership.runId, true))
        ? await this.readRun(tx, ownership.runId)
        : null;
      await this.assertLiveHold(tx, ownership);
      const authorization =
        run?.status === 'running' && (await this.authorize(tx, ownership.runId));
      const row = await this.readCorrelation(tx, ownership.runId, input.callId);
      const intent = row?.intent as ModelDispatchInput | null | undefined;
      if (
        !run ||
        !authorization ||
        !authorization.ok ||
        runDeadlineExceeded(deadlineOf(run), this.hostNow()) ||
        !row ||
        row.kind !== 'model' ||
        row.dispatch_state !== 'in-flight' ||
        row.receipt_recorded_at ||
        row.writer_fence !== ownership.writerFence ||
        row.attempt_id !== input.attemptId ||
        !validNativeModelEntry(intent) ||
        intent.entry.phase !== 'prepared' ||
        intent.requestDigest !== input.requestDigest ||
        !(await this.modelBoundaryExists(tx, ownership, input.callId, intent))
      )
        return false;
      const entered = { ...row.stored, entry: { ...row.stored!.entry, phase: 'entered' } };
      await tx.query(
        'UPDATE agent_call_correlations SET intent = ? WHERE run_id = ? AND call_id = ?',
        [json(entered), ownership.runId, input.callId],
        'ledger.enterModel'
      );
      return true;
    });
  }

  private async toolInputCurrent(tx: StorageTransaction, runId: string, seq: number) {
    if (!Number.isSafeInteger(seq) || seq < 0) throw new Error('invalid_tool_input_boundary');
    const current = await tx.query(
      `SELECT 1 FROM agent_runs r WHERE r.id = ? AND r.status = 'running' AND NOT EXISTS (
         SELECT 1 FROM agent_run_inputs WHERE run_id = r.id AND delivery_boundary = 'tool'
           AND (session_event_seq IS NULL OR session_event_seq > ?)
       )`,
      [runId, seq]
    );
    return current.rows.length > 0;
  }

  // ---- dispatch begin ----

  private atomicResourceIntent(intent: CorrelationRow['intent'] | undefined): boolean {
    return !!(
      intent &&
      'resourceCommit' in intent &&
      intent.resourceCommit === 'pg-atomic-v1' &&
      !intent.notDispatched &&
      /^sha256:[a-f0-9]{64}$/.test(intent.schemaDigest) &&
      intent.executionPin?.capability &&
      this.canCommitResource?.(intent.executionPin.capability)
    );
  }

  async beginDispatch(input: {
    readonly ownership: SessionOwnershipRecord;
    readonly callId: string;
    readonly attemptId: string;
    readonly providerOrTool: string;
    readonly toolProposalSeq?: number;
    readonly kind: 'model' | 'tool';
    readonly intent?: ToolDispatchIntent;
    readonly replayOnly?: boolean;
    readonly reviewedResourceInputIds?: readonly string[];
    readonly modelInput?: ModelDispatchInput;
    readonly deferModelEntry?: boolean;
    readonly continuedFrom?: NativeInputContinuation;
  }): Promise<BeginDispatchResult> {
    if (
      input.intent?.resourceCommit &&
      (input.kind !== 'tool' || !this.atomicResourceIntent(input.intent))
    )
      return { state: 'refused', reason: 'dispatch_resource_protocol_invalid' };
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
    if (input.intent) input = { ...input, intent: structuredClone(input.intent) };
    if (input.reviewedResourceInputIds)
      input = { ...input, reviewedResourceInputIds: [...input.reviewedResourceInputIds] };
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
    if (this.prepare) await this.prepareRequestColumns();
    const { ownership } = input;
    const external =
      input.kind === 'tool' &&
      (input.intent?.sideEffect === 'external-unknown' || !!input.intent?.businessOperation) &&
      !input.intent.withinWorkspace &&
      !input.intent.notDispatched &&
      !input.replayOnly
        ? input.intent
        : undefined;
    return this.exclusive(ownership.runId, async (tx): Promise<BeginDispatchResult> => {
      // The run row before the writer mapping, as a claim takes them. It
      // serializes child reservations and every fresh native dispatch.
      const run = (await this.holdRun(tx, ownership.runId, true))
        ? await this.readRun(tx, ownership.runId)
        : null;
      await this.assertLiveHold(tx, ownership);
      if (run?.status !== 'running') {
        const replay = await this.readCorrelation(tx, ownership.runId, input.callId);
        if (replay) return this.mapExisting(replay, ownership.writerFence, input);
        return { state: 'refused', reason: 'run-not-running' };
      }
      const authorization = await this.authorize(tx, ownership.runId);
      if (!authorization.ok) {
        // A completed effect stays replayable even after a grant is revoked.
        const existing = await this.readCorrelation(tx, ownership.runId, input.callId);
        if (existing) {
          const observed = this.mapExisting(existing, ownership.writerFence, input);
          if (!(
            input.reviewedResourceInputIds &&
            (this.atomicResourceIntent(existing.intent) ||
              isSessionPlanWaitIntent(existing.intent)) &&
            (observed.state === 'in-flight' || observed.state === 'external-unknown')
          ))
            return observed;
        }
        return { state: 'refused', reason: authorization.reason };
      }
      // Replays retain the exact effect without consuming budget twice.
      const row = await this.readCorrelation(tx, ownership.runId, input.callId);
      if (row) {
        if (input.replayOnly) return this.mapExisting(row, ownership.writerFence, input);
        const atomic = this.atomicResourceIntent(row.intent);
        if (
          row.kind === 'tool' &&
          (atomic || isSessionPlanWaitIntent(row.intent)) &&
          row.writer_fence !== null &&
          row.writer_fence !== ownership.writerFence &&
          ['external-unknown', 'in-flight'].includes(row.dispatch_state) &&
          row.receipt === null &&
          row.receipt_recorded_at === null
        ) {
          // A missing result proves rollback only for a resource whose owner enforced
          // this commit protocol. Keep the logical attempt and its original budget charge.
          if (
            row.attempt_id !== input.attemptId ||
            row.provider_or_tool !== input.providerOrTool ||
            input.kind !== 'tool' ||
            canonicalIntent(row.intent) !== canonicalIntent(input.intent)
          )
            return { state: 'refused', reason: 'dispatch_identity_conflict' };
          if (input.reviewedResourceInputIds === undefined)
            return {
              state: 'refused',
              reason: atomic
                ? 'dispatch_resource_recovery_required'
                : 'dispatch_child_wait_recovery_required'
            };
          const now = await this.now(tx);
          if (run.barrier?.active !== false || runDeadlineExceeded(deadlineOf(run), now))
            return {
              state: 'refused',
              reason: run.barrier?.active !== false ? 'run-not-running' : 'budget_exhausted'
            };
          const reviewed = input.reviewedResourceInputIds;
          const pending = await tx.query(
            `SELECT 1 FROM agent_run_inputs WHERE run_id = ?
               AND (processed_at IS NULL OR processed_event_seq IS NULL)
               AND (session_event_seq IS NULL OR accepted_at IS NULL OR legacy_processed_at IS NOT NULL
                 OR ${reviewed.length ? `input_id NOT IN (${reviewed.map(() => '?').join(', ')})` : '1 = 1'})
             LIMIT 1`,
            [ownership.runId, ...reviewed]
          );
          const hold = await this.holdMapping(
            tx,
            'session',
            ownership.runId,
            ownership.runtimeSessionId
          );
          if (pending.rows.length || !this.leaseLive(text(hold?.['lease_expires_at']), now))
            return { state: 'refused', reason: 'input-pending' };
          const taken = await tx.query(
            `UPDATE agent_call_correlations SET writer_fence = ?, dispatch_state = 'in-flight'
              WHERE run_id = ? AND call_id = ? AND writer_fence = ? AND receipt IS NULL
                AND receipt_recorded_at IS NULL`,
            [ownership.writerFence, ownership.runId, input.callId, row.writer_fence]
          );
          if (taken.changes !== 1) return { state: 'refused', reason: 'input-pending' };
          return { state: 'new', fence: ownership.writerFence };
        }
        const recorded = row.intent as ModelDispatchInput | null;
        if (
          input.continuedFrom &&
          (!validNativeModelEntry(recorded) ||
            canonicalIntent(recorded.entry.continuedFrom) !== canonicalIntent(input.continuedFrom))
        )
          return { state: 'refused', reason: 'native_model_continuation_conflict' };
        if (
          input.deferModelEntry &&
          row.writer_fence !== ownership.writerFence &&
          row.kind === 'model' &&
          !row.receipt_recorded_at &&
          ['in-flight', 'external-unknown'].includes(row.dispatch_state) &&
          validNativeModelEntry(recorded) &&
          recorded.entry.phase === 'prepared'
        ) {
          if (
            !input.modelInput ||
            !sameModelDispatchInput(recorded, input.modelInput) ||
            row.provider_or_tool !== input.providerOrTool ||
            !(await this.modelBoundaryExists(tx, ownership, input.callId, input.modelInput))
          )
            return { state: 'refused', reason: 'dispatch_identity_conflict' };
          if (
            recorded.entry.attempts >= (run.budget.maxAttemptsPerCall ?? Infinity) ||
            runDeadlineExceeded(deadlineOf(run), this.hostNow())
          )
            return { state: 'refused', reason: 'budget_exhausted' };
          const recovered = {
            ...row.stored,
            entry: {
              ...row.stored!.entry,
              attempts: recorded.entry.attempts + 1,
              priorAttempts: [
                ...recorded.entry.priorAttempts,
                { attemptId: row.attempt_id, writerFence: row.writer_fence }
              ]
            }
          };
          await tx.query(
            `UPDATE agent_call_correlations SET writer_fence = ?, attempt_id = ?, intent = ?,
               dispatch_state = 'in-flight' WHERE run_id = ? AND call_id = ?`,
            [ownership.writerFence, input.attemptId, json(recovered), ownership.runId, input.callId]
          );
          await tx.query('UPDATE agent_runs SET usage = ? WHERE id = ?', [
            json({ ...run.usage, attemptsCreated: (run.usage.attemptsCreated ?? 0) + 1 }),
            ownership.runId
          ]);
          return { state: 'new', fence: ownership.writerFence };
        }
        return this.mapExisting(row, ownership.writerFence, input);
      }
      // A recovery plan refers to an existing correlation, including when it
      // reviewed an empty set of inputs. It never authorizes a fresh call.
      if (input.reviewedResourceInputIds !== undefined)
        return { state: 'refused', reason: 'dispatch_resource_intent_missing' };
      if (input.replayOnly) return { state: 'refused', reason: 'dispatch_receipt_missing' };
      if (input.kind === 'tool' && input.toolProposalSeq !== undefined) {
        if (
          input.intent?.streamedRead &&
          input.intent.streamedRead.modelCallId !==
            `dsh:${ownership.runtimeSessionId}:boundary:${input.toolProposalSeq}`
        )
          return { state: 'refused', reason: 'dispatch_identity_conflict' };
        if (!(await this.toolInputCurrent(tx, ownership.runId, input.toolProposalSeq)))
          return { state: 'refused', reason: 'tool-input-changed' };
      }
      if (external && !external.businessOperation?.check) {
        // Unmigrated intents still fence writes even without a business receipt.
        const unknown = await tx.query(
          `SELECT c.provider_or_tool, c.intent FROM agent_call_correlations c
            WHERE c.run_id = ? AND c.kind = 'tool' AND c.dispatch_state = 'external-unknown'
              AND NOT EXISTS (SELECT 1 FROM agent_business_operations b WHERE b.run_id=c.run_id AND b.call_id=c.call_id AND b.source='native'
                AND (b.state IN ('applied','not-applied','released') OR b.check_tool IS NOT NULL))`,
          [ownership.runId]
        );
        if (
          unknown.rows.some((prior) =>
            repeatsUnconfirmedOperation(prior, input.providerOrTool, external)
          ) ||
          (await this.pendingExternalRequest(tx, ownership.runId, external))
        )
          return { state: 'refused', reason: 'prior-effect-unconfirmed' };
      }
      let superseded: CorrelationRow | undefined;
      if (input.continuedFrom) {
        const link = input.continuedFrom;
        const previous = await this.readCorrelation(tx, ownership.runId, link.callId);
        const intent = previous?.intent as ModelDispatchInput | null | undefined;
        const otherPending = await tx.query(
          `SELECT 1 FROM agent_call_correlations WHERE run_id = ? AND call_id <> ?
             AND dispatch_state <> 'superseded'
             AND (dispatch_state <> 'completed' OR receipt_recorded_at IS NULL OR receipt IS NULL
                  OR receipt_outcome = 'external-unknown') LIMIT 1`,
          [ownership.runId, link.callId]
        );
        if (
          !previous ||
          previous.kind !== 'model' ||
          previous.receipt ||
          previous.receipt_recorded_at ||
          !['in-flight', 'external-unknown'].includes(previous.dispatch_state) ||
          !validNativeModelEntry(intent) ||
          intent.entry.phase !== 'prepared' ||
          intent.entry.supersededBy ||
          intent.request.purpose !== undefined ||
          intent.requestDigest !== link.requestDigest ||
          otherPending.rows.length ||
          previous.provider_or_tool !== input.providerOrTool ||
          !(await this.modelBoundaryExists(tx, ownership, link.callId, intent))
        )
          return { state: 'refused', reason: 'native_model_continuation_unproven' };
        // Inbox acceptance and these reads serialize under the writer mapping.
        // Read all newly accepted inputs, so a caller cannot omit a correction.
        const accepted = (
          await tx.query(
            `SELECT input_id, session_event_seq FROM agent_run_inputs
              WHERE run_id = ? AND session_event_seq > ? AND accepted_at IS NOT NULL
                AND processed_at IS NULL AND processed_event_seq IS NULL
                AND legacy_processed_at IS NULL
              ORDER BY input_seq, created_at, input_id`,
            [ownership.runId, (intent.request.boundary as { seq: number }).seq]
          )
        ).rows;
        const inputs: { inputId: string; event: SessionEvent }[] = [];
        for (const item of accepted) {
          const event = await this.sessionLog.event(
            tx,
            ownership.runtimeSessionId,
            Number(item['session_event_seq'])
          );
          if (event) inputs.push({ inputId: String(item['input_id']), event });
        }
        if (
          canonicalIntent(inputs.map((item) => item.inputId)) !== canonicalIntent(link.inputIds) ||
          !inputs.every(
            (item) =>
              item.event.type === 'user/message' &&
              item.event.data.source.kind === 'user' &&
              item.event.data.source.inputId === item.inputId
          ) ||
          !validNativeInputSuccessor(
            intent,
            input.modelInput!,
            inputs.map((item) => item.event)
          )
        )
          return { state: 'refused', reason: 'native_model_continuation_inputs_invalid' };
        superseded = previous;
      }
      if (input.deferModelEntry) {
        if (!(await this.modelBoundaryExists(tx, ownership, input.callId, input.modelInput!)))
          return { state: 'refused', reason: 'native_model_boundary_invalid' };
        const pending = await tx.query(
          `SELECT 1 FROM agent_call_correlations WHERE run_id = ? AND kind = 'model'
             AND receipt_recorded_at IS NULL AND dispatch_state IN ('in-flight', 'external-unknown')
             AND request_purpose IS NULL AND (CAST(? AS TEXT) IS NULL OR call_id <> ?) LIMIT 1`,
          [ownership.runId, superseded?.call_id ?? null, superseded?.call_id ?? null]
        );
        if (pending.rows.length)
          return { state: 'refused', reason: 'native_model_prior_unsettled' };
        // A pre-protocol ordinary model could belong to this same unfinished
        // turn. Do not invent a new stable identity alongside ambiguous history.
        const legacy = await tx.query(
          `SELECT 1 FROM agent_call_correlations WHERE run_id = ? AND kind = 'model'
             AND provider_or_tool <> 'bridge-settlement' AND request_purpose IS NULL
             AND (boundary_version IS NULL OR boundary_version <> 'native-session-boundary-v1')
           LIMIT 1`,
          [ownership.runId],
          'ledger.checkLegacy'
        );
        if (legacy.rows.length) return { state: 'refused', reason: 'native_model_legacy_run' };
      }
      // Historical Harness dispatches predate usage accounting. Include them
      // before accepting either new dispatches or new child reservations.
      const count = (
        await tx.query('SELECT count(*) AS count FROM agent_call_correlations WHERE run_id = ?', [
          ownership.runId
        ])
      ).rows[0];
      const callsCreated = Math.max(run.usage.callsCreated ?? 0, Number(count?.['count'] ?? 0));
      if (
        (run.budget.maxCalls != null &&
          callsCreated + (run.usage.childCallsReserved ?? 0) >= run.budget.maxCalls) ||
        runDeadlineExceeded(deadlineOf(run), this.hostNow())
      )
        return { state: 'refused', reason: 'budget_exhausted' };
      const operation = external?.executionPin
        ? await claimBusinessOperation(tx, {
            source: 'native',
            runId: ownership.runId,
            callId: input.callId,
            attemptId: input.attemptId,
            tool: input.providerOrTool,
            ...external.executionPin,
            arguments: external.arguments,
            ...(external.businessOperation ? { declaration: external.businessOperation } : {})
          })
        : undefined;
      if (operation?.state === 'confirmation-required')
        return { state: 'refused', reason: 'prior-operation-confirmation-required' };
      if (operation?.state === 'blocked')
        return { state: 'refused', reason: 'prior-effect-unconfirmed' };
      const inserted = await tx.query(
        `INSERT INTO agent_call_correlations
           (run_id, call_id, attempt_id, provider_or_tool, kind, writer_fence,
            dispatch_state, intent_recorded_at, intent)
         VALUES (?, ?, ?, ?, ?, ?, 'in-flight', ?, ?)
         ON CONFLICT (run_id, call_id) DO NOTHING`,
        [
          ownership.runId,
          input.callId,
          input.attemptId,
          input.providerOrTool,
          input.kind,
          ownership.writerFence,
          (await this.now(tx)).toISOString(),
          evidence
            ? json(
                input.modelInput
                  ? await this.storedInput(tx, ownership.runId, evidence as ModelDispatchInput)
                  : evidence
              )
            : null
        ],
        input.kind === 'model' ? 'ledger.beginModel' : 'ledger.beginTool'
      );
      if (inserted.changes !== 1) {
        const existing = await this.readCorrelation(tx, ownership.runId, input.callId);
        if (!existing) throw new Error(`correlation ${input.callId} vanished mid-transaction`);
        return this.mapExisting(existing, ownership.writerFence, input);
      }
      const replaced = superseded?.intent as ModelDispatchInput | null | undefined;
      if (superseded && validNativeModelEntry(replaced)) {
        await this.assertLiveHold(tx, ownership);
        await tx.query(
          `UPDATE agent_call_correlations SET dispatch_state = 'superseded', intent = ?
            WHERE run_id = ? AND call_id = ?`,
          [
            json({
              ...superseded.stored,
              entry: { ...superseded.stored!.entry, supersededBy: input.callId }
            }),
            ownership.runId,
            superseded.call_id
          ]
        );
      }
      await tx.query('UPDATE agent_runs SET usage = ? WHERE id = ?', [
        json({
          ...run.usage,
          callsCreated: callsCreated + 1,
          attemptsCreated: (run.usage.attemptsCreated ?? 0) + 1
        }),
        ownership.runId
      ]);
      if (operation?.state === 'applied') {
        const receipt: DispatchReceipt = {
          outcome: 'succeeded',
          previouslyApplied: true,
          toolResultVersion: 'native-tool-result-v1',
          result: {
            isError: false,
            value: { previouslyApplied: true },
            content: [{ type: 'text', text: '该笔操作已有生效凭证，本次未重复发送。' }]
          }
        };
        await this.recordIn(
          tx,
          {
            runId: ownership.runId,
            callId: input.callId,
            attemptId: input.attemptId,
            writerFence: ownership.writerFence,
            providerOrTool: input.providerOrTool,
            kind: 'tool'
          },
          receipt
        );
        return { state: 'completed', receipt };
      }
      return {
        state: 'new',
        fence: ownership.writerFence,
        ...(operation?.operationId && operation.inputDigest && external?.businessOperation
          ? {
              businessOperation: {
                operationId: operation.operationId,
                inputDigest: operation.inputDigest
              }
            }
          : {})
      };
    });
  }

  // ---- receipts ----

  /** A tool may turn an exception into an error result: its resource writes roll back before that result is recorded. */
  private async resourceResult(
    record: CallCorrelationRecord & { readonly writerFence: string },
    execute: () => Promise<DispatchReceipt>
  ): Promise<DispatchReceipt> {
    let refusal: DispatchReceipt | undefined;
    const rollback = new Error('resource_result_refused');
    try {
      const capability = record.intent?.executionPin?.capability;
      if (!capability || record.kind !== 'tool' || !this.canCommitResource?.(capability))
        throw new Error('resource_dispatch_required');
      return await this.engine.resourceResult(capability, record, async (tx) => {
        const receipt = await execute();
        if (receipt.outcome !== 'succeeded') {
          refusal = receipt;
          throw rollback;
        }
        await this.recordIn(tx, record, receipt);
        return receipt;
      });
    } catch (error) {
      if (error !== rollback || !refusal) throw error;
      await this.recordReceipt(record, refusal);
      return refusal;
    }
  }

  async recordStreamedReadReceipt(
    record: CallCorrelationRecord & { readonly writerFence: string },
    receipt: DispatchReceipt,
    boundarySeq: number
  ): Promise<DispatchReceipt> {
    if (
      record.intent?.sideEffect !== 'none' ||
      !record.intent.streamedRead?.modelCallId.endsWith(`:boundary:${boundarySeq}`) ||
      record.intent.finishProposalSeq !== undefined
    )
      throw new Error('invalid_streamed_read');
    return this.recordProvisionalReceipt(
      record,
      receipt,
      boundarySeq,
      cancelledStreamedReadReceipt()
    );
  }

  async recordFinishReceipt(
    record: CallCorrelationRecord & { readonly writerFence: string },
    receipt: DispatchReceipt
  ): Promise<DispatchReceipt> {
    const seq = record.intent?.finishProposalSeq;
    if (
      seq === undefined ||
      (record.intent?.executionPin?.capability ?? record.providerOrTool) !== 'agent.finish' ||
      record.intent?.streamedRead ||
      receipt.outcome !== 'succeeded'
    )
      throw new Error('invalid_finish_proposal');
    return this.recordProvisionalReceipt(record, receipt, seq, cancelledFinishReceipt());
  }

  private async recordProvisionalReceipt(
    record: CallCorrelationRecord & { readonly writerFence: string },
    receipt: DispatchReceipt,
    boundarySeq: number,
    cancelled: DispatchReceipt
  ): Promise<DispatchReceipt> {
    return this.exclusive(record.runId, async (tx) => {
      if (record.kind !== 'tool' || !(await this.holdRun(tx, record.runId, true)))
        throw new Error('invalid_provisional_receipt');
      const saved = await this.readCorrelation(tx, record.runId, record.callId);
      if (
        !saved ||
        saved.kind !== 'tool' ||
        saved.attempt_id !== record.attemptId ||
        saved.provider_or_tool !== record.providerOrTool ||
        canonicalIntent(saved.intent) !== canonicalIntent(record.intent)
      )
        throw new Error(
          record.intent?.streamedRead
            ? 'streamed_read_identity_conflict'
            : 'finish_identity_conflict'
        );
      // An acknowledged result survives a later steer. A lost acknowledgement of a
      // cancellation must also replay the cancellation, never the private proposal.
      const omit =
        saved.receipt === null
          ? !(await this.toolInputCurrent(tx, record.runId, boundarySeq)) ||
            !(await this.authorize(tx, record.runId)).ok
          : canonicalIntent(saved.receipt) === canonicalIntent(cancelled);
      const committed = omit ? cancelled : receipt;
      await this.recordIn(tx, record, committed);
      return committed;
    });
  }

  async recordReceipt(
    record: CallCorrelationRecord & { readonly writerFence: string },
    receipt: DispatchReceipt
  ): Promise<void> {
    if (record.intent?.finishProposalSeq !== undefined && receipt.outcome === 'succeeded')
      throw new Error('finish_fence_required');
    if (
      record.intent?.streamedRead &&
      canonicalIntent(receipt) !== canonicalIntent(cancelledStreamedReadReceipt())
    )
      throw new Error('streamed_read_fence_required');
    await this.engine.coordinate(runLedgerKey(record.runId), () =>
      this.engine.transact((tx) => this.recordIn(tx, record, receipt))
    );
  }

  private async recordIn(
    tx: StorageTransaction,
    record: CallCorrelationRecord & { readonly writerFence: string },
    receipt: DispatchReceipt
  ): Promise<void> {
    // The live mapping before its correlation, as claims and dispatches take
    // them: a takeover cannot race a checked receipt into this hold.
    const hold = await this.holdMapping(tx, 'fence', record.runId, record.writerFence);
    const now = await this.now(tx);
    const cause = !hold
      ? 'fence-mismatch'
      : hold['released_at'] !== null
        ? 'released'
        : this.expiredLeaseRefuses && !this.leaseLive(text(hold['lease_expires_at']), now)
          ? 'lease-expired'
          : undefined;
    if (cause)
      throw new LateWriteError({
        runId: record.runId,
        callId: record.callId,
        expectedFence: record.writerFence,
        cause
      });
    const updated = await tx.query(
      `UPDATE agent_call_correlations
          SET receipt = ?, receipt_recorded_at = ?,
              dispatch_state = CASE WHEN ? = 'external-unknown' THEN 'external-unknown' ELSE 'completed' END,
              runtime_call_id = COALESCE(?, runtime_call_id)
        WHERE run_id = ? AND call_id = ? AND writer_fence = ? AND attempt_id = ?
          AND dispatch_state = 'in-flight'`,
      [
        json(receipt),
        now.toISOString(),
        receipt.outcome,
        record.runtimeCallId ?? null,
        record.runId,
        record.callId,
        record.writerFence,
        record.attemptId
      ],
      record.kind === 'model' ? 'ledger.modelReceipt' : 'ledger.toolReceipt'
    );
    if (updated.changes === 1) {
      if (record.kind !== 'model' && !record.intent?.withinWorkspace)
        await settleBusinessOperation(tx, {
          source: 'native',
          runId: record.runId,
          callId: record.callId,
          attemptId: record.attemptId,
          outcome: receipt.outcome,
          ...(receipt.operationEvidence ? { proof: receipt.operationEvidence } : {})
        });
      const result = receipt.result as { value?: unknown; isError?: boolean } | undefined;
      if (
        this.resourceUses &&
        record.kind !== 'model' &&
        receipt.outcome === 'succeeded' &&
        !result?.isError
      )
        await recordCallResources(tx, this.resourceUses, {
          runId: record.runId,
          callId: record.callId,
          tool: record.providerOrTool,
          args: record.intent?.arguments,
          result: result?.value,
          at: now.toISOString()
        });
      return;
    }
    const present = await this.readCorrelation(tx, record.runId, record.callId);
    if (
      !present ||
      present.receipt === null ||
      canonicalIntent(present.receipt) !== canonicalIntent(JSON.parse(json(receipt))) ||
      present.writer_fence !== record.writerFence ||
      present.attempt_id !== record.attemptId
    )
      throw new LateWriteError({
        runId: record.runId,
        callId: record.callId,
        expectedFence: record.writerFence,
        cause: 'fence-mismatch'
      });
  }

  async settleInterruptedCalls(
    ownership: SessionOwnershipRecord,
    receipts: ReadonlyMap<string, DispatchReceipt>
  ): Promise<void> {
    if (
      [...receipts.values()].some(({ outcome }) => outcome === 'succeeded' || outcome === 'failed')
    )
      throw new Error('interrupted_call_outcome_invalid');
    await this.exclusive(ownership.runId, async (tx) => {
      await this.assertLiveHold(tx, ownership);
      const now = (await this.now(tx)).toISOString();
      for (const [callId, receipt] of receipts)
        await tx.query(
          `UPDATE agent_call_correlations
              SET receipt = ?, receipt_recorded_at = ?, dispatch_state = ?,
                  runtime_call_id = COALESCE(runtime_call_id, ?)
            WHERE run_id = ? AND call_id = ? AND receipt IS NULL
              AND dispatch_state IN ('in-flight', 'external-unknown')
              AND (writer_fence IS NULL OR writer_fence <> ?)`,
          [
            json(receipt),
            now,
            receipt.outcome === 'external-unknown' ? 'external-unknown' : 'completed',
            callId.startsWith('tool:') ? callId.slice(5) : null,
            ownership.runId,
            callId,
            ownership.writerFence
          ],
          'ledger.settleInterrupted'
        );
    });
  }

  async hasCorrelation(runId: string, callId: string): Promise<boolean> {
    const result = await this.engine.query(
      'SELECT 1 FROM agent_call_correlations WHERE run_id = ? AND call_id = ?',
      [runId, callId],
      'ledger.hasCorrelation'
    );
    return result.rows.length > 0;
  }

  loadCorrelations(
    runId: string,
    callIds?: readonly string[]
  ): Promise<readonly CallCorrelationRecord[]> {
    return this.readCorrelations(runId, callIds, callIds ? 'selected' : 'all');
  }

  loadProgressCorrelations(
    runId: string,
    callIds?: readonly string[]
  ): Promise<readonly CallCorrelationRecord[]> {
    if (callIds)
      return this.readCorrelationBatch(
        callIds.map((callId) => ({ runId, callId })),
        'progress'
      );
    return this.readCorrelations(runId, undefined, 'progress');
  }

  private async readCorrelations(
    runId: string,
    callIds: readonly string[] | undefined,
    view: 'all' | 'selected' | 'progress'
  ): Promise<readonly CallCorrelationRecord[]> {
    if (callIds && callIds.length === 0) return [];
    const rows = (
      await this.engine.query(
        `SELECT call_id FROM agent_call_correlations WHERE run_id = ?
         ${callIds?.length ? `AND call_id IN (${callIds.map(() => '?').join(', ')})` : ''}
         ORDER BY intent_recorded_at, call_id`,
        [runId, ...(callIds ?? [])],
        `ledger.${view}Ids`
      )
    ).rows;
    const order = new Map(rows.map((row, index) => [String(row['call_id']), index]));
    // The database orders by the full timestamp precision the records lose.
    return [
      ...(await this.readCorrelationBatch(
        rows.map((row) => ({ runId, callId: String(row['call_id']) })),
        view
      ))
    ].sort((a, b) => order.get(a.callId)! - order.get(b.callId)!);
  }

  loadCorrelationsBatch(
    calls: readonly { runId: string; callId: string }[]
  ): Promise<readonly CallCorrelationRecord[]> {
    return this.readCorrelationBatch(calls, 'selected');
  }

  private async readCorrelationBatch(
    calls: readonly { runId: string; callId: string }[],
    view: 'all' | 'selected' | 'progress'
  ): Promise<readonly CallCorrelationRecord[]> {
    if (!calls.length) return [];
    if (view === 'progress' && this.prepare) await this.prepareRequestColumns();
    const columns = view === 'progress' ? PROGRESS_COLUMNS : CORRELATION_COLUMNS;
    const unique = [
      ...new Map(calls.map((call) => [JSON.stringify([call.runId, call.callId]), call])).values()
    ];
    const records: CallCorrelationRecord[] = [];
    const readBatch = async (
      batch: readonly { runId: string; callId: string }[]
    ): Promise<void> => {
      if (!batch.length) return;
      try {
        const rows = (
          await this.engine.query(
            `SELECT ${columns} FROM agent_call_correlations
              WHERE (run_id, call_id) IN (VALUES ${batch.map(() => '(?, ?)').join(', ')})`,
            batch.flatMap((call) => [call.runId, call.callId]),
            `ledger.${view}Calls`
          )
        ).rows;
        const intents = new Map<Row, CorrelationRow['intent']>();
        for (const runId of new Set(batch.map((call) => call.runId))) {
          const own = rows.filter((row) => row['run_id'] === runId && row['kind'] === 'model');
          const inputs = await loadModelInputs(
            this.engine,
            runId,
            own.map((row) => parse<ModelDispatchInput>(row['intent']))
          );
          own.forEach((row, index) => intents.set(row, inputs[index]!));
        }
        const reviews = new Map<string, CallCorrelationRecord['reviewedEffect']>();
        if (
          rows.some(
            (row) =>
              row['kind'] === 'tool' &&
              (row['dispatch_state'] === 'external-unknown' ||
                parse<ToolDispatchIntent>(row['intent'])?.priorEffectUnconfirmed)
          )
        ) {
          const results = await this.engine.query(
            `SELECT b.run_id,b.call_id,COALESCE(p.state,b.state) AS effect
            FROM agent_business_operations b LEFT JOIN agent_business_operations p
              ON b.related_id=p.operation_id AND b.actor_id=p.actor_id
            WHERE (b.run_id,b.call_id) IN (VALUES ${batch.map(() => '(?, ?)').join(', ')})
              AND b.source='native' AND (b.evidence IS NOT NULL OR b.state='blocked')`,
            batch.flatMap((call) => [call.runId, call.callId])
          );
          for (const row of results.rows) {
            const effect = row['effect'];
            if (effect === 'applied' || effect === 'not-applied' || effect === 'released')
              reviews.set(JSON.stringify([row['run_id'], row['call_id']]), effect);
          }
        }
        for (const row of rows) {
          const current = correlation(row);
          const record = this.toRecord(
            intents.has(row) ? { ...current, intent: intents.get(row)! } : current
          );
          const purpose = row['request_purpose'];
          const reviewedEffect = reviews.get(JSON.stringify([record.runId, record.callId]));
          records.push({
            ...record,
            ...(reviewedEffect ? { reviewedEffect } : {}),
            ...(typeof purpose === 'string' ? { requestPurpose: purpose } : {})
          });
        }
      } catch (error) {
        // Long writing runs retain several full model inputs. Split the finite
        // requested set without relaxing the host's per-result byte bound; a
        // single oversized record remains an actionable storage failure.
        if (!isStorageResultLimit(error) || batch.length === 1) throw error;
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

  // ---- writer ----

  async claimWriter(
    record: SessionClaimInput,
    options: { readonly leaseMs?: number } = {}
  ): Promise<WriterClaim> {
    return this.engine.coordinate(runLedgerKey(record.runId), () =>
      this.engine.transact(async (tx) => {
        const now = await this.now(tx);
        const claim = await this.claimMapping(
          tx,
          record,
          options.leaseMs ?? this.leaseMs,
          mintWriterFence('run'),
          now
        );
        if (!claim)
          throw new Error(
            `session mapping for ${record.runtimeSessionId} disappeared during claim`
          );
        if (claim.claimed)
          return {
            claimed: true,
            fence: claim.fence!,
            leaseExpiresAt: claim.leaseExpiresAt ?? now.toISOString()
          };
        return {
          claimed: false,
          fence: claim.fence ?? '(unknown)',
          leaseExpiresAt: claim.leaseExpiresAt ?? new Date(0).toISOString(),
          ...(claim.fence !== null ? { currentFence: claim.fence } : {})
        };
      })
    );
  }

  /**
   * The conditional-upsert writer claim, shared by claimWriter and
   * claimQueuedRun: a fresh mapping is inserted, a current one is taken only
   * when its lease is absent, released or expired, and a live foreign fence
   * stays. The row read afterwards names the surviving holder; undefined
   * when the run is not this host's and there is no mapping.
   */
  private async claimMapping(
    tx: StorageTransaction,
    record: SessionClaimInput,
    leaseMs: number,
    fence: string,
    now: Date
  ): Promise<
    { claimed: boolean; fence: string | null; leaseExpiresAt: string | null } | undefined
  > {
    const scope = this.owns('execution_scope');
    const owned = await tx.query(`SELECT 1 FROM agent_runs WHERE id = ? AND ${scope.sql}`, [
      record.runId,
      ...scope.params
    ]);
    if (owned.rows.length)
      await tx.query(
        `INSERT INTO agent_session_mappings
           (tenant_id, conversation_id, run_id, runtime_session_id, parent_session_id,
            publication_id, generation_id, writer_fence, lease_expires_at,
            released_at, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, ?, ?)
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
             OR agent_session_mappings.lease_expires_at < excluded.updated_at`,
        [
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
          now.toISOString()
        ]
      );
    const row = (
      await tx.query(
        `SELECT writer_fence, lease_expires_at FROM agent_session_mappings
          WHERE run_id = ? AND runtime_session_id = ?`,
        [record.runId, record.runtimeSessionId]
      )
    ).rows[0];
    if (!row) return { claimed: false, fence: null, leaseExpiresAt: null };
    return {
      claimed: row['writer_fence'] === fence,
      fence: text(row['writer_fence']),
      leaseExpiresAt: text(row['lease_expires_at'])
    };
  }

  /**
   * The bridge's atomic run claim, one transaction under the run
   * row: validate the run's state and sealed publication, take the writer
   * mapping, start a pending run with the `run.started` event `initializeRun`
   * emits, cancel a fenced writer's provisional reads, demote every foreign
   * in-flight intent to `external-unknown` (the dead holder's external effect
   * is unknowable), and advance the execution generation. A refused claim
   * persists nothing, so a run the legacy loop is advancing is never
   * half-bridged and a fenced-out claim never transitions the run.
   */
  async claimQueuedRun(
    record: SessionClaimInput,
    options: {
      readonly leaseMs?: number;
      readonly expectedExecution?: { readonly generation: number; readonly bindingDigest: string };
    } = {}
  ): Promise<QueuedRunClaim> {
    return this.exclusive(record.runId, async (tx): Promise<QueuedRunClaim> => {
      await tx.lock('run-dispatch-fair/claim');
      const run = (await this.holdRun(tx, record.runId, true))
        ? await this.readRun(tx, record.runId, 'claim')
        : null;
      if (!run) return { claimed: false, reason: 'not-found' };
      const bindingDigest = run.bindingDigest;
      if (
        options.expectedExecution &&
        (run.lease_generation !== options.expectedExecution.generation ||
          bindingDigest !== options.expectedExecution.bindingDigest)
      )
        throw new Refusal<QueuedRunClaim>({ claimed: false, reason: 'binding-changed' });
      if (run.status === 'succeeded' || run.status === 'failed' || run.status === 'canceled')
        return { claimed: false, reason: 'terminal' };
      if (
        run.composition_publication_id !== null &&
        run.composition_publication_id !== record.publicationId
      )
        return {
          claimed: false,
          reason: 'wrong-publication',
          sealedPublicationId: run.composition_publication_id
        };
      // A mapping-less advancing run belongs to the legacy dispatch loop: the
      // bridge never takes a run the old loop is already stepping. A mapped
      // run, whatever its lease, is bridge authority: a dead-fence takeover
      // is legitimate.
      const mapped = await tx.query(
        'SELECT run_id FROM agent_session_mappings WHERE run_id = ? AND runtime_session_id = ?',
        [record.runId, record.runtimeSessionId]
      );
      if (run.status !== 'pending' && mapped.rows.length === 0)
        return { claimed: false, reason: 'already-advancing' };
      const now = await this.now(tx);
      const fence = mintWriterFence('run');
      // A live foreign fence refuses everything, the run transition included.
      const claim = await this.claimMapping(
        tx,
        record,
        options.leaseMs ?? this.leaseMs,
        fence,
        now
      );
      if (!claim?.claimed)
        throw new Refusal<QueuedRunClaim>({
          claimed: false,
          reason: 'writer-conflict',
          ...(claim?.fence != null ? { currentFence: claim.fence } : {})
        });
      const actor = (
        await tx.query('SELECT dispatch_actor FROM agent_runs WHERE id = ?', [record.runId])
      ).rows[0]?.['dispatch_actor'];
      await tx.query(
        `INSERT INTO resource_run_dispatch_fairness (actor, served_at) VALUES (?, ?)
         ON CONFLICT (actor) DO UPDATE SET served_at = excluded.served_at`,
        [actor ?? null, now.toISOString()]
      );
      // The native claim is an execution attempt too: its generation comes
      // from this transaction, never from an adapter constant.
      await tx.query('UPDATE agent_runs SET lease_generation = lease_generation + 1 WHERE id = ?', [
        record.runId
      ]);
      const generation = run.lease_generation + 1;
      let transitioned = false;
      if (run.status === 'pending') {
        const transition = await tx.query(
          "UPDATE agent_runs SET status = 'running', updated_at = ? WHERE id = ? AND status = 'pending'",
          [now.toISOString(), record.runId]
        );
        transitioned = transition.changes === 1;
        if (transitioned) {
          // Bridged starts appear on the run event tail the UI reads.
          const next =
            Number(
              (
                await tx.query(
                  'SELECT COALESCE(MAX(event_seq), 0) AS event_seq FROM agent_run_events WHERE run_id = ?',
                  [record.runId]
                )
              ).rows[0]?.['event_seq'] ?? 0
            ) + 1;
          await tx.query(
            `INSERT INTO agent_run_events (run_id, event_seq, event_id, type, occurred_at, payload)
             VALUES (?, ?, ?, 'run.started', ?, '{}')`,
            [record.runId, next, `${record.runId}:${next}`, now.toISOString()]
          );
        }
      }
      // A provisional read cannot publish a value after its writer is fenced.
      // Keep the charged attempt and its original identifiers for replay.
      const reads = (
        await tx.query(
          `SELECT call_id, writer_fence, intent FROM agent_call_correlations
            WHERE run_id = ? AND kind = 'tool' AND call_id LIKE 'tool:%'
              AND dispatch_state = 'in-flight' AND receipt IS NULL AND writer_fence <> ?`,
          [record.runId, fence]
        )
      ).rows;
      for (const read of reads) {
        const intent = parse<unknown>(read['intent']);
        const modelCallId = jsonText(field(intent, 'streamedRead', 'modelCallId'));
        const requestDigest = jsonText(field(intent, 'streamedRead', 'requestDigest'));
        if (
          jsonText(field(intent, 'sideEffect')) !== 'none' ||
          modelCallId === null ||
          requestDigest === null
        )
          continue;
        const model = (
          await tx.query(
            `SELECT intent FROM agent_call_correlations
              WHERE run_id = ? AND call_id = ? AND kind = 'model' AND writer_fence = ?`,
            [record.runId, modelCallId, read['writer_fence'] ?? null]
          )
        ).rows[0];
        const modelIntent = parse<unknown>(model?.['intent']);
        if (
          !model ||
          jsonText(field(modelIntent, 'entry', 'phase')) !== 'entered' ||
          jsonText(field(modelIntent, 'requestDigest')) !== requestDigest
        )
          continue;
        const callId = String(read['call_id']);
        await tx.query(
          `UPDATE agent_call_correlations SET receipt = ?, receipt_recorded_at = ?,
             dispatch_state = 'completed', runtime_call_id = ?
            WHERE run_id = ? AND call_id = ? AND dispatch_state = 'in-flight' AND receipt IS NULL`,
          [
            json(cancelledStreamedReadReceipt()),
            now.toISOString(),
            callId.slice(5),
            record.runId,
            callId
          ]
        );
      }
      // The dead holder's unsettled intents are unknowable, not retryable:
      // demote them so settlement blocks until reconciled.
      await tx.query(
        `UPDATE agent_call_correlations SET dispatch_state = 'external-unknown'
          WHERE run_id = ? AND dispatch_state = 'in-flight'
            AND (writer_fence IS NULL OR writer_fence <> ?)`,
        [record.runId, fence]
      );
      await tx.query(
        `UPDATE agent_business_operations SET state='unknown'
        WHERE run_id=? AND source='native' AND state='in-flight' AND call_id IN (
          SELECT call_id FROM agent_call_correlations WHERE run_id=? AND dispatch_state='external-unknown')`,
        [record.runId, record.runId]
      );
      return {
        claimed: true,
        fence,
        leaseExpiresAt: claim.leaseExpiresAt ?? now.toISOString(),
        ...(bindingDigest ? { executionSeal: { generation, bindingDigest } } : {}),
        transitioned
      };
    });
  }

  async renewWriter(
    record: Pick<SessionOwnershipRecord, 'runId' | 'runtimeSessionId'> & {
      readonly writerFence: string;
    },
    leaseMs?: number
  ): Promise<boolean> {
    return this.engine.transact(async (tx) => {
      if (!(await this.authorize(tx, record.runId)).ok) return false;
      const now = await this.now(tx);
      const updated = await tx.query(
        `UPDATE agent_session_mappings SET lease_expires_at = ?, updated_at = ?
          WHERE run_id = ? AND runtime_session_id = ? AND writer_fence = ?
            AND released_at IS NULL${this.expiredLeaseRefuses ? ' AND lease_expires_at > ?' : ''}`,
        [
          new Date(now.getTime() + (leaseMs ?? this.leaseMs)).toISOString(),
          now.toISOString(),
          record.runId,
          record.runtimeSessionId,
          record.writerFence,
          ...(this.expiredLeaseRefuses ? [now.toISOString()] : [])
        ]
      );
      return updated.changes === 1;
    });
  }

  async isRunCancellationRequested(
    record: Pick<SessionOwnershipRecord, 'runId' | 'runtimeSessionId' | 'writerFence'>
  ): Promise<boolean> {
    const result = await this.engine.query(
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
    await this.engine.coordinate(runLedgerKey(record.runId), () =>
      this.engine.transact(async (tx) => {
        const now = (await this.now(tx)).toISOString();
        await tx.query(
          `UPDATE agent_session_mappings SET released_at = ?, lease_expires_at = NULL, updated_at = ?
            WHERE run_id = ? AND runtime_session_id = ? AND writer_fence = ?`,
          [now, now, record.runId, record.runtimeSessionId, record.writerFence]
        );
      })
    );
  }

  async resolveRunForSession(runtimeSessionId: string): Promise<SessionOwnershipRecord | null> {
    return this.readMapping('runtime_session_id', runtimeSessionId);
  }

  async resolveSessionForRun(runId: string): Promise<SessionOwnershipRecord | null> {
    return this.readMapping('run_id', runId);
  }

  private async readMapping(column: 'runtime_session_id' | 'run_id', id: string) {
    const { rows } = await this.engine.query(
      `SELECT tenant_id, conversation_id, run_id, runtime_session_id, parent_session_id,
              publication_id, generation_id, writer_fence, created_at
         FROM agent_session_mappings WHERE ${column} = ? LIMIT 2`,
      [id]
    );
    if (rows.length > 1) throw new Error('ambiguous_run_session_mapping');
    const row = rows[0];
    if (!row) return null;
    const parent = text(row['parent_session_id']);
    return {
      tenantId: String(row['tenant_id']),
      conversationId: String(row['conversation_id']),
      runId: String(row['run_id']),
      runtimeSessionId: String(row['runtime_session_id']),
      ...(parent !== null ? { parentSessionId: parent } : {}),
      publicationId: String(row['publication_id']),
      generationId: String(row['generation_id']),
      writerFence: String(row['writer_fence']),
      createdAt: String(row['created_at'])
    };
  }

  // ---- run inputs ----

  /**
   * Records one run input under its durable identity and assigns
   * `inputSeq` while the run row is held, so concurrent recordings serialize
   * and `inputSeq` is the real arrival order. The `(run_id, input_seq)`
   * unique key backstops any path that bypasses the run row.
   *
   * A same-inputId replay with identical role and content returns the
   * original record; one whose role or content differs throws
   * {@link RunInputConflictError}: one inputId names one (role, content)
   * pair forever.
   */
  async recordRunInput(input: {
    readonly deliveryBoundary?: 'tool';
    readonly runId: string;
    readonly inputId: string;
    readonly content: string;
    readonly role?: string;
  }): Promise<RunInputResult> {
    return this.exclusive(input.runId, async (tx) => {
      await this.holdRun(tx, input.runId, false);
      const role = input.role ?? 'user';
      const inserted = await tx.query(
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
          (await this.now(tx)).toISOString()
        ]
      );
      const row = (
        await tx.query(
          `SELECT ${INPUT_COLUMNS} FROM agent_run_inputs WHERE run_id = ? AND input_id = ?`,
          [input.runId, input.inputId]
        )
      ).rows[0];
      if (!row) throw new Error(`run input ${input.inputId} vanished mid-transaction`);
      const recorded = runInput(row);
      if (inserted.changes === 1)
        return {
          created: true,
          inputSeq: recorded.input_seq,
          role,
          content: input.content,
          ...(input.deliveryBoundary ? { deliveryBoundary: input.deliveryBoundary } : {})
        };
      if ((recorded.delivery_boundary ?? null) !== (input.deliveryBoundary ?? null))
        throw new Error('run_input_delivery_boundary_conflict');
      if (recorded.role !== role || recorded.content !== input.content)
        throw new RunInputConflictError({
          runId: input.runId,
          inputId: input.inputId,
          conflict: recorded.role !== role ? 'role' : 'content',
          recorded: { role: recorded.role, content: recorded.content },
          replayed: { role, content: input.content }
        });
      return this.toInputResult(recorded, false);
    });
  }

  /** Writes the input row first so it is held until the transaction ends, and reads it. */
  private async holdInput(
    tx: StorageTransaction,
    runId: string,
    inputId: string
  ): Promise<RunInputRow | undefined> {
    await tx.query(
      'UPDATE agent_run_inputs SET input_seq = input_seq WHERE run_id = ? AND input_id = ?',
      [runId, inputId]
    );
    const row = (
      await tx.query(
        `SELECT ${INPUT_COLUMNS} FROM agent_run_inputs WHERE run_id = ? AND input_id = ?`,
        [runId, inputId]
      )
    ).rows[0];
    return row ? runInput(row) : undefined;
  }

  /** The writer mapping of an input write: held by this fence, unreleased and, where leases refuse, live. */
  private async assertInputWriter(
    tx: StorageTransaction,
    input: {
      readonly runId: string;
      readonly runtimeSessionId: string;
      readonly writerFence: string;
    },
    tenantId?: { readonly tenantId: string; readonly inputId: string }
  ): Promise<void> {
    const map = await this.holdMapping(tx, 'session', input.runId, input.runtimeSessionId);
    if (map && tenantId && map['tenant_id'] !== tenantId.tenantId)
      throw new AcceptRunInputRefusalError({
        runId: input.runId,
        runtimeSessionId: input.runtimeSessionId,
        inputId: tenantId.inputId,
        reason: 'tenant-mismatch',
        mappingTenantId: String(map['tenant_id'])
      });
    if (!map)
      throw new LateWriteError({
        runId: input.runId,
        expectedFence: input.writerFence,
        cause: 'row-missing'
      });
    if (map['writer_fence'] !== input.writerFence)
      throw new LateWriteError({
        runId: input.runId,
        expectedFence: input.writerFence,
        currentFence: String(map['writer_fence']),
        cause: 'fence-mismatch'
      });
    if (map['released_at'] !== null)
      throw new LateWriteError({
        runId: input.runId,
        expectedFence: input.writerFence,
        cause: 'released'
      });
    if (
      this.expiredLeaseRefuses &&
      !this.leaseLive(text(map['lease_expires_at']), await this.now(tx))
    )
      throw new LateWriteError({
        runId: input.runId,
        expectedFence: input.writerFence,
        cause: 'lease-expired'
      });
  }

  /**
   * The input-confirmation transaction, holding the input row,
   * the writer mapping and then the session log:
   *
   * 1. the recorded input must already persist;
   * 2. the mapping's tenant, then fence, then lease (a stale holder throws
   *    {@link LateWriteError} and persists nothing);
   * 3. `expectedSessionEventCount` must equal the log's event count, or the
   *    accept refuses `session-seq-stale` with the fresh count;
   * 4. the `user/message` event carrying the inputId is appended at that
   *    seq, and the input row records its acceptance receipt.
   *
   * A replay of an already committed accept returns the stored verdict; the
   * caller syncs its cached seq from `nextSessionEventCount`.
   */
  async acceptRunInput(input: AcceptRunInputInput): Promise<AcceptRunInputResult> {
    const envelope = this.expectUserMessageEvent(input);
    const appendKey = this.sessionLog.appendKey?.(input.runtimeSessionId);
    const accept = () =>
      this.engine.transact(async (tx): Promise<AcceptRunInputResult> => {
        const refuse = (
          reason: 'run-input-missing' | 'session-log-missing' | 'session-event-conflict'
        ) =>
          new AcceptRunInputRefusalError({
            runId: input.runId,
            runtimeSessionId: input.runtimeSessionId,
            inputId: input.inputId,
            reason
          });
        const recorded = await this.holdInput(tx, input.runId, input.inputId);
        if (!recorded) throw refuse('run-input-missing');
        await this.assertInputWriter(tx, input, {
          tenantId: input.tenantId,
          inputId: input.inputId
        });
        const count = await this.sessionLog.hold(tx, input.runtimeSessionId);
        if (count === undefined) throw refuse('session-log-missing');
        // Replay of a committed accept: the stored receipt is the verdict.
        if (recorded.session_event_seq !== null) {
          const stored = await this.sessionLog.event(
            tx,
            input.runtimeSessionId,
            recorded.session_event_seq
          );
          if (
            stored?.type !== 'user/message' ||
            jsonText(field(stored, 'data', 'source', 'inputId')) !== input.inputId
          )
            throw refuse('session-event-conflict');
          return {
            inputSeq: recorded.input_seq,
            sessionEventSeq: recorded.session_event_seq,
            replay: true,
            nextSessionEventCount: count
          };
        }
        if (count !== input.expectedSessionEventCount)
          throw new AcceptRunInputRefusalError({
            runId: input.runId,
            runtimeSessionId: input.runtimeSessionId,
            inputId: input.inputId,
            reason: 'session-seq-stale',
            actualEventCount: count
          });
        // The count says the slot is free while a row occupies it: no
        // serialized writer produces that state. Fail closed.
        if (
          !(await this.sessionLog.append(
            tx,
            input.runtimeSessionId,
            input.expectedSessionEventCount,
            envelope
          ))
        )
          throw refuse('session-event-conflict');
        await tx.query(
          'UPDATE agent_run_inputs SET session_event_seq = ?, accepted_at = ? WHERE run_id = ? AND input_id = ?',
          [
            input.expectedSessionEventCount,
            (await this.now(tx)).toISOString(),
            input.runId,
            input.inputId
          ]
        );
        return {
          inputSeq: recorded.input_seq,
          sessionEventSeq: input.expectedSessionEventCount,
          replay: false,
          nextSessionEventCount: input.expectedSessionEventCount + 1
        };
      });
    return this.engine.coordinate(runLedgerKey(input.runId), () =>
      appendKey ? this.engine.coordinate(appendKey, accept) : accept()
    );
  }

  /**
   * The business-processing receipt, under the writer's fence: a stale
   * holder's acknowledgment throws {@link LateWriteError} and persists
   * nothing. False for a missing or already processed input, or one the log
   * has not completed; true when this call recorded the receipt.
   */
  async acknowledgeInputProcessed(input: {
    readonly runId: string;
    readonly runtimeSessionId: string;
    readonly inputId: string;
    readonly writerFence: string;
  }): Promise<boolean> {
    return this.engine.coordinate(runLedgerKey(input.runId), () =>
      this.engine.transact(async (tx) => {
        const recorded = await this.holdInput(tx, input.runId, input.inputId);
        if (!recorded || recorded.processed_at !== null) return false;
        await this.assertInputWriter(tx, input);
        const events = await this.sessionLog.events(tx, input.runtimeSessionId, 0);
        const completedAt = foldInputProcessing(events).completed.get(input.inputId);
        if (completedAt === undefined) return false;
        const updated = await tx.query(
          `UPDATE agent_run_inputs SET processed_at = ?, processed_event_seq = ?
            WHERE run_id = ? AND input_id = ? AND processed_at IS NULL`,
          [(await this.now(tx)).toISOString(), completedAt, input.runId, input.inputId],
          'ledger.ackInput'
        );
        return updated.changes === 1;
      })
    );
  }

  /** One run's inputs in inputSeq order, with all three states. */
  async loadRunInputs(runId: string): Promise<readonly RunInputRecord[]> {
    const rows = (
      await this.engine.query(
        `SELECT ${INPUT_COLUMNS} FROM agent_run_inputs WHERE run_id = ?
          ORDER BY input_seq, created_at, input_id`,
        [runId],
        'ledger.readInputs'
      )
    ).rows.map(runInput);
    return rows.map((row) => ({
      inputId: row.input_id,
      inputSeq: row.input_seq,
      role: row.role,
      content: row.content,
      ...(row.delivery_boundary === 'tool' ? { deliveryBoundary: 'tool' as const } : {}),
      ...(row.session_event_seq !== null ? { sessionEventSeq: row.session_event_seq } : {}),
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

  // ---- settlement ----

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

  /**
   * The terminal projection: settles a bridge-served run from its
   * durable receipts. Settlement waits while any dispatch has not finished:
   * an `in-flight` intent, or an `external-unknown` intent without a receipt,
   * may still be running or may have crashed with its effect unobserved. Once
   * every call has finished the last recorded receipt decides, except that a
   * recorded unknown outcome keeps the run from success: it settles as failed
   * `unknown_side_effect`. With `writerFence` the settling hold
   * must still be live, so a fenced-out holder never projects a terminal
   * status over the new owner.
   */
  async settleBridgedRun(
    runId: string,
    fallback: {
      readonly output: string | null;
      readonly failureCode?: string;
      readonly failureMessage?: string;
      readonly failureRetryCount?: number;
      readonly forceFailure?: boolean;
      readonly abandonUnresolved?: boolean;
      readonly writerFence?: string;
    }
  ): Promise<BridgeRunSettlement> {
    if (this.prepare) await this.prepareRequestColumns();
    return this.exclusive(runId, async (tx): Promise<BridgeRunSettlement> => {
      if (!(await this.holdRun(tx, runId, false))) return { settled: false, outcome: 'failed' };
      const run = (await tx.query('SELECT status FROM agent_runs WHERE id = ?', [runId])).rows[0];
      // An existing run that is not running is already terminal (a user
      // cancel settles it directly): the caller converges and releases.
      if (run?.['status'] !== 'running')
        return { settled: false, outcome: 'failed', blocked: 'run-not-running' };
      const now = await this.now(tx);
      if (fallback.writerFence !== undefined) {
        const hold = await this.holdMapping(tx, 'fence', runId, fallback.writerFence);
        if (
          !hold ||
          hold['released_at'] !== null ||
          (this.expiredLeaseRefuses && !this.leaseLive(text(hold['lease_expires_at']), now))
        )
          return { settled: false, outcome: 'failed', blocked: 'writer-lost' };
      }
      const unsettled = (
        await tx.query(
          `SELECT dispatch_state FROM agent_call_correlations
            WHERE run_id = ? AND provider_or_tool <> 'bridge-settlement'
              AND (dispatch_state = 'in-flight'
                   OR (dispatch_state = 'external-unknown' AND receipt IS NULL))
            ORDER BY CASE WHEN dispatch_state = 'in-flight' THEN 0 ELSE 1 END LIMIT 1`,
          [runId]
        )
      ).rows[0];
      const blocking = text(unsettled?.['dispatch_state']) as
        'in-flight' | 'external-unknown' | null;
      const abandoning =
        fallback.forceFailure === true &&
        fallback.abandonUnresolved === true &&
        fallback.writerFence !== undefined;
      if (blocking && (!abandoning || blocking === 'in-flight'))
        return { settled: false, outcome: 'failed', blocked: blocking };
      const pendingInputs = await tx.query(
        `SELECT 1 FROM agent_run_inputs
          WHERE run_id = ? AND (processed_at IS NULL OR processed_event_seq IS NULL)
            AND (delivery_boundary IS NULL OR delivery_boundary <> 'tool' OR session_event_seq IS NOT NULL)
          LIMIT 1`,
        [runId]
      );
      // A fenced controller failure ends an unsuccessful attempt, not the
      // user's input: its unprocessed record stays for explicit recovery.
      const failedAttempt = fallback.forceFailure === true && fallback.writerFence !== undefined;
      if (pendingInputs.rows.length && !abandoning && !failedAttempt)
        return { settled: false, outcome: 'failed', blocked: 'input-pending' };
      // Execution has finished, so nothing more will arrive for a recorded
      // unknown outcome. It keeps the run from success, unless the host stopped
      // during a call confined to the workspace and a later workspace call shows
      // the run went on from its actual state.
      const unknowns = (
        await tx.query(
          `SELECT call_id, provider_or_tool, intent, receipt, receipt_recorded_at
             FROM agent_call_correlations c
            WHERE run_id = ? AND receipt IS NOT NULL AND receipt_outcome = 'external-unknown'
              AND NOT EXISTS (SELECT 1 FROM agent_business_operations b WHERE b.run_id=c.run_id AND b.call_id=c.call_id AND b.source='native' AND b.state='applied')
              AND provider_or_tool <> 'bridge-settlement'
            ORDER BY receipt_recorded_at DESC, call_id DESC`,
          [runId]
        )
      ).rows;
      const checked = unknowns.length
        ? (
            await tx.query(
              `SELECT intent, receipt_recorded_at FROM agent_call_correlations
                WHERE run_id = ? AND kind = 'tool' AND receipt_outcome = 'succeeded'
                ORDER BY receipt_recorded_at DESC, call_id DESC`,
              [runId]
            )
          ).rows.find((row) => parse<ToolDispatchIntent>(row['intent'])?.withinWorkspace)
        : undefined;
      const checkedAt = Date.parse(text(checked?.['receipt_recorded_at']) ?? '');
      const unknown = unknowns.find(
        (row) =>
          !parse<ToolDispatchIntent>(row['intent'])?.withinWorkspace ||
          parse<DispatchReceipt>(row['receipt'])?.reason !== HOST_INTERRUPTED ||
          !(checkedAt >= Date.parse(text(row['receipt_recorded_at']) ?? ''))
      );
      const priorUnconfirmed =
        (
          await tx.query(
            `SELECT 1 FROM agent_call_correlations c
          WHERE run_id = ? AND kind = 'tool'
            AND NOT EXISTS (SELECT 1 FROM agent_business_operations b JOIN agent_business_operations p ON p.operation_id=b.related_id
              WHERE b.run_id=c.run_id AND b.call_id=c.call_id AND b.source='native' AND p.state='applied')
            AND CAST(intent -> 'notDispatched' AS TEXT) = 'true'
            AND CAST(intent -> 'priorEffectUnconfirmed' AS TEXT) = 'true' LIMIT 1`,
            [runId]
          )
        ).rows.length > 0;
      const unknownFailure =
        unknown && fallback.forceFailure !== true
          ? unknownSideEffectFailure({
              runId,
              callId: String(unknown['call_id']),
              providerOrTool: String(unknown['provider_or_tool']),
              receipt: unknown['receipt']
            })
          : undefined;
      // A delivery review can finish after the answer. Its receipt is internal to the decision.
      const last = (
        await tx.query(
          `SELECT kind, intent, receipt FROM agent_call_correlations
            WHERE run_id = ? AND receipt_recorded_at IS NOT NULL
              AND dispatch_state = 'completed' AND provider_or_tool <> 'bridge-settlement'
              AND (kind <> 'model' OR COALESCE(request_purpose, '') <> 'tool-review')
            ORDER BY receipt_recorded_at DESC,
              CASE WHEN provider_or_tool = 'agent.finish' THEN 0 ELSE 1 END, call_id DESC LIMIT 1`,
          [runId]
        )
      ).rows[0];
      const receipt =
        parse<{
          outcome?: string;
          reason?: string;
          result?: { text?: unknown; outputText?: unknown; finish?: { kind?: string } } | null;
        }>(last?.['receipt']) ?? undefined;
      // No durable receipt at all: idle quiescence is not success.
      const finalization = last
        ? readNativeFinalization({
            kind: String(last['kind']),
            intent: parse(last['intent']) ?? undefined,
            receipt
          })
        : null;
      const failed =
        fallback.forceFailure === true ||
        priorUnconfirmed ||
        !!unknownFailure ||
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
      const at = now.toISOString();
      if (failed)
        await tx.query(
          "UPDATE agent_runs SET status = 'failed', failure = ?, updated_at = ? WHERE id = ?",
          [
            json({
              code: priorUnconfirmed
                ? 'unknown_side_effect'
                : !fallback.forceFailure && finalization?.status === 'blocked'
                  ? 'task_blocked'
                  : (unknownFailure?.code ?? fallback.failureCode ?? 'bridge_receipt_failed'),
              // The unknown effect names the failure only when it is the reason the run failed.
              message: priorUnconfirmed
                ? '此前的操作结果待核对，本次未重复发送。请先到目标服务核对记录。'
                : ((unknownFailure && finalization?.status !== 'blocked'
                    ? unknownFailure.message
                    : fallback.failureMessage) ??
                  (finalization?.status === 'blocked' ? finalization.summary : undefined) ??
                  receipt?.reason ??
                  'Execution ended without a successful receipt'),
              ...(fallback.failureRetryCount === undefined
                ? {}
                : { retryCount: fallback.failureRetryCount })
            }),
            at,
            runId
          ]
        );
      else
        await tx.query(
          "UPDATE agent_runs SET status = 'succeeded', output = ?, updated_at = ? WHERE id = ?",
          [output, at, runId]
        );
      await tx.query(
        `INSERT INTO agent_call_correlations
           (run_id, call_id, attempt_id, provider_or_tool, kind, dispatch_state,
            intent_recorded_at, receipt, receipt_recorded_at)
         VALUES (?, ?, ?, 'bridge-settlement', 'model', 'completed', ?, ?, ?)
         ON CONFLICT (run_id, call_id) DO NOTHING`,
        [
          runId,
          `bridge:${runId}:settlement`,
          `bridge:${runId}:final`,
          at,
          json({ outcome: failed ? 'failed' : 'succeeded' }),
          at
        ]
      );
      return { settled: true, outcome: failed ? 'failed' : 'succeeded' };
    });
  }

  /**
   * The startup adoption scan: the bridged runs a restarting host may
   * legitimately route again, fairness first. RunStore.listActiveRunIds
   * cannot serve it: it hides sealed runs from the legacy loop, which is
   * exactly the set adoption exists to find.
   *
   * Adoptable: pending harness runs, and running harness runs whose mapping
   * exists but holds no live lease. A run waiting on a live child plan is
   * woken when the child finishes, on new input or at its deadline instead.
   * The scan starts nothing: each id feeds the router, which loads every
   * durable fact again before any effect.
   */
  async scanBridgeRecoverableRunIds(
    options: { readonly publicationId?: string; readonly limit?: number } = {}
  ): Promise<string[]> {
    const now = this.clock ? this.clock() : new Date(await this.engine.now());
    const limit = options.limit ?? 100;
    const publication = options.publicationId ?? null;
    const scope = this.owns('r.execution_scope');
    const adoptable: string[] = [];
    for (let offset = 0; adoptable.length < limit; offset += limit) {
      const page = (
        await this.engine.query(
          `SELECT r.id, r.tenant_id, r.created_at, r.barrier_active, r.budget, r.input
             FROM agent_runs r
             LEFT JOIN resource_run_dispatch_fairness fair ON fair.actor = r.dispatch_actor
            WHERE ${scope.sql} AND r.execution_kind = 'harness'
              AND (CAST(? AS TEXT) IS NULL OR r.composition_publication_id IS NULL
                   OR r.composition_publication_id = ?)
              AND (r.status = 'pending' OR (r.status = 'running'
                AND EXISTS (SELECT 1 FROM agent_session_mappings m WHERE m.run_id = r.id)
                AND NOT EXISTS (SELECT 1 FROM agent_session_mappings live WHERE live.run_id = r.id
                  AND live.released_at IS NULL AND live.lease_expires_at > ?)))
            ORDER BY fair.served_at NULLS FIRST, r.created_at, r.id
            LIMIT ? OFFSET ?`,
          [...scope.params, publication, publication, now.toISOString(), limit, offset]
        )
      ).rows;
      for (const run of page)
        if (adoptable.length < limit && !(await this.awaitsChildPlan(run, now)))
          adoptable.push(String(run['id']));
      if (page.length < limit) break;
    }
    return adoptable;
  }

  /**
   * Whether a live, unexpired run waits on a child plan recorded in the last
   * two minutes whose child still runs, with no input since.
   */
  private async awaitsChildPlan(run: Row, now: Date): Promise<boolean> {
    const deadlineMs = field(parse(run['budget']), 'runDeadlineMs');
    const budgetDeadlineAt = field(parse(run['input']), 'sessionContext', 'budgetDeadlineAt');
    if (
      run['barrier_active'] !== 0 ||
      (deadlineMs != null &&
        !(Date.parse(String(run['created_at'])) + Number(deadlineMs) > now.getTime())) ||
      (budgetDeadlineAt != null && !(Number(budgetDeadlineAt) > now.getTime()))
    )
      return false;
    const plans = (
      await this.engine.query(
        `SELECT c.call_id, c.intent, c.intent_recorded_at FROM agent_call_correlations c
          WHERE c.run_id = ? AND c.kind = 'tool' AND c.receipt IS NULL
            AND c.dispatch_state IN ('in-flight', 'external-unknown')
            AND c.pin_capability = 'agent.executePlan'
            AND NOT EXISTS (SELECT 1 FROM agent_run_inputs i
              WHERE i.run_id = c.run_id AND i.created_at >= c.intent_recorded_at)`,
        [String(run['id'])]
      )
    ).rows.filter(
      (plan) =>
        jsonText(field(parse(plan['intent']), 'childWait')) === 'session-plan-v1' &&
        Date.parse(String(plan['intent_recorded_at'])) > now.getTime() - 120_000
    );
    if (!plans.length) return false;
    const children = (
      await this.engine.query(
        `SELECT binding FROM agent_runs WHERE parent_run_id = ? AND tenant_id = ?
            AND status IN ('pending', 'running')`,
        [String(run['id']), String(run['tenant_id'])]
      )
    ).rows.map((child) => jsonText(field(parse(child['binding']), 'graph', 'fragment', 'callId')));
    return plans.some((plan) => children.includes(String(plan['call_id']).slice(5)));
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
    const recorded = row.intent as ModelDispatchInput | null;
    if (
      expected?.continuedFrom &&
      (!validNativeModelEntry(recorded) ||
        canonicalIntent(recorded.entry.continuedFrom) !== canonicalIntent(expected.continuedFrom))
    )
      return { state: 'refused', reason: 'native_model_continuation_conflict' };
    if (
      expected &&
      (row.provider_or_tool !== expected.providerOrTool ||
        row.kind !== expected.kind ||
        (expected.intent && !matchesToolIntent(row, expected.intent)) ||
        (expected.modelInput && !sameModelDispatchInput(row.intent, expected.modelInput)) ||
        (row.kind === 'model' && row.intent && !expected.modelInput))
    )
      return { state: 'refused', reason: 'dispatch_identity_conflict' };
    const state = row.dispatch_state as DispatchState;
    if (state === 'superseded') return { state: 'refused', reason: 'native_model_superseded' };
    if (state === 'completed') return { state: 'completed', receipt: this.toReceipt(row.receipt) };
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
    return {
      runId: row.run_id,
      callId: row.call_id,
      attemptId: row.attempt_id,
      ...(row.runtime_call_id !== null ? { runtimeCallId: row.runtime_call_id } : {}),
      providerOrTool: row.provider_or_tool,
      ...(row.intent && row.kind === 'tool' ? { intent: row.intent as ToolDispatchIntent } : {}),
      ...(row.intent && row.kind === 'model'
        ? { modelInput: row.intent as ModelDispatchInput }
        : {}),
      kind: row.kind === 'tool' ? 'tool' : 'model',
      dispatchState: row.dispatch_state as DispatchState,
      ...(row.writer_fence !== null ? { writerFence: row.writer_fence } : {}),
      intentRecordedAt: row.intent_recorded_at,
      ...(row.receipt_recorded_at !== null ? { receiptRecordedAt: row.receipt_recorded_at } : {}),
      ...(row.receipt !== null && row.receipt !== undefined
        ? { receipt: this.toReceipt(row.receipt) }
        : {})
    };
  }

  private toInputResult(row: RunInputRow, created: boolean): RunInputResult {
    const processedAt = row.processed_event_seq !== null ? row.processed_at : null;
    return {
      created,
      inputSeq: row.input_seq,
      role: row.role,
      content: row.content,
      ...(row.delivery_boundary === 'tool' ? { deliveryBoundary: 'tool' as const } : {}),
      ...(row.session_event_seq !== null ? { sessionEventSeq: row.session_event_seq } : {}),
      ...(processedAt !== null ? { processedAt } : {}),
      ...((row.legacy_processed_at != null ||
        (row.delivered_at !== null && row.session_event_seq === null)) &&
      row.processed_event_seq === null
        ? { recoveryRequired: true }
        : {})
    };
  }

  /**
   * The accepted event must be a `user/message` at exactly
   * `expectedSessionEventCount` whose user source carries this input's
   * inputId. A malformed envelope is a caller defect, not a refusal.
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
    )
      throw new Error(
        `accept input ${input.inputId} on run ${input.runId}: event envelope must be user/message` +
          ` at seq ${String(input.expectedSessionEventCount)} carrying this inputId`
      );
    return input.event;
  }
}

/** Compare only sealed ownership and destination, never a session token or an entire run digest. */
async function externalTarget(
  tx: StorageTransaction,
  runId: string,
  pin: NonNullable<ToolDispatchIntent['executionPin']>
): Promise<string | undefined> {
  const row = (
    await tx.query(
      `SELECT tenant_id, workspace_id, binding, CAST(input -> 'principal' AS TEXT) AS principal,
            CAST(input -> 'enterpriseMembership' AS TEXT) AS membership
       FROM agent_runs WHERE id = ?`,
      [runId]
    )
  ).rows[0];
  const binding = parse<ExecutionBinding>(row?.['binding']);
  if (!row || !binding || !isBindingIntact(binding)) return;
  const principal = binding.principal;
  if (
    principal.tenantId !== row['tenant_id'] ||
    principal.workspaceId !== row['workspace_id'] ||
    canonicalIntent(principal) !== canonicalIntent(parse(row['principal']))
  )
    return;
  const membership = parse<RunRecord['input']['enterpriseMembership']>(row['membership']);
  const account = principal.accountAuthentication?.accountId ?? membership?.accountId;
  const local = principal.localOwnerAuthentication?.ownerId;
  if (
    (!account && !local) ||
    (account && local) ||
    (membership && membership.accountId !== account)
  )
    return;
  const tool = binding.tools.find((t) => t.capability === pin.capability);
  if (!tool || (pin.operation && !tool.operations.includes(pin.operation))) return;
  return executionValueDigest([
    principal.tenantId,
    principal.workspaceId,
    account ? ['account', account] : ['local-owner', local],
    membership,
    tool.plugin?.installationId ?? null,
    tool.plugin?.provider?.sourceRevisionId ?? null,
    tool.connector?.connectionId ?? null,
    tool.connector?.storeBinding?.installationId ?? null
  ]);
}

function repeatsUnconfirmedOperation(row: Row, tool: string, intent: ToolDispatchIntent): boolean {
  const prior = parse<ToolDispatchIntent>(row['intent']);
  if (!prior || prior.withinWorkspace || prior.notDispatched) return false;
  // A changed optional field cannot prove a new business operation. A separate lookup has its own pin.
  if (prior.executionPin?.operation && intent.executionPin?.operation)
    return (
      prior.executionPin.capability === intent.executionPin.capability &&
      prior.executionPin.operation === intent.executionPin.operation
    );
  return row['provider_or_tool'] === tool && sameRequestArguments(prior, intent);
}

function sameRequestArguments(prior: ToolDispatchIntent, intent: ToolDispatchIntent): boolean {
  return (
    canonicalIntent(prior.arguments) === canonicalIntent(intent.arguments) ||
    canonicalIntent(prior.requestedArguments ?? prior.arguments) ===
      canonicalIntent(intent.requestedArguments ?? intent.arguments)
  );
}

function matchesToolIntent(row: CorrelationRow, expected: ToolDispatchIntent): boolean {
  if (
    row.dispatch_state === 'completed' &&
    expected.resourceCommit &&
    row.intent &&
    !('resourceCommit' in row.intent)
  ) {
    const { resourceCommit: _protocol, ...legacy } = expected;
    return canonicalIntent(row.intent) === canonicalIntent(legacy);
  }
  return canonicalIntent(row.intent) === canonicalIntent(expected);
}

/** JSON object key order is not invocation identity. */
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
