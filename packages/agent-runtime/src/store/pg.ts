import {
  withConnectionRequestQuery,
  preparedConnectionRequestSnapshot,
  nativeConnectionChoiceSnapshot,
  type ConnectionRequestRow,
  type PreparedConnectionRequestObservation,
  type NativeConnectionChoice,
  admitConnectionResponse,
  connectionResponseStatements,
  type RespondConnectionRequestInput,
  connectionPreparationQuery,
  admitConnectionRequest,
  toConnectionRequest,
  type RecordConnectionRequestInput,
  type RunConnectionRequestRecord,
  type ConnectionPreparationRow
} from '../connection-request.js';
import {
  nativeToolDispatchQuery,
  nativeToolDispatchSnapshot,
  type NativeToolDispatchRow
} from '../native-tool-dispatch.js';
import {
  nativeRunConnectionAdmission,
  nativeRunConnectionFence,
  runConnectionAdmission,
  runConnectionFence,
  type BindRunConnectionInput,
  type RunConnectionSelection
} from '../run-connection-binding.js';
import {
  modelInputTransition,
  claimModelInput,
  modelInputDeadlineMs,
  type ModelInputTransition
} from '../model-input-recovery.js';
import type {
  RunWorkingSnapshot,
  NativeWorkingInputFact,
  WorkingCallFact,
  WorkingRunIdentity
} from '../task-working-state.js';
import { nativeWorkingInputAdoption } from '../task-working-state.js';
import {
  legacyToolEvidence,
  nativeFailureInfo,
  nativeToolEvidence,
  type RunToolEvidence
} from '../tool-evidence.js';
import { runHistorySource, type RunHistorySource } from '../context-evidence.js';
import { GRAPH_DRIVER_VERSION } from '../graph/driver-state.js';
import { graphDeadlineAfterApproval } from '../graph/deadline.js';
import {
  allowedToolEffectsForMode,
  type ExecutionCommand,
  type ExecutionReceipt
} from '@keeco/contracts';
import { newEntityId } from '@keeco/ids';
import { discussionReviewGuard } from './discussion-review.js';
import { dispatchedEarlierSql, releasedRunSql, sentNowInputSql } from './queue-position.js';
import { revalidateSessionRun, sessionEnterpriseMember } from './session-authorization.js';
import type { Pool, PoolClient, QueryResultRow } from 'pg';
import { pgExecutor, pgTransaction } from '@keeco/storage';
import {
  checkAttemptBudget,
  checkCallBudget,
  planChildBudget,
  runDeadlineExceeded,
  runDeadlineAt,
  isTerminalRun
} from '../domain/state.js';
import type {
  AttemptRecord,
  CallRecord,
  CheckpointRecord,
  ExecutionKind,
  RunFailureCode,
  RunRecord,
  TaskRecord
} from '../domain/state.js';
import type {
  ApplyReceiptResult,
  CancelResult,
  CreateCallInput,
  CreateCallResult,
  CommitDriverInput,
  CommitDriverResult,
  DispatchClaim,
  DriverPatch,
  EventsPage,
  ExtendRunBudgetResult,
  RecoveryAction,
  RewindResult,
  RunEventRow,
  RunScope,
  RunStore,
  SubmitOutcome,
  SubmitRunInput
} from './port.js';
import {
  createCallApproval,
  decideCallApproval,
  checkApprovalModeChange,
  reconcileCallApproval,
  recheckUnstartedCallApproval,
  shouldRecheckCallApproval,
  MODE_CHANGE_APPROVER,
  type ApprovalModeChange,
  type ApprovalModeChangeResult,
  type ApprovalDecisionInput,
  type ApprovalDecisionResult
} from '../domain/approval.js';
import {
  assertTransition,
  driverCommitBudgetExceeded,
  driverCommitRefusal,
  RunCompositionAdmissionError,
  SessionRunAdmissionError
} from './port.js';

interface RunRow extends QueryResultRow {
  id: string;
  tenant_id: string;
  workspace_id: string;
  authority: string;
  idempotency_key: string;
  idempotency_digest: string;
  binding: unknown;
  composition_publication_id: string | null;
  composition_generation: string | number | null;
  composition_scope: string | null;
  execution_kind: string | null;
  status: RunRecord['status'];
  input: RunRecord['input'];
  approval_policy: RunRecord['approvalPolicy'];
  output: string | null;
  failure: RunRecord['failure'];
  budget: RunRecord['budget'];
  usage: RunRecord['usage'];
  lease_generation: string | number;
  barrier: RunRecord['barrier'];
  driver_state: unknown;
  driver_version: string | number;
  created_at: Date;
  updated_at: Date;
}

// Explicit columns/JSON paths keep multi-megabyte history out of authorization reads.
const workingIdentitySql = `jsonb_build_object(
  'id',r.id,'tenantId',r.tenant_id,'workspaceId',r.workspace_id,'status',r.status,
  'executionKind',COALESCE(r.execution_kind,'legacy'),
  'driverVersion',r.driver_version,'leaseGeneration',r.lease_generation,
  'binding',CASE WHEN r.binding IS NULL OR r.binding='null'::jsonb THEN NULL
    ELSE jsonb_build_object('principal',r.binding->'principal') END,
  'input',jsonb_build_object('principal',r.input->'principal')
    || CASE WHEN r.input ? 'context' THEN jsonb_build_object('context',r.input->'context') ELSE '{}'::jsonb END
    || CASE WHEN jsonb_typeof(r.input->'sessionContext')='object' THEN jsonb_build_object('sessionContext',
      jsonb_build_object('sessionId',r.input->'sessionContext'->'sessionId',
        'sourceInputSeq',r.input->'sessionContext'->'sourceInputSeq',
        'policyRevision',r.input->'sessionContext'->'policyRevision','digest',r.input->'sessionContext'->'digest')
        || CASE WHEN r.input->'sessionContext' ? 'answeringInputSeq' THEN jsonb_build_object('answeringInputSeq',r.input#>'{sessionContext,answeringInputSeq}') ELSE '{}'::jsonb END
        || CASE WHEN r.input->'sessionContext' ? 'parentRunId' THEN jsonb_build_object('parentRunId',r.input#>'{sessionContext,parentRunId}') ELSE '{}'::jsonb END
        || CASE WHEN r.input->'sessionContext' ? 'continuationRunId' THEN jsonb_build_object('continuationRunId',r.input#>'{sessionContext,continuationRunId}') ELSE '{}'::jsonb END)
      ELSE '{}'::jsonb END
)`;

// Mirrors isDriverState's header contract without transferring its transcript,
// pending tool arguments or final output. Adoption payload validation stays in the reducer.
const workingAdoptionSql = `CASE WHEN
  (r.driver_state->'version' IS NULL OR jsonb_typeof(r.driver_state->'version')='number')
  AND jsonb_typeof(r.driver_state->'iteration')='number'
  AND jsonb_typeof(r.driver_state->'transcript')='array'
  AND jsonb_typeof(r.driver_state->'pendingTools')='array'
  AND r.driver_state->>'phase' IN ('model','tools','done')
  AND jsonb_typeof(r.driver_state->'finalOutput') IN ('null','string')
  THEN jsonb_build_object('coverage','driver-recorded',
    'adopted',COALESCE(r.driver_state->'adoptedSteers','[]'::jsonb),
    'pending',COALESCE(r.driver_state->'pendingSteers','[]'::jsonb))
  ELSE jsonb_build_object('coverage','unavailable','adopted','[]'::jsonb,'pending','[]'::jsonb) END`;

// Same MVCC statement as the Run and call facts. Acceptance/delivery alone is
// never promoted to processing; the durable ledger's event receipt is required.
const nativeWorkingInputsSql = `CASE WHEN r.execution_kind='harness' THEN
  COALESCE((SELECT jsonb_agg(jsonb_build_object(
    'inputId',i.input_id,'inputSeq',i.input_seq,'text',i.content,
    'accepted',i.accepted_at IS NOT NULL,'processed',i.processed_at IS NOT NULL,
    'sessionEventSeq',i.session_event_seq,'processedEventSeq',i.processed_event_seq
  ) ORDER BY i.input_seq) FROM agent_run_inputs i WHERE i.run_id=r.id AND i.role='user'), '[]'::jsonb)
  ELSE NULL END`;

interface CallRow extends QueryResultRow {
  approval: CallRecord['approval'];
  id: string;
  run_id: string;
  task_id: string;
  kind: CallRecord['kind'];
  status: CallRecord['status'];
  capability_id: string;
  capability_version: string;
  input: Record<string, unknown>;
  idempotency_key: string;
  generation: string | number;
  attempt_count: number;
  side_effect: CallRecord['sideEffect'];
  deadline_at: Date | null;
  result: Record<string, unknown> | null;
  error: { code: string; message: string } | null;
  created_at: Date;
  updated_at: Date;
}

interface AttemptRow extends QueryResultRow {
  id: string;
  call_id: string;
  run_id: string;
  generation: string | number;
  target_id: string;
  status: AttemptRecord['status'];
  lease_expires_at: Date;
  dispatched_at: Date;
  settled_at: Date | null;
  receipt: unknown;
}

interface CheckpointRow extends QueryResultRow {
  id: string;
  run_id: string;
  generation: string | number;
  state: unknown;
  reason: string;
  created_at: Date;
}

interface EventRow extends QueryResultRow {
  run_id: string;
  event_seq: string | number;
  event_id: string;
  type: string;
  occurred_at: Date;
  payload: Record<string, unknown>;
}

const num = (value: string | number): number => Number(value);

/**
 * P09: NULL reads as 'legacy' (0151 semantics — pre-migration rows and an
 * un-upgraded writer during a rolling upgrade); 'harness' is the bridge seal
 * (the historical 'dsh' value was migrated in place by 0154); any OTHER
 * value passes through verbatim — unknown kinds are isolated, never
 * reinterpreted as legacy, so neither loop claims them (see bridgeExclusion).
 */
const decodeExecutionKind = (value: string | null): ExecutionKind =>
  value === null || value === 'legacy' ? 'legacy' : value;

const toRun = (row: RunRow): RunRecord => ({
  id: row.id,
  tenantId: row.tenant_id,
  workspaceId: row.workspace_id,
  idempotencyKey: row.idempotency_key,
  idempotencyDigest: row.idempotency_digest,
  binding: (row.binding as RunRecord['binding']) ?? null,
  composition:
    row.composition_generation === null
      ? null
      : {
          publicationId: row.composition_publication_id,
          generation: num(row.composition_generation)
        },
  // NULL (pre-0151 rows, or an un-upgraded writer during a rolling upgrade)
  // reads as 'legacy' — the identity those rows were actually served under.
  executionKind: decodeExecutionKind(row.execution_kind),
  authority: row.authority,
  status: row.status,
  input: row.input,
  approvalPolicy: row.approval_policy ?? null,
  output: row.output,
  failure: row.failure,
  budget: row.budget,
  usage: row.usage,
  leaseGeneration: num(row.lease_generation),
  barrier: row.barrier,
  driverState: row.driver_state,
  driverVersion: num(row.driver_version),
  createdAt: row.created_at,
  updatedAt: row.updated_at
});

const toCall = (row: CallRow): CallRecord => ({
  approval: row.approval ?? null,
  id: row.id,
  runId: row.run_id,
  taskId: row.task_id,
  kind: row.kind,
  status: row.status,
  capabilityId: row.capability_id,
  capabilityVersion: row.capability_version,
  input: row.input,
  idempotencyKey: row.idempotency_key,
  generation: num(row.generation),
  attemptCount: row.attempt_count,
  sideEffect: row.side_effect,
  deadlineAt: row.deadline_at,
  result: row.result,
  error: row.error,
  createdAt: row.created_at,
  updatedAt: row.updated_at
});

const toAttempt = (row: AttemptRow): AttemptRecord => ({
  id: row.id,
  callId: row.call_id,
  runId: row.run_id,
  generation: num(row.generation),
  targetId: row.target_id,
  status: row.status,
  leaseExpiresAt: row.lease_expires_at,
  dispatchedAt: row.dispatched_at,
  settledAt: row.settled_at,
  receipt: row.receipt
});

const toCheckpoint = (row: CheckpointRow): CheckpointRecord => ({
  id: row.id,
  runId: row.run_id,
  generation: num(row.generation),
  state: row.state,
  reason: row.reason,
  createdAt: row.created_at
});

const toEvent = (row: EventRow): RunEventRow => ({
  runId: row.run_id,
  eventSeq: num(row.event_seq),
  eventId: row.event_id,
  type: row.type,
  occurredAt: row.occurred_at,
  payload: row.payload
});

/**
 * PostgreSQL RunStore: the authoritative ledger. State changes, outbox writes
 * and event appends commit in one transaction per operation, so a crash
 * between intent and dispatch leaves a consistent, recoverable ledger.
 */
export class PgRunStore implements RunStore {
  /** Attest the original ledger before the Session owner freezes authority. */
  async assertSessionAuthorityHandoffReady(tenantId: string, sessionId: string): Promise<void> {
    await this.transaction(async (client) => {
      const runs = await client.query<{ id: string; status: string; barrier: { active: boolean } }>(
        'SELECT id,status,barrier FROM agent_runs WHERE tenant_id=$1 AND session_id=$2',
        [tenantId, sessionId]
      );
      for (const run of runs.rows) {
        if (!['canceled', 'failed', 'succeeded'].includes(run.status) || run.barrier.active)
          throw new Error('session_handoff_runs_unsettled');
        const unresolved = await client.query(
          `SELECT
          EXISTS(SELECT 1 FROM agent_attempts WHERE run_id=$1 AND status IN ('in-flight','external-unknown')) OR
          EXISTS(SELECT 1 FROM agent_call_correlations WHERE run_id=$1 AND (dispatch_state NOT IN ('completed','refused','superseded') OR (kind='tool' AND dispatch_state='completed' AND receipt->>'outcome'='cancelled'))) OR
          EXISTS(SELECT 1 FROM agent_session_mappings WHERE run_id=$1 AND released_at IS NULL) OR
          EXISTS(SELECT 1 FROM agent_calls WHERE run_id=$1 AND status IN ('intended','dispatched','unknown')) AS pending`,
          [run.id]
        );
        if (unresolved.rows[0]?.pending) throw new Error('session_handoff_reconciliation_required');
      }
    });
  }
  async reserveChildBudget(
    tenantId: string,
    parentRunId: string,
    delegationId: string,
    requested: RunRecord['budget'],
    now: Date
  ): Promise<import('../domain/state.js').ChildBudgetReservation | null> {
    return this.transaction(async (client) => {
      const row = await this.loadRunForUpdate(client, parentRunId);
      if (!row || row.tenant_id !== tenantId) return null;
      const previous = Object.hasOwn(row.usage.childBudgets ?? {}, delegationId)
        ? row.usage.childBudgets![delegationId]
        : undefined;
      if (previous) return structuredClone(previous);
      if (row.execution_kind === 'harness') {
        const count = await client.query<{ count: string }>(
          'SELECT count(*)::text AS count FROM agent_call_correlations WHERE run_id=$1',
          [parentRunId]
        );
        row.usage.callsCreated = Math.max(
          row.usage.callsCreated ?? 0,
          Number(count.rows[0]!.count)
        );
      }
      const reservation = planChildBudget(toRun(row), requested, now);
      if (!reservation) return null;
      const usage = {
        ...row.usage,
        childCallsReserved: (row.usage.childCallsReserved ?? 0) + reservation.budget.maxCalls!,
        childBudgets: { ...row.usage.childBudgets, [delegationId]: reservation }
      };
      await client.query('UPDATE agent_runs SET usage=$2::jsonb WHERE id=$1', [
        parentRunId,
        JSON.stringify(usage)
      ]);
      return structuredClone(reservation);
    });
  }
  private submissionStarted = false;

  constructor(
    private readonly pool: Pool,
    private compositionAdmission?:
      | {
          /** Same scope passed to PgCompositionPublicationStore.publish. */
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
        }
  ) {
    if (
      compositionAdmission?.localPublicationId !== null &&
      compositionAdmission?.localPublicationId !== undefined &&
      (!compositionAdmission.scope.trim() || !compositionAdmission.scopeFor)
    )
      throw new Error('Published RunStore requires an exact scope resolver');
  }

  /** Bind the prepared API receipt before this store accepts its first Run. */
  bindPublishedApiOwner(owner: { ownerId: string; fence: number; role: 'api' }): void {
    const admission = this.compositionAdmission;
    if (
      this.submissionStarted ||
      !admission ||
      admission.localPublicationId === null ||
      admission.owner ||
      owner.role !== 'api'
    )
      throw new Error('Published API owner cannot be bound to this RunStore');
    this.compositionAdmission = { ...admission, owner };
  }

  private get multiScopeStatic(): boolean {
    return Boolean(
      this.compositionAdmission?.scopeFor && this.compositionAdmission.localPublicationId === null
    );
  }

  private compositionWhere(alias: '' | 'r.', publicationParameter: number): string {
    if (!this.compositionAdmission) return '';
    const prefix = `${alias}composition_`;
    if (this.multiScopeStatic)
      return `AND ${prefix}generation IS NOT NULL AND ${prefix}publication_id IS NULL AND ${prefix}scope IS NOT NULL`;
    return `AND ${prefix}generation IS NOT NULL AND ${prefix}publication_id IS NOT DISTINCT FROM $${publicationParameter} AND ${prefix}scope = $${publicationParameter + 1}`;
  }

  /**
   * F02.1/F02.2 — the legacy loop's DURABLE exclusion, in SQL so no
   * cross-process in-memory map decides exclusivity: a run sealed
   * `execution_kind = 'harness'` (P09/0154 vocabulary) is bridge-only
   * forever, and any run with a session mapping row (live OR released — a
   * bridged run never falls back to the old loop) is permanently bridge
   * authority. The legacy loop matches 'legacy' EXACTLY (not "not
   * 'harness'"), so an unknown sealed value is claimable by neither loop —
   * isolated until an operator resolves it. The bridge's claimQueuedRun
   * takes the same run row lock, so the two claimants serialize and can
   * never both advance one run (I-12).
   */
  private bridgeExclusion(alias: '' | 'r.'): string {
    const prefix = alias;
    return `AND (${prefix}execution_kind IS NULL OR ${prefix}execution_kind = 'legacy')
            AND NOT EXISTS (SELECT 1 FROM agent_session_mappings brm WHERE brm.run_id = ${prefix}id)`;
  }

  private compositionParameters(): readonly [string | null, string] | readonly [] {
    const admission = this.compositionAdmission;
    return admission && !this.multiScopeStatic
      ? [admission.localPublicationId, admission.scope]
      : [];
  }

  private async assertReadyCompositionOwner(
    client: Pick<PoolClient, 'query'>,
    lock = false,
    allowDraining = false
  ): Promise<void> {
    const admission = this.compositionAdmission;
    if (!admission || admission.localPublicationId === null) return;
    const owner = admission.owner;
    if (!owner) throw new RunCompositionAdmissionError();
    const result = await client.query(
      `SELECT 1 FROM plugin_composition_owners
        WHERE scope = $1 AND publication_id = $2 AND owner_id = $3 AND fence = $4
          AND role = $5
          AND state ${allowDraining ? "IN ('active', 'draining')" : "= 'active'"}
          AND lease_expires_at > clock_timestamp()
        ${lock ? 'FOR SHARE' : ''}`,
      [
        admission.scope,
        admission.localPublicationId,
        owner.ownerId,
        owner.fence,
        owner.role ?? 'worker'
      ]
    );
    if (result.rowCount !== 1) throw new RunCompositionAdmissionError();
  }

  private get database() {
    return pgExecutor(this.pool);
  }

  private transaction<T>(
    work: (client: PoolClient) => Promise<T>,
    lockCompositionScope: string | null = null,
    assertOwner = true
  ): Promise<T> {
    // Binding and installation guards share the Run's commit or rollback.
    return pgTransaction(this.pool, async (client) => {
      if (lockCompositionScope !== null)
        await client.query('SELECT pg_advisory_xact_lock(hashtextextended($1::text, 0))', [
          lockCompositionScope
        ]);
      if (assertOwner)
        await this.assertReadyCompositionOwner(client, true, lockCompositionScope === null);
      return work(client);
    });
  }

  private async emit(
    client: PoolClient,
    runId: string,
    type: string,
    payload: Record<string, unknown>,
    now: Date
  ): Promise<RunEventRow> {
    const next = await client.query<{ event_seq: string }>(
      'SELECT COALESCE(MAX(event_seq), 0) + 1 AS event_seq FROM agent_run_events WHERE run_id = $1',
      [runId]
    );
    const seq = num(next.rows[0]!.event_seq);
    const row = await client.query<EventRow>(
      `INSERT INTO agent_run_events (run_id, event_seq, event_id, type, occurred_at, payload)
       VALUES ($1, $2, $3, $4, $5, $6::jsonb) RETURNING *`,
      [runId, seq, `${runId}:${seq}`, type, now, JSON.stringify(payload)]
    );
    return toEvent(row.rows[0]!);
  }

  private async loadRunForUpdate(client: PoolClient, runId: string): Promise<RunRow | null> {
    const result = await client.query<RunRow>('SELECT * FROM agent_runs WHERE id = $1 FOR UPDATE', [
      runId
    ]);
    const row = result.rows[0];
    this.assertCompositionRow(row);
    return row ?? null;
  }

  async submitRun(input: SubmitRunInput): Promise<SubmitOutcome> {
    this.submissionStarted = true;
    const scope =
      this.compositionAdmission?.scopeFor?.(input.tenantId, input.workspaceId) ??
      this.compositionAdmission?.scope;
    if (
      this.compositionAdmission?.localPublicationId !== null &&
      this.compositionAdmission?.localPublicationId !== undefined &&
      scope !== this.compositionAdmission.scope
    )
      throw new RunCompositionAdmissionError();
    return this.transaction(
      async (client) => {
        const admission = input.sessionAdmission;
        const session = admission
          ? (
              await client.query<{
                lifecycle: string;
                dispatch_paused: boolean;
                stop_epoch: string;
                main_run_id: string | null;
                policy_revision: string;
                enterprise: boolean;
              }>(
                `SELECT lifecycle, dispatch_paused, stop_epoch, main_run_id, policy_revision,
                 EXISTS(SELECT 1 FROM identity_tenants t WHERE t.id=s.tenant_id AND t.kind IN ('organization','team')) AS enterprise FROM sessions s
               WHERE id=$1 AND tenant_id=$2 AND workspace_id=$3 FOR UPDATE`,
                [admission.sessionId, input.tenantId, input.workspaceId]
              )
            ).rows[0]
          : undefined;
        // A replay returns its original Run even after the pointer moved or its
        // former owner drained. It creates no work and needs no current owner.
        const existing = await client.query<RunRow>(
          `SELECT * FROM agent_runs
          WHERE tenant_id = $1 AND workspace_id = $2 AND idempotency_key = $3
          FOR UPDATE`,
          [input.tenantId, input.workspaceId, input.idempotencyKey]
        );
        if (existing.rows[0]) {
          const run = existing.rows[0];
          if (admission) {
            const bound = await client.query(
              'SELECT 1 FROM agent_runs WHERE id=$1 AND session_id=$2',
              [run.id, admission.sessionId]
            );
            if (!bound.rowCount) throw new SessionRunAdmissionError('session_input_unavailable');
          }
          return {
            outcome: run.idempotency_digest === input.idempotencyDigest ? 'duplicate' : 'conflict',
            run: toRun(run)
          } satisfies SubmitOutcome;
        }
        let enterpriseMembership: RunRecord['input']['enterpriseMembership'];
        if (admission) {
          let held = Boolean(session?.dispatch_paused);
          if (held) {
            // A message the user sent now runs while its queue is held. So does a
            // child Run that continues it; its parent already exists here.
            held = !(
              await client.query(
                `SELECT 1 FROM sessions s WHERE s.id=$1 AND s.tenant_id=$2 AND ${
                  admission.role === 'child'
                    ? releasedRunSql('s', '$3')
                    : sentNowInputSql('s', 'i.id = $3')
                } LIMIT 1`,
                [
                  admission.sessionId,
                  input.tenantId,
                  admission.role === 'child' ? admission.parentRunId : admission.inputId
                ]
              )
            ).rowCount;
          }
          if (
            !session ||
            session.lifecycle !== 'open' ||
            held ||
            Number(session.stop_epoch) !== admission.stopEpoch
          ) {
            throw new SessionRunAdmissionError('session_stopped');
          }
          if (
            admission.policyRevision !== undefined &&
            Number(session.policy_revision) !== admission.policyRevision
          )
            throw new SessionRunAdmissionError('session_busy');
          // Recheck the effective execution principal, including service lanes
          // acting for a human. Checking only the input's attribution would let
          // a queued lane bypass a later membership downgrade.
          if (!input.principal) throw new SessionRunAdmissionError('session_input_unavailable');
          if (session.enterprise && input.principal.subject.kind === 'user') {
            enterpriseMembership = await sessionEnterpriseMember(
              client,
              input.tenantId,
              input.principal
            );
            if (!enterpriseMembership)
              throw new SessionRunAdmissionError('session_input_unavailable');
          }
          const sourceRunId = admission.parentRunId ?? input.sessionContext?.continuationRunId;
          if (session.enterprise && sourceRunId) {
            // Membership may have changed since the inherited binding was prepared.
            const source = await revalidateSessionRun(client, sourceRunId, admission.sessionId);
            if (!source.ok) throw new SessionRunAdmissionError('session_input_unavailable');
          }
          const authorized = await client.query(
            `SELECT 1 FROM session_memberships WHERE session_id=$1 AND tenant_id=$2
             AND principal_type=$3 AND principal_id=$4 AND status='active'
             AND role IN ('owner','editor')`,
            [
              admission.sessionId,
              input.tenantId,
              input.principal.subject.kind === 'user' ? 'human' : 'service',
              input.principal.subject.id
            ]
          );
          if (!authorized.rowCount) throw new SessionRunAdmissionError('session_input_unavailable');
          if (admission.role !== 'child') {
            const blocked = await client.query<{ blocked: boolean }>(
              'SELECT session_has_blocking_question($1,$2) AS blocked',
              [admission.sessionId, input.tenantId]
            );
            if (blocked.rows[0]?.blocked) throw new SessionRunAdmissionError('session_busy');
            const live = await client.query(
              `SELECT id FROM agent_runs WHERE session_id=$1 AND tenant_id=$2
               AND parent_run_id IS NULL AND run_role IN ('root','continuation')
               AND status IN ('pending','running','canceling') LIMIT 1`,
              [admission.sessionId, input.tenantId]
            );
            if (live.rowCount) throw new SessionRunAdmissionError('session_busy');
            const accepted = await client.query(
              `SELECT i.id FROM session_inputs i
               WHERE i.id=$1 AND i.session_id=$2 AND i.tenant_id=$3
                 AND i.status IN ('accepted','queued','attached')
                 AND COALESCE(i.authority_ceiling->'discussionReview'->>'inputId','')=$4
                 AND (i.actor_type <> 'human' OR EXISTS (
                   SELECT 1 FROM session_memberships m WHERE m.session_id=i.session_id
                     AND m.tenant_id=i.tenant_id AND m.principal_type='human'
                     AND m.principal_id=i.actor_id AND m.status='active'
                     AND m.role IN ('owner','editor')))
               FOR UPDATE`,
              [
                admission.inputId,
                admission.sessionId,
                input.tenantId,
                input.sessionContext?.discussionReview?.inputId ?? ''
              ]
            );
            const review = discussionReviewGuard(
              'pg',
              input.tenantId,
              admission.sessionId,
              input.principal,
              input.binding,
              input.idempotencyKey,
              input.sessionContext
            );
            if (
              review &&
              (input.sessionContext?.discussionReview?.requestId !== admission.inputId ||
                !(await client.query(review.sql, review.params)).rowCount)
            )
              throw new SessionRunAdmissionError('session_input_unavailable');
            if (!accepted.rowCount) throw new SessionRunAdmissionError('session_input_unavailable');
            const answered = await client.query(
              `SELECT 1 FROM session_inputs i JOIN session_questions q ON q.session_id=i.session_id
               AND q.tenant_id=i.tenant_id AND q.question_id=i.content->>'questionId'
               WHERE i.id=$1 AND i.actor_type='service' AND i.actor_id='delegation'
                 AND q.status='answered' AND q.follow_up_requested
                 AND i.authority_ceiling->>'continuationRunId' IS NOT NULL
                 AND (q.asked_by_run IS NULL OR q.asked_by_run=i.authority_ceiling->>'continuationRunId')`,
              [admission.inputId]
            );
            const earlier = await client.query(
              `SELECT 1 FROM session_inputs older JOIN session_inputs current ON current.id=$1
               WHERE older.session_id=$2 AND older.tenant_id=$3
                 AND older.kind IN ('advance','queue')
                 -- Earlier means dispatched first, in the scheduler's order.
                 AND ${dispatchedEarlierSql('older', 'current')}
                 AND (older.status IN ('accepted','attached')
                   OR (older.status='queued' AND NOT $4::boolean
                     -- A message sent now passes earlier queued sends, but never a delegation answer.
                     AND NOT (COALESCE(current.queue_position,0) < 0 AND COALESCE(older.queue_position,0) >= 0
                       AND NOT (older.actor_type='service' AND older.actor_id='delegation')))) LIMIT 1`,
              [admission.inputId, admission.sessionId, input.tenantId, Boolean(answered.rowCount)]
            );
            if (earlier.rowCount) throw new SessionRunAdmissionError('session_busy');
            if (!answered.rowCount) {
              const waitingAnswer = await client.query(
                `SELECT 1 FROM session_questions WHERE session_id=$1 AND tenant_id=$2 AND status='answered'
                 AND follow_up_requested AND answer_effects_pending AND follow_up_input_id IS NULL LIMIT 1`,
                [admission.sessionId, input.tenantId]
              );
              if (waitingAnswer.rowCount) throw new SessionRunAdmissionError('session_busy');
            }
          } else {
            const parent = await client.query(
              `SELECT id FROM agent_runs WHERE id=$1 AND session_id=$2 AND tenant_id=$3
               AND status IN ('pending','running') AND session_stop_epoch=$4`,
              [admission.parentRunId, admission.sessionId, input.tenantId, admission.stopEpoch]
            );
            if (!parent.rowCount) throw new SessionRunAdmissionError('session_input_unavailable');
          }
        }
        await this.assertReadyCompositionOwner(client, true);
        let composition: { publicationId: string | null; generation: number } | null = null;
        if (this.compositionAdmission) {
          // The transaction acquired the scope lock before checking the owner.
          // It also fences an absent head against concurrent first publication.
          const head = await client.query<{
            publication_id: string;
            generation: string | number;
          }>('SELECT publication_id, generation FROM plugin_composition_heads WHERE scope = $1', [
            scope
          ]);
          const published = head.rows[0];
          const publicationId = published?.publication_id ?? null;
          if (publicationId !== this.compositionAdmission.localPublicationId)
            throw new RunCompositionAdmissionError();
          composition = {
            publicationId,
            generation: published ? num(published.generation) : 0
          };
        }
        const inserted = await client.query<RunRow>(
          `INSERT INTO agent_runs (id, tenant_id, workspace_id, authority, idempotency_key, idempotency_digest,
           status, input, output, failure, budget, usage, lease_generation, barrier, driver_state, driver_version,
           binding, composition_publication_id, composition_generation, composition_scope, execution_kind,
           created_at, updated_at${admission ? ', session_id, run_role, parent_run_id, session_stop_epoch, sealed_strategy' : ''})
         VALUES ($1, $2, $3, $4, $5, $6, 'pending', $7::jsonb, NULL, NULL, $8::jsonb, $9::jsonb, 1,
           $10::jsonb, $11::jsonb, 0, $12::jsonb, $13, $14, $15, $16, $17, $17${admission ? ', $18, $19, $20, $21, $22' : ''})
         ON CONFLICT (tenant_id, workspace_id, idempotency_key) DO NOTHING
         RETURNING *`,
          [
            input.runId,
            input.tenantId,
            input.workspaceId,
            input.authority,
            input.idempotencyKey,
            input.idempotencyDigest,
            // E01 H1: the persisted input carries the submitting principal and
            // the accepted history references alongside prompt/tools — one jsonb
            // row, read back by the same authority path on every later load.
            JSON.stringify({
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
            JSON.stringify(input.budget),
            JSON.stringify({ callsCreated: 0, attemptsCreated: 0 }),
            JSON.stringify({ active: false, reason: null, targetCheckpointId: null }),
            JSON.stringify(
              input.toolSession ? { version: 'authoring-tools/v1', ...input.toolSession } : null
            ),
            input.binding === null ? null : JSON.stringify(input.binding),
            composition?.publicationId ?? null,
            composition?.generation ?? null,
            composition ? scope : null,
            input.executionKind ?? 'legacy',
            input.now,
            ...(admission
              ? [
                  admission.sessionId,
                  admission.role === 'child'
                    ? 'child'
                    : session?.main_run_id
                      ? 'continuation'
                      : 'root',
                  admission.parentRunId ?? null,
                  admission.stopEpoch,
                  'agent'
                ]
              : [])
          ]
        );
        if (inserted.rows[0]) {
          await client.query(
            "INSERT INTO agent_run_connection_protocols (run_id,version) VALUES ($1,'run-connection/v1')",
            [input.runId]
          );
          if (admission && admission.role !== 'child') {
            await client.query(
              `UPDATE sessions SET main_run_id=$3, updated_at=$4 WHERE id=$1 AND tenant_id=$2`,
              [admission.sessionId, input.tenantId, input.runId, input.now]
            );
            await client.query(
              `UPDATE session_inputs SET status='runtime_received', claim=$4::jsonb, updated_at=$5
               WHERE id=$1 AND session_id=$2 AND tenant_id=$3`,
              [
                admission.inputId,
                admission.sessionId,
                input.tenantId,
                JSON.stringify({
                  claimedByRun: input.runId,
                  requestRef: `session-input:${admission.inputId}`
                }),
                input.now
              ]
            );
          }
          await client.query(
            `INSERT INTO agent_tasks (id, run_id, status, checkpoint_id, created_at, updated_at)
           VALUES ($1, $2, 'pending', NULL, $3, $3)`,
            [input.taskId, input.runId, input.now]
          );
          await this.emit(client, input.runId, 'run.created', { prompt: input.prompt }, input.now);
          return { outcome: 'created', run: toRun(inserted.rows[0]) } satisfies SubmitOutcome;
        }
        const concurrentlyInserted = await client.query<RunRow>(
          'SELECT * FROM agent_runs WHERE tenant_id = $1 AND workspace_id = $2 AND idempotency_key = $3',
          [input.tenantId, input.workspaceId, input.idempotencyKey]
        );
        const run = concurrentlyInserted.rows[0]!;
        return {
          outcome: run.idempotency_digest === input.idempotencyDigest ? 'duplicate' : 'conflict',
          run: toRun(run)
        } satisfies SubmitOutcome;
      },
      scope ?? null,
      false
    );
  }

  async getHistorySource(runId: string): Promise<RunHistorySource | null> {
    const result = await this.database.query<RunHistorySource & QueryResultRow>(
      `SELECT id, tenant_id AS "tenantId", workspace_id AS "workspaceId",
        (SELECT COALESCE(jsonb_object_agg(key,value), '{}'::jsonb)
          FROM jsonb_each(input) WHERE key IN ('principal','sessionContext')) AS input,
        CASE WHEN binding IS NULL OR binding='null'::jsonb THEN NULL ELSE
          jsonb_build_object('principal',binding->'principal','tools',binding->'tools') END AS binding
       FROM agent_runs WHERE id=$1`,
      [runId]
    );
    return result.rows[0] ? runHistorySource(result.rows[0]) : null;
  }

  private assertCompositionRow(row: RunRow | null | undefined): void {
    const admission = this.compositionAdmission;
    const expectedScope = row && admission?.scopeFor?.(row.tenant_id, row.workspace_id);
    if (
      row &&
      admission &&
      (row.composition_generation === null ||
        row.composition_publication_id !== admission.localPublicationId ||
        row.composition_scope !== (expectedScope ?? admission.scope) ||
        (admission.localPublicationId !== null && expectedScope !== admission.scope))
    )
      throw new RunCompositionAdmissionError();
  }

  async listSessionConnectionRequestRunIds(
    scope: RunScope & { sessionId: string; userId: string }
  ): Promise<string[]> {
    const result = await this.database.query<{ id: string }>(
      `SELECT DISTINCT r.id FROM agent_runs r JOIN agent_run_connection_requests q ON q.run_id=r.id
       WHERE r.tenant_id=$1 AND r.workspace_id=$2 AND r.session_id=$3 AND r.status='running'
       AND r.input->'principal'->'subject'->>'kind'='user'
       AND r.input->'principal'->'subject'->>'id'=$4
       AND q.status IN ('pending','selected')
       AND NOT EXISTS (SELECT 1 FROM agent_call_correlations c WHERE c.run_id=r.id AND c.call_id=q.call_id)
       ORDER BY r.id`,
      [scope.tenantId, scope.workspaceId, scope.sessionId, scope.userId]
    );
    return result.rows.map((row) => row.id);
  }

  async listConnectionRequests(runId: string): Promise<RunConnectionRequestRecord[]> {
    const result = await this.database.query(
      'SELECT * FROM agent_run_connection_requests WHERE run_id=$1 ORDER BY created_at,id',
      [runId]
    );
    return result.rows.map((row) => toConnectionRequest(row));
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
    const stale = new Error('connection preparation expired');
    try {
      return await this.transaction(async (client) => {
        if (!(await this.loadRunForUpdate(client, input.reference.runId))) return null;
        await client.query('SELECT run_id FROM agent_session_mappings WHERE run_id=$1 FOR UPDATE', [
          input.reference.runId
        ]);
        const query = connectionPreparationQuery(input.reference, false);
        const observed = await client.query<RunRow & ConnectionPreparationRow>(
          query.sql,
          query.params
        );
        const row = observed.rows[0];
        if (!row) return null;
        this.assertCompositionRow(row);
        const admitted = admitConnectionRequest(input, toRun(row), row);
        if (!admitted) return null;
        const response = answer ? admitConnectionResponse(answer, admitted.details) : null;
        if (answer && !response) return null;
        if (answer && response) {
          const statements = connectionResponseStatements(
            answer,
            response,
            admitted.requestDigest,
            false
          );
          await client.query(statements[0]!.sql, statements[0]!.params);
          const result = await client.query(statements[1]!.sql, statements[1]!.params);
          const live = await client.query(`${query.sql} AND $7::timestamptz>clock_timestamp()`, [
            ...query.params,
            admitted.runDeadline
          ]);
          if (!result.rows[0] || !live.rows.length) throw stale;
          return toConnectionRequest(result.rows[0]);
        }
        await client.query(
          `INSERT INTO agent_run_connection_requests (id,run_id,call_id,binding_digest,request_digest,details,expires_at)
            VALUES ($1,$2,$3,$4,$5,$6::jsonb,$7) ON CONFLICT (run_id,call_id) DO NOTHING`,
          [
            newEntityId(),
            input.reference.runId,
            input.reference.callId,
            input.reference.bindingDigest,
            admitted.requestDigest,
            JSON.stringify(admitted.details),
            admitted.expiresAt
          ]
        );
        await client.query(
          `UPDATE agent_run_connection_requests SET status='expired',revision=revision+1
            WHERE run_id=$1 AND call_id=$2 AND status='pending' AND expires_at<=clock_timestamp()`,
          [input.reference.runId, input.reference.callId]
        );
        const result = await client.query(
          'SELECT * FROM agent_run_connection_requests WHERE run_id=$1 AND call_id=$2 AND binding_digest=$3 AND request_digest=$4',
          [
            input.reference.runId,
            input.reference.callId,
            input.reference.bindingDigest,
            admitted.requestDigest
          ]
        );
        const live = await client.query(`${query.sql} AND $7::timestamptz>clock_timestamp()`, [
          ...query.params,
          admitted.runDeadline
        ]);
        if (!result.rows[0] || !live.rows.length) throw stale;
        return toConnectionRequest(result.rows[0]);
      });
    } catch (error) {
      if (error === stale) return null;
      throw error;
    }
  }

  async readPreparedConnectionRequest(
    reference: import('@keeco/contracts').NativeToolPreparationReference
  ): Promise<PreparedConnectionRequestObservation | null> {
    const query = withConnectionRequestQuery(
      connectionPreparationQuery(reference, false),
      reference.callId,
      false
    );
    const result = await this.database.query(query.sql, query.params);
    const row = result.rows[0] as unknown as
      (RunRow & ConnectionRequestRow & ConnectionPreparationRow) | undefined;
    if (!row) return null;
    this.assertCompositionRow(row);
    return preparedConnectionRequestSnapshot(reference, toRun(row), row);
  }
  async readNativeConnectionChoice(
    reference: import('@keeco/contracts').NativeToolDispatchReference
  ): Promise<NativeConnectionChoice | null> {
    const query = withConnectionRequestQuery(
      nativeToolDispatchQuery(reference, false),
      reference.callId,
      false
    );
    const result = await this.database.query(query.sql, query.params);
    const row = result.rows[0] as unknown as
      (RunRow & ConnectionRequestRow & NativeToolDispatchRow) | undefined;
    if (!row) return null;
    this.assertCompositionRow(row);
    const run = toRun(row);
    return nativeConnectionChoiceSnapshot(
      nativeToolDispatchSnapshot(reference, run, row),
      run,
      row
    );
  }

  async readNativeToolDispatch(
    reference: import('@keeco/contracts').NativeToolDispatchReference,
    lockForMutation = false
  ) {
    if (reference.kind !== 'native-tool') return null;
    const db = this.database;
    if (lockForMutation && db === this.pool) throw new Error('resource_transaction_required');
    const query = nativeToolDispatchQuery(reference, false);
    const result = await db.query(
      query.sql + (lockForMutation ? ' FOR SHARE OF r,m FOR UPDATE OF c' : ''),
      query.params
    );
    if (result.rows.length !== 1) return null;
    const row = result.rows[0] as RunRow & NativeToolDispatchRow;
    this.assertCompositionRow(row);
    return nativeToolDispatchSnapshot(reference, toRun(row), row);
  }
  async isDispatchCurrent(input: {
    runId: string;
    callId: string;
    attemptId: string;
    generation: number;
    bindingDigest: string;
  }): Promise<boolean> {
    const result = await this.database.query(
      `SELECT 1 FROM agent_runs r JOIN agent_calls c ON c.run_id=r.id
       JOIN agent_attempts a ON a.run_id=r.id AND a.call_id=c.id
       WHERE r.id=$1 AND c.id=$2 AND a.id=$3 AND r.status='running'
         AND r.lease_generation=$4 AND c.generation=r.lease_generation AND a.generation=r.lease_generation
         AND r.barrier->>'active'='false' AND r.binding->>'closureDigest'=$5
         AND c.status='dispatched' AND a.status='in-flight'
         AND a.lease_expires_at>clock_timestamp()
         AND (c.deadline_at IS NULL OR c.deadline_at>clock_timestamp())`,
      [input.runId, input.callId, input.attemptId, input.generation, input.bindingDigest]
    );
    return result.rows.length === 1;
  }

  async getRunConnection(
    runId: string,
    connectorId: string
  ): Promise<RunConnectionSelection | null> {
    const result = await this.database.query<{ selection: RunConnectionSelection }>(
      `SELECT p.selection FROM agent_run_connections p JOIN agent_runs r ON r.id=p.run_id
       WHERE p.run_id=$1 AND p.connector_id=$2 AND p.binding_digest=r.binding->>'closureDigest'`,
      [runId, connectorId]
    );
    return result.rows[0]?.selection ?? null;
  }
  async bindRunConnection(input: BindRunConnectionInput): Promise<RunConnectionSelection | null> {
    const stale = new Error('run connection dispatch expired');
    try {
      return await this.transaction(async (client) => {
        let run: RunRecord;
        let fence: { sql: string; params: (string | number)[] };
        if (input.native) {
          // Native ledger order: run, writer mapping, correlation. Never acquire
          // legacy attempt locks for a native invocation.
          if (!(await this.loadRunForUpdate(client, input.runId))) return null;
          await client.query(
            'SELECT run_id FROM agent_session_mappings WHERE run_id=$1 FOR UPDATE',
            [input.runId]
          );
          await client.query(
            'SELECT run_id FROM agent_call_correlations WHERE run_id=$1 AND call_id=$2 FOR UPDATE',
            [input.runId, input.callId]
          );
          const query = nativeToolDispatchQuery(input.native, false);
          const observed = await client.query<RunRow & NativeToolDispatchRow>(
            query.sql,
            query.params
          );
          const row = observed.rows[0];
          if (!row) return null;
          this.assertCompositionRow(row);
          run = toRun(row);
          if (
            !nativeRunConnectionAdmission(
              input,
              run,
              nativeToolDispatchSnapshot(input.native, run, row)
            )
          )
            return null;
          fence = nativeRunConnectionFence(input, runDeadlineAt(run), false);
        } else {
          // Same order as receipt/recovery: attempt, call, run. Admission includes the host's composition scope.
          const attempts = await client.query<AttemptRow>(
            'SELECT * FROM agent_attempts WHERE id=$1 AND run_id=$2 FOR UPDATE',
            [input.attemptId, input.runId]
          );
          if (attempts.rows[0]?.status !== 'in-flight') return null;
          const calls = await client.query<CallRow>(
            "SELECT * FROM agent_calls WHERE id=$1 AND run_id=$2 AND status='dispatched' FOR UPDATE",
            [input.callId, input.runId]
          );
          if (!calls.rows[0]) return null;
          const row = await this.loadRunForUpdate(client, input.runId);
          const legacyRun = row ? toRun(row) : null;
          if (
            !runConnectionAdmission(
              input,
              legacyRun,
              calls.rows[0] ? toCall(calls.rows[0]) : null,
              attempts.rows[0] ? toAttempt(attempts.rows[0]) : null,
              Date.now()
            )
          )
            return null;
          run = legacyRun!;
          fence = runConnectionFence(input, runDeadlineAt(run), false);
        }
        // A pre-protocol in-flight attempt may already have sent a request. Never infer its account from today's preference.
        const protocol = await client.query(
          `SELECT 1 WHERE EXISTS (
          SELECT 1 FROM agent_run_connection_protocols WHERE run_id=$1 AND version='run-connection/v1'
        ) OR EXISTS (SELECT 1 FROM agent_run_connections WHERE run_id=$1 AND connector_id=$2 AND binding_digest=$3)`,
          [input.runId, input.connectorId, input.bindingDigest]
        );
        if (!protocol.rows.length) return null;
        if (!(await client.query(fence.sql, fence.params)).rows.length) return null;
        await client.query(
          `INSERT INTO agent_run_connections (run_id, connector_id, binding_digest, selection)
          VALUES ($1,$2,$3,$4::jsonb) ON CONFLICT (run_id,connector_id) DO NOTHING`,
          [input.runId, input.connectorId, input.bindingDigest, JSON.stringify(input.selection)]
        );
        const result = await client.query<{ selection: RunConnectionSelection }>(
          'SELECT selection FROM agent_run_connections WHERE run_id=$1 AND connector_id=$2 AND binding_digest=$3',
          [input.runId, input.connectorId, input.bindingDigest]
        );
        if (!(await client.query(fence.sql, fence.params)).rows.length || !result.rows[0])
          throw stale;
        return result.rows[0].selection;
      });
    } catch (error) {
      if (error === stale) return null;
      throw error;
    }
  }

  async getAttempt(attemptId: string): Promise<AttemptRecord | null> {
    const result = await this.database.query<AttemptRow>(
      'SELECT * FROM agent_attempts WHERE id = $1',
      [attemptId]
    );
    return result.rows[0] ? toAttempt(result.rows[0]) : null;
  }

  async getRun(runId: string): Promise<RunRecord | null> {
    const result = await this.database.query<RunRow>('SELECT * FROM agent_runs WHERE id = $1', [
      runId
    ]);
    return result.rows[0] ? toRun(result.rows[0]) : null;
  }

  async getRunByIdempotency(scope: RunScope, idempotencyKey: string): Promise<RunRecord | null> {
    const result = await this.database.query<RunRow>(
      'SELECT * FROM agent_runs WHERE tenant_id = $1 AND workspace_id = $2 AND idempotency_key = $3',
      [scope.tenantId, scope.workspaceId, idempotencyKey]
    );
    return result.rows[0] ? toRun(result.rows[0]) : null;
  }

  async listRuns(
    scope: RunScope,
    options: { limit: number; afterCreatedAt?: Date; afterRunId?: string; ownerId?: string }
  ): Promise<RunRecord[]> {
    const values: unknown[] = [scope.tenantId, scope.workspaceId, options.limit];
    let clause = '';
    if (options.afterCreatedAt && options.afterRunId) {
      values.push(options.afterCreatedAt, options.afterRunId);
      clause = 'AND (created_at, id) > ($4::timestamptz, $5)';
    }
    if (options.ownerId) {
      values.push(options.ownerId);
      clause += ` AND input->'principal'->'subject'->>'kind' = 'user' AND input->'principal'->'subject'->>'id' = $${values.length}`;
    }
    const result = await this.database.query<RunRow>(
      `SELECT * FROM agent_runs WHERE tenant_id = $1 AND workspace_id = $2 ${clause}
       ORDER BY created_at, id LIMIT $3`,
      values
    );
    return result.rows.map(toRun);
  }

  async countActiveDebugRuns(scope: RunScope, ownerId: string): Promise<number> {
    // T8: same live-status triple the session admission LIVE_ROOT_SQL uses —
    // a run stops counting exactly when it can no longer execute.
    const result = await this.database.query<{ count: string }>(
      `SELECT count(*) AS count FROM agent_runs
       WHERE tenant_id = $1 AND workspace_id = $2
         AND input->'principal'->'subject'->>'kind' = 'user'
         AND input->'principal'->'subject'->>'id' = $3
         AND binding->'agentDebug' IS NOT NULL
         AND status IN ('pending', 'running', 'canceling')`,
      [scope.tenantId, scope.workspaceId, ownerId]
    );
    return Number.parseInt(result.rows[0]?.count ?? '0', 10);
  }

  async countActiveRunsBySession(tenantId: string, sessionId: string): Promise<number> {
    // Exit facts: same live-status triple as countActiveDebugRuns, scoped to
    // one session's rows (session_id pins them; no workspace reconstruction).
    const result = await this.database.query<{ count: string }>(
      `SELECT count(*) AS count FROM agent_runs
       WHERE tenant_id = $1 AND session_id = $2
         AND status IN ('pending', 'running', 'canceling')`,
      [tenantId, sessionId]
    );
    return Number.parseInt(result.rows[0]?.count ?? '0', 10);
  }

  async getTask(taskId: string): Promise<TaskRecord | null> {
    const result = await this.database.query('SELECT * FROM agent_tasks WHERE id = $1', [taskId]);
    const row = result.rows[0] as
      | (QueryResultRow & {
          id: string;
          run_id: string;
          status: TaskRecord['status'];
          checkpoint_id: string | null;
          created_at: Date;
          updated_at: Date;
        })
      | undefined;
    return row
      ? {
          id: row.id,
          runId: row.run_id,
          status: row.status,
          checkpointId: row.checkpoint_id,
          createdAt: row.created_at,
          updatedAt: row.updated_at
        }
      : null;
  }

  async advanceDriver(
    runId: string,
    expectedVersion: number,
    patch: DriverPatch,
    now: Date
  ): Promise<RunRecord | null> {
    return this.transaction(async (client) => {
      const row = await this.loadRunForUpdate(client, runId);
      if (!row || num(row.driver_version) !== expectedVersion) return null;
      const status = patch.status ?? row.status;
      if (status !== row.status) assertTransition(row.status, status);
      const driverState = patch.driverState !== undefined ? patch.driverState : row.driver_state;
      const output = patch.output !== undefined ? patch.output : row.output;
      const failure = patch.failure !== undefined ? patch.failure : row.failure;
      const barrier = patch.barrier ?? row.barrier;
      const updated = await client.query<RunRow>(
        `UPDATE agent_runs SET status = $2, driver_state = $3::jsonb, output = $4, failure = $5::jsonb,
           barrier = $6::jsonb, driver_version = driver_version + 1, updated_at = $7
         WHERE id = $1 RETURNING *`,
        [
          runId,
          status,
          JSON.stringify(driverState),
          output,
          JSON.stringify(failure),
          JSON.stringify(barrier),
          now
        ]
      );
      if (patch.event) await this.emit(client, runId, patch.event.type, patch.event.payload, now);
      return toRun(updated.rows[0]!);
    });
  }

  async commitDriver(command: CommitDriverInput): Promise<CommitDriverResult> {
    const input = structuredClone(command);
    return this.transaction(async (client) => {
      const row = await this.loadRunForUpdate(client, input.runId);
      const run = row ? toRun(row) : null;
      const refusal = driverCommitRefusal(run, input);
      if (refusal) return { outcome: 'rejected', reason: refusal };
      const current = run!;
      if (input.calls.length) {
        const duplicates = await client.query(
          `SELECT 1 FROM agent_calls WHERE id = ANY($1::text[]) OR
           (run_id = $2 AND idempotency_key = ANY($3::text[])) LIMIT 1`,
          [
            input.calls.map((call) => call.callId),
            input.runId,
            input.calls.map((call) => call.idempotencyKey)
          ]
        );
        if (duplicates.rows.length) return { outcome: 'rejected', reason: 'duplicate' };
      }
      if (driverCommitBudgetExceeded(current, input))
        return { outcome: 'rejected', reason: 'budget' };
      const { patch, now } = input;
      const nextState = patch.driverState !== undefined ? patch.driverState : current.driverState;
      if (patch.status && isTerminalRun(patch.status)) {
        await client.query(
          "UPDATE agent_calls SET status='canceled', updated_at=$2 WHERE run_id=$1 AND status='intended'",
          [current.id, now]
        );
        await client.query(
          "UPDATE agent_outbox SET claimed=true, claimed_by='run-settled', claimed_at=$2 WHERE run_id=$1 AND claimed=false",
          [current.id, now]
        );
      }
      const calls: CallRecord[] = [];
      for (const intent of input.calls)
        calls.push(await this.insertCall(client, current, { ...intent, runId: current.id, now }));
      let checkpoint: CheckpointRecord | null = null;
      if (input.checkpoint) {
        const inserted = await client.query<CheckpointRow>(
          `INSERT INTO agent_checkpoints (id, run_id, generation, state, reason, created_at)
           VALUES ($1, $2, $3, $4::jsonb, $5, $6) RETURNING *`,
          [
            input.checkpoint.id,
            current.id,
            current.leaseGeneration,
            JSON.stringify(nextState),
            input.checkpoint.reason,
            now
          ]
        );
        checkpoint = toCheckpoint(inserted.rows[0]!);
      }
      const updated = await client.query<RunRow>(
        `UPDATE agent_runs SET status = $2, driver_state = $3::jsonb, output = $4,
         failure = $5::jsonb, barrier = $6::jsonb, usage = $7::jsonb,
         driver_version = driver_version + 1, updated_at = $8 WHERE id = $1 RETURNING *`,
        [
          current.id,
          patch.status ?? current.status,
          JSON.stringify(nextState),
          patch.output !== undefined ? patch.output : current.output,
          JSON.stringify(patch.failure !== undefined ? patch.failure : current.failure),
          JSON.stringify(patch.barrier ?? current.barrier),
          JSON.stringify({
            ...current.usage,
            callsCreated: current.usage.callsCreated + calls.length
          }),
          now
        ]
      );
      if (patch.event)
        await this.emit(client, current.id, patch.event.type, patch.event.payload, now);
      return { outcome: 'committed', run: toRun(updated.rows[0]!), calls, checkpoint };
    });
  }

  async saveCheckpoint(input: {
    id: string;
    runId: string;
    generation: number;
    state: unknown;
    reason: string;
    now: Date;
  }): Promise<CheckpointRecord> {
    const result = await this.database.query<CheckpointRow>(
      `INSERT INTO agent_checkpoints (id, run_id, generation, state, reason, created_at)
       VALUES ($1, $2, $3, $4::jsonb, $5, $6) RETURNING *`,
      [
        input.id,
        input.runId,
        input.generation,
        JSON.stringify(input.state),
        input.reason,
        input.now
      ]
    );
    return toCheckpoint(result.rows[0]!);
  }

  async getCheckpoint(checkpointId: string): Promise<CheckpointRecord | null> {
    const result = await this.database.query<CheckpointRow>(
      'SELECT * FROM agent_checkpoints WHERE id = $1',
      [checkpointId]
    );
    return result.rows[0] ? toCheckpoint(result.rows[0]) : null;
  }

  async listCheckpoints(runId: string, limit = 50): Promise<CheckpointRecord[]> {
    const result = await this.database.query<CheckpointRow>(
      'SELECT * FROM agent_checkpoints WHERE run_id = $1 ORDER BY created_at, id LIMIT $2',
      [runId, limit]
    );
    return result.rows.map(toCheckpoint);
  }

  /** Caller holds the run lock and owns the enclosing transaction. */
  private async insertCall(
    client: PoolClient,
    run: RunRecord,
    input: CreateCallInput
  ): Promise<CallRecord> {
    const task = await client.query<{ id: string }>(
      'SELECT id FROM agent_tasks WHERE run_id = $1 ORDER BY created_at LIMIT 1',
      [input.runId]
    );
    if (!task.rows[0]) throw new Error(`Run ${input.runId} has no task`);
    const call = await client.query<CallRow>(
      `INSERT INTO agent_calls (id, run_id, task_id, kind, status, capability_id, capability_version,
           input, idempotency_key, generation, attempt_count, side_effect, deadline_at, result, error,
           created_at, updated_at)
         VALUES ($1, $2, $3, $4, $13, $5, $6, $7::jsonb, $8, $9, 0, $10, $11, NULL, $14::jsonb, $12, $12)
         RETURNING *`,
      [
        input.callId,
        input.runId,
        task.rows[0].id,
        input.kind,
        input.capabilityId,
        input.capabilityVersion,
        JSON.stringify(input.input),
        input.idempotencyKey,
        run.leaseGeneration,
        input.sideEffect,
        input.deadlineAt,
        input.now,
        input.preDispatchError ? 'failed' : 'intended',
        input.preDispatchError ? JSON.stringify(input.preDispatchError) : null
      ]
    );
    const record = toCall(call.rows[0]!);
    if (input.preDispatchError) {
      await this.emit(
        client,
        run.id,
        'call.failed',
        { callId: record.id, code: input.preDispatchError.code },
        input.now
      );
      return record;
    }
    record.approval = createCallApproval(run, record, input.approvalWaiver);
    if (record.approval) {
      await client.query('UPDATE agent_calls SET approval = $2::jsonb WHERE id = $1', [
        record.id,
        JSON.stringify(record.approval)
      ]);
      if (record.approval.status === 'pending')
        await this.emit(
          client,
          run.id,
          'call.approval_requested',
          { callId: record.id, requestDigest: record.approval.requestDigest },
          input.now
        );
    }
    await client.query(
      'INSERT INTO agent_outbox (run_id, call_id, generation, created_at) VALUES ($1, $2, $3, $4)',
      [input.runId, input.callId, run.leaseGeneration, input.now]
    );
    return record;
  }

  async createCall(input: CreateCallInput): Promise<CreateCallResult> {
    return this.transaction(async (client) => {
      const run = await this.loadRunForUpdate(client, input.runId);
      if (!run) return { outcome: 'rejected', reason: 'run-missing' } satisfies CreateCallResult;
      const runRecord = toRun(run);
      if (run.status !== 'running')
        return { outcome: 'rejected', reason: 'run-not-active' } satisfies CreateCallResult;
      if (run.barrier.active)
        return { outcome: 'rejected', reason: 'barrier-active' } satisfies CreateCallResult;
      const duplicate = await client.query(
        'SELECT 1 FROM agent_calls WHERE run_id = $1 AND idempotency_key = $2',
        [input.runId, input.idempotencyKey]
      );
      if (duplicate.rows.length)
        return { outcome: 'rejected', reason: 'duplicate' } satisfies CreateCallResult;
      if (!checkCallBudget(runRecord, input.now).ok)
        return { outcome: 'rejected', reason: 'budget' } satisfies CreateCallResult;
      const record = await this.insertCall(client, runRecord, input);
      const usage = { ...run.usage, callsCreated: run.usage.callsCreated + 1 };
      await client.query('UPDATE agent_runs SET usage = $2::jsonb, updated_at = $3 WHERE id = $1', [
        input.runId,
        JSON.stringify(usage),
        input.now
      ]);
      return { outcome: 'created', call: record } satisfies CreateCallResult;
    });
  }

  async listCalls(
    runId: string,
    statuses?: CallRecord['status'][],
    filter?: { kind: CallRecord['kind']; generation: number; round: number }
  ): Promise<CallRecord[]> {
    const values: unknown[] = [runId];
    let clause = '';
    if (statuses?.length) {
      values.push(statuses);
      clause = 'AND status = ANY($2)';
    }
    if (filter) {
      values.push(filter.kind, filter.generation, filter.round);
      const n = values.length;
      clause += ` AND kind=$${n - 2} AND generation=$${n - 1} AND input->>'round'=$${n}::text`;
    }
    const result = await this.database.query<CallRow>(
      `SELECT * FROM agent_calls WHERE run_id = $1 ${clause} ORDER BY created_at, id`,
      values
    );
    return result.rows.map(toCall);
  }

  async getWorkingIdentity(runId: string): Promise<WorkingRunIdentity | null> {
    const result = await this.database.query<{ identity: WorkingRunIdentity }>(
      `SELECT ${workingIdentitySql} AS identity FROM agent_runs r WHERE r.id=$1`,
      [runId]
    );
    return result.rows[0]?.identity ?? null;
  }

  async getWorkingQuery(runId: string) {
    const result = await this.database.query<{
      run: WorkingRunIdentity;
      prompt: string;
      inputAdoption: RunWorkingSnapshot['inputAdoption'];
      native_inputs: NativeWorkingInputFact[] | null;
    }>(
      `SELECT ${workingIdentitySql} AS run, r.input->>'prompt' AS prompt,
      ${workingAdoptionSql} AS "inputAdoption", ${nativeWorkingInputsSql} AS native_inputs
      FROM agent_runs r WHERE r.id=$1`,
      [runId]
    );
    const row = result.rows[0];
    if (!row) return null;
    return {
      run: row.run,
      prompt: row.prompt,
      inputAdoption:
        row.native_inputs === null
          ? row.inputAdoption
          : nativeWorkingInputAdoption(row.native_inputs)
    };
  }

  async getWorkingSnapshot(runId: string): Promise<RunWorkingSnapshot | null> {
    // One MVCC statement: run generation and the selected receipt metadata agree.
    // No transcript, Session history, tool arguments or large result bodies cross the wire.
    const result = await this.database.query<{
      identity: WorkingRunIdentity;
      prompt: string;
      adoption: RunWorkingSnapshot['inputAdoption'];
      working_calls: WorkingCallFact[];
      native_inputs: NativeWorkingInputFact[] | null;
    }>(
      `SELECT ${workingIdentitySql} AS identity, r.input->>'prompt' AS prompt,
        ${workingAdoptionSql} AS adoption, ${nativeWorkingInputsSql} AS native_inputs,
        CASE WHEN r.execution_kind='harness' THEN
        COALESCE((SELECT jsonb_agg(jsonb_build_object(
          'callId', c.call_id, 'tool', c.provider_or_tool, 'generation', NULL,
          'status', CASE c.dispatch_state
            WHEN 'in-flight' THEN 'running' WHEN 'refused' THEN 'refused'
            WHEN 'completed' THEN CASE c.receipt->>'outcome'
              WHEN 'succeeded' THEN 'succeeded' WHEN 'failed' THEN 'failed'
              WHEN 'cancelled' THEN 'canceled' ELSE 'unknown' END ELSE 'unknown' END,
          'recordedAt', COALESCE(c.receipt_recorded_at,c.intent_recorded_at),
          'plan', CASE WHEN c.dispatch_state='completed' AND c.receipt->>'outcome'='succeeded'
            AND c.provider_or_tool IN ('agent.plan','agent.finish')
            THEN c.receipt->'result'->'value'->'steps' ELSE NULL END
        )) FROM agent_call_correlations c WHERE c.run_id=r.id AND c.kind='tool'), '[]'::jsonb)
        ELSE COALESCE((SELECT jsonb_agg(jsonb_build_object(
          'callId', c.id, 'tool', c.capability_id, 'generation', c.generation,
          'status', CASE c.status WHEN 'intended' THEN 'pending' WHEN 'dispatched' THEN 'running' ELSE c.status END,
          'recordedAt', c.updated_at,
          'plan', CASE WHEN c.status='succeeded' AND c.capability_id IN ('agent.plan','agent.finish') THEN c.result->'steps' ELSE NULL END
        )) FROM agent_calls c WHERE c.run_id=r.id AND c.kind='tool'), '[]'::jsonb)
        END AS working_calls FROM agent_runs r WHERE r.id=$1
          AND (r.execution_kind IS NULL OR r.execution_kind IN ('legacy','harness'))`,
      [runId]
    );
    const row = result.rows[0];
    return row
      ? {
          run: row.identity,
          prompt: row.prompt,
          inputAdoption:
            row.native_inputs === null
              ? row.adoption
              : nativeWorkingInputAdoption(row.native_inputs),
          calls: row.working_calls.map((fact) => ({
            ...fact,
            recordedAt: new Date(fact.recordedAt).toISOString()
          }))
        }
      : null;
  }

  async listNativeDiscoveredTools(runId: string): Promise<string[]> {
    const { rows } = await this.database.query<{ names: unknown }>(
      `SELECT receipt #> '{result,value,loadedTools}' AS names FROM agent_call_correlations
       WHERE run_id=$1 AND kind='tool' AND provider_or_tool='tools.load'
         AND dispatch_state='completed' AND intent->>'notDispatched' IS NULL
         AND intent #>> '{executionPin,capability}'='tools.load'
         AND intent #> '{executionPin,operation}' IS NULL
         AND receipt->>'outcome'='succeeded' AND receipt->>'toolResultVersion'='native-tool-result-v1'
         AND receipt #> '{result,isError}'='false'::jsonb
         AND receipt #>> '{result,value,toolDiscovery}'='catalog-v2'
       ORDER BY receipt_recorded_at DESC, call_id`,
      [runId]
    );
    return rows.flatMap(({ names }) =>
      Array.isArray(names) ? names.filter((name): name is string => typeof name === 'string') : []
    );
  }

  async listNativeToolResults(runId: string, tools?: readonly string[]) {
    const rows = await this.database.query<{
      call_id: string;
      provider_or_tool: string;
      intent: { arguments?: Record<string, unknown> } | null;
      receipt: { result?: { value?: unknown } };
      receipt_recorded_at: Date;
    }>(
      `SELECT call_id,provider_or_tool,intent,receipt,receipt_recorded_at
        FROM agent_call_correlations WHERE run_id=$1 AND kind='tool' AND dispatch_state='completed'
          AND receipt->>'outcome'='succeeded' AND ($2::text[] IS NULL OR provider_or_tool=ANY($2::text[])) ORDER BY receipt_recorded_at DESC,call_id`,
      [runId, tools ?? null]
    );
    return rows.rows.map((row) => ({
      callId: row.call_id,
      tool: row.provider_or_tool,
      arguments: row.intent?.arguments ?? {},
      value: row.receipt.result?.value,
      recordedAt: new Date(row.receipt_recorded_at)
    }));
  }

  async readToolEvidence(runId: string, callId: string): Promise<RunToolEvidence | null> {
    // Resolve identities before transferring bodies. Only the selected successful
    // call crosses the wire, even when many earlier receipts are very large.
    const result = await this.database.query<{
      native: boolean;
      call_id: string;
      tool: string;
      input: Record<string, unknown>;
      result: Record<string, unknown> | null;
      matches: number;
    }>(
      `WITH run AS (SELECT id,execution_kind FROM agent_runs WHERE id=$1),
      candidates AS (
        SELECT c.id AS id, false AS native FROM agent_calls c JOIN run r ON r.id=c.run_id
        WHERE (r.execution_kind IS NULL OR r.execution_kind='legacy')
          AND (c.id=$2 OR (c.input->>'toolCallId'=$2 AND c.kind='tool' AND c.status='succeeded'
            AND NOT EXISTS (SELECT 1 FROM agent_calls exact WHERE exact.run_id=$1 AND exact.id=$2)))
        UNION ALL
        SELECT c.call_id AS id, true AS native FROM agent_call_correlations c JOIN run r ON r.id=c.run_id
        WHERE r.execution_kind='harness' AND (c.call_id=$2 OR (c.call_id='tool:'||$2
          AND NOT EXISTS (SELECT 1 FROM agent_call_correlations exact WHERE exact.run_id=$1 AND exact.call_id=$2)))
      ), unique_match AS (SELECT *, count(*) OVER ()::int AS matches FROM candidates)
      SELECT m.native,c.id AS call_id,c.capability_id AS tool,c.input,c.result,m.matches
        FROM unique_match m JOIN agent_calls c ON NOT m.native AND c.id=m.id AND c.run_id=$1
        WHERE m.matches=1 AND c.kind='tool' AND c.status='succeeded'
      UNION ALL
      SELECT m.native,c.call_id,c.provider_or_tool,c.intent,c.receipt,m.matches
        FROM unique_match m JOIN agent_call_correlations c ON m.native AND c.call_id=m.id AND c.run_id=$1
        WHERE m.matches=1 AND c.kind='tool' AND c.dispatch_state='completed' AND c.receipt->>'outcome'='succeeded'
      UNION ALL
      SELECT false,NULL,NULL,NULL,NULL,2 FROM unique_match WHERE matches>1 LIMIT 2`,
      [runId, callId]
    );
    if (result.rows.some((row) => row.matches > 1)) throw new Error('tool_result_ambiguous');
    const row = result.rows[0];
    if (!row) return null;
    if (!row.native)
      return legacyToolEvidence({
        id: row.call_id,
        capabilityId: row.tool,
        input: row.input,
        result: row.result
      });
    const intent = row.input as { arguments?: Record<string, unknown> } | null;
    const receipt = row.result as { result?: { value?: unknown } } | null;
    return nativeToolEvidence({
      callId: row.call_id,
      tool: row.tool,
      arguments: intent?.arguments,
      value: receipt?.result?.value
    });
  }

  async readNativeToolFailure(runId: string, callId: string): Promise<RunToolEvidence | null> {
    const result = await this.database.query<{
      call_id: string;
      provider_or_tool: string;
      intent: { arguments?: Record<string, unknown> } | null;
      receipt: {
        result?: { isError?: boolean; content?: unknown; error?: { info?: unknown } };
      } | null;
    }>(
      `SELECT c.call_id,c.provider_or_tool,c.intent,c.receipt FROM agent_call_correlations c
       JOIN agent_runs r ON r.id=c.run_id WHERE r.id=$1 AND r.execution_kind='harness'
       AND c.kind='tool' AND c.dispatch_state='completed' AND c.receipt->>'outcome'='failed'
       AND (c.call_id=$2 OR (c.call_id='tool:'||$2 AND NOT EXISTS (
         SELECT 1 FROM agent_call_correlations exact WHERE exact.run_id=$1 AND exact.call_id=$2)))`,
      [runId, callId]
    );
    if (result.rows.length !== 1) return null;
    const row = result.rows[0]!;
    const failure = row.receipt?.result;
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
    return {
      ...nativeFailureInfo(failure.error?.info),
      callId: row.call_id,
      tool: row.provider_or_tool,
      arguments:
        row.intent?.arguments === undefined
          ? null
          : { content: JSON.stringify(row.intent.arguments), encoding: 'stored-json' },
      result: {
        content: failure.content.map((block: { text: string }) => block.text).join(''),
        encoding: 'text'
      }
    };
  }

  async changeApprovalMode(input: ApprovalModeChange): Promise<ApprovalModeChangeResult> {
    return this.transaction(async (client) => {
      const row = await this.loadRunForUpdate(client, input.runId);
      const run = row ? toRun(row) : null;
      const result = checkApprovalModeChange(run, input);
      if (result.outcome === 'rejected') return result;
      if (!(await revalidateSessionRun(client, input.runId)).ok)
        return { outcome: 'rejected', reason: 'stale' };
      if (result.outcome === 'duplicate') return result;
      run!.approvalPolicy = {
        mode: result.mode,
        revision: result.revision,
        updatedAt: input.now.toISOString(),
        updatedBy: input.principal.subject.id
      };
      await client.query(
        'UPDATE agent_runs SET approval_policy=$2::jsonb, driver_version=driver_version+1, updated_at=$3 WHERE id=$1',
        [input.runId, JSON.stringify(run!.approvalPolicy), input.now]
      );
      const calls = (
        await client.query<CallRow>('SELECT * FROM agent_calls WHERE run_id=$1', [input.runId])
      ).rows.map(toCall);
      for (const call of calls) {
        if (!reconcileCallApproval(run!, call, input.now)) continue;
        await client.query(
          'UPDATE agent_calls SET approval=$2::jsonb, updated_at=$3, deadline_at=$4 WHERE id=$1',
          [
            call.id,
            JSON.stringify(call.approval),
            input.now,
            graphDeadlineAfterApproval(run!, call, input.now, calls)
          ]
        );
        await this.emit(
          client,
          run!.id,
          'call.approval_decided',
          { callId: call.id, ...call.approval },
          input.now
        );
      }
      const allowedEffects = allowedToolEffectsForMode(result.mode);
      await client.query(
        `UPDATE agent_run_tool_approvals SET status='approved', decided_at=$2, decided_by=$3
        WHERE run_id=$1 AND policy_revision IS NOT NULL AND status='pending' AND expires_at > $2
              AND COALESCE(reason,'') NOT IN ('mandatory-confirmation','delegation-required')
          AND COALESCE(policy_side_effect,'external-unknown') = ANY($4::text[])`,
        [input.runId, input.now, MODE_CHANGE_APPROVER + input.principal.subject.id, allowedEffects]
      );
      await client.query(
        `UPDATE agent_run_tool_approvals SET status='pending', decided_at=NULL, decided_by=NULL, policy_revision=$2
        WHERE run_id=$1 AND policy_revision IS NOT NULL AND status='approved'
          AND (decided_by LIKE 'policy:mode-change:%' OR decided_by LIKE 'policy:recheck:%' OR decided_by LIKE 'policy:tool-review:%') AND expires_at > $3
          AND COALESCE(policy_side_effect,'external-unknown') <> ALL($4::text[])
          AND NOT EXISTS (SELECT 1 FROM agent_call_correlations c WHERE c.run_id=$1 AND c.call_id='tool:' || agent_run_tool_approvals.call_id)`,
        [input.runId, result.revision, input.now, allowedEffects]
      );
      await this.emit(
        client,
        run!.id,
        'run.approval_mode_changed',
        { ...run!.approvalPolicy },
        input.now
      );
      return result;
    });
  }

  async decideApproval(
    input: ApprovalDecisionInput,
    persistAuthorization?: (
      client: PoolClient,
      run: RunRecord,
      call: CallRecord,
      outcome: 'decided' | 'duplicate'
    ) => Promise<void>
  ): Promise<ApprovalDecisionResult> {
    return this.transaction(async (client) => {
      const row = await this.loadRunForUpdate(client, input.runId);
      const callRow = (
        await client.query<CallRow>('SELECT * FROM agent_calls WHERE id = $1 AND run_id = $2', [
          input.callId,
          input.runId
        ])
      ).rows[0];
      const result = decideCallApproval(
        row ? toRun(row) : null,
        callRow ? toCall(callRow) : null,
        input
      );
      if ((result.outcome === 'decided' || result.outcome === 'duplicate') && persistAuthorization)
        await persistAuthorization(client, toRun(row!), toCall(callRow!), result.outcome);
      if (result.outcome === 'decided') {
        const calls = await client.query<CallRow>('SELECT * FROM agent_calls WHERE run_id=$1', [
          input.runId
        ]);
        await client.query(
          'UPDATE agent_calls SET approval = $2::jsonb, updated_at = $3, deadline_at = $4 WHERE id = $1',
          [
            input.callId,
            JSON.stringify(result.approval),
            input.now,
            graphDeadlineAfterApproval(
              toRun(row!),
              toCall(callRow!),
              input.now,
              calls.rows.map(toCall)
            )
          ]
        );
        await this.emit(
          client,
          input.runId,
          'call.approval_decided',
          { callId: input.callId, ...result.approval },
          input.now
        );
      }
      return result;
    });
  }

  async claimDispatch(input: {
    workerId: string;
    leaseTtlMs: number;
    now: Date;
    skipUnserviceable?: boolean;
    canServeRun?: (run: RunRecord) => boolean;
    recheckApproval?: (
      run: RunRecord,
      call: CallRecord
    ) => Promise<import('../domain/approval.js').ApprovalWaiver | null>;
    selectTarget?: (info: { call: CallRecord; run: RunRecord }) => {
      id: string;
      kind: 'local-trusted' | 'sandbox' | 'remote-device';
    } | null;
  }): Promise<DispatchClaim | null> {
    return this.transaction(async (client) => {
      await client.query(
        "SELECT pg_advisory_xact_lock(hashtextextended(current_schema()||':run-dispatch-fair',0))"
      );
      // Voided entries (rewound/canceled branch) are consumed and skipped so
      // they never strand later dispatchable work behind them.
      const skipped: string[] = [];
      for (let scanned = 0; scanned < 256; scanned++) {
        const claimed = await client.query<{ id: string; call_id: string; run_id: string }>(
          `SELECT o.id, o.call_id, o.run_id FROM agent_outbox o
           JOIN agent_runs r ON r.id = o.run_id
           LEFT JOIN resource_run_dispatch_fairness fair ON fair.actor=COALESCE(r.binding#>>'{principal,subject,id}',r.input#>>'{principal,subject,id}',r.tenant_id)
           WHERE keeco_owns_execution(r.execution_scope) AND o.claimed = false AND NOT (o.id::text = ANY($1::text[]))
             ${this.compositionWhere('r.', 2)}
             ${this.bridgeExclusion('r.')}
           ORDER BY fair.served_at NULLS FIRST, o.id LIMIT 1 FOR UPDATE OF r SKIP LOCKED`,
          [skipped, ...this.compositionParameters()]
        );
        const entry = claimed.rows[0];
        if (!entry) return null;
        // Lock the run before its children, matching cancel/rewind/approval.
        // Recheck the outbox after acquiring that lock: the candidate query's
        // snapshot may predate another dispatcher's commit.
        const owned = await client.query(
          'UPDATE agent_outbox SET claimed = true, claimed_by = $2, claimed_at = $3 WHERE id = $1 AND claimed = false RETURNING id',
          [entry.id, input.workerId, input.now]
        );
        if (!owned.rows.length) continue;
        const callRow = (
          await client.query<CallRow>('SELECT * FROM agent_calls WHERE id = $1 FOR UPDATE', [
            entry.call_id
          ])
        ).rows[0];
        const runRow = await this.loadRunForUpdate(client, entry.run_id);
        if (!callRow || !runRow) return null;
        if (input.canServeRun && !input.canServeRun(toRun(runRow))) {
          await client.query(
            'UPDATE agent_outbox SET claimed = false, claimed_by = NULL, claimed_at = NULL WHERE id = $1',
            [entry.id]
          );
          skipped.push(String(entry.id));
          continue;
        }
        if (
          callRow.status !== 'intended' ||
          runRow.status !== 'running' ||
          runRow.barrier.active ||
          num(callRow.generation) !== num(runRow.lease_generation)
        )
          continue;
        if (shouldRecheckCallApproval(callRow) && input.recheckApproval) {
          const currentRun = toRun(runRow),
            currentCall = toCall(callRow);
          if (
            recheckUnstartedCallApproval(
              currentRun,
              currentCall,
              await input.recheckApproval(currentRun, currentCall),
              input.now
            )
          ) {
            callRow.approval = currentCall.approval;
            await client.query(
              'UPDATE agent_calls SET approval=$2::jsonb,updated_at=$3 WHERE id=$1',
              [currentCall.id, JSON.stringify(currentCall.approval), input.now]
            );
            await this.emit(
              client,
              currentRun.id,
              currentCall.approval?.status === 'pending'
                ? 'call.approval_requested'
                : 'call.approval_decided',
              { callId: currentCall.id, ...currentCall.approval },
              input.now
            );
          }
        }
        if (
          callRow.approval?.status === 'pending' ||
          (callRow.approval && runDeadlineExceeded(toRun(runRow), input.now))
        ) {
          if (runDeadlineExceeded(toRun(runRow), input.now)) {
            const active = await client.query(
              "SELECT 1 FROM agent_attempts WHERE run_id = $1 AND status = 'in-flight' LIMIT 1",
              [entry.run_id]
            );
            if (!active.rows.length) {
              await client.query(
                "UPDATE agent_calls SET status = 'canceled', updated_at = $2 WHERE run_id = $1 AND status = 'intended'",
                [entry.run_id, input.now]
              );
              await client.query(
                "UPDATE agent_outbox SET claimed = true, claimed_by = 'approval-deadline', claimed_at = $2 WHERE run_id = $1 AND claimed = false",
                [entry.run_id, input.now]
              );
              await client.query(
                "UPDATE agent_runs SET status = 'failed', failure = $2::jsonb, updated_at = $3 WHERE id = $1",
                [
                  entry.run_id,
                  JSON.stringify({
                    code: 'budget_exhausted',
                    message:
                      'Run deadline expired while awaiting tool approval; declare a larger submission.budget.runDeadlineMs for this lane to continue longer'
                  }),
                  input.now
                ]
              );
              await this.emit(
                client,
                entry.run_id,
                'run.failed',
                { code: 'budget_exhausted' },
                input.now
              );
              continue;
            }
          }
          await client.query(
            'UPDATE agent_outbox SET claimed = false, claimed_by = NULL, claimed_at = NULL WHERE id = $1',
            [entry.id]
          );
          skipped.push(String(entry.id));
          continue;
        }
        // A PRESENT selector returning null means "no admissible target" —
        // that is 'unassigned' and the caller refuses with zero execution.
        // Only an ABSENT selector falls back to the local-trusted default.
        const selected = input.selectTarget
          ? input.selectTarget({ call: toCall(callRow), run: toRun(runRow) })
          : ({ id: 'local-trusted', kind: 'local-trusted' } as const);
        if (!selected && input.skipUnserviceable) {
          await client.query(
            'UPDATE agent_outbox SET claimed = false, claimed_by = NULL, claimed_at = NULL WHERE id = $1',
            [entry.id]
          );
          skipped.push(String(entry.id));
          continue;
        }
        const target = selected ?? null;
        await client.query(
          `INSERT INTO resource_run_dispatch_fairness(actor,served_at)
          SELECT COALESCE(binding#>>'{principal,subject,id}',input#>>'{principal,subject,id}',tenant_id),clock_timestamp()
          FROM agent_runs WHERE id=$1 ON CONFLICT(actor) DO UPDATE SET served_at=excluded.served_at`,
          [entry.run_id]
        );
        const attemptId = newEntityId();
        const leaseExpiresAt = new Date(input.now.getTime() + input.leaseTtlMs);
        const attempt = (
          await client.query<AttemptRow>(
            `INSERT INTO agent_attempts (id, call_id, run_id, generation, target_id, status,
               lease_expires_at, dispatched_at, settled_at, receipt)
             VALUES ($1, $2, $3, $4, $5, 'in-flight', $6, $7, NULL, NULL) RETURNING *`,
            [
              attemptId,
              entry.call_id,
              entry.run_id,
              num(runRow.lease_generation),
              target?.id ?? 'unassigned',
              leaseExpiresAt,
              input.now
            ]
          )
        ).rows[0]!;
        const claimedInput = claimModelInput(toCall(callRow), input.now, attemptId);
        if (claimedInput === callRow.input)
          await client.query(
            "UPDATE agent_calls SET status = 'dispatched', attempt_count = attempt_count + 1, updated_at = $2 WHERE id = $1",
            [entry.call_id, input.now]
          );
        else
          await client.query(
            "UPDATE agent_calls SET status = 'dispatched', attempt_count = attempt_count + 1, updated_at = $2, input = $3::jsonb WHERE id = $1",
            [entry.call_id, input.now, JSON.stringify(claimedInput)]
          );
        const usage = { ...runRow.usage, attemptsCreated: runRow.usage.attemptsCreated + 1 };
        await client.query(
          'UPDATE agent_runs SET usage = $2::jsonb, updated_at = $3 WHERE id = $1',
          [entry.run_id, JSON.stringify(usage), input.now]
        );
        const call = toCall({
          ...callRow,
          input: claimedInput,
          status: 'dispatched',
          attempt_count: callRow.attempt_count + 1
        });
        const run = toRun(runRow);
        const command: ExecutionCommand = {
          callId: call.id,
          attemptId,
          leaseGeneration: num(runRow.lease_generation),
          capabilityId: call.capabilityId,
          capabilityVersion: call.capabilityVersion,
          input: call.input,
          idempotencyKey: call.idempotencyKey,
          deadlineMs: modelInputDeadlineMs(call, input.now),
          authorization: {
            tenantId: run.tenantId,
            workspaceId: run.workspaceId,
            subject: `run:${run.id}`,
            grants: [call.capabilityId]
          },
          target: { id: target?.id ?? 'unassigned', kind: target?.kind ?? 'local-trusted' }
        };
        return { command, attempt: toAttempt(attempt), call, run } satisfies DispatchClaim;
      }
      return null;
    });
  }

  async transitionModelInput(input: ModelInputTransition): Promise<CallRecord | null> {
    const snapshot = structuredClone(input);
    return this.transaction(async (client) => {
      const attempt = (
        await client.query<AttemptRow>('SELECT * FROM agent_attempts WHERE id=$1 FOR UPDATE', [
          snapshot.attemptId
        ])
      ).rows[0];
      if (!attempt) return null;
      const call = (
        await client.query<CallRow>('SELECT * FROM agent_calls WHERE id=$1 FOR UPDATE', [
          attempt.call_id
        ])
      ).rows[0];
      const run = await this.loadRunForUpdate(client, attempt.run_id);
      if (!call || !run || !(await revalidateSessionRun(client, attempt.run_id)).ok) return null;
      const changed = modelInputTransition(toRun(run), toCall(call), toAttempt(attempt), snapshot);
      if (!changed) return null;
      const updated = (
        await client.query<CallRow>(
          'UPDATE agent_calls SET input=$2::jsonb,updated_at=$3 WHERE id=$1 RETURNING *',
          [call.id, JSON.stringify(changed.input), snapshot.now]
        )
      ).rows[0]!;
      await this.emit(
        client,
        run.id,
        snapshot.action.kind === 'replace'
          ? 'context.input_reassembled'
          : 'context.executor_entered',
        changed.event,
        snapshot.now
      );
      return toCall(updated);
    });
  }

  async renewDispatchLease(input: {
    attemptId: string;
    generation: number;
    leaseTtlMs: number;
    now: Date;
  }): Promise<boolean> {
    const attempt = await this.database.query<{ run_id: string }>(
      'SELECT run_id FROM agent_attempts WHERE id=$1',
      [input.attemptId]
    );
    if (!attempt.rows[0] || !(await revalidateSessionRun(this.database, attempt.rows[0].run_id)).ok)
      return false;
    const leaseExpiresAt = new Date(input.now.getTime() + input.leaseTtlMs);
    // Generation-fenced renewal: the attempt must still be in-flight on
    // the same generation, its call still dispatched, its run still running,
    // and the old lease not yet expired (an expired lease belongs to the
    // recovery scan — renewal never revives it).
    const result = await this.database.query(
      `UPDATE agent_attempts a SET lease_expires_at = $3
       FROM agent_calls c, agent_runs r
       WHERE a.id = $1 AND a.status = 'in-flight' AND a.generation = $2
         AND a.lease_expires_at > $4
         AND c.id = a.call_id AND c.status = 'dispatched'
         AND r.id = a.run_id AND r.status = 'running' AND r.lease_generation = $2`,
      [input.attemptId, input.generation, leaseExpiresAt, input.now]
    );
    return (result.rowCount ?? 0) === 1;
  }

  revalidateSessionRun(runId: string, expectedSessionId?: string) {
    return revalidateSessionRun(this.database, runId, expectedSessionId);
  }

  async releaseDispatchLease(input: {
    attemptId: string;
    generation: number;
    now: Date;
  }): Promise<boolean> {
    const result = await this.database.query(
      `UPDATE agent_attempts a SET lease_expires_at = LEAST(a.lease_expires_at, $3)
       FROM agent_calls c, agent_runs r
       WHERE a.id = $1 AND a.status = 'in-flight' AND a.generation = $2
         AND c.id = a.call_id AND c.status = 'dispatched'
         AND r.id = a.run_id AND r.lease_generation = $2`,
      [input.attemptId, input.generation, input.now]
    );
    return (result.rowCount ?? 0) === 1;
  }

  async applyReceipt(input: {
    attemptId: string;
    receipt: ExecutionReceipt;
    authorization?: { subject: string };
    now: Date;
  }): Promise<ApplyReceiptResult> {
    return this.transaction(async (client) => {
      const attemptRow = (
        await client.query<AttemptRow>('SELECT * FROM agent_attempts WHERE id = $1 FOR UPDATE', [
          input.attemptId
        ])
      ).rows[0];
      if (!attemptRow) throw new Error('Attempt not found');
      if (attemptRow.status !== 'in-flight') {
        // E01 R: an identical redelivery is a duplicate; a LATER real outcome
        // is archived as fact (event only) — receive and advance stay
        // separated, matching the memory store's semantics.
        if (input.receipt.outcome === attemptRow.status)
          return {
            result: 'duplicate',
            attempt: toAttempt(attemptRow)
          } satisfies ApplyReceiptResult;
        await this.emit(
          client,
          attemptRow.run_id,
          'attempt.late_receipt_archived',
          {
            attemptId: attemptRow.id,
            callId: attemptRow.call_id,
            settledOutcome: attemptRow.status,
            lateOutcome: input.receipt.outcome
          },
          input.now
        );
        const lateCall = (
          await client.query<CallRow>('SELECT * FROM agent_calls WHERE id = $1', [
            attemptRow.call_id
          ])
        ).rows[0]!;
        return {
          result: 'archived',
          attempt: toAttempt(attemptRow),
          reason: 'attempt-settled',
          call: toCall(lateCall)
        } satisfies ApplyReceiptResult;
      }
      const settled = (
        await client.query<AttemptRow>(
          `UPDATE agent_attempts SET status = $2, settled_at = $3, receipt = $4::jsonb WHERE id = $1 RETURNING *`,
          [input.attemptId, input.receipt.outcome, input.now, JSON.stringify(input.receipt)]
        )
      ).rows[0]!;
      const callRow = (
        await client.query<CallRow>('SELECT * FROM agent_calls WHERE id = $1 FOR UPDATE', [
          attemptRow.call_id
        ])
      ).rows[0]!;
      const runRow = await this.loadRunForUpdate(client, attemptRow.run_id);
      if (!callRow || !runRow) throw new Error('Ledger references missing records');
      if (
        num(attemptRow.generation) !== num(runRow.lease_generation) ||
        num(callRow.generation) !== num(runRow.lease_generation) ||
        callRow.status !== 'dispatched'
      ) {
        await this.emit(
          client,
          attemptRow.run_id,
          'attempt.receipt-archived',
          { attemptId: attemptRow.id, callId: callRow.id, outcome: input.receipt.outcome },
          input.now
        );
        return {
          result: 'archived',
          attempt: toAttempt(settled),
          reason: callRow.status !== 'dispatched' ? 'call-inactive' : 'stale-generation',
          call: toCall(callRow)
        } satisfies ApplyReceiptResult;
      }
      let callStatus: CallRow['status'];
      // A failed/canceled model dispatch can still own real streamed text.
      // Its failure status is retained; no failed tool output becomes usable.
      let callResult: Record<string, unknown> | null =
        callRow.kind === 'model' ? (input.receipt.output ?? null) : null;
      let callError: { code: string; message: string } | null = null;
      switch (input.receipt.outcome) {
        case 'succeeded':
          callStatus = 'succeeded';
          callResult = input.receipt.output ?? {};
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
          // E01 R: settles the call UNKNOWN — never a fabricated 'failed'.
          callStatus = 'unknown';
          callError = input.receipt.error ?? {
            code: 'external_unknown',
            message: 'No terminal evidence for the external effect'
          };
          break;
      }
      const callUpdated = (
        await client.query<CallRow>(
          `UPDATE agent_calls SET status = $2, result = $3::jsonb, error = $4::jsonb, updated_at = $5
           WHERE id = $1 RETURNING *`,
          [callRow.id, callStatus, JSON.stringify(callResult), JSON.stringify(callError), input.now]
        )
      ).rows[0]!;
      await this.emit(
        client,
        attemptRow.run_id,
        'call.settled',
        { callId: callRow.id, outcome: input.receipt.outcome },
        input.now
      );
      const inFlight = await client.query(
        "SELECT 1 FROM agent_attempts WHERE run_id = $1 AND status = 'in-flight' LIMIT 1",
        [attemptRow.run_id]
      );
      if (shouldFinalizeCancel(runRow.status, inFlight.rows.length === 0)) {
        const runUpdated = (
          await client.query<RunRow>(
            "UPDATE agent_runs SET status = 'canceled', updated_at = $2 WHERE id = $1 RETURNING *",
            [attemptRow.run_id, input.now]
          )
        ).rows[0]!;
        await this.emit(client, attemptRow.run_id, 'run.canceled', { via: 'receipt' }, input.now);
        return {
          result: 'settled',
          call: toCall(callUpdated),
          run: toRun(runUpdated),
          runFinalized: true
        };
      }
      return {
        result: 'settled',
        call: toCall(callUpdated),
        run: toRun(runRow),
        runFinalized: false
      } satisfies ApplyReceiptResult;
    });
  }

  async cancelRun(runId: string, now: Date, expectedVersion?: number): Promise<CancelResult> {
    return this.transaction(async (client) => {
      const runRow = await this.loadRunForUpdate(client, runId);
      if (!runRow) return { outcome: 'rejected', reason: 'run-missing' } satisfies CancelResult;
      if (expectedVersion !== undefined && num(runRow.driver_version) !== expectedVersion)
        return { outcome: 'rejected', reason: 'version-conflict' } satisfies CancelResult;
      if (isTerminalRun(runRow.status))
        return { outcome: 'rejected', reason: 'terminal' } satisfies CancelResult;
      // Undispatched intents are dropped outright; dispatched calls stay open so
      // their receipts can record what the executor actually did before converging.
      await client.query(
        "UPDATE agent_calls SET status = 'canceled', updated_at = $2 WHERE run_id = $1 AND status = 'intended'",
        [runId, now]
      );
      await client.query(
        `UPDATE agent_outbox o SET claimed = true, claimed_by = 'cancel', claimed_at = $2
         WHERE o.run_id = $1 AND o.claimed = false`,
        [runId, now]
      );
      const inFlight = await client.query(
        "SELECT 1 FROM agent_attempts WHERE run_id = $1 AND status = 'in-flight' LIMIT 1",
        [runId]
      );
      const alreadyCanceling = runRow.status === 'canceling';
      const target = inFlight.rows.length ? 'canceling' : 'canceled';
      if (!alreadyCanceling) assertTransition(runRow.status, 'canceling');
      if (target === 'canceled') assertTransition('canceling', 'canceled');
      const runUpdated = (
        await client.query<RunRow>(
          'UPDATE agent_runs SET status = $2, driver_version = driver_version + 1, updated_at = $3 WHERE id = $1 RETURNING *',
          [runId, target, now]
        )
      ).rows[0]!;
      if (!alreadyCanceling || target === 'canceled')
        await this.emit(
          client,
          runId,
          target === 'canceling' ? 'run.cancel_requested' : 'run.canceled',
          {},
          now
        );
      return { outcome: target, run: toRun(runUpdated) } satisfies CancelResult;
    });
  }

  async extendRunBudget(
    runId: string,
    minRunDeadlineMs: number,
    now: Date
  ): Promise<ExtendRunBudgetResult> {
    if (!Number.isFinite(minRunDeadlineMs) || minRunDeadlineMs <= 0) {
      throw new TypeError('extendRunBudget: minRunDeadlineMs must be a positive finite number');
    }
    return this.transaction(async (client) => {
      // SELECT FOR UPDATE serializes concurrent extenders/cancelers, so the
      // raise needs no CAS retry — the version bump is audit trail, same as
      // cancelRun's unconditional driver_version increment here.
      const runRow = await this.loadRunForUpdate(client, runId);
      if (!runRow)
        return { outcome: 'rejected', reason: 'run-missing' } satisfies ExtendRunBudgetResult;
      if (isTerminalRun(runRow.status))
        return { outcome: 'rejected', reason: 'terminal' } satisfies ExtendRunBudgetResult;
      const budget = runRow.budget;
      const current = budget.runDeadlineMs ?? null;
      // Monotonic ensure (twins identical): unbounded stays unbounded, a larger
      // enforced value stays, only a raise writes — and it mutates the ENFORCED
      // budget column, never input (submit idempotency digest untouched).
      if (current === null || current >= minRunDeadlineMs) {
        return { outcome: 'extended', runDeadlineMs: current } satisfies ExtendRunBudgetResult;
      }
      const next = { ...budget, runDeadlineMs: minRunDeadlineMs };
      await client.query(
        'UPDATE agent_runs SET budget = $2::jsonb, driver_version = driver_version + 1, updated_at = $3 WHERE id = $1',
        [runId, JSON.stringify(next), now]
      );
      await this.emit(
        client,
        runId,
        'run.budget_extended',
        { from: current, to: minRunDeadlineMs },
        now
      );
      return {
        outcome: 'extended',
        runDeadlineMs: minRunDeadlineMs
      } satisfies ExtendRunBudgetResult;
    });
  }

  async refuseQueuedRun(
    runId: string,
    now: Date,
    failure: { code: RunFailureCode; message: string }
  ): Promise<{ refused: boolean }> {
    return this.transaction(async (client) => {
      const runRow = await this.loadRunForUpdate(client, runId);
      if (!runRow || runRow.status !== 'pending') return { refused: false };
      assertTransition('pending', 'failed');
      await client.query(
        'UPDATE agent_runs SET status = $2, failure = $3::jsonb, driver_version = driver_version + 1, updated_at = $4 WHERE id = $1',
        [runId, 'failed', JSON.stringify(failure), now]
      );
      await this.emit(client, runId, 'run.refused', { code: failure.code }, now);
      return { refused: true };
    });
  }

  async rewindRun(runId: string, checkpointId: string, now: Date): Promise<RewindResult> {
    return this.transaction(async (client) => {
      const runRow = await this.loadRunForUpdate(client, runId);
      if (!runRow) return { outcome: 'rejected', reason: 'run-missing' } satisfies RewindResult;
      if (isTerminalRun(runRow.status))
        return { outcome: 'rejected', reason: 'terminal' } satisfies RewindResult;
      if (runRow.barrier.active)
        return { outcome: 'rejected', reason: 'barrier-active' } satisfies RewindResult;
      const checkpointRow = (
        await client.query<CheckpointRow>('SELECT * FROM agent_checkpoints WHERE id = $1', [
          checkpointId
        ])
      ).rows[0];
      if (!checkpointRow)
        return { outcome: 'rejected', reason: 'checkpoint-missing' } satisfies RewindResult;
      if (checkpointRow.run_id !== runId)
        return { outcome: 'rejected', reason: 'checkpoint-foreign' } satisfies RewindResult;
      const nextGeneration = num(runRow.lease_generation) + 1;
      // Old in-flight attempts stay open: their late receipts must be archived
      // as facts, not silently discarded as duplicates.
      await client.query(
        `UPDATE agent_calls SET status = 'canceled', updated_at = $2
         WHERE run_id = $1 AND status IN ('intended', 'dispatched')`,
        [runId, now]
      );
      await client.query(
        `UPDATE agent_outbox SET claimed = true, claimed_by = 'rewind', claimed_at = $2
         WHERE run_id = $1 AND claimed = false`,
        [runId, now]
      );
      const runUpdated = (
        await client.query<RunRow>(
          `UPDATE agent_runs SET lease_generation = $2, driver_state = $3::jsonb, driver_version = driver_version + 1,
             barrier = $4::jsonb, updated_at = $5 WHERE id = $1 RETURNING *`,
          [
            runId,
            nextGeneration,
            JSON.stringify(checkpointRow.state),
            JSON.stringify({ active: false, reason: 'rewound', targetCheckpointId: checkpointId }),
            now
          ]
        )
      ).rows[0]!;
      await this.emit(
        client,
        runId,
        'run.rewound',
        { checkpointId, generation: nextGeneration },
        now
      );
      return {
        outcome: 'rewound',
        run: toRun(runUpdated),
        checkpoint: toCheckpoint(checkpointRow)
      } satisfies RewindResult;
    });
  }

  async listActiveRunIds(limit: number): Promise<string[]> {
    await this.assertReadyCompositionOwner(this.database, false, true);
    const result = await this.database.query<{ id: string }>(
      `SELECT id FROM agent_runs WHERE keeco_owns_execution(execution_scope) AND status IN ('pending', 'running', 'canceling')
         ${this.compositionWhere('', 2)}
         ${this.bridgeExclusion('')}
       ORDER BY created_at, id LIMIT $1`,
      [limit, ...this.compositionParameters()]
    );
    return result.rows.map((row) => row.id);
  }

  async recoverExpired(input: {
    now: Date;
    limit: number;
    canServeRun?: (run: RunRecord) => boolean;
    recheckApproval?: (
      run: RunRecord,
      call: CallRecord
    ) => Promise<import('../domain/approval.js').ApprovalWaiver | null>;
  }): Promise<RecoveryAction[]> {
    await this.assertReadyCompositionOwner(this.database, false, true);
    const candidates = await this.database.query<{ id: string; run_id: string }>(
      `SELECT a.id, a.run_id FROM agent_attempts a
       JOIN agent_runs r ON r.id = a.run_id
       WHERE keeco_owns_execution(r.execution_scope) AND a.status = 'in-flight' AND a.lease_expires_at <= $1
         ${this.compositionWhere('r.', 3)}
         ${this.bridgeExclusion('r.')}
       ORDER BY a.dispatched_at LIMIT $2`,
      [input.now, input.limit, ...this.compositionParameters()]
    );
    const actions: RecoveryAction[] = [];
    for (const candidate of candidates.rows) {
      const action = await this.transaction(async (client): Promise<RecoveryAction> => {
        const attemptRow = (
          await client.query<AttemptRow>('SELECT * FROM agent_attempts WHERE id = $1 FOR UPDATE', [
            candidate.id
          ])
        ).rows[0];
        if (
          !attemptRow ||
          attemptRow.status !== 'in-flight' ||
          attemptRow.lease_expires_at > input.now
        )
          return { action: 'skipped', runId: candidate.run_id };
        const callRow = (
          await client.query<CallRow>('SELECT * FROM agent_calls WHERE id = $1 FOR UPDATE', [
            attemptRow.call_id
          ])
        ).rows[0]!;
        const runRow = await this.loadRunForUpdate(client, attemptRow.run_id);
        if (!runRow) throw new Error('Ledger references missing run');
        if (input.canServeRun && !input.canServeRun(toRun(runRow)))
          return { action: 'skipped', runId: attemptRow.run_id };
        await client.query(
          "UPDATE agent_attempts SET status = 'stale', settled_at = $2 WHERE id = $1",
          [attemptRow.id, input.now]
        );
        const runRecord = toRun(runRow);
        if (callRow.status !== 'dispatched') {
          const inFlight = await client.query(
            "SELECT 1 FROM agent_attempts WHERE run_id = $1 AND status = 'in-flight' LIMIT 1",
            [attemptRow.run_id]
          );
          if (shouldFinalizeCancel(runRow.status, inFlight.rows.length === 0)) {
            await client.query(
              "UPDATE agent_runs SET status = 'canceled', updated_at = $2 WHERE id = $1",
              [attemptRow.run_id, input.now]
            );
            await this.emit(
              client,
              attemptRow.run_id,
              'run.canceled',
              { via: 'lease-expiry' },
              input.now
            );
          }
          return { action: 'skipped', runId: attemptRow.run_id };
        }
        // A durable rejection proves this attempt could not cross admission.
        if (callRow.approval?.status === 'rejected') {
          const error = { code: 'tool_approval_rejected', message: 'Tool call was rejected' };
          await client.query(
            'UPDATE agent_calls SET status = $4, error = $2::jsonb, updated_at = $3 WHERE id = $1',
            [
              callRow.id,
              JSON.stringify(error),
              input.now,
              runRow.status === 'canceling' ? 'canceled' : 'failed'
            ]
          );
          await this.emit(
            client,
            attemptRow.run_id,
            'call.failed',
            { callId: callRow.id, code: error.code },
            input.now
          );
          if (runRow.status === 'canceling') {
            const active = await client.query(
              "SELECT 1 FROM agent_attempts WHERE run_id = $1 AND status = 'in-flight' LIMIT 1",
              [attemptRow.run_id]
            );
            if (!active.rows.length) {
              await client.query(
                "UPDATE agent_runs SET status = 'canceled', updated_at = $2 WHERE id = $1",
                [attemptRow.run_id, input.now]
              );
              await this.emit(
                client,
                attemptRow.run_id,
                'run.canceled',
                { via: 'rejected-approval-recovery' },
                input.now
              );
              return { action: 'run-canceled', runId: attemptRow.run_id };
            }
          }
          return {
            action: 'call-failed',
            runId: attemptRow.run_id,
            callId: callRow.id,
            code: error.code
          };
        }
        const deadlineExceeded = runDeadlineExceeded(runRecord, input.now);
        const decision =
          deadlineExceeded && callRow.side_effect === 'none'
            ? 'fail-run'
            : callRow.side_effect === 'external-unknown'
              ? 'unknown'
              : 'retry';
        if (decision === 'unknown') {
          await client.query(
            "UPDATE agent_calls SET status = 'unknown', updated_at = $2 WHERE id = $1",
            [callRow.id, input.now]
          );
          await this.emit(
            client,
            attemptRow.run_id,
            'call.side-effect-unknown',
            { callId: callRow.id },
            input.now
          );
          if (
            runRow.status === 'running' &&
            (runRow.driver_state as { version?: string } | null)?.version === GRAPH_DRIVER_VERSION
          )
            return {
              action: 'call-failed',
              runId: attemptRow.run_id,
              callId: callRow.id,
              code: 'unknown_side_effect'
            };
          assertTransition(runRow.status, 'failed');
          const failure = {
            code: 'unknown_side_effect' as RunFailureCode,
            message: `Call ${callRow.id} expired with unknown external side effect`
          };
          await client.query(
            'UPDATE agent_runs SET status = $2, failure = $3::jsonb, updated_at = $4 WHERE id = $1',
            [attemptRow.run_id, 'failed', JSON.stringify(failure), input.now]
          );
          await this.emit(
            client,
            attemptRow.run_id,
            'run.failed',
            { code: failure.code },
            input.now
          );
          return { action: 'run-failed', runId: attemptRow.run_id, ...failure };
        }
        if (runRow.status === 'canceling') {
          // A canceling run never re-queues work: the expired attempt's call
          // converges to canceled once nothing is in flight (unknown external
          // effects already failed the run above instead).
          await client.query(
            "UPDATE agent_calls SET status = 'canceled', updated_at = $2 WHERE id = $1",
            [callRow.id, input.now]
          );
          const inFlight = await client.query(
            "SELECT 1 FROM agent_attempts WHERE run_id = $1 AND status = 'in-flight' LIMIT 1",
            [attemptRow.run_id]
          );
          if (inFlight.rows.length === 0) {
            await client.query(
              "UPDATE agent_runs SET status = 'canceled', updated_at = $2 WHERE id = $1",
              [attemptRow.run_id, input.now]
            );
            await this.emit(
              client,
              attemptRow.run_id,
              'run.canceled',
              { via: 'lease-expiry' },
              input.now
            );
            return { action: 'run-canceled', runId: attemptRow.run_id };
          }
          return { action: 'skipped', runId: attemptRow.run_id };
        }
        if (decision === 'fail-run') {
          await client.query(
            "UPDATE agent_calls SET status = 'failed', error = $3::jsonb, updated_at = $2 WHERE id = $1",
            [
              callRow.id,
              input.now,
              JSON.stringify({ code: 'deadline_exceeded', message: 'Run deadline exceeded' })
            ]
          );
          assertTransition(runRow.status, 'failed');
          const failure = {
            code: 'budget_exhausted' as RunFailureCode,
            message:
              'Run deadline exceeded; declare a larger submission.budget.runDeadlineMs for this lane to continue longer'
          };
          await client.query(
            'UPDATE agent_runs SET status = $2, failure = $3::jsonb, updated_at = $4 WHERE id = $1',
            [attemptRow.run_id, 'failed', JSON.stringify(failure), input.now]
          );
          await this.emit(
            client,
            attemptRow.run_id,
            'run.failed',
            { code: failure.code },
            input.now
          );
          return { action: 'run-failed', runId: attemptRow.run_id, ...failure };
        }
        if (!checkAttemptBudget(runRecord, toCall(callRow), input.now).ok) {
          await client.query(
            "UPDATE agent_calls SET status = 'failed', error = $3::jsonb, updated_at = $2 WHERE id = $1",
            [
              callRow.id,
              input.now,
              JSON.stringify({ code: 'attempt_budget', message: 'Attempt budget exhausted' })
            ]
          );
          await this.emit(
            client,
            attemptRow.run_id,
            'call.settled',
            { callId: callRow.id, outcome: 'failed' },
            input.now
          );
          return {
            action: 'call-failed',
            runId: attemptRow.run_id,
            callId: callRow.id,
            code: 'attempt_budget'
          };
        }
        await client.query(
          "UPDATE agent_calls SET status = 'intended', updated_at = $2 WHERE id = $1",
          [callRow.id, input.now]
        );
        await client.query(
          'INSERT INTO agent_outbox (run_id, call_id, generation, created_at) VALUES ($1, $2, $3, $4)',
          [attemptRow.run_id, callRow.id, num(runRow.lease_generation), input.now]
        );
        await this.emit(
          client,
          attemptRow.run_id,
          'call.re-dispatched',
          { callId: callRow.id },
          input.now
        );
        return { action: 're-dispatched', runId: attemptRow.run_id, callId: callRow.id };
      });
      actions.push(action);
    }
    return actions;
  }

  async appendEvent(
    runId: string,
    event: { type: string; payload: Record<string, unknown> },
    now: Date
  ): Promise<RunEventRow> {
    return this.transaction(async (client) => {
      await this.loadRunForUpdate(client, runId);
      return this.emit(client, runId, event.type, event.payload, now);
    });
  }

  async listEvents(runId: string, afterSequence: number, limit: number): Promise<EventsPage> {
    const result = await this.database.query<EventRow>(
      'SELECT * FROM agent_run_events WHERE run_id = $1 AND event_seq > $2 ORDER BY event_seq LIMIT $3',
      [runId, afterSequence, limit]
    );
    const headResult = await this.database.query<{ head: string | null }>(
      'SELECT MAX(event_seq) AS head FROM agent_run_events WHERE run_id = $1',
      [runId]
    );
    const head = num(headResult.rows[0]?.head ?? 0);
    const events = result.rows.map(toEvent);
    return {
      events,
      cursor: events.length ? events[events.length - 1]!.eventSeq : afterSequence,
      head,
      gap: false,
      snapshotRequired: afterSequence > head
    };
  }
}

function shouldFinalizeCancel(status: string, noInFlight: boolean): boolean {
  return status === 'canceling' && noInFlight;
}
