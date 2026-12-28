import {
  defaultAgentDriver,
  sameSteerParts,
  type DriverPendingTool,
  type DriverTranscriptEntry,
  type ModelContentPart,
  type ModelResponse,
  type SteerSupplementPart,
  type ToolReceiptOutcome
} from '../domain/driver.js';
import type { CallRecord, RunRecord } from '../domain/state.js';
import { GRAPH_DRIVER_VERSION, type GraphDriverState } from './driver-state.js';
import { graphSequenceCallKey } from './request-key.js';

export type AgentStepSteer = {
  inputId: string;
  text: string;
  ready?: boolean | undefined;
  /** Attachment-sourced supplement parts. */
  parts?: readonly SteerSupplementPart[] | undefined;
};

/** A queued supplement is not proof that a model received it. Only a settled
 * model call from this generation and exact node attempt supplies that proof. */
export function adoptedGraphSteerInputIds(run: RunRecord, calls: readonly CallRecord[]): string[] {
  const state = run.driverState as GraphDriverState | null;
  if (state?.version !== GRAPH_DRIVER_VERSION || state.runId !== run.id) return [];
  return (state.steers ?? [])
    .filter((steer) =>
      calls.some((call) => {
        const request = call.input.graphRequest as { key?: string; sequence?: number } | undefined;
        const inputs = call.input.steerInputs;
        return (
          call.runId === run.id &&
          call.generation === run.leaseGeneration &&
          call.kind === 'model' &&
          call.capabilityId === 'model.generate' &&
          call.status === 'succeeded' &&
          request?.key === steer.requestKey &&
          Number.isSafeInteger(request.sequence) &&
          call.idempotencyKey === graphSequenceCallKey(steer.requestKey, request.sequence!) &&
          Array.isArray(inputs) &&
          inputs.some(
            (entry) =>
              entry?.inputId === steer.inputId &&
              entry?.text === steer.text &&
              // The receipt must carry the SAME parts — a supplement whose
              // attachments were dropped on the way to the model was not
              // delivered as accepted.
              sameSteerParts(entry?.parts, steer.parts)
          ) &&
          Array.isArray(call.input.transcript) &&
          call.input.transcript.some(
            (entry) =>
              entry?.role === 'user' &&
              entry?.content === steer.text &&
              (!steer.parts?.length ||
                (Array.isArray(entry?.contentParts) &&
                  entry.contentParts.length === steer.parts.length))
          )
        );
      })
    )
    .map((steer) => steer.inputId);
}
export type AgentStepDecision =
  | {
      kind: 'model';
      sequence: number;
      round: number;
      transcript: DriverTranscriptEntry[];
      steerInputs?: AgentStepSteer[];
    }
  | { kind: 'tool'; sequence: number; round: number; tool: DriverPendingTool }
  | { kind: 'waiting' }
  | { kind: 'complete'; output: string }
  | { kind: 'failed'; code: string; message: string }
  | { kind: 'unknown'; code: string; message: string };

/** Replays this node attempt's durable calls through the SAME agent reducer
 * as a conversational run. The caller supplies only calls belonging to the
 * exact graph request and generation. No tool result or model text is inferred.
 * This function never dispatches or writes: the graph driver commits the next
 * intent atomically with its checkpoint. */
export function nextAgentStepDecision(
  transcript: readonly DriverTranscriptEntry[],
  calls: readonly CallRecord[],
  steers: readonly AgentStepSteer[] = [],
  humanInputTools: readonly string[] = []
): AgentStepDecision {
  let state = { ...defaultAgentDriver.initialize(''), transcript: [...transcript] };
  let sequence = 0;
  const bySequence = new Map<number, CallRecord>();
  const consumed = new Set<string>();
  const invalid = (message: string): AgentStepDecision => ({
    kind: 'failed',
    code: 'graph_receipt_invalid',
    message
  });
  for (const call of calls) {
    const value = (call.input.graphRequest as { sequence?: unknown } | undefined)?.sequence;
    if (!Number.isSafeInteger(value) || Number(value) < 0 || bySequence.has(Number(value)))
      return invalid('Agent node call sequence is invalid or duplicated');
    bySequence.set(Number(value), call);
  }
  const settled = (call: CallRecord): AgentStepDecision | null => {
    if (call.status === 'unknown')
      return {
        kind: 'unknown',
        code: call.error?.code ?? 'unknown_side_effect',
        message: call.error?.message ?? '工具完成状态未知。'
      };
    if (!['succeeded', 'failed'].includes(call.status)) return { kind: 'waiting' };
    return null;
  };
  // Each pass consumes at least one durable call or returns an intent/result.
  for (let pass = 0; pass <= calls.length + 1; pass++) {
    const steerInputs: AgentStepSteer[] = [];
    if (state.phase !== 'tools' || state.pendingTools.length === 0) {
      const saved = bySequence.get(sequence);
      const candidates: unknown = saved
        ? (saved.input.steerInputs ?? [])
        : steers.filter((entry) => entry.ready !== false && !consumed.has(entry.inputId));
      if (!Array.isArray(candidates)) return invalid('Agent node steer evidence is malformed');
      for (const candidate of candidates) {
        if (
          !candidate ||
          typeof candidate !== 'object' ||
          typeof candidate.inputId !== 'string' ||
          typeof candidate.text !== 'string' ||
          consumed.has(candidate.inputId) ||
          !steers.some(
            (entry) =>
              entry.inputId === candidate.inputId &&
              entry.text === candidate.text &&
              // Parts are part of the supplement's identity: a receipt whose
              // attachments diverged from the accepted input is tampering.
              sameSteerParts((candidate as AgentStepSteer).parts, entry.parts)
          )
        )
          return invalid('Agent node steer evidence does not match accepted input');
        consumed.add(candidate.inputId);
        const accepted = steers.find(
          (entry) => entry.inputId === candidate.inputId && entry.text === candidate.text
        )!;
        steerInputs.push({
          inputId: candidate.inputId,
          text: candidate.text,
          ...(accepted.parts?.length ? { parts: accepted.parts } : {})
        });
      }
      if (steerInputs.length) {
        // Preserve an already received answer before continuing with input
        // that arrived during sampling. Never edit that answer or repeat tools.
        if (state.phase === 'done') {
          state.transcript = [
            ...state.transcript,
            { role: 'assistant', content: state.finalOutput ?? '' }
          ];
          state.iteration++;
        }
        state = {
          ...state,
          phase: 'model',
          finalOutput: null,
          transcript: [
            ...state.transcript,
            ...steerInputs.map((entry) => ({
              role: 'user' as const,
              content: entry.text,
              ...(entry.parts?.length
                ? { contentParts: [...entry.parts] as ModelContentPart[] }
                : {})
            }))
          ]
        };
      }
    }
    const action = defaultAgentDriver.next(state);
    if (action.action === 'fail')
      return { kind: 'failed', code: action.code, message: action.message };
    if (action.action === 'complete')
      return sequence === calls.length
        ? { kind: 'complete', output: action.output }
        : invalid('Agent node has calls beyond its final model response');
    if (action.action === 'create-model-call') {
      const call = bySequence.get(sequence);
      if (!call) {
        if (sequence !== calls.length) return invalid('Agent node call sequence has a gap');
        return {
          kind: 'model',
          sequence,
          round: action.iteration,
          transcript: action.transcript,
          ...(steerInputs.length ? { steerInputs } : {})
        };
      }
      if (
        call.kind !== 'model' ||
        call.capabilityId !== 'model.generate' ||
        call.input.round !== action.iteration
      )
        return invalid('Agent node model receipt does not match the expected turn');
      const pending = settled(call);
      if (pending) return pending;
      if (call.status === 'failed')
        return {
          kind: 'failed',
          code: call.error?.code ?? 'graph_call_failed',
          message: call.error?.message ?? '模型调用失败。'
        };
      const response = call.result as unknown as ModelResponse | null;
      if (
        !response ||
        !(response.content === null || typeof response.content === 'string') ||
        !Array.isArray(response.toolCalls) ||
        response.toolCalls.some(
          (tool) =>
            !tool ||
            typeof tool.id !== 'string' ||
            !tool.id ||
            typeof tool.name !== 'string' ||
            !tool.name ||
            typeof tool.arguments !== 'string'
        ) ||
        new Set(response.toolCalls.map((tool) => tool.id)).size !== response.toolCalls.length
      )
        return invalid('Agent node model response has invalid or duplicate tool calls');
      state = defaultAgentDriver.modelSettled(state, response);
      sequence++;
      continue;
    }
    if (action.action === 'create-tool-calls') {
      const outcomes: ToolReceiptOutcome[] = [];
      for (const tool of action.tools) {
        const call = bySequence.get(sequence);
        if (!call) {
          if (sequence !== calls.length) return invalid('Agent node call sequence has a gap');
          return { kind: 'tool', sequence, round: state.iteration, tool };
        }
        if (
          call.kind !== 'tool' ||
          call.capabilityId !== tool.name ||
          call.input.toolCallId !== tool.toolCallId ||
          call.input.round !== state.iteration ||
          call.input.rawArguments !== tool.arguments
        )
          return invalid('Agent node tool receipt does not match the model request');
        const pending = settled(call);
        if (pending) return pending;
        outcomes.push({
          toolCallId: tool.toolCallId,
          succeeded: call.status === 'succeeded',
          ...(humanInputTools.includes(tool.name) ? { sessionRole: 'humanInput' as const } : {}),
          output: JSON.stringify(call.status === 'succeeded' ? call.result : call.error)
        });
        sequence++;
      }
      try {
        state = defaultAgentDriver.toolsSettled(state, outcomes);
      } catch (error) {
        // The shared agent reducer reports a malformed receipt (such as a tool
        // result carrying invalid media) by throwing. The same durable calls
        // raise it on every replay, so it is a failed receipt.
        return invalid(
          `Agent node tool receipts are malformed: ${
            error instanceof Error ? error.message : 'unknown error'
          }`
        );
      }
      continue;
    }
    return { kind: 'waiting' };
  }
  return invalid('Agent node replay did not converge');
}
