import type { SessionItemView } from '@keeco/contracts';
import type { SessionViewState } from './sessionReducer';

/** An assistant's proposal for how to carry the person's task; the person decides. */
export interface TaskHandoffView {
  itemId: string;
  runId: string;
  inputSeq: number;
  mode: 'plan' | 'execute' | 'goal';
  task: string;
  reason?: string;
}

const payloadOf = (item: SessionItemView): Record<string, unknown> =>
  item.payload && typeof item.payload === 'object' ? (item.payload as Record<string, unknown>) : {};

const labels: Record<TaskHandoffView['mode'], string> = {
  plan: '助手建议先制定方案',
  execute: '助手建议开始执行',
  goal: '助手建议设为目标'
};

/** Source phrase of a proposal's label; translate it with the interface catalog. */
export const taskHandoffLabel = (mode: TaskHandoffView['mode']): string => labels[mode];

/** The person's own words, as opposed to input a host or agent carried for them. */
const personAuthored = (item: SessionItemView | undefined): boolean =>
  item?.kind === 'user_message' &&
  (payloadOf(item)['origin'] === undefined || payloadOf(item)['origin'] === 'question-answer');

export function taskHandoffOf(item: SessionItemView): TaskHandoffView | null {
  if (item.kind !== 'notice') return null;
  const payload = payloadOf(item);
  const mode = payload['mode'];
  const task = payload['task'];
  if (
    payload['kind'] !== 'task-handoff' ||
    (mode !== 'plan' && mode !== 'execute' && mode !== 'goal') ||
    typeof task !== 'string' ||
    !task.trim() ||
    typeof payload['runId'] !== 'string' ||
    typeof payload['inputSeq'] !== 'number'
  )
    return null;
  const reason = payload['reason'];
  return {
    itemId: item.itemId,
    runId: payload['runId'],
    inputSeq: payload['inputSeq'],
    mode,
    task,
    ...(typeof reason === 'string' && reason.trim() ? { reason } : {})
  };
}

/** The latest proposal that the person has not yet answered with a message of their own. */
export function pendingTaskHandoff(state: SessionViewState): TaskHandoffView | null {
  let latest: TaskHandoffView | null = null;
  for (const item of Object.values(state.items)) {
    const handoff = item.kind === 'notice' ? taskHandoffOf(item) : null;
    if (handoff && (!latest || handoff.inputSeq > latest.inputSeq)) latest = handoff;
  }
  if (!latest) return null;
  const pending: TaskHandoffView = latest;
  const answered = state.inputs.some(
    (input) =>
      input.inputSeq > pending.inputSeq &&
      input.kind !== 'context' &&
      // An input without a loaded item cannot be proven to be anyone else's.
      (!state.items['input:' + input.id] || personAuthored(state.items['input:' + input.id]))
  );
  return answered ? null : pending;
}
