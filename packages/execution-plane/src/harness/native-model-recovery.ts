import {
  foldInputProcessing,
  isRunInputProcessed,
  nativeModelBoundary,
  sealModelDispatchInput,
  validNativeModelEntry,
  type CallCorrelationRecord,
  type NativeInputContinuation,
  type RunInputRecord,
  type SessionOwnershipRecord
} from '@keeco/harness';
import type { SessionEvent } from '@keeco/harness/runtime/session';
import type { UserMessage } from '@keeco/harness/runtime/types';
import { nativeRecoveryCallsSettled, nativeResponseRoute } from './native-recovery-evidence.js';
import { reducedContextRecoveryInput } from './context-overflow.js';

/** A read-side proof for restoring consumed inbox entries, not dispatch authority.
 * beginDispatch and enterModelDispatch still enforce the live fence, exact input,
 * authorization and remaining attempt budget before any external request. */
export interface NativeInputRecoveryPlan {
  readonly restored: ReadonlySet<string>;
  readonly deferredInputIds?: ReadonlySet<string>;
  readonly continuedFrom?: NativeInputContinuation;
  readonly receiptReplay?: { readonly callId: string; readonly requestDigest: string };
}

/** A terminal receipt is reusable data, never a new external attempt. */
function replayableModelReceipt(call: CallCorrelationRecord): boolean {
  if (!nativeResponseRoute(call)) return false;
  const receipt = call.receipt;
  const result = receipt?.result as
    | { text?: unknown; reasoning?: unknown; toolCalls?: unknown; finish?: { kind?: unknown } }
    | undefined;
  if (
    call.dispatchState === 'completed' &&
    call.receiptRecordedAt &&
    receipt &&
    ['failed', 'cancelled'].includes(receipt.outcome) &&
    result === undefined &&
    !receipt.blocks?.length &&
    typeof receipt.reason === 'string' &&
    receipt.reason.length > 0
  )
    return true;
  return Boolean(
    call.dispatchState === 'completed' &&
    call.receiptRecordedAt &&
    receipt &&
    ['succeeded', 'failed', 'cancelled'].includes(receipt.outcome) &&
    result &&
    typeof result.text === 'string' &&
    typeof result.reasoning === 'string' &&
    Array.isArray(result.toolCalls) &&
    result.toolCalls.every(
      (call: { id?: unknown; name?: unknown; arguments?: unknown } | null) =>
        call &&
        typeof call.id === 'string' &&
        typeof call.name === 'string' &&
        typeof call.arguments === 'string'
    ) &&
    (receipt.outcome !== 'succeeded' ||
      ['stop', 'tool-calls', 'max-tokens'].includes(String(result.finish?.kind)))
  );
}

export function recoverableNativeInputs(
  ownership: SessionOwnershipRecord,
  events: readonly SessionEvent[],
  inputs: readonly RunInputRecord[],
  calls: readonly CallCorrelationRecord[]
): ReadonlySet<string> {
  return nativeInputRecoveryPlan(ownership, events, inputs, calls).restored;
}

export function nativeInputRecoveryPlan(
  ownership: SessionOwnershipRecord,
  events: readonly SessionEvent[],
  inputs: readonly RunInputRecord[],
  calls: readonly CallCorrelationRecord[],
  {
    allowNewInputs = false,
    excludeFromBoundary
  }: {
    readonly allowNewInputs?: boolean;
    readonly excludeFromBoundary?: ReadonlySet<string>;
  } = {}
): NativeInputRecoveryPlan {
  const none: NativeInputRecoveryPlan = { restored: new Set<string>() };
  const processing = foldInputProcessing(events);
  // A correction accepted during inference was absent from that request.
  // Keep its original seq in the complete log used to prove input processing.
  const boundaryEvents = excludeFromBoundary?.size
    ? events.filter(
        (event) =>
          event.type !== 'user/message' ||
          event.data.source.kind !== 'user' ||
          !excludeFromBoundary.has(event.data.source.inputId ?? '')
      )
    : events;
  let pending = inputs.filter(
    (row) =>
      !isRunInputProcessed(row) &&
      !processing.completed.has(row.inputId) &&
      (row.deliveryBoundary !== 'tool' || row.sessionEventSeq !== undefined)
  );
  let claimed = pending.filter((row) => processing.unresolved.has(row.inputId));
  let fresh = pending.filter((row) => !processing.unresolved.has(row.inputId));
  if (
    !claimed.length ||
    pending.some((row) => row.recoveryRequired) ||
    processing.unresolved.size !== claimed.length ||
    (fresh.length && !allowNewInputs)
  )
    return none;
  if (!fresh.length && nativeRecoveryCallsSettled(ownership.runId, calls)) {
    const reduced = reducedContextRecoveryInput(events, calls, ownership.runId);
    if (reduced && Array.isArray(reduced.request.messages)) {
      const messages = new Set(
        reduced.request.messages.map((message) => sealModelDispatchInput({ message }).requestDigest)
      );
      if (
        claimed.every((row) =>
          events.some(
            (event) =>
              event.seq === row.sessionEventSeq &&
              event.type === 'user/message' &&
              event.data.source.kind === 'user' &&
              event.data.source.inputId === row.inputId &&
              messages.has(sealModelDispatchInput({ message: event.data }).requestDigest)
          )
        )
      )
        return { restored: new Set(claimed.map((row) => row.inputId)) };
    }
  }
  // A reference/authorization refusal can happen after inbox consumption but
  // before the first step. No dispatch was prepared for those inputs. Restore
  // only that proven pre-step window; earlier completed calls stay receipts.
  const start = events.findLast((event) => event.type === 'turn/start');
  if (start?.type === 'turn/start' && nativeRecoveryCallsSettled(ownership.runId, calls)) {
    const tail = events.filter((event) => event.seq > start.seq);
    const end = tail.find((event) => event.type === 'turn/end');
    const firstInputSeq = Math.min(...claimed.map((row) => row.sessionEventSeq ?? Infinity));
    if (
      (!end || (end.type === 'turn/end' && end.data.reason.kind === 'blocked')) &&
      !tail.some((event) =>
        ['step/start', 'assistant/message', 'tool/call', 'tool/result'].includes(event.type)
      ) &&
      claimed.every(
        (row) =>
          row.sessionEventSeq !== undefined &&
          row.sessionEventSeq < start.seq &&
          events.some(
            (event) =>
              event.seq === row.sessionEventSeq &&
              event.type === 'user/message' &&
              event.data.source.kind === 'user' &&
              event.data.source.inputId === row.inputId
          )
      ) &&
      calls.every(
        (call) =>
          call.kind !== 'model' ||
          (validNativeModelEntry(call.modelInput) &&
            Number((call.modelInput.request.boundary as { seq?: number } | undefined)?.seq) <
              firstInputSeq)
      )
    )
      return { restored: new Set(claimed.map((row) => row.inputId)) };
  }
  const byId = new Map(calls.map((call) => [call.callId, call]));
  const superseded = (call: CallCorrelationRecord): boolean => {
    if (
      call.kind !== 'model' ||
      call.dispatchState !== 'superseded' ||
      call.receipt ||
      call.receiptRecordedAt ||
      !validNativeModelEntry(call.modelInput) ||
      !call.modelInput.entry.supersededBy
    )
      return false;
    const successor = byId.get(call.modelInput.entry.supersededBy);
    return Boolean(
      successor &&
      successor.runId === call.runId &&
      successor.kind === 'model' &&
      validNativeModelEntry(successor.modelInput) &&
      successor.modelInput.entry.continuedFrom?.callId === call.callId &&
      successor.modelInput.entry.continuedFrom.requestDigest === call.modelInput.requestDigest
    );
  };
  const unsettled = calls.filter(
    (call) =>
      !superseded(call) &&
      (call.dispatchState !== 'completed' ||
        !call.receiptRecordedAt ||
        !call.receipt ||
        call.receipt.outcome === 'external-unknown')
  );
  if (unsettled.length > 1) return none;
  const replayBoundary = nativeModelBoundary(boundaryEvents);
  const replay = unsettled.length === 0;
  const call = replay
    ? byId.get(`dsh:${ownership.runtimeSessionId}:boundary:${replayBoundary?.seq}`)
    : unsettled[0];
  if (!call) return none;
  const saved = call.modelInput;
  if (
    call.runId !== ownership.runId ||
    call.kind !== 'model' ||
    call.writerFence === ownership.writerFence ||
    (replay
      ? !replayableModelReceipt(call)
      : !['in-flight', 'external-unknown'].includes(call.dispatchState ?? '') ||
        call.receipt ||
        call.receiptRecordedAt) ||
    !validNativeModelEntry(saved) ||
    saved.entry.phase !== (replay ? 'entered' : 'prepared') ||
    saved.request.sessionId !== ownership.runtimeSessionId ||
    saved.request.purpose !== undefined ||
    saved.request.provider !== call.providerOrTool ||
    !Array.isArray(saved.request.messages)
  )
    return none;
  const deferredInputIds = new Set<string>();
  if (allowNewInputs) {
    const seq = (saved.request.boundary as { seq?: number } | undefined)?.seq;
    if (seq === undefined || !Number.isSafeInteger(seq)) return none;
    // A followup can be accepted before a later assistant/continuation boundary
    // without being consumed by that request. Keep proven queued omissions in
    // next-turn; neither replay nor supersede a completed call to process them.
    const queues: Record<string, UserMessage[]> = { 'next-turn': [], 'next-step': [] };
    for (const event of events) {
      if (event.type !== 'agent/inbox/spliced') continue;
      const { target, start, removedCount, inserted } = event.data;
      queues[target]!.splice(start, removedCount ?? 0, ...inserted);
    }
    const queued = new Set(
      queues['next-turn']!.flatMap((message) =>
        message.source.kind === 'user' && message.source.inputId ? [message.source.inputId] : []
      )
    );
    const represented = new Set(
      saved.request.messages.map((message) => sealModelDispatchInput({ message }).requestDigest)
    );
    pending = pending.filter((row) => {
      if (
        processing.unresolved.has(row.inputId) ||
        !queued.has(row.inputId) ||
        row.sessionEventSeq === undefined ||
        row.sessionEventSeq > seq
      )
        return true;
      const event = events.find((event) => event.seq === row.sessionEventSeq);
      const included =
        !event ||
        event.type !== 'user/message' ||
        event.data.source.kind !== 'user' ||
        event.data.source.inputId !== row.inputId ||
        represented.has(sealModelDispatchInput({ message: event.data }).requestDigest);
      if (!included) deferredInputIds.add(row.inputId);
      return included;
    });
    claimed = pending.filter(
      (row) => row.sessionEventSeq !== undefined && row.sessionEventSeq <= seq
    );
    fresh = pending.filter((row) => row.sessionEventSeq === undefined || row.sessionEventSeq > seq);
    if (!claimed.length || claimed.some((row) => !processing.unresolved.has(row.inputId)))
      return none;
  }
  // New corrections must not turn an already-executed request into a new
  // request or silently authorize tools from its old response.
  if (replay && fresh.length) return none;
  const freshIds = new Set(fresh.map((row) => row.inputId));
  const boundary = nativeModelBoundary(
    boundaryEvents.filter(
      (event) =>
        !(
          event.type === 'user/message' &&
          event.data.source.kind === 'user' &&
          event.data.source.inputId &&
          freshIds.has(event.data.source.inputId)
        )
    )
  );
  if (
    !boundary ||
    call.callId !== `dsh:${ownership.runtimeSessionId}:boundary:${boundary.seq}` ||
    sealModelDispatchInput({ boundary }).requestDigest !==
      sealModelDispatchInput({ boundary: saved.request.boundary }).requestDigest
  )
    return none;
  // Nested messages retain their IDs in this digest; no transport-ID relaxation.
  // Index once so multiple input claims do not repeatedly hash a long history.
  const messages = new Set(
    saved.request.messages.map((message) => sealModelDispatchInput({ message }).requestDigest)
  );
  const contains = (message: unknown): boolean =>
    messages.has(sealModelDispatchInput({ message }).requestDigest);
  const anchor = events.find((event) => Number(event.seq) === boundary.seq);
  if (
    !anchor ||
    (!replay &&
      anchor.type === 'user/message' &&
      anchor.data.source.kind === 'output-continuation') ||
    !contains(
      anchor.type === 'user/message'
        ? anchor.data
        : anchor.type === 'assistant/message' || anchor.type === 'tool/result'
          ? anchor.data.message
          : undefined
    )
  )
    return none;
  for (const row of claimed) {
    const event = events.find((event) => Number(event.seq) === row.sessionEventSeq);
    if (
      !event ||
      event.type !== 'user/message' ||
      event.data.source.kind !== 'user' ||
      event.data.source.inputId !== row.inputId ||
      !contains(event.data)
    )
      return none;
  }
  if (fresh.some((row) => row.sessionEventSeq !== undefined && row.sessionEventSeq <= boundary.seq))
    return none;
  return {
    ...(deferredInputIds.size ? { deferredInputIds } : {}),
    ...(replay
      ? { receiptReplay: { callId: call.callId, requestDigest: saved.requestDigest } }
      : {}),
    restored: new Set(
      pending.filter((row) => processing.unresolved.has(row.inputId)).map((row) => row.inputId)
    ),
    ...(fresh.length
      ? {
          continuedFrom: {
            callId: call.callId,
            requestDigest: saved.requestDigest,
            inputIds: fresh.map((row) => row.inputId)
          }
        }
      : {})
  };
}
