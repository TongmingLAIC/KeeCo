import type { ModelCatalogStore } from './catalog/port.js';
import { providerConnectionDigest, type ProviderRecord } from './catalog/types.js';
import type { ModelPrincipal } from './resolver-core.js';

export interface ProviderScope {
  catalog: ModelCatalogStore;
  partition: string;
  revision: string;
  revalidate(): Promise<boolean>;
}

// Only host transports registered here can opt into reuse. Probes, media and
// unscoped fetch calls never acquire a gateway connection.
export const providerTransports = new WeakMap<
  typeof fetch,
  (scope: ProviderScope) => typeof fetch
>();

export function providerPartition(principal: ModelPrincipal, provider: ProviderRecord) {
  return JSON.stringify([
    principal.tenantId,
    principal.accountAuthentication?.accountId,
    principal.serviceAccountId,
    principal.userId,
    provider.tenantId,
    provider.ownerUserId,
    provider.id
  ]);
}

export function providerRevision(provider: ProviderRecord) {
  return JSON.stringify([
    provider.createdAt,
    provider.updatedAt,
    provider.modelService?.id,
    provider.modelService?.version,
    provider.modelService?.digest,
    provider.modelService?.endpoint,
    providerConnectionDigest(provider)
  ]);
}

export function scopedProviderFetch(
  send: typeof fetch | undefined,
  catalog: ModelCatalogStore,
  principal: ModelPrincipal,
  provider: ProviderRecord,
  current: () => Promise<ProviderRecord>
) {
  const bind = send && providerTransports.get(send);
  if (!bind) return send;
  return bind({
    catalog,
    partition: providerPartition(principal, provider),
    revision: providerRevision(provider),
    async revalidate() {
      const live = await current();
      return (
        live.id === provider.id &&
        live.updatedAt.getTime() === provider.updatedAt.getTime() &&
        live.credentialRef === provider.credentialRef
      );
    }
  });
}
