import type { CallCorrelationRecord } from '@keeco/harness';
import { readSessionModelMessage } from '../session-messages.js';

/** Silence before the user gets a progress reminder. A short task never reaches it, so the
 * routine steps that need no prose stay quiet. */
export const PROGRESS_REMINDER_SILENCE_MS = 60_000;

interface Inference {
  /** When the request left. */
  startedAt: number;
  /** When its reply became durable, so the user could read it. */
  settledAt: number;
  /** It wrote text the user can read, or asked the user a question. */
  communicated: boolean;
}

function asksUser(call: CallCorrelationRecord, humanInputTools: ReadonlySet<string>): boolean {
  const result = call.receipt?.result as
    { toolCalls?: { name?: unknown; arguments?: unknown }[] } | undefined;
  const calls =
    call.receipt?.blocks?.filter((block) => block.type === 'tool-call') ?? result?.toolCalls;
  return (
    Array.isArray(calls) &&
    calls.some((call) => {
      const name = (call as { name?: unknown }).name;
      return typeof name === 'string' && humanInputTools.has(name);
    })
  );
}

/** The run's settled inferences in order. A review of a tool result is not a turn the user follows. */
function inferences(
  runId: string,
  calls: readonly CallCorrelationRecord[],
  humanInputTools: ReadonlySet<string>
): Inference[] {
  return calls
    .filter(
      (call) =>
        call.runId === runId &&
        call.kind === 'model' &&
        call.dispatchState === 'completed' &&
        call.receipt &&
        call.requestPurpose !== 'tool-review' &&
        call.modelInput?.request.purpose !== 'tool-review'
    )
    .sort(
      (a, b) =>
        (a.intentRecordedAt ?? a.receiptRecordedAt ?? '').localeCompare(
          b.intentRecordedAt ?? b.receiptRecordedAt ?? ''
        ) || a.callId.localeCompare(b.callId)
    )
    .flatMap((call) => {
      const startedAt = Date.parse(call.intentRecordedAt ?? '');
      const settledAt = Date.parse(call.receiptRecordedAt ?? call.intentRecordedAt ?? '');
      if (!Number.isFinite(startedAt) || !Number.isFinite(settledAt)) return [];
      const message = readSessionModelMessage(call);
      return [
        {
          startedAt,
          settledAt,
          communicated:
            !!message?.text.trim() ||
            !!message?.reasoningSummary?.trim() ||
            asksUser(call, humanInputTools)
        }
      ];
    });
}

/** Rebuilt from the run's own receipts on every inference, like the plan reminder.
 * It fires once at least one silent inference follows the last word the user could read and
 * the silence has lasted PROGRESS_REMINDER_SILENCE_MS. `remindedAt` is when this run was last
 * reminded, so the reminder repeats no sooner than a full span after it.
 * Text beside only a routine lookup is not published, so it does not count as heard. */
export function nativeProgressReminder(
  runId: string,
  calls: readonly CallCorrelationRecord[],
  now = Date.now(),
  remindedAt?: number,
  humanInputTools: ReadonlySet<string> = new Set()
): string | null {
  const steps = inferences(runId, calls, humanInputTools);
  const heard = steps.findLastIndex((step) => step.communicated);
  const silent = steps.slice(heard + 1);
  if (!silent.length) return null;
  const since = steps[heard]?.settledAt ?? silent[0]!.startedAt;
  // The last reminder starts a new silence span only once an inference has set out after it.
  // Until then the request it belongs to is assembled again and keeps its reminder.
  const reminded =
    remindedAt !== undefined && silent.some((step) => step.startedAt >= remindedAt)
      ? remindedAt
      : undefined;
  if (now - Math.max(since, reminded ?? 0) < PROGRESS_REMINDER_SILENCE_MS) return null;
  const seconds = Math.max(1, Math.round((now - since) / 1000));
  return (
    `Progress reminder: about ${seconds} seconds of this task have passed without a word the user can read. ` +
    'Operation rows only summarize tool activity. If there is a finding, a change of plan or a next step ' +
    "worth knowing, state it in one or two plain sentences in the user's language alongside your next " +
    'work calls (never with agent.finish), then continue. Routine steps still need no prose.'
  );
}
