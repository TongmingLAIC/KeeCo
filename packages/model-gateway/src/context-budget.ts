import { modelParameterCapabilities } from './catalog/model-parameters.js';
import { sessionOutputTokens } from '@keeco/contracts/language-protocol';
import { utf8ByteLength } from '@keeco/contracts/utf8';
import {
  ATTACHMENT_TURN_BYTES,
  assessContextBudget,
  contextInputDigest,
  estimateSerializedTextTokens,
  ContextCapacityError,
  validateModelDispatch,
  validateModelCallBudget,
  ModelCallBudgetError,
  type ContextTokenCounter,
  type ContextTokenCount,
  type ContextBudgetAssessment,
  type ContextModelCapacity,
  type ModelGenerateRequest
} from '@keeco/agent-protocol';
import { requireDefaultAgentProtocolDeepEqual } from '@keeco/agent-protocol/platform-facilities';
import type { AuthorizedNativeBinding } from './native-binding.js';
import { resolveOutputAllowance, parameterProfileOf } from '@keeco/model-adapters';

export interface ContextBudgetPolicy {
  readonly counter?: ContextTokenCounter;
  /** Explicit operator consent for an additional input transmission to these exact provider bases. */
  readonly providerCountingBaseUrls?: readonly string[];
  /** Expected output for capacity planning only; never mapped to provider max_tokens. */
  readonly reservedOutputTokens?: number | undefined;
  readonly countingTimeoutMs?: number;
}

/**
 * Neutral capacity facts derived from one resolved binding. Shared by the
 * dispatch-time check below and by composition for the assembly-time port
 * (assembly treats the facts as advisory; dispatch stays the authority).
 */
export function contextModelCapacityOf(binding: AuthorizedNativeBinding): ContextModelCapacity {
  const assistantReasoning = parameterProfileOf(
    binding.route.protocol,
    modelParameterCapabilities(binding)
  )?.assistantReasoning;
  return {
    modelId: binding.model.id,
    routeId: binding.route.id,
    protocol: binding.route.protocol,
    upstreamModelId: binding.route.upstreamModelId,
    contextWindowTokens: binding.model.contextLength,
    maxOutputTokens: binding.model.maxOutputTokens,
    ...(assistantReasoning ? { assistantReasoning } : {})
  };
}

function partialDocument(text: string): boolean {
  if (!text.startsWith('{')) return false;
  try {
    return JSON.parse(text)?.coverage === 'partial';
  } catch {
    return false;
  }
}

/** A reasoning hint can affect generation length only, never the publication of model deltas. */
export function sessionGenerationLimit(
  request: ModelGenerateRequest,
  binding: AuthorizedNativeBinding,
  count?: ContextTokenCount | null
): number | undefined {
  const invocation = request.invocation;
  if (
    !invocation ||
    (!invocation.sessionId && !request.acceptTruncatedOutput) ||
    (request.diagnosticPurpose && request.diagnosticPurpose !== 'model')
  )
    return undefined;
  const parameters = invocation.modelParameters;
  const thinking = parameters?.['thinking.enabled'];
  const effort = parameters?.['reasoning.effort'];
  const budget = parameters?.['thinking.budget'];
  const { model, route } = binding;
  const reasoning =
    thinking !== false &&
    effort !== 'none' &&
    budget !== 0 &&
    (thinking === true ||
      effort !== undefined ||
      budget !== undefined ||
      ('modelFeatures' in model && model.modelFeatures.includes('reasoning')) ||
      /(?:^|[/:])deepseek-(?:reasoner|flash|v4(?:\.\d+)?-(?:flash|pro))(?:-\d+)?$/i.test(
        route.upstreamModelId
      ) ||
      request.transcript.some((entry) => entry.role === 'assistant' && entry.reasoning));
  let documentBytes = 0;
  let partial = false;
  for (const entry of request.transcript) {
    for (const part of entry.contentParts ?? []) {
      if (part.type !== 'text' || part.source?.kind !== 'attachment') continue;
      const bytes = utf8ByteLength(part.text);
      documentBytes += bytes;
      partial ||= bytes <= ATTACHMENT_TURN_BYTES && partialDocument(part.text);
    }
  }
  const window = model.contextLength;
  let inputTokens = count?.upperBound;
  if (window && !count) {
    // Estimates only guide the requested allowance. Admission still requires a real bound.
    const estimate = estimateSerializedTextTokens({
      instructions: request.instructions,
      tools: request.tools,
      transcript: request.transcript.map(({ contentParts, content, ...message }) => ({
        ...message,
        content: contentParts ?? content
      }))
    });
    inputTokens = Math.min(estimate, Math.floor(window * 0.8));
  }
  return sessionOutputTokens({
    maxOutputTokens: model.maxOutputTokens,
    contextWindowTokens: window,
    inputTokens,
    reasoning,
    documentTokens: Math.ceil(documentBytes / 4),
    partialDocument: partial,
    previousOutputTokens: request.previousOutputTokens
  });
}

export async function checkModelContextBudget(
  request: ModelGenerateRequest,
  binding: AuthorizedNativeBinding,
  policy: ContextBudgetPolicy = {},
  providerCount?: (
    signal: AbortSignal,
    assertInput: (current: ModelGenerateRequest) => void
  ) => Promise<ContextTokenCount>,
  requestedOutputTokens?: number
): Promise<(current: ModelGenerateRequest) => void> {
  delete request.contextBudget;
  const callBudget = request.callBudget ? structuredClone(request.callBudget) : undefined;
  if (callBudget) validateModelCallBudget(callBudget);
  const capacity = () => contextModelCapacityOf(binding);
  const model = capacity();
  const destination = () => ({
    providerId: binding.provider.id,
    tenantId: binding.provider.tenantId,
    baseUrl: binding.provider.baseUrl
  });
  const selectedDestination = destination();
  const inputParameters = (current: ModelGenerateRequest) => ({
    previousOutputTokens: current.previousOutputTokens,
    generation: current.invocation?.modelGenerationParameters,
    responseFormat: current.responseFormat,
    selections: current.invocation?.modelParameters,
    profile: modelParameterCapabilities(binding)
  });
  const selectedParameters = structuredClone(inputParameters(request));
  const inputDigest = contextInputDigest(request);
  const explicitOutputTokens = resolveOutputAllowance(
    model.maxOutputTokens,
    callBudget?.maxOutputTokens,
    requestedOutputTokens,
    request.invocation?.modelGenerationParameters?.maxOutputTokens
  );
  let generationOutputTokens: number | undefined;
  // A successful assessment belongs to these exact facts, including ad-hoc
  // calls without a ContextPack. Reuse this guard at every HTTP attempt.
  const deepEqual = requireDefaultAgentProtocolDeepEqual();
  const assertUnchanged = (current: ModelGenerateRequest) => {
    if (contextInputDigest(current) !== inputDigest)
      throw new Error('context_budget_input_changed');
    if (!deepEqual.deepStrictEqual(inputParameters(current), selectedParameters))
      throw new Error('context_budget_parameters_changed');
    if (current.contextBudget?.generationOutputTokens !== generationOutputTokens)
      throw new Error('context_budget_parameters_changed');
    if (!deepEqual.deepStrictEqual(current.callBudget, callBudget))
      throw new ModelCallBudgetError('model_call_budget_changed');
    if (!deepEqual.deepStrictEqual(capacity(), model))
      throw new Error('context_budget_capability_changed');
    if (!deepEqual.deepStrictEqual(destination(), selectedDestination))
      throw new Error('context_budget_destination_changed');
  };
  let count: ContextTokenCount | null = null;
  let counting: ContextBudgetAssessment['counting'];
  if (policy.counter || providerCount) {
    await validateModelDispatch(request);
    assertUnchanged(request);
    if (policy.counter && policy.counter.execution !== 'local')
      throw new Error('context_counter_egress_not_authorized');
    const timeoutMs = policy.countingTimeoutMs ?? 5000;
    if (!Number.isSafeInteger(timeoutMs) || timeoutMs <= 0)
      throw new Error('context_counter_timeout_invalid');
    const deadline = new AbortController();
    const timer = setTimeout(() => deadline.abort(new Error('context_counter_timeout')), timeoutMs);
    const signal = AbortSignal.any([deadline.signal, ...(request.signal ? [request.signal] : [])]);
    let abort: (() => void) | undefined;
    const startedAt = performance.now();
    try {
      count = await Promise.race([
        Promise.resolve().then(() => {
          signal.throwIfAborted();
          if (!policy.counter) return providerCount!(signal, assertUnchanged);
          return policy.counter!.count({
            model: { ...model },
            input: structuredClone({
              transcript: request.transcript,
              tools: request.tools,
              instructions: request.instructions ?? []
            }),
            signal
          });
        }),
        new Promise<never>((_resolve, reject) => {
          abort = () => reject(signal.reason);
          signal.addEventListener('abort', abort, { once: true });
        })
      ]);
      signal.throwIfAborted();
      assertUnchanged(request);
      counting = {
        execution: policy.counter ? 'local' : 'provider',
        durationMs: Math.max(0, performance.now() - startedAt)
      };
    } finally {
      clearTimeout(timer);
      if (abort) signal.removeEventListener('abort', abort);
    }
  }
  request.signal?.throwIfAborted();
  assertUnchanged(request);
  if (explicitOutputTokens === undefined)
    generationOutputTokens = sessionGenerationLimit(request, binding, count);
  const reservedOutputTokens =
    explicitOutputTokens ?? policy.reservedOutputTokens ?? generationOutputTokens ?? null;
  const assessment: ContextBudgetAssessment = {
    ...assessContextBudget(request, model, count, reservedOutputTokens),
    ...(generationOutputTokens !== undefined ? { generationOutputTokens } : {}),
    ...(counting ? { counting } : {})
  };
  // Observability gets a copy, never the decision used for authorization.
  request.onContextBudget?.(structuredClone(assessment));
  request.contextBudget = structuredClone(assessment);
  request.signal?.throwIfAborted();
  assertUnchanged(request);
  if (assessment.decision === 'exceeded') throw new ContextCapacityError(assessment);
  if (callBudget) {
    if (
      callBudget.outputReservationTokens !== undefined &&
      callBudget.outputReservationTokens !== (model.maxOutputTokens || model.contextWindowTokens)
    )
      throw new ModelCallBudgetError('model_call_budget_unverifiable');
    const capacityReserved =
      callBudget.inputAccounting === 'capacity-reservation' &&
      model.contextWindowTokens !== null &&
      model.contextWindowTokens > 0 &&
      callBudget.maxInputTokens >= model.contextWindowTokens;
    // A provider-enforced context ceiling bounds the input of a successful
    // call. Keep the assessment unknown: reservation does not prove it fits.
    // The caller must hold this entire amount until actual usage settles.
    if ((assessment.decision !== 'fits' || !assessment.count) && !capacityReserved)
      throw new ModelCallBudgetError('model_call_budget_unverifiable');
    if (
      assessment.count?.precision !== 'estimate' &&
      assessment.count &&
      assessment.count.upperBound > callBudget.maxInputTokens
    )
      throw new ModelCallBudgetError('model_call_input_budget_exceeded');
  }
  return assertUnchanged;
}
