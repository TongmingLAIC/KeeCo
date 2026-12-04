import type { FastifyInstance, FastifyRequest } from 'fastify';
import type { IncomingRequestFacts, Principal } from '@keeco/contracts';
import { isLoopbackAddress } from './request-policy.js';

/** The subset of the principal service the resolution hook needs. */
export interface PrincipalResolver {
  resolve(facts: IncomingRequestFacts): Promise<Principal | null>;
}

/**
 * Attach the resolved principal to every request. A resolution failure never
 * rejects the request here — it stays anonymous and the route's own guard
 * decides.
 */
export function registerPrincipalResolution(
  app: FastifyInstance,
  principalService: PrincipalResolver
): void {
  app.addHook('onRequest', async (request: FastifyRequest) => {
    const facts: IncomingRequestFacts = {
      url: request.url,
      method: request.method,
      headers: request.headers,
      loopback: isLoopbackAddress(request.socket.remoteAddress),
      trustedHostChannel: null,
      remoteAddress: request.socket.remoteAddress ?? null
    };
    const resolved = await principalService.resolve(facts).catch(() => null);
    (request as { keecoPrincipal?: Principal | null }).keecoPrincipal = resolved;
  });
}

/** Tenant-scoped authorization port; IdentityAuthorizationService satisfies it. */
export interface TenantAuthorizationPort {
  authorize(query: {
    subjectId: string;
    scope: { kind: 'tenant'; tenantId: string };
    permission: string;
  }): Promise<{ allowed: boolean }>;
}

/**
 * Tenant-scoped permission judgment at the resource boundary (P01 round-23
 * 收编): the directory is the sole authority (D4) — one targeted authorize()
 * per request, per route, no ambient permission set on the principal.
 * FAIL-CLOSED: when the resource authorization plane is absent (no database
 * assembly), every judgment is false — no fallback to a local role set, no
 * second authority. The port is read through a getter because the plane is
 * assembled after this checker.
 */
export function createTenantPermissionChecker(
  resourceAuthorization: () => TenantAuthorizationPort | null
): (user: { id: string; tenantId: string }, permission: string) => Promise<boolean> {
  return async (user, permission) => {
    const authorization = resourceAuthorization();
    if (!authorization) return false;
    const decision = await authorization.authorize({
      subjectId: user.id,
      scope: { kind: 'tenant', tenantId: user.tenantId },
      permission
    });
    return decision.allowed;
  };
}

// 'model.manage' is held by exactly system_admin/tenant_admin/model_admin,
// so the effective set is identical to the interim CATALOG_ADMIN_ROLES
// mapping it replaced.
export function createCatalogAdminChecker(
  hasTenantPermission: (
    user: { id: string; tenantId: string },
    permission: string
  ) => Promise<boolean>
): (user: { id: string; tenantId: string }) => Promise<boolean> {
  return (user) => hasTenantPermission(user, 'model.manage');
}

export interface ResourceCatalogOwnership {
  ownsResourceCatalog(actor: { tenantId: string; userId: string }): Promise<boolean>;
}

/**
 * A person's own Skill resources do not require a management role. Shared
 * scopes continue through directory authorization; no ambient role is added.
 */
export function createSkillAuthorizer(deps: {
  accountParticipation: ResourceCatalogOwnership | null;
  hasTenantPermission: (
    user: { id: string; tenantId: string },
    permission: string
  ) => Promise<boolean>;
}): (actor: { tenantId: string; userId: string }, permission: string) => Promise<boolean> {
  return async (actor, permission) => {
    if (
      (permission === 'workspace.access' || permission === 'workspace.content.manage') &&
      (await deps.accountParticipation?.ownsResourceCatalog(actor))
    )
      return true;
    return deps.hasTenantPermission({ id: actor.userId, tenantId: actor.tenantId }, permission);
  };
}
