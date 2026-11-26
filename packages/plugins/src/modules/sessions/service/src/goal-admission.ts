import type { AcceptSubmissionInput, SessionActorRef } from './admission.js';
import type { SessionGoalRecord } from './goal-continuation.js';
import { jsonDomainDeepEqual } from '@keeco/contracts/json-domain';

export interface GoalAdmissionFence {
  goalId: string;
  revision: number;
  wake: number;
  policyRevision: number;
  controlRevision: number;
}
const record = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === 'object' && !Array.isArray(value);
export function goalAdmissionFence(actor: SessionActorRef): GoalAdmissionFence | null {
  if (
    actor.type !== 'service' ||
    actor.id !== 'goal-continuation' ||
    !record(actor.authorityCeiling)
  )
    return null;
  const fence = actor.authorityCeiling.goalContinuation;
  if (
    !record(fence) ||
    typeof fence.goalId !== 'string' ||
    !fence.goalId ||
    !['revision', 'wake', 'policyRevision', 'controlRevision'].every(
      (key) => Number.isSafeInteger(fence[key]) && Number(fence[key]) >= (key === 'wake' ? 1 : 0)
    )
  )
    return null;
  return fence as unknown as GoalAdmissionFence;
}

export type GoalAdmissionRecord = Pick<
  SessionGoalRecord,
  | 'id'
  | 'sessionId'
  | 'tenantId'
  | 'revision'
  | 'status'
  | 'stopEpoch'
  | 'nextWake'
  | 'quota'
  | 'continuationPolicy'
  | 'authorization'
  | 'createdAt'
>;

/** Both SQL owners supply the same persisted facts while holding the Session lock. */
export function goalAdmissionRecord(
  row: Record<string, unknown> | undefined
): GoalAdmissionRecord | null {
  if (!row) return null;
  const json = (value: unknown) => (typeof value === 'string' ? JSON.parse(value) : value);
  return {
    id: String(row.id),
    sessionId: String(row.session_id),
    tenantId: String(row.tenant_id),
    revision: Number(row.revision),
    status: row.status as SessionGoalRecord['status'],
    stopEpoch: Number(row.stop_epoch),
    nextWake: row.next_wake == null ? null : new Date(row.next_wake as string | number),
    createdAt: new Date(row.created_at as string | number),
    quota: json(row.quota) as SessionGoalRecord['quota'],
    continuationPolicy: json(row.continuation_policy) as SessionGoalRecord['continuationPolicy'],
    authorization: (json(row.authorization) as SessionGoalRecord['authorization']) ?? null
  };
}

export function goalAdmissionMatches(
  input: AcceptSubmissionInput,
  goal: GoalAdmissionRecord | null | undefined,
  session: {
    stopEpoch: number;
    policyRevision: number;
    controlRevision: number;
    dispatchPaused: boolean;
  }
): boolean {
  const fence = goalAdmissionFence(input.actor);
  const ceiling = input.actor.authorityCeiling as {
    onBehalfOf?: { userId?: string; source?: string };
    historyFromInputSeq?: number;
    localOwnerAuthentication?: unknown;
  } | null;
  const content = record(input.content) ? input.content : null;
  if (
    !fence ||
    !goal ||
    !goal.authorization ||
    (!!goal.authorization.calendarWatch &&
      (goal.authorization.calendarDecision?.phase !== 'pending' ||
        goal.authorization.calendarDecision.controlRevision !== session.controlRevision ||
        goal.authorization.calendarDecision.policyRevision !== session.policyRevision ||
        goal.authorization.calendarDecision.wake !== fence.wake)) ||
    !content ||
    input.kind !== 'advance' ||
    input.submissionToken !== `goal:${fence.goalId}:wake:${fence.wake}` ||
    content.goalId !== fence.goalId ||
    content.wake !== fence.wake ||
    goal.id !== fence.goalId ||
    goal.sessionId !== input.sessionId ||
    goal.tenantId !== input.tenantId ||
    goal.revision !== fence.revision ||
    goal.status !== 'active' ||
    session.dispatchPaused ||
    goal.stopEpoch !== session.stopEpoch ||
    fence.policyRevision !== session.policyRevision ||
    fence.controlRevision !== session.controlRevision ||
    ceiling?.onBehalfOf?.source !== 'automation' ||
    ceiling.onBehalfOf.userId !== goal.authorization.principalId ||
    ceiling.historyFromInputSeq !== goal.authorization.historyFromInputSeq ||
    !jsonDomainDeepEqual(
      ceiling.localOwnerAuthentication,
      goal.authorization.localOwnerAuthentication
    ) ||
    !goal.nextWake ||
    !Number.isFinite(goal.nextWake.getTime()) ||
    goal.nextWake > input.now ||
    // A natural goal carries no quota, so it has no wake budget to exceed.
    (goal.quota !== null &&
      (fence.wake > (goal.quota.maxWakes ?? 1) ||
        (goal.continuationPolicy?.maxWakes !== undefined &&
          fence.wake > goal.continuationPolicy.maxWakes)))
  )
    return false;
  const elapsed = goal.quota?.maxElapsedMs;
  return (
    elapsed === undefined ||
    (Number.isFinite(goal.createdAt.getTime()) &&
      input.now.getTime() < goal.createdAt.getTime() + elapsed)
  );
}
