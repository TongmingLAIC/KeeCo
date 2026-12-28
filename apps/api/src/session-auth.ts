import type { IncomingMessage } from 'node:http';
import type { FastifyReply, FastifyRequest } from 'fastify';
import {
  IDENTITY_ERRORS,
  ParticipationError,
  hashSessionToken,
  type AccountAuthentication,
  type AccountIdentityService,
  type AccountPrincipal,
  type AccountParticipationService,
  type IdentityService,
  type UserRecord,
  type SessionRecord
} from '@keeco/identity';

export type SessionPrincipal = {
  user: UserRecord;
  session: SessionRecord;
  accountId?: string;
  /** Login subject is preserved while a resource operation uses its authorized membership. */
  authenticatedUserId?: string;
  accountAuthentication?: AccountAuthentication;
};

declare module 'fastify' {
  interface FastifyRequest {
    /** Set by the auth onRequest hook on guarded routes; null elsewhere. */
    sessionPrincipal: SessionPrincipal | null;
    accountPrincipal: AccountPrincipal | null;
  }
}

declare module 'node:http' {
  interface IncomingMessage {
    /** Set by the upgrade arbiter after a verified WebSocket session. */
    sessionPrincipal?: SessionPrincipal;
    /** Raw session token of the verified upgrade; enables connection-lifetime
     *  revalidation (revocation/expiry/disable) without re-parsing cookies. */
    sessionToken?: string;
  }
}

/** Extract the session cookie value from a raw Cookie header. */
export function readSessionToken(
  cookieHeader: string | string[] | undefined,
  cookieName: string
): string | null {
  const header = Array.isArray(cookieHeader) ? cookieHeader.join(';') : cookieHeader;
  if (!header) return null;
  for (const part of header.split(';')) {
    const [name, ...rest] = part.trim().split('=');
    if (name === cookieName) return rest.join('=') || null;
  }
  return null;
}

export interface SessionGuard {
  resolve(token: string, contextId?: string): Promise<SessionPrincipal | null>;
  /**
   * Resolve the session for a guarded HTTP route. On failure the 401 envelope
   * is already sent (business routes use the platform envelope, not the auth
   * routes' legacy flat shape) and the result is null.
   */
  require(request: FastifyRequest, reply: FastifyReply): Promise<SessionPrincipal | null>;
  /**
   * Upgrade-time check for the legacy WebSocket endpoints: a valid session
   * cookie, plus — when the client sends an Origin header (browsers always do
   * for WebSockets) — that Origin must match the Host header, because this
   * gateway serves the UI and the API from the same origin. Origin-less
   * clients (CLI/tools) are cookie-only. The raw token rides along so the
   * WebSocket layer can re-resolve the session for the lifetime of the
   * connection (logout, password change, expiry, account disable).
   */
  verifyUpgrade(
    request: IncomingMessage
  ): Promise<{ principal: SessionPrincipal; sessionToken: string } | { status: 401 | 403 }>;
}

/**
 * Session enforcement for business surfaces. Constructed only when identity
 * is active; without a database the foundation stays in its documented
 * trusted-local profile and callers skip enforcement entirely.
 */
export function createSessionGuard(options: {
  identity: IdentityService;
  cookieName: string;
  participation?: AccountParticipationService;
  accounts?: AccountIdentityService;
}): SessionGuard {
  const { identity, cookieName, participation, accounts } = options;
  const resolve = async (token: string, contextId?: string): Promise<SessionPrincipal | null> => {
    const account = await accounts?.resolve(token);
    if (account) {
      if (!participation) return null;
      const context = await accounts!.ensureOwnerContext(account.authentication);
      if (!context) throw new ParticipationError('context_unavailable');
      if (contextId && contextId !== context)
        throw new ParticipationError('context_switching_removed');
      const selected = await participation.resolve(account.authentication, context);
      const user = await identity.userById(selected.userId);
      if (!user || user.status !== 'active' || user.tenantId !== selected.tenantId) return null;
      return {
        user,
        accountId: selected.accountId,
        accountAuthentication: account.authentication,
        session: {
          ...account.session,
          userId: user.id,
          tenantId: user.tenantId,
          tokenHash: hashSessionToken(token),
          revokedAt: null
        }
      };
    }
    return null;
  };
  return {
    resolve,
    async require(request, reply) {
      const token = readSessionToken(request.headers.cookie, cookieName);
      let principal: SessionPrincipal | null;
      try {
        // Account lifecycle endpoints use the login identity, not a selected
        // organization's authority. Pending membership cannot prevent listing
        // one's own contexts or withdrawing an invitation.
        const accountOperation = request.url.split('?')[0]!.startsWith('/api/v1/account/');
        if (token && accounts) {
          request.accountPrincipal = await accounts.resolve(token);
          // No space is needed to manage an authenticated account. Account
          // routes use this principal and independently resolve any target.
          const path = request.url.split('?')[0]!;
          if (
            request.accountPrincipal &&
            (accountOperation ||
              path === '/api/v1/plugin-resources' ||
              path.startsWith('/api/v1/plugin-resources/') ||
              path.startsWith('/api/v1/team-spaces') ||
              path.startsWith('/api/v1/memory/') ||
              path === '/api/v1/enterprise-codes/redeem')
          )
            return null;
        }
        principal = token
          ? await resolve(token, requestedContext(request.headers, request.url))
          : null;
      } catch (error) {
        if (!(error instanceof ParticipationError)) throw error;
        await reply.code(error.code === 'context_selection_required' ? 409 : 403).send({
          error: {
            code: error.code,
            message: '账号或资源授权暂不可用，请稍后重试。',
            requestId: request.id
          }
        });
        return null;
      }
      if (!principal) {
        await reply.code(401).send({
          error: {
            code: IDENTITY_ERRORS.invalidCredentials,
            message: '请先登录。',
            requestId: request.id
          }
        });
        return null;
      }
      return principal;
    },
    async verifyUpgrade(request) {
      const token = readSessionToken(request.headers.cookie, cookieName);
      let principal: SessionPrincipal | null;
      try {
        principal = token
          ? await resolve(token, requestedContext(request.headers, request.url ?? '/'))
          : null;
      } catch (error) {
        if (error instanceof ParticipationError) return { status: 403 };
        throw error;
      }
      if (!principal || !token) return { status: 401 };
      const origin = request.headers.origin;
      if (origin !== undefined) {
        let originHost: string | null;
        try {
          originHost = new URL(origin).host;
        } catch {
          originHost = null;
        }
        if (!originHost || originHost !== request.headers.host) return { status: 403 };
      }
      return { principal, sessionToken: token };
    }
  };
}

function requestedContext(
  headers: { [key: string]: string | string[] | undefined },
  url: string
): string | undefined {
  const header = headers['x-keeco-context'];
  const query = new URL(url, 'http://keeco.invalid').searchParams.getAll('workContextId');
  if (
    Array.isArray(header) ||
    query.length > 1 ||
    (header !== undefined && query[0] !== undefined && header !== query[0])
  ) {
    throw new ParticipationError('context_unavailable');
  }
  const selected = header ?? query[0];
  if (selected !== undefined && (!selected.trim() || selected.length > 256))
    throw new ParticipationError('context_unavailable');
  return selected;
}
