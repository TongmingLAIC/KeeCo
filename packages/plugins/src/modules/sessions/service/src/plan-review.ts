import { requireDefaultSessionsHash } from './platform-hash.js';
import type { SessionPlanReview } from '@keeco/contracts';
import type { SessionActorRef, SessionAdmissionStore } from './admission.js';
import type { SessionStore } from './ports.js';
import type { SessionExecutionPort } from './service.js';
import { effectiveRole, roleAllows } from './domain.js';
import { readingPositionOf, contentVisible } from './policy.js';

/** Read the completed proposal from the execution owner, never from client-supplied Markdown. */
export async function readPlanForReview(
  deps: { store: SessionStore; admission: SessionAdmissionStore; execution: SessionExecutionPort },
  scope: { tenantId: string },
  actor: SessionActorRef,
  sessionId: string
): Promise<SessionPlanReview | null> {
  if (actor.type !== 'human') return null;
  const session = await deps.store.getSession(scope, sessionId);
  if (!session || session.lifecycle !== 'open' || session.dispatchPaused) return null;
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
  const ceiling = input.authorityCeiling as {
    executionOptions?: { taskMode?: string };
    planningProjectId?: unknown;
  } | null;
  if (
    ceiling?.executionOptions?.taskMode !== 'plan' ||
    !(ceiling.planningProjectId === null || typeof ceiling.planningProjectId === 'string')
  )
    return null;
  const runId = (input.claim as { claimedByRun?: string } | null)?.claimedByRun;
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
    typeof input.content === 'string'
      ? input.content
      : ((input.content as { text?: string } | null)?.text ?? '');
  const markdown = run.output;
  const digest = requireDefaultSessionsHash().sha256Hex(
    JSON.stringify({
      sourceInputId: input.id,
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
      sourceInputId: input.id,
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
