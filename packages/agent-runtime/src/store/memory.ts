import {
  compatiblePin,
  connectionPinScope,
  legacyConnectionPin,
  type RunConnectionScope,
  type RunConnectionPin,
  runConnectionAdmission,
  type BindRunConnectionInput,
  type RunConnectionSelection
} from '../run-connection-binding.js';
import {
  modelInputTransition,
  claimModelInput,
  modelInputDeadlineMs,
  type ModelInputTransition
} from '../model-input-recovery.js';
import {
  legacyWorkingCall,
  workingRunIdentity,
  workingInputAdoption,
  type RunWorkingSnapshot
} from '../task-working-state.js';
import { GRAPH_DRIVER_VERSION } from '../graph/driver-state.js';
import { graphDeadlineAfterApproval } from '../graph/deadline.js';
import { legacyToolEvidence } from '../tool-evidence.js';
import { runHistorySource } from '../context-evidence.js';
import type { ExecutionCommand, ExecutionReceipt } from '@keeco/contracts';
import { newEntityId } from '@keeco/ids';
import {
  checkAttemptBudget,
  checkCallBudget,
  planChildBudget,
  runDeadlineExceeded
} from '../domain/state.js';
import type {
  AttemptRecord,
  CallRecord,
  CheckpointRecord,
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
  ListRunsOptions,
  RecoveryAction,
  RewindResult,
  RunEventRow,
  RunScope,
  RunStore,
  SubmitOutcome,
  SubmitRunInput
} from './port.js';
import {
  approvalFromVerdict,
  decideCallApproval,
  checkApprovalModeChange,
  recheckUnstartedCallApproval,
  shouldRecheckCallApproval,
  type ApprovalModeChange,
  type ApprovalModeChangeResult,
  type ApprovalDecisionInput,
  type ApprovalDecisionResult
} from '../domain/approval.js';
import {
  assertTransition,
  driverCommitBudgetExceeded,
  driverCommitRefusal,
  SessionRunAdmissionError
} from './port.js';

interface OutboxRow {
  id: number;
  runId: string;
  callId: string;
  generation: number;
  claimed: boolean;
  claimedBy: string | null;
  claimedAt: Date | null;
  createdAt: Date;
}

const clone = <T>(value: T): T => structuredClone(value);

/**
 * In-memory RunStore for tests and local runs without PostgreSQL. Implements
 * the exact same transactional contract as the PostgreSQL store; the shared
 * contract test suite runs against both. Not a durable authority — never use
 * it as a multi-replica shared source of truth.
 */
export class InMemoryRunStore implements RunStore {
  async reserveChildBudget(
    tenantId: string,
    parentRunId: string,
    delegationId: string,
    requested: RunRecord['budget'],
    now: Date
  ): Promise<import('../domain/state.js').ChildBudgetReservation | null> {
    return this.transaction(() => {
      const parent = this.runs.get(parentRunId);
      if (!parent || parent.tenantId !== tenantId) return null;
      const previous = Object.hasOwn(parent.usage.childBudgets ?? {}, delegationId)
        ? parent.usage.childBudgets![delegationId]
        : undefined;
      if (previous) return structuredClone(previous);
      const reservation = planChildBudget(parent, requested, now);
      if (!reservation) return null;
      const usage = {
        ...parent.usage,
        childCallsReserved: (parent.usage.childCallsReserved ?? 0) + reservation.budget.maxCalls!,
        childBudgets: { ...parent.usage.childBudgets, [delegationId]: reservation }
      };
      parent.usage = usage;
      return structuredClone(reservation);
    });
  }
  private runs = new Map<string, RunRecord>();
  private tasks = new Map<string, TaskRecord>();
  private calls = new Map<string, CallRecord>();
  private attempts = new Map<string, AttemptRecord>();
  private checkpoints = new Map<string, CheckpointRecord>();
  private events = new Map<string, RunEventRow[]>();
  private outbox: OutboxRow[] = [];
  private nextOutboxId = 1;
  private queue: Promise<unknown> = Promise.resolve();

  /** Serializes operations the way one SQL transaction per call would. */
  private transaction<T>(work: () => Promise<T> | T): Promise<T> {
    const run = this.queue.then(() => work());
    this.queue = run.catch(() => undefined);
    return run;
  }

  private emit(
    runId: string,
    type: string,
    payload: Record<string, unknown>,
    now: Date
  ): RunEventRow {
    const existing = this.events.get(runId) ?? [];
    const row: RunEventRow = {
      runId,
      eventSeq: existing.length ? existing[existing.length - 1]!.eventSeq + 1 : 1,
      eventId: `${runId}:${existing.length + 1}`,
      type,
      occurredAt: now,
      payload: clone(payload)
    };
    existing.push(row);
    this.events.set(runId, existing);
    return row;
  }

  async submitRun(input: SubmitRunInput): Promise<SubmitOutcome> {
    // Product Session requires the shared durable transaction. This standalone
    // store has no Session authority and must not report a fictitious binding.
    if (input.sessionAdmission) throw new SessionRunAdmissionError('session_input_unavailable');
    return this.transaction(() => {
      for (const run of this.runs.values()) {
        if (
          run.tenantId === input.tenantId &&
          run.workspaceId === input.workspaceId &&
          run.idempotencyKey === input.idempotencyKey
        ) {
          return {
            outcome: run.idempotencyDigest === input.idempotencyDigest ? 'duplicate' : 'conflict',
            run: clone(run)
          } as SubmitOutcome;
        }
      }
      const now = input.now;
      const run: RunRecord = {
        id: input.runId,
        tenantId: input.tenantId,
        workspaceId: input.workspaceId,
        idempotencyKey: input.idempotencyKey,
        idempotencyDigest: input.idempotencyDigest,
        binding: input.binding === null ? null : clone(input.binding),
        // F02.1: sealed at submission, same identity rule as the PG store —
        // a duplicate returns the original row's kind because it reads this.
        executionKind: input.executionKind ?? 'legacy',
        authority: input.authority,
        status: 'pending',
        input: {
          ...(input.materialProvenance
            ? { materialProvenance: structuredClone(input.materialProvenance) }
            : {}),
          ...(input.materialParts?.length
            ? { materialParts: structuredClone(input.materialParts) }
            : {}),
          ...(input.sessionContext
            ? { sessionContext: structuredClone(input.sessionContext) }
            : {}),
          ...(input.context ? { context: clone(input.context) } : {}),
          prompt: input.prompt,
          tools: [...input.tools],
          principal: input.principal === null ? null : clone(input.principal),
          history: input.history === null ? null : clone(input.history),
          ...(input.approvalMode ? { approvalMode: input.approvalMode } : {})
        },
        output: null,
        failure: null,
        budget: { ...input.budget },
        usage: { callsCreated: 0, attemptsCreated: 0 },
        leaseGeneration: 1,
        barrier: { active: false, reason: null, targetCheckpointId: null },
        driverState: input.toolSession
          ? { version: 'authoring-tools/v1', ...input.toolSession }
          : null,
        driverVersion: 0,
        createdAt: now,
        updatedAt: now
      };
      this.runs.set(run.id, run);
      this.tasks.set(input.taskId, {
        id: input.taskId,
        runId: run.id,
        status: 'pending',
        checkpointId: null,
        createdAt: now,
        updatedAt: now
      });
      this.connectionProtocolRuns.add(run.id);
      this.emit(run.id, 'run.created', { prompt: input.prompt }, now);
      return { outcome: 'created', run: clone(run) } satisfies SubmitOutcome;
    });
  }

  async getHistorySource(runId: string) {
    const run = this.runs.get(runId);
    return run ? runHistorySource(run) : null;
  }

  // This store owns only the legacy in-memory Call/Attempt ledger. Native
  // execution requires a store with the durable correlation/mapping protocol.
  async listSessionConnectionRequestRunIds(
    _scope: RunScope & { sessionId: string; userId: string }
  ): Promise<string[]> {
    return [];
  }

  async listConnectionRequests(
    _runId: string
  ): Promise<import('../connection-request.js').RunConnectionRequestRecord[]> {
    return [];
  }

  async recordConnectionRequest(
    _input: import('../connection-request.js').RecordConnectionRequestInput
  ): Promise<import('../connection-request.js').RunConnectionRequestRecord | null> {
    // This store has no native writer/correlation authority.
    return null;
  }
  async respondConnectionRequest(
    _input: import('../connection-request.js').RespondConnectionRequestInput
  ): Promise<import('../connection-request.js').RunConnectionRequestRecord | null> {
    return null;
  }

  async readPreparedConnectionRequest(
    _reference: import('@keeco/contracts').NativeToolPreparationReference
  ): Promise<import('../connection-request.js').PreparedConnectionRequestObservation | null> {
    return null;
  }
  async readNativeConnectionChoice(
    _reference: import('@keeco/contracts').NativeToolDispatchReference
  ): Promise<import('../connection-request.js').NativeConnectionChoice | null> {
    return null;
  }

  async readNativeToolDispatch(
    _reference: import('@keeco/contracts').NativeToolDispatchReference
  ): Promise<import('../native-tool-dispatch.js').NativeToolDispatchSnapshot | null> {
    return null;
  }

  async isDispatchCurrent(input: {
    runId: string;
    callId: string;
    attemptId: string;
    generation: number;
    bindingDigest: string;
  }): Promise<boolean> {
    const run = this.runs.get(input.runId);
    const call = this.calls.get(input.callId);
    const attempt = this.attempts.get(input.attemptId);
    const now = Date.now();
    return Boolean(
      run &&
      run.status === 'running' &&
      !run.barrier.active &&
      run.leaseGeneration === input.generation &&
      run.binding?.closureDigest === input.bindingDigest &&
      call &&
      call.runId === run.id &&
      call.status === 'dispatched' &&
      call.generation === input.generation &&
      (!call.deadlineAt || call.deadlineAt.getTime() > now) &&
      attempt &&
      attempt.runId === run.id &&
      attempt.callId === call.id &&
      attempt.generation === input.generation &&
      attempt.status === 'in-flight' &&
      attempt.leaseExpiresAt.getTime() > now
    );
  }

  private readonly connectionProtocolRuns = new Set<string>();
  private readonly accountPins = new Map<string, RunConnectionPin>();
  async pinPreparedConnection(): Promise<boolean> {
    return false;
  }
  private connectionPin(runId: string, connectorId: string, scope: RunConnectionScope) {
    const { key, aliases, sealed, bindingDigest } = connectionPinScope(
      this.runs.get(runId)!,
      connectorId,
      scope
    );
    let pin = this.accountPins.get(key) ?? null;
    if (sealed) pin = legacyConnectionPin(pin, sealed.selection);
    for (const id of aliases) {
      const previous = this.runConnections.get(JSON.stringify([runId, id]));
      if (previous?.bindingDigest === bindingDigest)
        pin = legacyConnectionPin(pin, previous.selection);
    }
    return { key, pin };
  }
  async getRunConnectionPin(runId: string, connectorId: string, scope: RunConnectionScope) {
    return clone(this.connectionPin(runId, connectorId, scope).pin);
  }
  private readonly runConnections = new Map<
    string,
    { bindingDigest: string; selection: RunConnectionSelection }
  >();
  async getRunConnection(
    runId: string,
    connectorId: string
  ): Promise<RunConnectionSelection | null> {
    const pin = this.runConnections.get(JSON.stringify([runId, connectorId]));
    return pin && pin.bindingDigest === this.runs.get(runId)?.binding?.closureDigest
      ? clone(pin.selection)
      : null;
  }
  async bindRunConnection(input: BindRunConnectionInput): Promise<RunConnectionSelection | null> {
    return this.transaction(() => {
      if (
        !runConnectionAdmission(
          input,
          this.runs.get(input.runId),
          this.calls.get(input.callId),
          this.attempts.get(input.attemptId),
          Date.now()
        )
      )
        return null;
      const key = JSON.stringify([input.runId, input.connectorId]);
      if (!this.connectionProtocolRuns.has(input.runId) && !this.runConnections.has(key))
        return null;
      const pin = this.runConnections.get(key);
      if (pin && pin.bindingDigest !== input.bindingDigest) return null;
      if (input.account) {
        const { key, pin } = this.connectionPin(
          input.runId,
          input.connectorId,
          input.account.scope
        );
        if (
          input.selection.kind !== 'local' ||
          !input.account.subject ||
          !compatiblePin(pin, input.selection, input.account.subject)
        )
          return null;
        this.accountPins.set(key, {
          selection: clone(input.selection),
          subject: input.account.subject
        });
      }
      const selected = pin ?? {
        bindingDigest: input.bindingDigest,
        selection: clone(input.selection)
      };
      this.runConnections.set(key, selected);
      return clone(selected.selection);
    });
  }

  async getAttempt(attemptId: string): Promise<AttemptRecord | null> {
    const attempt = this.attempts.get(attemptId);
    return attempt ? clone(attempt) : null;
  }

  async getRun(runId: string): Promise<RunRecord | null> {
    const run = this.runs.get(runId);
    return run ? clone(run) : null;
  }

  async getWorkingSnapshot(runId: string): Promise<RunWorkingSnapshot | null> {
    return this.transaction(() => {
      const run = this.runs.get(runId);
      if (!run || (run.executionKind != null && run.executionKind !== 'legacy')) return null;
      return {
        run: workingRunIdentity(run),
        prompt: run.input.prompt,
        inputAdoption: workingInputAdoption(run.driverState),
        calls: [...this.calls.values()]
          .filter((call) => call.runId === runId && call.kind === 'tool')
          .map(legacyWorkingCall)
      };
    });
  }

  async getWorkingIdentity(runId: string) {
    const run = this.runs.get(runId);
    return run ? workingRunIdentity(run) : null;
  }

  async readToolEvidence(runId: string, callId: string) {
    const run = this.runs.get(runId);
    if (!run || (run.executionKind != null && run.executionKind !== 'legacy')) return null;
    const eligible = (call: CallRecord) =>
      call.runId === runId && call.kind === 'tool' && call.status === 'succeeded';
    const exact = this.calls.get(callId);
    // An existing exact identity cannot be bypassed through an alias.
    if (exact?.runId === runId) return eligible(exact) ? legacyToolEvidence(exact) : null;
    const matches = [...this.calls.values()].filter(
      (call) => eligible(call) && call.input['toolCallId'] === callId
    );
    if (matches.length > 1) throw new Error('tool_result_ambiguous');
    return matches[0] ? legacyToolEvidence(matches[0]) : null;
  }

  async getWorkingQuery(runId: string) {
    const run = this.runs.get(runId);
    return run
      ? {
          run: workingRunIdentity(run),
          prompt: run.input.prompt,
          inputAdoption: workingInputAdoption(run.driverState)
        }
      : null;
  }

  /**
   * Session-permission revalidation mirror of the PG store. A no-database
   * node hosts no Session membership/delegation tables, so a run carrying a
   * sessionContext cannot be re-verified — fail closed, never an implicit
   * allow (Session permission is not a model grant).
   */
  revalidateSessionRun(
    runId: string,
    expectedSessionId?: string
  ): Promise<{ ok: true } | { ok: false; reason: string; message: string }> {
    const run = this.runs.get(runId);
    if (!run) {
      return Promise.resolve({
        ok: false,
        reason: 'run_missing',
        message: '会话执行授权已失效，已停止继续派发。'
      });
    }
    if (!run.input.sessionContext && expectedSessionId === undefined)
      return Promise.resolve({ ok: true } as const);
    return Promise.resolve({
      ok: false,
      reason: 'session_authorization_unavailable',
      message: '会话执行授权已失效，已停止继续派发。'
    });
  }

  async getRunByIdempotency(scope: RunScope, idempotencyKey: string): Promise<RunRecord | null> {
    for (const run of this.runs.values()) {
      if (
        run.tenantId === scope.tenantId &&
        run.workspaceId === scope.workspaceId &&
        run.idempotencyKey === idempotencyKey
      )
        return clone(run);
    }
    return null;
  }

  async listRuns(scope: RunScope, options: ListRunsOptions): Promise<RunRecord[]> {
    const direction = options.newestFirst ? -1 : 1;
    const compare = (run: RunRecord, time: Date, id: string) =>
      direction * (run.createdAt.getTime() - time.getTime() || run.id.localeCompare(id));
    return [...this.runs.values()]
      .filter((run) => run.tenantId === scope.tenantId && run.workspaceId === scope.workspaceId)
      .filter((run) => !options.status || run.status === options.status)
      .filter(
        (run) =>
          !options.ownerId ||
          (run.input.principal?.subject.kind === 'user' &&
            run.input.principal.subject.id === options.ownerId)
      )
      .filter(
        (run) =>
          !options.afterCreatedAt ||
          !options.afterRunId ||
          compare(run, options.afterCreatedAt, options.afterRunId) > 0
      )
      .sort((a, b) => compare(a, b.createdAt, b.id))
      .slice(0, options.limit)
      .map(clone);
  }

  async countActiveDebugRuns(scope: RunScope, ownerId: string): Promise<number> {
    // T8: mirrors the PG count — live debug runs owned by one user subject.
    return [...this.runs.values()].filter(
      (run) =>
        run.tenantId === scope.tenantId &&
        run.workspaceId === scope.workspaceId &&
        !!run.binding?.agentDebug &&
        ['pending', 'running', 'canceling'].includes(run.status) &&
        run.input.principal?.subject.kind === 'user' &&
        run.input.principal.subject.id === ownerId
    ).length;
  }

  async countActiveRunsBySession(tenantId: string, sessionId: string): Promise<number> {
    // Exit facts: live runs bound to one session, tenant-scoped.
    return [...this.runs.values()].filter(
      (run) =>
        run.tenantId === tenantId &&
        run.sessionId === sessionId &&
        ['pending', 'running', 'canceling'].includes(run.status)
    ).length;
  }

  async getTask(taskId: string): Promise<TaskRecord | null> {
    const task = this.tasks.get(taskId);
    return task ? clone(task) : null;
  }

  async advanceDriver(
    runId: string,
    expectedVersion: number,
    patch: DriverPatch,
    now: Date
  ): Promise<RunRecord | null> {
    return this.transaction(() => {
      const run = this.runs.get(runId);
      if (!run || run.driverVersion !== expectedVersion) return null;
      if (patch.status && patch.status !== run.status) {
        assertTransition(run.status, patch.status);
        run.status = patch.status;
      }
      if (patch.driverState !== undefined) run.driverState = clone(patch.driverState);
      if (patch.output !== undefined) run.output = patch.output;
      if (patch.failure !== undefined) run.failure = patch.failure ? { ...patch.failure } : null;
      if (patch.barrier) run.barrier = { ...patch.barrier };
      run.driverVersion += 1;
      run.updatedAt = now;
      if (patch.event) this.emit(runId, patch.event.type, patch.event.payload, now);
      return clone(run);
    });
  }

  async commitDriver(command: CommitDriverInput): Promise<CommitDriverResult> {
    const input = clone(command);
    return this.transaction(() => {
      const stored = this.runs.get(input.runId) ?? null;
      const refusal = driverCommitRefusal(stored, input);
      if (refusal) return { outcome: 'rejected', reason: refusal };
      const run = clone(stored!);
      const keys = new Set(input.calls.map((call) => call.idempotencyKey));
      if (
        input.calls.some((call) => this.calls.has(call.callId)) ||
        [...this.calls.values()].some(
          (call) => call.runId === run.id && keys.has(call.idempotencyKey)
        )
      )
        return { outcome: 'rejected', reason: 'duplicate' };
      if (driverCommitBudgetExceeded(run, input)) return { outcome: 'rejected', reason: 'budget' };
      if (input.checkpoint && this.checkpoints.has(input.checkpoint.id))
        throw new Error(`Checkpoint ${input.checkpoint.id} already exists`);
      const { patch, now } = input;
      if (patch.status) run.status = patch.status;
      if (patch.driverState !== undefined) run.driverState = patch.driverState;
      if (patch.output !== undefined) run.output = patch.output;
      if (patch.failure !== undefined) run.failure = patch.failure;
      if (patch.barrier) run.barrier = patch.barrier;
      run.driverVersion += 1;
      run.updatedAt = now;
      run.usage.callsCreated += input.calls.length;
      const calls: CallRecord[] = input.calls.map((intent) => {
        const call: CallRecord = {
          id: intent.callId,
          runId: run.id,
          taskId: this.taskIdForRun(run.id),
          kind: intent.kind,
          status: intent.preDispatchError ? 'failed' : 'intended',
          capabilityId: intent.capabilityId,
          capabilityVersion: intent.capabilityVersion,
          input: intent.input,
          idempotencyKey: intent.idempotencyKey,
          generation: run.leaseGeneration,
          attemptCount: 0,
          sideEffect: intent.sideEffect,
          deadlineAt: intent.deadlineAt,
          result: null,
          error: intent.preDispatchError ?? null,
          createdAt: now,
          updatedAt: now
        };
        if (!intent.preDispatchError)
          call.approval = approvalFromVerdict(run, call, intent.approvalVerdict);
        return call;
      });
      const checkpoint: CheckpointRecord | null = input.checkpoint
        ? {
            id: input.checkpoint.id,
            runId: run.id,
            generation: run.leaseGeneration,
            state: clone(run.driverState),
            reason: input.checkpoint.reason,
            createdAt: now
          }
        : null;
      // All potentially throwing preparation finishes before changing any map.
      const result: CommitDriverResult = {
        outcome: 'committed',
        run: clone(run),
        calls: clone(calls),
        checkpoint: clone(checkpoint)
      };
      this.runs.set(run.id, run);
      if (['succeeded', 'failed', 'canceled'].includes(run.status)) {
        for (const waiting of this.calls.values()) {
          if (waiting.runId === run.id && waiting.status === 'intended') {
            waiting.status = 'canceled';
            waiting.updatedAt = now;
          }
        }
        for (const entry of this.outbox) {
          if (entry.runId === run.id && !entry.claimed) {
            entry.claimed = true;
            entry.claimedBy = 'run-settled';
            entry.claimedAt = now;
          }
        }
      }
      if (checkpoint) this.checkpoints.set(checkpoint.id, checkpoint);
      for (const call of calls) {
        this.calls.set(call.id, call);
        if (call.status === 'failed') {
          this.emit(run.id, 'call.failed', { callId: call.id, code: call.error!.code }, now);
          continue;
        }
        this.outbox.push({
          id: this.nextOutboxId++,
          runId: run.id,
          callId: call.id,
          generation: run.leaseGeneration,
          claimed: false,
          claimedBy: null,
          claimedAt: null,
          createdAt: now
        });
        if (call.approval?.status === 'pending')
          this.emit(
            run.id,
            'call.approval_requested',
            {
              callId: call.id,
              requestDigest: call.approval.requestDigest
            },
            now
          );
      }
      if (patch.event) this.emit(run.id, patch.event.type, patch.event.payload, now);
      return result;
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
    return this.transaction(() => {
      const record: CheckpointRecord = {
        id: input.id,
        runId: input.runId,
        generation: input.generation,
        state: clone(input.state),
        reason: input.reason,
        createdAt: input.now
      };
      this.checkpoints.set(record.id, record);
      return clone(record);
    });
  }

  async getCheckpoint(checkpointId: string): Promise<CheckpointRecord | null> {
    const record = this.checkpoints.get(checkpointId);
    return record ? clone(record) : null;
  }

  async listCheckpoints(runId: string, limit = 50): Promise<CheckpointRecord[]> {
    return [...this.checkpoints.values()]
      .filter((record) => record.runId === runId)
      .sort((a, b) => a.createdAt.getTime() - b.createdAt.getTime() || a.id.localeCompare(b.id))
      .slice(0, limit)
      .map(clone);
  }

  async createCall(input: CreateCallInput): Promise<CreateCallResult> {
    return this.transaction(() => {
      const run = this.runs.get(input.runId);
      if (!run) return { outcome: 'rejected', reason: 'run-missing' };
      if (run.status !== 'running') return { outcome: 'rejected', reason: 'run-not-active' };
      if (run.barrier.active) return { outcome: 'rejected', reason: 'barrier-active' };
      for (const call of this.calls.values())
        if (call.runId === input.runId && call.idempotencyKey === input.idempotencyKey)
          return { outcome: 'rejected', reason: 'duplicate' };
      if (!checkCallBudget(run, input.now).ok) return { outcome: 'rejected', reason: 'budget' };
      const call: CallRecord = {
        id: input.callId,
        runId: run.id,
        taskId: this.taskIdForRun(run.id),
        kind: input.kind,
        status: input.preDispatchError ? 'failed' : 'intended',
        capabilityId: input.capabilityId,
        capabilityVersion: input.capabilityVersion,
        input: clone(input.input),
        idempotencyKey: input.idempotencyKey,
        generation: run.leaseGeneration,
        attemptCount: 0,
        sideEffect: input.sideEffect,
        deadlineAt: input.deadlineAt,
        result: null,
        error: input.preDispatchError ?? null,
        createdAt: input.now,
        updatedAt: input.now
      };
      if (!input.preDispatchError)
        call.approval = approvalFromVerdict(run, call, input.approvalVerdict);
      this.calls.set(call.id, call);
      if (call.approval?.status === 'pending')
        this.emit(
          run.id,
          'call.approval_requested',
          { callId: call.id, requestDigest: call.approval.requestDigest },
          input.now
        );
      run.usage.callsCreated += 1;
      run.updatedAt = input.now;
      if (input.preDispatchError) {
        this.emit(
          run.id,
          'call.failed',
          { callId: call.id, code: input.preDispatchError.code },
          input.now
        );
        return { outcome: 'created', call: clone(call) } satisfies CreateCallResult;
      }
      this.outbox.push({
        id: this.nextOutboxId++,
        runId: run.id,
        callId: call.id,
        generation: run.leaseGeneration,
        claimed: false,
        claimedBy: null,
        claimedAt: null,
        createdAt: input.now
      });
      return { outcome: 'created', call: clone(call) } satisfies CreateCallResult;
    });
  }

  private taskIdForRun(runId: string): string {
    for (const task of this.tasks.values()) if (task.runId === runId) return task.id;
    throw new Error(`Run ${runId} has no task`);
  }

  async listCalls(
    runId: string,
    statuses?: CallRecord['status'][],
    filter?: { kind: CallRecord['kind']; generation: number; round: number }
  ): Promise<CallRecord[]> {
    return [...this.calls.values()]
      .filter((call) => call.runId === runId && (!statuses || statuses.includes(call.status)))
      .filter(
        (call) =>
          !filter ||
          (call.kind === filter.kind &&
            call.generation === filter.generation &&
            call.input.round === filter.round)
      )
      .map(clone);
  }

  async changeApprovalMode(input: ApprovalModeChange): Promise<ApprovalModeChangeResult> {
    return this.transaction(async () => {
      const run = this.runs.get(input.runId) ?? null;
      const result = checkApprovalModeChange(run, input);
      if (result.outcome === 'rejected') return result;
      if (!(await this.revalidateSessionRun(input.runId)).ok)
        return { outcome: 'rejected', reason: 'stale' };
      if (result.outcome === 'duplicate') return result;
      run!.approvalPolicy = {
        mode: result.mode,
        revision: result.revision,
        updatedAt: input.now.toISOString(),
        updatedBy: input.principal.subject.id
      };
      run!.driverVersion += 1;
      run!.updatedAt = input.now;
      // A level change decides no approval by itself; queued calls are decided again when claimed.
      this.emit(run!.id, 'run.approval_mode_changed', { ...run!.approvalPolicy }, input.now);
      return result;
    });
  }

  async decideApproval(input: ApprovalDecisionInput): Promise<ApprovalDecisionResult> {
    return this.transaction(() => {
      const run = this.runs.get(input.runId) ?? null;
      const call = this.calls.get(input.callId) ?? null;
      const result = decideCallApproval(run, call, input);
      if (result.outcome === 'decided' && call) {
        call.deadlineAt = graphDeadlineAfterApproval(run!, call, input.now, [
          ...this.calls.values()
        ]);
        call.approval = clone(result.approval);
        call.updatedAt = input.now;
        this.emit(
          input.runId,
          'call.approval_decided',
          { callId: call.id, ...result.approval },
          input.now
        );
      }
      return clone(result);
    });
  }

  async claimDispatch(
    input: Parameters<RunStore['claimDispatch']>[0]
  ): Promise<DispatchClaim | null> {
    return this.transaction(async () => {
      // Voided entries (rewound/canceled branch) are consumed and skipped so
      // they never strand later dispatchable work behind them.
      const skipped = new Set<number>();
      for (;;) {
        const entry = this.outbox.find(
          (row) =>
            !row.claimed &&
            !skipped.has(row.id) &&
            // F02.1: 'harness' runs are bridge-only — the legacy loop's
            // candidate scan matches 'legacy' exactly (unknown kinds are
            // isolated here too), mirroring the PG store's SQL exclusion.
            this.runs.has(row.runId) &&
            (this.runs.get(row.runId)!.executionKind ?? 'legacy') === 'legacy' &&
            (!input.canServeRun || input.canServeRun(this.runs.get(row.runId)!))
        );
        if (!entry) return null;
        const candidate = this.runs.get(entry.runId)!;
        if (
          input.canAdvance &&
          candidate.status === 'running' &&
          !(await input.canAdvance({
            id: candidate.id,
            tenantId: candidate.tenantId,
            idempotencyKey: candidate.idempotencyKey
          }))
        ) {
          skipped.add(entry.id);
          continue;
        }
        entry.claimed = true;
        entry.claimedBy = input.workerId;
        entry.claimedAt = input.now;
        const call = this.calls.get(entry.callId);
        const run = this.runs.get(entry.runId);
        if (!call || !run) return null;
        if (
          call.status !== 'intended' ||
          run.status !== 'running' ||
          run.barrier.active ||
          call.generation !== run.leaseGeneration
        )
          continue;
        if (
          shouldRecheckCallApproval(call) &&
          input.recheckApproval &&
          recheckUnstartedCallApproval(run, call, await input.recheckApproval(run, call), input.now)
        ) {
          this.emit(
            run.id,
            call.approval?.status === 'pending'
              ? 'call.approval_requested'
              : 'call.approval_decided',
            { callId: call.id, ...call.approval },
            input.now
          );
        }
        if (
          call.approval?.status === 'pending' ||
          (call.approval && runDeadlineExceeded(run, input.now))
        ) {
          if (runDeadlineExceeded(run, input.now) && !this.hasInFlight(run.id)) {
            for (const waiting of this.calls.values()) {
              if (waiting.runId === run.id && waiting.status === 'intended') {
                waiting.status = 'canceled';
                waiting.updatedAt = input.now;
              }
            }
            for (const waiting of this.outbox) {
              if (waiting.runId === run.id && !waiting.claimed) {
                waiting.claimed = true;
                waiting.claimedBy = 'approval-deadline';
                waiting.claimedAt = input.now;
              }
            }
            run.status = 'failed';
            run.failure = {
              code: 'budget_exhausted',
              message:
                'Run deadline expired while awaiting tool approval; declare a larger submission.budget.runDeadlineMs for this lane to continue longer'
            };
            run.updatedAt = input.now;
            this.emit(run.id, 'run.failed', { code: 'budget_exhausted' }, input.now);
            continue;
          }
          entry.claimed = false;
          entry.claimedBy = null;
          entry.claimedAt = null;
          skipped.add(entry.id);
          continue;
        }
        // A PRESENT selector returning null means "no admissible target" —
        // that is 'unassigned' and the caller refuses with zero execution.
        // Only an ABSENT selector falls back to the local-trusted default.
        const selected = input.selectTarget
          ? input.selectTarget({ call: clone(call), run: clone(run) })
          : ({ id: 'local-trusted', kind: 'local-trusted' } as const);
        if (!selected && input.skipUnserviceable) {
          entry.claimed = false;
          entry.claimedBy = null;
          entry.claimedAt = null;
          skipped.add(entry.id);
          continue;
        }
        const target = selected ?? null;
        const attempt: AttemptRecord = {
          id: newEntityId(),
          callId: call.id,
          runId: run.id,
          generation: run.leaseGeneration,
          targetId: target?.id ?? 'unassigned',
          status: 'in-flight',
          leaseExpiresAt: new Date(input.now.getTime() + input.leaseTtlMs),
          dispatchedAt: input.now,
          settledAt: null,
          receipt: null
        };
        this.attempts.set(attempt.id, attempt);
        call.status = 'dispatched';
        call.attemptCount += 1;
        call.input = claimModelInput(call, input.now, attempt.id);
        call.updatedAt = input.now;
        run.usage.attemptsCreated += 1;
        run.updatedAt = input.now;
        const command: ExecutionCommand = {
          callId: call.id,
          attemptId: attempt.id,
          leaseGeneration: attempt.generation,
          capabilityId: call.capabilityId,
          capabilityVersion: call.capabilityVersion,
          input: clone(call.input),
          idempotencyKey: call.idempotencyKey,
          deadlineMs: modelInputDeadlineMs(call, input.now),
          authorization: {
            tenantId: run.tenantId,
            workspaceId: run.workspaceId,
            subject: `run:${run.id}`,
            grants: [call.capabilityId]
          },
          target: { id: attempt.targetId, kind: target?.kind ?? 'local-trusted' }
        };
        return {
          command,
          attempt: clone(attempt),
          call: clone(call),
          run: clone(run)
        } satisfies DispatchClaim;
      }
    });
  }

  async transitionModelInput(input: ModelInputTransition): Promise<CallRecord | null> {
    const snapshot = clone(input);
    return this.transaction(() => {
      const attempt = this.attempts.get(snapshot.attemptId);
      const call = attempt && this.calls.get(attempt.callId);
      const run = attempt && this.runs.get(attempt.runId);
      if (!attempt || !call || !run) return null;
      const changed = modelInputTransition(run, call, attempt, snapshot);
      if (!changed) return null;
      this.emit(
        run.id,
        snapshot.action.kind === 'replace'
          ? 'context.input_reassembled'
          : 'context.executor_entered',
        clone(changed.event),
        snapshot.now
      );
      call.input = clone(changed.input);
      call.updatedAt = snapshot.now;
      return clone(call);
    });
  }

  async renewDispatchLease(input: {
    attemptId: string;
    generation: number;
    leaseTtlMs: number;
    now: Date;
  }): Promise<boolean> {
    return this.transaction(() => {
      const attempt = this.attempts.get(input.attemptId);
      if (!attempt || attempt.status !== 'in-flight') return false;
      const call = this.calls.get(attempt.callId);
      const run = this.runs.get(attempt.runId);
      if (!call || !run) return false;
      if (call.status !== 'dispatched') return false;
      if (run.status !== 'running' || run.barrier.active) return false;
      if (attempt.generation !== input.generation || run.leaseGeneration !== input.generation)
        return false;
      // An expired lease belongs to recovery; renewal never revives it.
      if (attempt.leaseExpiresAt.getTime() <= input.now.getTime()) return false;
      attempt.leaseExpiresAt = new Date(input.now.getTime() + input.leaseTtlMs);
      return true;
    });
  }

  async releaseDispatchLease(input: {
    attemptId: string;
    generation: number;
    now: Date;
  }): Promise<boolean> {
    return this.transaction(() => {
      const attempt = this.attempts.get(input.attemptId);
      if (!attempt || attempt.status !== 'in-flight') return false;
      const call = this.calls.get(attempt.callId);
      const run = this.runs.get(attempt.runId);
      if (!call || !run || call.status !== 'dispatched') return false;
      if (attempt.generation !== input.generation || run.leaseGeneration !== input.generation)
        return false;
      attempt.leaseExpiresAt = new Date(
        Math.min(attempt.leaseExpiresAt.getTime(), input.now.getTime())
      );
      return true;
    });
  }

  async applyReceipt(input: {
    attemptId: string;
    receipt: ExecutionReceipt;
    authorization?: { subject: string };
    now: Date;
  }): Promise<ApplyReceiptResult> {
    return this.transaction(() => {
      const attempt = this.attempts.get(input.attemptId);
      if (!attempt) throw new Error('Attempt not found');
      const call = this.calls.get(attempt.callId)!;
      const run = this.runs.get(attempt.runId)!;
      if (attempt.status !== 'in-flight') {
        // E01 R: an identical redelivery is a duplicate; a LATER real outcome
        // is a fact — archived (event + attempt untouched) without ever
        // advancing settled state (F2 separation of receive and advance).
        if (input.receipt.outcome === attempt.status)
          return { result: 'duplicate', attempt: clone(attempt) } satisfies ApplyReceiptResult;
        this.emit(
          run.id,
          'attempt.late_receipt_archived',
          {
            attemptId: attempt.id,
            callId: attempt.callId,
            settledOutcome: attempt.status,
            lateOutcome: input.receipt.outcome
          },
          input.now
        );
        return {
          result: 'archived',
          attempt: clone(attempt),
          reason: 'attempt-settled',
          call: clone(call)
        } satisfies ApplyReceiptResult;
      }
      attempt.status = input.receipt.outcome;
      attempt.settledAt = input.now;
      attempt.receipt = clone(input.receipt);
      if (
        attempt.generation !== run.leaseGeneration ||
        call.generation !== run.leaseGeneration ||
        call.status !== 'dispatched'
      ) {
        this.emit(
          run.id,
          'attempt.receipt-archived',
          { attemptId: attempt.id, callId: call.id, outcome: input.receipt.outcome },
          input.now
        );
        return {
          result: 'archived',
          attempt: clone(attempt),
          reason: call.status !== 'dispatched' ? 'call-inactive' : 'stale-generation',
          call: clone(call)
        } satisfies ApplyReceiptResult;
      }
      if (call.kind === 'model' && input.receipt.output) call.result = clone(input.receipt.output);
      switch (input.receipt.outcome) {
        case 'succeeded':
          call.status = 'succeeded';
          call.result = clone(input.receipt.output ?? {});
          break;
        case 'failed':
          call.status = 'failed';
          call.error = input.receipt.error
            ? { ...input.receipt.error }
            : { code: 'unknown', message: 'Failed' };
          break;
        case 'timed-out':
          call.status = 'failed';
          call.error = { code: 'timed_out', message: 'Attempt timed out' };
          break;
        case 'canceled':
          call.status = 'canceled';
          break;
        case 'external-unknown':
          // E01 R: no terminal evidence — the call settles UNKNOWN (never a
          // fabricated 'failed', which would license a blind retry), the run
          // converges through the unknown-side-effect failure path.
          call.status = 'unknown';
          call.error = input.receipt.error
            ? { ...input.receipt.error }
            : { code: 'external_unknown', message: 'No terminal evidence for the external effect' };
          break;
      }
      call.updatedAt = input.now;
      this.emit(
        run.id,
        'call.settled',
        { callId: call.id, outcome: input.receipt.outcome },
        input.now
      );
      let runFinalized = false;
      if (run.status === 'canceling' && !this.hasInFlight(run.id)) {
        assertTransition(run.status, 'canceled');
        run.status = 'canceled';
        run.updatedAt = input.now;
        runFinalized = true;
        this.emit(run.id, 'run.canceled', {}, input.now);
      }
      return {
        result: 'settled',
        call: clone(call),
        run: clone(run),
        runFinalized
      } satisfies ApplyReceiptResult;
    });
  }

  private hasInFlight(runId: string): boolean {
    for (const attempt of this.attempts.values())
      if (attempt.runId === runId && attempt.status === 'in-flight') return true;
    return false;
  }

  async cancelRun(runId: string, now: Date, expectedVersion?: number): Promise<CancelResult> {
    return this.transaction(() => {
      const run = this.runs.get(runId);
      if (!run) return { outcome: 'rejected', reason: 'run-missing' } satisfies CancelResult;
      if (expectedVersion !== undefined && run.driverVersion !== expectedVersion)
        return { outcome: 'rejected', reason: 'version-conflict' } satisfies CancelResult;
      if (['succeeded', 'failed', 'canceled'].includes(run.status))
        return { outcome: 'rejected', reason: 'terminal' } satisfies CancelResult;
      run.driverVersion++;
      // Undispatched intents are dropped outright; dispatched calls stay open so
      // their receipts can record what the executor actually did before converging.
      for (const call of this.calls.values()) {
        if (call.runId !== runId || call.status !== 'intended') continue;
        call.status = 'canceled';
        call.updatedAt = now;
        for (const entry of this.outbox)
          if (entry.callId === call.id && !entry.claimed) {
            entry.claimed = true;
            entry.claimedBy = 'cancel';
            entry.claimedAt = now;
          }
      }
      if (this.hasInFlight(runId)) {
        if (run.status !== 'canceling') {
          assertTransition(run.status, 'canceling');
          run.status = 'canceling';
          this.emit(runId, 'run.cancel_requested', {}, now);
        }
        run.updatedAt = now;
        return { outcome: 'canceling', run: clone(run) } satisfies CancelResult;
      }
      if (run.status !== 'canceling') assertTransition(run.status, 'canceling');
      assertTransition('canceling', 'canceled');
      run.status = 'canceled';
      run.updatedAt = now;
      this.emit(runId, 'run.canceled', {}, now);
      return { outcome: 'canceled', run: clone(run) } satisfies CancelResult;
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
    return this.transaction(() => {
      const run = this.runs.get(runId);
      if (!run)
        return { outcome: 'rejected', reason: 'run-missing' } satisfies ExtendRunBudgetResult;
      if (['succeeded', 'failed', 'canceled'].includes(run.status))
        return { outcome: 'rejected', reason: 'terminal' } satisfies ExtendRunBudgetResult;
      const current = run.budget.runDeadlineMs ?? null;
      // Monotonic ensure, mirroring the SQLite twin: unbounded stays unbounded,
      // a larger enforced value stays, only a raise writes — and it mutates the
      // ENFORCED budget, never input (idempotency digest untouched). Version
      // races are impossible here (single-threaded transaction), but the
      // driver_version bump and same-transaction event still apply.
      if (current === null || current >= minRunDeadlineMs) {
        return { outcome: 'extended', runDeadlineMs: current } satisfies ExtendRunBudgetResult;
      }
      run.driverVersion++;
      run.budget = { ...run.budget, runDeadlineMs: minRunDeadlineMs };
      run.updatedAt = now;
      this.emit(runId, 'run.budget_extended', { from: current, to: minRunDeadlineMs }, now);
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
    return this.transaction(() => {
      const run = this.runs.get(runId);
      if (!run || run.status !== 'pending') return { refused: false };
      assertTransition('pending', 'failed');
      run.status = 'failed';
      run.failure = { ...failure };
      run.driverVersion++;
      run.updatedAt = now;
      this.emit(runId, 'run.refused', { code: failure.code }, now);
      return { refused: true };
    });
  }

  async rewindRun(runId: string, checkpointId: string, now: Date): Promise<RewindResult> {
    return this.transaction(() => {
      const run = this.runs.get(runId);
      if (!run) return { outcome: 'rejected', reason: 'run-missing' } satisfies RewindResult;
      if (['succeeded', 'failed', 'canceled'].includes(run.status))
        return { outcome: 'rejected', reason: 'terminal' } satisfies RewindResult;
      if (run.barrier.active)
        return { outcome: 'rejected', reason: 'barrier-active' } satisfies RewindResult;
      const checkpoint = this.checkpoints.get(checkpointId);
      if (!checkpoint)
        return { outcome: 'rejected', reason: 'checkpoint-missing' } satisfies RewindResult;
      if (checkpoint.runId !== runId)
        return { outcome: 'rejected', reason: 'checkpoint-foreign' } satisfies RewindResult;
      run.barrier = { active: true, reason: 'rewind', targetCheckpointId: checkpointId };
      run.leaseGeneration += 1;
      // Old in-flight attempts stay open: their late receipts must be archived
      // as facts, not silently discarded as duplicates.
      for (const call of this.calls.values()) {
        if (call.runId !== runId) continue;
        if (call.status === 'intended' || call.status === 'dispatched') {
          call.status = 'canceled';
          call.updatedAt = now;
        }
      }
      for (const entry of this.outbox)
        if (entry.runId === runId && !entry.claimed) {
          entry.claimed = true;
          entry.claimedBy = 'rewind';
          entry.claimedAt = now;
        }
      run.driverState = clone(checkpoint.state);
      run.driverVersion += 1;
      run.barrier = { active: false, reason: 'rewound', targetCheckpointId: checkpointId };
      run.updatedAt = now;
      this.emit(runId, 'run.rewound', { checkpointId, generation: run.leaseGeneration }, now);
      return {
        outcome: 'rewound',
        run: clone(run),
        checkpoint: clone(checkpoint)
      } satisfies RewindResult;
    });
  }

  async listActiveRunIds(
    limit: number,
    page?: { beforeId: string | undefined }
  ): Promise<string[]> {
    return (
      [...this.runs.values()]
        .filter(
          (run) =>
            run.status === 'pending' || run.status === 'running' || run.status === 'canceling'
        )
        // F02.1: bridge-sealed runs are not adoptable by the legacy loop's
        // restart scan — the bridge's own adoption path owns them; unknown
        // kinds belong to neither loop (isolated).
        .filter((run) => (run.executionKind ?? 'legacy') === 'legacy')
        .filter((run) => !page?.beforeId || run.id < page.beforeId)
        .sort((a, b) =>
          page
            ? a.id < b.id
              ? 1
              : a.id === b.id
                ? 0
                : -1
            : a.createdAt.getTime() - b.createdAt.getTime() || a.id.localeCompare(b.id)
        )
        .slice(0, limit)
        .map((run) => run.id)
    );
  }

  async recoverExpired(input: {
    now: Date;
    limit: number;
    canServeRun?: (run: RunRecord) => boolean;
  }): Promise<RecoveryAction[]> {
    const actions: RecoveryAction[] = [];
    const expired = [...this.attempts.values()]
      .filter(
        (attempt) =>
          attempt.status === 'in-flight' &&
          attempt.leaseExpiresAt <= input.now &&
          this.runs.has(attempt.runId) &&
          // F02.1: bridge-sealed runs are excluded from legacy lease recovery;
          // unknown kinds are isolated (legacy matches 'legacy' exactly).
          (this.runs.get(attempt.runId)!.executionKind ?? 'legacy') === 'legacy' &&
          (!input.canServeRun || input.canServeRun(this.runs.get(attempt.runId)!))
      )
      .sort((a, b) => a.dispatchedAt.getTime() - b.dispatchedAt.getTime())
      .slice(0, input.limit);
    for (const candidate of expired) {
      const action = await this.transaction(() => {
        const attempt = this.attempts.get(candidate.id);
        if (!attempt || attempt.status !== 'in-flight' || attempt.leaseExpiresAt > input.now)
          return { action: 'skipped', runId: candidate.runId } as RecoveryAction;
        const call = this.calls.get(attempt.callId)!;
        const run = this.runs.get(attempt.runId)!;
        if (input.canServeRun && !input.canServeRun(run))
          return { action: 'skipped', runId: run.id } as RecoveryAction;
        attempt.status = 'stale';
        attempt.settledAt = input.now;
        if (call.status !== 'dispatched') {
          if (run.status === 'canceling' && !this.hasInFlight(run.id)) {
            run.status = 'canceled';
            run.updatedAt = input.now;
            this.emit(run.id, 'run.canceled', { via: 'lease-expiry' }, input.now);
          }
          return { action: 'skipped', runId: run.id } as RecoveryAction;
        }
        // A durable rejection proves this attempt could not cross admission.
        // A worker dying before writing its refusal is not an unknown effect.
        if (call.approval?.status === 'rejected') {
          call.status = run.status === 'canceling' ? 'canceled' : 'failed';
          call.error = {
            code: 'tool_approval_rejected',
            message: call.approval.refusal ?? 'Tool call was rejected'
          };
          call.updatedAt = input.now;
          this.emit(run.id, 'call.failed', { callId: call.id, code: call.error.code }, input.now);
          if (run.status === 'canceling' && !this.hasInFlight(run.id)) {
            run.status = 'canceled';
            run.updatedAt = input.now;
            this.emit(run.id, 'run.canceled', { via: 'rejected-approval-recovery' }, input.now);
            return { action: 'run-canceled', runId: run.id } as RecoveryAction;
          }
          return {
            action: 'call-failed',
            runId: run.id,
            callId: call.id,
            code: call.error.code
          } as RecoveryAction;
        }
        const deadlineExceeded = runDeadlineExceeded(run, input.now);
        const decision =
          deadlineExceeded && call.sideEffect === 'none'
            ? 'fail-run'
            : call.sideEffect === 'external-unknown'
              ? 'unknown'
              : 'retry';
        if (decision === 'unknown') {
          call.status = 'unknown';
          call.updatedAt = input.now;
          this.emit(run.id, 'call.side-effect-unknown', { callId: call.id }, input.now);
          if (
            run.status === 'running' &&
            (run.driverState as { version?: string } | null)?.version === GRAPH_DRIVER_VERSION
          )
            return {
              action: 'call-failed',
              runId: run.id,
              callId: call.id,
              code: 'unknown_side_effect'
            } as RecoveryAction;
          assertTransition(run.status, 'failed');
          run.status = 'failed';
          run.failure = {
            code: 'unknown_side_effect',
            message: `Call ${call.id} expired with unknown external side effect`
          };
          run.updatedAt = input.now;
          this.emit(run.id, 'run.failed', { code: run.failure.code }, input.now);
          return {
            action: 'run-failed',
            runId: run.id,
            code: 'unknown_side_effect',
            message: run.failure.message
          } as RecoveryAction;
        }
        if (run.status === 'canceling') {
          // A canceling run never re-queues work: the expired attempt's call
          // converges to canceled once nothing is in flight (unknown external
          // effects already failed the run above instead).
          call.status = 'canceled';
          call.updatedAt = input.now;
          if (!this.hasInFlight(run.id)) {
            assertTransition(run.status, 'canceled');
            run.status = 'canceled';
            run.updatedAt = input.now;
            this.emit(run.id, 'run.canceled', { via: 'lease-expiry' }, input.now);
            return { action: 'run-canceled', runId: run.id } as RecoveryAction;
          }
          return { action: 'skipped', runId: run.id } as RecoveryAction;
        }
        if (decision === 'fail-run') {
          call.status = 'failed';
          call.error = { code: 'deadline_exceeded', message: 'Run deadline exceeded' };
          call.updatedAt = input.now;
          assertTransition(run.status, 'failed');
          run.status = 'failed';
          run.failure = {
            code: 'budget_exhausted',
            message:
              'Run deadline exceeded; declare a larger submission.budget.runDeadlineMs for this lane to continue longer'
          };
          run.updatedAt = input.now;
          this.emit(run.id, 'run.failed', { code: run.failure.code }, input.now);
          return {
            action: 'run-failed',
            runId: run.id,
            code: 'budget_exhausted',
            message: run.failure.message
          } as RecoveryAction;
        }
        if (!checkAttemptBudget(run, call, input.now).ok) {
          call.status = 'failed';
          call.error = { code: 'attempt_budget', message: 'Attempt budget exhausted' };
          call.updatedAt = input.now;
          this.emit(run.id, 'call.settled', { callId: call.id, outcome: 'failed' }, input.now);
          return {
            action: 'call-failed',
            runId: run.id,
            callId: call.id,
            code: 'attempt_budget'
          } as RecoveryAction;
        }
        call.status = 'intended';
        call.updatedAt = input.now;
        this.outbox.push({
          id: this.nextOutboxId++,
          runId: run.id,
          callId: call.id,
          generation: run.leaseGeneration,
          claimed: false,
          claimedBy: null,
          claimedAt: null,
          createdAt: input.now
        });
        this.emit(run.id, 'call.re-dispatched', { callId: call.id }, input.now);
        return { action: 're-dispatched', runId: run.id, callId: call.id } as RecoveryAction;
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
    return this.transaction(() => this.emit(runId, event.type, event.payload, now));
  }

  async listEvents(runId: string, afterSequence: number, limit: number): Promise<EventsPage> {
    const rows = (this.events.get(runId) ?? []).filter((row) => row.eventSeq > afterSequence);
    const page = rows.slice(0, limit).map(clone);
    const head = this.events.get(runId)?.at(-1)?.eventSeq ?? 0;
    return {
      events: page,
      cursor: page.length ? page[page.length - 1]!.eventSeq : afterSequence,
      head,
      gap: false,
      snapshotRequired: afterSequence > head
    };
  }
}
