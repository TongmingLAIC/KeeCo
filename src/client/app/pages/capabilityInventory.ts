import {
  isLocalSkillPackage,
  type CapabilityOrigin,
  type ManagedMcpConnection
} from '@keeco/contracts';
import { capabilityHref } from './capabilities/capabilityNavigation';
import { interfaceCopy as copy } from '@keeco/shared/interfaceCopy';
import { packageOrigin } from './capabilityOrigin';
import {
  componentMembers,
  localText,
  pluginMembers,
  pluginName,
  type PluginMember,
  type PluginPackage
} from './pluginLibraryPresentation';

export type CatalogInstall = {
  codeApproved?: boolean;
  localFilesRemovable?: boolean;
  standaloneMcp?: boolean;
  managedConnection?: ManagedMcpConnection;
  installation: {
    id: string;
    observedState: string;
    controlVersion?: number;
    desiredState?: string;
    scopeKind?: string;
    scopeId?: string;
    tenantId?: string;
    revokedAt?: string | null;
  };
  control?: { phase: string };
  revision: PluginPackage;
  connectedComponentIds?: string[];
  skillOrigin?: string;
};
export type InventoryRow = {
  standaloneSkill?: boolean;
  standaloneMcp?: boolean;
  key: string;
  pkg: PluginPackage;
  name: string;
  summary: string;
  source: string;
  sourceHref: string;
  origin: CapabilityOrigin;
  slug?: string;
  state: string;
  installationId: string | null;
  member?: PluginMember;
};

/** Use the release on the installation, never the newest offer for its package key. */
export function pluginInventory(
  category: 'skills' | 'mcp',
  revisions: PluginPackage[],
  installations: CatalogInstall[],
  language: string
): InventoryRow[] {
  const packages = new Map(revisions.map((pkg) => [pkg.packageId, pkg]));
  return installations.flatMap((row) => {
    if (row.installation.observedState === 'tombstoned') return [];
    const pkg = packages.get(row.revision.packageId) ?? row.revision;
    return capabilityMembers(category, pkg, language, row);
  });
}

export function capabilityMembers(
  category: 'skills' | 'mcp',
  pkg: PluginPackage,
  language: string,
  row?: CatalogInstall
): InventoryRow[] {
  const parent = pluginName(pkg, language);
  const source =
    row?.skillOrigin ?? (isLocalSkillPackage(pkg.packageKey) ? copy('从本地导入') : parent);
  const members =
    category === 'skills'
      ? pluginMembers(pkg, 'skills')
      : componentMembers(pkg, ['mcp-server']).map((c) => ({ ...c, name: c.displayName }));
  const base = {
    pkg,
    ...(category === 'skills' && (row?.skillOrigin || isLocalSkillPackage(pkg.packageKey))
      ? { standaloneSkill: true }
      : {}),
    ...(row?.standaloneMcp ? { standaloneMcp: true } : {}),
    source,
    origin: packageOrigin(pkg),
    sourceHref: row?.skillOrigin
      ? capabilityHref(
          new URLSearchParams(),
          { view: 'frameworks', origin: pkg.packageId },
          '/market/skills'
        )
      : capabilityHref(new URLSearchParams(), { plugin: pkg.packageKey }, '/market/plugins'),
    installationId: row?.installation.id ?? null,
    state: row?.installation.observedState ?? 'not-installed'
  };
  const entries: InventoryRow[] = members.map((member) => ({
    ...base,
    member,
    slug: member.slug ?? member.key,
    key: JSON.stringify([row?.installation.id ?? pkg.packageKey, member.key]),
    name:
      category === 'mcp' && /^custom-mcp-[a-f0-9]{40}$/.test(pkg.packageKey)
        ? parent
        : localText(member.name, language) || member.slug || member.key,
    summary: localText(member.summary, language),
    state:
      row && category === 'mcp'
        ? row.connectedComponentIds?.includes(member.key)
          ? 'connected'
          : 'not-connected'
        : base.state
  }));
  if (category === 'mcp' && pkg.sharesMcpTools)
    entries.push({
      ...base,
      key: row?.installation.id ?? pkg.packageKey,
      name: copy('{{name}} MCP 服务', { name: parent }),
      summary: localText(pkg.summary, language) || copy('MCP 工具')
    });
  return entries;
}

export function inventoryMatches(row: InventoryRow, search: string) {
  return [row.name, row.slug, row.summary, row.source, row.member?.key, row.pkg.packageKey]
    .join(' ')
    .toLocaleLowerCase()
    .includes(search.trim().toLocaleLowerCase());
}
