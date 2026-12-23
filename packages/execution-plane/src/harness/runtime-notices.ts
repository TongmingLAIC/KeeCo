import type { CallCorrelationRecord } from '@keeco/harness';
import type { SessionEvent } from '@keeco/harness/runtime/session';
import type { ContextSnapshotSection, Message } from '@keeco/harness/runtime/types';
import { toolLoopReminder } from '@keeco/harness';
import { lookupReminder } from './lookup.js';
import { nativePlanProgress } from './plan-progress.js';
import { nativeProgressReminder } from './progress-reminder.js';

interface ReminderInput {
  runId: string;
  calls: readonly CallCorrelationRecord[];
  humanInputTools: ReadonlySet<string>;
  lookupEvents: readonly SessionEvent[] | undefined;
  briefLookups?: boolean;
  reportProgress: boolean;
  /** The live session log, newest last. */
  sessionEvents: readonly SessionEvent[];
}

type History =
  | { messages: readonly Message[]; events: readonly SessionEvent[] }
  | { remindedAt: number | undefined; remember: (at: number) => void };

export function runtimeReminders(input: ReminderInput, history: History, now = Date.now()) {
  const { runId, calls, humanInputTools } = input;
  const visible = 'messages' in history ? history.messages : undefined;
  const previous = (name: string) =>
    visible?.findLastIndex(
      (message) =>
        message.role === 'user' &&
        message.source.kind === 'runtime-notice' &&
        message.source.version === 1 &&
        message.source.name === name
    ) ?? -1;
  const sections: ContextSnapshotSection[] = [];
  const add = (name: string, text: string) => {
    if (!text) return;
    const prior = visible?.[previous(name)]?.content[0];
    if (prior?.type !== 'text' || prior.text !== text) sections.push({ name, text });
  };
  const plan = nativePlanProgress(runId, calls, humanInputTools, visible);
  if (plan) {
    if (visible) {
      add(plan.name, plan.current);
      add(`${plan.name}:review`, plan.reminder);
    } else add(plan.name, [plan.reminder, plan.current].filter(Boolean).join('\n'));
  } else if (input.lookupEvents) {
    const hint = lookupReminder(runId, input.lookupEvents, calls, input.briefLookups);
    if (hint) add(`keeco-lookup:${runId}`, hint);
  }
  const looping = toolLoopReminder(input.sessionEvents);
  if (looping) add(`keeco-tool-loop:${runId}`, looping);
  if (!input.reportProgress) return sections;
  const name = `keeco-progress-reminder:${runId}`;
  const index = previous(name);
  let remindedAt: number | undefined;
  if ('remindedAt' in history) remindedAt = history.remindedAt;
  else if (index >= 0) {
    // Rebuilding the same request must retain its original elapsed time.
    if (!history.messages.slice(index + 1).some((message) => message.role === 'assistant'))
      return sections;
    const id = history.messages[index]!.id;
    remindedAt = history.events.findLast(
      (event) => event.type === 'user/message' && event.data.id === id
    )?.time;
  }
  const progress = nativeProgressReminder(runId, calls, now, remindedAt, humanInputTools);
  if (progress) {
    if ('remember' in history) history.remember(now);
    sections.push({ name, text: progress });
  }
  return sections;
}
