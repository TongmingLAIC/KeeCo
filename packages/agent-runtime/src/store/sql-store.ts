import {
  isStorageResultLimit,
  ownsExecution,
  StorageEngineError,
  type EngineStatement,
  type EngineValue,
  type GuardStatement,
  type StorageEngine,
  type StorageTransaction
} from '@keeco/storage/driver';
import type { z } from 'zod';
import {
  PeerSessionBindingSchema,
  PeerTaskLimitsSchema,
  catalogDiscoveryTools,
  parseConnectorCapability,
  type ExecutionCommand,
  type ExecutionReceipt,
  type NativeToolDispatchReference,
  type NativeToolPreparationReference
} from '@keeco/contracts';
import { newEntityId } from '@keeco/ids';
import type { WithheldHistory } from '../context-evidence.js';
import { loadModelInputs } from './model-input-parts.js';
import {
  claimBusinessOperation,
  prepareBusinessOperation,
  settleBusinessOperation
} from './business-operations.js';
import { toolUserArguments } from '../domain/toolInput.js';
import { nativeDiscoveryNames, releasedToolNames } from '../native-discovery.js';
import { sha256Hex } from '@keeco/contracts/sha256';
import { requireDefaultAgentRuntimeHash } from '../platform-facilities.js';
import { GRAPH_DRIVER_VERSION } from '../graph/driver-state.js';
import { graphDeadlineAfterApproval } from '../graph/deadline.js';
import {
  admitConnectionRequest,
  admitConnectionResponse,
  ConnectionRequestDismissed,
  connectionRequestTarget,
  nativeConnectionChoiceSnapshot,
  preparedConnectionRequestSnapshot,
  toConnectionRequest,
  type NativeConnectionChoice,
  type PreparedConnectionRequestObservation,
  type RecordConnectionRequestInput,
  type RespondConnectionRequestInput,
  type RunConnectionRequestRecord
} from '../connection-request.js';
import {
  nativeToolDispatchSnapshot,
  type NativeToolDispatchSnapshot
} from '../native-tool-dispatch.js';
import {
  compatiblePin,
  connectionPinScope,
  legacyConnectionPin,
  nativeRunConnectionAdmission,
  runConnectionAdmission,
  RunConnectionOperationConflict,
  type BindRunConnectionInput,
  type RunConnectionAccount,
  type RunConnectionPin,
  type RunConnectionScope,
  type RunConnectionSelection
} from '../run-connection-binding.js';
import {
  claimModelInput,
  modelInputDeadlineMs,
  modelInputTransition,
  type ModelInputTransition
} from '../model-input-recovery.js';
import {
  nativeWorkingInputAdoption,
  workingRunIdentity,
  type NativeWorkingInputFact,
  type RunWorkingSnapshot,
  type WorkingCallFact,
  type WorkingRunIdentity
} from '../task-working-state.js';
import {
  legacyToolEvidence,
  nativeFailureInfo,
  nativeToolEvidence,
  type RunToolEvidence
} from '../tool-evidence.js';
import { runHistorySource, type RunHistorySource } from '../context-evidence.js';
import {
  checkAttemptBudget,
  checkCallBudget,
  isTerminalRun,
  planChildBudget,
  runDeadlineAt,
  runDeadlineExceeded
} from '../domain/state.js';
import type {
  AttemptRecord,
  CallRecord,
  CheckpointRecord,
  ChildBudgetReservation,
  ExecutionKind,
  RunFailureCode,
  RunRecord,
  TaskRecord
} from '../domain/state.js';
import {
  approvalFromVerdict,
  checkApprovalModeChange,
  decideCallApproval,
  recheckUnstartedCallApproval,
  shouldRecheckCallApproval,
  type ApprovalDecisionInput,
  type ApprovalDecisionResult,
  type ApprovalModeChange,
  type ApprovalModeChangeResult,
  type CallVerdict
} from '../domain/approval.js';
import {
  assertTransition,
  driverCommitBudgetExceeded,
  driverCommitRefusal,
  RunCompositionAdmissionError,
  SessionRunAdmissionError
} from './port.js';
import type {
  ApplyReceiptResult,
  CancelResult,
  CommitDriverInput,
  CommitDriverResult,
  CreateCallInput,
  CreateCallResult,
  DispatchClaim,
  DriverPatch,
  EventsPage,
  ExtendRunBudgetResult,
  ListRunsOptions,
  RecoveryAction,
  RewindResult,
  RunEventRow,
  RunScope,
  RunScopeSnapshot,
  RunSessionSnapshot,
  RunHistoryScope,
  RunAuthoritySnapshot,
  RunInputSnapshot,
  RunStore,
  WorkflowOperation,
  WorkflowEffectEvidence,
  SessionRunAdmission,
  SubmitOutcome,
  SubmitRunInput
} from './port.js';
import {
  joinedRequest,
  legacyDispatchQuery,
  nativeDispatchQuery,
  nativePreparationQuery
} from './native-dispatch-sql.js';
import { requireDefaultAgentRuntimeDeepEqual } from '../platform-facilities.js';
import {
  readRemoteRunContinuation,
  sealRemoteRunContinuation,
  type RemoteRunContinuation,
  type SealRemoteRunContinuationInput
} from '../remote-continuation.js';
import {
  enterpriseTenant,
  sessionEnterpriseMember,
  type CommitGuardStatement,
  type SessionLedger,
  type SessionVerdict
} from './session-ledger.js';
import { discussionReviewGuard } from './discussion-review.js';
import { blockingQuestionSql } from './blocking-question.js';
import { recordCallResources, type ResourceUses } from './call-resources.js';
import { dispatchedEarlierSql, releasedRunSql, sentNowInputSql } from './queue-position.js';
import {
  buildExecutionBinding,
  isBindingIntact,
  type ExecutionBinding
} from '../execution/binding.js';
import type { RunSessionContext } from '../context.js';

type Row = Record<string, EngineValue>;
type Executor = Pick<StorageTransaction, 'query'>;

/** The prepared composition a host serves Runs from; published nodes also name their fenced owner. */
export type RunCompositionAdmission =
  | {
      /** Same scope passed to SqlCompositionPublicationStore.publish. */
      scope: string;
      localPublicationId: null;
      /** Static API nodes may serve multiple workspaces. */
      scopeFor?: (tenantId: string, workspaceId: string) => string;
      owner?: never;
    }
  | {
      scope: string;
      localPublicationId: string;
      /** Published nodes must prove every Run belongs to their exact scope. */
      scopeFor: (tenantId: string, workspaceId: string) => string;
      /** Fenced receipt for the exact prepared local publication. */
      owner?: { ownerId: string; fence: number; role?: 'api' | 'worker' };
    };

/**
 * A host's authorization of an approval decision on `call`: whatever slow
 * work it needs, then the writes that commit with the decision, if any.
 */
export type ApprovalAuthorization = (
  run: RunRecord,
  call: CallRecord,
  outcome: 'decided' | 'duplicate'
) => Promise<((tx: StorageTransaction) => Promise<void>) | undefined | void>;

export interface SqlRunStoreOptions {
  composition?: RunCompositionAdmission | undefined;
  /** Whether the caller is inside a transaction of the host that this store's writes join. */
  hostTransaction?: (() => boolean) | undefined;
  /** The Session tables beside the ledger. Without them a Session Run is refused. */
  sessions?: SessionLedger | undefined;
  /** Kept in `agent_call_resources` with every call this store settles. */
  resourceUses?: ResourceUses | undefined;
  /** The host's judgment of a peer authorization that a Session input carries. */
  peerSession?: ((on: Executor, evidence: unknown) => Promise<boolean>) | undefined;
  /**
   * Statements of the host's resource commit fence whose truth depends on the
   * host's clock at the commit: the native dispatch lease, and a deadline.
   */
  commitFence?:
    | {
        dispatch(reference: NativeToolDispatchReference): CommitGuardStatement;
        before(deadline: string): CommitGuardStatement;
      }
    | undefined;
}

export type PeerSessionBinding = z.infer<typeof PeerSessionBindingSchema>;

/**
 * The peer grant unit's judgment of a device's access to a Session. `guard`
 * decides inside the committing transaction and holds what it read until the
 * commit; `hold` gives the same decision as guards a host commit fence re-runs,
 * with the instant the access lapses, or null when it does not hold now.
 */
export interface PeerSessionAccess {
  guard(tx: StorageTransaction, binding: PeerSessionBinding, action: string): Promise<boolean>;
  hold(
    on: Pick<StorageTransaction, 'query' | 'now'>,
    binding: PeerSessionBinding,
    action: string
  ): Promise<{ guards: readonly GuardStatement[]; expiresAt: string | null } | null>;
}

/** The host's live judgment of a peer authorization outside a transaction, and its grant unit's. */
interface PeerSessionJudges {
  check: (evidence: unknown) => Promise<boolean>;
  access?: PeerSessionAccess | undefined;
}

const PEER_SESSION_ACTION = 'input.submit';

type Value = EngineValue | undefined;

const text = (value: Value): string => String(value);
const nullableText = (value: Value): string | null => (value == null ? null : String(value));
const num = (value: Value): number => (value == null ? 0 : Number(value));
const parse = <T>(value: Value): T | null =>
  value == null ? null : (JSON.parse(String(value)) as T);
const date = (value: Value): Date => new Date(String(value));

/** NULL reads as 'legacy'; any other value passes through, so neither loop claims an unknown kind. */
const decodeExecutionKind = (value: Value): ExecutionKind =>
  value == null || value === 'legacy' ? 'legacy' : String(value);

export const toRun = (row: Row): RunRecord => ({
  id: text(row['id']),
  tenantId: text(row['tenant_id']),
  workspaceId: text(row['workspace_id']),
  idempotencyKey: text(row['idempotency_key']),
  idempotencyDigest: text(row['idempotency_digest']),
  binding: parse(row['binding']),
  composition:
    row['composition_generation'] == null
      ? null
      : {
          publicationId: nullableText(row['composition_publication_id']),
          generation: num(row['composition_generation'])
        },
  executionKind: decodeExecutionKind(row['execution_kind']),
  authority: text(row['authority']),
  status: text(row['status']) as RunRecord['status'],
  input: parse(row['input'])!,
  approvalPolicy: parse(row['approval_policy']),
  output: nullableText(row['output']),
  failure: parse(row['failure']),
  budget: parse(row['budget'])!,
  usage: parse(row['usage'])!,
  leaseGeneration: num(row['lease_generation']),
  barrier: parse(row['barrier'])!,
  driverState: parse(row['driver_state']),
  driverVersion: num(row['driver_version']),
  ...(row['session_id'] != null
    ? {
        sessionId: text(row['session_id']),
        parentRunId: nullableText(row['parent_run_id']),
        ...(row['run_role'] == null
          ? {}
          : { runRole: text(row['run_role']) as NonNullable<RunRecord['runRole']> }),
        sessionStopEpoch: row['session_stop_epoch'] == null ? null : num(row['session_stop_epoch']),
        sealedStrategy: nullableText(row['sealed_strategy'])
      }
    : {}),
  createdAt: date(row['created_at']),
  updatedAt: date(row['updated_at'])
});

export const toCall = (row: Row): CallRecord => ({
  approval: parse(row['approval']),
  id: text(row['id']),
  runId: text(row['run_id']),
  taskId: text(row['task_id']),
  kind: text(row['kind']) as CallRecord['kind'],
  status: text(row['status']) as CallRecord['status'],
  capabilityId: text(row['capability_id']),
  capabilityVersion: text(row['capability_version']),
  input: parse(row['input'])!,
  idempotencyKey: text(row['idempotency_key']),
  generation: num(row['generation']),
  attemptCount: num(row['attempt_count']),
  sideEffect: text(row['side_effect']) as CallRecord['sideEffect'],
  deadlineAt: row['deadline_at'] == null ? null : date(row['deadline_at']),
  result: parse(row['result']),
  error: parse(row['error']),
  createdAt: date(row['created_at']),
  updatedAt: date(row['updated_at'])
});

export const toAttempt = (row: Row): AttemptRecord => ({
  id: text(row['id']),
  callId: text(row['call_id']),
  runId: text(row['run_id']),
  generation: num(row['generation']),
  targetId: text(row['target_id']),
  status: text(row['status']) as AttemptRecord['status'],
  leaseExpiresAt: date(row['lease_expires_at']),
  dispatchedAt: date(row['dispatched_at']),
  settledAt: row['settled_at'] == null ? null : date(row['settled_at']),
  receipt: parse(row['receipt'])
});

export const toCheckpoint = (row: Row): CheckpointRecord => ({
  id: text(row['id']),
  runId: text(row['run_id']),
  generation: num(row['generation']),
  state: parse(row['state']),
  reason: text(row['reason']),
  createdAt: date(row['created_at'])
});

export const toEvent = (row: Row): RunEventRow => ({
  runId: text(row['run_id']),
  eventSeq: num(row['event_seq']),
  eventId: text(row['event_id']),
  type: text(row['type']),
  occurredAt: date(row['occurred_at']),
  payload: parse(row['payload'])!
});

function readSteers(value: unknown): { inputId: string; text: string }[] {
  if (value == null) return [];
  if (!Array.isArray(value)) throw new Error('Invalid stored steer list');
  return value.map((entry: unknown) => {
    if (
      !entry ||
      typeof entry !== 'object' ||
      !('inputId' in entry) ||
      typeof entry.inputId !== 'string' ||
      !('text' in entry) ||
      typeof entry.text !== 'string'
    )
      throw new Error('Invalid stored steer');
    return { inputId: entry.inputId, text: entry.text };
  });
}

/** The driver-state header contract of isDriverState; adoption payloads are validated by the reducer. */
function driverAdoption(driverState: unknown): RunWorkingSnapshot['inputAdoption'] {
  const state =
    driverState !== null && typeof driverState === 'object'
      ? (driverState as Record<string, unknown>)
      : null;
  const valid =
    state !== null &&
    (state.version === undefined || state.version === null || typeof state.version === 'number') &&
    typeof state.iteration === 'number' &&
    Array.isArray(state.transcript) &&
    Array.isArray(state.pendingTools) &&
    (state.phase === 'model' || state.phase === 'tools' || state.phase === 'done') &&
    (state.finalOutput === null || typeof state.finalOutput === 'string');
  return valid
    ? {
        coverage: 'driver-recorded',
        adopted: readSteers(state.adoptedSteers),
        pending: readSteers(state.pendingSteers)
      }
    : { coverage: 'unavailable', adopted: [], pending: [] };
}

const BINDING_PRINCIPAL_COLUMNS = `CASE WHEN binding <> 'null' THEN 1 ELSE 0 END AS has_binding,
  CAST(binding -> 'principal' AS TEXT) AS binding_principal`;

function bindingPrincipal(row: Row): WorkingRunIdentity['binding'] {
  if (!num(row['has_binding'])) return null;
  // A missing principal and an explicit JSON null must match the full binding read.
  const raw = row['binding_principal'];
  const principal = raw == null ? undefined : parse<ExecutionBinding['principal']>(raw);
  return { principal: principal! };
}

const WORKING_IDENTITY = `id, tenant_id, workspace_id, status, execution_kind, driver_version,
  lease_generation, ${BINDING_PRINCIPAL_COLUMNS}`;
const WORKING_COLUMNS = `${WORKING_IDENTITY}, input`;
type WorkingInput = WorkingRunIdentity['input'];
type WorkingSession = NonNullable<WorkingInput['sessionContext']>;
const SESSION_FIELDS = [
  'sessionId',
  'sourceInputSeq',
  'policyRevision',
  'digest',
  'answeringInputSeq',
  'parentRunId',
  'continuationRunId'
] as const satisfies readonly (keyof WorkingSession)[];
const IDENTITY_COLUMNS = `${WORKING_IDENTITY},
  CAST(input -> 'principal' AS TEXT) AS principal,
  CAST(input -> 'context' AS TEXT) AS context,
  CASE WHEN CAST(input -> 'sessionContext' AS TEXT) NOT IN ('null', 'false', '0', '""')
    THEN 1 ELSE 0 END AS has_session,
  ${SESSION_FIELDS.map((key) => `CAST(input -> 'sessionContext' -> '${key}' AS TEXT) AS "${key}"`).join(', ')}`;

function workingIdentity(
  row: Row,
  input: WorkingInput = parse<WorkingInput>(row['input'])!
): WorkingRunIdentity {
  return workingRunIdentity({
    id: text(row['id']),
    tenantId: text(row['tenant_id']),
    workspaceId: text(row['workspace_id']),
    status: text(row['status']) as RunRecord['status'],
    executionKind: decodeExecutionKind(row['execution_kind']),
    driverVersion: num(row['driver_version']),
    leaseGeneration: num(row['lease_generation']),
    binding: bindingPrincipal(row),
    input
  });
}

const placeholders = (count: number) => Array.from({ length: count }, () => '?').join(', ');

const iso = (value: Date): string => value.toISOString();
const json = (value: unknown): string => JSON.stringify(value);

const sessionDenied = (reason: string): SessionVerdict => ({
  ok: false,
  reason,
  message: '会话执行授权已失效，已停止继续派发。'
});

const PEER_REVOKED: SessionVerdict = {
  ok: false,
  reason: 'peer_session_authorization_revoked',
  message: '远端会话授权已失效，已停止继续派发。'
};

const PEER_UNAVAILABLE: SessionVerdict = {
  ok: false,
  reason: 'peer_session_authorization_unavailable',
  message: '暂时无法核验远端会话授权，请恢复连接后重试。'
};

/**
 * The legacy loop's durable exclusion: a run sealed 'harness' and any run
 * with a session mapping row, live or released, belong to the bridge for
 * good. 'legacy' matches exactly, so an unknown sealed kind is claimed by
 * neither loop.
 */
const bridgeExclusion = (alias: '' | 'r.'): string =>
  `AND (${alias}execution_kind IS NULL OR ${alias}execution_kind = 'legacy')
   AND NOT EXISTS (SELECT 1 FROM agent_session_mappings brm WHERE brm.run_id = ${alias}id)`;

const IN_FLIGHT =
  "SELECT 1 AS live FROM agent_attempts WHERE run_id = ? AND status = 'in-flight' LIMIT 1";

type DispatchClaimInput = Parameters<RunStore['claimDispatch']>[0];

/** An intended call of the running Run's current generation. */
const dispatchable = (call: Row, run: Row): boolean =>
  call['status'] === 'intended' &&
  run['status'] === 'running' &&
  !parse<RunRecord['barrier']>(run['barrier'])!.active &&
  num(call['generation']) === num(run['lease_generation']);

/** What an approval recheck reads of the call and its Run. */
const CALL_RECHECK_COLUMNS = ['status', 'approval', 'input', 'generation', 'capability_id'];
const RUN_RECHECK_COLUMNS = [
  'status',
  'barrier',
  'lease_generation',
  'driver_version',
  'approval_policy',
  'binding',
  'input'
];

const sameColumns = (left: Row, right: Row, columns: readonly string[]): boolean =>
  columns.every((column) => (left[column] ?? null) === (right[column] ?? null));

/** The latest instant a deadline-free Run is treated as live until. */
const MAX_DEADLINE = 253402300799000;

const dispatchRow = (row: Row) => ({
  native_intent: row['native_intent'],
  native_lease_expires_at: text(row['native_lease_expires_at'])
});

/**
 * The run ledger written once against the storage engine. The host supplies
 * the engine: PostgreSQL on the Web host and worker, SQLite on the desktop and
 * mobile hosts.
 */
export class SqlRunStore {
  protected composition: RunCompositionAdmission | undefined;
  protected runAdmitted = false;

  constructor(
    protected readonly engine: StorageEngine,
    protected readonly options: SqlRunStoreOptions = {}
  ) {
    const composition = options.composition;
    if (
      composition?.localPublicationId != null &&
      (!composition.scope.trim() || !composition.scopeFor)
    )
      throw new Error('Published RunStore requires an exact scope resolver');
    this.composition = composition;
  }

  /** Bind the prepared API receipt before this store accepts its first Run. */
  bindPublishedApiOwner(owner: { ownerId: string; fence: number; role: 'api' }): void {
    const admission = this.composition;
    if (
      this.runAdmitted ||
      !admission ||
      admission.localPublicationId === null ||
      admission.owner ||
      owner.role !== 'api'
    )
      throw new Error('Published API owner cannot be bound to this RunStore');
    this.composition = { ...admission, owner };
  }

  private peerJudges: PeerSessionJudges | undefined;

  /**
   * Binds the host's judgment of peer Session authorizations and, where the
   * peer grants share this database, their unit's access port. The returned
   * function unbinds them while they are still the bound ones.
   */
  bindPeerSessionAuthorization(
    check: PeerSessionJudges['check'],
    access?: PeerSessionAccess
  ): () => void {
    const judges = { check, access };
    this.peerJudges = judges;
    return () => {
      if (this.peerJudges === judges) this.peerJudges = undefined;
    };
  }

  /**
   * Whether the judges that run inside `tx` allow a peer authorization;
   * undefined when none can.
   */
  private async peerAllowedIn(
    tx: StorageTransaction,
    evidence: unknown
  ): Promise<boolean | undefined> {
    let judged: boolean | undefined;
    const peerSession = this.options.peerSession;
    if (peerSession) {
      if (!(await peerSession(tx, evidence))) return false;
      judged = true;
    }
    const access = this.peerJudges?.access;
    if (access) {
      const binding = PeerSessionBindingSchema.safeParse(evidence);
      if (!binding.success || !(await access.guard(tx, binding.data, PEER_SESSION_ACTION)))
        return false;
      judged = true;
    }
    return judged;
  }

  /**
   * The Session verdict as `tx` reads it. A peer authorization is judged by
   * every judge that runs inside `tx`; with `deferPeer` its evidence is also
   * returned for the caller's judge outside it, which alone may then judge.
   */
  private async sessionAuthority(
    tx: StorageTransaction,
    runId: string,
    expectedSessionId: string | undefined,
    deferPeer: boolean
  ): Promise<{ verdict: SessionVerdict; peer?: unknown }> {
    const ledger = this.options.sessions;
    let observed: Awaited<ReturnType<SessionLedger['revalidate']>>;
    if (ledger) observed = await ledger.revalidate(tx, runId, expectedSessionId);
    else {
      const row = (await tx.query('SELECT session_id FROM agent_runs WHERE id = ?', [runId]))
        .rows[0];
      const reason = !row
        ? 'run_missing'
        : expectedSessionId !== undefined && row['session_id'] !== expectedSessionId
          ? 'session_binding_mismatch'
          : row['session_id'] == null
            ? null
            : 'session_ledger_unavailable';
      observed = { verdict: reason ? sessionDenied(reason) : { ok: true }, peer: null };
    }
    if (!observed.verdict.ok || !observed.peer) return { verdict: observed.verdict };
    const { evidence, sessionId } = observed.peer;
    const bound =
      evidence !== null && typeof evidence === 'object' && !Array.isArray(evidence)
        ? (evidence as Record<string, unknown>)['sessionId']
        : undefined;
    if (bound !== sessionId) return { verdict: PEER_REVOKED };
    const allowed = await this.peerAllowedIn(tx, evidence);
    if (allowed === false) return { verdict: PEER_REVOKED };
    if (deferPeer) return { verdict: observed.verdict, peer: evidence };
    return { verdict: allowed ? observed.verdict : PEER_UNAVAILABLE };
  }

  /** The live Session authority of a Run, membership, stop and delegation included; a Run of no Session passes. */
  async revalidateSessionRun(runId: string, expectedSessionId?: string): Promise<SessionVerdict> {
    const batch = await this.options.sessions?.revalidateBatch(
      this.engine,
      runId,
      expectedSessionId
    );
    if (batch) return batch;
    const check = this.peerJudges?.check;
    if (!check)
      return this.engine.transact((tx) =>
        this.revalidateSessionRunIn(tx, runId, expectedSessionId)
      );
    const observed = await this.engine.transact((tx) =>
      this.sessionAuthority(tx, runId, expectedSessionId, true)
    );
    if (!observed.verdict.ok || observed.peer === undefined) return observed.verdict;
    return (await check(observed.peer)) ? observed.verdict : PEER_REVOKED;
  }

  /**
   * `revalidateSessionRun` on the caller's transaction, so its decision
   * commits with what `tx` writes. A peer authorization is judged inside `tx`
   * alone, and refused where no judge can run there.
   */
  async revalidateSessionRunIn(
    tx: StorageTransaction,
    runId: string,
    expectedSessionId?: string
  ): Promise<SessionVerdict> {
    return (await this.sessionAuthority(tx, runId, expectedSessionId, false)).verdict;
  }

  /**
   * The commit guards that hold the accepted Session input of an admitted
   * native local operation; with a peer subject, also the peer grant unit's
   * guards of that authorization and its expiry. Null when either is unavailable.
   */
  async nativeSessionSubjectGuards(
    run: RunRecord,
    residentCall = false
  ): Promise<CommitGuardStatement[] | null> {
    const subject = (await this.options.sessions?.nativeSubjectGuards(run, residentCall)) ?? null;
    const peer = run.input.principal?.peerAccess;
    if (!peer) return subject;
    // Only a grant authority in this database can protect the resource commit.
    const access = this.peerJudges?.access;
    const fence = this.options.commitFence;
    const binding = PeerSessionBindingSchema.safeParse(peer);
    if (!subject?.length || !access || !fence || !binding.success) return null;
    const hold = await access.hold(this.engine, binding.data, PEER_SESSION_ACTION);
    if (!hold) return null;
    return [
      ...subject,
      ...hold.guards.map((guard) => ({
        sql: guard.sql,
        params: [...(guard.params ?? [])],
        expectRows: guard.expectRows,
        beforeCommit: true as const
      })),
      ...(hold.expiresAt === null
        ? []
        : [{ ...fence.before(hold.expiresAt), beforeCommit: true as const }])
    ];
  }

  /**
   * The host commit-fence guards for a resource write of a native tool
   * dispatch: the dispatch itself, the approval policy, the Session authority
   * as it reads now, the subject a task or automation lane relies on, and the
   * Run deadline.
   */
  async nativeUseGuards(
    reference: NativeToolDispatchReference,
    subjectPolicy?: (run: RunRecord) => Promise<readonly CommitGuardStatement[] | null>
  ): Promise<CommitGuardStatement[]> {
    const run = await this.getRun(reference.runId);
    if (
      !run ||
      !(await this.readNativeToolDispatch(reference)) ||
      !(await this.revalidateSessionRun(run.id)).ok
    )
      throw new Error('native_tool_dispatch_stale');
    if (run.input.principal?.peerAccess)
      throw new Error('application_execution_subject_unavailable');
    const needsSubject =
      run.input.sessionContext?.executionOptions?.taskMode ||
      run.input.principal?.source === 'automation';
    const subjectGuards = needsSubject
      ? ((await this.nativeSessionSubjectGuards(run)) ?? (await subjectPolicy?.(run)))
      : undefined;
    if (needsSubject && !subjectGuards?.length)
      throw new Error('application_execution_subject_unavailable');
    const fence = this.options.commitFence;
    if (!fence) throw new Error('resource_commit_fence_unavailable');
    const guards: CommitGuardStatement[] = [
      { ...fence.dispatch(reference), expectRows: 1 },
      ...(subjectGuards ?? [])
    ];
    const row = await this.one('SELECT approval_policy FROM agent_runs WHERE id = ?', [run.id]);
    if (!row) throw new Error('native_tool_dispatch_stale');
    const policy = row['approval_policy'];
    guards.push(
      policy == null
        ? {
            sql: 'SELECT id FROM agent_runs WHERE id = ? AND approval_policy IS NULL',
            params: [run.id],
            expectRows: 1
          }
        : {
            sql: 'SELECT id FROM agent_runs WHERE id = ? AND approval_policy = ?',
            params: [run.id, policy],
            expectRows: 1
          }
    );
    if (run.sessionId) {
      const ledger = this.options.sessions;
      if (!ledger) throw new Error('session_ledger_unavailable');
      const session = await ledger.revalidationGuards(this.engine, run);
      if (!session) throw new Error('application_execution_subject_unavailable');
      guards.push(...session);
    }
    const deadline = runDeadlineAt(run);
    if (deadline !== null) guards.push(fence.before(new Date(deadline).toISOString()));
    return guards;
  }

  /** What still settles a Run's work: attempts, correlations, writer mappings and calls left open. */
  private async unsettledWork(on: Executor, runId: string, children: boolean): Promise<boolean> {
    for (const sql of [
      "SELECT id FROM agent_attempts WHERE run_id = ? AND status IN ('in-flight', 'external-unknown')",
      `SELECT call_id FROM agent_call_correlations WHERE run_id = ?
         AND (dispatch_state NOT IN ('completed', 'refused', 'superseded')
           OR (kind = 'tool' AND dispatch_state = 'completed' AND receipt_outcome = 'cancelled'))`,
      'SELECT run_id FROM agent_session_mappings WHERE run_id = ? AND released_at IS NULL',
      ...(children
        ? [
            "SELECT id FROM agent_runs WHERE parent_run_id = ? AND status IN ('pending', 'running', 'canceling')"
          ]
        : []),
      "SELECT id FROM agent_calls WHERE run_id = ? AND status IN ('intended', 'dispatched', 'unknown')"
    ])
      if ((await on.query(`${sql} LIMIT 1`, [runId])).rows.length) return true;
    return false;
  }

  /** The original execution owner attests that moving the Session leaves no live writer behind. */
  async assertSessionAuthorityHandoffReady(tenantId: string, sessionId: string): Promise<void> {
    const { rows } = await this.engine.query(
      'SELECT id FROM agent_runs WHERE tenant_id = ? AND session_id = ?',
      [tenantId, sessionId]
    );
    for (const row of rows) {
      const runId = text(row['id']);
      await this.engine.coordinate(`agent-run:${runId}`, () =>
        this.engine.transact(async (tx) => {
          const run = (
            await tx.query('SELECT status, barrier FROM agent_runs WHERE id = ?', [runId])
          ).rows[0];
          if (
            !run ||
            !isTerminalRun(text(run['status']) as RunRecord['status']) ||
            parse<RunRecord['barrier']>(run['barrier'])?.active
          )
            throw new Error('session_handoff_runs_unsettled');
          if (await this.unsettledWork(tx, runId, false))
            throw new Error('session_handoff_reconciliation_required');
        })
      );
    }
  }

  /** Seals a stopped Run once, to one target and order, while its run key holds it. */
  async sealRemoteContinuation(
    input: SealRemoteRunContinuationInput
  ): Promise<RemoteRunContinuation> {
    return this.engine.coordinate(`agent-run:${input.runId}`, async () => {
      const run = await this.getRun(input.runId);
      if (
        !run ||
        run.tenantId !== input.tenantId ||
        run.input.principal?.subject.kind !== 'user' ||
        run.input.principal.subject.id !== input.userId
      )
        throw new Error('run_continuation_not_owned');
      const prior = await this.one(
        "SELECT state FROM agent_checkpoints WHERE run_id = ? AND reason = 'sealed-remote-continuation-v1' ORDER BY created_at LIMIT 1",
        [run.id]
      );
      if (prior) {
        const snapshot = readRemoteRunContinuation(parse(prior['state']));
        if (
          snapshot.sourceGrantId !== input.sourceGrantId ||
          snapshot.targetScope !== input.targetScope ||
          snapshot.delegationId !== input.delegationId ||
          snapshot.sourceDeviceId !== input.sourceDeviceId ||
          snapshot.targetDeviceId !== input.targetDeviceId
        )
          throw new Error('run_continuation_already_sealed');
        return snapshot;
      }
      const targetCapabilities = new Set(
        PeerTaskLimitsSchema.shape.capabilities.unwrap().parse(input.targetCapabilities)
      );
      if (!run.sessionId || !isTerminalRun(run.status) || run.barrier.active)
        throw new Error('run_continuation_not_stopped');
      if (await this.unsettledWork(this.engine, run.id, true))
        throw new Error('run_continuation_reconciliation_required');
      const working = await this.getWorkingSnapshot(run.id);
      if (
        !working ||
        working.inputAdoption.pending.length ||
        working.calls.some(
          (call) => !['succeeded', 'failed', 'canceled', 'refused'].includes(call.status)
        )
      )
        throw new Error('run_continuation_reconciliation_required');
      if (!Number.isSafeInteger(input.maxCalls) || input.maxCalls < 1)
        throw new Error('run_continuation_budget_invalid');
      const remaining =
        run.budget.maxCalls === null
          ? Infinity
          : run.budget.maxCalls - run.usage.callsCreated - (run.usage.childCallsReserved ?? 0);
      const maxCalls = Math.min(input.maxCalls, remaining);
      const deadlineAt = Math.min(input.deadlineAt, runDeadlineAt(run) ?? Infinity);
      if (maxCalls < 1 || deadlineAt < Date.now() + 1000)
        throw new Error('run_continuation_budget_exhausted');
      const receipts = [];
      for (const call of working.calls) {
        const evidence =
          call.status === 'succeeded' ? await this.readToolEvidence(run.id, call.callId) : null;
        if (call.status === 'succeeded' && !evidence)
          throw new Error('run_continuation_evidence_unavailable');
        receipts.push({
          callId: call.callId,
          tool: call.tool,
          status: call.status as 'succeeded' | 'failed' | 'canceled' | 'refused',
          recordedAt: call.recordedAt,
          evidence
        });
      }
      const snapshot = sealRemoteRunContinuation({
        version: 'sealed-remote-continuation-v1',
        checkpointId: newEntityId(),
        sourceRunId: run.id,
        sourceSessionId: run.sessionId,
        sourceGrantId: input.sourceGrantId,
        sourceDeviceId: input.sourceDeviceId,
        targetDeviceId: input.targetDeviceId,
        targetScope: input.targetScope,
        delegationId: input.delegationId,
        sealedAt: new Date().toISOString(),
        prompt: working.prompt,
        history: input.history,
        ...(input.contentRefs ? { contentRefs: input.contentRefs } : {}),
        receipts,
        adoptedInputs: [...working.inputAdoption.adopted],
        // The full source binding stays in its original ledger. Only authority
        // available on the explicitly selected target continues on this seal.
        capabilities:
          run.binding?.tools
            .map((tool) => tool.capability)
            .filter((capability) => targetCapabilities.has(capability)) ?? [],
        maxCalls,
        maxAttemptsPerCall: run.budget.maxAttemptsPerCall,
        deadlineAt
      });
      await this.transactRun(async (tx) => {
        await tx.guard([
          {
            sql: 'SELECT id FROM agent_runs WHERE id = ? AND status = ? AND driver_version = ?',
            params: [run.id, run.status, run.driverVersion],
            expectRows: 1
          }
        ]);
        await tx.query(
          'INSERT INTO agent_checkpoints (id, run_id, generation, state, reason, created_at) VALUES (?, ?, ?, ?, ?, ?)',
          [
            snapshot.checkpointId,
            run.id,
            run.leaseGeneration,
            json(snapshot),
            snapshot.version,
            snapshot.sealedAt
          ]
        );
      });
      return snapshot;
    });
  }

  protected get multiScopeStatic(): boolean {
    return Boolean(this.composition?.scopeFor && this.composition.localPublicationId === null);
  }

  /** Runs this host may serve: its composition, its execution scope, outside the bridge. */
  protected servedRuns(alias: '' | 'r.'): { sql: string; params: EngineValue[] } {
    const owned = ownsExecution(this.engine, `${alias}execution_scope`);
    const prefix = `${alias}composition_`;
    const composition = !this.composition
      ? { sql: '', params: [] as EngineValue[] }
      : this.multiScopeStatic
        ? {
            sql: `AND ${prefix}generation IS NOT NULL AND ${prefix}publication_id IS NULL AND ${prefix}scope IS NOT NULL`,
            params: []
          }
        : {
            sql: `AND ${prefix}generation IS NOT NULL AND ${this.composition.localPublicationId === null ? `${prefix}publication_id IS NULL` : `${prefix}publication_id = ?`} AND ${prefix}scope = ?`,
            params: [
              ...(this.composition.localPublicationId === null
                ? []
                : [this.composition.localPublicationId]),
              this.composition.scope
            ]
          };
    return {
      sql: `${owned.sql} ${composition.sql} ${bridgeExclusion(alias)}`,
      params: [...owned.params, ...composition.params]
    };
  }

  protected assertComposition(row: Row | null | undefined): void {
    const admission = this.composition;
    if (!row || !admission) return;
    const expectedScope = admission.scopeFor?.(text(row['tenant_id']), text(row['workspace_id']));
    if (
      row['composition_generation'] == null ||
      nullableText(row['composition_publication_id']) !== admission.localPublicationId ||
      nullableText(row['composition_scope']) !== (expectedScope ?? admission.scope) ||
      (admission.localPublicationId !== null && expectedScope !== admission.scope)
    )
      throw new RunCompositionAdmissionError();
  }

  /**
   * Holds the fenced publication owner of this node until the transaction
   * ends; a draining owner may still settle the Runs it already serves.
   */
  protected async assertCompositionOwner(
    tx: StorageTransaction,
    allowDraining: boolean
  ): Promise<void> {
    const admission = this.composition;
    if (!admission || admission.localPublicationId === null) return;
    const owner = admission.owner;
    if (!owner) throw new RunCompositionAdmissionError();
    try {
      await tx.guard([
        {
          sql: `SELECT scope FROM plugin_composition_owners
            WHERE scope = ? AND publication_id = ? AND owner_id = ? AND fence = ? AND role = ?
              AND state ${allowDraining ? "IN ('active', 'draining')" : "= 'active'"}
              AND lease_expires_at > ?`,
          params: [
            admission.scope,
            admission.localPublicationId,
            owner.ownerId,
            owner.fence,
            owner.role ?? 'worker',
            await tx.now()
          ],
          expectRows: 1
        }
      ]);
    } catch (error) {
      if (error instanceof StorageEngineError && error.code === 'engine_expectation_failed')
        throw new RunCompositionAdmissionError();
      throw error;
    }
  }

  /**
   * One transaction that writes the ledger of `runId`. The run key also
   * excludes the hosts' own holders of that Run across their slow work.
   */
  protected writeRun<T>(runId: string, work: (tx: StorageTransaction) => Promise<T>): Promise<T> {
    return this.engine.coordinate(`agent-run:${runId}`, () => this.transactRun(work));
  }

  /** The transaction of `writeRun`, for a caller already holding the run key. */
  protected transactRun<T>(
    work: (tx: StorageTransaction) => Promise<T>,
    allowDraining = true
  ): Promise<T> {
    return this.engine.transact(async (tx) => {
      await this.assertCompositionOwner(tx, allowDraining);
      return work(tx);
    });
  }

  /**
   * The Run row, written first so that no other writer of it, a previous
   * release's row lock included, goes on until this transaction ends.
   */
  protected async lockRun(tx: StorageTransaction, runId: string): Promise<Row | null> {
    const row = (
      await tx.query('UPDATE agent_runs SET status = status WHERE id = ? RETURNING *', [runId])
    ).rows[0];
    this.assertComposition(row);
    return row ?? null;
  }

  /** Writes an attempt or call row first, for the same exclusion as `lockRun`. */
  protected async lockRow(
    tx: StorageTransaction,
    table: 'agent_attempts' | 'agent_calls',
    id: string
  ): Promise<Row | undefined> {
    return (await tx.query(`UPDATE ${table} SET status = status WHERE id = ? RETURNING *`, [id]))
      .rows[0];
  }

  protected async emit(
    tx: Executor,
    runId: string,
    type: string,
    payload: Record<string, unknown>,
    now: Date
  ): Promise<RunEventRow> {
    const next = '(SELECT COALESCE(MAX(event_seq), 0) + 1 FROM agent_run_events WHERE run_id = ?)';
    const { rows } = await tx.query(
      `INSERT INTO agent_run_events (run_id, event_seq, event_id, type, occurred_at, payload)
       VALUES (?, ${next}, CAST(? AS TEXT) || ':' || CAST(${next} AS TEXT), ?, ?, ?) RETURNING *`,
      [runId, runId, runId, runId, type, iso(now), json(payload)]
    );
    return toEvent(rows[0]!);
  }

  protected async one(sql: string, params: readonly EngineValue[]): Promise<Row | undefined> {
    return (await this.engine.query(sql, params)).rows[0];
  }

  async saveCheckpoint(input: {
    id: string;
    runId: string;
    generation: number;
    state: unknown;
    reason: string;
    now: Date;
  }): Promise<CheckpointRecord> {
    const { rows } = await this.engine.query(
      `INSERT INTO agent_checkpoints (id, run_id, generation, state, reason, created_at)
       VALUES (?, ?, ?, ?, ?, ?) RETURNING *`,
      [input.id, input.runId, input.generation, json(input.state), input.reason, iso(input.now)]
    );
    return toCheckpoint(rows[0]!);
  }

  /**
   * Optimistic driver write: applies the patch only while the stored driver
   * version still equals `expectedVersion`; null when it moved.
   */
  async advanceDriver(
    runId: string,
    expectedVersion: number,
    patch: DriverPatch,
    now: Date
  ): Promise<RunRecord | null> {
    return this.writeRun(runId, async (tx) => {
      const row = await this.lockRun(tx, runId);
      if (!row || num(row['driver_version']) !== expectedVersion) return null;
      const run = toRun(row);
      const status = patch.status ?? run.status;
      if (status !== run.status) assertTransition(run.status, status);
      const updated = await tx.query(
        `UPDATE agent_runs SET status = ?, driver_state = ?, output = ?, failure = ?,
           barrier = ?, driver_version = driver_version + 1, updated_at = ?
         WHERE id = ? RETURNING *`,
        [
          status,
          json(patch.driverState !== undefined ? patch.driverState : run.driverState),
          patch.output !== undefined ? patch.output : run.output,
          json(patch.failure !== undefined ? patch.failure : run.failure),
          json(patch.barrier ?? run.barrier),
          iso(now),
          runId
        ]
      );
      if (patch.event) await this.emit(tx, runId, patch.event.type, patch.event.payload, now);
      return toRun(updated.rows[0]!);
    });
  }

  async cancelRun(runId: string, now: Date, expectedVersion?: number): Promise<CancelResult> {
    return this.writeRun(runId, async (tx): Promise<CancelResult> => {
      const row = await this.lockRun(tx, runId);
      if (!row) return { outcome: 'rejected', reason: 'run-missing' };
      const status = text(row['status']) as RunRecord['status'];
      if (expectedVersion !== undefined && num(row['driver_version']) !== expectedVersion)
        return { outcome: 'rejected', reason: 'version-conflict' };
      if (isTerminalRun(status)) return { outcome: 'rejected', reason: 'terminal' };
      // Undispatched intents are dropped outright; dispatched calls stay open so
      // their receipts can record what the executor actually did before converging.
      await tx.query(
        "UPDATE agent_calls SET status = 'canceled', updated_at = ? WHERE run_id = ? AND status = 'intended'",
        [iso(now), runId]
      );
      await tx.query(
        "UPDATE agent_outbox SET claimed = true, claimed_by = 'cancel', claimed_at = ? WHERE run_id = ? AND claimed = false",
        [iso(now), runId]
      );
      const inFlight = (await tx.query(IN_FLIGHT, [runId])).rows.length > 0;
      const alreadyCanceling = status === 'canceling';
      const target = inFlight ? 'canceling' : 'canceled';
      if (!alreadyCanceling) assertTransition(status, 'canceling');
      if (target === 'canceled') assertTransition('canceling', 'canceled');
      const updated = await tx.query(
        'UPDATE agent_runs SET status = ?, driver_version = driver_version + 1, updated_at = ? WHERE id = ? RETURNING *',
        [target, iso(now), runId]
      );
      if (!alreadyCanceling || target === 'canceled')
        await this.emit(
          tx,
          runId,
          target === 'canceling' ? 'run.cancel_requested' : 'run.canceled',
          {},
          now
        );
      return { outcome: target, run: toRun(updated.rows[0]!) };
    });
  }

  /**
   * Raises the enforced deadline budget to at least `minRunDeadlineMs`; never
   * lowers it and leaves an unbounded one unbounded. The submitted input, which
   * the idempotency digest covers, is untouched.
   */
  async extendRunBudget(
    runId: string,
    minRunDeadlineMs: number,
    now: Date
  ): Promise<ExtendRunBudgetResult> {
    if (!Number.isFinite(minRunDeadlineMs) || minRunDeadlineMs <= 0)
      throw new TypeError('extendRunBudget: minRunDeadlineMs must be a positive finite number');
    return this.writeRun(runId, async (tx): Promise<ExtendRunBudgetResult> => {
      const row = await this.lockRun(tx, runId);
      if (!row) return { outcome: 'rejected', reason: 'run-missing' };
      if (isTerminalRun(text(row['status']) as RunRecord['status']))
        return { outcome: 'rejected', reason: 'terminal' };
      const budget = parse<RunRecord['budget']>(row['budget'])!;
      const current = budget.runDeadlineMs ?? null;
      if (current === null || current >= minRunDeadlineMs)
        return { outcome: 'extended', runDeadlineMs: current };
      await tx.query(
        'UPDATE agent_runs SET budget = ?, driver_version = driver_version + 1, updated_at = ? WHERE id = ?',
        [json({ ...budget, runDeadlineMs: minRunDeadlineMs }), iso(now), runId]
      );
      await this.emit(
        tx,
        runId,
        'run.budget_extended',
        { from: current, to: minRunDeadlineMs },
        now
      );
      return { outcome: 'extended', runDeadlineMs: minRunDeadlineMs };
    });
  }

  /**
   * Admits a Run once per idempotency key. A Session Run is admitted against
   * the Session as it stands in the same transaction: open, not stopped since
   * the caller looked, its principal still a member, and its input or parent
   * still the one it continues; the input is claimed with the insert.
   */
  async submitRun(input: SubmitRunInput): Promise<SubmitOutcome> {
    this.runAdmitted = true;
    const composition = this.composition;
    const scope = composition?.scopeFor?.(input.tenantId, input.workspaceId) ?? composition?.scope;
    if (composition?.localPublicationId != null && scope !== composition.scope)
      throw new RunCompositionAdmissionError();
    if (input.sessionAdmission && !this.options.sessions)
      throw new SessionRunAdmissionError('session_input_unavailable');
    const admit = () =>
      this.engine.transact(async (tx) => {
        // Run admission and publication exclude each other on the scope.
        if (scope !== undefined) await tx.lock(scope);
        return this.admitRun(tx, input, scope);
      });
    return scope === undefined
      ? admit()
      : this.engine.coordinate(`composition-scope:${scope}`, admit);
  }

  private async admitRun(
    tx: StorageTransaction,
    input: SubmitRunInput,
    scope: string | undefined
  ): Promise<SubmitOutcome> {
    const admission = input.sessionAdmission;
    const session = admission
      ? (
          await tx.query(
            `UPDATE sessions SET revision = revision WHERE id = ? AND tenant_id = ? AND workspace_id = ?
             RETURNING lifecycle, dispatch_paused, stop_epoch, main_run_id, policy_revision`,
            [admission.sessionId, input.tenantId, input.workspaceId]
          )
        ).rows[0]
      : undefined;
    // A replay returns its original Run even after the pointer moved or its
    // former owner drained. It creates no work and needs no current owner.
    const replay = async (): Promise<SubmitOutcome | null> => {
      const existing = (
        await tx.query(
          'SELECT * FROM agent_runs WHERE tenant_id = ? AND workspace_id = ? AND idempotency_key = ?',
          [input.tenantId, input.workspaceId, input.idempotencyKey]
        )
      ).rows[0];
      if (!existing) return null;
      if (admission && existing['session_id'] !== admission.sessionId)
        throw new SessionRunAdmissionError('session_input_unavailable');
      return {
        outcome:
          existing['idempotency_digest'] === input.idempotencyDigest ? 'duplicate' : 'conflict',
        run: toRun(existing)
      };
    };
    const replayed = await replay();
    if (replayed) return replayed;
    const enterpriseMembership = admission
      ? await this.admitSession(tx, input, admission, session)
      : undefined;
    await this.assertCompositionOwner(tx, false);
    let placed: { publicationId: string | null; generation: number } | null = null;
    if (this.composition) {
      // The scope lock also fences an absent head against a concurrent first publication.
      const head = (
        await tx.query(
          'SELECT publication_id, generation FROM plugin_composition_heads WHERE scope = ?',
          [scope!]
        )
      ).rows[0];
      const publicationId = head ? nullableText(head['publication_id']) : null;
      if (publicationId !== this.composition.localPublicationId)
        throw new RunCompositionAdmissionError();
      placed = { publicationId, generation: head ? num(head['generation']) : 0 };
    }
    await this.assertBindingSource(tx, input);
    const runRole = !admission
      ? null
      : admission.role === 'child'
        ? 'child'
        : session?.['main_run_id'] != null
          ? 'continuation'
          : 'root';
    const sessionColumns = admission
      ? ', session_id, run_role, parent_run_id, session_stop_epoch, sealed_strategy'
      : '';
    const inserted = (
      await tx.query(
        `INSERT INTO agent_runs (id, tenant_id, workspace_id, authority, idempotency_key, idempotency_digest,
           status, input, output, failure, budget, usage, lease_generation, barrier, driver_state, driver_version,
           binding, composition_publication_id, composition_generation, composition_scope, execution_kind,
           created_at, updated_at${sessionColumns})
         VALUES (?, ?, ?, ?, ?, ?, 'pending', ?, NULL, NULL, ?, ?, 1, ?, ?, 0, ?, ?, ?, ?, ?, ?, ?${admission ? ', ?, ?, ?, ?, ?' : ''})
         ON CONFLICT (tenant_id, workspace_id, idempotency_key) DO NOTHING RETURNING *`,
        [
          input.runId,
          input.tenantId,
          input.workspaceId,
          input.authority,
          input.idempotencyKey,
          input.idempotencyDigest,
          // The submitting principal and accepted history references are read
          // back by the same authority path on every later load.
          json({
            ...(enterpriseMembership ? { enterpriseMembership } : {}),
            prompt: input.prompt,
            tools: input.tools,
            principal: input.principal,
            history: input.history,
            ...(input.materialProvenance
              ? { materialProvenance: structuredClone(input.materialProvenance) }
              : {}),
            ...(input.materialParts?.length
              ? { materialParts: structuredClone(input.materialParts) }
              : {}),
            ...(input.sessionContext
              ? { sessionContext: structuredClone(input.sessionContext) }
              : {}),
            ...(input.context ? { context: input.context } : {}),
            ...(input.approvalMode ? { approvalMode: input.approvalMode } : {})
          }),
          json(input.budget),
          json({ callsCreated: 0, attemptsCreated: 0 }),
          json({ active: false, reason: null, targetCheckpointId: null }),
          json(input.toolSession ? { version: 'authoring-tools/v1', ...input.toolSession } : null),
          input.binding === null ? null : json(input.binding),
          placed?.publicationId ?? null,
          placed?.generation ?? null,
          placed ? scope! : null,
          input.executionKind ?? 'legacy',
          iso(input.now),
          iso(input.now),
          ...(admission
            ? [
                admission.sessionId,
                runRole,
                admission.parentRunId ?? null,
                admission.stopEpoch,
                'agent'
              ]
            : [])
        ]
      )
    ).rows[0];
    if (!inserted) {
      const concurrent = await replay();
      if (!concurrent) throw new Error('Run idempotency conflict without a Run');
      return concurrent;
    }
    await tx.query(
      "INSERT INTO agent_run_connection_protocols (run_id, version) VALUES (?, 'run-connection/v1')",
      [input.runId]
    );
    if (admission && admission.role !== 'child') {
      const now = iso(input.now);
      await tx.query(
        'UPDATE sessions SET main_run_id = ?, updated_at = ? WHERE id = ? AND tenant_id = ?',
        [input.runId, now, admission.sessionId, input.tenantId]
      );
      await tx.query(
        `UPDATE session_inputs SET status = 'runtime_received', claim = ?, updated_at = ?
         WHERE id = ? AND session_id = ? AND tenant_id = ?`,
        [
          json({
            claimedByRun: input.runId,
            requestRef: `session-input:${admission.inputId}`,
            claimedAt: now
          }),
          now,
          admission.inputId,
          admission.sessionId,
          input.tenantId
        ]
      );
    }
    await tx.query(
      "INSERT INTO agent_tasks (id, run_id, status, checkpoint_id, created_at, updated_at) VALUES (?, ?, 'pending', NULL, ?, ?)",
      [input.taskId, input.runId, iso(input.now), iso(input.now)]
    );
    await this.emit(tx, input.runId, 'run.created', { prompt: input.prompt }, input.now);
    // The evidence must still hold after this transaction's own writes and their triggers.
    try {
      await this.assertBindingSource(tx, input);
    } catch (error) {
      if (error instanceof SessionRunAdmissionError)
        throw new StorageEngineError(
          'engine_expectation_failed',
          'The retained binding evidence changed before the Run committed'
        );
      throw error;
    }
    return { outcome: 'created', run: toRun(inserted) };
  }

  /**
   * The Session admission of a new Run, on the Session row this transaction
   * holds. Returns the enterprise membership the Run seals, if any.
   */
  private async admitSession(
    tx: StorageTransaction,
    input: SubmitRunInput,
    admission: SessionRunAdmission,
    session: Row | undefined
  ): Promise<RunRecord['input']['enterpriseMembership']> {
    const ledger = this.options.sessions!;
    const unavailable = () => new SessionRunAdmissionError('session_input_unavailable');
    const child = admission.role === 'child';
    let held = Boolean(num(session?.['dispatch_paused']));
    // A message the user sent now runs while its queue is held. So does a
    // child Run that continues it; its parent already exists here.
    if (held)
      held = !(
        await tx.query(
          `SELECT 1 AS released FROM sessions s WHERE s.id = ? AND s.tenant_id = ? AND ${
            child ? releasedRunSql('s', '?') : sentNowInputSql('s', 'i.id = ?')
          }`,
          [admission.sessionId, input.tenantId, child ? admission.parentRunId! : admission.inputId]
        )
      ).rows.length;
    if (
      !session ||
      session['lifecycle'] !== 'open' ||
      held ||
      num(session['stop_epoch']) !== admission.stopEpoch
    )
      throw new SessionRunAdmissionError('session_stopped');
    if (
      admission.policyRevision !== undefined &&
      num(session['policy_revision']) !== admission.policyRevision
    )
      throw new SessionRunAdmissionError('session_busy');
    // The effective execution principal is rechecked, service lanes acting
    // for a human included: the input's attribution alone would let a queued
    // lane bypass a later membership downgrade.
    const principal = input.principal;
    if (!principal) throw unavailable();
    const enterprise =
      ledger.host.enterpriseDirectory && (await enterpriseTenant(tx, input.tenantId));
    let enterpriseMembership: RunRecord['input']['enterpriseMembership'];
    if (enterprise && principal.subject.kind === 'user') {
      enterpriseMembership = await sessionEnterpriseMember(tx, input.tenantId, principal);
      if (!enterpriseMembership) throw unavailable();
    }
    const sourceRunId = admission.parentRunId ?? input.sessionContext?.continuationRunId;
    if (enterprise && sourceRunId) {
      // Membership may have changed since the inherited binding was prepared.
      if (!(await this.revalidateSessionRunIn(tx, sourceRunId, admission.sessionId)).ok)
        throw unavailable();
    }
    const member = await tx.query(
      `SELECT 1 AS member FROM session_memberships WHERE session_id = ? AND tenant_id = ?
         AND principal_type = ? AND principal_id = ? AND status = 'active' AND role IN ('owner', 'editor')`,
      [
        admission.sessionId,
        input.tenantId,
        principal.subject.kind === 'user' ? 'human' : 'service',
        principal.subject.id
      ]
    );
    if (!member.rows.length) throw unavailable();
    if (child) {
      const parent = await tx.query(
        `SELECT id FROM agent_runs WHERE id = ? AND session_id = ? AND tenant_id = ?
           AND status IN ('pending', 'running') AND session_stop_epoch = ?`,
        [admission.parentRunId ?? null, admission.sessionId, input.tenantId, admission.stopEpoch]
      );
      if (!parent.rows.length) throw unavailable();
      return enterpriseMembership;
    }
    const blocked = await tx.query(`SELECT ${blockingQuestionSql('?', '?')} AS blocked`, [
      admission.sessionId,
      input.tenantId
    ]);
    if (num(blocked.rows[0]?.['blocked'])) throw new SessionRunAdmissionError('session_busy');
    const live = await tx.query(
      `SELECT id FROM agent_runs WHERE session_id = ? AND tenant_id = ?
         AND parent_run_id IS NULL AND run_role IN ('root', 'continuation')
         AND status IN ('pending', 'running', 'canceling') LIMIT 1`,
      [admission.sessionId, input.tenantId]
    );
    if (live.rows.length) throw new SessionRunAdmissionError('session_busy');
    // Written first: the input this Run claims stays as read until it commits.
    const accepted = (
      await tx.query(
        `UPDATE session_inputs SET status = status
         WHERE id = ? AND session_id = ? AND tenant_id = ?
           AND status IN ('accepted', 'queued', 'attached')
           AND COALESCE(discussion_review_input_id, '') = ?
           AND (actor_type <> 'human' OR EXISTS (
             SELECT 1 FROM session_memberships m WHERE m.session_id = session_inputs.session_id
               AND m.tenant_id = session_inputs.tenant_id AND m.principal_type = 'human'
               AND m.principal_id = session_inputs.actor_id AND m.status = 'active'
               AND m.role IN ('owner', 'editor')))
         RETURNING actor_type, actor_id, content, continuation_run_id`,
        [
          admission.inputId,
          admission.sessionId,
          input.tenantId,
          input.sessionContext?.discussionReview?.inputId ?? ''
        ]
      )
    ).rows[0];
    const review = discussionReviewGuard(
      ledger.host.discussionDialect,
      input.tenantId,
      admission.sessionId,
      principal,
      input.binding,
      input.idempotencyKey,
      input.sessionContext
    );
    if (
      review &&
      (input.sessionContext?.discussionReview?.requestId !== admission.inputId ||
        !(await tx.query(review.sql, review.params as EngineValue[])).rows.length)
    )
      throw unavailable();
    if (!accepted) throw unavailable();
    let answered = false;
    if (
      accepted['actor_type'] === 'service' &&
      accepted['actor_id'] === 'delegation' &&
      accepted['continuation_run_id'] != null
    ) {
      const content = parse<unknown>(accepted['content']);
      const questionId =
        content !== null && typeof content === 'object' && !Array.isArray(content)
          ? (content as Record<string, unknown>)['questionId']
          : undefined;
      answered =
        typeof questionId === 'string' &&
        (
          await tx.query(
            `SELECT question_id FROM session_questions WHERE session_id = ? AND tenant_id = ?
               AND question_id = ? AND status = 'answered' AND follow_up_requested
               AND (asked_by_run IS NULL OR asked_by_run = ?)`,
            [admission.sessionId, input.tenantId, questionId, accepted['continuation_run_id']]
          )
        ).rows.length > 0;
    }
    const earlier = await tx.query(
      `SELECT 1 AS earlier FROM session_inputs older JOIN session_inputs current ON current.id = ?
       WHERE older.session_id = ? AND older.tenant_id = ?
         AND older.kind IN ('advance', 'queue')
         -- Earlier means dispatched first, in the scheduler's order.
         AND ${dispatchedEarlierSql('older', 'current')}
         AND (older.status IN ('accepted', 'attached')
           OR (older.status = 'queued' AND ? = 0
             -- A message sent now passes earlier queued sends, but never a delegation answer.
             AND NOT (COALESCE(current.queue_position, 0) < 0 AND COALESCE(older.queue_position, 0) >= 0
               AND NOT (older.actor_type = 'service' AND older.actor_id = 'delegation'))))
       LIMIT 1`,
      [admission.inputId, admission.sessionId, input.tenantId, answered ? 1 : 0]
    );
    if (earlier.rows.length) throw new SessionRunAdmissionError('session_busy');
    if (!answered) {
      const waiting = await tx.query(
        `SELECT question_id FROM session_questions WHERE session_id = ? AND tenant_id = ?
           AND status = 'answered' AND follow_up_requested AND answer_effects_pending
           AND follow_up_input_id IS NULL LIMIT 1`,
        [admission.sessionId, input.tenantId]
      );
      if (waiting.rows.length) throw new SessionRunAdmissionError('session_busy');
    }
    return enterpriseMembership;
  }

  /**
   * The original ledger evidence of a retained binding, held until the Run
   * commits: the source Run with that exact binding, the Session state a
   * continuation relies on, and for a child the parent's reservation and the
   * parent's Session authority as it reads now.
   */
  private async assertBindingSource(tx: StorageTransaction, input: SubmitRunInput): Promise<void> {
    const source = input.bindingSource;
    if (!source) return;
    const admission = input.sessionAdmission;
    await tx.guard([
      {
        sql: 'SELECT id FROM agent_runs WHERE id = ? AND tenant_id = ? AND workspace_id = ? AND binding = ?',
        params: [source.runId, input.tenantId, input.workspaceId, json(source.binding)],
        expectRows: 1
      }
    ]);
    if (
      admission &&
      admission.role !== 'child' &&
      input.sessionContext?.continuationRunId === source.runId
    )
      await tx.guard([
        {
          sql: `SELECT id FROM agent_runs WHERE id = ? AND tenant_id = ? AND workspace_id = ?
            AND session_id = ? AND parent_run_id IS NULL AND status IN ('running', 'succeeded')
            AND session_stop_epoch = ?`,
          params: [
            source.runId,
            input.tenantId,
            input.workspaceId,
            admission.sessionId,
            admission.stopEpoch
          ],
          expectRows: 1
        }
      ]);
    const childBudget = source.childBudget;
    if (!childBudget) return;
    const ledger = this.options.sessions;
    if (!ledger || !admission || !input.sessionContext)
      throw new SessionRunAdmissionError('session_input_unavailable');
    const [held] = await tx.guard([
      {
        sql: 'SELECT * FROM agent_runs WHERE id = ? AND tenant_id = ? AND workspace_id = ?',
        params: [source.runId, input.tenantId, input.workspaceId],
        expectRows: 1
      }
    ]);
    const parent = toRun(held!.rows[0]!);
    const reservation = parent.usage.childBudgets?.[childBudget.delegationId];
    const now = await tx.now();
    if (
      !parent.sessionId ||
      parent.input.sessionContext?.sessionId !== childBudget.sessionId ||
      !['pending', 'running'].includes(parent.status) ||
      parent.barrier.active !== false ||
      !reservation ||
      !requireDefaultAgentRuntimeDeepEqual().deepStrictEqual(
        reservation,
        childBudget.reservation
      ) ||
      (childBudget.reservation.deadlineAt !== null &&
        !(childBudget.reservation.deadlineAt > Date.parse(now)))
    )
      throw new SessionRunAdmissionError('session_input_unavailable');
    // The original Session authority is evaluated here; no cached authorization
    // outlives this transaction. A local snapshot cannot fence a peer authority.
    const observed = await ledger.revalidate(tx, parent.id);
    if (observed.peer || parent.input.principal?.peerAccess)
      throw new Error('application_execution_subject_unavailable');
    if (!observed.verdict.ok) throw new SessionRunAdmissionError('session_input_unavailable');
    const released = await tx.query(
      `SELECT id FROM sessions s WHERE s.id = ? AND s.tenant_id = ? AND s.lifecycle = 'open'
        AND (NOT s.dispatch_paused OR ${releasedRunSql('s', '?')})
        AND s.stop_epoch = ? AND s.policy_revision = ?`,
      [
        admission.sessionId,
        input.tenantId,
        parent.id,
        admission.stopEpoch,
        input.sessionContext.policyRevision
      ]
    );
    if (released.rows.length !== 1) throw new SessionRunAdmissionError('session_input_unavailable');
  }

  /** Durable, idempotent reservation deducted from the parent Run's call allowance. */
  async reserveChildBudget(
    tenantId: string,
    parentRunId: string,
    delegationId: string,
    requested: RunRecord['budget'],
    now: Date
  ): Promise<ChildBudgetReservation | null> {
    return this.writeRun(parentRunId, async (tx) => {
      const row = await this.lockRun(tx, parentRunId);
      if (!row || text(row['tenant_id']) !== tenantId) return null;
      const run = toRun(row);
      const previous = Object.hasOwn(run.usage.childBudgets ?? {}, delegationId)
        ? run.usage.childBudgets![delegationId]
        : undefined;
      if (previous) return structuredClone(previous);
      if (run.executionKind === 'harness') {
        const count = await tx.query(
          'SELECT count(*) AS count FROM agent_call_correlations WHERE run_id = ?',
          [parentRunId]
        );
        run.usage.callsCreated = Math.max(
          run.usage.callsCreated ?? 0,
          num(count.rows[0]?.['count'])
        );
      }
      const reservation = planChildBudget(run, requested, now);
      if (!reservation) return null;
      await tx.query('UPDATE agent_runs SET usage = ? WHERE id = ?', [
        json({
          ...run.usage,
          childCallsReserved: (run.usage.childCallsReserved ?? 0) + reservation.budget.maxCalls!,
          childBudgets: { ...run.usage.childBudgets, [delegationId]: reservation }
        }),
        parentRunId
      ]);
      return structuredClone(reservation);
    });
  }

  /** A persisted Run of this scope with exactly `binding`; a preflight binding is no acceptance evidence. */
  async findAcceptedBinding(
    scope: RunScope,
    binding: ExecutionBinding
  ): Promise<{ runId: string } | null> {
    // The digest column narrows the rows whose whole binding is compared.
    const row = await this.one(
      'SELECT id FROM agent_runs WHERE tenant_id = ? AND workspace_id = ? AND closure_digest = ? AND binding = ? LIMIT 1',
      [scope.tenantId, scope.workspaceId, binding.closureDigest, json(binding)]
    );
    return row ? { runId: text(row['id']) } : null;
  }

  /** The parent's exact binding without interactive tools, with the child budget it actually reserved. */
  async findAcceptedChildBinding(
    scope: RunScope,
    binding: ExecutionBinding,
    admission: SessionRunAdmission,
    context: RunSessionContext
  ): Promise<SubmitRunInput['bindingSource'] | null> {
    if (
      admission.role !== 'child' ||
      !admission.parentRunId ||
      context.parentRunId !== admission.parentRunId ||
      context.sessionId !== admission.sessionId ||
      !isBindingIntact(binding)
    )
      return null;
    const parent = await this.getRun(admission.parentRunId);
    const reservation = parent?.usage.childBudgets?.[admission.inputId];
    if (
      !parent?.binding ||
      !isBindingIntact(parent.binding) ||
      !reservation ||
      parent.tenantId !== scope.tenantId ||
      parent.workspaceId !== scope.workspaceId ||
      parent.input.sessionContext?.sessionId !== admission.sessionId ||
      !['pending', 'running'].includes(parent.status) ||
      parent.barrier.active ||
      (reservation.deadlineAt !== null && reservation.deadlineAt <= Date.now()) ||
      (context.budgetDeadlineAt ?? null) !== reservation.deadlineAt ||
      !(await this.revalidateSessionRun(parent.id)).ok
    )
      return null;
    const expected = buildExecutionBinding({
      ...parent.binding,
      tools: parent.binding.tools.filter((tool) => tool.sessionRole !== 'humanInput'),
      budget: reservation.budget
    });
    if (json(binding) !== json(expected)) return null;
    return {
      runId: parent.id,
      binding: parent.binding,
      childBudget: { sessionId: admission.sessionId, delegationId: admission.inputId, reservation }
    };
  }

  /** Only a still-pending Run is refused; anything else already has an owner or an end. */
  async refuseQueuedRun(
    runId: string,
    now: Date,
    failure: { code: RunFailureCode; message: string }
  ): Promise<{ refused: boolean }> {
    return this.writeRun(runId, async (tx) => {
      const row = await this.lockRun(tx, runId);
      if (!row || row['status'] !== 'pending') return { refused: false };
      assertTransition('pending', 'failed');
      await tx.query(
        "UPDATE agent_runs SET status = 'failed', failure = ?, driver_version = driver_version + 1, updated_at = ? WHERE id = ?",
        [json(failure), iso(now), runId]
      );
      await this.emit(tx, runId, 'run.refused', { code: failure.code }, now);
      return { refused: true };
    });
  }

  /**
   * Bumps the lease generation, voids the old branch's work and restores the
   * checkpointed driver state. Old in-flight attempts stay open: their late
   * receipts are archived as facts.
   */
  async rewindRun(runId: string, checkpointId: string, now: Date): Promise<RewindResult> {
    return this.writeRun(runId, async (tx): Promise<RewindResult> => {
      const row = await this.lockRun(tx, runId);
      if (!row) return { outcome: 'rejected', reason: 'run-missing' };
      const run = toRun(row);
      if (isTerminalRun(run.status)) return { outcome: 'rejected', reason: 'terminal' };
      if (run.barrier.active) return { outcome: 'rejected', reason: 'barrier-active' };
      const checkpoint = (
        await tx.query('SELECT * FROM agent_checkpoints WHERE id = ?', [checkpointId])
      ).rows[0];
      if (!checkpoint) return { outcome: 'rejected', reason: 'checkpoint-missing' };
      if (checkpoint['run_id'] !== runId)
        return { outcome: 'rejected', reason: 'checkpoint-foreign' };
      const generation = run.leaseGeneration + 1;
      await tx.query(
        "UPDATE agent_calls SET status = 'canceled', updated_at = ? WHERE run_id = ? AND status IN ('intended', 'dispatched')",
        [iso(now), runId]
      );
      await tx.query(
        "UPDATE agent_outbox SET claimed = true, claimed_by = 'rewind', claimed_at = ? WHERE run_id = ? AND claimed = false",
        [iso(now), runId]
      );
      const updated = await tx.query(
        `UPDATE agent_runs SET lease_generation = ?, driver_state = ?, driver_version = driver_version + 1,
           barrier = ?, updated_at = ? WHERE id = ? RETURNING *`,
        [
          generation,
          json(parse(checkpoint['state'])),
          json({ active: false, reason: 'rewound', targetCheckpointId: checkpointId }),
          iso(now),
          runId
        ]
      );
      await this.emit(tx, runId, 'run.rewound', { checkpointId, generation }, now);
      return {
        outcome: 'rewound',
        run: toRun(updated.rows[0]!),
        checkpoint: toCheckpoint(checkpoint)
      };
    });
  }

  async appendEvent(
    runId: string,
    event: { type: string; payload: Record<string, unknown> },
    now: Date
  ): Promise<RunEventRow> {
    return this.writeRun(runId, async (tx) => {
      await this.lockRun(tx, runId);
      return this.emit(tx, runId, event.type, event.payload, now);
    });
  }

  private async attemptRunId(attemptId: string): Promise<string | null> {
    const row = await this.one('SELECT run_id FROM agent_attempts WHERE id = ?', [attemptId]);
    return row ? text(row['run_id']) : null;
  }

  async claimWorkflowOperation(claim: DispatchClaim, operation: WorkflowOperation) {
    const { run, call, attempt } = claim;
    const stale = new Error('workflow dispatch expired');
    try {
      return await this.writeRun(run.id, async (tx) => {
        await this.lockRow(tx, 'agent_attempts', attempt.id);
        const row = await this.lockRow(tx, 'agent_calls', call.id);
        const record = await this.lockRun(tx, run.id);
        if (
          !record ||
          !run.binding ||
          row?.['capability_id'] !== call.capabilityId ||
          row['kind'] !== 'tool' ||
          row['capability_version'] !== call.capabilityVersion
        )
          throw stale;
        const deadline = runDeadlineAt(toRun(record)) ?? Infinity;
        const current = async () => {
          const now = await tx.now();
          const query = legacyDispatchQuery(
            {
              runId: run.id,
              callId: call.id,
              attemptId: attempt.id,
              generation: attempt.generation,
              bindingDigest: run.binding!.closureDigest
            },
            now
          );
          return (
            Date.parse(now) < deadline &&
            (await tx.query(query.sql, query.params)).rows.length === 1
          );
        };
        if (!(await current())) throw stale;
        const result = await claimBusinessOperation(tx, {
          ...operation,
          source: 'workflow',
          runId: run.id,
          callId: call.id,
          attemptId: attempt.id,
          tool: call.capabilityId,
          capability: call.capabilityId
        });
        if (!(await current())) throw stale;
        return result;
      });
    } catch (error) {
      if (error === stale) return { state: 'stale' as const };
      if (
        error instanceof Error &&
        ['business_operation_identity_changed', 'business_operation_object_missing'].includes(
          error.message
        )
      )
        return { state: 'invalid' as const };
      throw error;
    }
  }

  /**
   * A receipt settles its attempt, but only the current lease generation on an
   * active call advances the Run; anything else is archived as a fact.
   */
  async applyReceipt(input: {
    attemptId: string;
    receipt: ExecutionReceipt;
    evidence?: WorkflowEffectEvidence;
    authorization?: { subject: string };
    now: Date;
  }): Promise<ApplyReceiptResult> {
    const runId = await this.attemptRunId(input.attemptId);
    if (!runId) throw new Error('Attempt not found');
    return this.writeRun(runId, async (tx): Promise<ApplyReceiptResult> => {
      // Attempt, call, then run: the order every settling writer locks in.
      const attemptRow = await this.lockRow(tx, 'agent_attempts', input.attemptId);
      if (!attemptRow) throw new Error('Attempt not found');
      const attempt = toAttempt(attemptRow);
      if (attempt.status !== 'in-flight') {
        // An identical redelivery is a duplicate; a later different outcome is archived.
        if (input.receipt.outcome === attempt.status) return { result: 'duplicate', attempt };
        await this.emit(
          tx,
          attempt.runId,
          'attempt.late_receipt_archived',
          {
            attemptId: attempt.id,
            callId: attempt.callId,
            settledOutcome: attempt.status,
            lateOutcome: input.receipt.outcome
          },
          input.now
        );
        const late = (await tx.query('SELECT * FROM agent_calls WHERE id = ?', [attempt.callId]))
          .rows[0];
        if (!late) throw new Error('Ledger references missing records');
        return { result: 'archived', attempt, reason: 'attempt-settled', call: toCall(late) };
      }
      const settled = toAttempt(
        (
          await tx.query(
            'UPDATE agent_attempts SET status = ?, settled_at = ?, receipt = ? WHERE id = ? RETURNING *',
            [input.receipt.outcome, iso(input.now), json(input.receipt), attempt.id]
          )
        ).rows[0]!
      );
      const callRow = await this.lockRow(tx, 'agent_calls', attempt.callId);
      const runRow = await this.lockRun(tx, attempt.runId);
      if (!callRow || !runRow) throw new Error('Ledger references missing records');
      const call = toCall(callRow);
      const run = toRun(runRow);
      const archived =
        attempt.generation !== run.leaseGeneration ||
        call.generation !== run.leaseGeneration ||
        call.status !== 'dispatched';
      if (
        call.kind === 'tool' &&
        (call.sideEffect === 'external-unknown' || input.evidence?.checking)
      ) {
        const outcome = archived
          ? 'external-unknown'
          : input.receipt.outcome === 'succeeded'
            ? 'succeeded'
            : input.evidence?.notDispatched
              ? 'not-applied'
              : 'external-unknown';
        await settleBusinessOperation(tx, {
          runId,
          callId: call.id,
          attemptId: attempt.id,
          outcome,
          ...(input.evidence?.proof && !archived ? { proof: input.evidence.proof } : {})
        });
      }
      if (archived) {
        await this.emit(
          tx,
          attempt.runId,
          'attempt.receipt-archived',
          { attemptId: attempt.id, callId: call.id, outcome: input.receipt.outcome },
          input.now
        );
        return {
          result: 'archived',
          attempt: settled,
          reason: call.status !== 'dispatched' ? 'call-inactive' : 'stale-generation',
          call
        };
      }
      let callStatus: CallRecord['status'];
      // A failed or canceled model dispatch can still own real streamed text;
      // no failed tool output becomes usable.
      let callResult: Record<string, unknown> | null =
        call.kind === 'model'
          ? ((input.receipt.output as Record<string, unknown> | undefined) ?? null)
          : null;
      let callError: { code: string; message: string } | null = null;
      switch (input.receipt.outcome) {
        case 'succeeded':
          callStatus = 'succeeded';
          callResult = (input.receipt.output as Record<string, unknown> | undefined) ?? {};
          break;
        case 'failed':
          callStatus = 'failed';
          callError = input.receipt.error ?? { code: 'unknown', message: 'Failed' };
          break;
        case 'timed-out':
          callStatus = 'failed';
          callError = { code: 'timed_out', message: 'Attempt timed out' };
          break;
        case 'canceled':
          callStatus = 'canceled';
          break;
        case 'external-unknown':
          // Settles the call unknown, never a fabricated failure.
          callStatus = 'unknown';
          callError = input.receipt.error ?? {
            code: 'external_unknown',
            message: 'No terminal evidence for the external effect'
          };
          break;
      }
      const updated = toCall(
        (
          await tx.query(
            'UPDATE agent_calls SET status = ?, result = ?, error = ?, updated_at = ? WHERE id = ? RETURNING *',
            [callStatus, json(callResult), json(callError), iso(input.now), call.id]
          )
        ).rows[0]!
      );
      if (this.options.resourceUses && call.kind === 'tool' && callStatus === 'succeeded')
        await recordCallResources(tx, this.options.resourceUses, {
          runId: attempt.runId,
          callId: call.id,
          tool: call.capabilityId,
          args: toolUserArguments(call.input),
          result: callResult,
          at: iso(input.now)
        });
      await this.emit(
        tx,
        attempt.runId,
        'call.settled',
        { callId: call.id, outcome: input.receipt.outcome },
        input.now
      );
      if (run.status === 'canceling' && !(await tx.query(IN_FLIGHT, [run.id])).rows.length) {
        const canceled = await tx.query(
          "UPDATE agent_runs SET status = 'canceled', updated_at = ? WHERE id = ? RETURNING *",
          [iso(input.now), run.id]
        );
        await this.emit(tx, run.id, 'run.canceled', { via: 'receipt' }, input.now);
        return {
          result: 'settled',
          call: updated,
          run: toRun(canceled.rows[0]!),
          runFinalized: true
        };
      }
      return { result: 'settled', call: updated, run, runFinalized: false };
    });
  }

  /**
   * Extends an in-flight attempt's lease on its own generation while its call
   * is dispatched and its Run running. An expired lease belongs to recovery:
   * renewal never revives it.
   */
  async renewDispatchLease(input: {
    attemptId: string;
    generation: number;
    leaseTtlMs: number;
    now: Date;
  }): Promise<boolean> {
    const runId = await this.attemptRunId(input.attemptId);
    if (!runId || !(await this.revalidateSessionRun(runId)).ok) return false;
    const { changes } = await this.engine.query(
      `UPDATE agent_attempts SET lease_expires_at = ?
       WHERE id = ? AND status = 'in-flight' AND generation = ? AND lease_expires_at > ?
         AND EXISTS (SELECT 1 FROM agent_calls c WHERE c.id = agent_attempts.call_id AND c.status = 'dispatched')
         AND EXISTS (SELECT 1 FROM agent_runs r WHERE r.id = agent_attempts.run_id
           AND r.status = 'running' AND r.lease_generation = ?)`,
      [
        iso(new Date(input.now.getTime() + input.leaseTtlMs)),
        input.attemptId,
        input.generation,
        iso(input.now),
        input.generation
      ]
    );
    return changes === 1;
  }

  /** Relinquishes an owned attempt's lease at once; recovery decides what happens to its call. */
  async releaseDispatchLease(input: {
    attemptId: string;
    generation: number;
    now: Date;
  }): Promise<boolean> {
    const now = iso(input.now);
    const { changes } = await this.engine.query(
      `UPDATE agent_attempts SET lease_expires_at = CASE WHEN lease_expires_at < ? THEN lease_expires_at ELSE ? END
       WHERE id = ? AND status = 'in-flight' AND generation = ?
         AND EXISTS (SELECT 1 FROM agent_calls c WHERE c.id = agent_attempts.call_id AND c.status = 'dispatched')
         AND EXISTS (SELECT 1 FROM agent_runs r WHERE r.id = agent_attempts.run_id AND r.lease_generation = ?)`,
      [now, now, input.attemptId, input.generation, input.generation]
    );
    return changes === 1;
  }

  /** A live bridge lease hides a run from adoption, but must keep recovery ticking. */
  async hasUnfinishedExecution(): Promise<boolean> {
    const owned = ownsExecution(this.engine, 'r.execution_scope');
    const { rows } = await this.engine.query(
      `SELECT 1 WHERE EXISTS (
         SELECT 1 FROM agent_runs r WHERE ${owned.sql} AND r.status IN ('pending', 'running', 'canceling')
       ) OR EXISTS (
         SELECT 1 FROM agent_attempts a JOIN agent_runs r ON r.id = a.run_id
         WHERE ${owned.sql} AND a.status = 'in-flight'
       ) OR EXISTS (
         SELECT 1 FROM agent_outbox o JOIN agent_runs r ON r.id = o.run_id
         WHERE ${owned.sql} AND o.claimed = false
       )`,
      [...owned.params, ...owned.params, ...owned.params]
    );
    return rows.length > 0;
  }

  async listActiveRunIds(
    limit: number,
    page?: { beforeId: string | undefined }
  ): Promise<string[]> {
    await this.engine.transact((tx) => this.assertCompositionOwner(tx, true));
    const served = this.servedRuns('');
    const { rows } = await this.engine.query(
      `SELECT id FROM agent_runs WHERE status IN ('pending', 'running', 'canceling') AND ${served.sql}
       ${page?.beforeId ? 'AND id < ?' : ''}
       ORDER BY ${page ? 'id DESC' : 'created_at, id'} LIMIT ?`,
      [...served.params, ...(page?.beforeId ? [page.beforeId] : []), limit]
    );
    return rows.map((row) => text(row['id']));
  }

  /** Lease and deadline recovery. An unknown external effect is never retried. */
  async recoverExpired(input: {
    now: Date;
    limit: number;
    canServeRun?: (run: RunRecord) => boolean;
  }): Promise<RecoveryAction[]> {
    await this.engine.transact((tx) => this.assertCompositionOwner(tx, true));
    const served = this.servedRuns('r.');
    const { rows: candidates } = await this.engine.query(
      `SELECT a.id, a.run_id FROM agent_attempts a JOIN agent_runs r ON r.id = a.run_id
       WHERE a.status = 'in-flight' AND a.lease_expires_at <= ? AND ${served.sql}
       ORDER BY a.dispatched_at LIMIT ?`,
      [iso(input.now), ...served.params, input.limit]
    );
    const actions: RecoveryAction[] = [];
    for (const candidate of candidates)
      actions.push(
        await this.writeRun(text(candidate['run_id']), (tx) =>
          this.recoverAttempt(tx, text(candidate['id']), text(candidate['run_id']), input)
        )
      );
    return actions;
  }

  private async recoverAttempt(
    tx: StorageTransaction,
    attemptId: string,
    candidateRunId: string,
    input: { now: Date; canServeRun?: (run: RunRecord) => boolean }
  ): Promise<RecoveryAction> {
    const now = iso(input.now);
    const attemptRow = await this.lockRow(tx, 'agent_attempts', attemptId);
    if (
      !attemptRow ||
      attemptRow['status'] !== 'in-flight' ||
      date(attemptRow['lease_expires_at']) > input.now
    )
      return { action: 'skipped', runId: candidateRunId };
    const attempt = toAttempt(attemptRow);
    const callRow = await this.lockRow(tx, 'agent_calls', attempt.callId);
    const runRow = await this.lockRun(tx, attempt.runId);
    if (!callRow || !runRow) throw new Error('Ledger references missing run');
    const call = toCall(callRow);
    const run = toRun(runRow);
    const runId = run.id;
    if (input.canServeRun && !input.canServeRun(run)) return { action: 'skipped', runId };
    await tx.query("UPDATE agent_attempts SET status = 'stale', settled_at = ? WHERE id = ?", [
      now,
      attempt.id
    ]);
    if (call.kind === 'tool' && call.sideEffect === 'external-unknown')
      await settleBusinessOperation(tx, {
        runId,
        callId: call.id,
        attemptId: attempt.id,
        outcome: 'external-unknown'
      });
    const finishCancel = async (via: string): Promise<boolean> => {
      if (run.status !== 'canceling' || (await tx.query(IN_FLIGHT, [runId])).rows.length)
        return false;
      await tx.query("UPDATE agent_runs SET status = 'canceled', updated_at = ? WHERE id = ?", [
        now,
        runId
      ]);
      await this.emit(tx, runId, 'run.canceled', { via }, input.now);
      return true;
    };
    const failRun = async (failure: { code: RunFailureCode; message: string }) => {
      assertTransition(run.status, 'failed');
      await tx.query(
        "UPDATE agent_runs SET status = 'failed', failure = ?, updated_at = ? WHERE id = ?",
        [json(failure), now, runId]
      );
      await this.emit(tx, runId, 'run.failed', { code: failure.code }, input.now);
      return { action: 'run-failed' as const, runId, ...failure };
    };
    if (call.status !== 'dispatched') {
      await finishCancel('lease-expiry');
      return { action: 'skipped', runId };
    }
    // A durable rejection proves this attempt could not cross admission.
    if (call.approval?.status === 'rejected') {
      const error = {
        code: 'tool_approval_rejected',
        message: call.approval.refusal ?? 'Tool call was rejected'
      };
      await tx.query('UPDATE agent_calls SET status = ?, error = ?, updated_at = ? WHERE id = ?', [
        run.status === 'canceling' ? 'canceled' : 'failed',
        json(error),
        now,
        call.id
      ]);
      await this.emit(tx, runId, 'call.failed', { callId: call.id, code: error.code }, input.now);
      if (await finishCancel('rejected-approval-recovery'))
        return { action: 'run-canceled', runId };
      return { action: 'call-failed', runId, callId: call.id, code: error.code };
    }
    const decision =
      runDeadlineExceeded(run, input.now) && call.sideEffect === 'none'
        ? 'fail-run'
        : call.sideEffect === 'external-unknown'
          ? 'unknown'
          : 'retry';
    if (decision === 'unknown') {
      await tx.query("UPDATE agent_calls SET status = 'unknown', updated_at = ? WHERE id = ?", [
        now,
        call.id
      ]);
      await this.emit(tx, runId, 'call.side-effect-unknown', { callId: call.id }, input.now);
      if (
        run.status === 'running' &&
        (run.driverState as { version?: string } | null)?.version === GRAPH_DRIVER_VERSION
      )
        return { action: 'call-failed', runId, callId: call.id, code: 'unknown_side_effect' };
      return failRun({
        code: 'unknown_side_effect',
        message: `Call ${call.id} expired with unknown external side effect`
      });
    }
    if (run.status === 'canceling') {
      // A canceling Run never re-queues work.
      await tx.query("UPDATE agent_calls SET status = 'canceled', updated_at = ? WHERE id = ?", [
        now,
        call.id
      ]);
      return (await finishCancel('lease-expiry'))
        ? { action: 'run-canceled', runId }
        : { action: 'skipped', runId };
    }
    if (decision === 'fail-run') {
      await tx.query(
        "UPDATE agent_calls SET status = 'failed', error = ?, updated_at = ? WHERE id = ?",
        [json({ code: 'deadline_exceeded', message: 'Run deadline exceeded' }), now, call.id]
      );
      return failRun({
        code: 'budget_exhausted',
        message:
          'Run deadline exceeded; declare a larger submission.budget.runDeadlineMs for this lane to continue longer'
      });
    }
    if (!checkAttemptBudget(run, call, input.now).ok) {
      await tx.query(
        "UPDATE agent_calls SET status = 'failed', error = ?, updated_at = ? WHERE id = ?",
        [json({ code: 'attempt_budget', message: 'Attempt budget exhausted' }), now, call.id]
      );
      await this.emit(tx, runId, 'call.settled', { callId: call.id, outcome: 'failed' }, input.now);
      return { action: 'call-failed', runId, callId: call.id, code: 'attempt_budget' };
    }
    await tx.query("UPDATE agent_calls SET status = 'intended', updated_at = ? WHERE id = ?", [
      now,
      call.id
    ]);
    await tx.query(
      'INSERT INTO agent_outbox (run_id, call_id, generation, created_at) VALUES (?, ?, ?, ?)',
      [runId, call.id, run.leaseGeneration, now]
    );
    await this.emit(tx, runId, 'call.re-dispatched', { callId: call.id }, input.now);
    return { action: 're-dispatched', runId, callId: call.id };
  }

  /**
   * Claims the next dispatchable outbox entry, least recently served actor
   * first. Entries of voided branches are consumed and skipped so they never
   * strand later work behind them.
   */
  async claimDispatch(input: DispatchClaimInput): Promise<DispatchClaim | null> {
    const skipped: EngineValue[] = [];
    for (let scanned = 0; scanned < 256; scanned++) {
      const served = this.servedRuns('r.');
      const entry = await this.one(
        `SELECT o.id, o.call_id, o.run_id, r.tenant_id, r.idempotency_key, r.status FROM agent_outbox o
         JOIN agent_runs r ON r.id = o.run_id
         LEFT JOIN resource_run_dispatch_fairness fair ON fair.actor = r.dispatch_actor
         WHERE o.claimed = false ${skipped.length ? `AND o.id NOT IN (${placeholders(skipped.length)})` : ''}
           AND ${served.sql}
         ORDER BY CASE WHEN fair.served_at IS NULL THEN 0 ELSE 1 END, fair.served_at, o.id LIMIT 1`,
        [...skipped, ...served.params]
      );
      if (!entry) return null;
      if (
        input.canAdvance &&
        entry['status'] === 'running' &&
        !(await input.canAdvance({
          id: text(entry['run_id']),
          tenantId: text(entry['tenant_id']),
          idempotencyKey: text(entry['idempotency_key'])
        }))
      ) {
        skipped.push(entry['id']!);
        continue;
      }
      // The run key first, then the fairness lock: the order of every run ledger writer.
      const outcome = await this.engine.coordinate(`agent-run:${text(entry['run_id'])}`, () =>
        this.dispatchEntry(entry, input)
      );
      if (outcome === 'abort') return null;
      if (outcome === 'retry') continue;
      if (outcome !== 'skip') return outcome;
      skipped.push(entry['id']!);
    }
    return null;
  }

  private async dispatchEntry(
    entry: Row,
    input: DispatchClaimInput
  ): Promise<DispatchClaim | 'abort' | 'retry' | 'skip'> {
    const entryId = entry['id']!;
    const runId = text(entry['run_id']);
    const callId = text(entry['call_id']);
    const now = iso(input.now);
    // The approval recheck may be slow, so it runs before the transaction on the
    // rows as they stand; the transaction refuses it unless they are unchanged.
    let recheck: { call: Row; run: Row; verdict: CallVerdict | null } | undefined;
    if (input.recheckApproval) {
      const call = await this.one('SELECT * FROM agent_calls WHERE id = ?', [callId]);
      const run = await this.one('SELECT * FROM agent_runs WHERE id = ?', [runId]);
      if (
        call &&
        run &&
        dispatchable(call, run) &&
        shouldRecheckCallApproval(toCall(call)) &&
        (!input.canServeRun || input.canServeRun(toRun(run)))
      )
        recheck = {
          call,
          run,
          verdict: await input.recheckApproval(toRun(run), toCall(call))
        };
    }
    return this.transactRun(async (tx) => {
      await tx.lock('run-dispatch-fair/claim');
      const runRow = await this.lockRun(tx, runId);
      const callRow = await this.lockRow(tx, 'agent_calls', callId);
      if (runRow && input.canServeRun && !input.canServeRun(toRun(runRow))) return 'skip';
      if (
        runRow &&
        callRow &&
        dispatchable(callRow, runRow) &&
        shouldRecheckCallApproval(toCall(callRow)) &&
        input.recheckApproval &&
        !(
          recheck &&
          sameColumns(recheck.call, callRow, CALL_RECHECK_COLUMNS) &&
          sameColumns(recheck.run, runRow, RUN_RECHECK_COLUMNS)
        )
      )
        return 'retry';
      const claimed = await tx.query(
        'UPDATE agent_outbox SET claimed = true, claimed_by = ?, claimed_at = ? WHERE id = ? AND claimed = false',
        [input.workerId, now, entryId]
      );
      if (claimed.changes !== 1) return 'skip';
      if (!callRow || !runRow) return 'abort';
      // Consumed: the voided entry never dispatches again.
      if (!dispatchable(callRow, runRow)) return 'skip';
      const run = toRun(runRow);
      const call = toCall(callRow);
      const unclaim = async () => {
        await tx.query(
          'UPDATE agent_outbox SET claimed = false, claimed_by = NULL, claimed_at = NULL WHERE id = ?',
          [entryId]
        );
        return 'skip' as const;
      };
      if (
        recheck &&
        shouldRecheckCallApproval(call) &&
        recheckUnstartedCallApproval(run, call, recheck.verdict, input.now)
      ) {
        await tx.query('UPDATE agent_calls SET approval = ?, updated_at = ? WHERE id = ?', [
          json(call.approval),
          now,
          call.id
        ]);
        await this.emit(
          tx,
          run.id,
          call.approval?.status === 'pending' ? 'call.approval_requested' : 'call.approval_decided',
          { callId: call.id, ...call.approval },
          input.now
        );
      }
      if (
        call.approval?.status === 'pending' ||
        (call.approval && runDeadlineExceeded(run, input.now))
      ) {
        if (
          !runDeadlineExceeded(run, input.now) ||
          (await tx.query(IN_FLIGHT, [runId])).rows.length
        )
          return unclaim();
        await tx.query(
          "UPDATE agent_calls SET status = 'canceled', updated_at = ? WHERE run_id = ? AND status = 'intended'",
          [now, runId]
        );
        await tx.query(
          "UPDATE agent_outbox SET claimed = true, claimed_by = 'approval-deadline', claimed_at = ? WHERE run_id = ? AND claimed = false",
          [now, runId]
        );
        await tx.query(
          "UPDATE agent_runs SET status = 'failed', failure = ?, updated_at = ? WHERE id = ?",
          [
            json({
              code: 'budget_exhausted',
              message:
                'Run deadline expired while awaiting tool approval; declare a larger submission.budget.runDeadlineMs for this lane to continue longer'
            }),
            now,
            runId
          ]
        );
        await this.emit(tx, runId, 'run.failed', { code: 'budget_exhausted' }, input.now);
        return 'skip';
      }
      // A present selector returning null means no admissible target: the
      // attempt records 'unassigned' and the caller refuses it with zero
      // execution. Only an absent selector falls back to local-trusted.
      const selected = input.selectTarget
        ? input.selectTarget({ call, run })
        : ({ id: 'local-trusted', kind: 'local-trusted' } as const);
      if (!selected && input.skipUnserviceable) return unclaim();
      const target = selected ?? null;
      await tx.query(
        `INSERT INTO resource_run_dispatch_fairness (actor, served_at)
         SELECT dispatch_actor, ? FROM agent_runs WHERE id = ?
         ON CONFLICT (actor) DO UPDATE SET served_at = excluded.served_at`,
        [await tx.now(), runId]
      );
      const attemptId = newEntityId();
      const attempt = toAttempt(
        (
          await tx.query(
            `INSERT INTO agent_attempts (id, call_id, run_id, generation, target_id, status,
               lease_expires_at, dispatched_at, settled_at, receipt)
             VALUES (?, ?, ?, ?, ?, 'in-flight', ?, ?, NULL, NULL) RETURNING *`,
            [
              attemptId,
              callId,
              runId,
              run.leaseGeneration,
              target?.id ?? 'unassigned',
              iso(new Date(input.now.getTime() + input.leaseTtlMs)),
              now
            ]
          )
        ).rows[0]!
      );
      const claimedInput = claimModelInput(call, input.now, attemptId);
      await tx.query(
        "UPDATE agent_calls SET status = 'dispatched', attempt_count = attempt_count + 1, updated_at = ?, input = ? WHERE id = ?",
        [now, json(claimedInput), callId]
      );
      await tx.query('UPDATE agent_runs SET usage = ?, updated_at = ? WHERE id = ?', [
        json({ ...run.usage, attemptsCreated: run.usage.attemptsCreated + 1 }),
        now,
        runId
      ]);
      const dispatched: CallRecord = {
        ...call,
        input: claimedInput,
        status: 'dispatched',
        attemptCount: call.attemptCount + 1
      };
      const command: ExecutionCommand = {
        callId: dispatched.id,
        attemptId,
        leaseGeneration: run.leaseGeneration,
        capabilityId: dispatched.capabilityId,
        capabilityVersion: dispatched.capabilityVersion,
        input: dispatched.input,
        idempotencyKey: dispatched.idempotencyKey,
        deadlineMs: modelInputDeadlineMs(dispatched, input.now),
        authorization: {
          tenantId: run.tenantId,
          workspaceId: run.workspaceId,
          subject: `run:${run.id}`,
          grants: [dispatched.capabilityId]
        },
        target: { id: target?.id ?? 'unassigned', kind: target?.kind ?? 'local-trusted' }
      };
      return { command, attempt, call: dispatched, run };
    });
  }

  /**
   * Commits one driver step: its calls, checkpoint and patch together, or
   * nothing when the Run moved past what the driver saw.
   */
  async commitDriver(command: CommitDriverInput): Promise<CommitDriverResult> {
    const input = structuredClone(command);
    return this.writeRun(input.runId, async (tx): Promise<CommitDriverResult> => {
      const row = await this.lockRun(tx, input.runId);
      const run = row ? toRun(row) : null;
      const refusal = driverCommitRefusal(run, input);
      if (refusal) return { outcome: 'rejected', reason: refusal };
      const current = run!;
      if (input.calls.length) {
        const duplicates = await tx.query(
          `SELECT 1 AS duplicate FROM agent_calls WHERE id IN (${placeholders(input.calls.length)})
           OR (run_id = ? AND idempotency_key IN (${placeholders(input.calls.length)})) LIMIT 1`,
          [
            ...input.calls.map((call) => call.callId),
            input.runId,
            ...input.calls.map((call) => call.idempotencyKey)
          ]
        );
        if (duplicates.rows.length) return { outcome: 'rejected', reason: 'duplicate' };
      }
      if (driverCommitBudgetExceeded(current, input))
        return { outcome: 'rejected', reason: 'budget' };
      const { patch, now } = input;
      const nextState = patch.driverState !== undefined ? patch.driverState : current.driverState;
      if (patch.status && isTerminalRun(patch.status)) {
        await tx.query(
          "UPDATE agent_calls SET status = 'canceled', updated_at = ? WHERE run_id = ? AND status = 'intended'",
          [iso(now), current.id]
        );
        await tx.query(
          "UPDATE agent_outbox SET claimed = true, claimed_by = 'run-settled', claimed_at = ? WHERE run_id = ? AND claimed = false",
          [iso(now), current.id]
        );
      }
      const calls: CallRecord[] = [];
      for (const intent of input.calls)
        calls.push(await this.insertCall(tx, current, { ...intent, runId: current.id, now }));
      let checkpoint: CheckpointRecord | null = null;
      if (input.checkpoint) {
        const inserted = await tx.query(
          `INSERT INTO agent_checkpoints (id, run_id, generation, state, reason, created_at)
           VALUES (?, ?, ?, ?, ?, ?) RETURNING *`,
          [
            input.checkpoint.id,
            current.id,
            current.leaseGeneration,
            json(nextState),
            input.checkpoint.reason,
            iso(now)
          ]
        );
        checkpoint = toCheckpoint(inserted.rows[0]!);
      }
      const updated = await tx.query(
        `UPDATE agent_runs SET status = ?, driver_state = ?, output = ?, failure = ?, barrier = ?,
           usage = ?, driver_version = driver_version + 1, updated_at = ?
         WHERE id = ? RETURNING *`,
        [
          patch.status ?? current.status,
          json(nextState),
          patch.output !== undefined ? patch.output : current.output,
          json(patch.failure !== undefined ? patch.failure : current.failure),
          json(patch.barrier ?? current.barrier),
          json({ ...current.usage, callsCreated: current.usage.callsCreated + calls.length }),
          iso(now),
          current.id
        ]
      );
      if (patch.event) await this.emit(tx, current.id, patch.event.type, patch.event.payload, now);
      return { outcome: 'committed', run: toRun(updated.rows[0]!), calls, checkpoint };
    });
  }

  /** Inside the transaction that holds `run`. */
  private async insertCall(
    tx: StorageTransaction,
    run: RunRecord,
    input: CreateCallInput
  ): Promise<CallRecord> {
    const task = (
      await tx.query('SELECT id FROM agent_tasks WHERE run_id = ? ORDER BY created_at LIMIT 1', [
        input.runId
      ])
    ).rows[0];
    if (!task) throw new Error(`Run ${input.runId} has no task`);
    if (input.businessOperation && !input.preDispatchError) {
      try {
        await prepareBusinessOperation(tx, {
          ...input.businessOperation,
          source: 'workflow',
          runId: run.id,
          callId: input.callId,
          tool: input.capabilityId,
          capability: input.capabilityId
        });
      } catch (error) {
        if (
          !(error instanceof Error) ||
          !['business_operation_owner_required', 'business_operation_object_missing'].includes(
            error.message
          )
        )
          throw error;
        input = {
          ...input,
          preDispatchError: {
            code: error.message,
            message: '无法确定本次操作的账户或目标对象，未发送请求。'
          }
        };
      }
    }
    const record = toCall(
      (
        await tx.query(
          `INSERT INTO agent_calls (id, run_id, task_id, kind, status, capability_id, capability_version,
             input, idempotency_key, generation, attempt_count, side_effect, deadline_at, result, error,
             created_at, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, ?, ?, NULL, ?, ?, ?) RETURNING *`,
          [
            input.callId,
            input.runId,
            text(task['id']),
            input.kind,
            input.preDispatchError ? 'failed' : 'intended',
            input.capabilityId,
            input.capabilityVersion,
            json(input.input),
            input.idempotencyKey,
            run.leaseGeneration,
            input.sideEffect,
            input.deadlineAt ? iso(input.deadlineAt) : null,
            input.preDispatchError ? json(input.preDispatchError) : null,
            iso(input.now),
            iso(input.now)
          ]
        )
      ).rows[0]!
    );
    if (input.preDispatchError) {
      await this.emit(
        tx,
        run.id,
        'call.failed',
        { callId: record.id, code: input.preDispatchError.code },
        input.now
      );
      return record;
    }
    record.approval = approvalFromVerdict(run, record, input.approvalVerdict);
    if (record.approval) {
      await tx.query('UPDATE agent_calls SET approval = ? WHERE id = ?', [
        json(record.approval),
        record.id
      ]);
      if (record.approval.status === 'pending')
        await this.emit(
          tx,
          run.id,
          'call.approval_requested',
          { callId: record.id, requestDigest: record.approval.requestDigest },
          input.now
        );
    }
    await tx.query(
      'INSERT INTO agent_outbox (run_id, call_id, generation, created_at) VALUES (?, ?, ?, ?)',
      [input.runId, input.callId, run.leaseGeneration, iso(input.now)]
    );
    return record;
  }

  async createCall(input: CreateCallInput): Promise<CreateCallResult> {
    return this.writeRun(input.runId, async (tx): Promise<CreateCallResult> => {
      const row = await this.lockRun(tx, input.runId);
      if (!row) return { outcome: 'rejected', reason: 'run-missing' };
      const run = toRun(row);
      if (run.status !== 'running') return { outcome: 'rejected', reason: 'run-not-active' };
      if (run.barrier.active) return { outcome: 'rejected', reason: 'barrier-active' };
      const duplicate = await tx.query(
        'SELECT 1 AS duplicate FROM agent_calls WHERE run_id = ? AND idempotency_key = ?',
        [input.runId, input.idempotencyKey]
      );
      if (duplicate.rows.length) return { outcome: 'rejected', reason: 'duplicate' };
      if (!checkCallBudget(run, input.now).ok) return { outcome: 'rejected', reason: 'budget' };
      const call = await this.insertCall(tx, run, input);
      await tx.query('UPDATE agent_runs SET usage = ?, updated_at = ? WHERE id = ?', [
        json({ ...run.usage, callsCreated: run.usage.callsCreated + 1 }),
        iso(input.now),
        input.runId
      ]);
      return { outcome: 'created', call };
    });
  }

  /**
   * Writes the Run's native ledger in the order its writers take it: the Run,
   * then its writer mappings.
   */
  private async lockNativeRun(tx: StorageTransaction, runId: string): Promise<boolean> {
    if (!(await this.lockRun(tx, runId))) return false;
    await tx.query('UPDATE agent_session_mappings SET run_id = run_id WHERE run_id = ?', [runId]);
    return true;
  }

  async recordConnectionRequest(
    input: RecordConnectionRequestInput
  ): Promise<RunConnectionRequestRecord | null> {
    return this.writeConnectionRequest(input);
  }

  async respondConnectionRequest(
    input: RespondConnectionRequestInput
  ): Promise<RunConnectionRequestRecord | null> {
    return this.writeConnectionRequest(input.preparation, input);
  }

  private async writeConnectionRequest(
    input: RecordConnectionRequestInput,
    answer?: RespondConnectionRequestInput
  ): Promise<RunConnectionRequestRecord | null> {
    const reference = input.reference;
    const stale = new Error('connection preparation expired');
    // The preparation, read again with the clock at that point, must still
    // stand once the request is written, or nothing is.
    const live = async (tx: StorageTransaction, runDeadline: string) => {
      const now = await tx.now();
      const query = nativePreparationQuery(this.engine, reference, now);
      if (!(runDeadline > now) || !(await tx.query(query.sql, query.params)).rows.length)
        throw stale;
    };
    try {
      return await this.writeRun(reference.runId, async (tx) => {
        if (!(await this.lockNativeRun(tx, reference.runId))) return null;
        const now = await tx.now();
        const query = nativePreparationQuery(this.engine, reference, now);
        const row = (await tx.query(query.sql, query.params)).rows[0];
        if (!row) return null;
        this.assertComposition(row);
        const run = toRun(row);
        const admitted = admitConnectionRequest(input, run, { preparation_now: now });
        if (!admitted) return null;
        const response = answer ? admitConnectionResponse(answer, admitted.details) : null;
        if (answer && !response) return null;
        const matching = async (
          request: typeof admitted.details,
          status: 'pending' | 'dismissed'
        ) => {
          const { rows } = await tx.query(
            `SELECT * FROM agent_run_connection_requests
             WHERE run_id = ? AND binding_digest = ? AND call_id <> ? AND status = ?`,
            [run.id, reference.bindingDigest, reference.callId, status]
          );
          const key = connectionRequestTarget(run, request);
          return rows
            .map(toConnectionRequest)
            .filter((row) => connectionRequestTarget(run, row) === key);
        };
        if (answer && response) {
          const identity = [
            answer.requestId,
            reference.runId,
            reference.callId,
            reference.bindingDigest,
            admitted.requestDigest
          ];
          const where =
            'id = ? AND run_id = ? AND call_id = ? AND binding_digest = ? AND request_digest = ?';
          await tx.query(
            `UPDATE agent_run_connection_requests
               SET response = ?, status = ?, revision = revision + 1, responded_at = ?
             WHERE ${where} AND status = 'pending' AND revision = ? AND expires_at > ?`,
            [json(response), response.kind, now, ...identity, answer.expectedRevision, now]
          );
          // The same answer repeated reads back the first one; any other is refused.
          const answered = (
            await tx.query(
              `SELECT * FROM agent_run_connection_requests
               WHERE ${where} AND revision = ? AND status = ? AND expires_at > ?`,
              [...identity, answer.expectedRevision + 1, response.kind, now]
            )
          ).rows[0];
          const record = answered ? toConnectionRequest(answered) : null;
          if (
            !record ||
            !requireDefaultAgentRuntimeDeepEqual().deepStrictEqual(record.response, response)
          )
            throw stale;
          if (
            answer.account &&
            response.kind === 'selected' &&
            (answer.account.scope.providerId !== admitted.details.requirement.providerId ||
              !(await this.pinAccount(
                tx,
                run,
                admitted.details.requirement.connectorId,
                response.selection,
                answer.account
              )))
          )
            throw stale;
          if (response.kind === 'dismissed') {
            for (const other of await matching(record, 'pending'))
              await tx.query(
                `UPDATE agent_run_connection_requests SET status='cancelled', revision=revision+1
                 WHERE id=? AND status='pending' AND expires_at>?`,
                [other.id, now]
              );
          }
          await live(tx, admitted.runDeadline);
          return record;
        }
        if (
          (await matching(admitted.details, 'dismissed')).some(
            (row) => row.response?.kind === 'dismissed'
          )
        )
          throw new ConnectionRequestDismissed();
        await tx.query(
          `INSERT INTO agent_run_connection_requests
             (id, run_id, call_id, binding_digest, request_digest, details, expires_at)
           VALUES (?, ?, ?, ?, ?, ?, ?) ON CONFLICT (run_id, call_id) DO NOTHING`,
          [
            newEntityId(),
            reference.runId,
            reference.callId,
            reference.bindingDigest,
            admitted.requestDigest,
            json(admitted.details),
            admitted.expiresAt
          ]
        );
        await tx.query(
          `UPDATE agent_run_connection_requests SET status = 'expired', revision = revision + 1
           WHERE run_id = ? AND call_id = ? AND status = 'pending' AND expires_at <= ?`,
          [reference.runId, reference.callId, now]
        );
        const recorded = (
          await tx.query(
            `SELECT * FROM agent_run_connection_requests
             WHERE run_id = ? AND call_id = ? AND binding_digest = ? AND request_digest = ?`,
            [reference.runId, reference.callId, reference.bindingDigest, admitted.requestDigest]
          )
        ).rows[0];
        if (!recorded) throw stale;
        await live(tx, admitted.runDeadline);
        return toConnectionRequest(recorded);
      });
    } catch (error) {
      if (error === stale) return null;
      throw error;
    }
  }

  async pinPreparedConnection(
    reference: NativeToolPreparationReference,
    connectorId: string,
    connectionId: string,
    account: RunConnectionAccount
  ): Promise<boolean> {
    const stale = new Error('connection preparation expired');
    try {
      return await this.writeRun(reference.runId, async (tx) => {
        if (!(await this.lockNativeRun(tx, reference.runId))) return false;
        const prepared = async () => {
          const now = await tx.now();
          const query = nativePreparationQuery(this.engine, reference, now, reference.callId);
          const row = (await tx.query(query.sql, query.params)).rows[0];
          if (!row) return null;
          this.assertComposition(row);
          const run = toRun(row);
          const observed = preparedConnectionRequestSnapshot(reference, run, {
            connection_request: joinedRequest(row),
            preparation_now: now
          });
          if (
            !observed ||
            (observed.kind === 'request' &&
              (observed.expired ||
                observed.request.status !== 'selected' ||
                observed.request.requirement.connectorId !== connectorId ||
                observed.request.requirement.providerId !== account.scope.providerId ||
                observed.request.response?.kind !== 'selected' ||
                observed.request.response.selection.connectionId !== connectionId))
          )
            return null;
          const connector = run.binding?.tools.find(
            (t) => t.connector?.connectorId === connectorId
          )?.connector;
          return connector &&
            (connector.connectionId === null || connector.connectionId === connectionId)
            ? run
            : null;
        };
        const run = await prepared();
        if (
          !run ||
          !(await this.pinAccount(tx, run, connectorId, { kind: 'local', connectionId }, account))
        )
          return false;
        if (!(await prepared())) throw stale;
        return true;
      });
    } catch (error) {
      if (error === stale) return false;
      throw error;
    }
  }

  async readPreparedConnectionRequest(
    reference: NativeToolPreparationReference
  ): Promise<PreparedConnectionRequestObservation | null> {
    const now = await this.engine.now();
    const query = nativePreparationQuery(this.engine, reference, now, reference.callId);
    const row = await this.one(query.sql, query.params);
    if (!row) return null;
    this.assertComposition(row);
    return preparedConnectionRequestSnapshot(reference, toRun(row), {
      connection_request: joinedRequest(row),
      preparation_now: now
    });
  }

  async readNativeConnectionChoice(
    reference: NativeToolDispatchReference
  ): Promise<NativeConnectionChoice | null> {
    const now = await this.engine.now();
    const query = nativeDispatchQuery(this.engine, reference, now, reference.callId);
    const row = await this.one(query.sql, query.params);
    if (!row) return null;
    this.assertComposition(row);
    const run = toRun(row);
    const dispatch = { ...dispatchRow(row), native_now: now };
    return nativeConnectionChoiceSnapshot(
      nativeToolDispatchSnapshot(reference, run, dispatch),
      run,
      { connection_request: joinedRequest(row), native_now: now }
    );
  }

  /**
   * With `lockForMutation`, the Run and its writer mapping stay shared and the
   * correlation exclusive until the host's open resource transaction ends.
   */
  async readNativeToolDispatch(
    reference: NativeToolDispatchReference,
    lockForMutation = false
  ): Promise<NativeToolDispatchSnapshot | null> {
    if (reference.kind !== 'native-tool') return null;
    if (!lockForMutation) return this.nativeToolDispatch(this.engine, reference);
    if (!this.options.hostTransaction?.()) throw new Error('resource_transaction_required');
    return this.engine.transact((tx) => this.readNativeToolDispatchIn(tx, reference));
  }

  /**
   * `readNativeToolDispatch` locked for a mutation that `tx` commits: the Run
   * and its writer mapping stay shared and the correlation exclusive until then.
   */
  async readNativeToolDispatchIn(
    tx: StorageTransaction,
    reference: NativeToolDispatchReference
  ): Promise<NativeToolDispatchSnapshot | null> {
    if (reference.kind !== 'native-tool') return null;
    try {
      await tx.guard([
        {
          sql: 'SELECT id FROM agent_runs WHERE id = ?',
          params: [reference.runId],
          expectRows: 1
        },
        {
          sql: `SELECT run_id FROM agent_session_mappings
                WHERE run_id = ? AND runtime_session_id = ? AND writer_fence = ?`,
          params: [reference.runId, reference.runtimeSessionId, reference.writerFence],
          expectRows: 1
        }
      ]);
    } catch (error) {
      if (error instanceof StorageEngineError && error.code === 'engine_expectation_failed')
        return null;
      throw error;
    }
    await tx.query(
      'UPDATE agent_call_correlations SET call_id = call_id WHERE run_id = ? AND call_id = ?',
      [reference.runId, reference.callId]
    );
    return this.nativeToolDispatch(tx, reference);
  }

  private async nativeToolDispatch(
    on: Pick<StorageTransaction, 'now' | 'query'>,
    reference: NativeToolDispatchReference
  ): Promise<NativeToolDispatchSnapshot | null> {
    const now = await on.now();
    const query = nativeDispatchQuery(this.engine, reference, now);
    const { rows } = await on.query(query.sql, query.params);
    if (rows.length !== 1) return null;
    const row = rows[0]!;
    this.assertComposition(row);
    return nativeToolDispatchSnapshot(reference, toRun(row), {
      ...dispatchRow(row),
      native_now: now
    });
  }

  async bindRunConnection(input: BindRunConnectionInput): Promise<RunConnectionSelection | null> {
    const stale = new Error('run connection dispatch expired');
    try {
      const result = await this.writeRun(input.runId, async (tx) => {
        let fence: () => Promise<boolean>;
        let accepted: RunRecord;
        let dispatch:
          Pick<NativeToolDispatchSnapshot, 'capabilityId' | 'arguments' | 'sideEffect'> | undefined;
        if (input.native) {
          const native = input.native;
          // The native ledger order: Run, writer mapping, correlation. A native
          // invocation never takes legacy attempt rows.
          if (!(await this.lockNativeRun(tx, input.runId))) return null;
          await tx.query(
            'UPDATE agent_call_correlations SET call_id = call_id WHERE run_id = ? AND call_id = ?',
            [input.runId, input.callId]
          );
          const now = await tx.now();
          const query = nativeDispatchQuery(this.engine, native, now, native.callId);
          const row = (await tx.query(query.sql, query.params)).rows[0];
          if (!row) return null;
          this.assertComposition(row);
          const run = toRun(row);
          const snapshot = nativeToolDispatchSnapshot(native, run, {
            ...dispatchRow(row),
            native_now: now
          });
          if (!snapshot || !nativeRunConnectionAdmission(input, run, snapshot)) return null;
          const choice = nativeConnectionChoiceSnapshot(snapshot, run, {
            connection_request: joinedRequest(row),
            native_now: now
          });
          if (
            !choice ||
            (choice.kind === 'selected' &&
              (input.selection.kind !== 'local' ||
                choice.selection.connectionId !== input.selection.connectionId))
          )
            return null;
          accepted = run;
          if (
            run.binding?.tools.find((tool) => tool.capability === snapshot.capabilityId)?.connector
              ?.unbound
          )
            dispatch = snapshot;
          const deadline = iso(new Date(runDeadlineAt(run) ?? MAX_DEADLINE));
          fence = async () => {
            const at = await tx.now();
            const current = nativeDispatchQuery(this.engine, native, at);
            return (
              deadline > at &&
              (choice.kind === 'absent' || choice.expiresAt > at) &&
              (await tx.query(current.sql, current.params)).rows.length > 0
            );
          };
        } else {
          // Attempt, call, then Run: the order of every settling writer.
          const attempt = (
            await tx.query(
              'UPDATE agent_attempts SET status = status WHERE id = ? AND run_id = ? RETURNING *',
              [input.attemptId, input.runId]
            )
          ).rows[0];
          if (attempt?.['status'] !== 'in-flight') return null;
          const call = (
            await tx.query(
              "UPDATE agent_calls SET status = status WHERE id = ? AND run_id = ? AND status = 'dispatched' RETURNING *",
              [input.callId, input.runId]
            )
          ).rows[0];
          if (!call) return null;
          const row = await this.lockRun(tx, input.runId);
          const run = row ? toRun(row) : null;
          const record = toCall(call);
          if (
            !run ||
            !runConnectionAdmission(
              input,
              run,
              record,
              toAttempt(attempt),
              Date.parse(await tx.now())
            )
          )
            return null;
          accepted = run;
          if (
            run.binding?.tools.find((tool) => tool.capability === record.capabilityId)?.connector
              ?.unbound
          )
            dispatch = {
              capabilityId: record.capabilityId,
              arguments: toolUserArguments(record.input),
              sideEffect: record.sideEffect
            };
          const deadline = iso(new Date(runDeadlineAt(run) ?? MAX_DEADLINE));
          fence = async () => {
            const at = await tx.now();
            const current = legacyDispatchQuery(input, at);
            return deadline > at && (await tx.query(current.sql, current.params)).rows.length > 0;
          };
        }
        // A pre-protocol in-flight attempt may already have sent a request.
        // Never infer its account from today's preference.
        const protocol = await tx.query(
          `SELECT 1 AS admitted WHERE EXISTS (
             SELECT 1 FROM agent_run_connection_protocols WHERE run_id = ? AND version = 'run-connection/v1'
           ) OR EXISTS (SELECT 1 FROM agent_run_connections WHERE run_id = ? AND connector_id = ? AND binding_digest = ?)`,
          [input.runId, input.runId, input.connectorId, input.bindingDigest]
        );
        if (!protocol.rows.length || !(await fence())) return null;
        if (
          input.account &&
          !(await this.pinAccount(tx, accepted, input.connectorId, input.selection, input.account))
        )
          return null;
        await tx.query(
          `INSERT INTO agent_run_connections (run_id, connector_id, binding_digest, selection)
           VALUES (?, ?, ?, ?) ON CONFLICT (run_id, connector_id) DO NOTHING`,
          [input.runId, input.connectorId, input.bindingDigest, json(input.selection)]
        );
        const bound = (
          await tx.query(
            'SELECT selection FROM agent_run_connections WHERE run_id = ? AND connector_id = ? AND binding_digest = ?',
            [input.runId, input.connectorId, input.bindingDigest]
          )
        ).rows[0];
        if (!bound || !(await fence())) throw stale;
        const winner = parse<RunConnectionSelection>(bound['selection']);
        // Only the connection that won the Run binding determines the conflict scope.
        if (
          winner &&
          dispatch &&
          (dispatch.sideEffect === 'external-unknown' || input.businessOperation?.check)
        ) {
          const operation = parseConnectorCapability(dispatch.capabilityId);
          if (!operation || winner.kind !== 'local') throw stale;
          const claimed = await claimBusinessOperation(tx, {
            source: input.native ? 'native' : 'workflow',
            runId: input.runId,
            callId: input.callId,
            attemptId: input.attemptId,
            capability: dispatch.capabilityId,
            tool: dispatch.capabilityId,
            operation: operation.operationId,
            arguments: dispatch.arguments,
            resolvedConnectionId: winner.connectionId,
            ...(input.businessOperation ? { declaration: input.businessOperation } : {})
          });
          if (!(await fence())) throw stale;
          if (claimed.state !== 'new') return new RunConnectionOperationConflict(claimed.state);
        }
        return winner;
      });
      if (result instanceof RunConnectionOperationConflict) throw result;
      return result;
    } catch (error) {
      if (error === stale) return null;
      throw error;
    }
  }

  /**
   * Moves a dispatched model call's input between assembly states. The
   * Session authority of its Run is rechecked first, under the run key.
   */
  async transitionModelInput(input: ModelInputTransition): Promise<CallRecord | null> {
    const snapshot = structuredClone(input);
    const located = await this.one('SELECT run_id FROM agent_attempts WHERE id = ?', [
      snapshot.attemptId
    ]);
    if (!located) return null;
    const runId = text(located['run_id']);
    return this.engine.coordinate(`agent-run:${runId}`, async () => {
      if (!(await this.revalidateSessionRun(runId)).ok) return null;
      return this.transactRun(async (tx) => {
        const attempt = await this.lockRow(tx, 'agent_attempts', snapshot.attemptId);
        if (!attempt || text(attempt['run_id']) !== runId) return null;
        const call = await this.lockRow(tx, 'agent_calls', text(attempt['call_id']));
        const run = await this.lockRun(tx, runId);
        if (!call || !run) return null;
        const changed = modelInputTransition(
          toRun(run),
          toCall(call),
          toAttempt(attempt),
          snapshot
        );
        if (!changed) return null;
        const updated = await tx.query(
          'UPDATE agent_calls SET input = ?, updated_at = ? WHERE id = ? RETURNING *',
          [json(changed.input), iso(snapshot.now), text(call['id'])]
        );
        await this.emit(
          tx,
          runId,
          snapshot.action.kind === 'replace'
            ? 'context.input_reassembled'
            : 'context.executor_entered',
          changed.event,
          snapshot.now
        );
        return toCall(updated.rows[0]!);
      });
    });
  }

  /**
   * Changes the Run's approval mode and reconciles its calls and its pending
   * tool approvals. The Session authority is rechecked while the Run is held.
   */
  async changeApprovalMode(input: ApprovalModeChange): Promise<ApprovalModeChangeResult> {
    return this.engine.coordinate(`agent-run:${input.runId}`, async () => {
      const observed = await this.transactRun(async (tx) => {
        const row = await this.lockRun(tx, input.runId);
        return { row, result: checkApprovalModeChange(row ? toRun(row) : null, input) };
      });
      const result = observed.result;
      if (result.outcome === 'rejected') return result;
      if (!(await this.revalidateSessionRun(input.runId)).ok)
        return { outcome: 'rejected', reason: 'stale' };
      if (result.outcome === 'duplicate') return result;
      return this.transactRun(async (tx): Promise<ApprovalModeChangeResult> => {
        const row = await this.lockRun(tx, input.runId);
        if (!row || !sameColumns(row, observed.row!, RUN_RECHECK_COLUMNS))
          return { outcome: 'rejected', reason: 'stale' };
        const run = toRun(row);
        const now = iso(input.now);
        run.approvalPolicy = {
          mode: result.mode,
          revision: result.revision,
          updatedAt: now,
          updatedBy: input.principal.subject.id
        };
        await tx.query(
          'UPDATE agent_runs SET approval_policy = ?, driver_version = driver_version + 1, updated_at = ? WHERE id = ?',
          [json(run.approvalPolicy), now, run.id]
        );
        // A level change decides no approval by itself. Queued calls are decided again
        // when they are claimed; bridged cards are settled by the live policy or a person.
        await this.emit(
          tx,
          run.id,
          'run.approval_mode_changed',
          { ...run.approvalPolicy },
          input.now
        );
        return result;
      });
    });
  }

  /**
   * Records a human decision on a call's approval. `authorize` runs for a
   * decided or repeated decision while the run key holds the Run, before the
   * decision commits; it may be slow. The writes it returns commit with the
   * decision or not at all, and its rejection refuses the decision.
   */
  async decideApproval(
    input: ApprovalDecisionInput,
    authorize?: ApprovalAuthorization
  ): Promise<ApprovalDecisionResult> {
    return this.engine.coordinate(`agent-run:${input.runId}`, async () => {
      for (let attempt = 0; attempt < 2; attempt++) {
        const observed = await this.transactRun(async (tx) => {
          const run = await this.lockRun(tx, input.runId);
          const call = (
            await tx.query('SELECT * FROM agent_calls WHERE id = ? AND run_id = ?', [
              input.callId,
              input.runId
            ])
          ).rows[0];
          return {
            run,
            call,
            result: decideCallApproval(run ? toRun(run) : null, call ? toCall(call) : null, input)
          };
        });
        const result = observed.result;
        const write =
          (result.outcome === 'decided' || result.outcome === 'duplicate') && authorize
            ? await authorize(toRun(observed.run!), toCall(observed.call!), result.outcome)
            : undefined;
        if (result.outcome !== 'decided') {
          if (write) await this.transactRun(write);
          return result;
        }
        const decided = await this.transactRun(async (tx) => {
          const run = await this.lockRun(tx, input.runId);
          const call = await this.lockRow(tx, 'agent_calls', input.callId);
          if (
            !run ||
            !call ||
            !sameColumns(run, observed.run!, RUN_RECHECK_COLUMNS) ||
            !sameColumns(call, observed.call!, CALL_RECHECK_COLUMNS)
          )
            return null;
          if (write) await write(tx);
          const calls = (
            await tx.query('SELECT * FROM agent_calls WHERE run_id = ?', [input.runId])
          ).rows.map(toCall);
          const deadline = graphDeadlineAfterApproval(toRun(run), toCall(call), input.now, calls);
          await tx.query(
            'UPDATE agent_calls SET approval = ?, updated_at = ?, deadline_at = ? WHERE id = ?',
            [json(result.approval), iso(input.now), deadline ? iso(deadline) : null, input.callId]
          );
          await this.emit(
            tx,
            input.runId,
            'call.approval_decided',
            { callId: input.callId, ...result.approval },
            input.now
          );
          return result;
        });
        if (decided) return decided;
      }
      // Writers outside the run key keep moving the Run: report it as it stands.
      const run = await this.one('SELECT * FROM agent_runs WHERE id = ?', [input.runId]);
      const call = await this.one('SELECT * FROM agent_calls WHERE id = ? AND run_id = ?', [
        input.callId,
        input.runId
      ]);
      return decideCallApproval(run ? toRun(run) : null, call ? toCall(call) : null, input);
    });
  }

  /** `decideApproval` with an authorization the host expresses as statements. */
  decideApprovalWithAuthorization(
    input: ApprovalDecisionInput,
    persist: (
      run: RunRecord,
      call: CallRecord,
      outcome: 'decided' | 'duplicate'
    ) => Promise<readonly EngineStatement[]>
  ): Promise<ApprovalDecisionResult> {
    return this.decideApproval(input, async (run, call, outcome) => {
      const statements = await persist(run, call, outcome);
      return statements.length
        ? async (tx) => {
            await tx.transaction(statements);
          }
        : undefined;
    });
  }

  async getRun(runId: string): Promise<RunRecord | null> {
    const row = await this.one('SELECT * FROM agent_runs WHERE id = ?', [runId]);
    return row ? toRun(row) : null;
  }

  createRunContextReader(runId: string) {
    const proof = this.engine.textSha256?.('binding');
    if (!proof) return () => this.getRun(runId);
    // Keep only the serialized binding for this projection. Every use reads
    // the live input and status and verifies the complete stored binding.
    let previous: { digest: string; json: string } | undefined;
    return async () => {
      const prior = previous;
      const {
        rows: [row]
      } = await this.engine.query(
        `SELECT id, tenant_id, workspace_id, status, input, binding IS NULL AS unbound,
                CASE WHEN ${proof} = ? THEN NULL ELSE binding END AS binding
           FROM agent_runs WHERE id = ?`,
        [prior?.digest ?? null, runId],
        'run.context'
      );
      if (!row) return null;
      const json = nullableText(row['binding']);
      const snapshot = row['unbound']
        ? undefined
        : json === null
          ? prior
          : { digest: requireDefaultAgentRuntimeHash().sha256Hex(json), json };
      previous = snapshot;
      return {
        id: text(row['id']),
        tenantId: text(row['tenant_id']),
        workspaceId: text(row['workspace_id']),
        status: text(row['status']) as RunRecord['status'],
        input: parse<RunRecord['input']>(row['input'])!,
        binding: parse<RunRecord['binding']>(snapshot?.json)
      };
    };
  }

  async getSessionItemRun(tenantId: string, runId: string) {
    const {
      rows: [row]
    } = await this.engine.query(
      `SELECT id, tenant_id, session_id, run_role, status, output, failure,
              CAST(input -> 'sessionContext' -> 'sessionId' AS TEXT) AS input_session_id,
              CAST(binding -> 'agent' AS TEXT) AS agent,
              CAST(binding -> 'principal' -> 'source' AS TEXT) AS source,
              CASE WHEN CAST(binding -> 'graph' AS TEXT) <> 'null' THEN 1 ELSE 0 END AS has_graph
         FROM agent_runs WHERE id = ? AND tenant_id = ?`,
      [runId, tenantId],
      'run.sessionItem'
    );
    if (!row) return null;
    const sessionId = parse<string>(row['input_session_id']);
    const agent = parse<NonNullable<RunRecord['binding']>['agent']>(row['agent']);
    const source = parse<string>(row['source']);
    return {
      id: text(row['id']),
      tenantId: text(row['tenant_id']),
      sessionId: nullableText(row['session_id']),
      runRole:
        row['session_id'] == null
          ? null
          : (nullableText(row['run_role']) as RunRecord['runRole'] | null),
      status: text(row['status']) as RunRecord['status'],
      output: nullableText(row['output']),
      failure: parse<RunRecord['failure']>(row['failure']),
      input: sessionId == null ? {} : { sessionContext: { sessionId } },
      binding: {
        graph: num(row['has_graph']) === 1,
        agent,
        ...(source && { principal: { source } })
      }
    };
  }

  async getRunSession(runId: string): Promise<RunSessionSnapshot | null> {
    const {
      rows: [row]
    } = await this.engine.query(
      `SELECT tenant_id, status, session_id, run_role, output, failure,
              CAST(input -> 'principal' AS TEXT) AS principal,
              CAST(input -> 'sessionContext' AS TEXT) AS session_context
         FROM agent_runs WHERE id = ?`,
      [runId],
      'run.session'
    );
    if (!row) return null;
    return {
      tenantId: text(row['tenant_id']),
      status: text(row['status']) as RunRecord['status'],
      ...(row['session_id'] != null &&
        row['run_role'] != null && {
          runRole: text(row['run_role']) as NonNullable<RunRecord['runRole']>
        }),
      output: nullableText(row['output']),
      failure: parse(row['failure']),
      input: {
        ...(row['principal'] != null && {
          principal: parse<ExecutionBinding['principal']>(row['principal'])
        }),
        ...(row['session_context'] != null && {
          sessionContext: parse<RunRecord['input']['sessionContext']>(row['session_context'])!
        })
      }
    };
  }

  async getRunScope(runId: string): Promise<RunScopeSnapshot | null> {
    const {
      rows: [row]
    } = await this.engine.query(
      `SELECT id, tenant_id, workspace_id, idempotency_key, status,
              CAST(input -> 'principal' AS TEXT) AS principal,
              CAST(input -> 'context' AS TEXT) AS context,
              CAST(input -> 'sessionContext' AS TEXT) AS session_context
         FROM agent_runs WHERE id = ?`,
      [runId],
      'run.scope'
    );
    if (!row) return null;
    const principal = parse<RunRecord['input']['principal']>(row['principal']);
    const context = parse<RunRecord['input']['context']>(row['context']);
    const sessionContext = parse<RunRecord['input']['sessionContext']>(row['session_context']);
    return {
      id: text(row['id']),
      tenantId: text(row['tenant_id']),
      workspaceId: text(row['workspace_id']),
      idempotencyKey: text(row['idempotency_key']),
      status: text(row['status']) as RunRecord['status'],
      input: {
        ...(principal != null && { principal }),
        ...(context != null && { context }),
        ...(sessionContext != null && { sessionContext })
      }
    };
  }

  async getRunHistoryScope(runId: string): Promise<RunHistoryScope | null> {
    const {
      rows: [row]
    } = await this.engine.query(
      `SELECT id, tenant_id, workspace_id, status, barrier, ${BINDING_PRINCIPAL_COLUMNS},
              CAST(input -> 'principal' AS TEXT) AS principal,
              CAST(input -> 'context' AS TEXT) AS context,
              CAST(input -> 'sessionContext' AS TEXT) AS session_context
         FROM agent_runs WHERE id = ?`,
      [runId],
      'run.historyScope'
    );
    if (!row) return null;
    return {
      id: text(row['id']),
      tenantId: text(row['tenant_id']),
      workspaceId: text(row['workspace_id']),
      status: text(row['status']) as RunRecord['status'],
      barrier: parse(row['barrier'])!,
      binding: bindingPrincipal(row),
      input: {
        principal: parse(row['principal']),
        ...(row['context'] != null && { context: parse(row['context'])! }),
        ...(row['session_context'] != null && { sessionContext: parse(row['session_context'])! })
      }
    };
  }

  async getRunAuthority(runId: string): Promise<RunAuthoritySnapshot | null> {
    const digest = this.engine.textSha256?.('binding');
    const {
      rows: [row]
    } = await this.engine.query(
      `SELECT id, tenant_id, workspace_id, status, execution_kind, lease_generation,
              ${BINDING_PRINCIPAL_COLUMNS}, ${digest ?? 'CAST(binding AS TEXT)'} AS binding_proof,
              CAST(input -> 'principal' AS TEXT) AS principal,
              CAST(input -> 'context' AS TEXT) AS context,
              CAST(input -> 'sessionContext' AS TEXT) AS session_context
         FROM agent_runs WHERE id = ?`,
      [runId],
      'run.authority'
    );
    if (!row) return null;
    const proof = nullableText(row['binding_proof']);
    return {
      id: text(row['id']),
      tenantId: text(row['tenant_id']),
      workspaceId: text(row['workspace_id']),
      status: text(row['status']) as RunRecord['status'],
      executionKind: decodeExecutionKind(row['execution_kind']),
      leaseGeneration: num(row['lease_generation']),
      binding: bindingPrincipal(row),
      bindingProof: digest || proof === null ? proof : sha256Hex(proof),
      input: {
        ...(row['principal'] != null && { principal: parse(row['principal']) }),
        ...(row['context'] != null && { context: parse(row['context'])! }),
        ...(row['session_context'] != null && { sessionContext: parse(row['session_context'])! })
      }
    };
  }

  async getRunInput(runId: string): Promise<RunInputSnapshot | null> {
    const {
      rows: [row]
    } = await this.engine.query(
      `SELECT id, tenant_id, idempotency_key, session_id, parent_run_id, status, lease_generation, barrier, input, closure_digest
         FROM agent_runs WHERE id = ?`,
      [runId],
      'run.input'
    );
    if (!row) return null;
    return {
      id: text(row['id']),
      tenantId: text(row['tenant_id']),
      idempotencyKey: text(row['idempotency_key']),
      ...(row['session_id'] != null && { parentRunId: nullableText(row['parent_run_id']) }),
      status: text(row['status']) as RunRecord['status'],
      leaseGeneration: num(row['lease_generation']),
      barrier: parse(row['barrier'])!,
      input: parse(row['input'])!,
      binding: row['closure_digest'] == null ? null : { closureDigest: text(row['closure_digest']) }
    };
  }

  async getRunByIdempotency(scope: RunScope, idempotencyKey: string): Promise<RunRecord | null> {
    const row = await this.one(
      'SELECT * FROM agent_runs WHERE tenant_id = ? AND workspace_id = ? AND idempotency_key = ?',
      [scope.tenantId, scope.workspaceId, idempotencyKey]
    );
    return row ? toRun(row) : null;
  }

  async listRuns(scope: RunScope, options: ListRunsOptions): Promise<RunRecord[]> {
    const params: EngineValue[] = [scope.tenantId, scope.workspaceId];
    const direction = options.newestFirst ? 'DESC' : 'ASC';
    let clause = '';
    if (options.afterCreatedAt && options.afterRunId) {
      const after = options.afterCreatedAt.toISOString();
      params.push(after, options.afterRunId);
      clause = `AND (created_at, id) ${options.newestFirst ? '<' : '>'} (?, ?)`;
    }
    if (options.status) {
      params.push(options.status);
      clause += ' AND status = ?';
    }
    if (options.ownerId) {
      params.push(options.ownerId);
      clause += " AND principal_subject_kind = 'user' AND principal_subject_id = ?";
    }
    const { rows } = await this.engine.query(
      `SELECT * FROM agent_runs WHERE tenant_id = ? AND workspace_id = ? ${clause}
       ORDER BY created_at ${direction}, id ${direction} LIMIT ?`,
      [...params, options.limit]
    );
    return rows.map(toRun);
  }

  /** Live session-debug runs of one owner; the debug marker is read from each run's binding. */
  async countActiveDebugRuns(scope: RunScope, ownerId: string): Promise<number> {
    const { rows } = await this.engine.query(
      `SELECT binding FROM agent_runs
       WHERE tenant_id = ? AND workspace_id = ?
         AND principal_subject_kind = 'user' AND principal_subject_id = ?
         AND status IN ('pending', 'running', 'canceling')`,
      [scope.tenantId, scope.workspaceId, ownerId]
    );
    return rows.filter((row) => parse<{ agentDebug?: unknown }>(row['binding'])?.agentDebug != null)
      .length;
  }

  async countActiveRunsBySession(tenantId: string, sessionId: string): Promise<number> {
    const row = await this.one(
      `SELECT count(*) AS count FROM agent_runs
       WHERE tenant_id = ? AND session_id = ? AND status IN ('pending', 'running', 'canceling')`,
      [tenantId, sessionId]
    );
    return num(row?.['count'] ?? 0);
  }

  async getTask(taskId: string): Promise<TaskRecord | null> {
    const row = await this.one('SELECT * FROM agent_tasks WHERE id = ?', [taskId]);
    return row
      ? {
          id: text(row['id']),
          runId: text(row['run_id']),
          status: text(row['status']) as TaskRecord['status'],
          checkpointId: nullableText(row['checkpoint_id']),
          createdAt: date(row['created_at']),
          updatedAt: date(row['updated_at'])
        }
      : null;
  }

  async getAttempt(attemptId: string): Promise<AttemptRecord | null> {
    const row = await this.one('SELECT * FROM agent_attempts WHERE id = ?', [attemptId]);
    return row ? toAttempt(row) : null;
  }

  async getCheckpoint(checkpointId: string): Promise<CheckpointRecord | null> {
    const row = await this.one('SELECT * FROM agent_checkpoints WHERE id = ?', [checkpointId]);
    return row ? toCheckpoint(row) : null;
  }

  async listCheckpoints(runId: string, limit = 50): Promise<CheckpointRecord[]> {
    const { rows } = await this.engine.query(
      'SELECT * FROM agent_checkpoints WHERE run_id = ? ORDER BY created_at, id LIMIT ?',
      [runId, limit]
    );
    return rows.map(toCheckpoint);
  }

  async listCalls(
    runId: string,
    statuses?: CallRecord['status'][],
    filter?: { kind: CallRecord['kind']; generation: number; round: number }
  ): Promise<CallRecord[]> {
    const params: EngineValue[] = [runId];
    let clause = '';
    if (statuses?.length) {
      params.push(...statuses);
      clause += ` AND status IN (${placeholders(statuses.length)})`;
    }
    if (filter) {
      params.push(filter.kind, filter.generation, String(filter.round));
      clause += ' AND kind = ? AND generation = ? AND input_round = ?';
    }
    const { rows } = await this.engine.query(
      `SELECT * FROM agent_calls WHERE run_id = ? ${clause} ORDER BY created_at, id`,
      params
    );
    return rows.map(toCall);
  }

  async listEvents(runId: string, afterSequence: number, limit: number): Promise<EventsPage> {
    const { rows } = await this.engine.query(
      'SELECT * FROM agent_run_events WHERE run_id = ? AND event_seq > ? ORDER BY event_seq LIMIT ?',
      [runId, afterSequence, limit]
    );
    const head = num(
      (
        await this.one('SELECT MAX(event_seq) AS head FROM agent_run_events WHERE run_id = ?', [
          runId
        ])
      )?.['head'] ?? 0
    );
    const events = rows.map(toEvent);
    return {
      events,
      cursor: events.length ? events[events.length - 1]!.eventSeq : afterSequence,
      head,
      gap: false,
      snapshotRequired: afterSequence > head
    };
  }

  async listConnectionRequests(runId: string): Promise<RunConnectionRequestRecord[]> {
    const { rows } = await this.engine.query(
      'SELECT * FROM agent_run_connection_requests WHERE run_id = ? ORDER BY created_at, id',
      [runId]
    );
    return rows.map((row) => toConnectionRequest(row));
  }

  async listSessionConnectionRequestRunIds(
    scope: RunScope & { sessionId: string; userId: string }
  ): Promise<string[]> {
    const { rows } = await this.engine.query(
      `SELECT DISTINCT r.id FROM agent_runs r JOIN agent_run_connection_requests q ON q.run_id = r.id
       WHERE r.tenant_id = ? AND r.workspace_id = ? AND r.session_id = ? AND r.status = 'running'
       AND r.principal_subject_kind = 'user' AND r.principal_subject_id = ?
       AND q.status IN ('pending', 'selected')
       AND NOT EXISTS (SELECT 1 FROM agent_call_correlations c WHERE c.run_id = r.id AND c.call_id = q.call_id)
       ORDER BY r.id`,
      [scope.tenantId, scope.workspaceId, scope.sessionId, scope.userId]
    );
    return rows.map((row) => text(row['id']));
  }

  async listRecentSessionRunIds(
    scope: RunScope & { sessionId: string; userId: string; historyFromInputSeq: number }
  ): Promise<string[]> {
    const { tenantId, workspaceId, sessionId, userId, historyFromInputSeq } = scope;
    if (
      ![tenantId, workspaceId, sessionId, userId].every(
        (id) => typeof id === 'string' && id.trim()
      ) ||
      !Number.isSafeInteger(historyFromInputSeq) ||
      historyFromInputSeq < 0
    )
      return [];
    const owned = ownsExecution(this.engine, 'execution_scope');
    const { rows } = await this.engine.query(
      `SELECT id FROM agent_runs
       WHERE tenant_id = ? AND workspace_id = ? AND session_id = ?
         AND principal_subject_kind = 'user' AND principal_subject_id = ?
         AND source_input_seq >= ? AND execution_kind = 'harness'
         AND run_role IN ('root', 'continuation') AND ${owned.sql}
       ORDER BY created_at DESC, id DESC LIMIT 3`,
      [tenantId, workspaceId, sessionId, userId, historyFromInputSeq, ...owned.params],
      'run.recentSessionIds'
    );
    return rows.map((row) => text(row['id']));
  }

  private async readPin(
    on: Pick<StorageTransaction, 'query'>,
    runId: string,
    { key, aliases, sealed, bindingDigest }: ReturnType<typeof connectionPinScope>
  ): Promise<RunConnectionPin | null> {
    const row = (
      await on.query(
        `SELECT p.connection_id, p.account_subject FROM agent_run_account_pins p
       JOIN agent_runs r ON r.id = p.run_id AND r.closure_digest = p.binding_digest
       WHERE p.provider_key = ? LIMIT 1`,
        [key]
      )
    ).rows[0];
    let pin: RunConnectionPin | null = row
      ? {
          selection: { kind: 'local', connectionId: text(row['connection_id']) },
          subject: text(row['account_subject'])
        }
      : null;
    if (sealed) pin = legacyConnectionPin(pin, sealed.selection);
    // Legacy rows prove a choice only for their own Run and accepted installation.
    const legacy = await on.query(
      'SELECT connector_id, selection FROM agent_run_connections WHERE run_id = ? AND binding_digest = ?',
      [runId, bindingDigest]
    );
    for (const row of legacy.rows) {
      if (aliases.has(text(row['connector_id']))) {
        const selection = parse<RunConnectionSelection>(row['selection']);
        if (!selection) throw new Error('connection_pin_invalid');
        pin = legacyConnectionPin(pin, selection);
      }
    }
    return pin;
  }

  async getRunConnectionPin(runId: string, connectorId: string, scope: RunConnectionScope) {
    const run = await this.getRun(runId);
    if (!run) return null;
    return this.readPin(this.engine, run.id, connectionPinScope(run, connectorId, scope));
  }

  private async pinAccount(
    tx: StorageTransaction,
    run: RunRecord,
    connectorId: string,
    selection: RunConnectionSelection,
    account: RunConnectionAccount
  ) {
    if (!account.subject || selection.kind !== 'local' || !selection.connectionId) return false;
    const scope = connectionPinScope(run, connectorId, account.scope);
    await tx.lock('run-connection/' + scope.key);
    if (run.sessionId && !(await this.revalidateSessionRunIn(tx, run.id, run.sessionId)).ok)
      return false;
    const current = await this.readPin(tx, run.id, scope);
    if (!compatiblePin(current, selection, account.subject)) return false;
    await tx.query(
      `INSERT INTO agent_run_account_pins(provider_key, run_id, binding_digest, connection_id, account_subject)
       VALUES (?, ?, ?, ?, ?) ON CONFLICT(provider_key, run_id) DO NOTHING`,
      [scope.key, run.id, scope.bindingDigest, selection.connectionId, account.subject]
    );
    return true;
  }

  async getRunConnection(
    runId: string,
    connectorId: string
  ): Promise<RunConnectionSelection | null> {
    const row = await this.one(
      `SELECT p.selection FROM agent_run_connections p JOIN agent_runs r ON r.id = p.run_id
       WHERE p.run_id = ? AND p.connector_id = ? AND p.binding_digest = r.closure_digest`,
      [runId, connectorId]
    );
    return row ? parse<RunConnectionSelection>(row['selection']) : null;
  }

  async isDispatchCurrent(input: {
    runId: string;
    callId: string;
    attemptId: string;
    generation: number;
    bindingDigest: string;
  }): Promise<boolean> {
    const now = await this.engine.now();
    const { rows } = await this.engine.query(
      `SELECT 1 AS current FROM agent_runs r JOIN agent_calls c ON c.run_id = r.id
       JOIN agent_attempts a ON a.run_id = r.id AND a.call_id = c.id
       WHERE r.id = ? AND c.id = ? AND a.id = ? AND r.status = 'running'
         AND r.lease_generation = ? AND c.generation = r.lease_generation AND a.generation = r.lease_generation
         AND r.barrier_active = false AND r.closure_digest = ?
         AND c.status = 'dispatched' AND a.status = 'in-flight'
         AND a.lease_expires_at > ? AND (c.deadline_at IS NULL OR c.deadline_at > ?)`,
      [input.runId, input.callId, input.attemptId, input.generation, input.bindingDigest, now, now]
    );
    return rows.length === 1;
  }

  async getHistorySource(runId: string): Promise<RunHistorySource | null> {
    const row = await this.one(
      'SELECT id, tenant_id, workspace_id, input, binding FROM agent_runs WHERE id = ?',
      [runId]
    );
    if (!row) return null;
    const input = parse<Record<string, unknown>>(row['input'])!;
    const binding = parse<Record<string, unknown>>(row['binding']);
    return runHistorySource({
      id: text(row['id']),
      tenantId: text(row['tenant_id']),
      workspaceId: text(row['workspace_id']),
      input: {
        ...('principal' in input ? { principal: input.principal } : {}),
        ...('sessionContext' in input ? { sessionContext: input.sessionContext } : {})
      },
      binding: binding === null ? null : { principal: binding.principal, tools: binding.tools }
    } as Parameters<typeof runHistorySource>[0]);
  }

  private async nativeInputFacts(runId: string): Promise<NativeWorkingInputFact[]> {
    const { rows } = await this.engine.query(
      `SELECT input_id, input_seq, content, accepted_at, processed_at, session_event_seq, processed_event_seq
       FROM agent_run_inputs WHERE run_id = ? AND role = 'user' ORDER BY input_seq`,
      [runId]
    );
    return rows.map((row) => ({
      inputId: text(row['input_id']),
      inputSeq: num(row['input_seq']),
      text: text(row['content']),
      accepted: row['accepted_at'] != null,
      processed: row['processed_at'] != null,
      sessionEventSeq: row['session_event_seq'] == null ? null : num(row['session_event_seq']),
      processedEventSeq: row['processed_event_seq'] == null ? null : num(row['processed_event_seq'])
    }));
  }

  private async inputAdoption(row: Row): Promise<RunWorkingSnapshot['inputAdoption']> {
    return decodeExecutionKind(row['execution_kind']) === 'harness'
      ? nativeWorkingInputAdoption(await this.nativeInputFacts(text(row['id'])))
      : driverAdoption(parse(row['driver_state']));
  }

  async getWorkingIdentity(runId: string): Promise<WorkingRunIdentity | null> {
    const row = await this.one(`SELECT ${IDENTITY_COLUMNS} FROM agent_runs WHERE id = ?`, [runId]);
    if (!row) return null;
    // SQL NULL denotes a missing key. JSON null is a recorded value, including in optional fields.
    const sessionContext = num(row['has_session'])
      ? (Object.fromEntries(
          SESSION_FIELDS.flatMap((key) => (row[key] == null ? [] : [[key, parse(row[key])]]))
        ) as WorkingSession)
      : undefined;
    return workingIdentity(row, {
      principal: parse<ExecutionBinding['principal']>(row['principal']),
      ...(row['context'] != null && { context: parse<WorkingInput['context']>(row['context'])! }),
      ...(sessionContext && { sessionContext })
    });
  }

  async getWorkingQuery(runId: string) {
    const row = await this.one(
      `SELECT ${WORKING_COLUMNS}, driver_state FROM agent_runs WHERE id = ?`,
      [runId]
    );
    if (!row) return null;
    return {
      run: workingIdentity(row),
      prompt: parse<{ prompt?: string }>(row['input'])!.prompt ?? '',
      inputAdoption: await this.inputAdoption(row)
    };
  }

  async getWorkingSnapshot(runId: string): Promise<RunWorkingSnapshot | null> {
    const row = await this.one(
      `SELECT ${WORKING_COLUMNS}, driver_state FROM agent_runs WHERE id = ?`,
      [runId]
    );
    if (!row) return null;
    const kind = decodeExecutionKind(row['execution_kind']);
    if (kind !== 'legacy' && kind !== 'harness') return null;
    let calls: WorkingCallFact[];
    if (kind === 'harness') {
      const { rows } = await this.engine.query(
        `SELECT call_id, provider_or_tool, dispatch_state, receipt_outcome,
           COALESCE(receipt_recorded_at, intent_recorded_at) AS recorded_at,
           CASE WHEN dispatch_state = 'completed' AND receipt_outcome = 'succeeded'
             AND provider_or_tool IN ('agent.plan', 'agent.finish') THEN receipt END AS plan_receipt
         FROM agent_call_correlations WHERE run_id = ? AND kind = 'tool'`,
        [runId]
      );
      calls = rows.map((call) => {
        const state = text(call['dispatch_state']);
        const outcome = call['receipt_outcome'];
        return {
          callId: text(call['call_id']),
          tool: text(call['provider_or_tool']),
          generation: null,
          status:
            state === 'in-flight'
              ? 'running'
              : state === 'refused'
                ? 'refused'
                : state === 'completed'
                  ? outcome === 'succeeded'
                    ? 'succeeded'
                    : outcome === 'failed'
                      ? 'failed'
                      : outcome === 'cancelled'
                        ? 'canceled'
                        : 'unknown'
                  : 'unknown',
          recordedAt: text(call['recorded_at']),
          plan:
            parse<{ result?: { value?: { steps?: unknown } } }>(call['plan_receipt'])?.result?.value
              ?.steps ?? null
        } satisfies WorkingCallFact;
      });
    } else {
      const { rows } = await this.engine.query(
        `SELECT id, capability_id, generation, status, updated_at,
           CASE WHEN status = 'succeeded' AND capability_id IN ('agent.plan', 'agent.finish')
             THEN result END AS plan_result
         FROM agent_calls WHERE run_id = ? AND kind = 'tool'`,
        [runId]
      );
      calls = rows.map((call) => {
        const status = text(call['status']) as CallRecord['status'];
        return {
          callId: text(call['id']),
          tool: text(call['capability_id']),
          generation: num(call['generation']),
          status: status === 'intended' ? 'pending' : status === 'dispatched' ? 'running' : status,
          recordedAt: text(call['updated_at']),
          plan: parse<{ steps?: unknown }>(call['plan_result'])?.steps ?? null
        } satisfies WorkingCallFact;
      });
    }
    return {
      run: workingIdentity(row),
      prompt: parse<{ prompt?: string }>(row['input'])!.prompt ?? '',
      inputAdoption: await this.inputAdoption(row),
      calls: calls.map((fact) => ({ ...fact, recordedAt: new Date(fact.recordedAt).toISOString() }))
    };
  }

  /** Only names from committed native discovery calls, newest first. */
  async listNativeDiscoveredTools(runId: string): Promise<string[]> {
    const sources = ['tools.load', ...catalogDiscoveryTools];
    const { rows } = await this.engine.query(
      `SELECT provider_or_tool, intent, receipt FROM agent_call_correlations
       WHERE run_id = ? AND kind = 'tool' AND provider_or_tool = pin_capability
         AND dispatch_state = 'completed' AND pin_capability IN (${sources.map(() => '?').join(',')})
         AND receipt_outcome = 'succeeded'
       ORDER BY receipt_recorded_at DESC, call_id`,
      [runId, ...sources]
    );
    // Newest first: a name that left later than it was loaded is no longer held.
    const released = new Set<string>();
    return rows.flatMap((row) => {
      const intent = parse<Record<string, unknown>>(row['intent']);
      const receipt = parse<{
        toolResultVersion?: unknown;
        result?: { isError?: unknown; value?: unknown };
      }>(row['receipt']);
      if (
        receipt?.toolResultVersion !== 'native-tool-result-v1' ||
        receipt.result?.isError !== false
      )
        return [];
      const loaded = nativeDiscoveryNames(
        String(row['provider_or_tool']),
        intent ?? undefined,
        receipt.result.value
      );
      const held = loaded.filter((name) => !released.has(name));
      if (loaded.length && row['provider_or_tool'] === 'tools.load')
        for (const name of releasedToolNames(receipt.result.value)) released.add(name);
      return held;
    });
  }

  async readNativeHistoryBoundary(runId: string) {
    const { rows } = await this.engine.query(
      `SELECT intent -> 'request' -> 'contextEvidence' AS evidence FROM agent_call_correlations
       WHERE run_id = ? AND kind = 'model' AND call_id LIKE 'dsh:%:boundary:%'
       ORDER BY intent_recorded_at DESC, call_id DESC LIMIT 1`,
      [runId]
    );
    if (!rows[0]) return null;
    const evidence = parse<{ kind?: unknown; value?: { withheld?: WithheldHistory } }[]>(
      rows[0]['evidence']
    );
    const withheld = evidence?.find((entry) => entry.kind === 'keeco.history')?.value?.withheld;
    return withheld ? { withheld } : {};
  }

  async readNativeLastRequest(runId: string) {
    const { rows } = await this.engine.query(
      `SELECT intent FROM agent_call_correlations
       WHERE run_id = ? AND kind = 'model' AND call_id LIKE 'dsh:%:boundary:%'
       ORDER BY intent_recorded_at DESC, call_id DESC LIMIT 1`,
      [runId]
    );
    const [input] = await loadModelInputs(this.engine, runId, [
      parse<{ request?: Record<string, unknown> }>(rows[0]?.['intent'] ?? null)
    ]);
    return input?.request ?? null;
  }

  async listNativeUsedTools(runId: string): Promise<string[]> {
    const owned = ownsExecution(this.engine, 'r.execution_scope');
    const { rows } = await this.engine.query(
      `SELECT CASE WHEN (c.intent -> 'notDispatched') IS NULL
                AND c.receipt ->> 'toolResultVersion' = 'native-tool-result-v1'
                AND CAST(c.receipt -> 'result' -> 'isError' AS TEXT) = 'false'
              THEN c.provider_or_tool END AS tool
       FROM agent_call_correlations c JOIN agent_runs r ON r.id = c.run_id
       WHERE r.id = ? AND r.execution_kind = 'harness' AND ${owned.sql}
         AND c.kind = 'tool' AND c.dispatch_state = 'completed' AND c.receipt_outcome = 'succeeded'
         AND c.receipt_recorded_at IS NOT NULL AND c.writer_fence <> '' AND c.pin_capability <> ''
       ORDER BY c.receipt_recorded_at DESC, c.call_id`,
      [runId, ...owned.params],
      'run.usedTools'
    );
    const names = new Set<string>();
    for (const { tool } of rows)
      if (typeof tool === 'string' && tool.length > 0 && tool.length <= 256) names.add(tool);
    return [...names];
  }

  async listSessionNativeToolCalls(runId: string, tools: readonly string[]) {
    if (!tools.length) return [];
    const { rows } = await this.engine.query(
      `SELECT provider_or_tool, intent FROM agent_call_correlations
       WHERE kind = 'tool' AND dispatch_state = 'completed' AND receipt_outcome = 'succeeded'
         AND provider_or_tool IN (${placeholders(tools.length)})
         AND (run_id = ? OR run_id IN (SELECT id FROM agent_runs WHERE session_id =
           (SELECT session_id FROM agent_runs WHERE id = ?)))`,
      [...tools, runId, runId]
    );
    return rows.map((row) => ({
      tool: text(row['provider_or_tool']),
      arguments: parse<{ arguments?: Record<string, unknown> }>(row['intent'])?.arguments ?? {}
    }));
  }

  async listNativeToolResults(runId: string, tools?: readonly string[]) {
    if (tools?.length === 0) return [];
    const { rows } = await this.engine.query(
      `SELECT call_id, provider_or_tool, intent, receipt, receipt_recorded_at
       FROM agent_call_correlations WHERE run_id = ? AND kind = 'tool'
         AND dispatch_state = 'completed' AND receipt_outcome = 'succeeded'
         ${tools ? `AND provider_or_tool IN (${placeholders(tools.length)})` : ''}
       ORDER BY receipt_recorded_at DESC, call_id`,
      [runId, ...(tools ?? [])]
    );
    return rows.map((row) => ({
      callId: text(row['call_id']),
      tool: text(row['provider_or_tool']),
      arguments: parse<{ arguments?: Record<string, unknown> }>(row['intent'])?.arguments ?? {},
      value: parse<{ result?: { value?: unknown } }>(row['receipt'])?.result?.value,
      recordedAt: date(row['receipt_recorded_at'])
    }));
  }

  /**
   * Successful tool evidence of this Run. The exact ledger id wins; a provider
   * alias must name one call, else `tool_result_ambiguous`. Identities resolve
   * before any body is read, so only the selected call's payload is transferred.
   */
  async readToolEvidence(runId: string, callId: string): Promise<RunToolEvidence | null> {
    const { rows } = await this.engine.query(
      `WITH run AS (SELECT id, execution_kind FROM agent_runs WHERE id = ?),
      candidates AS (
        SELECT c.id AS id, 0 AS native FROM agent_calls c JOIN run r ON r.id = c.run_id
        WHERE (r.execution_kind IS NULL OR r.execution_kind = 'legacy')
          AND (c.id = ? OR (c.tool_call_id = ? AND c.kind = 'tool' AND c.status = 'succeeded'
            AND NOT EXISTS (SELECT 1 FROM agent_calls exact WHERE exact.run_id = ? AND exact.id = ?)))
        UNION ALL
        SELECT c.call_id AS id, 1 AS native FROM agent_call_correlations c JOIN run r ON r.id = c.run_id
        WHERE r.execution_kind = 'harness' AND (c.call_id = ? OR (c.call_id = 'tool:' || CAST(? AS TEXT)
          AND NOT EXISTS (SELECT 1 FROM agent_call_correlations exact WHERE exact.run_id = ? AND exact.call_id = ?)))
      ), unique_match AS (SELECT id, native, count(*) OVER () AS matches FROM candidates)
      SELECT m.native, c.id AS call_id, c.capability_id AS tool, c.input, c.result, m.matches
        FROM unique_match m JOIN agent_calls c ON m.native = 0 AND c.id = m.id AND c.run_id = ?
        WHERE m.matches = 1 AND c.kind = 'tool' AND c.status = 'succeeded'
      UNION ALL
      SELECT m.native, c.call_id, c.provider_or_tool, c.intent, c.receipt, m.matches
        FROM unique_match m JOIN agent_call_correlations c ON m.native = 1 AND c.call_id = m.id AND c.run_id = ?
        WHERE m.matches = 1 AND c.kind = 'tool' AND c.dispatch_state = 'completed'
          AND c.receipt_outcome = 'succeeded'
      UNION ALL
      SELECT 0, NULL, NULL, NULL, NULL, 2 FROM unique_match WHERE matches > 1 LIMIT 2`,
      [runId, callId, callId, runId, callId, callId, callId, runId, callId, runId, runId],
      'run.toolEvidence'
    );
    if (rows.some((row) => num(row['matches']) > 1)) throw new Error('tool_result_ambiguous');
    const row = rows[0];
    if (!row) return null;
    if (num(row['native']) === 0)
      return legacyToolEvidence({
        id: text(row['call_id']),
        capabilityId: text(row['tool']),
        input: parse(row['input'])!,
        result: parse(row['result'])
      });
    return this.nativeEvidence(row);
  }

  private nativeEvidence(row: Row) {
    const result = parse<{ result?: { value?: unknown; verification?: unknown } }>(
      row['result']
    )?.result;
    return nativeToolEvidence({
      callId: text(row['call_id']),
      tool: text(row['tool']),
      arguments: parse<{ arguments?: Record<string, unknown> }>(row['input'])?.arguments,
      value: result?.value,
      verification: result?.verification
    });
  }

  async readNativeToolEvidenceBatch(runId: string, callIds: readonly string[]) {
    if (!callIds.length) return [];
    // Resolve an exact id before filtering by outcome. Even a failed call shadows its alias.
    const requested = callIds.map((_, i) => `(${i}, CAST(? AS TEXT))`).join(',');
    try {
      const { rows } = await this.engine.query(
        `WITH requested(ordinal, ref) AS (VALUES ${requested})
         SELECT c.call_id, c.provider_or_tool AS tool, c.intent AS input, c.receipt AS result
         FROM requested q JOIN agent_runs r ON r.id = ? AND r.execution_kind = 'harness'
         JOIN agent_call_correlations c ON c.run_id = r.id AND c.call_id = COALESCE(
           (SELECT e.call_id FROM agent_call_correlations e WHERE e.run_id = r.id AND e.call_id = q.ref),
           'tool:' || q.ref)
         WHERE c.kind = 'tool' AND c.dispatch_state = 'completed' AND c.receipt_outcome = 'succeeded'
         ORDER BY q.ordinal`,
        [...callIds, runId],
        'run.toolEvidenceBatch'
      );
      return rows.length === callIds.length ? rows.map((row) => this.nativeEvidence(row)) : null;
    } catch (error) {
      if (isStorageResultLimit(error)) return null;
      throw error;
    }
  }

  async readNativeToolFailure(runId: string, callId: string): Promise<RunToolEvidence | null> {
    const { rows } = await this.engine.query(
      `SELECT c.call_id, c.provider_or_tool, c.intent, c.receipt FROM agent_call_correlations c
       JOIN agent_runs r ON r.id = c.run_id WHERE r.id = ? AND r.execution_kind = 'harness'
       AND c.kind = 'tool' AND c.dispatch_state = 'completed' AND c.receipt_outcome IN ('failed', 'cancelled')
       AND (c.call_id = ? OR (c.call_id = 'tool:' || CAST(? AS TEXT) AND NOT EXISTS (
         SELECT 1 FROM agent_call_correlations exact WHERE exact.run_id = ? AND exact.call_id = ?)))`,
      [runId, callId, callId, runId, callId]
    );
    if (rows.length !== 1) return null;
    const row = rows[0]!;
    const failure = parse<{
      result?: { isError?: boolean; content?: unknown; error?: { info?: unknown } };
    }>(row['receipt'])?.result;
    if (
      failure?.isError !== true ||
      !Array.isArray(failure.content) ||
      !failure.content.length ||
      failure.content.some(
        (block: unknown) =>
          !block ||
          typeof block !== 'object' ||
          !('type' in block) ||
          block.type !== 'text' ||
          !('text' in block) ||
          typeof block.text !== 'string'
      )
    )
      return null;
    const intent = parse<{ arguments?: Record<string, unknown> }>(row['intent']);
    return {
      ...nativeFailureInfo(failure.error?.info),
      callId: text(row['call_id']),
      tool: text(row['provider_or_tool']),
      arguments:
        intent?.arguments === undefined
          ? null
          : { content: JSON.stringify(intent.arguments), encoding: 'stored-json' },
      result: {
        content: (failure.content as { text: string }[]).map((block) => block.text).join(''),
        encoding: 'text'
      }
    };
  }
}
