import type { QuotaGuard } from '@keeco/quota';
import { QuotaExceededError } from '@keeco/quota';
import type { GatewayKeyService } from './service.js';
import { GatewayKeyError } from './types.js';
import type { GatewayApiKeyView } from './types.js';

/**
 * Gateway Bearer authentication + scope enforcement + quota.
 * A gateway key is a tenant-scoped machine credential, orthogonal to user
 * sessions: `authenticate` maps `Authorization: Bearer lkdg_…` to a
 * GatewayPrincipal; it never mints or impersonates a user session. Scope
 * arrays in the key's `scopes` jsonb restrict endpoints/models/workspaces —
 * an absent array means unrestricted for that dimension, `'*'` matches all.
 */

export type GatewayAuthErrorCode =
  | 'gateway_auth_missing'
  | 'gateway_auth_invalid'
  | 'gateway_scope_denied'
  | 'gateway_quota_exceeded';

export class GatewayAuthError extends Error {
  readonly code: GatewayAuthErrorCode;
  readonly httpStatus: number;
  readonly retryAfterMs?: number;
  constructor(
    code: GatewayAuthErrorCode,
    httpStatus: number,
    message: string,
    retryAfterMs?: number
  ) {
    super(message);
    this.name = 'GatewayAuthError';
    this.code = code;
    this.httpStatus = httpStatus;
    if (retryAfterMs !== undefined) this.retryAfterMs = retryAfterMs;
  }
}

export interface GatewayPrincipal {
  readonly kind: 'gateway_key';
  readonly tenantId: string;
  readonly keyId: string;
  /** Owning user for audit attribution only — never a session identity. */
  readonly userId: string | null;
  readonly scopes: Record<string, unknown>;
  /**
   * P01c: when the key is bound to an identity service account, this is the
   * machine subject for downstream provenance ({kind:'service', id}). It is
   * the ACCOUNT id — the owner userId above stays attribution-only and is
   * never presented as the calling principal.
   */
  readonly serviceAccountId?: string | null;
}

export interface GatewayRequirement {
  /** Logical endpoint id, e.g. 'chat' — checked against scopes.endpoints. */
  readonly endpoint?: string;
  /** Public model id — checked against scopes.models. */
  readonly model?: string;
  readonly workspace?: string;
}

const SCOPE_DIMENSIONS = {
  endpoint: 'endpoints',
  model: 'models',
  workspace: 'workspaces'
} as const;

function scopeAllows(scopes: Record<string, unknown>, dimension: string, value: string): boolean {
  const list = scopes[dimension];
  if (list === undefined || list === null) return true; // unrestricted dimension
  if (!Array.isArray(list)) return false; // malformed scopes fail closed
  return list.includes('*') || list.includes(value);
}

export class GatewayAccess {
  constructor(
    private readonly keys: GatewayKeyService,
    private readonly quota: QuotaGuard | null = null
  ) {}

  /** Bearer header → principal. All failures are 401, never distinguishable. */
  async authenticate(authorization: string | undefined): Promise<GatewayPrincipal> {
    const token = authorization?.startsWith('Bearer ')
      ? authorization.slice('Bearer '.length).trim()
      : undefined;
    if (!token) {
      throw new GatewayAuthError('gateway_auth_missing', 401, 'Bearer gateway API key required');
    }
    let view: GatewayApiKeyView;
    try {
      view = await this.keys.verify(token);
    } catch (error) {
      if (error instanceof GatewayKeyError) {
        throw new GatewayAuthError('gateway_auth_invalid', 401, 'gateway API key rejected');
      }
      throw error;
    }
    return {
      kind: 'gateway_key',
      tenantId: view.tenantId,
      keyId: view.id,
      userId: view.userId,
      scopes: view.scopes,
      serviceAccountId: view.serviceAccountId ?? null
    };
  }

  /** Throws 403 when any required dimension is outside the key's scopes. */
  assertScope(principal: GatewayPrincipal, required: GatewayRequirement): void {
    for (const [requirement, dimension] of Object.entries(SCOPE_DIMENSIONS)) {
      const value = required[requirement as keyof GatewayRequirement];
      if (value === undefined) continue;
      if (!scopeAllows(principal.scopes, dimension, value)) {
        throw new GatewayAuthError(
          'gateway_scope_denied',
          403,
          `gateway API key is not scoped for ${dimension.slice(0, -1)} '${value}'`
        );
      }
    }
  }

  /**
   * Per-key quota spend. The bucket is tenant-scoped by the window factory
   * and key-scoped by the subject, so one key's burst never starves the
   * tenant's other keys. Fails open when no guard is configured? No — quota
   * enforcement is opt-in per deployment; a null guard means "not enforced"
   * and is reported as such by the operator surface, never silently assumed.
   */
  async consumeQuota(
    principal: GatewayPrincipal,
    subject: string,
    limit: number,
    windowMs: number
  ): Promise<void> {
    if (!this.quota) return;
    try {
      await this.quota.enforceRequest({
        tenantId: principal.tenantId,
        subject: `key:${principal.keyId}:${subject}`,
        limit,
        windowMs
      });
    } catch (error) {
      if (error instanceof QuotaExceededError) {
        throw new GatewayAuthError(
          'gateway_quota_exceeded',
          429,
          `quota exceeded; retry in ${error.retryAfterMs}ms`,
          error.retryAfterMs
        );
      }
      throw error;
    }
  }

  /** The composed gateway gate: authenticate → scope → quota. */
  async checkAccess(
    authorization: string | undefined,
    required: GatewayRequirement = {},
    quota?: { subject: string; limit: number; windowMs: number }
  ): Promise<GatewayPrincipal> {
    const principal = await this.authenticate(authorization);
    this.assertScope(principal, required);
    if (quota) await this.consumeQuota(principal, quota.subject, quota.limit, quota.windowMs);
    return principal;
  }
}
