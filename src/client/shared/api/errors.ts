import { i18n } from '../i18n';
import { GATEWAY_ERROR_CODES } from './errorCodes';

/**
 * Normalized API error. The client converts every non-2xx response (and every
 * network failure) into an ApiError so callers and hooks can branch on status
 * without parsing fetch internals.
 *
 * Backend error bodies are `{"error": "..."}` (see identity/modelhub/instance
 * handlers). When the body is absent or non-conforming, the HTTP status text
 * is used as the message so the error is never empty.
 */
export class ApiError extends Error {
  readonly status: number;
  /** Original public message; raw response evidence remains on body. */
  readonly originalMessage: string;
  /** Stable machine code derived from status, for switch-based handling. */
  readonly code: ApiErrorCode;
  /** Raw response body (parsed JSON if possible, else string), for context. */
  readonly body: unknown;
  /** Gateway-owned classification kept separate from an upstream response body. */
  readonly gatewayCode?: string | undefined;
  /** Request identifier returned alongside the response. */
  readonly requestId?: string | undefined;

  constructor(status: number, message: string, body?: unknown, metadata: ApiErrorMetadata = {}) {
    super(message);
    this.name = 'ApiError';
    this.status = status;
    this.code = toCode(status);
    this.body = body;
    this.gatewayCode = metadata.gatewayCode;
    this.requestId = metadata.requestId;
    this.originalMessage = message;
    // Translate by stable backend code at read time, including after a language switch.
    Object.defineProperty(this, 'message', {
      configurable: true,
      get: () => {
        const code = apiProblemCode(this);
        const key = code
          ? 'errors.' + code
          : this.status === 0
            ? 'errors.network_unavailable'
            : undefined;
        return key ? i18n.t(key, { defaultValue: this.originalMessage }) : this.originalMessage;
      }
    });
  }

  get isUnauthorized(): boolean {
    return this.status === 401;
  }

  get isNotFound(): boolean {
    return this.status === 404;
  }

  get isConflict(): boolean {
    return this.status === 409;
  }
}

export interface ApiErrorMetadata {
  gatewayCode?: string | undefined;
  requestId?: string | undefined;
}

export function incompleteGatewayStreamError(protocol: string, requestId?: string): ApiError {
  return new ApiError(
    502,
    '模型流式响应在完整结束前中断，请重试',
    {
      code: 'incomplete_gateway_stream',
      protocol,
      request_id: requestId
    },
    {
      gatewayCode: GATEWAY_ERROR_CODES.upstreamError,
      requestId
    }
  );
}

export type ApiErrorCode =
  | 'network'
  | 'bad_request'
  | 'unauthorized'
  | 'forbidden'
  | 'not_found'
  | 'conflict'
  | 'rate_limited'
  | 'server_error'
  | 'unknown';

function toCode(status: number): ApiErrorCode {
  if (status === 0) return 'network';
  if (status === 400) return 'bad_request';
  if (status === 401) return 'unauthorized';
  if (status === 403) return 'forbidden';
  if (status === 404) return 'not_found';
  if (status === 409) return 'conflict';
  if (status === 429) return 'rate_limited';
  if (status >= 500) return 'server_error';
  return 'unknown';
}

/** Extract the human message from a backend error body. */
export function readErrorMessage(body: unknown, fallback: string): string {
  if (body && typeof body === 'object') {
    const problem = body as Record<string, unknown>;
    const v = problem.error;
    if (
      v &&
      typeof v === 'object' &&
      'message' in v &&
      typeof v.message === 'string' &&
      v.message.length > 0
    )
      return v.message;
    // Fastify uses error for the HTTP label and message for the cause.
    if (typeof problem.message === 'string' && problem.message.length > 0) return problem.message;
    if (typeof v === 'string' && v.length > 0) return v;
  }
  if (typeof body === 'string' && body.length > 0) return body;
  return fallback;
}

/** Stable gateway classification or application problem code returned by the API. */
export function apiProblemCode(error: ApiError): string | undefined {
  return error.gatewayCode || apiProblemBodyCode(error.body);
}

export function apiProblemBodyCode(body: unknown): string | undefined {
  if (!body || typeof body !== 'object') return undefined;
  if ('code' in body && typeof body.code === 'string' && body.code.length > 0) return body.code;
  const nested = 'error' in body ? body.error : undefined;
  if (!nested || typeof nested !== 'object' || !('code' in nested)) return undefined;
  return typeof nested.code === 'string' && nested.code.length > 0 ? nested.code : undefined;
}

export interface LoginAttemptFeedback {
  remaining: number;
  maximum: number;
  retryAfterSeconds: number;
}

/** Read bounded, server-authoritative login attempt feedback from a problem response. */
export interface OrgProblemIssue {
  code: string;
  path: string;
  message: string;
}

/** Read bounded organization snapshot issues from a problem response. */
export function apiOrgValidationIssues(error: unknown): OrgProblemIssue[] {
  if (!(error instanceof ApiError) || !error.body || typeof error.body !== 'object') {
    return [];
  }
  const raw = (error.body as Record<string, unknown>).issues;
  if (!Array.isArray(raw)) return [];
  const issues: OrgProblemIssue[] = [];
  for (const item of raw) {
    if (!item || typeof item !== 'object') continue;
    const { code, path, message } = item as Record<string, unknown>;
    if (typeof code !== 'string' || typeof path !== 'string' || typeof message !== 'string') {
      continue;
    }
    if (!code && !message) continue;
    issues.push({ code, path, message });
  }
  return issues;
}

export function apiLoginAttempt(error: unknown): LoginAttemptFeedback | undefined {
  if (!(error instanceof ApiError) || !error.body || typeof error.body !== 'object') {
    return undefined;
  }
  const value = (error.body as Record<string, unknown>).loginAttempt;
  if (!value || typeof value !== 'object') return undefined;
  const { remaining, maximum, retryAfterSeconds } = value as Record<string, unknown>;
  if (
    !isNonNegativeInteger(remaining) ||
    !isPositiveInteger(maximum) ||
    !isNonNegativeInteger(retryAfterSeconds) ||
    remaining > maximum
  ) {
    return undefined;
  }
  return { remaining, maximum, retryAfterSeconds };
}

function isNonNegativeInteger(value: unknown): value is number {
  return typeof value === 'number' && Number.isInteger(value) && value >= 0;
}

function isPositiveInteger(value: unknown): value is number {
  return typeof value === 'number' && Number.isInteger(value) && value > 0;
}

export type ErrorMessageTranslator = (
  key: string,
  options: { defaultValue: string; [key: string]: unknown }
) => string;

/** Prefer an i18n message keyed by the backend problem code, then its public message. */
export function localizedApiErrorMessage(
  error: unknown,
  translate: ErrorMessageTranslator,
  fallback: string
): string {
  if (!(error instanceof ApiError)) return fallback;
  const defaultValue = error.message.trim() || fallback;
  const code = apiProblemCode(error);
  const message = code ? translate(`errors.${code}`, { defaultValue }) : defaultValue;
  const attempt = apiLoginAttempt(error);
  return attempt
    ? translate('errors.loginAttemptFeedback', {
        defaultValue: `${message} Remaining attempts (${attempt.remaining}/${attempt.maximum}); resets in ${attempt.retryAfterSeconds}s.`,
        message,
        ...attempt
      })
    : message;
}
