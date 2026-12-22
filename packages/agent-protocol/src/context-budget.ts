import { requireDefaultAgentProtocolHash } from './platform-facilities.js';
import { contextInputDigest } from './context-pack.js';
import type { ModelInputSizeRequest } from './model-input-size.js';

export interface ContextModelCapacity {
  readonly modelId: string | null;
  readonly routeId: string | null;
  readonly protocol: string;
  readonly upstreamModelId: string;
  readonly contextWindowTokens: number | null;
  readonly maxOutputTokens: number | null;
  /** Explicit transport projection; absence retains conservative reasoning accounting. */
  readonly assistantReasoning?: 'replay' | 'omit';
  /** Serialized request ceiling of a transport that refuses larger envelopes. */
  readonly maxRequestBytes?: number;
}

/** Covers protocol framing, tool schemas and every input modality. Estimate intervals are not guarantees. */
export interface ContextTokenCount {
  /** Estimates are diagnostic only, never evidence that a strict budget fits. */
  readonly precision?: 'bounded' | 'estimate';
  readonly method: string;
  readonly version: string;
  readonly scope: 'provider-input';
  readonly lowerBound: number;
  readonly upperBound: number;
}

/** Local extension port. Gateway owns separately authorized provider counting and credentials. */
export interface ContextTokenCounter {
  readonly execution: 'local';
  count(input: {
    readonly model: ContextModelCapacity;
    readonly input: ModelInputSizeRequest;
    readonly signal?: AbortSignal;
  }): Promise<ContextTokenCount | null>;
}

export interface ContextBudgetAssessment {
  readonly version: 'context-budget-v1';
  readonly inputDigest: string;
  readonly capabilityDigest: string;
  readonly capacity: ContextModelCapacity;
  readonly count: ContextTokenCount | null;
  readonly counting?: { readonly execution: 'local' | 'provider'; readonly durationMs: number };
  /** Planning reservation, never a provider generation-length override. */
  readonly reservedOutputTokens: number | null;
  /** Default chosen for a session call before the final route applies its own ceiling. */
  readonly generationOutputTokens?: number;
  readonly availableInputTokens: number | null;
  readonly decision: 'fits' | 'exceeded' | 'unknown';
  readonly reason:
    | 'within-capacity'
    | 'input-exceeds-capacity'
    | 'output-exceeds-capacity'
    | 'capacity-unavailable'
    | 'count-unavailable'
    | 'count-estimated'
    | 'output-reservation-unavailable'
    | 'count-interval-overlaps-capacity';
}

function tokens(value: number | null): void {
  if (value !== null && (!Number.isSafeInteger(value) || value < 0))
    throw new Error('context_budget_invalid_tokens');
}

export function assessContextBudget(
  input: ModelInputSizeRequest,
  model: ContextModelCapacity,
  count: ContextTokenCount | null,
  reservedOutputTokens: number | null
): ContextBudgetAssessment {
  tokens(model.contextWindowTokens);
  tokens(model.maxOutputTokens);
  tokens(reservedOutputTokens);
  if (count) {
    if (typeof count.lowerBound !== 'number' || typeof count.upperBound !== 'number')
      throw new Error('context_budget_invalid_count');
    tokens(count.lowerBound);
    tokens(count.upperBound);
    if (
      !count.method ||
      !count.version ||
      count.scope !== 'provider-input' ||
      (count.precision !== undefined &&
        count.precision !== 'bounded' &&
        count.precision !== 'estimate') ||
      count.lowerBound > count.upperBound
    )
      throw new Error('context_budget_invalid_count');
  }
  const capacity: ContextModelCapacity = {
    modelId: model.modelId,
    routeId: model.routeId,
    protocol: model.protocol,
    upstreamModelId: model.upstreamModelId,
    contextWindowTokens: model.contextWindowTokens,
    maxOutputTokens: model.maxOutputTokens,
    ...(model.assistantReasoning ? { assistantReasoning: model.assistantReasoning } : {})
  };
  const availableInputTokens =
    capacity.contextWindowTokens !== null && reservedOutputTokens !== null
      ? Math.max(0, capacity.contextWindowTokens - reservedOutputTokens)
      : null;
  let decision: ContextBudgetAssessment['decision'] = 'unknown';
  let reason: ContextBudgetAssessment['reason'];
  if (
    reservedOutputTokens !== null &&
    ((capacity.maxOutputTokens !== null && reservedOutputTokens > capacity.maxOutputTokens) ||
      (capacity.contextWindowTokens !== null &&
        reservedOutputTokens > capacity.contextWindowTokens))
  ) {
    decision = 'exceeded';
    reason = 'output-exceeds-capacity';
  } else if (capacity.contextWindowTokens === null) reason = 'capacity-unavailable';
  else if (!count) reason = 'count-unavailable';
  else if (count.precision === 'estimate') reason = 'count-estimated';
  else if (count.lowerBound > capacity.contextWindowTokens - (reservedOutputTokens ?? 0)) {
    decision = 'exceeded';
    reason = 'input-exceeds-capacity';
  } else if (availableInputTokens === null) reason = 'output-reservation-unavailable';
  else if (count.upperBound <= availableInputTokens) {
    decision = 'fits';
    reason = 'within-capacity';
  } else reason = 'count-interval-overlaps-capacity';
  return {
    version: 'context-budget-v1',
    inputDigest: contextInputDigest(input),
    capabilityDigest: `sha256:${requireDefaultAgentProtocolHash().sha256Hex(JSON.stringify(capacity))}`,
    capacity,
    count: count
      ? {
          method: count.method,
          version: count.version,
          scope: count.scope,
          ...(count.precision ? { precision: count.precision } : {}),
          lowerBound: count.lowerBound,
          upperBound: count.upperBound
        }
      : null,
    reservedOutputTokens,
    availableInputTokens,
    decision,
    reason
  };
}

export class ContextCapacityError extends Error {
  readonly code = 'context_capacity_exceeded';
  constructor(readonly assessment: ContextBudgetAssessment) {
    super(`Model context capacity exceeded: ${assessment.reason}`);
    this.name = 'ContextCapacityError';
  }
}
