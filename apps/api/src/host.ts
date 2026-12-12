import type { FastifyRequest } from 'fastify';
import type { PersonalDataOwner, ResourceAuthentication } from '@keeco/identity';
import type { StorageEngine } from '@keeco/storage';

export interface HostActor {
  tenantId: string;
  userId: string;
}

/**
 * What one deployment supplies to the shared composition: its storage, who a
 * request acts as and what that actor may do. A domain is mounted once against
 * this interface; only a host names a database product or an identity model.
 */
export interface Host {
  /** Null on a Web deployment configured without a database. */
  readonly engine: StorageEngine | null;
  readonly workspaceId: string;
  /** The signed-in human a request acts as. */
  actor(request: FastifyRequest): HostActor | null;
  /** The same human together with the owner of their personal data. */
  principal(request: FastifyRequest): HostPrincipal | null;
  /** A permission on the actor's own tenant, judged at the moment of use. */
  permits(actor: HostActor, permission: string): Promise<boolean>;
  /** Whom a management request acts as; null when it carries no management authority. */
  manager(request: FastifyRequest): HostActor | null;
  /** A management permission, judged at the moment of use against the host's own authority. */
  manages(actor: HostActor, permission: string): Promise<boolean>;
  /** Whether the actor's workspace is their personal one. */
  personalWorkspace(actor: HostActor): Promise<boolean>;
}

/** A host that has a database. */
export type StoredHost = Host & { readonly engine: StorageEngine };

/**
 * The signed-in human of a request on whichever host served it: the account
 * session's user on the Web host, the local owner on the personal host. The
 * one place a shared route reads a host's identity field.
 */
export function requestActor(request: FastifyRequest): HostActor | null {
  const user = request.sessionPrincipal?.user;
  const actor = user
    ? { tenantId: user.tenantId, userId: user.id }
    : request.localActor
      ? { tenantId: request.localActor.tenantId, userId: request.localActor.userId }
      : null;
  return actor && actor.tenantId !== '' && actor.userId !== '' ? actor : null;
}

export type HostPrincipal = HostActor &
  PersonalDataOwner & { accountAuthentication?: ResourceAuthentication };

/**
 * The signed-in human with their personal-data owner: the account on the Web
 * host, the local owner on the personal host. Null without one, never a
 * legacy user id in its place.
 */
export function requestPrincipal(request: FastifyRequest): HostPrincipal | null {
  const actor = requestActor(request);
  if (!actor) return null;
  const session = request.sessionPrincipal;
  if (session)
    return session.accountId
      ? {
          ...actor,
          accountId: session.accountId,
          ...(session.accountAuthentication
            ? { accountAuthentication: session.accountAuthentication }
            : {})
        }
      : null;
  return request.localActor?.ownerId ? { ...actor, ownerId: request.localActor.ownerId } : null;
}

/** Who owns what a request creates: the account on the Web host, the local owner here. */
export type HostOwner = { kind: 'account'; id: string } | { kind: 'local-owner'; id: string };

/**
 * The authoritative owner of a request, never a legacy user id. Null when the
 * host resolved none, and the caller refuses.
 */
export function requestOwner(request: FastifyRequest): HostOwner | null {
  if (request.localActor) return { kind: 'local-owner', id: request.localActor.ownerId };
  const id =
    request.accountPrincipal?.authentication.accountId ?? request.sessionPrincipal?.accountId;
  return id ? { kind: 'account', id } : null;
}

export function dataOwnerOf(owner: HostOwner): PersonalDataOwner {
  return owner.kind === 'account' ? { accountId: owner.id } : { ownerId: owner.id };
}
