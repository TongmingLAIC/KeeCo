import { normalizedProviderEndpoint } from '../provider-endpoint.js';
import { setupProviders } from './setup-providers.js';

const VERSION_SUFFIX = /\/v\d+(?:[a-z]+\d*)?$/i;

function withoutVersion(url: string): string | undefined {
  return VERSION_SUFFIX.test(url) ? url.replace(VERSION_SUFFIX, '') : undefined;
}

/** Only match the registered origin and product path, including legacy unversioned bases. */
export function matchSetupProvider(baseUrl?: string, scope?: string) {
  const base = normalizedProviderEndpoint(baseUrl);
  if (!base) return undefined;
  return setupProviders(scope).find((provider) => {
    if (provider.baseUrl === base) return true;
    const providerRoot = withoutVersion(provider.baseUrl);
    if (providerRoot && providerRoot === base) return true;
    const enteredRoot = withoutVersion(base);
    return enteredRoot !== undefined && provider.baseUrl === enteredRoot;
  });
}
