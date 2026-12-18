import { CapabilityCatalogMark } from '@keeco/shared/icons/CapabilityCatalogMark';
import { catalogHiddenPackages } from '../../plugins/catalog/managementContributions';
import { catalogStatus, catalogStatusLabel } from '../PluginCatalogStatus';
import { PluginMark } from '../PluginLibraryMark';
import { pluginInstallActive, preferredInstall } from '../pluginEnablement';
import {
  catalogRowMatches,
  localText,
  pluginCatalog,
  pluginDirectoryEntry,
  type PluginPackage,
  pluginName
} from '../pluginLibraryPresentation';
import { marketPluginsPath } from '@keeco/shared/menu/marketRoutes';
import { inventoryMatches, type InventoryRow } from '../capabilityInventory';
import type { usePluginCatalog } from '../usePluginCatalog';
import { capabilityHref, pluginMemberHref } from './capabilityNavigation';
import type { CapabilityEntry } from './MobileCapabilityDirectory';

type Catalog = NonNullable<ReturnType<typeof usePluginCatalog>['data']>;

export function pluginEntries(
  catalog: Catalog,
  language: string,
  installed: boolean,
  needsSessionGrant?: (pkg: PluginPackage) => boolean
): CapabilityEntry[] {
  const { packages, offers, installations } = catalog;
  const hidden = catalogHiddenPackages(installations);
  return pluginCatalog(packages, offers).flatMap((candidate) => {
    if (hidden.includes(candidate.packageKey) || !pluginDirectoryEntry(candidate, installations))
      return [];
    const rows = installations.filter((row) => row.revision.packageKey === candidate.packageKey);
    const current = preferredInstall(rows);
    if (installed && !current) return [];
    const pkg =
      installed && current
        ? (packages.find(
            (p) =>
              p.packageId === current.revision.packageId && p.digest === current.revision.digest
          ) ?? current.revision)
        : candidate;
    const name = pluginName(pkg, language);
    const state = catalogStatus(rows, pkg);
    return [
      {
        id: pkg.packageKey,
        name,
        description:
          localText(pkg.summary, language) ||
          localText(pkg.developer, language) ||
          pkg.publisher ||
          '',
        icon: <PluginMark pkg={pkg} />,
        active: pluginInstallActive(state),
        status: catalogStatusLabel(state),
        ...(needsSessionGrant?.(pkg) && {
          warning: catalogStatusLabel('enterprise-grant-required')
        }),
        href: capabilityHref(
          new URLSearchParams(),
          {
            plugin: pkg.packageKey,
            digest: pkg.digest,
            installation: installed && current ? current.installation.id : null
          },
          marketPluginsPath
        ),
        matches: (term: string) => catalogRowMatches({ name, pkg }, 'plugins', language, term)
      }
    ];
  });
}

export type MemberCategory = 'skills' | 'mcp';

export function memberEntry(category: MemberCategory, row: InventoryRow): CapabilityEntry {
  return {
    id: row.key,
    source: { key: row.pkg.packageKey, name: row.source },
    name: row.name,
    description: row.summary || row.source,
    icon: <CapabilityCatalogMark category={category} src={row.member?.icon ?? row.pkg.icon} />,
    active: row.state === 'connected' || pluginInstallActive(row.state),
    status: catalogStatusLabel(row.state),
    href: pluginMemberHref(
      row.pkg.packageKey,
      category === 'skills' ? 'skill' : row.member ? 'mcp' : 'sharing',
      { installation: row.installationId, member: row.member?.key, digest: row.pkg.digest }
    ),
    matches: (term) => inventoryMatches(row, term)
  };
}
