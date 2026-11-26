import type { NativeModelRequest } from '@keeco/agent-protocol';
import type { ModelCatalogStore } from './catalog/port.js';
import type { AuthorizedNativeBinding } from './native-binding.js';
import type { ModelPrincipal } from './resolver-core.js';

// Host-local upstream metadata. A new catalog, account, route revision or
// provider revision cannot inherit a previous endpoint's ceiling.
const byCatalog = new WeakMap<
  ModelCatalogStore,
  Map<string, { maximum: number; expires: number }>
>();

export function observedOutputLimit(
  store: ModelCatalogStore,
  binding: AuthorizedNativeBinding,
  principal: ModelPrincipal
) {
  let current = byCatalog.get(store);
  if (!current) {
    current = new Map();
    byCatalog.set(store, current);
  }
  const limits = current;
  const { provider, model, route } = binding;
  const key = JSON.stringify([
    principal.tenantId,
    principal.userId,
    provider.tenantId,
    provider.id,
    provider.updatedAt,
    model.id,
    'updatedAt' in model ? model.updatedAt : null,
    route.id,
    'updatedAt' in route ? route.updatedAt : null,
    route.protocol,
    route.upstreamModelId
  ]);
  return {
    apply(request: NativeModelRequest): NativeModelRequest {
      const entry = limits.get(key);
      const body = request.body;
      if (
        !entry ||
        entry.expires <= Date.now() ||
        body instanceof FormData ||
        typeof body.max_tokens !== 'number' ||
        body.max_tokens <= entry.maximum
      )
        return request;
      return { ...request, body: { ...body, max_tokens: entry.maximum } };
    },
    remember(maximum: number) {
      limits.delete(key);
      if (limits.size >= 1024) limits.delete(limits.keys().next().value!);
      limits.set(key, { maximum, expires: Date.now() + 5 * 60_000 });
    }
  };
}
