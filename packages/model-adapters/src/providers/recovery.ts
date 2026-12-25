import type {
  ModelResponse,
  ModelClient,
  ModelGenerateRequest,
  ModelStreamDelta
} from '@keeco/agent-protocol';
import { providerError, isProviderHttpError } from './errors.js';

const TRANSIENT_HTTP_STATUSES: ReadonlySet<number> = new Set([429, 503, 529]);
// Device-model peers fold the same upstream refusals into these transport-owned codes.
const TRANSIENT_PEER_CODE = 'provider_rate_limited';

/** Only refusals that reported no inference: a timeout, cut stream or unreachable provider may still have been billed. */
export function isTransientProviderRefusal(error: unknown): boolean {
  if (typeof error !== 'object' || error === null) return false;
  if ('retryable' in error && error.retryable === false) return false;
  const { code, status, usage } = error as { code?: unknown; status?: unknown; usage?: unknown };
  if (usage !== undefined) return false;
  if (code === TRANSIENT_PEER_CODE) return true;
  return (
    isProviderHttpError(error) &&
    code === 'provider_http_error' &&
    typeof status === 'number' &&
    TRANSIENT_HTTP_STATUSES.has(status)
  );
}

export function transientRetryDelay(
  attempt: number,
  signal?: AbortSignal,
  minimumMs = 0
): Promise<void> {
  const ceiling = Math.min(8_000, 1_000 * 2 ** attempt);
  return new Promise<void>((resolve, reject) => {
    // Jitter must never shorten a provider or admission window.
    const delay = Math.ceil(Math.max(minimumMs, ceiling * (0.5 + Math.random() / 2)));
    const earliest = Date.now() + minimumMs;
    const abort = () => {
      clearTimeout(timer);
      reject(signal?.reason);
    };
    const wake = () => {
      const remaining = earliest - Date.now();
      if (remaining > 0) {
        timer = setTimeout(wake, Math.min(remaining, 2_147_483_647));
        return;
      }
      signal?.removeEventListener('abort', abort);
      resolve();
    };
    let timer = setTimeout(wake, Math.min(delay, 2_147_483_647));
    signal?.addEventListener('abort', abort, { once: true });
    if (signal?.aborted) abort();
  });
}

/**
 * Dispatch helper for hosts. Without a retry policy it dispatches once: a
 * timeout or interrupted response does not prove that the supplier stopped or
 * did not bill the request, and those never repeat here either way. A host that
 * passes `transientHttpRetries` repeats only a transient refusal that arrived
 * before any streamed output. Tool fragments remain buffered until the provider
 * confirms a complete, valid response, unless a host consumer explicitly
 * supports provisional tool argument previews.
 */
export async function generateWithEmptyCompletionRetry(
  generate: (request: ModelGenerateRequest) => Promise<ModelResponse>,
  request: ModelGenerateRequest,
  wait?: (attempt: number, signal?: AbortSignal) => Promise<void>,
  policy?: { transientHttpRetries: 0 | 1 | 2 }
): Promise<ModelResponse> {
  if (request.signal?.aborted)
    throw providerError('provider_cancelled', 0, 'model provider call cancelled');
  for (let attempt = 0; ; attempt++) {
    const toolDeltas: ModelStreamDelta[] = [];
    let previewed = false;
    let declared = false;
    const onDelta = request.onDelta
      ? (delta: ModelStreamDelta) => {
          if (delta.toolCall) {
            // Declaration consumers also need earlier, still-open tool items
            // to preserve ordering across mutating or interactive barriers.
            if (request.streamToolArguments || request.streamToolDeclarations) {
              previewed = true;
              request.onDelta!({ toolCall: delta.toolCall });
            } else toolDeltas.push({ toolCall: delta.toolCall });
          }
          if (
            delta.toolCallComplete &&
            request.streamToolDeclarations &&
            !request.signal?.aborted
          ) {
            declared = true;
            request.onDelta!({ toolCallComplete: delta.toolCallComplete });
          }
          if (delta.text || delta.reasoning || delta.reasoningSummary) {
            previewed = true;
            request.onDelta!({
              ...(delta.reasoningSummary ? { reasoningSummary: delta.reasoningSummary } : {}),
              ...(delta.text ? { text: delta.text } : {}),
              ...(delta.reasoning ? { reasoning: delta.reasoning } : {})
            });
          }
        }
      : undefined;
    try {
      const response = await generate({ ...request, ...(onDelta ? { onDelta } : {}) });
      for (const delta of toolDeltas) request.onDelta?.(delta);
      return response;
    } catch (error) {
      // A consumer may already be reading against this attempt. Only the host
      // that can discard that read may request a replacement generation.
      if (declared) throw error;
      if (previewed) request.onDelta?.({ reset: true });
      // Only a refusal that reported no inference and no output may be retried
      // by an explicitly configured host. Partial streams, truncated tools and
      // unknown outcomes require caller recovery instead.
      if (
        !previewed &&
        !toolDeltas.length &&
        attempt < (policy?.transientHttpRetries ?? 0) &&
        !request.signal?.aborted &&
        (isTransientProviderRefusal(error) ||
          (isProviderHttpError(error) &&
            error.code === 'provider_http_error' &&
            error.retryable !== false &&
            (error.status === 502 || error.status === 504) &&
            error.usage === undefined))
      ) {
        if (wait) await wait(attempt + 1, request.signal);
        else await transientRetryDelay(attempt, request.signal);
        request.signal?.throwIfAborted();
        continue;
      }
      // Keep the original failure and any spent usage for reconciliation.
      throw error;
    }
  }
}

export function withEmptyCompletionRetry(client: ModelClient): ModelClient {
  return {
    id: client.id,
    generate: (request) =>
      generateWithEmptyCompletionRetry((next) => client.generate(next), request)
  };
}
