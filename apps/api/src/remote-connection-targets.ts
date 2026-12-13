import type { OwnerScopeRef } from '@keeco/contracts';
import type {
  AccountConnection,
  OutboundCredentialPort,
  AccountConnections
} from '@keeco/identity';
import {
  remoteConnectionOrigin,
  type HttpRemoteIndexOptions,
  type RemoteCloudTarget
} from '@keeco/connections';

/** Resolves references against the device owner and its actual account links, never array order. */
export function createRemoteConnectionTargets(options: {
  currentOwner: () => Promise<{ ownerId: string; tenantId: string; userId: string } | null>;
  links: Pick<AccountConnections, 'list'>;
  trust: Pick<OutboundCredentialPort, 'outboundCredentialOf'>;
}): Pick<HttpRemoteIndexOptions, 'targetFor' | 'linkIdsFor'> {
  const unavailable = (): RemoteCloudTarget => ({ linkId: null, origin: null, credential: null });
  const ownerFor = async (scope: OwnerScopeRef) => {
    const owner = await options.currentOwner();
    return owner && owner.tenantId === scope.tenantId && owner.userId === scope.userId
      ? owner
      : null;
  };
  const active = (link: AccountConnection, ownerId: string) =>
    link.ownerId === ownerId &&
    link.state === 'connected' &&
    link.targetScope.startsWith('cloud:') &&
    link.targetScope.length > 6 &&
    Boolean(link.deviceId && link.accountId);
  const sameLink = (left: AccountConnection, right: AccountConnection) =>
    left.id === right.id &&
    left.ownerId === right.ownerId &&
    left.accountId === right.accountId &&
    left.deviceId === right.deviceId &&
    left.baseUrl === right.baseUrl &&
    left.targetScope === right.targetScope &&
    left.instanceId === right.instanceId &&
    left.state === right.state;
  return {
    async linkIdsFor(scope) {
      const owner = await ownerFor(scope);
      if (!owner) return [];
      const links = await options.links.list(owner.ownerId);
      if ((await ownerFor(scope))?.ownerId !== owner.ownerId) return [];
      return links.filter((link) => active(link, owner.ownerId)).map((link) => link.id);
    },
    async targetFor({ scope, linkId }) {
      const owner = await ownerFor(scope);
      if (!owner) return unavailable();
      const link = (await options.links.list(owner.ownerId)).find(
        (entry) => entry.id === linkId && active(entry, owner.ownerId)
      );
      if (!link) return unavailable();
      const origin = remoteConnectionOrigin(link.baseUrl);
      const credential = await options.trust.outboundCredentialOf(link.targetScope);
      if ((await ownerFor(scope))?.ownerId !== owner.ownerId) return unavailable();
      const live = (await options.links.list(owner.ownerId)).find((entry) => entry.id === linkId);
      if (!live || !sameLink(link, live)) return unavailable();
      if (
        credential?.kind === 'ok' &&
        (link.targetScope !==
          (link.instanceId
            ? `cloud:${link.instanceId}:${credential.targetTenantId}`
            : `cloud:${credential.targetTenantId}`) ||
          credential.accountLink?.linkId !== link.id ||
          credential.accountLink.accountId !== link.accountId ||
          credential.accountLink.deviceId !== link.deviceId ||
          remoteConnectionOrigin(credential.baseUrl) !== origin)
      )
        return unavailable();
      return {
        linkId,
        origin,
        credential:
          credential?.kind === 'ok' ? { kind: 'ok', deviceKey: credential.deviceKey } : credential
      };
    }
  };
}
