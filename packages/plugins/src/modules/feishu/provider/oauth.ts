import type { ProviderDefinitionHooks } from '@keeco/connections';
import { feishuTokenExpiryMs } from '../connection/token-lifetime.js';

export const FEISHU_TOKEN_URL = 'https://accounts.feishu.cn/oauth/v3/token';

function object(value: unknown): Record<string, unknown> | null {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function text(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0;
}

class MissingRefreshToken extends Error {}

/** v3 success metadata is authoritative; missing scope or lifetime is not a grant. */
export function parseFeishuOAuthToken(value: unknown, now = Date.now()) {
  const data = object(value);
  if (
    !data ||
    data['code'] !== 0 ||
    data['error'] !== undefined ||
    !text(data['access_token']) ||
    data['token_type'] !== 'Bearer' ||
    typeof data['scope'] !== 'string'
  )
    throw new Error('飞书令牌响应无效');
  const expiresAt = new Date(feishuTokenExpiryMs(data['expires_in'], now)).toISOString();
  const grantedScopes = [...new Set(data['scope'].split(' ').filter(Boolean))];
  const hasRefresh = data['refresh_token'] !== undefined;
  if (grantedScopes.includes('offline_access') && !text(data['refresh_token']))
    throw new MissingRefreshToken('飞书未返回离线访问所需的刷新令牌');
  if (hasRefresh && !text(data['refresh_token'])) throw new Error('飞书刷新令牌无效');
  return {
    credential: {
      token: data['access_token'],
      ...(hasRefresh
        ? {
            refreshToken: data['refresh_token'] as string,
            refreshExpiresAt: feishuTokenExpiryMs(data['refresh_token_expires_in'], now)
          }
        : {})
    },
    expiresAt,
    grantedScopes
  };
}

const rejectedGrantCodes = new Set([
  20008, 20009, 20010, 20024, 20026, 20037, 20048, 20064, 20066, 20069, 20073
]);

export const refreshFeishuCredential: NonNullable<ProviderDefinitionHooks['refresh']> = async ({
  signal,
  authMethod,
  providerAppId,
  credential,
  app,
  grantedScopes,
  fetch
}) => {
  signal.throwIfAborted();
  const current = object(credential);
  if (
    !current ||
    !['oauth-pkce', 'device-code'].includes(authMethod) ||
    !providerAppId ||
    !app?.clientId ||
    !app.clientSecret ||
    !fetch.boundOrigins.includes('https://accounts.feishu.cn')
  )
    return { kind: 'unavailable' };
  const startedAt = Date.now();
  const scopes = new Set(grantedScopes);
  const { subject, tenant, label, refreshToken, refreshExpiresAt } = current;
  if (
    !scopes.has('offline_access') ||
    !text(refreshToken) ||
    typeof refreshExpiresAt !== 'number' ||
    !Number.isFinite(new Date(refreshExpiresAt).getTime()) ||
    refreshExpiresAt <= startedAt ||
    !text(subject) ||
    subject.startsWith('app:') ||
    !text(tenant) ||
    !text(label)
  )
    return { kind: 'expired' };
  const response = await fetch(FEISHU_TOKEN_URL, {
    method: 'POST',
    redirect: 'manual',
    signal,
    headers: { accept: 'application/json', 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      grant_type: 'refresh_token',
      client_id: app.clientId,
      client_secret: app.clientSecret,
      refresh_token: refreshToken,
      scope: [...scopes].join(' ')
    }).toString()
  });
  const data = object(await response.json());
  signal.throwIfAborted();
  if (!response.ok || !data || data['code'] !== 0 || data['error'] !== undefined) {
    return {
      kind:
        response.status === 400 &&
        typeof data?.['code'] === 'number' &&
        rejectedGrantCodes.has(data['code'])
          ? 'expired'
          : 'unavailable'
    };
  }
  let parsed;
  try {
    parsed = parseFeishuOAuthToken(data, startedAt);
  } catch (cause) {
    // A successful exchange consumes the old grant even if its replacement is missing.
    if (cause instanceof MissingRefreshToken) return { kind: 'expired' };
    throw cause;
  }
  if (
    Date.parse(parsed.expiresAt) <= Date.now() ||
    parsed.grantedScopes.some((scope) => !scopes.has(scope))
  )
    return { kind: 'unavailable' };
  // Refresh grants rotate once. Never carry the consumed token into the new revision.
  return {
    kind: 'refreshed',
    credential: {
      ...parsed.credential,
      subject,
      tenant,
      label
    },
    grantedScopes: parsed.grantedScopes,
    expiresAt: parsed.expiresAt
  };
};
