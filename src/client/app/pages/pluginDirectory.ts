import type {
  CapabilityOrigin,
  CordisInventoryEntry,
  PluginCatalogSection
} from '@keeco/contracts';
import { interfaceCopy as copy } from '@keeco/shared/interfaceCopy';
import {
  bundledCatalogDisplay,
  catalogGenerator,
  legacyCatalogPurpose,
  catalogKey
} from '@keeco/shared/pluginUI/catalogDisplay';
import { packageOrigin } from './capabilityOrigin';
import {
  catalogRowMatches,
  packageKeywords,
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
const purposeOrder = Object.keys(pluginPurposes) as PluginPurpose[];
export function isPluginPurpose(value: string): value is PluginPurpose {
  return Object.hasOwn(pluginPurposes, value);
}

export const pluginSections = {
  linkee: '灵玑OS',
  builtin: '内置',
  apps: '应用',
  other: '其他'
} as const satisfies Record<PluginCatalogSection, string>;

export function packageSection(pkg: PluginPackage): PluginCatalogSection {
  const host = pkg.hostKey ?? pkg.builtin;
  const display = bundledCatalogDisplay(host);
  // A shipped placement can supersede the section recorded on an older installed revision.
  return (
    display?.sectionOverride ??
    pkg.section ??
    display?.section ??
    catalogGenerator(pkg.generatedBy)?.section ??
    (host || pkg.command ? 'builtin' : 'other')
  );
}

/**
 * How the plugin directory lays cards out. Purpose stays the filter vocabulary;
 * these shelves are presentation only.
 */
export const pluginShelves = {
  linkee: '灵玑OS',
  keeco: 'KeeCo 内置',
  apps: '应用集成',
  generated: '生成作品',
  community: '社区',
  other: '其他'
} as const;
export type PluginShelf = keyof typeof pluginShelves;
const shelfSequence = [
  'linkee',
  'keeco',
  'apps',
  'generated',
  'community',
  'other'
] as const satisfies readonly PluginShelf[];

const unranked = 10_000;

/** Stable identity for shelf placement. Host keys win over package names. */
export function pluginCatalogKey(pkg: PluginPackage): string {
  const command = pkg.command?.replace(/^\//, '');
  let raw = pkg.hostKey ?? pkg.builtin ?? command ?? '';
  if (!raw && pkg.packageKey.startsWith('keeco-command-'))
    raw = pkg.packageKey.slice('keeco-command-'.length);
  if (!raw) raw = pkg.packageKey.replace(/^@keeco\/plugins\//, '').split('/')[0] ?? pkg.packageKey;
  return catalogKey(raw);
}

export function pluginShelf(pkg: PluginPackage): PluginShelf {
  if (packageOrigin(pkg) === 'community') return 'community';
  const placement = bundledCatalogDisplay(pluginCatalogKey(pkg))?.shelf;
  if (placement === 'community') return placement;
  if (pkg.authored || catalogGenerator(pkg.generatedBy)) return 'generated';
  const section = packageSection(pkg);
  if (section === 'linkee') return 'linkee';
  if (placement) return placement;
  if (pkg.section === 'apps') return 'apps';
  if (pkg.command || pkg.platformState || section === 'builtin') return 'keeco';
  return section === 'apps' ? 'apps' : 'other';
}

function shelfRank(pkg: PluginPackage) {
  const shelf = pluginShelf(pkg);
  if (shelf === 'generated')
    return pkg.authored ? 0 : (catalogGenerator(pkg.generatedBy)?.order ?? unranked);
  const display = bundledCatalogDisplay(pluginCatalogKey(pkg));
  return display?.shelf === shelf ? (display.order ?? unranked) : unranked;
}

function collaborationRank(pkg: PluginPackage) {
  return bundledCatalogDisplay(pluginCatalogKey(pkg))?.collaborationOrder;
}
export function isCollaborationPlugin(pkg: PluginPackage) {
  return packageOrigin(pkg) === 'builtin' && collaborationRank(pkg) !== undefined;
}

/** Regroup the filtered directory without changing source or installation status. */
export function arrangePluginShelves(
  rows: CatalogRow[],
  language: string,
  view: 'shelves' | 'search' | 'collaboration' = 'shelves'
) {
  if (view === 'collaboration') {
    const plugins = rows.filter(({ pkg }) => isCollaborationPlugin(pkg));
    plugins.sort((a, b) => collaborationRank(a.pkg)! - collaborationRank(b.pkg)!);
    return plugins.length ? [{ key: 'collaboration', label: '协作插件', rows: plugins }] : [];
  }
  const grouped = new Map<PluginShelf, CatalogRow[]>();
  for (const row of rows) {
    const shelf = pluginShelf(row.pkg);
    const list = grouped.get(shelf) ?? [];
    list.push(row);
    grouped.set(shelf, list);
  }
  const shelves = shelfSequence.flatMap((key) => {
    const items = grouped.get(key);
    if (!items?.length) return [];
    items.sort((a, b) => {
      const delta = shelfRank(a.pkg) - shelfRank(b.pkg);
      return delta || a.name.localeCompare(b.name, language);
    });
    return [{ key, label: pluginShelves[key], rows: items }];
  });
  return view === 'search' && shelves.length > 1
    ? [{ key: 'search', label: '搜索结果', rows: shelves.flatMap((shelf) => shelf.rows) }]
    : shelves;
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
export function belongsToPackage(row: CordisInventoryEntry, pkg: PluginPackage) {
  return row.package?.key === pkg.packageKey && row.package.digest === pkg.digest;
}

/** Every kind groups by the purpose its manifest declares, the same way for all three catalogs. */
export function catalogSections(
  packages: PluginPackage[],
  language: string,
  filter: {
    purpose?: string | null;
    origin?: string | null;
    search?: string;
    status?: string;
    cardSummary?: (pkg: PluginPackage) => string;
  },
  statusOf?: (pkg: PluginPackage) => string
) {
  const term = (filter.search ?? '').trim().toLocaleLowerCase();
  const singleCharacter = filter.cardSummary && /^\p{Script=Han}$/u.test(term);
  const status = filter.status?.startsWith('cordis-') ? '' : filter.status;
  const available = new Set<PluginPurpose>();
  const origins = new Set<CapabilityOrigin>();
  const states = new Set<string>();
  const rows = new Map<PluginPurpose, CatalogRow[]>();
  for (const pkg of packages) {
    const purpose = packagePurpose(pkg);
    available.add(purpose);
    const origin = packageOrigin(pkg);
    origins.add(origin);
    if (filter.purpose && filter.purpose !== purpose) continue;
    if (filter.origin && filter.origin !== origin) continue;
    const state = statusOf?.(pkg);
    if (state) states.add(state);
    if (status && state !== status) continue;
    const row = { name: pluginName(pkg, language), pkg };
    if (term) {
      const aliases =
        filter.cardSummary && origin === 'builtin'
          ? bundledCatalogDisplay(pkg.hostKey ?? pkg.builtin)?.searchAliases
          : undefined;
      // A single Han character often matches incidental text in long descriptions.
      const labels = singleCharacter
        ? [row.name, ...packageKeywords(pkg, 'plugins', language)]
        : [filter.cardSummary?.(pkg)];
      if (
        ![...labels, ...(aliases ?? [])].some((label) =>
          label?.toLocaleLowerCase().includes(term)
        ) &&
        (singleCharacter || !catalogRowMatches(row, 'plugins', language, term))
      )
        continue;
    }
    const list = rows.get(purpose) ?? [];
    list.push(row);
    rows.set(purpose, list);
  }
  const filters = purposeOrder
    .filter((key) => available.has(key))
    .map((key) => [key, pluginPurposes[key]] as const);
  return {
    filters,
    origins,
    states: [...states],
    sections: filters.flatMap(([key, label]) => {
      const items = rows.get(key);
      return items ? [{ key, label, rows: items }] : [];
    })
  };
}
