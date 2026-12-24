import {
  MODEL_EXECUTION_TIMEOUT_MS,
  type ModelClient,
  type ModelGenerateRequest,
  type ModelResponse
} from '@keeco/agent-protocol';
import type { SessionModelRetry } from '@keeco/contracts';
import { LlmError } from '@keeco/harness/runtime/models';
import {
  isProviderHttpError,
  isTransientProviderRefusal,
  transientRetryDelay
} from '@keeco/model-adapters';

/** Refusals ran no inference. An interrupted one may still be billed, so it repeats less. */
const MAX_RETRIES = { refused: 10, interrupted: 5 };
const OFFLINE_DELAY_MS = 5_000;
const MAX_OFFLINE_DELAY_MS = 60_000;

interface ModelFailure {
  /** `offline`: the request never left this host. */
  readonly kind: keyof typeof MAX_RETRIES | 'offline';
  readonly reason: SessionModelRetry['reason'];
}

function classifyModelFailure(error: Error & { code: unknown }): ModelFailure | undefined {
  const { code } = error;
  const billed = 'usage' in error && error.usage !== undefined;
  const refused = (reason: ModelFailure['reason']): ModelFailure => ({ kind: 'refused', reason });
  if (
    isProviderHttpError(error) &&
    (code === 'provider_timeout' ||
      code === 'provider_unreachable' ||
      code === 'provider_stream_interrupted')
  ) {
    if (code === 'provider_unreachable' && !billed && error.retryable !== false)
      return { kind: 'offline', reason: code };
    // Refused before it was sent, for example by certificate verification.
    if ('dispatched' in error && error.dispatched === false) return undefined;
    return { kind: 'interrupted', reason: code };
  }
  if (billed) return undefined;
  if (
    code === 'provider_quota_exceeded' ||
    code === 'monthly_quota_exceeded' ||
    code === 'connected_model_inference_budget_exhausted'
  )
    return refused('provider_quota_exceeded');
  if (isProviderHttpError(error) && error.retryable === false) return undefined;
  if (code === 'provider_rate_limited' && isTransientProviderRefusal(error)) return refused(code);
  if (code === 'quota_exceeded')
    return refused(
      'subject' in error &&
        typeof error.subject === 'string' &&
        /:(?:spend|cost)$/.test(error.subject)
        ? 'provider_quota_exceeded'
        : 'provider_rate_limited'
    );
  // A connected peer's terminal error confirms the inference failed.
  if (!isProviderHttpError(error))
    return code === 'provider_service_unavailable' || code === 'connected_model_unavailable'
      ? refused(code)
      : undefined;
  if (code !== 'provider_http_error' || !isTransientProviderRefusal(error)) return undefined;
  return refused(error.status === 429 ? 'provider_rate_limited' : 'provider_service_unavailable');
}

/** The execution limit counts only the time a provider can be reached. */
class ExecutionLimit {
  private readonly controller = new AbortController();
  private timer: ReturnType<typeof setTimeout> | undefined;
  private expiresAt = 0;
  readonly signal = this.controller.signal;

  constructor(ms: number) {
    this.resume(ms);
  }

  remaining(): number {
    return this.expiresAt - performance.now();
  }

  pause(): void {
    clearTimeout(this.timer);
  }

  resume(ms: number): void {
    this.pause();
    this.expiresAt = performance.now() + ms;
    this.timer = setTimeout(
      () => this.controller.abort(new DOMException('Model execution timed out', 'TimeoutError')),
      ms
    );
    (this.timer as { unref?: () => void }).unref?.();
  }
}

/** Each retry re-enters the governed client, including its live authority and metering checks.
 * Without a visible status, waiting for the network is bounded like any other refusal. */
export async function dispatchWithModelRetry(
  client: ModelClient,
  request: ModelGenerateRequest,
  publishRetry: ((status: SessionModelRetry | null) => void) | undefined,
  recordWait: (startedAt: number, reason: SessionModelRetry['reason']) => void,
  selection?: {
    open(): AbortSignal;
    refresh(): Promise<{ client: ModelClient; request: ModelGenerateRequest }>;
  }
): Promise<ModelResponse> {
  const limit = new ExecutionLimit(MODEL_EXECUTION_TIMEOUT_MS);
  const signal = request.signal ? AbortSignal.any([request.signal, limit.signal]) : limit.signal;
  const providerReadyAt = new Map<string, number>();
  const spent = { refused: 0, interrupted: 0, offline: 0 };
  const reservedToolCallIds = new Set(request.reservedToolCallIds);
  let retryVisible = false;
  let switched: AbortSignal | undefined;
  try {
    // Recovery ordinals identify billing rounds. A round can contain multiple physical attempts.
    for (let round = 0; ; round++) {
      let active = true;
      let streamed = false;
      signal.throwIfAborted();
      if (selection && switched?.aborted) {
        switched = undefined;
        retryVisible = false;
        publishRetry?.(null);
        ({ client, request } = await selection.refresh());
        signal.throwIfAborted();
      }
      const attemptSignal = switched ? AbortSignal.any([signal, switched]) : signal;
      const attemptMs = limit.remaining();
      try {
        const response = await client.generate({
          ...request,
          signal: attemptSignal,
          ...(reservedToolCallIds.size ? { reservedToolCallIds: [...reservedToolCallIds] } : {}),
          inferenceRetry: {
            providerReadyAt,
            claim() {
              if (!active || attemptSignal.aborted || spent.refused >= MAX_RETRIES.refused)
                return false;
              spent.refused++;
              return true;
            }
          },
          ...(round > 0 ? { recoveryAttempt: (request.recoveryAttempt ?? 0) + round } : {}),
          onDelta: (delta) => {
            if (!active || attemptSignal.aborted) return;
            streamed = !delta.reset;
            if (
              retryVisible &&
              !delta.reset &&
              (delta.text ||
                delta.reasoning ||
                delta.reasoningSummary ||
                delta.toolCall ||
                delta.toolCallComplete)
            ) {
              retryVisible = false;
              publishRetry?.(null);
            }
            if (delta.toolCallComplete) reservedToolCallIds.add(delta.toolCallComplete.id);
            request.onDelta?.(delta);
          }
        });
        if (switched?.aborted && !response.usage) continue;
        return response;
      } catch (error) {
        active = false;
        if (signal.aborted) throw error;
        if (switched?.aborted && !(error as { usage?: unknown } | null)?.usage) continue;
        if (!(error instanceof Error) || !('code' in error)) throw error;
        const failure = classifyModelFailure(error);
        if (!failure) throw error;
        const { kind, reason } = failure;
        const unlimited = kind === 'offline' && publishRetry !== undefined;
        const maxRetries = MAX_RETRIES[kind === 'offline' ? 'refused' : kind];
        const retries = spent.refused + spent.interrupted + (unlimited ? 0 : spent.offline);
        const provider = isProviderHttpError(error) ? error : undefined;
        const hint =
          error.code === 'quota_exceeded' && 'retryAfterMs' in error
            ? error.retryAfterMs
            : provider?.retryAfterMs;
        const minimumMs = typeof hint === 'number' && Number.isFinite(hint) && hint > 0 ? hint : 0;
        if (
          reason === 'provider_quota_exceeded' ||
          (!unlimited && spent[kind] >= maxRetries) ||
          minimumMs >= limit.remaining()
        ) {
          if (provider && retries === 0) throw provider;
          // Local quota messages include private bucket identifiers.
          const detail =
            error.code === 'monthly_quota_exceeded' ||
            error.code === 'connected_model_inference_budget_exhausted'
              ? error.code
              : reason;
          throw new LlmError(provider?.message ?? detail, reason, {
            cause: error,
            ...(provider && provider.status >= 100 ? { status: provider.status } : {}),
            ...(retries > 0 ? { retryCount: retries } : {})
          });
        }
        if (streamed) request.onDelta?.({ reset: true });
        retryVisible = true;
        switched = selection?.open();
        const attempt = ++spent[kind];
        publishRetry?.({ attempt, ...(unlimited ? {} : { maxRetries }), reason });
        const startedAt = Date.now();
        if (unlimited) limit.pause();
        try {
          await transientRetryDelay(
            round,
            switched ? AbortSignal.any([signal, switched]) : signal,
            unlimited
              ? Math.min(MAX_OFFLINE_DELAY_MS, OFFLINE_DELAY_MS * 2 ** (attempt - 1))
              : minimumMs
          );
        } catch (cause) {
          if (signal.aborted || !switched?.aborted) throw cause;
        } finally {
          if (unlimited) limit.resume(attemptMs);
          recordWait(startedAt, reason);
        }
      } finally {
        active = false;
      }
    }
  } finally {
    limit.pause();
  }
}
