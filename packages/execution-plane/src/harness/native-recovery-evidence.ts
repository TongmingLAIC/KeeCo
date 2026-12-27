import {
  nativeModelBoundary,
  sealModelDispatchInput,
  validNativeModelEntry,
  type CallCorrelationRecord,
  type SessionOwnershipRecord
} from '@keeco/harness';
import type { SessionEvent } from '@keeco/harness/runtime/session';
import type { UserMessage } from '@keeco/harness/runtime/types';
import type { StreamResult } from './native-model-receipt.js';

/** A retry can change the response source without changing the original dispatch evidence. */
export function nativeResponseRoute(
  call: CallCorrelationRecord,
  expected?: StreamResult['retryRoute']
): StreamResult['retryRoute'] {
  const request = call.modelInput?.request;
  if (!request || request.provider !== call.providerOrTool || typeof request.model !== 'string')
    return;
  const retry = (call.receipt?.result as Partial<StreamResult> | undefined)?.retryRoute;
  const route = retry === undefined ? request : retry;
  if (
    typeof route?.provider !== 'string' ||
    !route.provider ||
    typeof route.model !== 'string' ||
    !route.model ||
    (expected && (expected.provider !== route.provider || expected.model !== route.model))
  )
    return;
  return { provider: route.provider, model: route.model };
}

/** Recovered responses retain the original request boundary even when a
 * correction was accepted into the session before the response was consumed. */
export function nativeAssistantBoundary(
  ownership: SessionOwnershipRecord,
  events: readonly SessionEvent[],
  calls: readonly CallCorrelationRecord[],
  assistant: Extract<SessionEvent, { type: 'assistant/message' }>
) {
  const proof = assistant.data.receiptRecovery;
  if (!proof) {
    const before = events.filter((event) => event.seq < assistant.seq);
    const queues: Record<string, UserMessage[]> = { 'next-turn': [], 'next-step': [] };
    for (const event of before) {
      if (event.type !== 'agent/inbox/spliced') continue;
      const { target, start, removedCount, inserted } = event.data;
      queues[target]!.splice(start, removedCount ?? 0, ...inserted);
    }
    // Acceptance during inference is not the boundary of that inference.
    // Match the same pending-input exclusion used by the live request builder.
    const pending = new Set(
      Object.values(queues)
        .flat()
        .map((message) => message.id)
    );
    return nativeModelBoundary(
      before.filter((event) => event.type !== 'user/message' || !pending.has(event.data.id))
    );
  }
  const call = calls.find((entry) => entry.callId === proof.callId);
  if (
    !call ||
    call.runId !== ownership.runId ||
    !validNativeModelEntry(call.modelInput) ||
    call.modelInput.request.sessionId !== ownership.runtimeSessionId ||
    call.modelInput.requestDigest !== proof.requestDigest
  )
    return;
  const seq = (call.modelInput.request.boundary as { seq?: number } | undefined)?.seq;
  if (
    seq === undefined ||
    seq >= assistant.seq ||
    calls.some(
      (entry) =>
        validNativeModelEntry(entry.modelInput) &&
        Number((entry.modelInput.request.boundary as { seq?: number } | undefined)?.seq) > seq &&
        Number((entry.modelInput.request.boundary as { seq?: number } | undefined)?.seq) <
          assistant.seq
    )
  )
    return;
  const boundary = nativeModelBoundary(events.filter((event) => event.seq <= seq));
  return boundary?.seq === seq &&
    proof.callId === `dsh:${ownership.runtimeSessionId}:boundary:${seq}`
    ? boundary
    : undefined;
}

/** A recorded unknown outcome is final: nothing more will arrive for it. */
export function nativeCallSettled(call: CallCorrelationRecord): boolean {
  return (
    !!call.receiptRecordedAt &&
    !!call.receipt &&
    call.dispatchState ===
      (call.receipt.outcome === 'external-unknown' ? 'external-unknown' : 'completed')
  );
}

/** Every call has its final receipt. Supersession is valid only with its reciprocal
 * ledger-owned successor link; it is not an invented success receipt. */
export function nativeRecoveryCallsSettled(
  runId: string,
  calls: readonly CallCorrelationRecord[]
): boolean {
  const byId = new Map(calls.map((call) => [call.callId, call]));
  return calls.every((call) => {
    if (call.runId !== runId) return false;
    if (call.dispatchState === 'superseded' && validNativeModelEntry(call.modelInput)) {
      const successor = byId.get(call.modelInput.entry.supersededBy ?? '');
      return (
        call.kind === 'model' &&
        !call.receipt &&
        !call.receiptRecordedAt &&
        successor?.kind === 'model' &&
        successor.runId === runId &&
        validNativeModelEntry(successor.modelInput) &&
        successor.modelInput.entry.continuedFrom?.callId === call.callId &&
        successor.modelInput.entry.continuedFrom.requestDigest === call.modelInput.requestDigest
      );
    }
    return nativeCallSettled(call);
  });
}

const evidenceDigest = (value: unknown) =>
  sealModelDispatchInput({ value: value ?? null }).requestDigest;

export const UNSTARTED_TOOL_RESULT_TEXT =
  'Tool was not dispatched before the agent process stopped. No result or effect exists for this call.';

const CLOSER_NOT_STARTED_TEXTS = new Set([
  'This call had not started when the app stopped. Run it if it is still needed.',
  'The tool call was interrupted before the Harness recorded it as started. Retry it if it is still needed.',
  'The history inherited by this branch has no record of this tool call starting. The parent session may have executed it after the fork point. Decide whether to retry from the tool semantics: retry only if the operation is read-only or idempotent; if it may have side effects, first verify external state or ask the user. Do not retry blindly.'
]);

const singleTextContent = (content: readonly { type: string; text?: string }[]): string | null =>
  content.length === 1 && content[0]?.type === 'text' && typeof content[0].text === 'string'
    ? content[0].text
    : null;

/** Every recorded non-dispatch proof or TOOL_NOT_STARTED result must bind to the
 * exact assistant turn, carry canonical wording, and never contradict a recorded
 * tool dispatch correlation. */
export function validNotDispatchedProofs(
  ownership: SessionOwnershipRecord,
  events: readonly SessionEvent[],
  recorded: readonly CallCorrelationRecord[]
): boolean {
  for (const event of events) {
    if (event.type !== 'tool/result') continue;
    const proof = event.data.notDispatched;
    const isNotStarted = event.data.error?.code === 'TOOL_NOT_STARTED';
    if (!proof && !isNotStarted) continue;
    const text = singleTextContent(event.data.message.content);
    if (!event.data.message.isError || !isNotStarted || text === null) return false;
    const assistants = events.filter(
      (entry): entry is Extract<SessionEvent, { type: 'assistant/message' }> =>
        entry.type === 'assistant/message' &&
        entry.seq < event.seq &&
        entry.data.turn === event.data.turn &&
        entry.data.step === event.data.step &&
        !entry.data.interrupted
    );
    if (assistants.length !== 1) return false;
    const assistant = assistants[0]!;
    const blocks = assistant.data.message.content.filter((block) => block.type === 'tool-call');
    if (!blocks.length || new Set(blocks.map((block) => block.id)).size !== blocks.length)
      return false;
    const block = blocks.find((item) => item.id === event.data.message.source.callId);
    if (!block) return false;
    if (recorded.some((call) => call.callId === `tool:${block.id}`)) return false;
    if (!proof) {
      if (
        event.data.continuation !== undefined ||
        event.data.error?.name !== 'ToolNotStartedError' ||
        !CLOSER_NOT_STARTED_TEXTS.has(text)
      )
        return false;
      if (event.sourceEventSeqs !== undefined) {
        const callSeq = event.sourceEventSeqs.length === 1 ? event.sourceEventSeqs[0] : undefined;
        const callEvent =
          callSeq !== undefined ? events.find((entry) => entry.seq === callSeq) : undefined;
        if (
          !callEvent ||
          callEvent.type !== 'tool/call' ||
          callEvent.seq <= assistant.seq ||
          callEvent.seq >= event.seq ||
          callEvent.data.turn !== event.data.turn ||
          callEvent.data.step !== event.data.step ||
          callEvent.data.callId !== block.id ||
          callEvent.data.name !== block.name ||
          callEvent.data.arguments !== block.arguments
        )
          return false;
      }
      continue;
    }
    if (
      proof.version !== 'native-unstarted-tool-v1' ||
      event.data.error?.name !== 'ToolNotStarted' ||
      text !== UNSTARTED_TOOL_RESULT_TEXT ||
      event.data.continuation?.version !== 'native-tool-consumption-v1' ||
      event.data.continuation.concludesTurn ||
      event.data.continuation.contextIds.length
    )
      return false;
    const callSeq = event.sourceEventSeqs?.length === 1 ? event.sourceEventSeqs[0] : undefined;
    const callEvent =
      callSeq !== undefined ? events.find((entry) => entry.seq === callSeq) : undefined;
    if (
      !callEvent ||
      callEvent.type !== 'tool/call' ||
      callEvent.seq <= assistant.seq ||
      callEvent.seq >= event.seq ||
      callEvent.data.turn !== event.data.turn ||
      callEvent.data.step !== event.data.step ||
      callEvent.data.callId !== block.id ||
      callEvent.data.name !== block.name ||
      callEvent.data.arguments !== block.arguments
    )
      return false;
    const boundary = nativeAssistantBoundary(ownership, events, recorded, assistant);
    if (!boundary) return false;
    const model = recorded.find(
      (call) =>
        call.kind === 'model' &&
        validNativeModelEntry(call.modelInput) &&
        call.modelInput.entry.phase === 'entered' &&
        call.modelInput.request.sessionId === ownership.runtimeSessionId &&
        call.callId === `dsh:${ownership.runtimeSessionId}:boundary:${boundary.seq}` &&
        evidenceDigest(call.modelInput.request.boundary) === evidenceDigest(boundary) &&
        nativeResponseRoute(call, assistant.data.message.source) &&
        Number((call.modelInput.request.boundary as { seq?: number } | undefined)?.seq) <
          assistant.seq &&
        call.receipt?.outcome === 'succeeded' &&
        evidenceDigest((call.receipt.result as { toolCalls?: unknown } | undefined)?.toolCalls) ===
          evidenceDigest(
            blocks.map(({ id, name, arguments: args }) => ({ id, name, arguments: args }))
          )
    );
    if (
      !model ||
      !validNativeModelEntry(model.modelInput) ||
      proof.modelCallId !== model.callId ||
      proof.requestDigest !== model.modelInput.requestDigest
    )
      return false;
  }
  return true;
}
