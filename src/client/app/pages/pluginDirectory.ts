import type { CordisInventoryEntry, PluginCatalogSection } from '@keeco/contracts';
import { interfaceCopy as copy } from '@keeco/shared/interfaceCopy';
import {
  bundledCatalogDisplay,
  generatedPackageSection,
  legacyCatalogPurpose
} from '@keeco/plugins/catalog/client';
import {
  catalogRowMatches,
  localText,
  pluginName,
  type CatalogRow,
  type PluginPackage
} from './pluginLibraryPresentation';

export const pluginPurposes = {
  integrations: '应用集成',
  content: '内容协作',
  tasks: '任务与自动化',
  agents: '智能体与模型',
  platform: '平台运行',
  other: '其他用途'
} as const;
export type PluginPurpose = keyof typeof pluginPurposes;

export const pluginSections = {
  linkee: '灵玑OS',
  builtin: '内置',
  apps: '应用',
  other: '其他'
} as const satisfies Record<PluginCatalogSection, string>;
const catalogOrder = ['linkee', 'builtin', 'apps', 'commands', 'klein', 'other'] as const;
export type PluginCatalogFilter = (typeof catalogOrder)[number];
export const pluginCatalogLabels = {
  ...pluginSections,
  commands: '指令分区',
  klein: 'Klein'
} as const;

// Apply placement to installed revisions as well as current bundled offers.
const applicationHosts = new Set([
  'agenda',
  'calendar',
  'directory',
  'documents',
  'knowledge-subscription',
  'meeting'
]);

export function pluginCatalogPlacement(pkg: PluginPackage): PluginCatalogFilter {
  if (pkg.command) return 'commands';
  if ((pkg.hostKey ?? pkg.builtin) === 'klein') return 'linkee';
  if (pkg.generatedBy === 'Klein') return 'klein';
  return packageSection(pkg);
}

export function packageSection(pkg: PluginPackage): PluginCatalogSection {
  const host = pkg.hostKey ?? pkg.builtin;
  if (host && applicationHosts.has(host)) return 'apps';
  if (pkg.section) return pkg.section;
  const section = bundledCatalogDisplay(host)?.section;
  if (section) return section;
  if (generatedPackageSection(pkg.generatedBy)) return 'apps';
  return host || pkg.command ? 'builtin' : 'other';
}

export function packagePurpose(pkg: PluginPackage): PluginPurpose {
  if (pkg.purpose) return pkg.purpose;
  const host = pkg.hostKey ?? pkg.builtin;
  const known = host && legacyCatalogPurpose(host);
  if (known) return known;
  for (const [key, label] of Object.entries(pluginPurposes)) {
    if (
      pkg.tags?.some((tag) =>
        [key, label, copy(label, {}, 'en-US').toLowerCase()].includes(tag.trim().toLowerCase())
      )
    )
      return key as PluginPurpose;
  }
  const kinds = new Set([pkg.resource?.item.kind, ...pkg.components.map((part) => part.kind)]);
  if (kinds.has('workflow') || pkg.features?.some((feature) => feature.key === 'run_workflow'))
    return 'tasks';
  if (
    pkg.command ||
    ['agent', 'agent-adapter', 'model', 'agent-skill', 'skill', 'session-command'].some((kind) =>
      kinds.has(kind)
    )
  )
    return 'agents';
  if (kinds.has('mcp-server') || kinds.has('client-module') || pkg.resource?.application)
    return 'integrations';
  return kinds.has('trusted-service') ? 'platform' : 'other';
}

function moduleDomain(name: string) {
  if (/^keeco-.+-connection$/u.test(name)) return 'integrations';
  const parts = name.replace(/^@keeco\/(?:plugins\/)?|^keeco-(?:builtin-tools-)?/u, '').split('/');
  return (
    (parts[0] === 'execution-plane' && legacyCatalogPurpose(parts[1] ?? '')) ||
    legacyCatalogPurpose(parts[0]!)
  );
}

export function modulePurpose(row: CordisInventoryEntry, product?: PluginPackage): PluginPurpose {
  if (product) return packagePurpose(product);
  return moduleDomain(row.module) ?? moduleDomain(row.parent?.split(' / ')[0] ?? '') ?? 'other';
}

export const cordisRowKey = (row: CordisInventoryEntry) => 'cordis:' + row.key;
const coordinate = (key: string, digest: string) => JSON.stringify([key, digest]);
export function belongsToPackage(row: CordisInventoryEntry, pkg: PluginPackage) {
  return row.package?.key === pkg.packageKey && row.package.digest === pkg.digest;
}

export function pluginDirectorySections(
  packages: PluginPackage[],
  entries: CordisInventoryEntry[],
  language: string,
  group: string | null,
  search: string,
  status: string,
  statusOf: (pkg: PluginPackage) => string
) {
  const term = search.trim().toLocaleLowerCase();
  // Saved links may still filter by a module's load state.
  const runtimeStatus = status.startsWith('cordis-');
  const groupedModules = new Map<string, CordisInventoryEntry[]>();
  for (const module of entries) {
    if (!module.package || (runtimeStatus && status !== 'cordis-' + module.state)) continue;
    const owner = coordinate(module.package.key, module.package.digest);
    const modules = groupedModules.get(owner) ?? [];
    modules.push(module);
    groupedModules.set(owner, modules);
  }
  function matchesModule(module: CordisInventoryEntry) {
    return [
      localText(module.name, language),
      localText(module.summary, language),
      module.entryId,
      module.module,
      module.parent,
      module.package?.key,
      ...Object.values(module.localizedTags ?? {}).flatMap((tag) => Object.values(tag)),
      'Cordis'
    ]
      .join(' ')
      .toLocaleLowerCase()
      .includes(term);
  }
  const available = new Set<PluginCatalogFilter>();
  const states = new Set<string>();
  const rows = new Map<PluginCatalogFilter, CatalogRow[]>();
  for (const pkg of packages) {
    const section = pluginCatalogPlacement(pkg);
    available.add(section);
    if (group && group !== section) continue;
    const state = statusOf(pkg);
    states.add(state);
    const modules = groupedModules.get(coordinate(pkg.packageKey, pkg.digest));
    if (status && (runtimeStatus ? !modules : status !== state)) continue;
    const row = { name: pluginName(pkg, language), pkg };
    if (!catalogRowMatches(row, 'plugins', language, term) && !modules?.some(matchesModule))
      continue;
    const list = rows.get(section) ?? [];
    list.push(row);
    rows.set(section, list);
  }
  const filters = catalogOrder
    .filter((key) => available.has(key))
    .map((key) => [key, pluginCatalogLabels[key]] as const);
  return {
    filters,
    states: [...states],
    sections: filters.flatMap(([key, label]) => {
      const items = rows.get(key);
      return items ? [{ key, label, rows: items }] : [];
    })
  };
}
