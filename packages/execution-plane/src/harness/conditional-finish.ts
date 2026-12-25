import { REPEATED_VOID_FINISH, type CallCorrelationRecord } from '@keeco/harness';
import {
  compareValues,
  valueAt,
  type ToolExecutionFailure,
  type ToolExecutionResult
} from '@keeco/harness/runtime/tools';
import { finishConditionSchema } from '@keeco/plugin-platform/composition/portable';
import { nativeFinalizationRefusal, nativePlanState } from './plan-progress.js';

/** Calls that belong to the conversation itself, or that only read behind a write-like declaration. */
const conversationCalls = new Set(['session.title', 'session.question', 'agent.executePlan']);

/** Added to a write whose read-back can settle the turn. */
export const conditionalFinishHint =
  ' If this call covers the entire request, including all items of a batch, send agent.finish with ifVerified: {} immediately after it in the SAME response. Put extra result constraints in ifVerified.expect.';

export function finishConditionOf(name: string, args: unknown) {
  if (name !== 'agent.finish' || !args || typeof args !== 'object') return;
  return finishConditionSchema.safeParse((args as { ifVerified?: unknown }).ifVerified).data;
}

/** Why this finish may not end the turn, as the failed result the model receives. */
export function finishRefusal(input: {
  runId: string;
  calls: readonly CallCorrelationRecord[];
  callId: string;
  args: unknown;
  /** Whether the tool's owner can prove all of this exact call by reading it back. */
  settles: (tool: string, args: unknown, value: unknown) => boolean;
  /** The user has said something the model has not seen. */
  interrupted: boolean;
}): { outcome: 'failed' | 'cancelled'; result: ToolExecutionFailure } | undefined {
  const { runId, callId } = input;
  const calls = input.calls.filter((call) => call.runId === runId);
  const before = nativePlanState(runId, calls, true);
  const batch = before.pendingTools;
  const condition = finishConditionOf('agent.finish', input.args);
  // A finish on its own follows results the model has already seen.
  if (!condition) {
    if (input.interrupted)
      return refusal(
        'cancelled',
        UNMET,
        'This finish was voided. Address the new user input before finishing.'
      );
    const message = nativeFinalizationRefusal(runId, calls, callId);
    return message ? refusal('failed', 'finalization_batch_invalid', message) : undefined;
  }
  const [first, last] = batch;
  if (batch.length !== 2 || last!.toolCallId !== callId || first!.name.startsWith('agent.'))
    return refusal(
      'failed',
      'finalization_batch_invalid',
      'With ifVerified, agent.finish must come last and directly after exactly one write. Observe these results, then finish without ifVerified.'
    );

  const tools = calls.filter((call) => call.kind === 'tool' && call.callId !== `tool:${callId}`);
  const write = tools.find((call) => call.callId === `tool:${first!.toolCallId}`);
  const result = write?.receipt?.result as ToolExecutionResult | undefined;
  const unmet: string[] = [];
  const unverified: string[] = [];
  if (write?.receipt?.outcome === 'external-unknown')
    unverified.push('the outcome of the write is unknown');
  else if (write?.receipt?.outcome !== 'succeeded' || !result || result.isError)
    unmet.push('the write did not take effect');
  else if (result.verification?.outcome === 'incomplete')
    unmet.push('reading the write back does not show what was asked');
  else if (
    result.verification?.outcome !== 'verified' ||
    write.dispatchState !== 'completed' ||
    write.providerOrTool !== first!.name ||
    !write.intent ||
    write.intent.notDispatched ||
    write.intent.sideEffect === 'none' ||
    !input.settles(write.providerOrTool, write.intent.arguments, result.value)
  )
    unverified.push('reading the write back does not prove all of it');
  else
    for (const { field, is, value } of condition.expect ?? []) {
      const actual = valueAt(result.value, field);
      const order = compareValues(actual, value);
      if (actual === undefined || (order === undefined && is !== 'equal'))
        unverified.push(`${field} cannot be compared with ${JSON.stringify(value)}`);
      else if (!(is === 'equal' ? order === 0 : is === 'atMost' ? order! <= 0 : order! >= 0))
        unmet.push(
          `${field} is ${JSON.stringify(actual)}, required ${is} ${JSON.stringify(value)}`
        );
    }
  if (before.plan?.some((step) => step.status !== 'completed'))
    unmet.push('the plan still has unfinished steps');
  const others = tools.filter((call) => call !== write);
  if (
    others.some(
      (call) => call.dispatchState !== 'completed' || call.receipt?.outcome === 'external-unknown'
    )
  )
    unmet.push('an earlier operation has no known outcome yet');
  // One write per task: several usually mean several requests, and the host cannot tell which are left.
  // A delegation is such a write too, so none can still be running.
  if (
    others.some(
      (call) =>
        call.receipt?.outcome === 'succeeded' &&
        call.intent?.sideEffect !== 'none' &&
        !conversationCalls.has(call.intent?.executionPin?.capability ?? call.providerOrTool)
    )
  )
    unmet.push('this task has already made another change');
  if (input.interrupted) unmet.push('the user has added something');
  if (!unmet.length && !unverified.length) return;

  const voidedBefore = others.some((call) =>
    [UNMET, REPEATED_VOID_FINISH].includes(
      (call.receipt?.result as ToolExecutionResult | undefined)?.error?.info?.code ?? ''
    )
  );
  const proven = result?.verification?.outcome === 'verified';
  return refusal(
    'cancelled',
    voidedBefore && !proven ? REPEATED_VOID_FINISH : UNMET,
    [
      'This finish was voided and its summary was not shown.',
      ...(unmet.length ? [`Not met: ${unmet.join('; ')}.`] : []),
      ...(unverified.length
        ? [
            `Not verified: ${unverified.join('; ')}. Read the current state, or say in the reply what was not verified.`
          ]
        : []),
      'Handle this first, then finish without ifVerified.'
    ].join(' ')
  );
}

const UNMET = 'finish_condition_unmet';
const refusal = (outcome: 'failed' | 'cancelled', code: string, message: string) => ({
  outcome,
  result: {
    isError: true as const,
    error: { message, info: { name: 'FinishRefused', code } },
    content: [{ type: 'text' as const, text: message }]
  }
});
