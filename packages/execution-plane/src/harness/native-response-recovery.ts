import {
  foldInputProcessing,
  isRunInputProcessed,
  validNativeModelEntry,
  sealModelDispatchInput,
  type CallCorrelationRecord,
  type RunInputRecord,
  type SessionOwnershipRecord
} from '@keeco/harness';
import type { Agent } from '@keeco/harness/runtime/agent';
import { AssistantStreamAccumulator, assembleAssistantStream } from '@keeco/harness/runtime/models';
import type { SessionEvent } from '@keeco/harness/runtime/session';
import { createAssistantMessage } from '@keeco/harness/runtime/types';
import { nativeInputRecoveryPlan } from './native-model-recovery.js';
import {
  nativeRecoveryCallsSettled,
  nativeResponseRoute,
  validNotDispatchedProofs
} from './native-recovery-evidence.js';
import { receiptUsageToRuntime, replayBlocks, type StreamResult } from './native-model-receipt.js';

type AssistantData = Extract<SessionEvent, { type: 'assistant/message' }>['data'];
const digest = (value: unknown) => sealModelDispatchInput({ value }).requestDigest;

/** Persist an already-finished response before reconciling new corrections.
 * This grants no execution permission and never invokes a model or tool. */
export function nativeResponseRecoveryPlan(
  ownership: SessionOwnershipRecord,
  events: readonly SessionEvent[],
  inputs: readonly RunInputRecord[],
  calls: readonly CallCorrelationRecord[]
): AssistantData | undefined {
  if (
    !nativeRecoveryCallsSettled(ownership.runId, calls) ||
    !validNotDispatchedProofs(ownership, events, calls)
  )
    return;
  const processing = foldInputProcessing(events);
  const fresh = inputs.filter(
    (row) =>
      !isRunInputProcessed(row) &&
      !processing.completed.has(row.inputId) &&
      !processing.unresolved.has(row.inputId)
  );
  if (!fresh.length || inputs.some((row) => row.recoveryRequired)) return;
  const ids = new Set(fresh.map((row) => row.inputId));
  const proof = nativeInputRecoveryPlan(
    ownership,
    events,
    inputs.filter((row) => !ids.has(row.inputId)),
    calls,
    { excludeFromBoundary: ids }
  );
  if (!proof.receiptReplay || !proof.restored.size) return;
  const call = calls.find((entry) => entry.callId === proof.receiptReplay!.callId)!;
  if (!validNativeModelEntry(call.modelInput) || call.receipt?.outcome !== 'succeeded') return;
  const source = nativeResponseRoute(call);
  if (!source) return;
  const boundarySeq = (call.modelInput.request.boundary as { seq: number }).seq;
  if (fresh.some((row) => row.sessionEventSeq !== undefined && row.sessionEventSeq <= boundarySeq))
    return;
  let position: { turn: number; step: number } | undefined;
  for (const event of events) {
    if (event.type === 'step/start') position = event.data;
    if (event.type === 'step/end' || event.type === 'turn/end') position = undefined;
  }
  if (
    !position ||
    events.some(
      (event) =>
        (event.type === 'assistant/message' || event.type === 'tool/call') &&
        event.data.turn === position!.turn &&
        event.data.step === position!.step
    )
  )
    return;
  const result = call.receipt.result as StreamResult;
  const stream = new AssistantStreamAccumulator();
  // These are replay timestamps. The explicit receiptRecovery marker prevents
  // mistaking them for the timing of an upstream stream that was not persisted.
  const time = Date.parse(call.receiptRecordedAt!);
  if (!Number.isSafeInteger(time)) return;
  try {
    const chunks = replayBlocks(call.receipt, result);
    for (const chunk of chunks) stream.push({ time, chunk });
    const raw = assembleAssistantStream(stream.snapshot()).blocks();
    if (
      raw
        .filter((block) => block.type === 'text')
        .map((block) => block.text)
        .join('') !== result.text ||
      raw
        .filter((block) => block.type === 'reasoning')
        .map((block) => block.text)
        .join('') !== result.reasoning ||
      digest(
        raw
          .filter((block) => block.type === 'tool-call')
          .map(({ id, name, arguments: args }) => ({ id, name, arguments: args }))
      ) !== digest(result.toolCalls)
    )
      return;
    if (call.receipt.usage)
      stream.push({
        time,
        chunk: {
          type: 'usage',
          usage: receiptUsageToRuntime(call.receipt.usage)
        }
      });
    stream.push({ time, chunk: { type: 'finish', reason: result.finish! } });
    const assembled = assembleAssistantStream(stream.snapshot());
    return {
      ...position,
      message: createAssistantMessage({
        content: assembled.blocks(),
        source
      }),
      stream: [...stream.snapshot()],
      receiptRecovery: {
        version: 'native-model-receipt-v1',
        callId: call.callId,
        requestDigest: call.modelInput.requestDigest
      },
      ...(call.receipt.usage
        ? {
            usage: receiptUsageToRuntime(call.receipt.usage)
          }
        : {})
    };
  } catch {
    return;
  }
}

export function consumeNativeResponse(
  agent: Agent,
  response: AssistantData,
  signal: AbortSignal
): void {
  signal.throwIfAborted();
  agent.session.append('assistant/message', response, { surfaceOp: 'append' });
}
