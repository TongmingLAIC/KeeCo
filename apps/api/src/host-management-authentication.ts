import type { FastifyRequest } from 'fastify';
import {
  hashSessionToken,
  type LocalManagementAuthentication,
  type ManagementPrincipal,
  type ManagementScope,
  type LocalOwnerStore
} from '@keeco/identity';
import { readSessionToken } from './session-auth.js';

/** Adapts a verified host session to the common management boundary; no routes or SQL. */
export function hostManagementAuthentication(
  owners: LocalOwnerStore,
  cookieName: string,
  permitsScope?: (scope: ManagementScope) => Promise<boolean>
) {
  return {
    resolvePrincipal: async (
      request: FastifyRequest
    ): Promise<ManagementPrincipal<LocalManagementAuthentication> | null> => {
      const token = readSessionToken(request.headers.cookie, cookieName);
      const actor = request.localActor;
      const resolved = actor && token ? await owners.resolve(token) : null;
      if (
        !resolved ||
        !actor ||
        !token ||
        resolved.owner.ownerId !== actor.ownerId ||
        resolved.owner.userId !== actor.userId ||
        resolved.owner.tenantId !== actor.tenantId
      )
        return null;
      return {
        authentication: {
          ownerId: resolved.owner.ownerId,
          userId: resolved.owner.userId,
          tenantId: resolved.owner.tenantId,
          sessionId: resolved.session.id,
          sourceTokenHash: hashSessionToken(token)
        },
        session: resolved.session
      };
    },
    applyScope: async (request: FastifyRequest, scope: ManagementScope) => {
      const owner = await owners.current();
      return Boolean(
        owner &&
        request.localActor?.ownerId === owner.ownerId &&
        scope.userId === owner.userId &&
        (scope.tenantId === '' ||
          scope.tenantId === owner.tenantId ||
          (await permitsScope?.(scope)))
      );
    }
  };
}
