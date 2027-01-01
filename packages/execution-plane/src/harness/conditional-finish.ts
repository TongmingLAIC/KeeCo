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
      return refusal('cancelled', UNMET, '本次结束已作废。请先处理新的用户输入再结束。');
    const message = nativeFinalizationRefusal(runId, calls, callId);
    return message ? refusal('failed', 'finalization_batch_invalid', message) : undefined;
  }
  const [first, last] = batch;
  if (batch.length !== 2 || last!.toolCallId !== callId || first!.name.startsWith('agent.'))
    return refusal(
      'failed',
      'finalization_batch_invalid',
      '使用 ifVerified 时，agent.finish 必须位于最后一次且紧跟在唯一一次写入之后。请观察这些结果，然后不带 ifVerified 结束。'
    );

  const tools = calls.filter((call) => call.kind === 'tool' && call.callId !== `tool:${callId}`);
  const write = tools.find((call) => call.callId === `tool:${first!.toolCallId}`);
  const result = write?.receipt?.result as ToolExecutionResult | undefined;
  const unmet: string[] = [];
  const unverified: string[] = [];
  if (write?.receipt?.outcome === 'external-unknown') unverified.push('写入结果未知');
  else if (write?.receipt?.outcome !== 'succeeded' || !result || result.isError)
    unmet.push('写入未生效');
  else if (result.verification?.outcome === 'incomplete') unmet.push('回读结果未显示所要求的内容');
  else if (
    result.verification?.outcome !== 'verified' ||
    write.dispatchState !== 'completed' ||
    write.providerOrTool !== first!.name ||
    !write.intent ||
    write.intent.notDispatched ||
    write.intent.sideEffect === 'none' ||
    !input.settles(write.providerOrTool, write.intent.arguments, result.value)
  )
    unverified.push('回读结果无法证明全部内容');
  else
    for (const { field, is, value } of condition.expect ?? []) {
      const actual = valueAt(result.value, field);
      const order = compareValues(actual, value);
      if (actual === undefined || (order === undefined && is !== 'equal'))
        unverified.push(`${field} 无法与 ${JSON.stringify(value)} 比较`);
      else if (!(is === 'equal' ? order === 0 : is === 'atMost' ? order! <= 0 : order! >= 0))
        unmet.push(`${field} 为 ${JSON.stringify(actual)}，要求 ${is} ${JSON.stringify(value)}`);
    }
  if (before.plan?.some((step) => step.status !== 'completed')) unmet.push('计划仍有未完成的步骤');
  const others = tools.filter((call) => call !== write);
  if (
    others.some(
      (call) => call.dispatchState !== 'completed' || call.receipt?.outcome === 'external-unknown'
    )
  )
    unmet.push('先前的操作尚无已知结果');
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
    unmet.push('此任务已经进行了另一项更改');
  if (input.interrupted) unmet.push('用户新增了内容');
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
      '本次结束已作废，其摘要未显示。',
      ...(unmet.length ? [`未满足：${unmet.join('; ')}。`] : []),
      ...(unverified.length
        ? [`未验证：${unverified.join('; ')}。请读取当前状态，或在回复中说明未验证的内容。`]
        : []),
      '请先处理这些内容，然后不带 ifVerified 结束。'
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
