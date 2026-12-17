import type { NativeModelRequest } from '@keeco/agent-protocol';
import { ProviderHttpError } from '@keeco/model-adapters';
import type { ModelCatalogStore } from './catalog/port.js';
import type { AuthorizedNativeBinding } from './native-binding.js';
import { providerPartition, providerRevision } from './provider-scope.js';
import type { ModelPrincipal } from './resolver-core.js';

interface OutputLimit {
  maximum: number;
  expires: number;
  revision: string;
  source: 'metadata' | 'correction';
}

// Host-local upstream metadata. A new catalog, account, route revision or
// provider revision cannot inherit a previous endpoint's ceiling.
const byCatalog = new WeakMap<ModelCatalogStore, Map<string, OutputLimit>>();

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
    providerPartition(principal, provider),
    model.id,
    'updatedAt' in model ? model.updatedAt : null,
    route.id,
    'updatedAt' in route ? route.updatedAt : null,
    route.protocol,
    route.upstreamModelId
  ]);
  const read = () => {
    const entry = limits.get(key);
    if (entry && entry.expires > Date.now() && entry.revision === providerRevision(provider))
      return entry;
    return undefined;
  };
  const write = (maximum: number, source: OutputLimit['source']) => {
    limits.delete(key);
    if (limits.size >= 1024) limits.delete(limits.keys().next().value!);
    limits.set(key, {
      maximum,
      source,
      revision: providerRevision(provider),
      expires: Date.now() + 5 * 60_000
    });
  };
  return {
    async defaultCapacity(load: () => Promise<number>): Promise<number | null> {
      const cached = read();
      if (cached) return cached.maximum;
      try {
        const maximum = await load();
        // A correction confirmed during the lookup takes precedence over advertised metadata.
        const updated = read();
        if (updated?.source === 'correction') return updated.maximum;
        write(maximum, 'metadata');
        return maximum;
      } catch (error) {
        if (error instanceof ProviderHttpError && error.code === 'provider_output_capacity_unknown')
          return null;
        throw error;
      }
    },
    apply(request: NativeModelRequest): NativeModelRequest {
      const entry = read();
      const body = request.body;
      if (
        entry?.source !== 'correction' ||
        body instanceof FormData ||
        typeof body.max_tokens !== 'number' ||
        body.max_tokens <= entry.maximum
      )
        return request;
      return { ...request, body: { ...body, max_tokens: entry.maximum } };
    },
    reject(maximum: number) {
      const entry = read();
      if (entry && (entry.source === 'metadata' || entry.maximum > maximum)) limits.delete(key);
    },
    remember(maximum: number) {
      write(maximum, 'correction');
    }
  };
}
