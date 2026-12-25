import type {
  ExecutionCommand,
  ExecutionReceipt,
  RunBudget,
  RunStatus,
  SideEffect,
  ToolApprovalMode
} from '@keeco/contracts';
import type {
  AttemptRecord,
  CallKind,
  CallRecord,
  CheckpointRecord,
  RunFailureCode,
  RunRecord,
  TaskRecord
} from '../domain/state.js';
import { canTransitionRun, runDeadlineExceeded } from '../domain/state.js';
import type { ExecutionBinding, ExecutionPrincipal } from '../execution/binding.js';
import type {
  ApprovalDecisionInput,
  ApprovalDecisionResult,
  CallVerdict
} from '../domain/approval.js';
import type { AcceptedRunHistory } from '../execution/history.js';
import type { RunContextReference } from '../context.js';
import type { BusinessOperationInput, BusinessOperationProof } from './business-operations.js';
import type { PriorOperationState } from '../execution/target.js';

/**
 * Persistence port for the authoritative run ledger. Every mutating operation
 * is a single transaction: call intent and outbox entry, receipt application
 * and event append, barrier restoration and generation bump all commit or
 * roll back together. Implementations must not rely on process memory as the
 * source of truth (no cross-copy coordination through Cordis events either).
 */

export interface RunScope {
  tenantId: string;
  workspaceId: string;
}

export type RunScopeSnapshot = Pick<
  RunRecord,
  'id' | 'tenantId' | 'workspaceId' | 'idempotencyKey' | 'status'
> & {
  input: Pick<RunRecord['input'], 'principal' | 'context' | 'sessionContext'>;
};

export type RunSessionSnapshot = Pick<
  RunRecord,
  'tenantId' | 'status' | 'runRole' | 'output' | 'failure'
> & {
  input: Pick<RunRecord['input'], 'principal' | 'sessionContext'>;
};

export function readRunSession(
  runs: Pick<RunStore, 'getRun' | 'getRunSession'>,
  id: string
): Promise<RunSessionSnapshot | null> {
  return runs.getRunSession ? runs.getRunSession(id) : runs.getRun(id);
}

export type RunHistoryScope = Omit<RunScopeSnapshot, 'idempotencyKey'> &
  Pick<RunRecord, 'barrier'> & {
    binding: Pick<NonNullable<RunRecord['binding']>, 'principal'> | null;
  };

export type RunAuthoritySnapshot = Omit<RunHistoryScope, 'barrier'> &
  Pick<RunRecord, 'executionKind' | 'leaseGeneration'> & {
    /** Covers the complete current binding, independently of its declared closure digest. */
    bindingProof: string | null;
  };

export type RunInputSnapshot = Pick<
  RunRecord,
  | 'id'
  | 'tenantId'
  | 'idempotencyKey'
  | 'status'
  | 'input'
  | 'leaseGeneration'
  | 'barrier'
  | 'parentRunId'
> & {
  binding: Pick<NonNullable<RunRecord['binding']>, 'closureDigest'> | null;
};

export function readRunScope(
  runs: Pick<RunStore, 'getRun' | 'getRunScope'>,
  id: string
): Promise<RunScopeSnapshot | null> {
  return runs.getRunScope ? runs.getRunScope(id) : runs.getRun(id);
}

export interface ListRunsOptions {
  limit: number;
  afterCreatedAt?: Date;
  afterRunId?: string;
  ownerId?: string;
  status?: RunStatus;
  newestFirst?: boolean;
}

/** The local executor did not prepare the current durable composition head. */
export class RunCompositionAdmissionError extends Error {
  constructor() {
    super('Published plugin composition is not ready on this execution node');
  }
}

/** Historical unbound rows cannot prove which executable version should resume them. */
export function runMatchesComposition(run: RunRecord, localPublicationId: string | null): boolean {
  return run.composition != null && run.composition.publicationId === localPublicationId;
}

/**
 * True when every capability the run sealed is executable by the local target
 * set. Runs are sealed by the submitting process's own hub, so the sealer can
 * always serve them; a process whose composition lacks a sealed capability
 * (the worker does not compose browser-use — browser resources are
 * process-local to the API, design §"一 resource 一 browser process") must
 * LEAVE the run pending for a capable process instead of claiming it and
 * failing every such call with no_execution_target.
 */
export function runToolsServableLocally(
  run: RunRecord,
  targets: readonly { canExecute(capabilityId: string): boolean }[]
): boolean {
  return run.input.tools.every((capability) =>
    targets.some((target) => target.canExecute(capability))
  );
}

/** Server-owned Session dispatch identity, committed with the Run itself. */
export interface SessionRunAdmission {
  sessionId: string;
  inputId: string;
  stopEpoch: number;
  policyRevision?: number;
  role: 'root' | 'continuation' | 'child';
  parentRunId?: string;
}

export class SessionRunAdmissionError extends Error {
  constructor(readonly reason: 'session_stopped' | 'session_busy' | 'session_input_unavailable') {
    super(reason);
    this.name = 'SessionRunAdmissionError';
  }
}

export interface SubmitRunInput extends RunScope {
  /** Original ledger evidence for a retained binding, checked again at INSERT. Never wire input. */
  bindingSource?: {
    runId: string;
    binding: ExecutionBinding;
    childBudget?: {
      sessionId: string;
      delegationId: string;
      reservation: import('../domain/state.js').ChildBudgetReservation;
    };
  };
  /** Verified target-owned attachment parts; trusted admission only, never RunSubmit wire. */
  readonly materialParts?: readonly import('@keeco/agent-protocol').ModelContentPart[];
  materialProvenance?: import('@keeco/agent-protocol').MaterialInputProvenance;
  /** Host-owned bounded authoring tool session; no autonomous model loop. */
  toolSession?: { ownerSessionId: string };
  sessionAdmission?: SessionRunAdmission;
  sessionContext?: import('../context.js').RunSessionContext;
  context?: RunContextReference;
  approvalMode?: ToolApprovalMode;
  runId: string;
  taskId: string;
  authority: string;
  idempotencyKey: string;
  idempotencyDigest: string;
  prompt: string;
  tools: string[];
  budget: RunBudget;
  /** Server-resolved execution binding; persisted in the same insert. */
  binding: ExecutionBinding | null;
  /**
   * E01 H1: the submitting principal, persisted with the run so history
   * ownership can be revalidated at every later read (never re-derived from
   * a transport cache).
   */
  principal: ExecutionPrincipal | null;
  /**
   * E01 H1: the server-VALIDATED prior-run references accepted with this
   * submission. Persisted in the same row; covered by the idempotency digest.
   */
  history: AcceptedRunHistory | null;
  /**
   * F02.1: seal which loop may advance this run at submission time. 'harness'
   * leaves the row pending for the bridge's atomic claim (initializeRun is
   * skipped); 'legacy' (the default) keeps the legacy loop's immediate
   * pending → running transition. Sealed once — a duplicate submission
   * returns the original row's kind. Writers may only seal a known member;
   * the loose unknown tail on the record type is read-side isolation.
   */
  executionKind?: 'harness' | 'legacy';
  now: Date;
}

export type SubmitOutcome =
  | { outcome: 'created'; run: RunRecord }
  | { outcome: 'duplicate'; run: RunRecord }
  | { outcome: 'conflict'; run: RunRecord };

export type WorkflowOperation = Pick<
  BusinessOperationInput,
  'operation' | 'arguments' | 'declaration'
>;
export interface WorkflowEffectEvidence {
  notDispatched?: true;
  checking?: true;
  proof?: BusinessOperationProof;
}

export interface CreateCallInput {
  businessOperation?: WorkflowOperation;
  callId: string;
  runId: string;
  kind: CallKind;
  capabilityId: string;
  capabilityVersion: string;
  input: Record<string, unknown>;
  idempotencyKey: string;
  sideEffect: SideEffect;
  deadlineAt: Date | null;
  /**
   * The permission policy's verdict for the call. Absent when nobody answered for it:
   * the ledger then lets only a read through and refuses the rest with the reason.
   */
  approvalVerdict?: CallVerdict | null;
  /** A tool absent from the sealed run receives a terminal receipt without an attempt. */
  preDispatchError?: NonNullable<CallRecord['error']>;
  now: Date;
}

export type CreateCallResult =
  | { outcome: 'created'; call: CallRecord }
  | {
      outcome: 'rejected';
      reason: 'run-missing' | 'run-not-active' | 'barrier-active' | 'budget' | 'duplicate';
    };

export interface DriverPatch {
  driverState?: unknown;
  status?: RunStatus;
  output?: string | null;
  failure?: { code: RunFailureCode; message: string } | null;
  barrier?: { active: boolean; reason: string | null; targetCheckpointId: string | null };
  event?: { type: string; payload: Record<string, unknown> };
}

/** One driver decision: state, checkpoint, calls, approvals and outbox commit together. */
export interface CommitDriverInput {
  runId: string;
  expectedVersion: number;
  expectedGeneration: number;
  patch: DriverPatch;
  calls: readonly Omit<CreateCallInput, 'runId' | 'now'>[];
  /** Captures the resulting driver state in the same transaction. */
  checkpoint?: { id: string; reason: string };
  now: Date;
}
export type CommitDriverResult =
  | {
      outcome: 'committed';
      run: RunRecord;
      calls: CallRecord[];
      checkpoint: CheckpointRecord | null;
    }
  | {
      outcome: 'rejected';
      reason:
        | 'run-missing'
        | 'run-not-active'
        | 'barrier-active'
        | 'version-conflict'
        | 'generation-conflict'
        | 'budget'
        | 'duplicate';
    };

export interface DispatchClaim {
  command: ExecutionCommand;
  attempt: AttemptRecord;
  call: CallRecord;
  run: RunRecord;
}

export type ApplyReceiptResult =
  | {
      result: 'settled';
      call: CallRecord;
      run: RunRecord;
      /** True when the run was in canceling and the last in-flight attempt just settled. */
      runFinalized: boolean;
    }
  | { result: 'duplicate'; attempt: AttemptRecord }
  | {
      result: 'archived';
      attempt: AttemptRecord;
      reason: 'stale-generation' | 'call-inactive' | 'attempt-settled';
      call: CallRecord;
    };

export type CancelResult =
  | { outcome: 'canceled'; run: RunRecord }
  | { outcome: 'canceling'; run: RunRecord }
  | { outcome: 'rejected'; reason: 'run-missing' | 'terminal' | 'version-conflict' };

export type RewindResult =
  | { outcome: 'rewound'; run: RunRecord; checkpoint: CheckpointRecord }
  | {
      outcome: 'rejected';
      reason:
        'run-missing' | 'terminal' | 'barrier-active' | 'checkpoint-missing' | 'checkpoint-foreign';
    };

/**
 * R08 (EC-06b) in-flight budget extension. 'extended' covers the
 * already-satisfied no-op and returns the final ENFORCED value (null =
 * unbounded) — callers must not need to know whether this call raised it.
 */
export type ExtendRunBudgetResult =
  | { outcome: 'extended'; runDeadlineMs: number | null }
  | { outcome: 'rejected'; reason: 'run-missing' | 'terminal' | 'version-conflict' };

export type RecoveryAction =
  | { action: 're-dispatched'; runId: string; callId: string }
  | { action: 'call-failed'; runId: string; callId: string; code: string }
  | { action: 'run-failed'; runId: string; code: RunFailureCode; message: string }
  | { action: 'run-canceled'; runId: string }
  | { action: 'skipped'; runId: string };

export interface RunEventRow {
  runId: string;
  eventSeq: number;
  eventId: string;
  type: string;
  occurredAt: Date;
  payload: Record<string, unknown>;
}

export interface EventsPage {
  events: RunEventRow[];
  /** Cursor = last delivered event sequence (0 when the page is empty). */
  cursor: number;
  head: number;
  gap: boolean;
  snapshotRequired: boolean;
}

export interface RunStore {
  /** Existing persisted Run only; a preflight binding is not acceptance evidence.
   * Implementations must also recheck bindingSource in submitRun's transaction. */
  findAcceptedBinding?(
    scope: RunScope,
    binding: ExecutionBinding
  ): Promise<{ runId: string } | null>;
  /** Exact parent binding without interactive tools, with its actual reserved child budget.
   * Implementations must fence the original binding and reservation at final INSERT. */
  findAcceptedChildBinding?(
    scope: RunScope,
    binding: ExecutionBinding,
    admission: SessionRunAdmission,
    context: import('../context.js').RunSessionContext
  ): Promise<SubmitRunInput['bindingSource'] | null>;
  /** Seal a terminal predecessor once, to one target/order, under its original Run lock. */
  sealRemoteContinuation?(
    input: import('../remote-continuation.js').SealRemoteRunContinuationInput
  ): Promise<import('../remote-continuation.js').RemoteRunContinuation>;

  changeApprovalMode?(
    input: import('../domain/approval.js').ApprovalModeChange
  ): Promise<import('../domain/approval.js').ApprovalModeChangeResult>;
  /** Optional for replacement stores: absence disables saved-input refresh.
   * Atomically archives the old input or seals executor entry under lease/input CAS. */
  transitionModelInput?(
    input: import('../model-input-recovery.js').ModelInputTransition
  ): Promise<CallRecord | null>;
  /** Durable, idempotent reservation deducted from the parent's call allowance. */
  reserveChildBudget?(
    tenantId: string,
    parentRunId: string,
    delegationId: string,
    requested: RunRecord['budget'],
    now: Date
  ): Promise<import('../domain/state.js').ChildBudgetReservation | null>;
  commitDriver(input: CommitDriverInput): Promise<CommitDriverResult>;
  decideApproval(input: ApprovalDecisionInput): Promise<ApprovalDecisionResult>;
  submitRun(input: SubmitRunInput): Promise<SubmitOutcome>;

  getRun(runId: string): Promise<RunRecord | null>;
  getRunSession?(runId: string): Promise<RunSessionSnapshot | null>;
  getRunScope?(runId: string): Promise<RunScopeSnapshot | null>;
  getRunHistoryScope?(runId: string): Promise<RunHistoryScope | null>;
  getRunAuthority?(runId: string): Promise<RunAuthoritySnapshot | null>;
  getRunInput?(runId: string): Promise<RunInputSnapshot | null>;
  /** Internal read side; callers must authorize before projecting these records. */
  listConnectionRequests(
    runId: string
  ): Promise<import('../connection-request.js').RunConnectionRequestRecord[]>;
  /** Discovery only; every result still requires current owner and Session authorization. */
  listSessionConnectionRequestRunIds(
    scope: RunScope & { sessionId: string; userId: string }
  ): Promise<string[]>;
  /** Latest three mainline harness Runs, including failures. Recheck history access before use. */
  listRecentSessionRunIds?(
    scope: RunScope & { sessionId: string; userId: string; historyFromInputSeq: number }
  ): Promise<string[]>;
  /** Persists a subordinate connection request only before native dispatch; never grants execution. */
  recordConnectionRequest(
    input: import('../connection-request.js').RecordConnectionRequestInput
  ): Promise<import('../connection-request.js').RunConnectionRequestRecord | null>;
  /** Caller supplies verified original actor; a selected reference is never a grant. */
  respondConnectionRequest(
    input: import('../connection-request.js').RespondConnectionRequestInput
  ): Promise<import('../connection-request.js').RunConnectionRequestRecord | null>;
  /** Null is stale/unavailable; absence alone permits normal resolution. */
  readPreparedConnectionRequest(
    reference: import('@keeco/contracts').NativeToolPreparationReference
  ): Promise<import('../connection-request.js').PreparedConnectionRequestObservation | null>;
  readNativeConnectionChoice(
    reference: import('@keeco/contracts').NativeToolDispatchReference
  ): Promise<import('../connection-request.js').NativeConnectionChoice | null>;
  /** Atomic native correlation + original writer observation; no legacy fallback. */
  readNativeToolDispatch(
    reference: import('@keeco/contracts').NativeToolDispatchReference
  ): Promise<import('../native-tool-dispatch.js').NativeToolDispatchSnapshot | null>;
  /** Durable attempt facts for authorization at resource execution boundaries. */
  getAttempt(attemptId: string): Promise<AttemptRecord | null>;
  claimWorkflowOperation?(
    claim: DispatchClaim,
    operation: WorkflowOperation
  ): Promise<{
    state: 'new' | PriorOperationState | 'stale' | 'invalid';
    operationId?: string;
    inputDigest?: string;
  }>;
  /** One storage snapshot fences the final authorization decision after asynchronous checks. */
  isDispatchCurrent(input: {
    runId: string;
    callId: string;
    attemptId: string;
    generation: number;
    bindingDigest: string;
  }): Promise<boolean>;
  /** Immutable per-run connector choice, retained across retries and generation changes. */
  getRunConnection(
    runId: string,
    connectorId: string
  ): Promise<import('../run-connection-binding.js').RunConnectionSelection | null>;
  getRunConnectionPin(
    runId: string,
    connectorId: string,
    scope: import('../run-connection-binding.js').RunConnectionScope
  ): Promise<import('../run-connection-binding.js').RunConnectionPin | null>;
  pinPreparedConnection(
    reference: import('@keeco/contracts').NativeToolPreparationReference,
    connectorId: string,
    connectionId: string,
    account: import('../run-connection-binding.js').RunConnectionAccount
  ): Promise<boolean>;
  /** Atomically admits the first choice or returns the existing winner; null means stale dispatch. */
  bindRunConnection(
    input: import('../run-connection-binding.js').BindRunConnectionInput
  ): Promise<import('../run-connection-binding.js').RunConnectionSelection | null>;
  /** Exact current history authority and sealed snapshot; excludes unrelated execution data. */
  getHistorySource?(
    runId: string
  ): Promise<import('../context-evidence.js').RunHistorySource | null>;
  /** Authorization and execution fence only; never transfers history or call payloads. */
  getWorkingIdentity?(
    runId: string
  ): Promise<import('../task-working-state.js').WorkingRunIdentity | null>;
  /** Current task and adopted user supplements, excluding history and call metadata. */
  getWorkingQuery?(
    runId: string
  ): Promise<Pick<
    import('../task-working-state.js').RunWorkingSnapshot,
    'run' | 'prompt' | 'inputAdoption'
  > | null>;
  /** Atomic small Run facts and tool metadata; history and raw call payloads are excluded. */
  getWorkingSnapshot?(
    runId: string
  ): Promise<import('../task-working-state.js').RunWorkingSnapshot | null>;
  /** Current Session membership/stop/delegation authority, checked before dispatch.
   * An expected Session also requires the actual row binding, not only input.sessionContext. */
  revalidateSessionRun?(
    runId: string,
    expectedSessionId?: string
  ): Promise<{ ok: true } | { ok: false; reason: string; message: string }>;

  /**
   * E01 H1 — exact (scope, idempotencyKey) lookup. The crash-window recovery
   * read (a submit that committed before its protocol binding did): finding
   * the existing run must never depend on a length-limited list scan.
   */
  getRunByIdempotency(scope: RunScope, idempotencyKey: string): Promise<RunRecord | null>;

  listRuns(scope: RunScope, options: ListRunsOptions): Promise<RunRecord[]>;

  /**
   * T8 debug quota metering: live (pending/running/canceling) session-debug
   * runs a user subject owns in this scope. Counted at the same status set
   * admission uses, so a settled run frees its slot exactly when it stops
   * being executable. Optional — absence disables quota enforcement rather
   * than blocking debug submissions.
   */
  countActiveDebugRuns?(scope: RunScope, ownerId: string): Promise<number>;

  /**
   * EC-05/S14 exit facts: live (pending/running/canceling) runs bound to one
   * session. Tenant-scoped on purpose — session_id already pins the rows, so
   * the cloud-exit planner never has to reconstruct a workspace from a
   * (tenantId, resourceKind, resourceId) fact. Same live-status triple as
   * countActiveDebugRuns: a run stops counting exactly when it can no longer
   * execute. Optional — a store without it cannot answer, and the exit-facts
   * adapter must then report the fact as UNREADABLE (null), never as zero.
   */
  countActiveRunsBySession?(tenantId: string, sessionId: string): Promise<number>;

  getTask(taskId: string): Promise<TaskRecord | null>;

  /**
   * Optimistic driver write: applies the patch only while the stored
   * driverVersion still equals expectedVersion, validating status transitions
   * with the pure domain rules. Returns null when the version moved.
   */
  advanceDriver(
    runId: string,
    expectedVersion: number,
    patch: DriverPatch,
    now: Date
  ): Promise<RunRecord | null>;

  saveCheckpoint(input: {
    id: string;
    runId: string;
    generation: number;
    state: unknown;
    reason: string;
    now: Date;
  }): Promise<CheckpointRecord>;

  getCheckpoint(checkpointId: string): Promise<CheckpointRecord | null>;

  /** Checkpoints of a run, oldest first — the rewind target menu. */
  listCheckpoints(runId: string, limit?: number): Promise<CheckpointRecord[]>;

  createCall(input: CreateCallInput): Promise<CreateCallResult>;

  listCalls(
    runId: string,
    statuses?: CallRecord['status'][],
    filter?: { kind: CallRecord['kind']; generation: number; round: number }
  ): Promise<CallRecord[]>;
  /** Successful tool evidence only, scoped to this Run. Exact ledger ID wins;
   * provider call aliases must be unique, otherwise throw tool_result_ambiguous.
   * Storage lookup only: callers must enforce current Run/source authorization. */
  readToolEvidence?(
    runId: string,
    callId: string
  ): Promise<import('../tool-evidence.js').RunToolEvidence | null>;
  /** Ordered successful native receipts only. A partial batch requires individual verification. */
  readNativeToolEvidenceBatch?(
    runId: string,
    callIds: readonly string[]
  ): Promise<readonly import('../tool-evidence.js').RunToolEvidence[] | null>;
  /** Exact native failure rendering for input verification and diagnostic paging,
   * never successful source evidence. Callers enforce Run/source authorization. */
  readNativeToolFailure?(
    runId: string,
    callId: string
  ): Promise<import('../tool-evidence.js').RunToolEvidence | null>;
  /** Only names from committed native discovery calls, newest first. */
  listNativeDiscoveredTools?(runId: string): Promise<string[]>;
  /** How much sealed history this Run's model requests use. Null before its first request. */
  readNativeHistoryBoundary?(
    runId: string
  ): Promise<{ withheld?: import('../context-evidence.js').WithheldHistory } | null>;
  /** The last request of a native Run's own conversation, as its kernel recorded it. */
  readNativeLastRequest?(runId: string): Promise<Record<string, unknown> | null>;
  /** Successful native calls by last use. Names confer no visibility or execution rights. */
  listNativeUsedTools?(runId: string): Promise<string[]>;
  /** Arguments of the successful native calls of these tools in every Run of the Run's Session. */
  listSessionNativeToolCalls?(
    runId: string,
    tools: readonly string[]
  ): Promise<Array<{ tool: string; arguments: Record<string, unknown> }>>;
  /** Read-only successful native dispatch receipts from the same Run ledger. */
  listNativeToolResults?(
    runId: string,
    tools?: readonly string[]
  ): Promise<
    Array<{
      callId: string;
      tool: string;
      arguments: Record<string, unknown>;
      value: unknown;
      recordedAt: Date;
    }>
  >;

  /**
   * Atomically claims the next dispatchable outbox entry and opens an attempt.
   * `selectTarget` chooses the execution target for the claimed call inside
   * the claim transaction: the chosen id is what the attempt row and
   * the command carry, so attempt.targetId always names the real target.
   * Returning null records 'unassigned' — the caller refuses the call with
   * zero execution. Absent selector defaults to the local-trusted target.
   */
  claimDispatch(input: {
    workerId: string;
    leaseTtlMs: number;
    now: Date;
    skipUnserviceable?: boolean;
    canServeRun?: (run: RunRecord) => boolean;
    /** Advisory pre-claim check. The executor revalidates immediately before dispatch. */
    canAdvance?: (run: Pick<RunRecord, 'id' | 'tenantId' | 'idempotencyKey'>) => Promise<boolean>;
    recheckApproval?: (
      run: RunRecord,
      call: CallRecord
    ) => Promise<import('../domain/approval.js').CallVerdict | null>;
    selectTarget?: (info: { call: CallRecord; run: RunRecord }) => {
      id: string;
      kind: 'local-trusted' | 'sandbox' | 'remote-device';
    } | null;
  }): Promise<DispatchClaim | null>;

  /**
   * O05 lease renewal: extends an in-flight attempt's lease while its worker
   * is genuinely still executing, so a long model/tool call is never falsely
   * recovered mid-flight. Renewal is generation-fenced and refuses to revive
   * an already-expired lease (recovery owns expired attempts) or an attempt
   * whose run/call left the dispatch path (cancel, rewind, recovery). `false`
   * tells the executor it no longer owns the attempt and must stop — the
   * receipt it eventually produces will be archived by the F2 rule.
   */
  renewDispatchLease(input: {
    attemptId: string;
    generation: number;
    leaseTtlMs: number;
    now: Date;
  }): Promise<boolean>;
  /** Relinquish an owned attempt only after its executor and renewals stopped.
   * Recovery still decides whether the recorded side effect can be retried. */
  releaseDispatchLease(input: {
    attemptId: string;
    generation: number;
    now: Date;
  }): Promise<boolean>;

  /**
   * F2 rule: a receipt settles its attempt, but only the current lease
   * generation on an active call advances run state. Everything else is
   * archived as fact without advancing.
   */
  applyReceipt(input: {
    attemptId: string;
    receipt: ExecutionReceipt;
    evidence?: WorkflowEffectEvidence;
    authorization?: { subject: string };
    now: Date;
  }): Promise<ApplyReceiptResult>;

  cancelRun(runId: string, now: Date, expectedVersion?: number): Promise<CancelResult>;

  /**
   * R08 (EC-06b): monotonic in-flight budget extension on a live run.
   * Raises the ENFORCED budget (run.budget.runDeadlineMs — the column the
   * deadline guard reads, NOT the immutable input the idempotency digest
   * covers) to at least minRunDeadlineMs; never lowers; null (unbounded)
   * stays unbounded. Bumps driver_version and emits 'run.budget_extended'
   * in the same transaction. Optional — absence disables delegation budget
   * extension (the 06b ruling stands: a renewal widens the authorization
   * window while the granted budget stays as submitted). If a future
   * renewal grants new MONEY, the frozen (a) rule applies — a NEW
   * per-segment reservation, never a mutable one (see the R08 freeze note
   * in the delegation budget ledger).
   */
  extendRunBudget?(
    runId: string,
    minRunDeadlineMs: number,
    now: Date
  ): Promise<ExtendRunBudgetResult>;

  /**
   * R09.2: explicit terminal refusal for a run an entry cannot legitimately
   * route (a new-architecture run whose sealed model binding resolves to
   * nothing). Only a still-pending run refuses — anything else already has an
   * owner or a terminal state, and the caller learns it was late instead of
   * stamping over live work. The refusal is an event-sourced terminal fact,
   * never a silent legacy handoff.
   */
  refuseQueuedRun(
    runId: string,
    now: Date,
    failure: { code: RunFailureCode; message: string }
  ): Promise<{ refused: boolean }>;

  /**
   * F3 rule: run-level rewind barrier. Bumps the lease generation, voids
   * in-flight work of the old branch and restores the checkpointed driver
   * state in one transaction.
   */
  rewindRun(runId: string, checkpointId: string, now: Date): Promise<RewindResult>;

  /** Lease/deadline recovery scan. Unknown external effects are never retried. */
  recoverExpired(input: {
    now: Date;
    limit: number;
    canServeRun?: (run: RunRecord) => boolean;
  }): Promise<RecoveryAction[]>;

  /**
   * Active run IDs, oldest first. Recovery pages walk immutable IDs backwards
   * so a waiting run cannot occupy the first page forever, and new arrivals
   * cannot indefinitely extend a pass.
   */
  listActiveRunIds(limit: number, page?: { beforeId: string | undefined }): Promise<string[]>;

  appendEvent(
    runId: string,
    event: { type: string; payload: Record<string, unknown> },
    now: Date
  ): Promise<RunEventRow>;

  listEvents(runId: string, afterSequence: number, limit: number): Promise<EventsPage>;
}

/** Shared validation used by both store implementations. */
export function assertTransition(from: RunStatus, to: RunStatus): void {
  if (!canTransitionRun(from, to)) throw new Error(`Illegal run transition ${from} -> ${to}`);
}

/** Identical admission for both stores, evaluated while holding the run write lock. */
export function driverCommitRefusal(
  run: RunRecord | null,
  input: CommitDriverInput
): Extract<CommitDriverResult, { outcome: 'rejected' }>['reason'] | null {
  if (!run) return 'run-missing';
  if (run.driverVersion !== input.expectedVersion) return 'version-conflict';
  if (run.leaseGeneration !== input.expectedGeneration) return 'generation-conflict';
  if (run.status !== 'pending' && run.status !== 'running') return 'run-not-active';
  if (run.barrier.active || input.patch.barrier?.active) return 'barrier-active';
  const status = input.patch.status ?? run.status;
  if (status !== run.status) assertTransition(run.status, status);
  if (input.calls.length && status !== 'running') return 'run-not-active';
  if (
    new Set(input.calls.map((call) => call.callId)).size !== input.calls.length ||
    new Set(input.calls.map((call) => call.idempotencyKey)).size !== input.calls.length
  )
    return 'duplicate';
  return null;
}

/** Check only after duplicate lookup: replaying an existing intent consumes no budget. */
export function driverCommitBudgetExceeded(run: RunRecord, input: CommitDriverInput): boolean {
  return (
    input.calls.length > 0 &&
    ((run.budget.maxCalls !== null &&
      run.usage.callsCreated + (run.usage.childCallsReserved ?? 0) + input.calls.length >
        run.budget.maxCalls) ||
      runDeadlineExceeded(run, input.now))
  );
}
