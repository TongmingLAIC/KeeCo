import {
  foldInputProcessing,
  GOAL_COMPLETION_DECISION,
  HOST_INTERRUPTED,
  isRunInputProcessed,
  toolReviewEventSeq,
  validModelDispatchInput,
  validNativeModelEntry,
  type CallCorrelationRecord,
  type DispatchReceipt,
  type RunInputRecord,
  type RunLedgerPort,
  type SessionOwnershipRecord
} from '@keeco/harness';
import type { Agent } from '@keeco/harness/runtime/agent';
import {
  interruptedTurnClosers,
  TOOL_NOT_STARTED,
  type SessionEvent
} from '@keeco/harness/runtime/session';
import type { ToolExecutionResult } from '@keeco/harness/runtime/tools';
import {
  createToolResultMessage,
  createUserMessage,
  type UserMessage
} from '@keeco/harness/runtime/types';
import { supportsFolderWriteRecovery } from '../application-permission-port.js';
import { nativeInputRecoveryPlan, type NativeInputRecoveryPlan } from './native-model-recovery.js';
import { validNotDispatchedProofs } from './native-recovery-evidence.js';
import {
  hasAtomicResourceCommit,
  nativeToolRecoveryPlan,
  type NativeToolRecoveryPlan,
  type ResumableToolApproval
} from './native-tool-recovery.js';
import { nativeTurnRecoveryPlan, type NativeTurnRecoveryPlan } from './native-turn-recovery.js';

/** Restarts one run continues from. More than this means the task itself stops the host. */
const MAX_INTERRUPTIONS = 10;

/** The run's own records rule out continuing it, now and for every later holder. */
export class InputReconciliationError extends Error {}

const NOTICE =
  'The app stopped while this task was running and has now resumed it. Continue the unfinished user request from the saved conversation and completed tool results. Do not repeat actions that completed. An interrupted read may run again. When the outcome of an action is unknown, check the actual state first; if it cannot be checked, tell the user instead of repeating the action. Current authorization and budgets are unchanged.';

const sees = (call: CallCorrelationRecord) =>
  validNativeModelEntry(call.modelInput)
    ? Number((call.modelInput.request.boundary as { seq?: number } | undefined)?.seq)
    : NaN;
const lastModelCall = (calls: readonly CallCorrelationRecord[]) =>
  calls.reduce<CallCorrelationRecord | undefined>(
    (last, call) => (sees(call) > (last ? sees(last) : -1) ? call : last),
    undefined
  );
const isNotice = (event: SessionEvent): event is Extract<SessionEvent, { type: 'user/message' }> =>
  event.type === 'user/message' && event.data.source.kind === 'host-recovery';

/** The model request a stopped host cancelled. Replaying its receipt would cancel the run. */
export function hostCancelledModel(calls: readonly CallCorrelationRecord[]): boolean {
  return lastModelCall(calls)?.receipt?.outcome === 'cancelled';
}

/** Which claimed inputs continue at their exact recorded position. */
export function nativeRecoveryProof(
  ledger: RunLedgerPort,
  ownership: SessionOwnershipRecord,
  events: readonly SessionEvent[],
  inputs: readonly RunInputRecord[],
  calls: readonly CallCorrelationRecord[]
): {
  readonly restored: ReadonlySet<string>;
  readonly input?: NativeInputRecoveryPlan;
  readonly tool?: NativeToolRecoveryPlan;
  readonly turn?: NativeTurnRecoveryPlan;
} {
  if (!validNotDispatchedProofs(ownership, events, calls)) return { restored: new Set<string>() };
  const input =
    ledger.modelEntryProtocol === 'native-model-entry-v1'
      ? nativeInputRecoveryPlan(ownership, events, inputs, calls, {
          allowNewInputs: ledger.modelInputContinuationProtocol === 'native-input-continuation-v1'
        })
      : undefined;
  if (input?.restored.size) return { input, restored: input.restored };
  if (ledger.toolReceiptRecoveryProtocol !== 'native-tool-receipt-v1')
    return { restored: new Set<string>() };
  const tool = nativeToolRecoveryPlan(
    ownership,
    events,
    inputs,
    calls,
    ledger.toolBatchRecoveryProtocol === 'native-tool-batch-v1'
  );
  if (tool)
    return { tool, restored: tool.pending.length === 0 ? tool.restored : new Set<string>() };
  const turn = nativeTurnRecoveryPlan(ownership, events, inputs, calls);
  return { ...(turn ? { turn } : {}), restored: turn?.restored ?? new Set<string>() };
}

const openCalls = (ownership: SessionOwnershipRecord, calls: readonly CallCorrelationRecord[]) =>
  calls.filter(
    (call) =>
      !call.receipt &&
      call.writerFence !== ownership.writerFence &&
      (call.dispatchState === 'in-flight' || call.dispatchState === 'external-unknown')
  );

/** Only the optional review of a proven final answer may be closed before exact recovery. */
export function hasInterruptedDeliveryReview(
  ownership: SessionOwnershipRecord,
  events: readonly SessionEvent[],
  inputs: readonly RunInputRecord[],
  calls: readonly CallCorrelationRecord[]
): boolean {
  const [review, other] = openCalls(ownership, calls);
  if (
    !review ||
    other ||
    review.kind !== 'model' ||
    review.runId !== ownership.runId ||
    !validModelDispatchInput(review.modelInput) ||
    review.modelInput.entry !== undefined
  )
    return false;
  const { request } = review.modelInput;
  const seq = toolReviewEventSeq(request.contextEvidence);
  if (
    request.purpose !== 'tool-review' ||
    request.sessionId !== ownership.runtimeSessionId ||
    seq === undefined ||
    review.callId !== `dsh:${ownership.runtimeSessionId}:review:${seq}`
  )
    return false;
  const decision = events.find((event) => event.seq === seq);
  const reply = events.findLast((event) => event.type === 'assistant/message');
  if (
    !reply ||
    reply.seq >= seq ||
    decision?.type !== 'decision/requested' ||
    decision.data.request.point !== GOAL_COMPLETION_DECISION ||
    decision.data.request.occurrence !== `delivery:${ownership.runId}:${reply.data.message.id}`
  )
    return false;
  return (
    nativeTurnRecoveryPlan(
      ownership,
      events,
      inputs,
      calls.filter((call) => call !== review)
    )?.finish === true
  );
}

/** The final receipt of a call whose holder died. A missing receipt never becomes a success. */
function interruptedReceipt(call: CallCorrelationRecord): DispatchReceipt {
  const reason = HOST_INTERRUPTED;
  if (call.kind === 'model')
    return { outcome: 'cancelled', reason, result: { text: '', reasoning: '', toolCalls: [] } };
  const effect = call.intent?.sideEffect;
  const capability = call.intent?.executionPin?.capability;
  const [outcome, message] = call.intent?.notDispatched
    ? ([
        'cancelled',
        'This call was not dispatched. The app stopped while recording the refusal.'
      ] as const)
    : effect === 'none'
      ? (['cancelled', 'The app stopped during this read. It may run again.'] as const)
      : hasAtomicResourceCommit(call)
        ? ([
            'cancelled',
            'The app stopped before this change was saved, so nothing changed. Run it again if it is still needed.'
          ] as const)
        : effect === 'idempotent' && !supportsFolderWriteRecovery(capability)
          ? ([
              'cancelled',
              'The app stopped during this action. It may have taken effect: check the current state before running it again.'
            ] as const)
          : ([
              'external-unknown',
              'The app stopped during this action and its outcome is unknown. Check the actual state first and do not repeat it. If it cannot be checked, tell the user.'
            ] as const);
  return {
    outcome,
    reason,
    toolResultVersion: 'native-tool-result-v1',
    result: {
      isError: true,
      error: {
        message,
        info:
          outcome === 'cancelled'
            ? { name: 'AbortError', code: 'ABORTED' }
            : { name: 'ExternalUnknown', code: 'EXTERNAL_UNKNOWN' }
      },
      content: [{ type: 'text', text: message }]
    }
  };
}

/** Give every call a dead holder left open its final receipt. Nothing is sent or run again. */
export async function settleInterruptedCalls(
  ledger: RunLedgerPort,
  ownership: SessionOwnershipRecord,
  calls: readonly CallCorrelationRecord[]
): Promise<readonly CallCorrelationRecord[]> {
  const open = openCalls(ownership, calls);
  if (!open.length || !ledger.settleInterruptedCalls) return calls;
  for (const call of open)
    if (call.kind === 'tool')
      await ledger.discardUncommittedResourceStage?.(ownership, call.callId);
  await ledger.settleInterruptedCalls(
    ownership,
    new Map(open.map((call) => [call.callId, interruptedReceipt(call)]))
  );
  return ledger.loadCorrelations(ownership.runId);
}

/** What the model is told about a call whose result never reached the conversation.
 * The recorded value itself is withheld: showing it needs the live policy check of a replay. */
function lostResult(call: CallCorrelationRecord | undefined): string {
  if (!call) return 'This call had not started when the app stopped. Run it if it is still needed.';
  if (call.reviewedEffect === 'applied')
    return 'The original write was confirmed by reconciliation. Do not submit it again.';
  if (call.reviewedEffect === 'not-applied')
    return 'Reconciliation confirmed that the original write did not take effect and cannot arrive later. Check current authorization before any new action.';
  if (call.receipt?.outcome === 'succeeded')
    return 'This call completed before the app stopped, but its result was not kept. Do not repeat an action; read the current state if its result is needed.';
  if (call.receipt?.reason === HOST_INTERRUPTED)
    return (call.receipt.result as ToolExecutionResult & { isError: true }).error.message;
  return call.receipt?.outcome === 'external-unknown'
    ? 'The outcome of this call is unknown. Check the actual state first and do not repeat it. If it cannot be checked, tell the user.'
    : 'This call did not succeed before the app stopped, and its result was not kept.';
}

/** Messages the interrupted turn took from the inbox but never put in the conversation. */
function unsurfacedMessages(events: readonly SessionEvent[]): UserMessage[] {
  const queues: Record<string, UserMessage[]> = { 'next-step': [], 'next-turn': [] };
  let claimed: UserMessage[] = [];
  for (const event of events) {
    if (event.type === 'turn/start') claimed = [];
    if (event.type !== 'agent/inbox/spliced') continue;
    const { target, start, removedCount, inserted, outcome } = event.data;
    const removed = queues[target]!.splice(start, removedCount ?? 0, ...inserted);
    if (outcome !== 'canceled') claimed.push(...removed);
  }
  const present = new Set([
    ...events.flatMap((event) => (event.type === 'user/message' ? [event.data.id] : [])),
    ...Object.values(queues)
      .flat()
      .map((message) => message.id)
  ]);
  return claimed.filter((message) => !present.has(message.id));
}

/** Continue a run a stopped host interrupted, when its exact position cannot be proven.
 * The interrupted turn is closed, open calls receive their final receipt, and the next model
 * request is told what to check. Records that contradict each other still refuse. */
export async function resumeInterruptedRun(
  agent: Agent,
  ledger: RunLedgerPort,
  ownership: SessionOwnershipRecord,
  inputs: readonly RunInputRecord[],
  recorded: readonly CallCorrelationRecord[],
  approvals?: readonly ResumableToolApproval[]
): Promise<ReadonlySet<string> | undefined> {
  const events = await agent.session.readHistory();
  const unresolved = foldInputProcessing(events).unresolved;
  const pending = inputs.filter((row) => !isRunInputProcessed(row));
  const claimed = pending.filter((row) => unresolved.has(row.inputId));
  if (
    !claimed.length ||
    claimed.length !== unresolved.size ||
    pending.some((row) => row.recoveryRequired)
  )
    return;
  const edge = events.findLast((event) => event.type === 'turn/start' || event.type === 'turn/end');
  const end = edge?.type === 'turn/end' ? edge.data.reason : undefined;
  const stopped =
    end?.kind === 'interrupted' || (end?.kind === 'aborted' && end.reason?.kind === 'disposed');
  if (end && !stopped) return;
  if (!validNotDispatchedProofs(ownership, events, recorded)) return;
  const surfaced = new Set(
    events.flatMap((event) =>
      event.type === 'tool/result' ? [`tool:${event.data.message.source.callId}`] : []
    )
  );
  const open = openCalls(ownership, recorded);
  if (
    !stopped &&
    !open.length &&
    !hostCancelledModel(recorded) &&
    !recorded.some(
      (call) => call.receipt?.outcome === 'external-unknown' && !surfaced.has(call.callId)
    )
  )
    return;
  const notices = events.filter(isNotice);
  if (notices.length >= MAX_INTERRUPTIONS)
    throw new InputReconciliationError(
      `应用在这项任务运行期间已中断 ${MAX_INTERRUPTIONS} 次，不再自动继续。请核对已完成的内容后重新发送消息。`
    );
  if (open.length && !ledger.settleInterruptedCalls) return;
  const calls = await settleInterruptedCalls(ledger, ownership, recorded);
  const byId = new Map(calls.map((call) => [call.callId, call]));
  const closers = interruptedTurnClosers(events);
  // Never downgrade an open tool call with a durable approval row into a
  // generic TOOL_NOT_STARTED prompt that would abandon pending approvals or
  // invite the model to retry a rejected/expired action under a fresh callId.
  for (const closer of closers) {
    if (closer.type !== 'tool/result') continue;
    const { callId } = closer.data.message.source;
    if (byId.has(`tool:${callId}`)) continue;
    const approval = approvals?.find(
      (row) =>
        row.runId === ownership.runId &&
        row.runtimeSessionId === ownership.runtimeSessionId &&
        row.callId === callId &&
        (row.status === 'pending' ||
          row.status === 'approved' ||
          row.status === 'rejected' ||
          row.status === 'cancelled')
    );
    if (approval)
      throw new InputReconciliationError(
        `input_reconciliation_required: run ${ownership.runId} has an unresolved tool approval (${callId}: ${approval.status}) that cannot be closed as not started`
      );
  }
  const { session, inbox } = agent;
  for (const closer of closers) {
    if (closer.type === 'tool/result') {
      const { callId } = closer.data.message.source;
      const call = byId.get(`tool:${callId}`);
      session.append(
        'tool/result',
        {
          ...closer.data,
          message: createToolResultMessage({
            callId,
            content: [{ type: 'text', text: lostResult(call) }],
            isError: true
          }),
          ...(call ? {} : { error: { name: 'ToolNotStartedError', code: TOOL_NOT_STARTED } })
        },
        {
          surfaceOp: 'append',
          ...(closer.sourceEventSeqs ? { sourceEventSeqs: [...closer.sourceEventSeqs] } : {})
        }
      );
    } else if (closer.type === 'step/end') session.append('step/end', closer.data);
    else if (closer.type === 'turn/end') session.append('turn/end', closer.data);
  }
  for (const message of unsurfacedMessages(events)) inbox.append('next-step', message);
  const model = lastModelCall(calls);
  const waiting = notices.at(-1);
  // A notice no request has seen yet is still the boundary the next request starts from.
  let notice = waiting && !(model && sees(model) >= waiting.seq) ? waiting.data : undefined;
  if (!notice) {
    notice = createUserMessage({
      source: {
        kind: 'host-recovery',
        callId: model?.callId ?? '',
        requestDigest: model?.modelInput?.requestDigest ?? ''
      },
      content: [{ type: 'text', text: NOTICE }]
    });
    session.append('user/message', notice, { surfaceOp: 'append' });
  }
  // The queued copy only wakes the loop, which never appends this kind again.
  if (![...inbox.nextStep, ...inbox.nextTurn].some((message) => message.id === notice.id))
    inbox.append('next-step', notice);
  return new Set(claimed.map((row) => row.inputId));
}
