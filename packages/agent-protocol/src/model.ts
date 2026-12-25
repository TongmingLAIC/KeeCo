import type { DriverTranscriptEntry, ModelResponse, ModelToolCall } from './messages.js';
import { assertContextPackInput, assertContextPackInvocation } from './context-pack.js';
import type { InvocationContext } from './invocation.js';

/** Absolute generation budget, separate from idle timeout and input preparation. */
export const MODEL_EXECUTION_TIMEOUT_MS = 15 * 60_000;

/**
 * A tool as offered to the model: capability id plus, when the trusted
 * capability registry declares them, a description and JSON schema. The
 * schema is optional because capabilities are not required to describe
 * their input shape yet; providers that need one get a bare object.
 */
export interface ModelToolSpec {
  readonly id: string;
  /** Host-only capability binding when the callable name is an operation alias. */
  readonly capabilityId?: string;
  /** Declared MCP operation in the host's discovery catalog. */
  readonly operation?: string;
  readonly description?: string;
  readonly inputSchema?: Record<string, unknown>;
}

/** Incremental SSE text or tool-call fragment. Adapters omit unused fields. */
export interface ModelStreamDelta {
  /** Provider-designated display text, separate from private reasoning and answer text. */
  reasoningSummary?: string;
  /** Retract the failed attempt preview before retrying the unchanged request. */
  reset?: boolean;
  text?: string;
  reasoning?: string;
  /** Complete, identity-bound call from a provider item completion event. */
  toolCallComplete?: ModelToolCall & { index: number };
  toolCall?: {
    index: number;
    id?: string;
    name?: string;
    arguments?: string;
  };
}

export interface ModelGenerateRequest {
  /** Trusted consumer of ordered tool previews and completions for provisional read-only execution. */
  streamToolDeclarations?: boolean;
  /** Host-only opt-in for provisional tool argument previews. */
  streamToolArguments?: boolean;
  /** Trusted durable harness owns continuation of a confirmed truncated response. */
  acceptTruncatedOutput?: boolean;
  /** Host-reported completion usage of a confirmed truncated generation. */
  previousOutputTokens?: number;
  /** Host-injected attachment reader, resolved under the already authorized principal. */
  resolveMedia?: (
    source: Extract<import('./messages.js').ModelMediaSource, { kind: 'attachment' }>,
    signal?: AbortSignal
  ) => Promise<Extract<import('./messages.js').ModelMediaSource, { kind: 'inline' }>>;
  /** Host-bound provider identity used to reject foreign provider-file references. */
  mediaProviderId?: string;
  /** Host-owned budget for an explicitly bounded call; ordinary tasks omit it. */
  callBudget?: import('./model-call-budget.js').ModelCallBudget;
  /** Host-required structured output for ad-hoc evaluators/proposers; not a tool argument. */
  responseFormat?: 'json_object';
  /** Trusted ad-hoc metering identity; never a provider wire parameter. */
  auditRequestId?: string;
  /** Host diagnostics only. Never an authorization or billing input. */
  diagnosticPurpose?: 'model' | 'session-title' | 'compaction' | 'session-summary' | 'tool-review';
  /** Host-owned: answer with the least reasoning the sealed parameter profile offers. */
  lowestEffort?: true;
  diagnosticSessionId?: string;
  /** Host-only adoption evidence and current-source guard; never provider wire fields. */
  contextPack?: import('./context-pack.js').ContextPackManifest;
  contextBudget?: import('./context-budget.js').ContextBudgetAssessment;
  /** Host diagnostics callback, preserved through metering wrappers; never sent upstream. */
  onContextBudget?: (assessment: import('./context-budget.js').ContextBudgetAssessment) => void;
  beforeDispatch?: (request: ModelGenerateRequest, signal?: AbortSignal) => Promise<void>;
  /** Resource admission immediately before each inference HTTP request.
   * Authorization/counting validations must not spend inference reservations. */
  beforeInferenceDispatch?: (
    request: ModelGenerateRequest,
    signal?: AbortSignal,
    attempt?: {
      requestId: string;
      protocol: string;
      providerKey: string;
      pricing: Record<string, unknown> | null;
      contextLength: number | null;
      onSettlement(
        settle: (
          usage: NonNullable<ModelResponse['usage']> | null,
          dispatched?: boolean
        ) => Promise<void>
      ): void;
    }
  ) => Promise<void>;
  /** Internal provider recovery ordinal; never supplied by the end user. Keeps
   * additional HTTP generations separately metered under one durable attempt. */
  recoveryAttempt?: number;
  /** Host-only allowance shared by recovery, route fallback and parameter correction. */
  inferenceRetry?: {
    claim(): boolean;
    readonly providerReadyAt: Map<string, number>;
  };
  /** Tool identities a discarded attempt already used; a replacement response gets new ones. */
  reservedToolCallIds?: readonly string[];
  transcript: DriverTranscriptEntry[];
  /** Leading transcript entries that the next request of this session repeats unchanged. */
  stableEntries?: number;
  tools: ModelToolSpec[];
  /**
   * Verified skill instruction documents: server-assembled from
   * the sealed binding's skill pins, byte-verified at load time — the pinned
   * entry documents verbatim, in pin order. System-level content by intent;
   * adapters map them to the provider's system channel. Absent = the run
   * pinned no skills (or a legacy/ad-hoc call).
   */
  instructions?: readonly string[];
  /**
   * Trusted invocation context derived by the run service from the persisted
   * execution binding: the model client authorizes, meters and routes
   * as the run principal — never the worker identity — from this single
   * object. Absent on legacy/ad-hoc calls (echo, scripted, direct tests).
   */
  invocation?: InvocationContext;
  /** Cancels the in-flight HTTP call; adapters settle as provider_cancelled. */
  signal?: AbortSignal;
  /** When true, adapters request SSE and assemble the same final turn. */
  stream?: boolean;
  onDelta?: (delta: ModelStreamDelta) => void;
}

/** Used again for every HTTP attempt, including provider recovery. */
export async function validateModelDispatch(
  request: ModelGenerateRequest,
  signal = request.signal
): Promise<void> {
  signal?.throwIfAborted();
  if (request.contextPack) assertContextPackInput(request, request.contextPack);
  if (request.contextPack && request.invocation)
    assertContextPackInvocation(request.contextPack, request.invocation);
  if (!request.beforeDispatch) {
    if (
      request.contextPack?.references?.references.length ||
      request.contextPack?.historyAdoption ||
      request.contextPack?.inputValidators?.length
    )
      throw new Error('context_adoption_validator_unavailable');
    return;
  }
  let abort: (() => void) | undefined;
  try {
    await Promise.race([
      Promise.resolve().then(() => {
        signal?.throwIfAborted();
        return request.beforeDispatch!(request, signal);
      }),
      new Promise<never>((_resolve, reject) => {
        abort = () => reject(signal?.reason);
        signal?.addEventListener('abort', abort, { once: true });
      })
    ]);
    signal?.throwIfAborted();
    if (request.contextPack) assertContextPackInput(request, request.contextPack);
    if (request.contextPack && request.invocation)
      assertContextPackInvocation(request.contextPack, request.invocation);
  } finally {
    if (abort) signal?.removeEventListener('abort', abort);
  }
}

/**
 * Model port shared by execution and memory extraction. Concrete HTTP and
 * development adapters live in @keeco/model-adapters; this contract owns no client.
 */
export interface ModelClient {
  readonly id: string;
  generate(request: ModelGenerateRequest): Promise<ModelResponse>;
}
