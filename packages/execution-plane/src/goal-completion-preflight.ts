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
        `Cite the selected version of ${JSON.stringify(attachmentId)} with ${acceptance?.purpose} evidence${Array.isArray(item.pages) ? ' for the requested pages' : ' and wholeAttachment'}. Read any missing pages before finishing.`
      );
    return { ...item, contentDigest: digest ?? claims[0]?.contentDigest };
  });
  if (!criteria.length)
    throw new GoalCompletionError(
      'goal_verification_required',
      'Cite a current successful verification. Observations alone cannot establish this goal.'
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
      'This run has no matching authorized goal continuation. Do not copy another goal. For an ordinary request, omit goalCompletion; for goal work, resolve the current goal before claiming completion.'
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
        `This finish was not accepted. Keep the original goal and audit all its requirements. Correct goalCompletion.objective to the exact authorized text below, then resubmit agent.finish in this run using the original work call IDs already available here; do not rerun verified work merely to recover its IDs. Expected objective: ${JSON.stringify(goal.objective)}`
      );
    return goalCompletionScope(goal, report, goalAttachmentFacts(context).goalAttachmentVersions);
  };
}
