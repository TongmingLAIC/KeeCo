import type { PlanReadDispatchReference } from '@keeco/contracts';
import { toolUserArguments, type RunStore, type RunRecord } from '@keeco/agent-runtime';

/** Whether this Run executes a session plan that sealed `capability` as one of its reads. */
export function sealedPlanRead(run: RunRecord, capability: string): boolean {
  const fragment = run.binding?.graph?.fragment;
  return (
    fragment?.version === 'session-fragment/v1' &&
    fragment.parentRunId === (run.parentRunId ?? run.input.sessionContext?.parentRunId) &&
    Object.hasOwn(fragment.operations, capability)
  );
}

export async function observePlanRead(
  runs: Pick<RunStore, 'isDispatchCurrent' | 'listCalls' | 'revalidateSessionRun'>,
  run: RunRecord,
  capabilityId: string,
  reference: PlanReadDispatchReference
) {
  const { runId, callId, attemptId, generation, bindingDigest } = reference;
  if (
    runId !== run.id ||
    !callId.startsWith('tool:') ||
    !attemptId ||
    !run.binding ||
    generation !== run.leaseGeneration ||
    bindingDigest !== run.binding.closureDigest ||
    !sealedPlanRead(run, capabilityId) ||
    run.input.principal?.peerAccess
  )
    return null;
  const pin = run.binding.tools.find((tool) => tool.capability === capabilityId);
  const id = callId.slice(5);
  const call = (await runs.listCalls(run.id, ['dispatched'])).find(
    (entry) => entry.id === id && entry.generation === generation
  );
  return call?.sideEffect === 'none' &&
    call.capabilityId === capabilityId &&
    pin &&
    call.capabilityVersion === pin.capabilityVersion &&
    (await runs.isDispatchCurrent({ runId, callId: id, attemptId, generation, bindingDigest })) &&
    (await runs.revalidateSessionRun?.(run.id))?.ok
    ? { ...call, arguments: toolUserArguments(call.input) }
    : null;
}
