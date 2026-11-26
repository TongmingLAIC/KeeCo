import {
  foldInputProcessing,
  isRunInputProcessed,
  sealModelDispatchInput,
  validNativeModelEntry,
  type CallCorrelationRecord,
  type RunInputRecord,
  type SessionOwnershipRecord
} from '@keeco/harness';
import { agentEvents, type Agent } from '@keeco/harness/runtime/agent';
import { assembleAssistantStream, lastAssistantStreamChunk } from '@keeco/harness/runtime/models';
import type { SessionEvent, TurnEndReason } from '@keeco/harness/runtime/session';
import type { MessageId, UserMessage } from '@keeco/harness/runtime/types';
import { nativeAssistantBoundary, nativeRecoveryCallsSettled } from './native-recovery-evidence.js';

export interface NativeTurnRecoveryPlan {
  readonly turn: number;
  readonly step: number;
  readonly reason: Extract<TurnEndReason, { kind: 'completed' | 'max-tokens' }>;
  readonly finish: boolean;
  readonly restored: ReadonlySet<string>;
  readonly contexts: readonly UserMessage[];
  readonly legacyContinuationIds: readonly MessageId[];
}
const digest = (value: unknown) => sealModelDispatchInput({ value: value ?? null }).requestDigest;

/** Prove an already-consumed terminal model response. It grants no model or
 * tool dispatch: close bookkeeping, or restore work appended after the response. */
export function nativeTurnRecoveryPlan(
  ownership: SessionOwnershipRecord,
  events: readonly SessionEvent[],
  inputs: readonly RunInputRecord[],
  calls: readonly CallCorrelationRecord[]
): NativeTurnRecoveryPlan | undefined {
  if (!nativeRecoveryCallsSettled(ownership.runId, calls)) return;
  const processing = foldInputProcessing(events);
  const claimed = inputs.filter((row) => processing.unresolved.has(row.inputId));
  if (
    !claimed.length ||
    claimed.length !== processing.unresolved.size ||
    claimed.some((row) => row.recoveryRequired || isRunInputProcessed(row))
  )
    return;
  const assistant = events.findLast((event) => event.type === 'assistant/message');
  if (!assistant || assistant.type !== 'assistant/message' || assistant.data.interrupted) return;
  const { turn, step, message, stream } = assistant.data;
  const finish = lastAssistantStreamChunk(stream, 'finish')?.reason;
  if (
    !finish ||
    !['stop', 'max-tokens'].includes(finish.kind) ||
    message.content.some((block) => block.type === 'tool-call')
  )
    return;
  const boundary = nativeAssistantBoundary(ownership, events, calls, assistant);
  if (
    !boundary ||
    calls.some(
      (call) =>
        validNativeModelEntry(call.modelInput) &&
        Number((call.modelInput.request.boundary as { seq?: number } | undefined)?.seq) >=
          assistant.seq
    )
  )
    return;
  const model = calls.find(
    (call) => call.callId === `dsh:${ownership.runtimeSessionId}:boundary:${boundary.seq}`
  );
  if (
    !model ||
    model.kind !== 'model' ||
    model.receipt?.outcome !== 'succeeded' ||
    !validNativeModelEntry(model.modelInput) ||
    model.modelInput.entry.phase !== 'entered' ||
    model.modelInput.request.sessionId !== ownership.runtimeSessionId ||
    model.modelInput.request.provider !== message.source.provider ||
    model.providerOrTool !== message.source.provider ||
    model.modelInput.request.model !== message.source.model ||
    digest(model.modelInput.request.boundary) !== digest(boundary) ||
    !Array.isArray(model.modelInput.request.messages)
  )
    return;
  const result = model.receipt.result as
    { text?: unknown; reasoning?: unknown; toolCalls?: unknown; finish?: unknown } | undefined;
  if (
    !result ||
    typeof result.text !== 'string' ||
    typeof result.reasoning !== 'string' ||
    !Array.isArray(result.toolCalls) ||
    digest(result.finish) !== digest(finish)
  )
    return;
  try {
    if (digest(assembleAssistantStream(stream).blocks()) !== digest(message.content)) return;
  } catch {
    return;
  }
  const text = message.content
    .filter((block) => block.type === 'text')
    .map((block) => block.text)
    .join('');
  const reasoning = message.content
    .filter((block) => block.type === 'reasoning')
    .map((block) => block.text)
    .join('');
  if (
    text !== result.text ||
    reasoning !== result.reasoning ||
    (finish.kind !== 'max-tokens' && result.toolCalls.length !== 0)
  )
    return;
  const blocks = [
    ...message.content.filter((block) => block.type === 'reasoning'),
    ...message.content.filter((block) => block.type === 'text')
  ].filter((block) => block.text !== '');
  const recorded = model.receipt.blocks?.filter((block) => block.type !== 'tool-call') ?? [];
  if (digest(blocks) !== digest(recorded)) return;
  const messages = new Set(model.modelInput.request.messages.map(digest));
  const original = claimed.filter(
    (row) => row.sessionEventSeq !== undefined && row.sessionEventSeq <= boundary.seq
  );
  if (
    !original.length &&
    !events.some(
      (event) =>
        event.type === 'turn/end' &&
        event.data.turn === turn &&
        ['completed', 'max-tokens'].includes(event.data.reason.kind)
    )
  )
    return;
  for (const row of claimed) {
    const event = events.find((event) => event.seq === row.sessionEventSeq);
    if (
      !event ||
      event.type !== 'user/message' ||
      event.data.source.kind !== 'user' ||
      event.data.source.inputId !== row.inputId ||
      (event.seq <= boundary.seq && !messages.has(digest(event.data)))
    )
      return;
  }
  // Preserve messages consumed during a failed post-response pre-step. They
  // cannot be dropped merely because they are not RunInput user messages.
  const queues: Record<string, UserMessage[]> = { 'next-step': [], 'next-turn': [] };
  const continuations = new Map<string, UserMessage>();
  const canceled = new Set<string>();
  const turnClaims = new Set<string>();
  let currentTurn: number | undefined;
  for (const event of events) {
    if (event.type === 'turn/start') currentTurn = event.data.turn;
    if (event.type === 'turn/end') currentTurn = undefined;
    if (event.type !== 'agent/inbox/spliced') continue;
    const { target, start, removedCount, inserted, outcome } = event.data;
    const removed = queues[target]!.splice(start, removedCount ?? 0, ...inserted);
    if (outcome === 'canceled') for (const message of removed) canceled.add(message.id);
    if (currentTurn === turn && outcome !== 'canceled')
      for (const message of removed)
        if (message.source.kind === 'user' && message.source.inputId)
          turnClaims.add(message.source.inputId);
    if (event.seq > assistant.seq)
      for (const message of [...inserted, ...removed])
        if (target === 'next-step' && message.source.kind !== 'output-continuation')
          continuations.set(message.id, message);
  }
  const surfaced = new Set(
    events.flatMap((event) =>
      event.seq > assistant.seq && event.type === 'user/message' ? [event.data.id] : []
    )
  );
  const queued = new Set(
    Object.values(queues)
      .flat()
      .map((message) => message.id)
  );
  const contexts = [...continuations.values()].filter(
    (message) => !canceled.has(message.id) && !surfaced.has(message.id) && !queued.has(message.id)
  );
  const hasContinuation =
    queues['next-step']!.some((message) => message.source.kind !== 'output-continuation') ||
    [...continuations.keys()].some((id) => !canceled.has(id)) ||
    claimed.some((row) => row.sessionEventSeq !== undefined && row.sessionEventSeq > boundary.seq);
  const ended = events.some((event) => event.type === 'turn/end' && event.data.turn === turn);
  if (ended && !hasContinuation) return;
  if (
    !hasContinuation &&
    (currentTurn !== turn || original.some((row) => !turnClaims.has(row.inputId)))
  )
    return;
  if (events.some((event) => event.seq > assistant.seq && event.type === 'tool/call')) return;
  return {
    turn,
    step,
    reason: { kind: finish.kind === 'max-tokens' ? 'max-tokens' : 'completed' },
    finish: !ended && !hasContinuation,
    restored: new Set(claimed.map((row) => row.inputId)),
    contexts,
    legacyContinuationIds:
      finish.kind === 'max-tokens'
        ? events.flatMap((event) =>
            event.seq > assistant.seq &&
            event.type === 'user/message' &&
            event.data.source.kind === 'output-continuation'
              ? [event.data.id]
              : []
          )
        : []
  };
}

/** Same stop notification and steering rule as the live loop. Call while the
 * factory owns unpublished recovery; the host must defer waking until claims
 * are reconciled. Existing output is not adopted into a new model request. */
export async function finishRecoveredTurn(
  agent: Agent,
  signal: AbortSignal,
  position: { turn: number; step: number },
  reason?: Extract<TurnEndReason, { kind: 'completed' | 'max-tokens' }>
): Promise<void> {
  signal.throwIfAborted();
  if (agent.inbox.nextStep.length) return;
  const completionReason = reason ?? { kind: 'completed' as const };
  if (
    !agent.session
      .workingEvents()
      .some(
        (event) =>
          event.type === 'step/end' &&
          event.data.turn === position.turn &&
          event.data.step === position.step
      )
  )
    agent.session.append('step/end', { turn: position.turn, step: position.step });
  await agent.ctx.agents.withInitiator(agent, () =>
    agentEvents(agent.ctx, agent).serial('agent/turn-stopping', { turn: position.turn, signal })
  );
  signal.throwIfAborted();
  if (!agent.inbox.nextStep.length)
    agent.session.append('turn/end', { turn: position.turn, reason: completionReason });
}
