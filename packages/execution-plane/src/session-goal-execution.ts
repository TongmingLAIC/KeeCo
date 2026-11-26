import { sessionGoalExecutionSchema, storedSessionGoalExecutionSchema } from '@keeco/contracts';
import {
  canonicalJson,
  effectiveRole,
  privateCalendarOwner,
  goalWakeText,
  goalAdmissionFence,
  goalAdmissionMatches,
  isGoalContinuationActor,
  readingPositionOf,
  roleAllows,
  type SessionExecutionPort,
  type SessionGoalStore,
  type SessionStore
} from '@keeco/plugins/sessions';

export type GoalExecutionStore = SessionStore & Partial<Pick<SessionGoalStore, 'getGoal'>>;

/** Selections are human consent, never a service actor's self-issued authority.
 * Read the durable goal before resource lookup; admission rechecks the version
 * under its transaction after preflight, including pause/revoke races. */
export async function authorizedExecutionGoal(
  store: GoalExecutionStore | undefined,
  input: Parameters<SessionExecutionPort['preflight']>[0],
  workspaceId: string,
  now = new Date()
) {
  if (!isGoalContinuationActor(input.actor)) return null;
  const fence = goalAdmissionFence(input.actor);
  const ceiling = input.actor.authorityCeiling as { tenantId?: string } | null;
  if (!fence || !store?.getGoal || !input.sessionId || !ceiling?.tenantId) return null;
  const scope = { tenantId: ceiling.tenantId };
  const goal = await store.getGoal(scope, input.sessionId, fence.goalId);
  const session = await store.getSession(scope, input.sessionId);
  if (
    !goal?.authorization ||
    !session ||
    session.lifecycle !== 'open' ||
    session.workspaceId !== workspaceId
  )
    return null;
  const token = `goal:${goal.id}:wake:${fence.wake}`;
  if (
    input.idempotencyKey !== `session-preflight:${token}` ||
    input.prompt !== goalWakeText(goal, fence.wake) ||
    input.externalAgent ||
    input.externalProjectGrantId ||
    input.agentDebug ||
    input.agents?.length ||
    input.documentReferences?.length ||
    input.parentRunId ||
    input.targetRunId ||
    input.continuationRunId ||
    !goalAdmissionMatches(
      {
        tenantId: scope.tenantId,
        workspaceId: session.workspaceId,
        actor: input.actor,
        sessionId: input.sessionId,
        submissionToken: token,
        payloadDigest: '',
        kind: input.kind ?? 'advance',
        content: { goalId: goal.id, wake: fence.wake },
        now
      },
      goal,
      { ...session, dispatchPaused: session.dispatchPaused === true }
    )
  )
    return null;
  const members = await store.listMemberships(scope, input.sessionId);
  const owner = goal.authorization.principalId;
  const role = effectiveRole(members, 'human', owner);
  const position = readingPositionOf(session, members, 'human', owner);
  if (
    (goal.authorization.calendarWatch && !privateCalendarOwner(session, members, owner)) ||
    !role ||
    !roleAllows(role, 'input.submit') ||
    !position ||
    position.historyFromInputSeq > goal.authorization.sourceInputSeq
  )
    return null;
  const selected = sessionGoalExecutionSchema.safeParse(
    Object.fromEntries(
      Object.keys(sessionGoalExecutionSchema.shape).map((key) => [
        key,
        input[key as keyof typeof input]
      ])
    )
  );
  const retained = storedSessionGoalExecutionSchema.safeParse(
    goal.authorization.execution ?? {
      executionOptions: goal.authorization.executionOptions
    }
  );
  const normalized = (value: import('@keeco/contracts').SessionGoalExecution) => ({
    ...value,
    plugins: value.plugins ?? [],
    skills: value.skills ?? [],
    knowledgeBaseIds: value.knowledgeBaseIds ?? [],
    resourceReferences: value.resourceReferences ?? []
  });
  return selected.success &&
    retained.success &&
    canonicalJson(normalized(selected.data)) === canonicalJson(normalized(retained.data))
    ? goal
    : null;
}

export async function authorizeGoalExecution(...args: Parameters<typeof authorizedExecutionGoal>) {
  return Boolean(await authorizedExecutionGoal(...args));
}
