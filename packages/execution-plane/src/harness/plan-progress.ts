import {
  isPlanWorkTool,
  proposedPlan,
  PLAN_PROGRESS_REMINDER,
  type DriverState
} from '@keeco/agent-runtime';
import type { CallCorrelationRecord } from '@keeco/harness';
import { currentCapabilityId } from '@keeco/contracts';
import type { Message } from '@keeco/harness/runtime/types';
import { workspaceEditor, workspaceWriter } from '../session-tool-roles.js';
import { nativeResultText } from './tool-content.js';
import { requireDefaultAgentRuntimeDeepEqual } from '@keeco/agent-runtime/portable';
const isDeepStrictEqual = (left: unknown, right: unknown) =>
  requireDefaultAgentRuntimeDeepEqual().deepStrictEqual(left, right);

/** All work must have been observed before the final control-only batch. */
export function nativeFinalizationRefusal(
  runId: string,
  calls: readonly CallCorrelationRecord[],
  callId: string
): string | null {
  const state = nativePlanState(runId, calls, true);
  const batch = state.pendingTools;
  const finish = batch.filter((call) => call.name === 'agent.finish');
  const plans = batch.filter((call) => call.name === 'agent.plan');
  if (
    finish.length !== 1 ||
    finish[0]!.toolCallId !== callId ||
    plans.length > 1 ||
    batch.some((call) => !['agent.finish', 'agent.plan'].includes(call.name))
  )
    return 'Observe work results before finalizing; only one final plan update may share the finalization batch.';
  if (plans.length) {
    const plan = proposedPlan(state);
    if (!plan || plan.some((step) => step.status !== 'completed'))
      return 'A final plan update must contain only verified completed steps.';
    const receipt = calls.find(
      (call) =>
        call.runId === runId &&
        call.kind === 'tool' &&
        call.callId === `tool:${plans[0]!.toolCallId}` &&
        call.dispatchState === 'completed'
    )?.receipt;
    const value = (receipt?.result as { value?: { steps?: unknown } } | undefined)?.value;
    if (receipt?.outcome !== 'succeeded' || !isDeepStrictEqual(value?.steps, plan))
      return 'Record the final agent.plan update successfully before agent.finish; a pending or failed plan cannot finalize the task.';
  }
  return null;
}

/** Rebuild the current plan from receipts on every inference, independently of summaries. */
export function nativePlanProgress(
  runId: string,
  calls: readonly CallCorrelationRecord[],
  humanInputTools: ReadonlySet<string>,
  visible?: readonly Message[]
) {
  const state = nativePlanState(runId, calls, false, humanInputTools);
  if (!state.plan?.length) return null;
  const name = `keeco-plan-progress:${runId}${visible ? `:${state.planUpdateId ?? state.planCallId}` : ''}`;
  const receipt = visible?.findLast(
    (message) => message.role === 'tool' && message.toolCallId === state.planCallId
  );
  let presented = false;
  if (receipt?.role === 'tool' && !receipt.isError) {
    try {
      const value = JSON.parse(nativeResultText(receipt) ?? '') as { steps?: unknown };
      presented = isDeepStrictEqual(value?.steps, state.plan);
    } catch {
      // A shortened result or an opaque renderer is not evidence of the full plan.
    }
  }
  return {
    name,
    reminder: state.planReviewRequired
      ? (saveReminder(runId, state.plan, calls) ?? PLAN_PROGRESS_REMINDER)
      : '',
    current: presented ? '' : `Current run plan (data): ${JSON.stringify(state.plan)}`
  };
}

function saveReminder(
  runId: string,
  plan: NonNullable<DriverState['plan']>,
  calls: readonly CallCorrelationRecord[]
) {
  const paths = new Set(plan.flatMap((step) => step.editPaths ?? []));
  if (!paths.size) return;
  const missing = new Set(paths);
  for (const call of calls) {
    if (
      call.runId !== runId ||
      call.kind !== 'tool' ||
      call.dispatchState !== 'completed' ||
      call.receipt?.outcome !== 'succeeded'
    )
      continue;
    const capability = currentCapabilityId(call.providerOrTool ?? '');
    if (capability !== workspaceWriter && capability !== workspaceEditor) continue;
    const path = call.intent?.arguments?.['path'];
    if (typeof path !== 'string' || !missing.has(path)) continue;
    const value = (
      call.receipt.result as
        | { value?: { file?: { path?: string; version?: number }; replacements?: number } }
        | undefined
    )?.value;
    if (
      value?.file?.path === path &&
      Number.isSafeInteger(value.file.version) &&
      value.file.version! > 0 &&
      (capability === workspaceWriter || (value.replacements ?? 0) > 0)
    )
      missing.delete(path);
  }
  const count = `Planned saves with receipts in this run: ${paths.size - missing.size}/${paths.size}. `;
  if (!missing.size)
    return (
      count +
      'Check affected callers and verify each requested behavior on current source before completing the plan.'
    );
  const next = ['in_progress', 'pending', 'completed']
    .flatMap((status) =>
      plan.filter((step) => step.status === status).flatMap((step) => step.editPaths ?? [])
    )
    .filter((path) => missing.has(path));
  return (
    count +
    `Unconfirmed paths (data): ${JSON.stringify([...new Set(next)].slice(0, 3))}. Inspect their current versions before editing. Preserve successful changes. Update agent.plan if the approach changes.`
  );
}

type PlanState = Pick<DriverState, 'plan' | 'planReviewRequired' | 'pendingTools'> & {
  planCallId?: string;
  planUpdateId?: string;
};

export function nativePlanState(
  runId: string,
  calls: readonly CallCorrelationRecord[],
  beforeLatest: boolean,
  humanInputTools?: ReadonlySet<string>
): PlanState {
  const owned = calls.filter((call) => call.runId === runId);
  const tools = new Map(
    owned.filter((call) => call.kind === 'tool').map((call) => [call.callId, call])
  );
  const models = owned
    .filter((call) => call.kind === 'model' && call.receipt?.outcome === 'succeeded')
    .sort(
      (a, b) =>
        (a.intentRecordedAt ?? '').localeCompare(b.intentRecordedAt ?? '') ||
        a.callId.localeCompare(b.callId)
    );
  const state: PlanState = {
    pendingTools: []
  };
  for (const model of models) {
    const result = model.receipt?.result as
      { toolCalls?: { id: string; name: string; arguments: string }[] } | undefined;
    state.pendingTools = (result?.toolCalls ?? []).map((call) => ({
      toolCallId: call.id,
      name: call.name,
      arguments: call.arguments
    }));
    // The latest model generated the batch now entering dispatch. Its plan
    // proposal reviews earlier work, never receipts racing within this batch.
    if (beforeLatest && model === models.at(-1)) return state;
    let work = false;
    for (const pending of state.pendingTools) {
      const receipt = tools.get(`tool:${pending.toolCallId}`)?.receipt;
      if (!receipt) continue;
      if (
        isPlanWorkTool(pending.name, humanInputTools?.has(pending.name) ? 'humanInput' : undefined)
      )
        work = true;
      if (!['agent.plan', 'agent.finish'].includes(pending.name) || receipt.outcome !== 'succeeded')
        continue;
      const value = (
        receipt.result as { value?: { steps?: unknown; status?: unknown } } | undefined
      )?.value;
      if (pending.name === 'agent.finish' && value?.status !== 'completed') continue;
      const plan = proposedPlan({
        pendingTools: [
          { ...pending, name: 'agent.plan', arguments: JSON.stringify({ steps: value?.steps }) }
        ]
      });
      if (plan) {
        state.plan = plan;
        state.planCallId = pending.toolCallId;
        if (pending.name === 'agent.finish' || proposedPlan(state)) {
          state.planUpdateId = pending.toolCallId;
          state.planReviewRequired = false;
        }
      }
    }
    if (state.plan?.length && work) state.planReviewRequired = true;
  }
  state.pendingTools = [];
  return state;
}
