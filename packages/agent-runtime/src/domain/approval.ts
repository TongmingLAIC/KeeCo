// Portability seam (phase 5b): hashing routes through the shared facility
// port (Node default installed by the barrel; portable hosts install their
// own) so this module stays Node-builtin-free.
import { requireDefaultAgentRuntimeHash } from '../platform-facilities.js';
import type { ToolApprovalMode } from '@keeco/contracts';
import type { ExecutionPrincipal } from '../execution/binding.js';
import type { CallRecord, RunRecord } from './state.js';
import { runDeadlineExceeded } from './state.js';

export function effectiveApprovalMode(
  run: Pick<RunRecord, 'input' | 'approvalPolicy'>
): ToolApprovalMode | undefined {
  return run.approvalPolicy?.mode ?? run.input.approvalMode;
}

export interface ApprovalModeChange {
  runId: string;
  mode: ToolApprovalMode;
  expectedRevision: number;
  principal: ExecutionPrincipal;
  now: Date;
}
export type ApprovalModeChangeResult =
  | { outcome: 'changed' | 'duplicate'; mode: ToolApprovalMode; revision: number }
  | { outcome: 'rejected'; reason: 'not-found' | 'stale' | 'conflict' };

export function checkApprovalModeChange(
  run: RunRecord | null,
  input: ApprovalModeChange
): ApprovalModeChangeResult {
  const owner = run?.input.principal;
  if (
    !run ||
    input.principal.subject.kind !== 'user' ||
    owner?.subject.kind !== 'user' ||
    owner.subject.id !== input.principal.subject.id ||
    run.tenantId !== input.principal.tenantId ||
    run.workspaceId !== input.principal.workspaceId
  )
    return { outcome: 'rejected', reason: 'not-found' };
  if (
    !['pending', 'running'].includes(run.status) ||
    run.barrier.active ||
    runDeadlineExceeded(run, input.now)
  )
    return { outcome: 'rejected', reason: 'stale' };
  const revision = run.approvalPolicy?.revision ?? 0;
  if (input.expectedRevision !== revision) {
    return input.expectedRevision + 1 === revision && run.approvalPolicy?.mode === input.mode
      ? { outcome: 'duplicate', mode: input.mode, revision }
      : { outcome: 'rejected', reason: 'conflict' };
  }
  return { outcome: 'changed', mode: input.mode, revision: revision + 1 };
}

export interface CallApproval {
  requestDigest: string;
  status: 'pending' | 'approved' | 'rejected';
  requestedAt: string;
  decidedAt: string | null;
  decidedBy: string | null;
  /** The run's level when this was recorded; absent when the run had none. */
  mode?: ToolApprovalMode;
  /** Explicit capability delegation cannot be waived by a session level. */
  requiresAuthorization?: boolean;
  reason?: 'delegation-required' | 'operation-confirmation' | 'mandatory-confirmation';
  /** What the policy said when it refused the call, for whoever reads the failure. */
  refusal?: string;
}

/** The permission policy's answer for one call. A ledger records it and never derives one. */
export interface AllowVerdict {
  readonly kind: 'allow';
}
export interface AskVerdict {
  readonly kind: 'ask';
  readonly reason: NonNullable<CallApproval['reason']>;
  readonly requiresAuthorization?: boolean;
}
export interface DenyVerdict {
  readonly kind: 'deny';
  readonly reason: string;
  /** Machine-readable cause, for the failure record; `reason` is what a person reads. */
  readonly code?: string;
}
export type CallVerdict = AllowVerdict | AskVerdict | DenyVerdict;

export interface CallDecisionInput {
  readonly runId: string;
  readonly tenantId: string;
  readonly capabilityId: string;
  readonly arguments: Record<string, unknown>;
  readonly sideEffect: CallRecord['sideEffect'];
  /** Asks what a session plan's read would be told. The answer declares and grants nothing. */
  readonly planRead?: true;
  readonly signal?: AbortSignal;
}

/** The only source of a call's approval. A host that composes none gets {@link withoutPermissionPolicy}. */
export interface CallDecisionPolicy {
  decide(input: CallDecisionInput): Promise<CallVerdict>;
}

export const APPROVAL_POLICY_UNAVAILABLE = 'approval_policy_unavailable';

/**
 * Nobody can confirm anything without a permission policy, and no call may be left asking:
 * a read-only call proceeds, anything else is refused with the reason stated.
 */
export function withoutPermissionPolicy(
  sideEffect: CallRecord['sideEffect']
): AllowVerdict | DenyVerdict {
  return sideEffect === 'none'
    ? { kind: 'allow' }
    : {
        kind: 'deny',
        code: APPROVAL_POLICY_UNAVAILABLE,
        reason: '未启用权限许可插件，需要确认的操作已被拒绝。'
      };
}

export interface ApprovalDecisionInput {
  runId: string;
  callId: string;
  requestDigest: string;
  decision: 'approved' | 'rejected';
  principal: ExecutionPrincipal;
  now: Date;
}

export type ApprovalDecisionResult =
  | { outcome: 'decided' | 'duplicate'; approval: CallApproval }
  | { outcome: 'rejected'; reason: 'not-found' | 'stale' | 'conflict' };

function canonical(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonical).join(',')}]`;
  if (value !== null && typeof value === 'object') {
    return `{${Object.entries(value)
      .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
      .map(([key, item]) => `${JSON.stringify(key)}:${canonical(item)}`)
      .join(',')}}`;
  }
  return JSON.stringify(value) ?? 'null';
}

export function approvalDigest(run: RunRecord, call: CallRecord): string {
  const text = canonical({
    runId: run.id,
    tenantId: run.tenantId,
    workspaceId: run.workspaceId,
    subject: run.input.principal?.subject ?? null,
    binding: run.binding?.closureDigest ?? null,
    mode: run.input.approvalMode,
    callId: call.id,
    generation: call.generation,
    capabilityId: call.capabilityId,
    capabilityVersion: call.capabilityVersion,
    sideEffect: call.sideEffect,
    input: call.input
  });
  return requireDefaultAgentRuntimeHash().sha256Hex(text);
}

/** Whether a call's pending approval can still be decided for this run. */
export function callApprovalActionable(run: RunRecord, call: CallRecord, now: number): boolean {
  return (
    call.approval?.status === 'pending' &&
    call.status === 'intended' &&
    run.status === 'running' &&
    !run.barrier.active &&
    call.generation === run.leaseGeneration &&
    (run.budget.runDeadlineMs === null ||
      now - run.createdAt.getTime() <= run.budget.runDeadlineMs) &&
    call.approval.requestDigest === approvalDigest(run, call)
  );
}

/**
 * Host facts about a call that the permission policy weighs. `session-owned`: the call only
 * changes state the session itself produced (a document the agent created here, its plan,
 * a question or surface for the user). `authorization-required` and `confirmation-required`
 * are mandatory asks, never waivers.
 */
export type ApprovalWaiver =
  'session-owned' | 'authorization-required' | 'authorization-denied' | 'confirmation-required';

export const APPROVAL_POLICY_PREFIX = 'policy:';

/** Supplies those facts; an unavailable authority must answer `authorization-denied`. */
export interface ToolApprovalPolicy {
  waiver(input: {
    runId: string;
    tenantId: string;
    mode: ToolApprovalMode;
    capabilityId: string;
    arguments: Record<string, unknown>;
  }): Promise<ApprovalWaiver | null>;
}

/**
 * The ledger record of a policy verdict. An allowed call records nothing. A call nobody
 * answered for gets the no-policy answer, so an effectful call is never recorded as free.
 */
export function approvalFromVerdict(
  run: RunRecord,
  call: CallRecord,
  verdict: CallVerdict | null | undefined
): CallApproval | null {
  if (call.kind !== 'tool') return null;
  const answer = verdict ?? withoutPermissionPolicy(call.sideEffect);
  if (answer.kind === 'allow') return null;
  const mode = effectiveApprovalMode(run);
  const requestedAt = call.createdAt.toISOString();
  if (answer.kind === 'deny')
    return {
      requestDigest: approvalDigest(run, call),
      status: 'rejected',
      requestedAt,
      decidedAt: requestedAt,
      decidedBy: `${APPROVAL_POLICY_PREFIX}denied:${answer.code ?? answer.reason}`,
      refusal: answer.reason,
      ...(mode ? { mode } : {})
    };
  return {
    requestDigest: approvalDigest(run, call),
    status: 'pending',
    // Older ledger readers use this flag for every non-waivable approval.
    ...(answer.requiresAuthorization || answer.reason !== 'operation-confirmation'
      ? { requiresAuthorization: true }
      : {}),
    reason: answer.reason,
    requestedAt,
    decidedAt: null,
    decidedBy: null,
    ...(mode ? { mode } : {})
  };
}

export function shouldRecheckCallApproval(call: {
  kind: CallRecord['kind'];
  approval?: CallApproval | null | undefined;
}): boolean {
  const prior = call.approval;
  return (
    call.kind === 'tool' &&
    (!prior ||
      prior.status === 'pending' ||
      (prior.status === 'approved' && prior.decidedBy?.startsWith(APPROVAL_POLICY_PREFIX) === true))
  );
}

/**
 * Applies the policy's current answer to a queued call. A person's decision stands. An
 * approval the policy raised follows the verdict, except that a mandatory confirmation is
 * never released without a person; a call nobody asked about only records a new ask.
 */
export function recheckUnstartedCallApproval(
  run: RunRecord,
  call: CallRecord,
  verdict: CallVerdict | null | undefined,
  now: Date
): boolean {
  const prior = call.approval;
  if (
    !verdict ||
    call.kind !== 'tool' ||
    call.status !== 'intended' ||
    call.generation !== run.leaseGeneration ||
    run.status !== 'running' ||
    run.barrier.active ||
    runDeadlineExceeded(run, now) ||
    (prior && prior.requestDigest !== approvalDigest(run, call)) ||
    // A rejection, and any decision a person made, is final.
    (prior?.decidedBy && !prior.decidedBy.startsWith(APPROVAL_POLICY_PREFIX)) ||
    prior?.status === 'rejected'
  )
    return false;
  const raised = prior?.status === 'pending';
  if (verdict.kind === 'allow') {
    if (!raised || prior.reason === 'mandatory-confirmation') return false;
    call.approval = {
      ...prior,
      status: 'approved',
      decidedAt: now.toISOString(),
      decidedBy: `${APPROVAL_POLICY_PREFIX}recheck:${run.approvalPolicy?.revision ?? 0}`
    };
    return true;
  }
  const next = approvalFromVerdict(run, call, verdict)!;
  if (verdict.kind === 'deny' || prior?.status !== 'pending') {
    call.approval = next;
    return true;
  }
  if (prior.reason === next.reason && prior.mode === next.mode) return false;
  call.approval = { ...next, requestedAt: prior.requestedAt };
  return true;
}

/** Called with the run locked. Ownership precedes all state disclosure. */
export function decideCallApproval(
  run: RunRecord | null,
  call: CallRecord | null,
  input: ApprovalDecisionInput
): ApprovalDecisionResult {
  const owner = run?.input.principal;
  if (
    !run ||
    !call ||
    call.runId !== run.id ||
    !call.approval ||
    input.principal.subject.kind !== 'user' ||
    owner?.subject.kind !== 'user' ||
    input.principal.subject.id !== owner.subject.id ||
    input.principal.tenantId !== run.tenantId ||
    input.principal.workspaceId !== run.workspaceId
  ) {
    return { outcome: 'rejected', reason: 'not-found' };
  }
  if (
    run.barrier.active ||
    call.generation !== run.leaseGeneration ||
    approvalDigest(run, call) !== call.approval.requestDigest
  ) {
    return { outcome: 'rejected', reason: 'stale' };
  }
  if (input.requestDigest !== call.approval.requestDigest)
    return { outcome: 'rejected', reason: 'conflict' };
  if (call.approval.status !== 'pending') {
    return call.approval.status === input.decision
      ? { outcome: 'duplicate', approval: call.approval }
      : { outcome: 'rejected', reason: 'conflict' };
  }
  if (run.status !== 'running' || call.status !== 'intended' || runDeadlineExceeded(run, input.now))
    return { outcome: 'rejected', reason: 'stale' };
  return {
    outcome: 'decided',
    approval: {
      ...call.approval,
      status: input.decision,
      decidedAt: input.now.toISOString(),
      decidedBy: input.principal.subject.id
    }
  };
}
