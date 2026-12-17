import { catalogHiddenPackages } from '../plugins/catalog/managementContributions';
import type { CatalogInstall } from './capabilityInventory';
import { describeInstall, preferredInstall } from './pluginEnablement';
import {
  pluginCatalog,
  pluginDirectoryEntry,
  type BuiltinOffer,
  type PluginPackage
} from './pluginLibraryPresentation';

export function pluginAuthorizationRows(
  {
    packages,
    offers,
    installations
  }: {
    packages: PluginPackage[];
    offers: BuiltinOffer[];
    installations: CatalogInstall[];
  },
  { native, mobile }: { native: boolean; mobile: boolean }
) {
  const hidden = native ? catalogHiddenPackages(installations) : [];
  const catalog = mobile ? packages : pluginCatalog(packages, offers);
  const grouped = new Map<string, CatalogInstall[]>();
  for (const row of installations) {
    const key = row.revision.packageKey;
    grouped.set(key, [...(grouped.get(key) ?? []), row]);
  }
  return [...grouped.entries()].flatMap(([packageKey, rows]) => {
    const selected = preferredInstall(rows);
    if (!selected || hidden.includes(packageKey)) return [];
    // A stored release is not proof the mobile host still supplies its code.
    const exact = catalog.find(
      (item) =>
        item.packageKey === packageKey &&
        item.digest === selected.revision.digest &&
        (!mobile || item.packageId === selected.revision.packageId)
    );
    const fallback = mobile ? undefined : catalog.find((item) => item.packageKey === packageKey);
    const pkg = native ? exact : (exact ?? fallback ?? selected.revision);
    if (!pkg || pkg.externalAgentProvider || (native && !pluginDirectoryEntry(pkg, installations)))
      return [];
    return [{ packageKey, pkg, installation: describeInstall(selected, pkg.hostRequirement) }];
  });
}
