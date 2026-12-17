import type { CallApproval } from './approval.js';
import type { RunContextReference } from '../context.js';
import type { RunBudget, RunStatus, SideEffect, ToolApprovalMode } from '@keeco/contracts';
import type { ExecutionBinding } from '../execution/binding.js';
import type { AcceptedRunHistory } from '../execution/history.js';
import type { ExecutionPrincipal } from '../execution/binding.js';

/**
 * Pure state-machine rules for Run / Task / Call / Attempt / barrier / budget.
 * No I/O, no clock, no platform branches; persistence and dispatch live elsewhere.
 */

export type { RunFailureCode } from '@keeco/contracts';

/**
 * P09 execution-authority vocabulary: 'harness' (bridge-only; the value
 * 'dsh' was migrated in place by 0154) and 'legacy'. The loose string tail
 * keeps unknown persisted values readable and isolated instead of crashing
 * list queries — writers are restricted to the two known members (see the
 * store port), so an unknown value can only come from a foreign or future
 * writer and is never claimable by either loop.
 */
export type ExecutionKind = 'harness' | 'legacy' | (string & {});

/** Server-owned reservation. Absolute deadline is stable across admission retries. */
export interface ChildBudgetReservation {
  budget: RunBudget;
  deadlineAt: number | null;
}

type DeadlineRun = Pick<RunRecord, 'budget' | 'createdAt'> & {
  input: { sessionContext?: { budgetDeadlineAt?: number | null } };
};

export function runDeadlineAt(run: DeadlineRun): number | null {
  const relative =
    run.budget.runDeadlineMs === null
      ? Infinity
      : run.createdAt.getTime() + run.budget.runDeadlineMs;
  const inherited = run.input.sessionContext?.budgetDeadlineAt ?? Infinity;
  const deadline = Math.min(relative, inherited);
  return Number.isFinite(deadline) ? deadline : null;
}

export function runDeadlineExceeded(run: DeadlineRun, now: Date): boolean {
  const deadline = runDeadlineAt(run);
  return deadline !== null && now.getTime() >= deadline;
}

/** Called under the same parent row lock as dispatch accounting. */
export function planChildBudget(
  run: RunRecord,
  requested: RunBudget,
  now: Date
): ChildBudgetReservation | null {
  if (!['pending', 'running'].includes(run.status) || runDeadlineExceeded(run, now)) return null;
  const requestedCalls = Math.min(requested.maxCalls ?? 16, 16);
  if (!Number.isSafeInteger(requestedCalls) || requestedCalls < 1) return null;
  const available =
    run.budget.maxCalls === null
      ? requestedCalls
      : run.budget.maxCalls - run.usage.callsCreated - (run.usage.childCallsReserved ?? 0) - 1;
  const maxCalls = Math.min(requestedCalls, available);
  const parentDeadline = runDeadlineAt(run);
  const deadline = Math.min(
    parentDeadline ?? Infinity,
    requested.runDeadlineMs === null ? Infinity : now.getTime() + requested.runDeadlineMs
  );
  const remaining = deadline - now.getTime();
  // Public RunBudget's minimum deadline is 1 second; do not round it up.
  if (maxCalls < 1 || remaining < 1000) return null;
  const attempts = Math.min(
    requested.maxAttemptsPerCall ?? Infinity,
    run.budget.maxAttemptsPerCall ?? Infinity
  );
  return {
    budget: {
      maxCalls,
      maxAttemptsPerCall: Number.isFinite(attempts) ? attempts : null,
      runDeadlineMs: Number.isFinite(remaining) ? remaining : null
    },
    deadlineAt: Number.isFinite(deadline) ? deadline : null
  };
}

export interface RunRecord {
  id: string;
  tenantId: string;
  workspaceId: string;
  idempotencyKey: string;
  /** Digest of the accepted request body; equal key with a different digest is a conflict. */
  idempotencyDigest: string;
  /**
   * Immutable execution binding persisted atomically with the run. Null
   * on rows created before the binding contract: active null-binding runs are
   * refused auto-resumption in authenticated mode (quarantined, still
   * readable); terminal null-binding runs stay readable forever.
   */
  binding: ExecutionBinding | null;
  /** Null on historical rows; new PostgreSQL submissions seal the admission head. */
  composition?: { publicationId: string | null; generation: number } | null;
  /**
   * F02.1 execution authority sealed at submission: 'harness' runs are
   * claimable only through the bridge's atomic claim (pending → running +
   * session writer fence) and are excluded from the legacy dispatch loop,
   * recovery, and active-run scans at the query level; 'legacy' (and
   * absent — pre-migration rows) runs belong to the legacy loop exactly as
   * before. P09/0154 migrated the persisted value 'dsh' → 'harness' in
   * place; values are never re-derived after submission — the kind is part
   * of the run's durable identity. Any OTHER non-null value is unknown:
   * isolated (neither loop may claim it — the exclusions match 'legacy'
   * exactly, not "not 'harness'") and surfaced verbatim, never silently
   * reinterpreted as legacy.
   */
  executionKind?: ExecutionKind | null;
  authority: string;
  status: RunStatus;
  /** Audited live override; accepted input and its idempotency digest stay immutable. */
  approvalPolicy?: {
    mode: ToolApprovalMode;
    revision: number;
    updatedAt: string;
    updatedBy: string;
  } | null;
  input: {
    materialParts?: readonly import('@keeco/agent-protocol').ModelContentPart[];
    materialProvenance?: import('@keeco/agent-protocol').MaterialInputProvenance;
    context?: RunContextReference;
    /** PG-owned membership at Session Run admission. A later invitation is a new grant. */
    enterpriseMembership?: { accountId: string; linkedAt: string };
    sessionContext?: import('../context.js').RunSessionContext;
    approvalMode?: ToolApprovalMode;
    prompt: string;
    tools: string[];
    /**
     * E01 H1: the principal that submitted this run, persisted so history
     * ownership can be revalidated at every read. Pre-H1 rows and
     * trusted-local runs carry null — a null owner proves nothing (fail
     * closed for history references pointing at them).
     */
    principal?: ExecutionPrincipal | null;
    /**
     * E01 H1: the server-validated prior-run references accepted with this
     * submission (part of the idempotency digest). Pre-H1 rows lack it —
     * reads treat that as empty history, compatibly.
     */
    history?: AcceptedRunHistory | null;
  };
  output: string | null;
  failure: { code: string; message: string; retryCount?: number } | null;
  budget: RunBudget;
  usage: {
    callsCreated: number;
    attemptsCreated: number;
    childCallsReserved?: number;
    childBudgets?: Record<string, ChildBudgetReservation>;
  };
  leaseGeneration: number;
  barrier: { active: boolean; reason: string | null; targetCheckpointId: string | null };
  driverState: unknown;
  /** Optimistic concurrency for driver steps; only the holder of a version may write. */
  driverVersion: number;
  /**
   * Session-admission facts sealed on the row at submission. Populated ONLY
   * by SqliteRunStore.getRun (the personal-local owner surfaces them on the
   * record so the neutral session-ledger port can build its read set from a
   * run it just read); the PG store keeps them behind its own
   * revalidateSessionRun SQL instead, so PG-sourced records carry undefined
   * here — absent never means "not session-bound", it means "ask the store
   * that owns the row". Same columns, two surfaced shapes, one authority.
   */
  sessionId?: string;
  parentRunId?: string | null;
  runRole?: 'root' | 'continuation' | 'child';
  sessionStopEpoch?: number | null;
  sealedStrategy?: string | null;
  createdAt: Date;
  updatedAt: Date;
}

export type TaskStatus = 'pending' | 'running' | 'succeeded' | 'failed' | 'canceled' | 'rewound';

export interface TaskRecord {
  id: string;
  runId: string;
  status: TaskStatus;
  checkpointId: string | null;
  createdAt: Date;
  updatedAt: Date;
}

export type CallKind = 'model' | 'tool';
export type CallStatus =
  'intended' | 'dispatched' | 'succeeded' | 'failed' | 'canceled' | 'unknown';

export interface CallRecord {
  approval?: CallApproval | null;
  id: string;
  runId: string;
  taskId: string;
  kind: CallKind;
  status: CallStatus;
  capabilityId: string;
  capabilityVersion: string;
  input: Record<string, unknown>;
  idempotencyKey: string;
  generation: number;
  attemptCount: number;
  sideEffect: SideEffect;
  deadlineAt: Date | null;
  result: Record<string, unknown> | null;
  error: { code: string; message: string } | null;
  createdAt: Date;
  updatedAt: Date;
}

export type AttemptStatus =
  | 'in-flight'
  | 'succeeded'
  | 'failed'
  | 'timed-out'
  | 'canceled'
  | 'stale'
  /** E01 R: no terminal evidence after the send — the attempt stays a fact, never a fabricated failure. */
  | 'external-unknown';

export interface AttemptRecord {
  id: string;
  callId: string;
  runId: string;
  generation: number;
  targetId: string;
  status: AttemptStatus;
  leaseExpiresAt: Date;
  dispatchedAt: Date;
  settledAt: Date | null;
  receipt: unknown | null;
}

export interface CheckpointRecord {
  id: string;
  runId: string;
  generation: number;
  state: unknown;
  reason: string;
  createdAt: Date;
}

const RUN_TRANSITIONS: Record<RunStatus, RunStatus[]> = {
  // pending → failed is the routing refusal: a run an entry cannot
  // legitimately route fails before any dispatch, with an explicit code.
  pending: ['running', 'canceling', 'canceled', 'failed'],
  running: ['canceling', 'succeeded', 'failed'],
  canceling: ['canceled', 'failed'],
  succeeded: [],
  failed: [],
  canceled: []
};

export function canTransitionRun(from: RunStatus, to: RunStatus): boolean {
  return RUN_TRANSITIONS[from].includes(to);
}

export function isTerminalRun(status: RunStatus): boolean {
  return RUN_TRANSITIONS[status].length === 0;
}

/** Rewind restores a non-terminal run to running from a checkpoint; terminal runs need retry semantics instead. */
export function canRewind(status: RunStatus, barrierActive: boolean): boolean {
  return !isTerminalRun(status) && !barrierActive;
}

export interface BudgetCheck {
  ok: boolean;
  reason?: 'calls' | 'attempts' | 'deadline';
}

export function checkCallBudget(run: RunRecord, now: Date): BudgetCheck {
  if (
    run.budget.maxCalls !== null &&
    run.usage.callsCreated + (run.usage.childCallsReserved ?? 0) >= run.budget.maxCalls
  )
    return { ok: false, reason: 'calls' };
  if (runDeadlineExceeded(run, now)) return { ok: false, reason: 'deadline' };
  return { ok: true };
}

export function checkAttemptBudget(run: RunRecord, call: CallRecord, now: Date): BudgetCheck {
  const graph = call.input.graphRequest;
  const nodeLimit =
    graph &&
    typeof graph === 'object' &&
    !Array.isArray(graph) &&
    (graph as Record<string, unknown>).version === 'keeco-graph-driver/v1'
      ? (graph as Record<string, unknown>).maxAttempts
      : undefined;
  const maximum =
    typeof nodeLimit === 'number' &&
    Number.isInteger(nodeLimit) &&
    nodeLimit >= 1 &&
    nodeLimit <= 100
      ? Math.min(nodeLimit, run.budget.maxAttemptsPerCall ?? Infinity)
      : (run.budget.maxAttemptsPerCall ?? Infinity);
  if (call.attemptCount >= maximum) return { ok: false, reason: 'attempts' };
  if (runDeadlineExceeded(run, now)) return { ok: false, reason: 'deadline' };
  return { ok: true };
}

/**
 * Receipt application rule (F2 from the collaboration constraints):
 * a receipt from the current lease generation settles the call; a receipt from an
 * older generation is archived on its attempt but never advances active state.
 */
export function receiptAdvances(
  attempt: Pick<AttemptRecord, 'generation' | 'status'>,
  currentGeneration: number
): boolean {
  return attempt.generation === currentGeneration && attempt.status === 'in-flight';
}

export function receiptAttemptStatus(
  outcome: 'succeeded' | 'failed' | 'timed-out' | 'canceled' | 'external-unknown'
): AttemptStatus {
  return outcome;
}

/**
 * Retry decision after a failed/timed-out attempt. Side-effect classification decides:
 * unknown external effects are never blindly retried on a different attempt.
 */
export function retryDecision(
  sideEffect: SideEffect,
  effectCompleted: boolean | undefined
): 'retry' | 'unknown' | 'fail' {
  if (sideEffect === 'none') return 'retry';
  if (sideEffect === 'idempotent') return 'retry';
  // external-unknown: only a definitive executor statement ("completed: false", nothing happened) allows a retry
  if (effectCompleted === false) return 'retry';
  if (effectCompleted === true) return 'fail';
  return 'unknown';
}

/**
 * Crash/lease recovery classification for a dispatched call with an in-flight attempt.
 */
export function recoveryDecision(
  sideEffect: SideEffect,
  leaseExpired: boolean,
  runDeadlineExceeded: boolean
): 'await' | 'retry' | 'unknown' | 'fail-run' {
  if (!leaseExpired) return 'await';
  if (runDeadlineExceeded) return sideEffect === 'none' ? 'fail-run' : 'unknown';
  return retryDecision(sideEffect, undefined) === 'unknown' ? 'unknown' : 'retry';
}
