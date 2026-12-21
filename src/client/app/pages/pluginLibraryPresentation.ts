import { pluginInstallActive } from './pluginEnablement';
import { bundledCatalogDisplay } from '@keeco/plugins/catalog/client';
import type { CatalogPlatformState } from '@keeco/shared/pluginUI/catalogDetail';
import {
  isLocalSkillPackage,
  tagListForLanguage,
  type PluginCatalogTags,
  type PluginReference
} from '@keeco/contracts';
import { interfaceCopy as copy } from '@keeco/shared/interfaceCopy';
import { isProductTagLabel } from '@keeco/components/basic/ProductTags';
import type { CatalogCategory } from '../workspace/capabilitySections';
import { linkeeHostProduct } from '../plugins/catalog/pluginProductTags';
import { capabilityOriginLabel, packageOrigin } from './capabilityOrigin';
import type { CatalogInstall } from './capabilityInventory';
import { pluginScenarios } from '../plugins/catalog/pluginScenarios';

export function packageExamples(pkg: PluginPackage) {
  if (pkg.command) return [pkg.command];
  const examples = (pkg.features ?? []).flatMap((feature) =>
    pluginScenarios({ sourceNamespace: 'bundled', packageKey: feature.key })
  );
  const host = pkg.hostKey ?? pkg.builtin;
  if (examples.length || !host) return examples;
  const bundled = pluginScenarios({ sourceNamespace: 'bundled', packageKey: host });
  return bundled.length
    ? bundled
    : pluginScenarios({ sourceNamespace: 'bundled', packageKey: 'connector-' + host });
}

export function canOpenPlugin(pkg: PluginPackage, rows: CatalogInstall[]) {
  if (pkg.hostRequirement) return false;
  if (pkg.runtimeControl)
    return pkg.runtimeControl.active && pkg.runtimeControl.status === 'enabled';
  if (pkg.platformState) return pkg.platformState === 'active';
  return rows.some(
    (row) =>
      row.revision.packageKey === pkg.packageKey &&
      row.revision.digest === pkg.digest &&
      !row.revision.hostRequirement &&
      (!row.control || row.control.phase === 'idle') &&
      pluginInstallActive(row.installation.observedState)
  );
}

export function activePackageInstall(pkg: PluginPackage, rows: CatalogInstall[]) {
  return (
    !pkg.hostRequirement &&
    rows.find(
      (row) => row.revision.digest === pkg.digest && row.installation.observedState === 'active'
    )
  );
}

export type Localized = string | Record<string, string>;
export type PluginMember = {
  references?: PluginReference[];
  icon?: string;
  localizedTags?: PluginCatalogTags;
  linkComponent?: string;
  key: string;
  slug?: string;
  name: Localized;
  summary: Localized;
  source?: string;
  instruction?: string;
  documentArtifactId?: string;
};
type Feature = PluginMember;
export type PluginPackage = {
  externalAgentProvider?: import('@keeco/contracts').ExternalAgentProvider;
  references?: PluginReference[];
  servicePanel?: import('@keeco/contracts').PluginServicePanel;
  icon?: string;
  section?: import('@keeco/contracts').PluginCatalogSection;
  localizedTags?: PluginCatalogTags;
  clientMembers?: import('@keeco/contracts').PluginClientMember[];
  publicActions?: ReturnType<typeof import('@keeco/contracts').pluginPublicActions>;
  capabilityGroups?: Extract<
    import('@keeco/contracts').PluginDeclaration,
    { specVersion: '1.1' }
  >['capabilityGroups'];
  purpose?: import('@keeco/contracts').PluginDeclaration['purpose'];
  declaredConnections?: import('@keeco/contracts').PluginConnectionDeclaration[];
  declaredPermissions?: NonNullable<
    Extract<import('@keeco/contracts').PluginDeclaration, { specVersion: '1.1' }>['permissions']
  >;
  declaredCapabilities?: import('@keeco/contracts').PluginDeclaration['capabilities'];
  resource?: import('@keeco/shared/api/pluginResources').PluginResourceDetail;
  sharesMcpTools?: boolean;
  builtin?: string;
  reinstallAfter?: string;
  /** The host's origin decision for this entry. */
  origin?: import('@keeco/contracts').CapabilityOrigin;
  hostKey?: string;
  platformState?: CatalogPlatformState;
  runtimeControl?: Pick<
    import('@keeco/shared/api/runtimePlugins').RuntimePluginView,
    'key' | 'revision' | 'active' | 'status'
  >;
  hostRequirement?: 'desktop-host';
  command?: string;
  documentationFiles?: import('@keeco/contracts').PluginDocumentationFile[];
  name?: Localized;
  summary?: Localized;
  publisher?: string;
  /** Author of the plugin or skill. Falls back to publisher when the manifest omits it. */
  developer?: Localized;
  /** Where the plugin or skill comes from, as written in keeco.yaml. */
  source?: Localized;
  tags?: string[];
  generatedBy?: string;
  /** The host's user developed this package and saved it from the creator center. */
  authored?: true;
  features?: Feature[];
  contents?: {
    tools: string[];
    skills: Feature[];
    agents?: Feature[];
    workflows?: Feature[];
    templateLibrary?: string;
  };
  onlineConfigurationKey?: string;
  configurationTenantId?: string;
  localAccounts?: boolean;
  calendarSource?: string;
  enterpriseId?: string;
  packageId: string;
  packageKey: string;
  originalVersion: string | null;
  digest: string;
  components: {
    id: string;
    name: string;
    kind: string;
    displayName?: Localized;
    references?: PluginReference[];
    icon?: string;
    localizedTags?: PluginCatalogTags;
    summary?: Localized;
    documentArtifactId?: string;
  }[];
};
export function componentMembers(pkg: PluginPackage, kinds: string[]) {
  return pkg.components
    .filter((c) => kinds.includes(c.kind))
    .map((c) => ({
      key: c.id,
      slug: c.name,
      name: c.name,
      displayName: c.displayName ?? c.name,
      ...(c.references ? { references: c.references } : {}),
      ...(c.icon ? { icon: c.icon } : {}),
      ...(c.localizedTags ? { localizedTags: c.localizedTags } : {}),
      summary: c.summary ?? '',
      ...(c.documentArtifactId ? { documentArtifactId: c.documentArtifactId } : {})
    }));
}
export function pluginMembers(
  pkg: PluginPackage,
  kind: 'skills' | 'agents' | 'workflows'
): PluginMember[] {
  const declared = new Map((pkg.contents?.[kind] ?? []).map((member) => [member.key, member]));
  const clientKind = kind === 'agents' ? 'agent' : kind === 'workflows' ? 'workflow' : undefined;
  for (const member of pkg.clientMembers ?? []) {
    if (member.kind === clientKind)
      declared.set(member.id, {
        ...declared.get(member.id),
        key: member.id,
        name: member.title,
        summary: member.description
      });
  }
  return [
    ...declared.values(),
    ...componentMembers(
      pkg,
      kind === 'skills'
        ? ['agent-skill', 'skill']
        : kind === 'workflows'
          ? ['workflow']
          : ['agent', 'agent-adapter']
    )
      .filter((c) => !declared.has(c.key) && !declared.has(c.name))
      .map((c) => ({ ...c, name: c.displayName }))
  ];
}
export type BuiltinOffer = Partial<PluginPackage> & {
  key: string;
  packageKey: string;
  digest: string;
  version: string | null;
};
export function suppliesCategory(
  pkg: Pick<PluginPackage, 'components' | 'contents' | 'sharesMcpTools' | 'clientMembers'>,
  category: CatalogCategory
) {
  switch (category) {
    case 'skills':
      return (
        !!pkg.contents?.skills.length ||
        pkg.components.some((c) => c.kind === 'agent-skill' || c.kind === 'skill')
      );
    case 'agents':
      return (
        pkg.clientMembers?.some((member) => member.kind === 'agent') ||
        !!pkg.contents?.agents?.length ||
        pkg.components.some((c) => c.kind === 'agent' || c.kind === 'agent-adapter')
      );
    case 'mcp':
      return !!pkg.sharesMcpTools || pkg.components.some((c) => c.kind === 'mcp-server');
    case 'plugins':
      return true;
  }
}

export function packageKeywords(pkg: PluginPackage, category: CatalogCategory, language: string) {
  return pkg.localizedTags
    ? catalogTagLabels(pkg.localizedTags, language)
    : legacyKeywords(pkg, category);
}

function legacyKeywords(pkg: PluginPackage, category: CatalogCategory) {
  return (pkg.tags ?? []).filter((keyword) => {
    if (pkg.generatedBy === 'Klein' && (keyword === '灵玑' || keyword === 'Klein'))
      return category !== 'plugins';
    return !isProductTagLabel(keyword);
  });
}

export type CatalogRow = { name: string; pkg: PluginPackage };

/** What the plugin directory lists: not an external agent's adapter, a skill package, an MCP connector or a published agent. */
export function pluginDirectoryEntry(pkg: PluginPackage, installations: readonly CatalogInstall[]) {
  return (
    !pkg.externalAgentProvider &&
    pkg.resource?.item.kind !== 'agent' &&
    !isLocalSkillPackage(pkg.packageKey) &&
    !installations.some((row) => row.standaloneMcp && row.revision.packageKey === pkg.packageKey)
  );
}

export function catalogRowMatches(
  row: CatalogRow,
  category: CatalogCategory,
  language: string,
  term: string
) {
  if (!term) return true;
  const pkg = row.pkg;
  return [
    row.name,
    localText(pkg.name, language),
    pkg.packageKey,
    localText(pkg.summary, language),
    pkg.command,
    capabilityOriginLabel(packageOrigin(pkg)),
    ...(pkg.declaredCapabilities ?? []).flatMap((capability) => [
      capability.id,
      capability.title,
      capability.description
    ]),
    ...(pkg.clientMembers ?? []).flatMap((m) => [m.title, m.description]),
    ...pkg.components.map((c) => c.name),
    ...(pkg.contents?.skills ?? []).map((c) => localText(c.name, language)),
    ...(pkg.contents?.agents ?? []).map((c) => localText(c.name, language)),
    // Searching a generator's name finds what it produced, as its former product tag did.
    ...(pkg.generatedBy ? [pkg.generatedBy] : []),
    ...legacyKeywords(pkg, category),
    ...Object.values(pkg.localizedTags ?? {}).flatMap((tag) => Object.values(tag))
  ]
    .join(' ')
    .toLocaleLowerCase()
    .includes(term);
}
export function catalogTagLabels(tags: PluginCatalogTags, language: string) {
  return Array.isArray(tags)
    ? tags.map((tag) => localText(tag, language))
    : tagListForLanguage(tags, language);
}
export function localText(value: Localized | undefined, language: string) {
  return typeof value === 'string'
    ? value
    : (value?.[language] ??
        value?.[language.split('-')[0]!] ??
        value?.['zh-CN'] ??
        value?.en ??
        '');
}
const catalogDisplayNames: Record<string, string> = {
  'keeco-creation': 'KeeCo 创作',
  authoring: 'KeeCo 创作',
  'permission-control': 'KeeCo 权限许可',
  documents: 'KeeCo Office',
  office: 'KeeCo Office',
  'knowledge-subscription': 'KeeCo 内容订阅',
  'linkee-community': '灵玑社区',
  klein: '灵玑拓镜',
  appweave: '灵玑织语',
  data: '灵玑织数'
};

export const packageDisplay = (pkg: PluginPackage) =>
  bundledCatalogDisplay(pkg.hostKey ?? pkg.builtin);

export function pluginName(pkg: PluginPackage, language: string) {
  const host = pkg.hostKey ?? pkg.builtin ?? '';
  if (host === 'memory') return localText(pkg.name, language) || pkg.packageKey;
  const catalogName =
    catalogDisplayNames[host] ??
    (pkg.packageKey === '@keeco/plugins/authoring' || pkg.packageKey === 'keeco-creation'
      ? catalogDisplayNames['keeco-creation']
      : undefined);
  if (catalogName) return copy(catalogName, {}, language);
  const showcase = linkeeHostProduct(pkg.hostKey ?? pkg.builtin);
  if (showcase) return copy(showcase.name, {}, language);
  const fallback = bundledCatalogDisplay(pkg.builtin)?.fallbackName;
  return (
    localText(pkg.name, language) || (fallback ? copy(fallback, {}, language) : pkg.packageKey)
  );
}
/** Platform products have no account installation. Installable offers can predate a ledger entry. */
export function pluginCatalog(revisions: PluginPackage[], offers: BuiltinOffer[]): PluginPackage[] {
  const candidates = [
    ...offers.map((offer) => {
      if (!offer.platformState) {
        const revision = revisions.find(
          (pkg) => pkg.builtin === offer.key && pkg.digest === offer.digest
        );
        if (revision) return revision;
      }
      return {
        ...offer,
        builtin: offer.key,
        packageId: '',
        originalVersion: offer.version,
        components: offer.components ?? []
      };
    }),
    ...revisions.filter((pkg) => pkg.hostKey || pkg.command),
    ...revisions
  ];
  const seen = new Set<string>();
  return candidates.filter((pkg) => {
    if (seen.has(pkg.packageKey)) return false;
    seen.add(pkg.packageKey);
    return true;
  });
}
