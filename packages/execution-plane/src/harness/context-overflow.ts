import { utf8ByteLength } from '@keeco/contracts/utf8';
import { requireDefaultAgentRuntimeDeepEqual } from '@keeco/agent-runtime/portable';
const isDeepStrictEqual = (left: unknown, right: unknown) =>
  requireDefaultAgentRuntimeDeepEqual().deepStrictEqual(left, right);
import {
  validNativeModelEntry,
  nativeModelBoundary,
  sealModelDispatchInput,
  type CallCorrelationRecord,
  type RunLedgerPort,
  type ModelDispatchInput
} from '@keeco/harness';
import { historyContentDigest } from '@keeco/agent-runtime';
import { LlmContextRecoveryRequired } from '@keeco/harness/runtime/models';
import type { Session, SessionEvent } from '@keeco/harness/runtime/session';
import type { RunContextRecovery } from '@keeco/harness/runtime/types';
import {
  readCompactionControl,
  runCompactionSourceDigest,
  type NativeRunCompaction
} from './run-compaction.js';
import type { StreamResult } from './native-model-receipt.js';

/** This marker is written only after a context-overflow fact, with no
 * observed output, has been durably settled by the native dispatch owner:
 * a provider's context refusal (400, 403), a transport's size refusal (413),
 * or a locally assessed budget refusal before any provider call (status
 * 'budget'). All prove the same recoverable state — the exact request failed
 * unobserved. */
export interface NativeContextOverflow {
  version: 'native-context-overflow-v1';
  requestDigest: string;
  status: 400 | 403 | 413 | 'budget';
}

export function confirmedContextOverflow(call: CallCorrelationRecord, digest: string): boolean {
  const result = call.receipt?.result as
    (Partial<StreamResult> & { contextOverflow?: NativeContextOverflow }) | undefined;
  return Boolean(
    call.kind === 'model' &&
    call.dispatchState === 'completed' &&
    call.receiptRecordedAt &&
    call.receipt?.outcome === 'failed' &&
    !call.receipt.blocks?.length &&
    validNativeModelEntry(call.modelInput) &&
    call.modelInput.entry.phase === 'entered' &&
    call.modelInput.requestDigest === digest &&
    result &&
    result.text === '' &&
    result.reasoning === '' &&
    Array.isArray(result.toolCalls) &&
    result.toolCalls.length === 0 &&
    !result.media?.length &&
    result.contextOverflow?.version === 'native-context-overflow-v1' &&
    result.contextOverflow.requestDigest === digest &&
    (result.contextOverflow.status === 'budget' ||
      [400, 403, 413].includes(result.contextOverflow.status))
  );
}

/** The previous reduction counts only while it is still this model request's
 * work boundary. A completed tool exchange or new human input starts new work. */
export function nextContextRecovery(
  input: ModelDispatchInput,
  callId: string
): RunContextRecovery | null {
  const boundary = input.request.boundary as { messageId?: string } | undefined;
  const messages = input.request.messages as
    { id?: string; source?: { kind?: string; recovery?: RunContextRecovery } }[] | undefined;
  if (!boundary?.messageId || !Array.isArray(messages)) return null;
  const anchor = messages.find((message) => message.id === boundary.messageId);
  if (!anchor) return null;
  const previous = anchor.source?.kind === 'run-summary' ? anchor.source.recovery : undefined;
  if (
    previous &&
    (previous.kind !== 'context-overflow' ||
      !Number.isSafeInteger(previous.attempt) ||
      previous.attempt < 1 ||
      previous.attempt >= 2)
  )
    return null;
  return {
    kind: 'context-overflow',
    callId,
    requestDigest: input.requestDigest,
    attempt: (previous?.attempt ?? 0) + 1
  };
}

/** Crash after reduction/flush but before the successor's intent: the previous
 * failed request and exact replacement sources must still explain the gap. */
export function reducedContextRecoveryInput(
  events: readonly SessionEvent[],
  calls: readonly CallCorrelationRecord[],
  runId: string
): ModelDispatchInput | null {
  const boundary = nativeModelBoundary(events);
  const summary = events.find((event) => event.seq === boundary?.seq);
  if (
    summary?.type !== 'user/message' ||
    summary.data.source.kind !== 'run-summary' ||
    !summary.data.source.recovery ||
    !summary.surfaceOp ||
    summary.surfaceOp === 'append'
  )
    return null;
  const link = summary.data.source.recovery;
  const call = calls.find((candidate) => candidate.callId === link.callId);
  if (!call || call.runId !== runId || !confirmedContextOverflow(call, link.requestDigest))
    return null;
  const saved = call.modelInput!;
  if (!isDeepStrictEqual(nextContextRecovery(saved, call.callId), link)) return null;
  const previous = nativeModelBoundary(events.filter((event) => event.seq < summary.seq));
  if (!isDeepStrictEqual(previous, saved.request.boundary)) return null;
  if (
    calls.some(
      (candidate) =>
        candidate.kind === 'model' &&
        candidate.callId !== call.callId &&
        (!validNativeModelEntry(candidate.modelInput) ||
          Number((candidate.modelInput.request.boundary as { seq?: number })?.seq) > previous!.seq)
    )
  )
    return null;
  const before = saved.request.messages;
  if (!Array.isArray(before) || !summary.sourceEventSeqs?.length) return null;
  const source = summary.sourceEventSeqs.map((seq) => {
    const event = events.find((entry) => entry.seq === seq && entry.seq < summary.seq);
    return event?.type === 'user/message'
      ? event.data
      : event?.type === 'assistant/message' || event?.type === 'tool/result'
        ? event.data.message
        : undefined;
  });
  const digests = new Set(
    before.map((message) => sealModelDispatchInput({ message }).requestDigest)
  );
  // The journal retains old host snapshots while the model request includes
  // only the latest one. Compaction may span those old journal nodes. Prove
  // their supersession against the exact snapshot in the rejected request;
  // ordinary user/tool facts still have to occur in that sealed request.
  const latestContext = events.findLast(
    (event) =>
      event.seq < summary.seq &&
      event.type === 'user/message' &&
      event.data.source.kind === 'runtime-context' &&
      digests.has(sealModelDispatchInput({ message: event.data }).requestDigest)
  );
  if (latestContext) {
    for (const event of events) {
      if (
        event.seq < latestContext.seq &&
        event.type === 'user/message' &&
        event.data.source.kind === 'runtime-context'
      )
        digests.add(sealModelDispatchInput({ message: event.data }).requestDigest);
    }
  }
  if (
    source.some(
      (message) => !message || !digests.has(sealModelDispatchInput({ message }).requestDigest)
    ) ||
    (summary.data.source.sourceDigestKind === 'canonical-messages-v1'
      ? runCompactionSourceDigest(source)
      : summary.data.source.sourceDigestKind === undefined
        ? historyContentDigest(JSON.stringify(source))
        : null) !== summary.data.source.sourceDigest
  )
    return null;
  return saved;
}

/** One-shot process capability. Replayed failure facts still require the current
 * holder, the exact receipt and a newly persisted smaller surface. */
export function contextOverflowRecovery(options: {
  runId: string;
  callId: string;
  input: ModelDispatchInput;
  reason: string;
  session: Session;
  ledger: Pick<RunLedgerPort, 'loadCorrelations'>;
  compact: NativeRunCompaction;
  held(): boolean;
  flush(): Promise<void>;
}): LlmContextRecoveryRequired | null {
  const recovery = nextContextRecovery(options.input, options.callId);
  if (!recovery) return null;
  let consumed = false;
  return new LlmContextRecoveryRequired(options.reason, async (signal) => {
    if (consumed) return false;
    consumed = true;
    const validate = async () => {
      signal.throwIfAborted();
      if (!options.held()) throw new Error('native_context_recovery_holder_lost');
      const rows = await readCompactionControl(signal, () =>
        options.ledger.loadCorrelations(options.runId, [options.callId])
      );
      const call = rows.find((row) => row.callId === options.callId);
      if (
        rows.length !== 1 ||
        !call ||
        call.runId !== options.runId ||
        !confirmedContextOverflow(call, recovery.requestDigest) ||
        !isDeepStrictEqual(call.modelInput?.request, options.input.request)
      )
        throw new Error('native_context_recovery_receipt_changed');
      signal.throwIfAborted();
      if (!options.held()) throw new Error('native_context_recovery_holder_lost');
    };
    await validate();
    const before = utf8ByteLength(JSON.stringify(options.session.deriveMessages()));
    const generation = options.session.surface.replaceGeneration;
    const reduced = await options.compact({
      runId: options.runId,
      session: options.session,
      signal,
      recovery,
      validateRecovery: validate
    });
    if (!reduced) return false;
    await validate();
    if (
      options.session.surface.replaceGeneration <= generation ||
      utf8ByteLength(JSON.stringify(options.session.deriveMessages())) >= before
    )
      throw new Error('native_context_recovery_not_reduced');
    await options.flush();
    await validate();
    return true;
  });
}
