import type { ProviderUsage } from './types.js';

/**
 * Public, log-safe provider failures. Messages never include credentials,
 * request URLs with secrets, or raw upstream bodies.
 */
export type ProviderErrorCode =
  | 'model_dlp_input_denied'
  | 'model_dlp_output_denied'
  | 'model_dlp_transport_unsupported'
  | 'model_dlp_policy_unavailable'
  | 'provider_http_error'
  | 'provider_authentication_failed'
  | 'provider_permission_denied'
  | 'provider_context_exceeded'
  | 'provider_output_limit_exceeded'
  | 'provider_output_capacity_unknown'
  | 'provider_quota_exceeded'
  | 'provider_subscription_invalid'
  | 'provider_timeout'
  | 'provider_adapter_busy'
  | 'provider_adapter_unavailable'
  | 'provider_unreachable'
  | 'provider_redirect'
  | 'provider_request_too_large'
  | 'provider_response_too_large'
  | 'provider_invalid_response'
  | 'provider_invalid_tool_history'
  | 'provider_empty_completion'
  | 'provider_stream_interrupted'
  | 'provider_truncated'
  | 'provider_refused'
  | 'provider_cancelled'
  | 'provider_unsupported_protocol'
  | 'provider_native_required';

export class ProviderHttpError extends Error {
  readonly name = 'ProviderHttpError';

  constructor(
    readonly code: ProviderErrorCode,
    readonly status: number,
    message: string,
    readonly usage?: ProviderUsage,
    readonly retryable?: boolean,
    readonly retryAfterMs?: number
  ) {
    super(message);
  }
}

export function isProviderHttpError(error: unknown): error is ProviderHttpError {
  return error instanceof ProviderHttpError;
}

/** A structured parameter rejection before inference, with a validated provider limit. */
export class ProviderOutputLimitError extends ProviderHttpError {
  constructor(readonly maximum: number) {
    super('provider_output_limit_exceeded', 400, '请求的输出长度超过模型服务允许的上限。');
  }
}

/** A structured, pre-stream parameter refusal (code 1210). Do not retain its request ID. */
export class ProviderParameterRefusalError extends ProviderHttpError {
  constructor() {
    super('provider_http_error', 400, 'model provider HTTP 400 (1210)');
  }
}

export function providerError(
  code: ProviderErrorCode,
  status: number,
  message: string,
  usage?: ProviderUsage
): ProviderHttpError {
  return usage
    ? new ProviderHttpError(code, status, message, usage)
    : new ProviderHttpError(code, status, message);
}

export function classifyAbort(
  signal: AbortSignal | undefined,
  timeoutMs: number
): ProviderHttpError {
  if (signal?.aborted && signal.reason instanceof ProviderHttpError) return signal.reason;
  const reason = signal?.reason;
  const name = reason instanceof Error ? reason.name : '';
  if (name === 'TimeoutError' || !signal?.aborted)
    return new ProviderHttpError(
      'provider_timeout',
      0,
      `model provider timed out after ${timeoutMs}ms`
    );
  return new ProviderHttpError('provider_cancelled', 0, 'model provider call cancelled');
}
