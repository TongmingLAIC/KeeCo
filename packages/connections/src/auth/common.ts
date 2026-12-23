import { createHash, randomBytes } from 'node:crypto';
import type { AuthStepInput } from '@keeco/contracts';
import type { AttemptHandle, AuthResult, AuthorizedFetch } from '../registry.js';

/** 认证方式内部失败；`code` 进入尝试行的 failure_code，不泄漏细节。 */
export class AuthMethodError extends Error {
  constructor(
    readonly code: string,
    message: string,
    readonly retryable = false
  ) {
    super(message);
    this.name = 'AuthMethodError';
  }
}

export function base64url(bytes: Uint8Array): string {
  return Buffer.from(bytes).toString('base64url');
}

export function sha256Hex(value: string): string {
  return createHash('sha256').update(value, 'utf8').digest('hex');
}

export function randomToken(bytes = 16): string {
  return randomBytes(bytes).toString('hex');
}

export function pkcePair(): { verifier: string; challenge: string } {
  const verifier = base64url(randomBytes(48));
  const challenge = base64url(createHash('sha256').update(verifier, 'utf8').digest());
  return { verifier, challenge };
}

/** 表单 POST 并按 JSON 读取；非 2xx 折算为方式内失败。 */
export async function tokenPost(
  fetch: AuthorizedFetch,
  url: string,
  params: Record<string, string>,
  options: { tolerateErrorBody?: boolean; headers?: Readonly<Record<string, string>> } = {}
): Promise<Record<string, unknown>> {
  const response = await fetch(url, {
    method: 'POST',
    headers: {
      'content-type': 'application/x-www-form-urlencoded',
      accept: 'application/json',
      ...options.headers
    },
    body: new URLSearchParams(params).toString()
  });
  const text = await response.text();
  let data: unknown;
  try {
    data = text ? JSON.parse(text) : null;
  } catch {
    data = null;
  }
  if (!response.ok) {
    if (response.status === 429 || response.status >= 500)
      throw new AuthMethodError('token_exchange_unavailable', '令牌端点暂不可用，请稍后重试', true);
    const body = data && typeof data === 'object' ? (data as Record<string, unknown>) : null;
    // RFC 8628 轮询错误（authorization_pending 等）以 400 + error 主体表达；
    // 调用方需要自己判定瞬态/终态。
    if (
      options.tolerateErrorBody &&
      response.status === 400 &&
      body &&
      typeof body['error'] === 'string'
    ) {
      return body;
    }
    const errorCode =
      body && typeof body['error'] === 'string' ? String(body['error']) : `http_${response.status}`;
    throw new AuthMethodError(`token_exchange_${errorCode}`, `令牌端点返回 ${response.status}`);
  }
  if (!data || typeof data !== 'object') {
    throw new AuthMethodError('token_exchange_invalid', '令牌端点返回了无法解析的内容');
  }
  return data as Record<string, unknown>;
}

/** OAuth 令牌响应 → 完成事实；范围缺失时按请求范围记账（诚实上限）。 */
export function authResultOf(
  attempt: Pick<AttemptHandle, 'requestedScopes'>,
  data: Record<string, unknown>,
  now: Date = new Date()
): AuthResult {
  const token = data['access_token'];
  // OAuth methods require the protocol's canonical token before account lookup.
  // Reserved aliases must not make egress verify a different token from storage.
  if (
    typeof token !== 'string' ||
    !token ||
    data['error'] !== undefined ||
    ['accessToken', 'token'].some((alias) => alias in data && data[alias] !== token)
  )
    throw new AuthMethodError('token_exchange_invalid', '令牌端点未返回一致的访问令牌');
  const expiresIn = data['expires_in'];
  let expiresAt: string | null = null;
  if (expiresIn !== undefined) {
    // Some providers send the seconds as a digit string; nothing else is coerced.
    const seconds =
      typeof expiresIn === 'number'
        ? expiresIn
        : typeof expiresIn === 'string' && /^\d+$/.test(expiresIn)
          ? Number(expiresIn)
          : Number.NaN;
    const expiryDate =
      Number.isSafeInteger(seconds) && seconds > 0
        ? new Date(now.getTime() + seconds * 1000)
        : null;
    if (!expiryDate || !Number.isFinite(expiryDate.getTime()))
      throw new AuthMethodError('token_exchange_invalid', '令牌端点返回了无效的有效期');
    expiresAt = expiryDate.toISOString();
  }
  const scope = typeof data['scope'] === 'string' ? data['scope'] : null;
  return {
    kind: 'completed',
    credential: data,
    grantedScopes: scope !== null ? scope.split(' ').filter(Boolean) : [...attempt.requestedScopes],
    expiresAt
  };
}

export function requireInputKind<T extends AuthStepInput['kind']>(
  input: AuthStepInput,
  kind: T
): Extract<AuthStepInput, { kind: T }> {
  if (input.kind !== kind)
    throw new AuthMethodError('step_input_mismatch', `此步骤不接受 ${input.kind}`);
  return input as Extract<AuthStepInput, { kind: T }>;
}
