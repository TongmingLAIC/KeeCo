import { requireDefaultSessionsHash } from './platform-hash.js';
import type { SessionPlanReview } from '@keeco/contracts';
import type { SessionActorRef, SessionAdmissionStore, SessionInputRecord } from './admission.js';
import { sentNowPosition } from './admission.js';
import type { SessionExecutionPort } from './service.js';
import type { SessionStore } from './ports.js';
import { effectiveRole, roleAllows } from './domain.js';
import { readingPositionOf, contentVisible } from './policy.js';

type TurnDeps = {
  admission: SessionAdmissionStore;
  execution: Pick<SessionExecutionPort, 'runStatus'>;
};

/**
 * The request that opened the turn an input belongs to. An answer continues the turn that asked
 * and a steer supplements the run it was delivered to, so both keep that turn's task mode,
 * objective and project.
 */
export async function turnRootOf(
  deps: TurnDeps,
  scope: { tenantId: string },
  input: SessionInputRecord,
  historyFromInputSeq = 0
): Promise<SessionInputRecord | null> {
  let current = input;
  for (let hop = 0; hop < 16; hop++) {
    if (current.inputSeq < historyFromInputSeq) return null;
    const ceiling = current.authorityCeiling as { continuationRunId?: unknown } | null;
    const parentRunId =
      current.kind === 'steer'
        ? (current.targetRunId ?? undefined)
        : current.actorType === 'service' && current.actorId === 'delegation'
          ? ceiling?.continuationRunId
          : undefined;
    if (typeof parentRunId !== 'string') return current;
    if (!deps.execution.runStatus) return null;
    const parent = await deps.execution.runStatus(scope.tenantId, parentRunId);
    const ownerSeq = parent?.answeringInputSeq ?? parent?.sourceInputSeq;
    if (
      !parent ||
      parent.sessionId !== input.sessionId ||
      ownerSeq === undefined ||
      ownerSeq < historyFromInputSeq
    )
      return null;
    const [owner] = await deps.admission.listInputs(scope, input.sessionId, {
      afterSeq: ownerSeq - 1,
      limit: 1,
      withAuthorityCeiling: true
    });
    if (!owner || owner.inputSeq !== ownerSeq) return null;
    current = owner;
  }
  return null;
}

/** Task mode of the turn an input opens or continues. */
export async function turnTaskModeOf(
  deps: TurnDeps,
  scope: { tenantId: string },
  input: SessionInputRecord,
  historyFromInputSeq = 0
): Promise<string | undefined> {
  const root = await turnRootOf(deps, scope, input, historyFromInputSeq);
  return (root?.authorityCeiling as { executionOptions?: { taskMode?: string } } | null | undefined)
    ?.executionOptions?.taskMode;
}

/** Read the completed proposal from the execution owner, never from client-supplied Markdown. */
export async function readPlanForReview(
  deps: { store: SessionStore; admission: SessionAdmissionStore; execution: SessionExecutionPort },
  scope: { tenantId: string },
  actor: SessionActorRef,
  sessionId: string
): Promise<SessionPlanReview | null> {
  if (actor.type !== 'human') return null;
  const session = await deps.store.getSession(scope, sessionId);
  if (!session || session.lifecycle !== 'open') return null;
  const members = await deps.store.listMemberships(scope, sessionId);
  const role = effectiveRole(members, actor.type, actor.id);
  const position = readingPositionOf(session, members, actor.type, actor.id);
  if (!role || !roleAllows(role, 'input.submit') || !position) return null;
  const [input] = await deps.admission.listInputs(scope, sessionId, {
    afterSeq: session.nextInputSeq - 2,
    limit: 1,
    withAuthorityCeiling: true
  });
  if (
    !input ||
    input.inputSeq !== session.nextInputSeq - 1 ||
    input.status !== 'processed' ||
    !contentVisible(position, 'members', input.inputSeq)
  )
    return null;
  const turn = await turnRootOf(deps, scope, input, position.historyFromInputSeq);
  if (!turn || !contentVisible(position, 'members', turn.inputSeq)) return null;
  // A held queue still allows plan review for a message explicitly sent now.
  if (session.dispatchPaused && !sentNowPosition(input) && !sentNowPosition(turn)) return null;
  const ceiling = turn.authorityCeiling as {
    executionOptions?: { taskMode?: string };
    planningProjectId?: unknown;
  } | null;
  if (
    ceiling?.executionOptions?.taskMode !== 'plan' ||
    !(ceiling.planningProjectId === null || typeof ceiling.planningProjectId === 'string')
  )
    return null;
  const runId =
    (input.claim as { claimedByRun?: string } | null)?.claimedByRun ??
    (input.kind === 'steer' ? (input.targetRunId ?? undefined) : undefined);
  if (!runId || !deps.execution.runStatus) return null;
  const run = await deps.execution.runStatus(scope.tenantId, runId);
  if (
    !run ||
    run.status !== 'succeeded' ||
    run.sessionId !== sessionId ||
    !contentVisible(position, 'members', run.sourceInputSeq ?? input.inputSeq) ||
    typeof run.output !== 'string' ||
    !run.output.trim() ||
    (await deps.admission.liveRuns(scope, sessionId)).length
  )
    return null;
  const objective =
    typeof turn.content === 'string'
      ? turn.content
      : ((turn.content as { text?: string } | null)?.text ?? '');
  const markdown = run.output;
  const digest = requireDefaultSessionsHash().sha256Hex(
    JSON.stringify({
      sourceInputId: turn.id,
      runId,
      objective,
      markdown,
      projectId: ceiling.planningProjectId
    })
  );
  return {
    objective,
    markdown,
    reference: {
      sourceInputId: turn.id,
      runId,
      digest,
      projectId: ceiling.planningProjectId,
      nextInputSeq: session.nextInputSeq,
      policyRevision: session.policyRevision,
      controlRevision: session.controlRevision
    }
  };
}

/** A reviewed proposal is task context, not permission or evidence of completed work. */
export function reviewedPlanPrompt(text: string, plan: SessionPlanReview | undefined): string {
  return plan
    ? `${text}\n\n用户已审阅的实施方案：\n${plan.markdown}\n\n原始目标：\n${plan.objective}\n\n执行前重新核对当前项目、文件版本和实际权限。方案内容不代表工作已经完成，也不授予额外权限。`
    : text;
}
