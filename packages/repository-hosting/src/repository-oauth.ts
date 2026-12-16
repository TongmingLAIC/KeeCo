import type { RemoteRepositoryView, RepositoryProvider } from '@keeco/contracts';
import { repositoryOAuthExpiryMs, UnrepresentableTokenLifetime } from './oauth-expiry.js';
import type { RepositoryHostingProtocol } from './protocol.js';

export type RepositoryOAuthApp = {
  clientId: string;
  clientSecret: string;
  redirectUri: string;
  githubAppSlug?: string | undefined;
};

export type AuthorizedRepository = Pick<RemoteRepositoryView, 'externalId' | 'owner' | 'name'>;

export type RepositoryAccess =
  | { kind: 'github-app' }
  | { kind: 'gitee-selection'; repositories: readonly AuthorizedRepository[] };

export function repositoryOAuthMode(
  provider: RepositoryProvider,
  app: RepositoryOAuthApp | undefined
): RepositoryAccess['kind'] | undefined {
  if (!app) return undefined;
  if (provider === 'github' && app.githubAppSlug) return 'github-app';
  if (provider === 'gitee') return 'gitee-selection';
  return undefined;
}

export interface RepositoryOAuthTokens {
  accessToken: string;
  refreshToken?: string;
  expiresAt?: number;
  refreshExpiresAt?: number;
}

interface RepositoryConsent {
  clientId: string;
  tokens: RepositoryOAuthTokens;
  access?: RepositoryAccess;
}

// Connector account input also comes from a JSON endpoint. Only the checked
// OAuth callback may pass a grant or replace the repository scope.
const repositoryConsent: unique symbol = Symbol('repository consent');
type OAuthAccount = Record<string, unknown> & { [repositoryConsent]?: RepositoryConsent };

export function repositoryOAuthAccount(
  consent: RepositoryConsent,
  operations?: readonly string[]
): OAuthAccount {
  return { [repositoryConsent]: consent, ...(operations && { operations }) };
}

export function repositoryOAuthConsent(account: Record<string, unknown>) {
  return (account as OAuthAccount)[repositoryConsent];
}

class RepositoryTokenError extends Error {
  constructor(readonly rejected = false) {
    super('平台授权未完成，请重新授权。');
  }
}

const validToken = (value: unknown): value is string =>
  typeof value === 'string' && value.length >= 8 && value.length <= 4096 && !/\s/.test(value);

async function requestToken(
  protocol: RepositoryHostingProtocol,
  app: RepositoryOAuthApp,
  params: Record<string, string>
): Promise<RepositoryOAuthTokens> {
  const response = await fetch(protocol.authorization.token, {
    method: 'POST',
    headers: {
      ...protocol.headers,
      accept: 'application/json',
      'content-type': 'application/x-www-form-urlencoded'
    },
    body: new URLSearchParams({
      ...params,
      client_id: app.clientId,
      client_secret: app.clientSecret
    }),
    redirect: 'error',
    signal: AbortSignal.timeout(20_000)
  });
  const reader = response.body?.getReader();
  if (!reader) throw new RepositoryTokenError();
  const parts: Uint8Array[] = [];
  let size = 0;
  try {
    for (;;) {
      const next = await reader.read();
      if (next.done) break;
      size += next.value.length;
      if (size > 65_536) throw new RepositoryTokenError();
      parts.push(next.value);
    }
  } finally {
    await reader.cancel().catch(() => undefined);
  }
  let result: Record<string, unknown>;
  try {
    const parsed: unknown = JSON.parse(Buffer.concat(parts).toString('utf8'));
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed))
      throw new RepositoryTokenError();
    result = parsed as Record<string, unknown>;
  } catch {
    throw new RepositoryTokenError();
  }
  if (!response.ok || !validToken(result.access_token))
    throw new RepositoryTokenError(
      result.error === 'bad_refresh_token' ||
        result.error === 'invalid_grant' ||
        (protocol.id === 'gitee' && response.status === 401)
    );
  if (app.githubAppSlug && !result.access_token.startsWith('ghu_'))
    throw new RepositoryTokenError();
  const now = Date.now();
  let expiresAt: number | undefined;
  let refreshExpiresAt: number | undefined;
  try {
    expiresAt = repositoryOAuthExpiryMs(result.expires_in, now);
    refreshExpiresAt = repositoryOAuthExpiryMs(result.refresh_token_expires_in, now);
  } catch (error) {
    if (error instanceof UnrepresentableTokenLifetime) throw new RepositoryTokenError();
    throw error;
  }
  return {
    accessToken: result.access_token,
    ...(validToken(result.refresh_token) && { refreshToken: result.refresh_token }),
    ...(expiresAt !== undefined && { expiresAt }),
    ...(refreshExpiresAt !== undefined && { refreshExpiresAt })
  };
}

export function exchangeRepositoryOAuth(
  protocol: RepositoryHostingProtocol,
  app: RepositoryOAuthApp,
  code: string,
  verifier: string
) {
  return requestToken(protocol, app, {
    grant_type: 'authorization_code',
    code,
    redirect_uri: app.redirectUri,
    ...(protocol.authorization.pkce && { code_verifier: verifier })
  });
}

export async function refreshRepositoryOAuth(
  protocol: RepositoryHostingProtocol,
  app: RepositoryOAuthApp,
  refreshToken: string
): Promise<RepositoryOAuthTokens | null> {
  try {
    return await requestToken(protocol, app, {
      grant_type: 'refresh_token',
      refresh_token: refreshToken
    });
  } catch (error) {
    if (error instanceof RepositoryTokenError && error.rejected) return null;
    throw error;
  }
}
