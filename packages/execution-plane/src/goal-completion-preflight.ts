import type { RunRecord, RunSessionContext } from '@keeco/agent-runtime';
import type { SessionGoalAcceptance, SessionGoalCompletionReport } from '@keeco/contracts';
import {
  goalAdmissionFence,
  resolveGoalAcceptance,
  type SessionAdmissionStore,
  type SessionGoalStore
} from '@keeco/session/portable';
import { GoalCompletionError } from '@keeco/plugins/composition/libraries/evidence/goal-completion-evidence';
import { type SessionGoalRecord } from '@keeco/session';
import type { RunFacts } from './session-advance.js';

/** Only retain versions prepared by the host. Supplying media to a model proves no pages. */
export function goalAttachmentFacts(
  context: RunSessionContext
): Pick<RunFacts, 'goalAttachmentVersions'> {
  if (!context.goalContinuation || !context.sections) return {};
  const goalAttachmentVersions = context.sections.flatMap((section) =>
    section.role === 'input'
      ? (section.contentParts ?? []).flatMap((part) =>
          part.type !== 'native' && part.source?.kind === 'attachment' && part.source.digest
            ? [
                {
                  attachmentId: part.source.attachmentId,
                  contentDigest: part.source.digest,
                  name: part.source.name ?? (part.type === 'text' ? undefined : part.name)
                }
              ]
            : []
        )
      : []
  );
  return { goalAttachmentVersions };
}

export function goalCompletionScope(
  goal: SessionGoalRecord,
  report: SessionGoalCompletionReport,
  versions: RunFacts['goalAttachmentVersions']
): SessionGoalAcceptance | undefined {
  const selected = goal.authorization?.execution?.attachmentVersionIds ?? [];
  const acceptance = resolveGoalAcceptance(
    goal.objective,
    selected,
    goal.authorization?.acceptance,
    versions
  );
  const criteria = report.criteria.filter(
    (item) => acceptance?.purpose === 'observation' || item.purpose !== 'observation'
  );
  const attachments = (acceptance?.attachments ?? []).map((item) => {
    const { attachmentId } = item;
    const pinned = versions?.filter((version) => version.attachmentId === attachmentId);
    const digest = item.contentDigest ?? pinned?.[0]?.contentDigest;
    const claims = criteria.flatMap(({ wholeAttachment }) =>
      wholeAttachment?.attachmentId === attachmentId ? [wholeAttachment] : []
    );
    if (
      !selected.includes(attachmentId) ||
      (pinned && (!pinned.length || pinned.some((version) => version.contentDigest !== digest))) ||
      (!Array.isArray(item.pages) && !claims.length) ||
      claims.some((claim) => claim.contentDigest !== (digest ?? claims[0]?.contentDigest))
    )
      throw new GoalCompletionError(
        'goal_attachment_coverage_incomplete',
        `请以 ${acceptance?.purpose} 证据引用所选版本的 ${JSON.stringify(attachmentId)}${Array.isArray(item.pages) ? '（针对所请求的页面）' : '和 wholeAttachment'}。请在完成前读取所有缺失的页面。`
      );
    return { ...item, contentDigest: digest ?? claims[0]?.contentDigest };
  });
  if (!criteria.length)
    throw new GoalCompletionError(
      'goal_verification_required',
      '请引用当前成功的验证结果。仅凭观察无法证明此目标已完成。'
    );
  return acceptance ? { ...acceptance, attachments } : undefined;
}

/** Reject a misbound report before agent.finish closes the turn. Final
 * reconciliation still checks session fences, evidence and current authority. */
export function createGoalCompletionPreflight(options: {
  admission: Pick<SessionAdmissionStore, 'listInputs'>;
  goals: Pick<SessionGoalStore, 'getGoal'>;
}) {
  const contextRequired = () =>
    new GoalCompletionError(
      'goal_completion_context_required',
      '本次运行没有匹配的已授权目标续接。不要复制其他目标。普通请求请省略 goalCompletion；目标工作请在宣告完成前先解析当前目标。'
    );
  return async (run: RunRecord, report: SessionGoalCompletionReport, signal?: AbortSignal) => {
    signal?.throwIfAborted();
    const context = run.input.sessionContext;
    if (!context?.answeringInputSeq || run.runRole === 'child') throw contextRequired();
    const scope = { tenantId: run.tenantId };
    const [input] = await options.admission.listInputs(scope, context.sessionId, {
      afterSeq: context.answeringInputSeq - 1,
      limit: 1,
      withAuthorityCeiling: true
    });
    const claim = input?.claim as { claimedByRun?: unknown } | undefined;
    const fence =
      input &&
      goalAdmissionFence({
        type: input.actorType,
        id: input.actorId,
        authorityCeiling: input.authorityCeiling
      });
    if (
      !input ||
      input.inputSeq !== context.answeringInputSeq ||
      input.kind !== 'advance' ||
      claim?.claimedByRun !== run.id ||
      !fence
    )
      throw contextRequired();
    const goal = await options.goals.getGoal(scope, context.sessionId, fence.goalId);
    signal?.throwIfAborted();
    if (
      !goal ||
      goal.tenantId !== run.tenantId ||
      goal.sessionId !== context.sessionId ||
      !goal.authorization ||
      !['active', 'budget_exhausted'].includes(goal.status)
    )
      throw contextRequired();
    if (report.objective !== goal.objective)
      throw new GoalCompletionError(
        'goal_completion_objective_mismatch',
        `此次完成未被接受。请保留原始目标并逐项核对所有要求。把 goalCompletion.objective 改为下方精确的已授权文本，然后在本运行中使用已有的原始工作调用 ID 重新提交 agent.finish；不要仅为找回这些 ID 而重跑已验证的工作。期望目标：${JSON.stringify(goal.objective)}`
      );
    return goalCompletionScope(goal, report, goalAttachmentFacts(context).goalAttachmentVersions);
  };
}
