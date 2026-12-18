import type { DriverTranscriptEntry, ModelContentPart, ModelResponse } from '@keeco/agent-protocol';
import type { SessionToolRole } from '@keeco/contracts';
// Deep import (not the Node barrel): the barrel installs Node crypto
// defaults as a side effect, which is correct on Node but would put a
// node:crypto import into Node-free closures (the mobile trusted bundle)
// that reach this module. The module itself is dependency-free.
import { toolMediaParts } from '@keeco/agent-protocol/tool-media';
import { requireDefaultAgentRuntimeDeepEqual } from '../platform-facilities.js';
import { isPlanWorkTool, proposedPlan, PLAN_PROGRESS_REMINDER } from './plan-progress.js';
// Re-export from the deep module too: the barrel value export would drag the
// barrel's Node-default side effect into Node-free closures.
export { toolMediaParts } from '@keeco/agent-protocol/tool-media';
export type { ModelContentPart, ModelMediaSource } from '@keeco/agent-protocol';
export type {
  DriverTranscriptToolCall,
  DriverTranscriptEntry,
  ModelResponse
} from '@keeco/agent-protocol';

export interface DriverPendingTool {
  /** Tool call id assigned by the model response; the service maps it to ledger call ids. */
  toolCallId: string;
  name: string;
  arguments: string;
}

export interface DriverState {
  /**
   * Provider identity persisted with the decision state; absent means the
   * legacy default. `recovery` is pinned only by drivers declaring
   * 'restart-only' (H-1); absent means 'checkpoint-compatible', so rows
   * written before the declaration keep their existing resumption rule.
   * `executor` scopes a restart-only checkpoint to the service instance that
   * advanced it (review 2026-10-09 #2): any other holder — including a
   * rebuilt process — must converge the run explicitly instead of executing
   * its calls or folding its receipts.
   */
  strategy?: {
    id: string;
    version: string;
    recovery?: DriverRecovery;
    executor?: string;
  };
  /**
   * Transcript/driver contract version. Absent = 1 (pre-contract states still
   * restorable from old checkpoints); 2 adds verbatim tool calls on assistant
   * transcript entries. Writers always emit the current version; readers must
   * tolerate both.
   */
  version?: number;
  iteration: number;
  transcript: DriverTranscriptEntry[];
  pendingTools: DriverPendingTool[];
  phase: 'model' | 'tools' | 'done';
  finalOutput: string | null;
  finalContentParts?: ModelResponse['contentParts'];
  /** Durable adoption receipts, committed with the transcript under its version CAS. */
  adoptedSteers?: SteerSupplement[];
  /** Accepted supplements awaiting an actual tool dispatch, without waking the loop. */
  pendingSteers?: SteerSupplement[];
  /** Only successful plan receipts from this run; never inferred from prose. */
  plan?: { text: string; status: 'pending' | 'in_progress' | 'completed'; editPaths?: string[] }[];
  /** Work since the last plan update. Persists the progress reminder, not an execution permission. */
  planReviewRequired?: boolean;
  completionRetries?: number;
  /** Index of a public text reply immediately before a host finalization checkpoint. */
  checkpointReplyIndex?: number;
  completionFailure?: string;
  requireCompletion?: boolean;
  /** New ordinary runs require explicit finalization once a plan is established. */
  completionPolicy?: 'when-planned';
  /** Successful discovery receipts determine model visibility, not authorization. */
  toolDiscovery?: 'catalog-v2';
  discoveredTools?: string[];
  modelRetryCount?: number;
  modelRetryNotBefore?: string;
  outputRecovery?: { previousOutputTokens?: number; round: number; afterCallId?: string };
}

export const DRIVER_STATE_VERSION = 2;

/**
 * The attachment-only media source a steer supplement part may reference —
 * structurally the protocol's attachment source so the runtime subset stays
 * assignable to ModelContentPart in both directions.
 */
export interface SteerAttachmentSource {
  kind: 'attachment';
  processing?: 'plain-text-v1' | 'document-parse-v1';
  attachmentId: string;
  digest?: string;
  mediaType: string;
  name?: string;
  byteSize?: number;
}

/**
 * The attachment-only subset of ModelContentPart a steer supplement admits
 * (WP09 §10.3 step 4): native parts, inline bytes, URLs and provider files
 * are not supplement carriers — the model-gateway resolves the attachment
 * reference at dispatch, so the durable receipt stays small and revocable.
 */
export type SteerSupplementPart =
  | { type: 'text'; text: string; source?: SteerAttachmentSource }
  | {
      type: 'image' | 'audio' | 'video' | 'file';
      source: SteerAttachmentSource;
      name?: string;
      detail?: 'auto' | 'low' | 'high' | 'original';
    };

/**
 * One accepted steer supplement. `parts` carries
 * attachment-sourced model content prepared under the submitting principal at
 * the delivery seam — the supplement's own 附图.
 */
export interface SteerSupplement {
  inputId: string;
  text: string;
  parts?: readonly SteerSupplementPart[];
}

/** Bounds shared by both steer paths (legacy loop and graph checkpoints). */
export const STEER_PARTS_MAX = 8;
const STEER_PART_TEXT_MAX = 20_000;
const STEER_PART_REF_MAX = 512;

/**
 * Validate steer parts against the attachment-only subset. A violation is a
 * caller defect at this trusted seam (the delivery seam prepares the parts),
 * so it throws instead of mapping onto a delivery outcome — the same way a
 * malformed driver state does.
 */
export function assertSteerParts(
  parts: readonly ModelContentPart[]
): asserts parts is readonly SteerSupplementPart[] {
  if (parts.length > STEER_PARTS_MAX) {
    throw new Error(`steer_parts_invalid: at most ${STEER_PARTS_MAX} parts per supplement`);
  }
  for (const part of parts) {
    if (part.type === 'text') {
      if (typeof part.text !== 'string' || part.text.length > STEER_PART_TEXT_MAX)
        throw new Error('steer_parts_invalid: text part exceeds its bound');
      if (part.source !== undefined && part.source.kind !== 'attachment')
        throw new Error('steer_parts_invalid: only attachment sources are allowed');
    } else if (
      part.type === 'image' ||
      part.type === 'audio' ||
      part.type === 'video' ||
      part.type === 'file'
    ) {
      if (part.source.kind !== 'attachment')
        throw new Error('steer_parts_invalid: only attachment sources are allowed');
      if (
        part.source.attachmentId.length === 0 ||
        part.source.attachmentId.length > STEER_PART_REF_MAX
      )
        throw new Error('steer_parts_invalid: attachment reference exceeds its bound');
      if (part.source.mediaType.length === 0 || part.source.mediaType.length > 255)
        throw new Error('steer_parts_invalid: attachment media type exceeds its bound');
      if (part.name !== undefined && part.name.length > STEER_PART_REF_MAX)
        throw new Error('steer_parts_invalid: attachment name exceeds its bound');
    } else {
      throw new Error('steer_parts_invalid: native parts are not steer supplements');
    }
  }
}

/** Exact receipt identity for replay dedupe: same text AND same parts. */
export function sameSteerParts(
  left: readonly (ModelContentPart | SteerSupplementPart)[] | undefined,
  right: readonly (ModelContentPart | SteerSupplementPart)[] | undefined
): boolean {
  if (left === undefined || left.length === 0) return right === undefined || right.length === 0;
  if (right === undefined || right.length === 0) return false;
  if (left.length !== right.length) return false;
  return left.every((part, index) =>
    requireDefaultAgentRuntimeDeepEqual().deepStrictEqual(
      part as unknown as object,
      right[index] as unknown as object
    )
  );
}

/**
 * H-1 recovery capability of an executor, declared by the driver and pinned
 * with its checkpoints. 'checkpoint-compatible' (the default): the persisted
 * checkpoint is an admissible resumption point for any process holding the
 * same driver identity — same-version implementations continue the original
 * Run across process boundaries exactly as the ledger always has.
 * 'restart-only': the checkpoint is valid only while its advancing lease
 * lives. Once that lease is provably lost, recovery ends the Run explicitly
 * instead of re-dispatching it — continuation is a NEW Run built from
 * standard Session history. Being able to READ that history is never proof
 * that a private checkpoint resumed.
 */
export type DriverRecovery = 'checkpoint-compatible' | 'restart-only';

/**
 * H-1 reader over a PERSISTED checkpoint: which recovery contract governs
 * resuming it? Absent or malformed declarations read as
 * 'checkpoint-compatible' — historical rows predate the field and keep their
 * existing resumption semantics.
 */
export function driverRecoveryOf(state: unknown): DriverRecovery {
  if (typeof state !== 'object' || state === null) return 'checkpoint-compatible';
  const strategy = (state as { strategy?: unknown }).strategy;
  if (typeof strategy !== 'object' || strategy === null) return 'checkpoint-compatible';
  return (strategy as { recovery?: unknown }).recovery === 'restart-only'
    ? 'restart-only'
    : 'checkpoint-compatible';
}

/**
 * H-1 (review 2026-10-09 #2): which executor instance owns resuming this
 * checkpoint? Null for checkpoint-compatible states (any same-driver holder
 * may resume) and for restart-only rows predating the executor pin — those
 * are treated as foreign by the service so the fail-safe direction is to
 * converge, never to silently resume an unattributable checkpoint.
 */
export function restartOnlyExecutorOf(state: unknown): string | null {
  if (driverRecoveryOf(state) !== 'restart-only') return null;
  const strategy = (state as { strategy?: { executor?: unknown } | null }).strategy;
  return typeof strategy?.executor === 'string' ? strategy.executor : null;
}

export function initialDriverState(prompt: string): DriverState {
  return {
    version: DRIVER_STATE_VERSION,
    iteration: 0,
    transcript: [{ role: 'user', content: prompt }],
    pendingTools: [],
    phase: 'model',
    finalOutput: null
  };
}

export type DriverAction =
  | { action: 'create-model-call'; transcript: DriverTranscriptEntry[]; iteration: number }
  | { action: 'create-tool-calls'; tools: DriverPendingTool[] }
  | { action: 'await-receipts' }
  | { action: 'complete'; output: string }
  | { action: 'fail'; code: string; message: string };

export function nextDriverAction(state: DriverState): DriverAction {
  if (state.completionFailure)
    return { action: 'fail', code: 'task_blocked', message: state.completionFailure };
  if (state.phase === 'done' && state.finalOutput !== null)
    return { action: 'complete', output: state.finalOutput };
  if (state.phase === 'tools') {
    if (state.pendingTools.length > 0)
      return { action: 'create-tool-calls', tools: state.pendingTools };
    return {
      action: 'create-model-call',
      transcript: planReviewTranscript(state),
      iteration: state.iteration + 1
    };
  }
  return {
    action: 'create-model-call',
    transcript: planReviewTranscript(state),
    iteration: state.iteration
  };
}

function planReviewTranscript(state: DriverState): DriverTranscriptEntry[] {
  if (!state.plan?.length || !state.planReviewRequired) return state.transcript;
  // Request-local reminder: do not append a growing series of reminders to durable history.
  return [
    ...state.transcript,
    {
      role: 'user',
      content: `${PLAN_PROGRESS_REMINDER}\nCurrent run plan (data): ${JSON.stringify(state.plan)}`
    }
  ];
}

export interface ToolReceiptOutcome {
  toolCallId: string;
  succeeded: boolean;
  output: string;
  sessionRole?: SessionToolRole;
}

/** Pure decision seam. All IO, authorization and commits stay in AgentRunService. */
export interface AgentDriver {
  readonly id: string;
  readonly version: string;
  /** H-1 recovery declaration; absent means 'checkpoint-compatible'. */
  readonly recovery?: DriverRecovery;
  initialize(prompt: string): DriverState;
  next(state: DriverState): DriverAction;
  modelSettled(state: DriverState, response: ModelResponse): DriverState;
  toolsSettled(state: DriverState, outcomes: ToolReceiptOutcome[]): DriverState;
}

export const defaultAgentDriver: AgentDriver = {
  id: 'keeco.agent-loop',
  version: '1',
  recovery: 'checkpoint-compatible',
  initialize: initialDriverState,
  next: nextDriverAction,
  modelSettled: applyModelResponse,
  toolsSettled: applyToolReceipts
};

export function applyModelResponse(state: DriverState, response: ModelResponse): DriverState {
  if (response.toolCalls.length > 0) {
    return {
      ...state,
      version: DRIVER_STATE_VERSION,
      iteration: state.iteration + 1,
      phase: 'tools',
      completionRetries: 0,
      pendingTools: response.toolCalls.map((call) => ({
        toolCallId: call.id,
        name: call.name,
        arguments: call.arguments
      })),
      transcript: [
        ...state.transcript,
        {
          role: 'assistant',
          content: response.content ?? '',
          ...(response.reasoning !== undefined ? { reasoning: response.reasoning } : {}),
          ...(response.contentParts ? { contentParts: response.contentParts } : {}),
          toolName: response.toolCalls.map((c) => c.name).join(','),
          toolCalls: response.toolCalls.map((call) => ({
            id: call.id,
            name: call.name,
            arguments: call.arguments
          }))
        }
      ]
    };
  }
  if (
    state.requireCompletion ||
    (state.completionPolicy === 'when-planned' && state.plan?.length) ||
    state.planReviewRequired ||
    state.plan?.some((step) => step.status !== 'completed')
  ) {
    const retries = state.completionRetries ?? 0;
    return {
      ...state,
      version: DRIVER_STATE_VERSION,
      phase: 'model',
      // The model following a tool round already used iteration+1. Its
      // receipt must not be replayed under the continuation's idempotency key.
      iteration: state.iteration + (state.phase === 'tools' ? 2 : 1),
      completionRetries: retries + 1,
      checkpointReplyIndex: state.transcript.length,
      finalOutput: null,
      transcript: [
        ...state.transcript,
        {
          role: 'assistant',
          content: response.content ?? '',
          ...(response.reasoning !== undefined ? { reasoning: response.reasoning } : {}),
          ...(response.contentParts ? { contentParts: response.contentParts } : {})
        },
        {
          role: 'user',
          content:
            'Execution checkpoint: this task has not been finalized. Continue the authorized work with the available tools, and update agent.plan as steps are actually completed. A progress announcement does not finish the task. Do not mark unperformed work completed. If the user explicitly narrowed or deferred earlier work, update the plan to this request and retain deferred items as future work in the final reply; deferred work alone is not a blocker. When agent.finish is available, call it with the verified final answer and status completed, or status blocked with the concrete unresolved blocker. Otherwise finish the recorded plan before answering. This checkpoint concerns only the current request. If the immediately preceding public answer is complete and correct, set reuseCheckpointReply=true on agent.finish and omit summary. Otherwise supply the corrected answer in summary. Ordinary chat and a completed simple answer need no new plan. Preserve the requested brevity and format.'
        }
      ]
    };
  }
  return {
    ...state,
    version: DRIVER_STATE_VERSION,
    phase: 'done',
    finalOutput: response.content ?? '',
    ...(response.contentParts ? { finalContentParts: response.contentParts } : {})
  };
}

export function applyToolReceipts(state: DriverState, settled: ToolReceiptOutcome[]): DriverState {
  const byCall = new Map(settled.map((outcome) => [outcome.toolCallId, outcome]));
  const transcript = [...state.transcript];
  let plan = state.plan;
  let planReviewRequired = state.planReviewRequired ?? false;
  const discoveredTools = new Set(state.discoveredTools ?? []);
  for (const pending of state.pendingTools) {
    const outcome = byCall.get(pending.toolCallId);
    if (
      state.toolDiscovery === 'catalog-v2' &&
      pending.name === 'tools.load' &&
      outcome?.succeeded
    ) {
      try {
        const result: unknown = JSON.parse(outcome.output);
        const discovery = result as { toolDiscovery?: unknown; loadedTools?: unknown } | null;
        if (discovery?.toolDiscovery === 'catalog-v2' && Array.isArray(discovery.loadedTools))
          for (const name of discovery.loadedTools)
            if (typeof name === 'string') discoveredTools.add(name);
      } catch {
        // Invalid or failed search results never change visibility.
      }
    }
    if (pending.name === 'agent.plan' && outcome?.succeeded) {
      try {
        const value: unknown = JSON.parse(outcome.output);
        const steps = (value as { steps?: unknown } | null)?.steps;
        if (
          Array.isArray(steps) &&
          steps.length > 0 &&
          steps.every((step: unknown) => {
            if (!step || typeof step !== 'object') return false;
            const item = step as Record<string, unknown>;
            return (
              typeof item['text'] === 'string' &&
              ['pending', 'in_progress', 'completed'].includes(String(item['status']))
            );
          })
        ) {
          plan = steps as NonNullable<DriverState['plan']>;
          if (proposedPlan(state)) planReviewRequired = false;
        }
      } catch {
        // Failed/unparseable receipts cannot clear a previously accepted plan.
      }
    }
    transcript.push({
      role: 'tool',
      ...(outcome?.succeeded
        ? (() => {
            let value: unknown;
            try {
              value = JSON.parse(outcome.output);
            } catch {
              return {};
            }
            const media = toolMediaParts(value);
            return media.length
              ? { contentParts: [{ type: 'text' as const, text: outcome.output }, ...media] }
              : {};
          })()
        : { isError: true as const }),
      content: outcome ? outcome.output : 'tool result unavailable',
      toolCallId: pending.toolCallId,
      toolName: pending.name
    });
  }
  // An update batched with work reviews PREVIOUS receipts, not work in that same batch.
  if (
    plan?.length &&
    state.pendingTools.some((tool) =>
      isPlanWorkTool(tool.name, byCall.get(tool.toolCallId)?.sessionRole)
    )
  )
    planReviewRequired = true;
  const next = {
    ...state,
    ...(state.toolDiscovery === 'catalog-v2' ? { discoveredTools: [...discoveredTools] } : {}),
    ...(plan ? { plan, planReviewRequired } : {}),
    pendingTools: [],
    transcript
  };
  // A durable human question ends this execution segment. Its answer starts
  // the continuation through Session's input ledger. Sending another model
  // request here lets the completion checkpoint pressure the model into
  // continuing work before the human has answered.
  for (const pending of state.pendingTools) {
    const outcome = byCall.get(pending.toolCallId);
    if (outcome?.sessionRole !== 'humanInput' || !outcome.succeeded) continue;
    try {
      const result = JSON.parse(outcome.output) as { awaitingHuman?: unknown } | null;
      if (result?.awaitingHuman === true) return { ...next, phase: 'done', finalOutput: '' };
    } catch {
      // An invalid or failed receipt cannot suspend the execution segment.
    }
  }
  // A final plan receipt may share the round, but actual work must already
  // have been observed. Both control receipts must succeed before completion.
  const finish =
    state.pendingTools.filter((tool) => tool.name === 'agent.finish').length === 1 &&
    state.pendingTools.filter((tool) => tool.name === 'agent.plan').length <= 1 &&
    state.pendingTools.every(
      (tool) =>
        ['agent.finish', 'agent.plan'].includes(tool.name) && byCall.get(tool.toolCallId)?.succeeded
    )
      ? byCall.get(state.pendingTools.find((tool) => tool.name === 'agent.finish')!.toolCallId)
      : undefined;
  if (finish?.succeeded) {
    try {
      const result = JSON.parse(finish.output) as {
        status?: string;
        summary?: string;
        steps?: { text: string; status: string }[];
      };
      if (typeof result.summary === 'string' && result.summary.trim()) {
        if (result.status === 'blocked') return { ...next, completionFailure: result.summary };
        if (
          result.status === 'completed' &&
          plan &&
          Array.isArray(result.steps) &&
          result.steps.length === plan.length &&
          result.steps.every(
            (step, index) => step?.text === plan![index]?.text && step?.status === 'completed'
          )
        ) {
          plan = result.steps as NonNullable<DriverState['plan']>;
          next.plan = plan;
        }
        if (result.status === 'completed' && !plan?.some((step) => step.status !== 'completed'))
          return {
            ...next,
            ...(plan ? { planReviewRequired: false } : {}),
            phase: 'done',
            finalOutput: result.summary
          };
      }
    } catch {
      /* An invalid receipt never authorizes completion. */
    }
  }
  return next;
}

export function isDriverState(value: unknown): value is DriverState {
  if (typeof value !== 'object' || value === null) return false;
  const state = value as Record<string, unknown>;
  return (
    // Version is optional: pre-contract (v1) states restored from old
    // checkpoints remain valid driver state.
    (state.version === undefined || typeof state.version === 'number') &&
    typeof state.iteration === 'number' &&
    Array.isArray(state.transcript) &&
    Array.isArray(state.pendingTools) &&
    (state.phase === 'model' || state.phase === 'tools' || state.phase === 'done') &&
    (state.finalOutput === null || typeof state.finalOutput === 'string')
  );
}
