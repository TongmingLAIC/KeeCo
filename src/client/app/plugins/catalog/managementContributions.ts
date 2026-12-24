import { discoverContributions } from '@keeco/shared/pluginUI/discovery';
import { marketPluginsPath } from '@keeco/shared/menu/marketRoutes';
import type {
  CatalogManagementProvider,
  CatalogMemberIdentity
} from '@keeco/shared/pluginUI/catalogManagement';

const providers = discoverContributions<CatalogManagementProvider>(
  'catalog.management',
  import.meta.glob(
    '../../../../../packages/plugins/src/modules/**/client/contributions/catalog.management.ts',
    { eager: true, import: 'default' }
  )
);

type Management = Required<CatalogManagementProvider>;

function first<T>(resolve: (provider: CatalogManagementProvider) => T | undefined) {
  for (const provider of providers) {
    const result = resolve(provider);
    if (result !== undefined) return result;
  }
}

export const catalogRefreshKeys: Management['refreshKeys'] = (pkg) =>
  providers.flatMap((provider) => provider.refreshKeys?.(pkg) ?? []);

export const catalogConnectionPresentation: Management['connection'] = (...args) =>
  first((provider) => provider.connection?.(...args));
export const catalogConnectionManagementHref: Management['connectionHref'] = (...args) =>
  first((provider) => provider.connectionHref?.(...args));
export const catalogEmbeddedPackage: Management['embeddedPackage'] = (serviceKey) =>
  first((provider) => provider.embeddedPackage?.(serviceKey));
export const catalogMcpPresentation: Management['mcp'] = (...args) =>
  first((provider) => provider.mcp?.(...args));

export const catalogMemberIdentity: Management['memberIdentity'] = (...args) => {
  const identity: CatalogMemberIdentity = {};
  for (const provider of providers) {
    const value = provider.memberIdentity?.(...args);
    if (value?.alias) identity.alias ??= value.alias;
    if (value?.embeddedService && !identity.embeddedService) {
      identity.embeddedService = value.embeddedService;
      identity.embedded = value.embedded;
    }
  }
  return identity;
};

export const catalogPackageSelection: Management['packageSelection'] = (requested, ...args) => {
  for (const provider of providers) {
    const result = provider.packageSelection?.(requested, ...args);
    if (result !== undefined && result !== requested) return result;
  }
  return requested;
};

export const catalogHiddenPackages: Management['hiddenPackages'] = (installations) =>
  providers.flatMap((provider) => provider.hiddenPackages?.(installations) ?? []);
export const catalogAccountConnectionHref = (
  section: Parameters<Management['accountConnectionHref']>[0]
) => first((provider) => provider.accountConnectionHref?.(section)) ?? marketPluginsPath;
export const catalogPackageRedirect: Management['packageRedirect'] = (packageKey) =>
  first((provider) => provider.packageRedirect?.(packageKey));
