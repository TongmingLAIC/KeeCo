import type { AuthorizationQuery } from '@keeco/identity';
import type { WebSearchAuthorization } from '@keeco/plugins/websearch';

/**
 * The identity permission authority every websearch construction site shares.
 * `IdentityAuthorizationService` is the production shape; the type stays
 * structural because three owners hold their own instance over the same
 * directory (the API's resource authority, the worker's identity stack, the
 * owner-mounted capability row) — one permission mapping, no re-derived rules.
 */
export type TenantPermissionAuthority = {
  authorize(query: AuthorizationQuery): Promise<{ allowed: boolean }>;
};

/**
 * B03/V86: websearch dispatch-time authorization, shared by every
 * `createWebSearchPlugin` construction site (API composition root, execution
 * worker, owner-mounted capability row). Each call is judged per dispatch
 * against the identity directory using ONLY the facts sealed in the
 * `WebSearchActor` (tenant, subject) — search and fetch map to
 * `workspace.access` — so a
 * revocation lands on the NEXT dispatch, and nothing in the request payload
 * can override the trusted actor facts. A null authority denies every
 * operation (fail-closed), never opens an unauthenticated one.
 */
export function websearchTenantAuthorization(
  authority: TenantPermissionAuthority | null
): WebSearchAuthorization {
  return {
    authorize: async (actor) => {
      if (!authority) return false;
      const decision = await authority.authorize({
        subjectId: actor.subject.id,
        subjectKind: actor.subject.kind,
        scope: { kind: 'tenant', tenantId: actor.tenantId },
        permission: 'workspace.access'
      });
      return decision.allowed;
    }
  };
}
