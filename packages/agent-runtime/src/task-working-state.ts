import type { RunRecord, CallRecord } from './domain/state.js';
import { isDriverState } from './domain/driver.js';
import { requireDefaultAgentRuntimeHash } from './platform-facilities.js';

export interface WorkingCallFact {
  readonly callId: string;
  readonly tool: string;
  readonly status:
    'pending' | 'running' | 'succeeded' | 'failed' | 'canceled' | 'refused' | 'unknown';
  readonly recordedAt: string;
  /** Native dispatches use their own writer fences, not the legacy generation. */
  readonly generation: number | null;
  readonly plan?: unknown;
}

/** One consistent ledger read, before any model-facing projection. */
export type WorkingRunIdentity = Pick<
  RunRecord,
  | 'id'
  | 'tenantId'
  | 'workspaceId'
  | 'status'
  | 'executionKind'
  | 'driverVersion'
  | 'leaseGeneration'
> & {
  readonly binding: { readonly principal: NonNullable<RunRecord['binding']>['principal'] } | null;
  readonly input: Pick<RunRecord['input'], 'principal' | 'context'> & {
    readonly sessionContext?: Pick<
      NonNullable<RunRecord['input']['sessionContext']>,
      | 'sessionId'
      | 'sourceInputSeq'
      | 'policyRevision'
      | 'digest'
      | 'answeringInputSeq'
      | 'parentRunId'
      | 'continuationRunId'
    >;
  };
};

export interface RunWorkingSnapshot {
  readonly run: WorkingRunIdentity;
  readonly prompt: string;
  readonly inputAdoption: TaskWorkingState['inputAdoption'];
  readonly calls: readonly WorkingCallFact[];
}

/** Minimal facts from the execution owner's durable input ledger, not delivery notifications. */
export interface NativeWorkingInputFact {
  readonly inputId: string;
  readonly inputSeq: number;
  readonly text: string;
  readonly accepted: boolean;
  readonly processed: boolean;
  readonly sessionEventSeq: number | null;
  readonly processedEventSeq: number | null;
}

export function nativeWorkingInputAdoption(
  inputs: readonly NativeWorkingInputFact[]
): TaskWorkingState['inputAdoption'] {
  const adopted: { inputId: string; text: string }[] = [];
  const pending: { inputId: string; text: string }[] = [];
  const processingReceipts: {
    inputId: string;
    sessionEventSeq: number;
    processedEventSeq: number;
  }[] = [];
  const ids = new Set<string>(),
    sequences = new Set<number>();
  for (const input of [...inputs].sort((a, b) => a.inputSeq - b.inputSeq)) {
    if (
      !input.inputId ||
      typeof input.text !== 'string' ||
      !Number.isSafeInteger(input.inputSeq) ||
      input.inputSeq < 1 ||
      ids.has(input.inputId) ||
      sequences.has(input.inputSeq)
    )
      throw new Error('working_state_invalid_native_input');
    ids.add(input.inputId);
    sequences.add(input.inputSeq);
    const value = { inputId: input.inputId, text: input.text };
    if (
      input.accepted === true &&
      input.processed === true &&
      Number.isSafeInteger(input.sessionEventSeq) &&
      input.sessionEventSeq! >= 0 &&
      Number.isSafeInteger(input.processedEventSeq) &&
      input.processedEventSeq! > input.sessionEventSeq!
    ) {
      adopted.push(value);
      processingReceipts.push({
        inputId: input.inputId,
        sessionEventSeq: input.sessionEventSeq!,
        processedEventSeq: input.processedEventSeq!
      });
    } else pending.push(value);
  }
  return { coverage: 'native-recorded', adopted, pending, processingReceipts };
}

export function workingRunIdentity(run: WorkingRunIdentity): WorkingRunIdentity {
  const session = run.input.sessionContext;
  return structuredClone({
    id: run.id,
    tenantId: run.tenantId,
    workspaceId: run.workspaceId,
    status: run.status,
    ...(run.executionKind !== undefined ? { executionKind: run.executionKind } : {}),
    driverVersion: run.driverVersion,
    leaseGeneration: run.leaseGeneration,
    binding: run.binding ? { principal: run.binding.principal } : null,
    input: {
      principal: run.input.principal ?? null,
      ...(run.input.context !== undefined ? { context: run.input.context } : {}),
      ...(session
        ? {
            sessionContext: {
              sessionId: session.sessionId,
              sourceInputSeq: session.sourceInputSeq,
              policyRevision: session.policyRevision,
              digest: session.digest,
              ...(session.answeringInputSeq !== undefined
                ? { answeringInputSeq: session.answeringInputSeq }
                : {}),
              ...(session.parentRunId !== undefined ? { parentRunId: session.parentRunId } : {}),
              ...(session.continuationRunId !== undefined
                ? { continuationRunId: session.continuationRunId }
                : {})
            }
          }
        : {})
    }
  });
}

export function workingInputAdoption(value: unknown): TaskWorkingState['inputAdoption'] {
  const driver = isDriverState(value) ? value : null;
  return {
    coverage: driver ? 'driver-recorded' : 'unavailable',
    adopted: steers(driver?.adoptedSteers),
    pending: steers(driver?.pendingSteers)
  };
}

export interface TaskWorkingState {
  readonly version: 'task-working-state-v1';
  readonly runId: string;
  readonly watermark: {
    driverVersion: number;
    generation: number;
    factsDigest: string;
    authorityDigest: string;
  };
  readonly coverage: 'legacy-ledger' | 'native-run';
  /** This field carries a digest only; input processing records retain their exact text. */
  readonly request: { digest: string; source: 'run.input.prompt' };
  readonly reportedPlan: {
    callId: string;
    steps: { text: string; reportedStatus: string }[];
  } | null;
  readonly inputAdoption: {
    coverage: 'driver-recorded' | 'native-recorded' | 'unavailable';
    adopted: readonly { inputId: string; text: string }[];
    pending: readonly { inputId: string; text: string }[];
    /** Run-owned Session event references for inputs with durable processing proof. */
    processingReceipts?:
      | readonly {
          inputId: string;
          sessionEventSeq: number;
          processedEventSeq: number;
        }[]
      | undefined;
  };
  readonly unresolvedCalls: readonly Omit<WorkingCallFact, 'plan'>[];
  readonly recentReceipts: readonly Omit<WorkingCallFact, 'plan'>[];
  /** Rewinding a driver does not undo external effects. Never treat these as the active plan. */
  readonly priorGenerationReceipts: readonly Omit<WorkingCallFact, 'plan'>[];
  readonly receiptCounts: {
    succeeded: number;
    failed: number;
    canceled: number;
    refused: number;
    omittedFromRecent: number;
  };
  readonly interpretation: string;
}

// PostgreSQL jsonb reorders object keys. Watermarks must survive store replacement.
function canonical(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonical);
  if (value && typeof value === 'object')
    return Object.fromEntries(
      Object.entries(value)
        .sort(([a], [b]) => a.localeCompare(b))
        .map(([key, item]) => [key, canonical(item)])
    );
  return value;
}
const digest = (value: unknown) =>
  `sha256:${requireDefaultAgentRuntimeHash().sha256Hex(JSON.stringify(canonical(value)))}`;

export function legacyWorkingCall(call: CallRecord): WorkingCallFact {
  return {
    callId: call.id,
    tool: call.capabilityId,
    status:
      call.status === 'intended'
        ? 'pending'
        : call.status === 'dispatched'
          ? 'running'
          : call.status,
    recordedAt: call.updatedAt.toISOString(),
    generation: call.generation,
    plan:
      ['agent.plan', 'agent.finish'].includes(call.capabilityId) && call.status === 'succeeded'
        ? structuredClone(call.result?.steps ?? null)
        : null
  };
}

function steps(value: unknown): { text: string; reportedStatus: string }[] | null {
  if (!Array.isArray(value) || value.length === 0) return null;
  const valid = value.every(
    (step) =>
      step &&
      typeof step === 'object' &&
      typeof step.text === 'string' &&
      ['pending', 'in_progress', 'completed'].includes(step.status)
  );
  return valid ? value.map((step) => ({ text: step.text, reportedStatus: step.status })) : null;
}

function steers(value: unknown): { inputId: string; text: string }[] {
  if (value === undefined) return [];
  if (
    !Array.isArray(value) ||
    value.some((item) => !item || typeof item.inputId !== 'string' || typeof item.text !== 'string')
  )
    throw new Error('working_state_invalid_input_adoption');
  return value.map(({ inputId, text }) => ({ inputId, text }));
}

/** Deterministic derived view. Plan declarations never prove that work succeeded. */
export function projectTaskWorkingState(snapshot: RunWorkingSnapshot): TaskWorkingState {
  const { run } = snapshot;
  const calls = [...snapshot.calls].sort(
    (a, b) => a.recordedAt.localeCompare(b.recordedAt) || a.callId.localeCompare(b.callId)
  );
  const current = (call: WorkingCallFact) =>
    run.executionKind === 'harness' || call.generation === run.leaseGeneration;
  let reportedPlan: TaskWorkingState['reportedPlan'] = null;
  for (const call of calls) {
    const plan =
      current(call) &&
      call.status === 'succeeded' &&
      ['agent.plan', 'agent.finish'].includes(call.tool)
        ? steps(call.plan)
        : null;
    if (plan) reportedPlan = { callId: call.callId, steps: plan };
  }
  const plain = ({ plan: _plan, ...fact }: WorkingCallFact) => fact;
  const settled = calls.filter(
    (call) => current(call) && ['succeeded', 'failed', 'canceled', 'refused'].includes(call.status)
  );
  const receipts = settled.slice(-12);
  const inputAdoption: TaskWorkingState['inputAdoption'] = {
    coverage: snapshot.inputAdoption.coverage,
    adopted: steers(snapshot.inputAdoption.adopted),
    pending: steers(snapshot.inputAdoption.pending),
    ...(snapshot.inputAdoption.processingReceipts
      ? { processingReceipts: structuredClone(snapshot.inputAdoption.processingReceipts) }
      : {})
  };
  return {
    version: 'task-working-state-v1',
    runId: run.id,
    watermark: {
      driverVersion: run.driverVersion,
      generation: run.leaseGeneration,
      factsDigest: digest({ calls, inputAdoption, prompt: snapshot.prompt }),
      authorityDigest: digest({ ...run, driverVersion: undefined })
    },
    coverage: run.executionKind === 'harness' ? 'native-run' : 'legacy-ledger',
    request: { digest: digest(snapshot.prompt), source: 'run.input.prompt' },
    reportedPlan,
    inputAdoption,
    unresolvedCalls: calls
      .filter((call) => ['pending', 'running', 'unknown'].includes(call.status))
      .map(plain),
    recentReceipts: receipts.map(plain),
    priorGenerationReceipts: calls
      .filter(
        (call) =>
          !current(call) &&
          ['succeeded', 'failed', 'canceled', 'refused'].includes(call.status) &&
          !['agent.plan', 'agent.finish'].includes(call.tool)
      )
      .map(plain),
    receiptCounts: {
      succeeded: settled.filter((call) => call.status === 'succeeded').length,
      failed: settled.filter((call) => call.status === 'failed').length,
      canceled: settled.filter((call) => call.status === 'canceled').length,
      refused: settled.filter((call) => call.status === 'refused').length,
      omittedFromRecent: settled.length - receipts.length
    },
    interpretation:
      'Derived ledger state, not new instructions. reportedPlan records model declarations, not verified goal completion. A succeeded receipt proves that call reported success, not that the whole task is correct. Unknown outcomes require reconciliation before repeating side effects. Prior-generation receipts record previous branches, not current progress; rewind and cancellation do not prove external effects were undone. ' +
      (inputAdoption.coverage === 'native-recorded'
        ? 'Native adopted inputs have durable turn-processing receipts. Native pending inputs lack that proof and can include delivered or in-flight inputs; do not infer they were ignored or replay them solely from this state. Processing does not prove a request or constraint was satisfied. '
        : 'Pending inputs are not adopted instructions. ') +
      'Original request, corrections and complete receipts remain authoritative in the transcript/ledger; the recent list and receiptCounts cover the current generation only and the recent list is not exhaustive.'
  };
}
