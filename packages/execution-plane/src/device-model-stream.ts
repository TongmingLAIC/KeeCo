import { z } from 'zod';
import { ProviderHttpError } from '@keeco/model-adapters';
import { utf8ByteLength } from '@keeco/contracts/utf8';
import type { ModelStreamDelta } from '@keeco/agent-runtime/portable';

/**
 * Device-model response reader (phase 5d enterprise, 2026-10-23), extracted
 * VERBATIM from apps/api/src/device-model-stream.ts so the desktop registrar
 * and the mobile trusted host parse the enterprise model wire through ONE
 * implementation. The only change is the byte accounting: `Buffer.byteLength`
 * is the shared pure `utf8ByteLength` port, so this module carries no Node
 * builtin and loads inside the trusted bundle's realm (whose fetch/stream
 * surface provides exactly the pull/cancel subset consumed below).
 */

export const DEVICE_MODEL_STREAM_TYPE = 'application/x-ndjson';
const MAX_RESPONSE_BYTES = 16_000_000;
const MAX_FRAME_BYTES = 4_000_000;
/** Matches the direct provider timeout: a peer without heartbeats is silent
 * for as long as its model thinks. */
const FRAME_IDLE_TIMEOUT_MS = 120_000;
const deltaSchema = z.strictObject({
  reset: z.boolean().optional(),
  text: z.string().optional(),
  reasoning: z.string().optional(),
  reasoningSummary: z.string().optional(),
  toolCall: z
    .strictObject({
      index: z.number().int().nonnegative(),
      id: z.string().optional(),
      name: z.string().optional(),
      arguments: z.string().optional()
    })
    .optional()
});
const frameSchema = z.discriminatedUnion('type', [
  z.strictObject({ type: z.literal('delta'), delta: deltaSchema }),
  z.strictObject({ type: z.literal('result'), data: z.unknown() }),
  z.strictObject({ type: z.literal('error'), code: z.string() })
]);
const publicCodes = new Set([
  'model_dlp_input_denied',
  'model_dlp_output_denied',
  'model_dlp_transport_unsupported',
  'model_dlp_policy_unavailable',
  'device_access_revoked',
  'resource_not_authorized',
  'provider_timeout',
  'provider_cancelled',
  'provider_unreachable',
  'provider_http_error',
  'provider_authentication_failed',
  'provider_permission_denied',
  'provider_rate_limited',
  'provider_service_unavailable',
  'provider_quota_exceeded',
  'provider_subscription_invalid',
  'provider_context_exceeded',
  'provider_invalid_response',
  'provider_empty_completion',
  'provider_stream_interrupted',
  'provider_truncated',
  'provider_refused',
  'connected_model_unavailable',
  'connected_model_inference_budget_exhausted'
]);

/** Only transport-owned codes cross this boundary; never upstream bodies or messages. */
export function deviceModelErrorCode(error: unknown): string {
  const code = error && typeof error === 'object' && 'code' in error ? error.code : undefined;
  // The provider status belongs to the upstream model, not the device login.
  // Preserve its meaning without forwarding upstream bodies or credentials.
  const status = error && typeof error === 'object' && 'status' in error ? error.status : undefined;
  if (code === 'provider_http_error') {
    if (status === 401) return 'provider_authentication_failed';
    if (status === 403) return 'provider_permission_denied';
    if (status === 429) return 'provider_rate_limited';
    if (typeof status === 'number' && status >= 500 && status <= 599)
      return 'provider_service_unavailable';
  }
  return typeof code === 'string' && publicCodes.has(code) ? code : 'connected_model_unavailable';
}

/** Read bounded frames incrementally; EOF without a final result is a failed turn. */
export async function readDeviceModelResponse(
  response: Response,
  options: {
    signal: AbortSignal;
    assertCurrent(): Promise<void>;
    onProgress(): void;
    onDelta?: (delta: ModelStreamDelta) => void;
  }
): Promise<unknown> {
  options.signal.throwIfAborted();
  if (!response.body) throw new Error('connected_model_response_missing');
  const streamed = response.headers.get('content-type')?.split(';')[0] === DEVICE_MODEL_STREAM_TYPE;
  const reader = response.body.getReader();
  const decoder = new TextDecoder('utf-8', { fatal: true });
  let pending = '',
    received = 0,
    completed = false;
  let result: unknown;
  const abort = () => {
    void reader.cancel().catch(() => {});
  };
  options.signal.addEventListener('abort', abort, { once: true });
  // Per-frame idle re-arm (the provider HTTP `touch` precedent): any byte
  // increment restarts the window; silence past it cancels the pending read.
  let idleTimer: ReturnType<typeof setTimeout> | undefined;
  let idleExpired = false;
  const armIdle = () => {
    if (idleTimer !== undefined) clearTimeout(idleTimer);
    idleTimer = setTimeout(() => {
      idleExpired = true;
      void reader.cancel().catch(() => {});
    }, FRAME_IDLE_TIMEOUT_MS);
    idleTimer.unref?.();
  };
  armIdle();
  const accept = async (line: string) => {
    if (utf8ByteLength(line) > MAX_FRAME_BYTES)
      throw new Error('connected_model_response_too_large');
    const frame = frameSchema.parse(JSON.parse(line));
    if (completed) throw new Error('connected_model_invalid_stream');
    await options.assertCurrent();
    options.signal.throwIfAborted();
    if (frame.type === 'error') {
      const code = deviceModelErrorCode(frame);
      throw terminalModelFailure(code);
    }
    if (frame.type === 'result') {
      result = frame.data;
      completed = true;
    } else {
      const delta = frame.delta;
      if (
        delta.text ||
        delta.reasoning ||
        delta.reasoningSummary ||
        delta.toolCall?.arguments ||
        delta.toolCall?.name ||
        delta.toolCall?.id
      )
        options.onProgress();
      // JSON cannot carry explicit undefined values in these optional fields.
      options.onDelta?.(delta as ModelStreamDelta);
    }
  };
  try {
    for (;;) {
      const next = await reader.read().catch((cause: unknown) => {
        options.signal.throwIfAborted();
        if (idleExpired) throw terminalModelFailure('provider_timeout');
        if (streamed) throw interrupted(cause);
        throw cause;
      });
      options.signal.throwIfAborted();
      if (idleExpired) throw terminalModelFailure('provider_timeout');
      if (next.done) break;
      armIdle();
      received += next.value.byteLength;
      if (received > (streamed ? MAX_RESPONSE_BYTES : MAX_FRAME_BYTES))
        throw new Error('connected_model_response_too_large');
      pending += decoder.decode(next.value, { stream: true });
      if (streamed) {
        let newline: number;
        while ((newline = pending.indexOf('\n')) !== -1) {
          const line = pending.slice(0, newline);
          pending = pending.slice(newline + 1);
          if (line.trim()) await accept(line);
        }
        if (completed) {
          if (pending.trim()) throw new Error('connected_model_invalid_stream');
          return result;
        }
      }
      if (utf8ByteLength(pending) > MAX_FRAME_BYTES)
        throw new Error('connected_model_response_too_large');
    }
    pending += decoder.decode();
    if (!streamed) {
      await options.assertCurrent();
      let parsed: unknown;
      try {
        parsed = JSON.parse(pending) as unknown;
      } catch (cause) {
        // Gateways can return an HTML error page. It is not user-facing
        // failure text, and must not escape through a JSON parser message.
        throw new Error('connected_model_invalid_response', { cause });
      }
      if (!response.ok) {
        const envelope = z.object({ error: z.object({ code: z.string() }) }).safeParse(parsed);
        if (!envelope.success) throw new Error('connected_model_unavailable');
        throw terminalModelFailure(deviceModelErrorCode(envelope.data.error));
      }
      return parsed;
    }
    if (pending.trim()) await accept(pending);
    if (!completed) throw interrupted();
    return result;
  } finally {
    if (idleTimer !== undefined) clearTimeout(idleTimer);
    options.signal.removeEventListener('abort', abort);
    await reader.cancel().catch(() => {});
    reader.releaseLock();
  }
}

/** The peer may still finish and bill this inference. */
const interrupted = (cause?: unknown) =>
  Object.assign(
    new ProviderHttpError(
      'provider_stream_interrupted',
      0,
      'provider_stream_interrupted',
      undefined,
      false
    ),
    cause === undefined ? {} : { cause }
  );

/** A peer's terminal envelope confirms this inference failed. */
function terminalModelFailure(code: string): Error {
  // A timed-out inference may have been billed.
  if (code === 'provider_timeout') return new ProviderHttpError(code, 0, code, undefined, false);
  if (
    code === 'provider_unreachable' ||
    code === 'provider_empty_completion' ||
    code === 'provider_stream_interrupted'
  )
    return new ProviderHttpError(code, 0, code);
  // The peer forwards only the code. A context refusal is the provider's own
  // rejection of the whole request, which is what permits reducing and retrying.
  if (code === 'provider_context_exceeded') return new ProviderHttpError(code, 400, code);
  return Object.assign(new Error(code), { code });
}
