import { useInterfaceLanguage } from '@keeco/shared/interfaceCopy';
import { capabilityHref } from '@keeco/shared/pluginUI/catalogLinks';
import { usePluginCatalog, usePublishedCatalog } from '../pages/usePluginCatalog';
import { resourceStatus } from '../pages/publishedPluginResources';
import {
  canOpenPlugin,
  pluginCatalog,
  pluginDirectoryEntry,
  pluginName,
  type PluginPackage
} from '../pages/pluginLibraryPresentation';
import { catalogHiddenPackages } from './catalog/managementContributions';
import { scopedPlugins, useScopedPluginCatalog } from './catalog/scopedPlugins';
import { useWorkspacePluginPreferences } from './workspacePluginPreferences';

type WorkspacePluginEntry = { key: string; label: string; href: string; icon?: string };

function marketEntry(pkg: PluginPackage, language: string): WorkspacePluginEntry {
  return {
    key: pkg.packageKey,
    label: pluginName(pkg, language),
    icon: pkg.icon ?? (pkg.components.length === 1 ? pkg.components[0]?.icon : undefined),
    href: capabilityHref(new URLSearchParams(), { plugin: pkg.packageKey }, '/market/plugins')
  };
}

export function useWorkspacePluginEntries(): WorkspacePluginEntry[] {
  const language = useInterfaceLanguage();
  const { available, selected, visible } = useWorkspacePluginPreferences();
  const scoped = useScopedPluginCatalog(available);
  const pins = selected.filter((key) => !scopedPlugins.has(key));
  const ordinary = usePluginCatalog(
    null,
    false,
    available && pins.some((key) => !key.startsWith('resource:'))
  );
  const { resources: published } = usePublishedCatalog(
    'plugins',
    false,
    ['skill'],
    available && pins.some((key) => key.startsWith('resource:'))
  );
  if (!available) return [];
  const entries: WorkspacePluginEntry[] = [];
  for (const offer of scoped.offers) {
    if (!visible(offer.packageKey)) continue;
    for (const entry of scoped.destinations.get(offer.packageKey) ?? []) {
      entries.push({
        key: JSON.stringify([offer.packageKey, entry.scopeId]),
        label: entry.label,
        href: entry.href,
        icon: offer.icon
      });
    }
  }
  if (!pins.length) return entries;
  const lookup = new Map<string, PluginPackage>();
  if (ordinary.isSuccess && ordinary.isEnabled) {
    const { packages, offers, installations } = ordinary.data;
    const hidden = catalogHiddenPackages(installations);
    for (const pkg of pluginCatalog(packages, offers)) {
      if (
        pins.includes(pkg.packageKey) &&
        !hidden.includes(pkg.packageKey) &&
        pluginDirectoryEntry(pkg, installations) &&
        canOpenPlugin(pkg, installations)
      )
        lookup.set(pkg.packageKey, pkg);
    }
  }
  if (published.isSuccess && published.isEnabled) {
    const { packages, installations } = published.data;
    for (const pkg of packages)
      if (
        installations.some(
          (row) => row.itemId === pkg.packageId && resourceStatus(row) === 'active'
        )
      )
        lookup.set(pkg.packageKey, pkg);
  }
  // Preferences select keys, never destinations or permissions.
  for (const key of pins) {
    const pkg = lookup.get(key);
    if (pkg) entries.push(marketEntry(pkg, language));
  }
  return entries;
}
