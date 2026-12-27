import { currentCapabilityId } from '@keeco/contracts';
import { canCommitResource } from '@keeco/plugins/composition/session-policy';
import { workspaceEditor } from '../session-tool-roles.js';
import { supportsFolderWriteRecovery } from '../application-permission-port.js';
import { toolResultContext } from '@keeco/harness/runtime/tools';
import {
  nativeAssistantBoundary,
  nativeRecoveryCallsSettled,
  nativeResponseRoute,
  UNSTARTED_TOOL_RESULT_TEXT,
  validNotDispatchedProofs
} from './native-recovery-evidence.js';
import { finishConditionOf } from './conditional-finish.js';
import { finishRecoveredTurn } from './native-turn-recovery.js';
import {
  cancelledStreamedReadReceipt,
  isSessionPlanWaitIntent,
  foldInputProcessing,
  enforceToolFailureLimit,
  isRunInputProcessed,
  sealModelDispatchInput,
  validNativeModelEntry,
  type CallCorrelationRecord,
  type RunInputRecord,
  type RunLedgerPort,
  type SessionOwnershipRecord
} from '@keeco/harness';
import type { Agent } from '@keeco/harness/runtime/agent';
import type { SessionEvent } from '@keeco/harness/runtime/session';
import type { ToolExecutionResult, ToolRuntime } from '@keeco/harness/runtime/tools';
import { createToolResultMessage, type UserMessage } from '@keeco/harness/runtime/types';

export function hasAtomicResourceCommit(call: CallCorrelationRecord): boolean {
  return (
    call.intent?.resourceCommit === 'pg-atomic-v1' &&
    canCommitResource(call.intent.executionPin?.capability)
  );
}

export interface ResumableToolApproval {
  readonly runId: string;
  readonly runtimeSessionId: string;
  readonly callId: string;
  readonly toolName: string;
  readonly status: string;
}

type UnstartedTool = {
  readonly kind: 'unstarted';
  readonly data: ToolCallEvent['data'];
  readonly event?: ToolCallEvent;
  readonly proof: NonNullable<
    Extract<SessionEvent, { type: 'tool/result' }>['data']['notDispatched']
  >;
};
type PendingTool =
  | {
      readonly kind: 'receipt' | 'resource-retry' | 'child-wait';
      readonly event: ToolCallEvent;
      readonly call: CallCorrelationRecord;
    }
  | {
      readonly kind: 'cancelled-read';
      readonly call: CallCorrelationRecord;
      readonly data: ToolCallEvent['data'];
    }
  | {
      /** A finish whose write is already recorded. Only its condition is still to be judged. */
      readonly kind: 'finish';
      readonly data: ToolCallEvent['data'];
      readonly event?: ToolCallEvent;
    }
  | {
      /** A tool call interrupted before dispatch while holding a durable approval row. */
      readonly kind: 'approval-resume';
      readonly data: ToolCallEvent['data'];
      readonly event?: ToolCallEvent;
    }
  | UnstartedTool;
type ToolCallEvent = Extract<SessionEvent, { type: 'tool/call' }>;
export interface NativeToolRecoveryPlan {
  readonly restored: ReadonlySet<string>;
  readonly contexts: readonly UserMessage[];
  readonly concluded?: { turn: number; step: number };
  readonly pending: readonly PendingTool[];
  readonly hasUnstarted: boolean;
}
const digest = (value: unknown) => sealModelDispatchInput({ value: value ?? null }).requestDigest;

export function isNativeAvailabilityRefusal(call: CallCorrelationRecord | undefined): boolean {
  const receipt = call?.receipt;
  const result = receipt?.result as ToolExecutionResult | undefined;
  return (
    call?.intent?.notDispatched === true &&
    receipt?.outcome === 'failed' &&
    receipt.toolResultVersion === 'native-tool-result-v1' &&
    result?.isError === true &&
    [
      'UNKNOWN_TOOL',
      'TOOL_NOT_LOADED',
      'TASK_MODE_RESTRICTED',
      'RECOVERY_SCOPE_RESTRICTED'
    ].includes(result.error?.info?.code ?? '')
  );
}

/** Read-side proof only. Runtime replay must still pass the current tool
 * contract/policy and the ledger's live-fence, exact-intent replay check. */
export function nativeToolRecoveryPlan(
  ownership: SessionOwnershipRecord,
  events: readonly SessionEvent[],
  inputs: readonly RunInputRecord[],
  calls: readonly CallCorrelationRecord[],
  allowUnstarted = false,
  resources?: {
    readonly pgAtomic?: boolean;
    readonly diskCalls?: ReadonlySet<string>;
    readonly approvals?: readonly ResumableToolApproval[];
  }
): NativeToolRecoveryPlan | undefined {
  if (!validNotDispatchedProofs(ownership, events, calls)) return;
  const processing = foldInputProcessing(events);
  const claimed = inputs.filter((row) => processing.unresolved.has(row.inputId));
  if (
    !claimed.length ||
    claimed.length !== processing.unresolved.size ||
    claimed.some((row) => row.recoveryRequired || isRunInputProcessed(row))
  )
    return;
  const byId = new Map(calls.map((call) => [call.callId, call]));
  const assistant = events.findLast((event) => event.type === 'assistant/message');
  if (!assistant || assistant.type !== 'assistant/message' || assistant.data.interrupted) return;
  // A later executed model response has its own consumption boundary. This
  // proof cannot skip it just because all earlier tools are known.
  if (
    calls.some(
      (call) =>
        call.kind === 'model' &&
        validNativeModelEntry(call.modelInput) &&
        Number((call.modelInput.request.boundary as { seq?: number } | undefined)?.seq) >=
          assistant.seq
    )
  )
    return;
  if (
    !claimed.some((row) => row.sessionEventSeq !== undefined && row.sessionEventSeq < assistant.seq)
  )
    return;
  const blocks = assistant.data.message.content.filter((block) => block.type === 'tool-call');
  if (!blocks.length || new Set(blocks.map((block) => block.id)).size !== blocks.length) return;
  const boundary = nativeAssistantBoundary(ownership, events, calls, assistant);
  if (!boundary) return;
  const model = calls.find(
    (call) =>
      call.kind === 'model' &&
      validNativeModelEntry(call.modelInput) &&
      call.modelInput.entry.phase === 'entered' &&
      call.modelInput.request.sessionId === ownership.runtimeSessionId &&
      call.callId === `dsh:${ownership.runtimeSessionId}:boundary:${boundary.seq}` &&
      digest(call.modelInput.request.boundary) === digest(boundary) &&
      nativeResponseRoute(call, assistant.data.message.source) &&
      Number((call.modelInput.request.boundary as { seq?: number } | undefined)?.seq) <
        assistant.seq &&
      call.receipt?.outcome === 'succeeded' &&
      digest((call.receipt.result as { toolCalls?: unknown } | undefined)?.toolCalls) ===
        digest(blocks.map(({ id, name, arguments: args }) => ({ id, name, arguments: args })))
  );
  if (
    !model ||
    !validNativeModelEntry(model.modelInput) ||
    !Array.isArray(model.modelInput.request.messages)
  )
    return;
  const messages = new Set(model.modelInput.request.messages.map(digest));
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
  // The PG marker proves rollback without a receipt. Desktop file recovery
  // requires the disk owner's evidence for this exact call. All other effects
  // must already be settled before the batch can continue. A session plan may
  // reopen its original command-keyed child wait; it cannot create a second child.
  const retryable = new Set(
    calls.filter((call) => {
      const capability = call.intent?.executionPin?.capability;
      const pg = resources?.pgAtomic && hasAtomicResourceCommit(call);
      const disk =
        resources?.diskCalls?.has(call.callId) &&
        !call.intent?.resourceCommit &&
        call.providerOrTool === capability &&
        supportsFolderWriteRecovery(capability);
      return (
        (pg || disk || isSessionPlanWaitIntent(call.intent)) &&
        call.runId === ownership.runId &&
        call.kind === 'tool' &&
        !call.intent?.notDispatched &&
        (call.dispatchState === 'in-flight' || call.dispatchState === 'external-unknown') &&
        !!call.writerFence &&
        call.writerFence !== ownership.writerFence &&
        !!call.intentRecordedAt &&
        !call.receipt &&
        !call.receiptRecordedAt
      );
    })
  );
  if (
    !nativeRecoveryCallsSettled(
      ownership.runId,
      calls.filter((call) => !retryable.has(call))
    )
  )
    return;
  if (
    retryable.size &&
    inputs.some(
      (row) =>
        !isRunInputProcessed(row) &&
        (!processing.unresolved.has(row.inputId) ||
          row.sessionEventSeq === undefined ||
          row.sessionEventSeq > boundary.seq)
    )
  )
    return;
  const pending: PendingTool[] = [];
  let hasUnstarted = false;
  const surfaced = new Set(
    events.flatMap((event) => (event.type === 'user/message' ? [event.data.id] : []))
  );
  const contextMessages = new Map<string, UserMessage>();
  const continuations = new Map<string, UserMessage>();
  const queues: Record<string, UserMessage[]> = { 'next-step': [], 'next-turn': [] };
  const canceled = new Set<string>();
  for (const event of events) {
    if (event.type !== 'agent/inbox/spliced') continue;
    const { target, start, removedCount, inserted, outcome } = event.data;
    const removed = queues[target]!.splice(start, removedCount ?? 0, ...inserted);
    if (outcome === 'canceled') for (const message of removed) canceled.add(message.id);
    if (event.seq > assistant.seq && target === 'next-step')
      for (const message of [...inserted, ...removed]) continuations.set(message.id, message);
    for (const message of inserted) {
      const previous = contextMessages.get(message.id);
      if (previous && digest(previous) !== digest(message)) return;
      contextMessages.set(message.id, message);
    }
  }
  const queued = new Set(
    Object.values(queues)
      .flat()
      .map((message) => message.id)
  );
  // Stop hooks may steer after a concluding tool. A later pre-step can consume
  // that message and fail before surfacing it. Restore this durable work too,
  // even though it was not part of the tool receipt's deferred context IDs.
  const contexts = [...continuations.values()].filter(
    (message) => !canceled.has(message.id) && !surfaced.has(message.id) && !queued.has(message.id)
  );
  for (const message of contexts) queued.add(message.id);
  let hasContext = [...continuations.keys()].some((id) => !canceled.has(id));
  let concluded = false;
  for (const block of blocks) {
    const matches = events.filter(
      (event): event is ToolCallEvent =>
        event.type === 'tool/call' &&
        event.data.callId === block.id &&
        event.data.turn === assistant.data.turn &&
        event.data.step === assistant.data.step
    );
    const event = matches[0];
    const call = byId.get(`tool:${block.id}`);
    const results = events.filter(
      (entry) =>
        entry.type === 'tool/result' &&
        entry.data.message.source.callId === block.id &&
        entry.data.turn === assistant.data.turn &&
        entry.data.step === assistant.data.step
    );
    if (results.length > 1) return;
    const committed = results[0];
    if (!call) {
      if (
        matches.length > 1 ||
        (event && (event.data.name !== block.name || event.data.arguments !== block.arguments)) ||
        events.some(
          (entry) =>
            entry.type === 'tool/call' &&
            entry.data.callId === block.id &&
            (entry.data.turn !== assistant.data.turn || entry.data.step !== assistant.data.step)
        )
      )
        return;
      if (!committed) {
        if (
          events.some(
            (entry) =>
              entry.seq > assistant.seq &&
              ((entry.type === 'turn/end' && entry.data.turn === assistant.data.turn) ||
                (entry.type === 'step/end' &&
                  entry.data.turn === assistant.data.turn &&
                  entry.data.step === assistant.data.step))
          )
        )
          return;
        let parsedArgs: unknown;
        let validArgs = true;
        try {
          parsedArgs = block.arguments ? JSON.parse(block.arguments) : {};
        } catch {
          validArgs = false;
        }
        const approval =
          validArgs &&
          parsedArgs &&
          typeof parsedArgs === 'object' &&
          !Array.isArray(parsedArgs) &&
          resources?.approvals?.find(
            (row) =>
              row.runId === ownership.runId &&
              row.runtimeSessionId === ownership.runtimeSessionId &&
              row.callId === block.id &&
              row.toolName === block.name &&
              (row.status === 'pending' ||
                row.status === 'approved' ||
                row.status === 'rejected' ||
                row.status === 'cancelled')
          );
        if (approval) {
          const data = {
            turn: assistant.data.turn,
            step: assistant.data.step,
            callId: block.id,
            name: block.name,
            arguments: block.arguments
          };
          pending.push({ kind: 'approval-resume', data, ...(event ? { event } : {}) });
          continue;
        }
      }
      if (!allowUnstarted) return;
      const proof = {
        version: 'native-unstarted-tool-v1' as const,
        modelCallId: model.callId,
        requestDigest: model.modelInput.requestDigest
      };
      if (committed) {
        if (committed.type !== 'tool/result' || !event || !committed.data.message.isError) return;
        // Two results prove the body never ran. A recovery-written one carries its
        // own proof; the live harness writes ABORTED_BEFORE_DISPATCH when a disposal
        // stops the batch, and the absent dispatch intent is the proof here.
        const code = committed.data.error?.code;
        const provenNoEffect =
          code === 'TOOL_NOT_STARTED'
            ? digest(committed.data.notDispatched) === digest(proof)
            : code === 'ABORTED_BEFORE_DISPATCH' && committed.data.notDispatched === undefined;
        if (
          !provenNoEffect ||
          digest(committed.sourceEventSeqs) !== digest([event.seq]) ||
          committed.data.continuation?.version !== 'native-tool-consumption-v1' ||
          committed.data.continuation.concludesTurn ||
          committed.data.continuation.contextIds.length
        )
          return;
      } else {
        const data = {
          turn: assistant.data.turn,
          step: assistant.data.step,
          callId: block.id,
          name: block.name,
          arguments: block.arguments
        };
        if (
          !hasUnstarted &&
          block === blocks.at(-1) &&
          pending.every((entry) => entry.kind === 'receipt') &&
          finishesOnCondition(block)
        ) {
          pending.push({ kind: 'finish', data, ...(event ? { event } : {}) });
          continue;
        }
        pending.push({ kind: 'unstarted', data, ...(event ? { event } : {}), proof });
      }
      hasUnstarted = true;
      continue;
    }
    const receipt = call.receipt;
    const result = receipt?.result as ToolExecutionResult | undefined;
    let args: unknown;
    try {
      args = block.arguments ? JSON.parse(block.arguments) : {};
    } catch {
      args = block.arguments;
    }
    // Takeover can discard an uncommitted read after its parent completed
    // but before the live writer appended the Session call. Only the exact
    // cancellation can be restored here. No private value or body is replayed.
    if (
      !event &&
      !committed &&
      call.intent?.streamedRead?.modelCallId === model.callId &&
      call.intent.streamedRead.requestDigest === model.modelInput.requestDigest &&
      call.kind === 'tool' &&
      call.intent.sideEffect === 'none' &&
      call.writerFence === model.writerFence &&
      call.runtimeCallId === block.id &&
      call.attemptId === `tool:${ownership.runId}:${block.id}` &&
      call.providerOrTool === block.name &&
      digest(call.intent.requestedArguments ?? call.intent.arguments) === digest(args) &&
      digest(receipt) === digest(cancelledStreamedReadReceipt()) &&
      Array.isArray(model.modelInput.request.tools) &&
      model.modelInput.request.tools.some((tool) => tool?.name === block.name) &&
      !events.some((entry) => entry.type === 'tool/call' && entry.data.callId === block.id)
    ) {
      if (
        events.some(
          (entry) =>
            entry.seq > assistant.seq &&
            ((entry.type === 'turn/end' && entry.data.turn === assistant.data.turn) ||
              (entry.type === 'step/end' &&
                entry.data.turn === assistant.data.turn &&
                entry.data.step === assistant.data.step))
        )
      )
        return;
      pending.push({
        kind: 'cancelled-read',
        call,
        data: {
          turn: assistant.data.turn,
          step: assistant.data.step,
          callId: block.id,
          name: block.name,
          arguments: block.arguments
        }
      });
      continue;
    }
    const retry = retryable.has(call);
    if (
      matches.length !== 1 ||
      !event ||
      event.data.name !== block.name ||
      event.data.arguments !== block.arguments ||
      call.kind !== 'tool' ||
      ((!retry || call.runtimeCallId !== undefined) && call.runtimeCallId !== block.id) ||
      call.providerOrTool !== block.name ||
      !call.intent ||
      (isNativeAvailabilityRefusal(call) &&
        (event.seq <= assistant.seq ||
          call.attemptId !== `tool:${ownership.runId}:${block.id}` ||
          !call.writerFence ||
          events.some(
            (entry) =>
              entry.type === 'tool/call' && entry.data.callId === block.id && entry !== event
          ))) ||
      digest(call.intent.requestedArguments ?? call.intent.arguments) !== digest(args)
    )
      return;
    if (retry) {
      if (
        event.seq <= assistant.seq ||
        call.attemptId !== `tool:${ownership.runId}:${block.id}` ||
        committed ||
        !args ||
        typeof args !== 'object' ||
        Array.isArray(args) ||
        !Array.isArray(model.modelInput.request.tools) ||
        !model.modelInput.request.tools.some((tool) => tool?.name === block.name) ||
        events.some(
          (entry) =>
            (entry.type === 'tool/call' && entry.data.callId === block.id && entry !== event) ||
            (entry.seq > assistant.seq &&
              ((entry.type === 'turn/end' && entry.data.turn === event.data.turn) ||
                (entry.type === 'step/end' &&
                  entry.data.turn === event.data.turn &&
                  entry.data.step === event.data.step)))
        )
      )
        return;
      pending.push({
        kind: isSessionPlanWaitIntent(call.intent) ? 'child-wait' : 'resource-retry',
        event,
        call
      });
      retryable.delete(call);
      continue;
    }
    if (
      receipt?.toolResultVersion !== 'native-tool-result-v1' ||
      !result ||
      typeof result.isError !== 'boolean' ||
      !Array.isArray(result.content) ||
      (result.isError
        ? !result.error ||
          typeof result.error.message !== 'string' ||
          receipt.outcome === 'succeeded'
        : receipt.outcome !== 'succeeded' || !Object.hasOwn(result, 'value'))
    )
      return;
    if (committed) {
      if (
        committed.type !== 'tool/result' ||
        ['TOOL_OUTCOME_UNKNOWN', 'TOOL_NOT_STARTED'].includes(committed.data.error?.code ?? '') ||
        committed.sourceEventSeqs?.length !== 1 ||
        committed.sourceEventSeqs[0] !== event.seq ||
        !committed.data.continuation ||
        committed.data.continuation.contextIds.some(
          (id) => canceled.has(id) || (!surfaced.has(id) && !contextMessages.has(id))
        )
      )
        return;
      for (const id of committed.data.continuation.contextIds) {
        hasContext = true;
        if (!surfaced.has(id) && !queued.has(id)) {
          contexts.push(contextMessages.get(id)!);
          queued.add(id);
        }
      }
      concluded ||= committed.data.continuation.concludesTurn;
    } else {
      if (receipt.outcome === 'external-unknown') return;
      // Never append into an already closed step/turn, or rewrite synthetic errors.
      if (
        events.some(
          (entry) =>
            entry.seq > event.seq &&
            ((entry.type === 'turn/end' && entry.data.turn === event.data.turn) ||
              (entry.type === 'step/end' &&
                entry.data.turn === event.data.turn &&
                entry.data.step === event.data.step))
        )
      )
        return;
      pending.push({ kind: 'receipt', event, call });
    }
  }
  if (retryable.size) return; // An unsettled call outside this assistant batch.
  concluded &&= !hasUnstarted && !hasContext && queues['next-step']!.length === 0;
  if (
    concluded &&
    events.some((event) => event.type === 'turn/end' && event.data.turn === assistant.data.turn)
  )
    return;
  return {
    restored: new Set(claimed.map((row) => row.inputId)),
    pending,
    hasUnstarted,
    contexts,
    ...(concluded ? { concluded: { turn: assistant.data.turn, step: assistant.data.step } } : {})
  };
}

function finishesOnCondition(block: { name: string; arguments: string }) {
  try {
    return !!finishConditionOf(block.name, JSON.parse(block.arguments));
  } catch {
    return false;
  }
}

// The folder owner can upgrade an interrupted edit's apparent refusal to an
// unknown effect. Only consume the exact refusal it settled as a known failure.
async function settledEditRefusal(
  ledger: RunLedgerPort,
  call: CallCorrelationRecord,
  result: ToolExecutionResult
) {
  if (
    !ledger.listRecoverableResourceCalls ||
    result.error?.info?.code !== 'DISPATCH_REFUSED' ||
    call.intent?.notDispatched ||
    call.intent?.resourceCommit ||
    call.intent?.executionPin?.capability !== call.providerOrTool ||
    !workspaceEditor ||
    currentCapabilityId(call.providerOrTool) !== workspaceEditor
  )
    return false;
  const settled = call.receipt
    ? call
    : (await ledger.loadCorrelations(call.runId, [call.callId]))[0];
  return (
    settled?.callId === call.callId &&
    settled.runId === call.runId &&
    settled.attemptId === call.attemptId &&
    settled.providerOrTool === call.providerOrTool &&
    settled.dispatchState === 'completed' &&
    settled.receipt?.outcome === 'failed' &&
    settled.receipt.toolResultVersion === 'native-tool-result-v1' &&
    digest(settled.receipt.result) === digest(result)
  );
}

/** Consume known receipts and recover fenced resource calls through ToolRuntime.
 * Declarations without a durable intent remain explicit non-execution results. */
export async function consumeNativeToolReceipts(
  agent: Agent,
  signal: AbortSignal,
  plan: NativeToolRecoveryPlan,
  ledger: RunLedgerPort,
  executeCall: (
    /** The recorded call, a finish id, or a resumable approval call. */
    call:
      | CallCorrelationRecord
      | string
      | { readonly kind: 'approval-resume'; readonly callId: string },
    execute: () => Promise<ToolExecutionResult>
  ) => Promise<ToolExecutionResult>
): Promise<void> {
  const tools = agent.ctx.get('tools') as ToolRuntime;
  for (const context of plan.contexts)
    agent.inbox.splice('next-step', agent.inbox.nextStep.length, 0, [context]);
  let concluded = plan.concluded !== undefined;
  for (const pending of plan.pending) {
    signal.throwIfAborted();
    if (pending.kind === 'unstarted') {
      const event = pending.event ?? agent.session.append('tool/call', pending.data);
      agent.session.append(
        'tool/result',
        {
          turn: event.data.turn,
          step: event.data.step,
          message: createToolResultMessage({
            callId: event.data.callId,
            content: [
              {
                type: 'text',
                text: UNSTARTED_TOOL_RESULT_TEXT
              }
            ],
            isError: true
          }),
          error: { name: 'ToolNotStarted', code: 'TOOL_NOT_STARTED' },
          notDispatched: pending.proof,
          continuation: {
            version: 'native-tool-consumption-v1',
            contextIds: [],
            concludesTurn: false
          }
        },
        { surfaceOp: 'append', sourceEventSeqs: [event.seq] }
      );
      continue;
    }
    const event =
      pending.kind === 'cancelled-read'
        ? agent.session.append('tool/call', pending.data)
        : pending.kind === 'finish' || pending.kind === 'approval-resume'
          ? (pending.event ?? agent.session.append('tool/call', pending.data))
          : pending.event;
    const call =
      pending.kind === 'finish'
        ? `tool:${event.data.callId}`
        : pending.kind === 'approval-resume'
          ? { kind: 'approval-resume' as const, callId: `tool:${event.data.callId}` }
          : pending.call;
    const result = await executeCall(call, () =>
      tools.execute({
        agent,
        signal,
        callId: event.data.callId,
        name: event.data.name,
        arguments: event.data.arguments ? JSON.parse(event.data.arguments) : {}
      })
    );
    signal.throwIfAborted();
    // Refusals require a matching, revalidated receipt.
    if (
      result.isError &&
      pending.kind !== 'finish' &&
      pending.kind !== 'approval-resume' &&
      (pending.kind !== 'resource-retry' && pending.kind !== 'child-wait'
        ? ['UNKNOWN_TOOL', 'DISPATCH_REFUSED', 'EXTERNAL_UNKNOWN']
        : ['DISPATCH_REFUSED', 'EXTERNAL_UNKNOWN']
      ).includes(result.error.info?.code ?? '') &&
      !(
        pending.kind === 'receipt' &&
        isNativeAvailabilityRefusal(pending.call) &&
        digest(result) === digest(pending.call.receipt?.result)
      ) &&
      !(await settledEditRefusal(ledger, pending.call, result))
    )
      throw new Error('native_tool_receipt_consumption_blocked');
    agent.session.append(
      'tool/result',
      {
        turn: event.data.turn,
        step: event.data.step,
        message: createToolResultMessage({
          callId: event.data.callId,
          content: toolResultContext(result),
          isError: result.isError
        }),
        continuation: {
          version: 'native-tool-consumption-v1',
          contextIds: (result.additionalContexts ?? []).map((context) => context.id),
          concludesTurn: result.concludesTurn === true
        },
        ...(result.error?.info ? { error: result.error.info } : {}),
        ...(result.observation ? { observation: result.observation } : {}),
        ...(result.meta !== undefined ? { meta: result.meta } : {})
      },
      { surfaceOp: 'append', sourceEventSeqs: [event.seq] }
    );
    for (const context of result.additionalContexts ?? [])
      agent.inbox.splice('next-step', agent.inbox.nextStep.length, 0, [context]);
    concluded ||= result.concludesTurn === true;
  }
  if (concluded && !plan.hasUnstarted && agent.inbox.nextStep.length === 0) {
    const last = plan.pending.at(-1);
    const position =
      plan.concluded ??
      (last && last.kind !== 'unstarted'
        ? last.kind === 'cancelled-read' ||
          last.kind === 'finish' ||
          last.kind === 'approval-resume'
          ? last.data
          : last.event.data
        : undefined);
    if (position) await finishRecoveredTurn(agent, signal, position);
  } else {
    const assistant = agent.session
      .workingEvents()
      .findLast((event) => event.type === 'assistant/message');
    if (assistant?.type === 'assistant/message')
      enforceToolFailureLimit(agent.session, assistant.data, signal);
  }
}
