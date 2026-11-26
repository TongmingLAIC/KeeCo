import type { RunRecord } from '@keeco/agent-runtime';
import type { SessionGoalCompletionReport } from '@keeco/contracts';
import {
  goalAdmissionFence,
  type SessionAdmissionStore,
  type SessionGoalStore
} from '@keeco/plugins/sessions';

/** Reject a misbound report before agent.finish closes the turn. Final
 * reconciliation still checks session fences, evidence and current authority. */
export function createGoalCompletionPreflight(options: {
  admission: Pick<SessionAdmissionStore, 'listInputs'>;
  goals: Pick<SessionGoalStore, 'getGoal'>;
}) {
  const contextRequired = () =>
    new Error(
      'goal_completion_context_required: This run has no matching authorized goal continuation. Do not copy another goal. For an ordinary request, omit goalCompletion; for goal work, resolve the current goal before claiming completion.'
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
      throw new Error(
        `goal_completion_objective_mismatch: This finish was not accepted. Keep the original goal and audit all its requirements. Correct goalCompletion.objective to the exact authorized text below, then resubmit agent.finish in this run using the original work call IDs already available here; do not rerun verified work merely to recover its IDs. Expected objective: ${JSON.stringify(goal.objective)}`
      );
  };
}
