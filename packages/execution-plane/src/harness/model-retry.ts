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

const MAX_MODEL_RETRIES = 10;

function classifyModelFailure(
  error: Error & { code: unknown }
): SessionModelRetry['reason'] | undefined {
  if ('usage' in error && error.usage !== undefined) return undefined;
  const { code } = error;
  if (
    code === 'provider_quota_exceeded' ||
    code === 'monthly_quota_exceeded' ||
    code === 'connected_model_inference_budget_exhausted'
  )
    return 'provider_quota_exceeded';
  if (isProviderHttpError(error) && error.retryable === false) return undefined;
  if (code === 'provider_rate_limited' && isTransientProviderRefusal(error)) return code;
  if (code === 'quota_exceeded')
    return 'subject' in error &&
      typeof error.subject === 'string' &&
      /:(?:spend|cost)$/.test(error.subject)
      ? 'provider_quota_exceeded'
      : 'provider_rate_limited';
  // A connected peer's terminal error confirms the inference failed.
  if (!isProviderHttpError(error))
    return code === 'provider_service_unavailable' || code === 'connected_model_unavailable'
      ? code
      : undefined;
  if (
    code === 'provider_timeout' ||
    code === 'provider_unreachable' ||
    code === 'provider_stream_interrupted'
  )
    return code;
  if (code !== 'provider_http_error' || !isTransientProviderRefusal(error)) return undefined;
  if (error.status === 429) return 'provider_rate_limited';
  return 'provider_service_unavailable';
}

/** Each retry re-enters the governed client, including its live authority and metering checks. */
export async function dispatchWithModelRetry(
  client: ModelClient,
  request: ModelGenerateRequest,
  publishRetry: (status: SessionModelRetry | null) => void,
  recordWait: (startedAt: number, reason: SessionModelRetry['reason']) => void,
  selection?: {
    open(): AbortSignal;
    refresh(): Promise<{ client: ModelClient; request: ModelGenerateRequest }>;
  }
): Promise<ModelResponse> {
  const expiresAt = performance.now() + MODEL_EXECUTION_TIMEOUT_MS;
  const deadline = AbortSignal.timeout(MODEL_EXECUTION_TIMEOUT_MS);
  const signal = request.signal ? AbortSignal.any([request.signal, deadline]) : deadline;
  const providerReadyAt = new Map<string, number>();
  let retries = 0;
  let retryVisible = false;
  let switched: AbortSignal | undefined;
  // Recovery ordinals identify billing rounds. A round can contain multiple physical attempts.
  for (let round = 0; ; round++) {
    let active = true;
    let streamed = false;
    let declaredTool = false;
    signal.throwIfAborted();
    if (selection && switched?.aborted) {
      switched = undefined;
      retryVisible = false;
      publishRetry(null);
      ({ client, request } = await selection.refresh());
      signal.throwIfAborted();
    }
    const attemptSignal = switched ? AbortSignal.any([signal, switched]) : signal;
    try {
      const response = await client.generate({
        ...request,
        signal: attemptSignal,
        inferenceRetry: {
          providerReadyAt,
          claim() {
            if (!active || declaredTool || attemptSignal.aborted || retries >= MAX_MODEL_RETRIES)
              return false;
            retries++;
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
            publishRetry(null);
          }
          declaredTool ||= !!delta.toolCallComplete;
          request.onDelta?.(delta);
        }
      });
      if (switched?.aborted && !response.usage) continue;
      return response;
    } catch (error) {
      active = false;
      // A declared tool may already have been admitted by the stream consumer.
      // Only the uncommitted assistant tail can be replaced inside this call.
      if (signal.aborted || declaredTool) throw error;
      if (switched?.aborted && !(error as { usage?: unknown } | null)?.usage) continue;
      if (!(error instanceof Error) || !('code' in error)) throw error;
      const reason = classifyModelFailure(error);
      if (!reason) throw error;
      const provider = isProviderHttpError(error) ? error : undefined;
      const hint =
        error.code === 'quota_exceeded' && 'retryAfterMs' in error
          ? error.retryAfterMs
          : provider?.retryAfterMs;
      const minimumMs = typeof hint === 'number' && Number.isFinite(hint) && hint > 0 ? hint : 0;
      if (
        reason === 'provider_quota_exceeded' ||
        retries >= MAX_MODEL_RETRIES ||
        minimumMs >= expiresAt - performance.now()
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
      publishRetry({ attempt: ++retries, maxRetries: MAX_MODEL_RETRIES, reason });
      const startedAt = Date.now();
      try {
        await transientRetryDelay(
          round,
          switched ? AbortSignal.any([signal, switched]) : signal,
          minimumMs
        );
      } catch (cause) {
        if (signal.aborted || !switched?.aborted) throw cause;
      } finally {
        recordWait(startedAt, reason);
      }
    } finally {
      active = false;
    }
  }
}
