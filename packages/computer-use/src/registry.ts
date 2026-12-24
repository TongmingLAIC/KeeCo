/**
 * Provider registry (WP08, same discipline as the browser family) — several
 * providers may coexist, but exactly one provider owns a resource for its
 * whole activation; switching mid-flight requires a new
 * activation and a fresh observation. The registry only maps alias →
 * provider; it holds no authority and grants nothing.
 */

import type {
  Provider,
  ProviderRegistry as ProviderRegistryPort
} from '@keeco/interaction-runtime';

export class ProviderRegistry implements ProviderRegistryPort {
  private readonly providers = new Map<string, Provider>();

  register(providerId: string, provider: Provider): () => void {
    if (this.providers.has(providerId))
      throw new Error(`provider_already_registered:${providerId}`);
    this.providers.set(providerId, provider);
    return () => {
      if (this.providers.get(providerId) === provider) this.providers.delete(providerId);
    };
  }

  resolve(providerId: string): Provider | undefined {
    return this.providers.get(providerId);
  }

  list(): string[] {
    return [...this.providers.keys()];
  }
}
