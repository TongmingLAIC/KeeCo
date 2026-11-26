import { LoadFailure } from '@keeco/components/basic/LoadFailure';
import { StatusNotice } from '@keeco/components/basic/StatusNotice';
import { catalogRefreshKeys } from '../plugins/catalog/managementContributions';
import { refreshUIPlugins } from '../plugins/uiPluginRefresh';
import { queryKeys } from '@keeco/shared/hooks/queryKeys';
import {
  CapabilityList,
  CapabilityListItem
} from '@keeco/components/advanced/market/CapabilityList';
import { ListToolbar, PageHeader } from '@keeco/components/advanced/PageSkeletons';
import { ProPageContainer } from '@keeco/components/advanced/ProPageContainer';
import { SidebarLink } from '@keeco/components/advanced/SidebarNavigation';
import {
  Button,
  ContentState,
  GlobalTagList,
  IconButton,
  Popover,
  ProductTags,
  Select
} from '@keeco/components/basic';
import { UnifiedSearchInput } from '@keeco/components/basic/UnifiedSearchInput';
import type { CordisInventoryEntry, DiscoveredMcpService } from '@keeco/contracts';
import { externalAgentProviderSchema, isLocalSkillPackage } from '@keeco/contracts';
import {
  CommunityPluginDirectory,
  hubNames,
  useCommunityConnection
} from '../plugins/catalog/communityContributions';
import { apiCommand, apiGet } from '@keeco/shared/api/client';
import { ApiError } from '@keeco/shared/api/errors';
import { createClientIdempotencyKey } from '@keeco/shared/api/idempotency';
import {
  installedSkillCatalogKey,
  useInstalledSkillCatalog
} from '@keeco/shared/api/installedSkillCatalog';
import { pluginResourcesApi } from '@keeco/shared/api/pluginResources';
import { useProtocolAgents } from '@keeco/shared/api/protocolAgents';
import type { Agent } from '@keeco/shared/api/types/agentLifecycle';
import { assetDisplayView } from '@keeco/shared/assetLocalization';
import { externalAgentIcons } from '@keeco/shared/assets/logos/coding-agents';
import { useAuth } from '@keeco/shared/auth';
import { hasPermission } from '@keeco/shared/auth/rbac';
import { authSubjectId } from '@keeco/shared/auth/subject';
import { CapabilityCatalogMark } from '@keeco/shared/icons/CapabilityCatalogMark';
import { interfaceCopy as copy, useInterfaceLanguage } from '@keeco/shared/interfaceCopy';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { Bot, Plus, SlidersHorizontal } from 'lucide-react';
import { useLayoutEffect, useRef, useState, type ReactNode } from 'react';
import { Link, Navigate, useLocation, useNavigate, useSearchParams } from 'react-router-dom';
import { marketAgentEditorHref } from '../../shared/menu/marketRoutes';
import {
  catalogHiddenPackages,
  catalogPackageSelection
} from '../plugins/catalog/managementContributions';
import { standardPluginActionFailure } from '../plugins/catalog/standardFailure';
import {
  CapabilityCatalogHeader,
  CapabilitySidebarContent
} from '../workspace/CapabilitiesWorkspace';
import { catalogCopy, type CatalogCategory } from '../workspace/capabilitySections';
import { CapabilityAddMenu } from './capabilities/CapabilityAddMenu';
import './capabilities/CapabilityCatalog.css';
import './capabilities/CapabilityDetail.css';
import {
  capabilityHref,
  pluginMemberHref,
  registeredMcpHref
} from './capabilities/capabilityNavigation';
import {
  ExternalAgentsCatalog,
  localAgentStatusLabel,
  matchesExternalAgent,
  useExternalAgentDirectory
} from './capabilities/ExternalAgentsCatalog';
import { ProtocolAgentsList } from './capabilities/ProtocolAgents';
import {
  capabilityMembers,
  inventoryMatches,
  pluginInventory,
  type CatalogInstall,
  type InventoryRow
} from './capabilityInventory';
import { CapabilityMemberSection, StandaloneSkillRecord } from './CapabilityMemberRecord';
import { CapabilitySourceTag } from './CapabilitySourceTag';
import { CordisCatalogRecord, CordisPackageModules } from './CordisCatalog';
import { FrameworkSkillDisclosure, useSkillFrameworkTargets } from './FrameworkSkills';
import { MarketplaceTagFilter } from './MarketplaceTagFilter';
import { McpDiscoveryServices } from './McpDiscoveryServices';
import { McpRegistrationDialog } from './McpRegistrationDialog';
import { McpRegistry, useMcpRegistry } from './McpRegistry';
import { PluginCatalogStatus, catalogStatus, catalogStatusLabel } from './PluginCatalogStatus';
import {
  belongsToPackage,
  cordisRowKey,
  pluginCatalogLabels,
  pluginDirectorySections
} from './pluginDirectory';
import {
  describeInstall,
  loadStandardInstall,
  preferredInstall,
  setPluginEnabled
} from './pluginEnablement';
import { CatalogEnableSwitch, PluginEnableSwitch } from './PluginEnableSwitch';
import { PluginHomeFavoriteButton } from './PluginHomeFavorite';
import { installPersonalPlugin } from './pluginInstallationActions';
import { PluginMark } from './PluginLibraryMark';
import './PluginLibraryPage.css';
import {
  catalogGroups,
  localText,
  packageAttribution,
  packageKeywords,
  packageProductTags,
  pluginCatalog,
  pluginLibrarySections,
  pluginName,
  suppliesCategory,
  type BuiltinOffer as Offer,
  type PluginPackage as Package
} from './pluginLibraryPresentation';
import { PluginLibraryRecord } from './PluginLibraryRecord';
import { PluginMarketActions } from './PluginMarketActions';
import { PluginMarketSource } from './PluginMarketSource';
import { PluginMemberManagement } from './PluginMemberManagement';
import { PublishedPluginResourceRecord } from './PublishedPluginResourceRecord';
import {
  canTogglePublishedResource,
  loadPublishedPluginResources,
  resourceStatus,
  setPublishedResourceEnabled,
  type PublishedPluginKind
} from './publishedPluginResources';
import {
  CreatedSkills,
  InstalledSkillRecord,
  InstalledSkillSection,
  RegisteredSkillLinks,
  installedSkillCanEnable,
  installedSkillRow,
  useSkillRegistry,
  type InstalledSkillRow
} from './SkillRegistry';
import { StandardPluginImportModal } from './StandardPluginImportModal';
import { usePluginUpdates } from './usePluginUpdates';

/** Agent statuses worth a catalog tag. Connection steps stay on the card. */
const agentStatusTags = [
  'not-installed',
  'local:available',
  'local:unsupported',
  'disabled',
  'registered'
] as const;

/** ACP and A2A tags match the protocol family, including qualified names such as "A2A · stdio". */
function agentMatchesProtocol(
  protocol: string | undefined,
  supported: readonly string[] | undefined,
  selected: string
) {
  const values = supported?.length ? supported : protocol ? [protocol] : [];
  return values.some(
    (value) => value === selected || value.split(/[^A-Za-z0-9]+/).includes(selected)
  );
}

/** Package discovery and installation share the same owner-scoped lifecycle for both formats. */
export function PluginLibraryPage({
  category,
  management = false
}: {
  category: CatalogCategory;
  management?: boolean;
}) {
  const labels = catalogCopy[category];
  const label = labels.name;
  const [connectorOpen, setConnectorOpen] = useState<
    'streamable-http' | 'stdio' | DiscoveredMcpService | null
  >(null);
  const language = useInterfaceLanguage();
  const { user } = useAuth();
  const client = useQueryClient();
  const updates = usePluginUpdates(category === 'plugins' && !management);
  const updateKeys = new Set(updates.data?.packageKeys);
  const go = useNavigate();
  const location = useLocation();
  const [urlParams, setParams] = useSearchParams();
  const [pendingFilters, setPendingFilters] = useState<{
    base: URLSearchParams;
    next: URLSearchParams;
  } | null>(null);
  // Apply consecutive filter edits together while the router commits the URL.
  const params = pendingFilters?.base === urlParams ? pendingFilters.next : urlParams;
  const requestedPackage = params.get('plugin');
  const connection = useCommunityConnection(!management && category !== 'mcp');
  const community = !requestedPackage && !management && params.get('view') === 'community';
  const frameworkOwner =
    category === 'skills' && user?.kind === 'local-owner' && !management
      ? `local-owner:${user.ownerId}`
      : undefined;
  const frameworkTargets = useSkillFrameworkTargets(frameworkOwner);
  const hasFrameworks =
    !!frameworkOwner && (frameworkTargets.isError || !!frameworkTargets.data?.length);
  const inventoryCategory = category === 'skills' || category === 'mcp' ? category : null;
  const view = params.get('view') ?? params.get('section');
  const connectedOnly = !management && category === 'mcp' && view === 'connected';
  const skillDirectory = category === 'skills' && !management;
  const skillRegistry = skillDirectory && (!view || view === 'registry');
  const frameworkBookmark = !!frameworkOwner && view === 'frameworks';
  const skillDiscovery =
    skillDirectory && (view === 'discover' || (frameworkBookmark && !params.has('origin')));
  const mcpDirectory = category === 'mcp' && !management;
  const mcpView = mcpDirectory && !requestedPackage ? view || 'registry' : null;
  const registry = mcpView === 'registry';
  const registryQuery = useMcpRegistry(category === 'mcp' && !requestedPackage);
  const browsing = !community && !registry && mcpView !== 'calls';
  const mcpServiceList = category === 'mcp' && browsing;
  const externalSelected =
    category === 'agents' &&
    !requestedPackage &&
    externalAgentProviderSchema.safeParse(params.get('external')).success;
  const loadAuthoredAgents =
    category === 'agents' &&
    !requestedPackage &&
    !!user?.id &&
    !user.unavailableFeatures?.includes('agentCatalog') &&
    hasPermission(user.roles, 'agent.manage');
  const authoredAgents = useQuery({
    queryKey: ['authored-agent-directory', authSubjectId(user), user?.tenantId, user?.id],
    enabled: loadAuthoredAgents,
    queryFn: async ({ signal }) => {
      const rows: Agent[] = [];
      let beforeId: string | undefined;
      for (;;) {
        const cursor = beforeId;
        const page: Agent[] = await apiGet('/api/v1/agents', {
          signal,
          query: { mine: 'true', beforeId: cursor }
        });
        if (cursor && page.some((agent) => agent.id >= cursor))
          throw new Error(copy('无法读取我创建的智能体'));
        rows.push(...page);
        if (page.length < 100) return rows;
        beforeId = page.at(-1)!.id;
      }
    },
    retry: false
  });
  const registrations = useProtocolAgents(category === 'agents');
  const externalDirectory = useExternalAgentDirectory(category === 'agents', externalSelected);
  const frameworkOrigin = frameworkBookmark ? params.get('origin') : null;
  const [importing, setImporting] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [source, setSource] = useState(false);
  const key = ['plugin-installations', authSubjectId(user), user?.tenantId];
  const skillList =
    category === 'skills' && (!requestedPackage || requestedPackage.startsWith('skill:'));
  const query = useQuery({
    queryKey: [...key, inventoryCategory, skillList],
    retry: false,
    queryFn: async ({ signal }) => {
      const [packages, installations, capabilities] = await Promise.all([
        apiGet<{ packages: Package[]; builtins?: Offer[]; platformPlugins?: Offer[] }>(
          '/api/v1/standard-plugins/packages',
          {
            signal
          }
        ),
        skillList
          ? []
          : apiGet<CatalogInstall[]>('/api/v1/standard-plugins/installations', {
              signal,
              ...(inventoryCategory ? { query: { inventory: inventoryCategory } } : {})
            }),
        apiGet<{ import: boolean; catalog: boolean }>('/api/v1/standard-plugins/capabilities', {
          signal
        }).catch((cause: unknown) => {
          if (cause instanceof ApiError && cause.status === 403)
            return { import: false, catalog: true };
          throw cause;
        })
      ]);
      return {
        packages: packages.packages,
        offers: [...(packages.platformPlugins ?? []), ...(packages.builtins ?? [])],
        capabilities,
        installations: installations.filter(
          (row) => row.installation.observedState !== 'tombstoned'
        )
      };
    }
  });
  const panel = params.get('panel');
  const memberPanel =
    category === 'plugins' &&
    (panel === 'mcp' ||
      panel === 'skill' ||
      panel === 'sharing' ||
      panel === 'agent' ||
      panel === 'workflow')
      ? panel
      : null;
  const selected =
    category === 'plugins'
      ? catalogPackageSelection(
          requestedPackage,
          memberPanel,
          params.get('installation'),
          query.data?.installations ?? []
        )
      : requestedPackage;
  const resourceKinds: PublishedPluginKind[] =
    category === 'agents'
      ? ['agent']
      : category === 'skills'
        ? ['skill']
        : category === 'plugins'
          ? requestedPackage?.startsWith('resource:')
            ? ['skill', 'agent']
            : ['skill']
          : [];
  const resourceScope = [
    'published-plugin-resources',
    authSubjectId(user) ?? '',
    user?.tenantId ?? ''
  ];
  const installedSkillsQuery = useInstalledSkillCatalog(category === 'skills');
  const installedSkills =
    category === 'skills' && user
      ? (installedSkillsQuery.data?.data
          .filter(
            ({ source }) =>
              source.kind !== 'standard' ||
              source.framework ||
              isLocalSkillPackage(source.packageKey)
          )
          .map((entry) => installedSkillRow(entry, language)) ?? [])
      : [];
  const completeSkillCatalog =
    installedSkillsQuery.isSuccess && !installedSkillsQuery.data.unavailable.length;
  const resources = useQuery({
    queryKey: [...resourceScope, category, skillList, ...resourceKinds],
    enabled: !!user && resourceKinds.length > 0,
    retry: false,
    queryFn: ({ signal }) => loadPublishedPluginResources(resourceKinds, signal, !skillList)
  });
  const base = management ? `/settings/capabilities/${category}` : `/market/${category}`;
  const href = (
    plugin: string | null,
    settings = management,
    tab: string | null = plugin && plugin === selected ? params.get('tab') : null,
    digest = plugin && plugin === selected ? params.get('digest') : null
  ) =>
    capabilityHref(
      params,
      {
        plugin,
        tab,
        digest,
        external: null,
        ...(params.get('panel') === 'settings' || memberPanel ? { panel: null } : {}),
        ...(plugin && plugin === selected
          ? {}
          : { installation: null, member: null, service: null, packageId: null })
      },
      settings ? `/settings/capabilities/${category}` : `/market/${category}`
    );
  const change = (values: Record<string, string | null>, replace = false) => {
    const next = new URLSearchParams(capabilityHref(params, values, '').slice(1));
    setPendingFilters({ base: urlParams, next });
    setParams(next, { replace, state: location.state });
  };
  const navigate = (packageKey?: string) =>
    go(href(packageKey ?? null, false), { state: location.state });
  const operate = async (run: () => Promise<void>, pkg?: Package) => {
    if (busy) return;
    setBusy(true);
    setError('');
    try {
      await run();
      await client.invalidateQueries({ queryKey: key });
      if (pkg)
        await client.invalidateQueries({
          queryKey: [
            'standard-plugin-management',
            authSubjectId(user),
            user?.tenantId,
            pkg.packageKey
          ]
        });
      await client.invalidateQueries({ queryKey: installedSkillCatalogKey });
      await client.invalidateQueries({ queryKey: ['linkee-community'] });
    } catch (cause) {
      const failures = pkg?.servicePanel?.failures;
      setError(
        standardPluginActionFailure(cause, (reason) =>
          failures && Object.hasOwn(failures, reason)
            ? localText(failures[reason], language)
            : undefined
        )
      );
      // A server failure can follow a successful package installation.
      if (catalogRefreshKeys(pkg).length || pkg?.servicePanel)
        await client.invalidateQueries({ queryKey: key });
    } finally {
      if (pkg?.hostKey === 'permission-control')
        await Promise.all([
          refreshUIPlugins(client),
          client.invalidateQueries({ queryKey: queryKeys.sessionPluginCatalog.current })
        ]);
      for (const queryKey of catalogRefreshKeys(pkg)) await client.invalidateQueries({ queryKey });
      if (pkg?.servicePanel)
        await client.invalidateQueries({ queryKey: ['managed-plugin-service', pkg.builtin] });
      setBusy(false);
    }
  };
  const install = async (pkg: Package, endpoint?: string) => {
    if (!user) return;
    if (pkg.builtin)
      await apiCommand(
        `/api/v1/standard-plugins/builtins/${encodeURIComponent(pkg.builtin)}/install`,
        {
          idempotencyKey: createClientIdempotencyKey('plugin-install'),
          ...(endpoint ? { endpoint } : {})
        }
      );
    else await installPersonalPlugin(pkg.packageId);
    if (!management)
      go(
        capabilityHref(
          params,
          { plugin: pkg.packageKey },
          suppliesCategory(pkg, category) ? base : '/market/plugins'
        ),
        { state: context(pkg.packageKey) }
      );
  };
  const installPackage = (pkg: Package, endpoint?: string) =>
    operate(() => install(pkg, endpoint), pkg);
  const toggleInstalledSkill = (row: InstalledSkillRow, enabled: boolean) => {
    if (!row.installation || !installedSkillCanEnable(row)) return;
    const installationId = row.installation;
    void operate(async () => {
      if (row.plugin.startsWith('resource:')) {
        const known = resources.data?.installations.find((item) => item.id === installationId);
        const current =
          known && canTogglePublishedResource(known)
            ? known
            : (await pluginResourcesApi.installation(installationId)).installation;
        await setPublishedResourceEnabled(current, enabled);
        await client.invalidateQueries({ queryKey: resourceScope });
        return;
      }
      const known = query.data?.installations.find(
        (item) => item.installation.id === installationId
      );
      const current = known ?? (await loadStandardInstall(installationId));
      if (!current) throw new Error(copy('找不到此安装，请刷新后重试。'));
      await setPluginEnabled(describeInstall(current, current.revision.hostRequirement), enabled);
    });
  };
  const installationControl = (id: string | null) => {
    if (!id) return undefined;
    const row = query.data?.installations.find((item) => item.installation.id === id);
    return row ? describeInstall(row, row.revision.hostRequirement) : undefined;
  };
  const enableInventory = (
    row: { installationId: string | null; pkg: Package },
    enabled: boolean
  ) => {
    const control = installationControl(row.installationId);
    if (control) void operate(() => setPluginEnabled(control, enabled), row.pkg);
  };
  const hiddenPackages = catalogHiddenPackages(query.data?.installations ?? []);
  const standardPackages = pluginCatalog(query.data?.packages ?? [], query.data?.offers ?? []);
  const packages = [...standardPackages, ...(resources.data?.packages ?? [])].filter(
    (pkg) =>
      suppliesCategory(pkg, category) &&
      (category !== 'plugins' || !hiddenPackages.includes(pkg.packageKey))
  );
  const catalog =
    category === 'plugins'
      ? packages.filter(
          (pkg) =>
            !pkg.externalAgentProvider &&
            pkg.resource?.item.kind !== 'agent' &&
            !isLocalSkillPackage(pkg.packageKey) &&
            !query.data?.installations.some(
              (row) => row.standaloneMcp && row.revision.packageKey === pkg.packageKey
            )
        )
      : category === 'agents'
        ? packages.filter((pkg) => pkg.resource?.item.kind === 'agent')
        : packages;
  const inventory = inventoryCategory
    ? pluginInventory(
        inventoryCategory,
        query.data?.packages ?? [],
        query.data?.installations ?? [],
        language
      )
    : [];
  // Outbound sharing grants are configured access, not evidence of a connected server.
  const localMcp = registryQuery.data?.local;
  const exportedConnections = new Set(
    localMcp?.sources
      ?.filter((source) => localMcp.pluginClientNames?.[source.framework]?.includes(source.name))
      .map((source) => source.installationId)
  );
  const standaloneInventory = inventory.filter(
    (row) =>
      row.standaloneSkill ||
      (row.standaloneMcp && !exportedConnections.has(row.installationId ?? undefined))
  );
  const connected = standaloneInventory.filter((row) => row.state === 'connected');
  const releaseMembers = (pkg: Package) =>
    inventoryCategory
      ? capabilityMembers(inventoryCategory, pkg, language).map(
          (offer) =>
            inventory.find(
              (row) => row.pkg.packageId === pkg.packageId && row.member?.key === offer.member?.key
            ) ?? offer
        )
      : [];

  const selectedDigest = params.get('digest');
  const selectedInstall =
    memberPanel && params.get('installation')
      ? query.data?.installations.find(
          (row) =>
            row.installation.id === params.get('installation') &&
            row.revision.packageKey === selected
        )
      : undefined;
  const requestedRelease = params.get('packageId');
  const lookupDigest = selectedDigest ?? selectedInstall?.revision.digest;
  const selectedPackage =
    lookupDigest || requestedRelease
      ? [
          ...packages,
          ...(query.data?.packages ?? []),
          ...(query.data?.installations.map((row) => row.revision) ?? [])
        ].find(
          (pkg) =>
            pkg.packageKey === selected &&
            (!lookupDigest || pkg.digest === lookupDigest) &&
            (!requestedRelease || pkg.packageId === requestedRelease)
        )
      : packages.find((pkg) => pkg.packageKey === selected);
  const legacyMembers =
    selectedPackage && !selectedPackage.resource ? releaseMembers(selectedPackage) : [];
  const inventoryHref = (row: InventoryRow) =>
    row.standaloneMcp && row.installationId && row.member
      ? registeredMcpHref(row.installationId, row.member.key)
      : capabilityHref(
          params,
          {
            plugin: row.pkg.packageKey,
            installation: row.installationId,
            digest: row.pkg.digest,
            member: row.member?.key ?? null,
            service: row.member ? null : 'shared',
            external: null,
            tab: null
          },
          base
        );
  const memberSelected =
    !!inventoryCategory &&
    !!selected &&
    !selected.startsWith('resource:') &&
    (params.has('installation') || params.has('member') || params.has('service'));
  const pinned = memberSelected
    ? (params.has('installation') ? inventory : legacyMembers).find(
        (row) =>
          (!params.has('installation') || row.installationId === params.get('installation')) &&
          (!selectedDigest || selectedDigest === row.pkg.digest) &&
          (!requestedRelease || requestedRelease === row.pkg.packageId) &&
          row.pkg.packageKey === selected &&
          (row.member?.key ?? null) === params.get('member')
      )
    : legacyMembers.length === 1
      ? legacyMembers[0]
      : undefined;
  const detail = memberSelected ? pinned?.pkg : selectedPackage;
  const resourceInstalls = (pkg: Package) =>
    resources.data?.installations.filter((row) => row.itemId === pkg.resource?.item.id) ?? [];
  const installs = (pkg: Package) =>
    pkg.platformState
      ? []
      : skillList
        ? installedSkills
            .filter((row) => row.plugin === pkg.packageKey && row.installation)
            .map((row) => ({
              installation: { id: row.installation!, observedState: row.state },
              revision: pkg
            }))
        : pkg.resource
          ? resourceInstalls(pkg).map((row) => ({
              installation: { id: row.id, observedState: resourceStatus(row) },
              revision: pkg
            }))
          : (query.data?.installations.filter(
              (row) => row.revision.packageKey === pkg.packageKey
            ) ?? []);
  const installed = catalog.filter(
    (pkg) => (!inventoryCategory || pkg.resource) && (pkg.platformState || installs(pkg).length)
  );
  const search = params.get('q') ?? params.get('search') ?? '';
  const skillRecords = useSkillRegistry(
    skillRegistry && !selected && !!user,
    JSON.stringify(resourceScope),
    frameworkOwner,
    search
  );
  const installedOnly = management || !!frameworkOrigin || view === 'installed';
  const isPluginDirectory = category === 'plugins';
  const pluginSettings =
    isPluginDirectory && !!requestedPackage && params.get('panel') === 'settings';
  const status = browsing ? (params.get('status') ?? '') : '';
  const showModuleDetails = isPluginDirectory && !management && !community;
  const searchModules =
    showModuleDetails &&
    !installedOnly &&
    !selected &&
    (!!search.trim() || status.startsWith('cordis-'));
  const readCordis = showModuleDetails && (!!selected || searchModules);
  const cordisQuery = useQuery({
    queryKey: ['cordis-inventory', authSubjectId(user), user?.tenantId],
    enabled: !!user && readCordis,
    queryFn: ({ signal }) =>
      apiGet<{ items: CordisInventoryEntry[] }>('/api/v1/standard-plugins/cordis', { signal }),
    retry: false
  });
  const cordisEntries = readCordis ? (cordisQuery.data?.items ?? []) : [];
  const cordisDetail = cordisEntries.find(
    (row) =>
      cordisRowKey(row) === selected ||
      (row.implementationKey && 'cordis:' + row.implementationKey === selected)
  );
  const requestedGroup = params.get('group');
  const group =
    !isPluginDirectory || !requestedGroup
      ? requestedGroup
      : Object.hasOwn(pluginCatalogLabels, requestedGroup)
        ? requestedGroup
        : null;
  const catalogReady = Boolean(query.data || resources.data);
  const external = category === 'agents' ? externalDirectory.records : undefined;
  const localCandidates = external?.filter((agent) => !installedOnly || agent.installed);
  const selectedProtocol = group?.startsWith('protocol:') ? group.slice('protocol:'.length) : null;
  const showLocal =
    browsing && category === 'agents' && (!group || group === 'local' || !!selectedProtocol);
  const localRows = showLocal
    ? localCandidates?.filter(
        (agent) =>
          (!status || externalDirectory.statusOf(agent) === status) &&
          (!selectedProtocol ||
            agentMatchesProtocol(
              agent.connectionProtocol,
              agent.supportedProtocols,
              selectedProtocol
            )) &&
          matchesExternalAgent(agent, search)
      )
    : undefined;
  const installedLocal = external?.filter((agent) => agent.installed) ?? [];
  const registered = category === 'agents' ? (registrations.query.data ?? []) : [];
  const ownedAgents = loadAuthoredAgents
    ? (authoredAgents.data ?? [])
        .filter((row) => row.createdBy === user.id)
        .map((row) => assetDisplayView(row, language))
    : [];
  const authoredRows =
    browsing && (!installedOnly || management) && !status && (!group || group === 'created')
      ? ownedAgents.filter((row) =>
          [row.name, row.description].some((text) =>
            text?.toLocaleLowerCase().includes(search.trim().toLocaleLowerCase())
          )
        )
      : [];
  const registeredRows =
    browsing && (!status || status === 'registered') && (!group || !!selectedProtocol)
      ? registered.filter(
          (agent) =>
            (!selectedProtocol ||
              agentMatchesProtocol(agent.protocol, undefined, selectedProtocol)) &&
            [agent.name, agent.protocol]
              .join(' ')
              .toLocaleLowerCase()
              .includes(search.trim().toLocaleLowerCase())
        )
      : [];
  const installedCount =
    category === 'skills'
      ? installedSkills.length
      : installed.length + installedLocal.length + standaloneInventory.length + registered.length;
  const showInstalledSkills = category === 'skills' && !!user && (skillRegistry || installedOnly);
  const sourceTerm = search.trim().toLocaleLowerCase();
  const installedSkillRows = showInstalledSkills
    ? installedSkills.filter(
        (row) =>
          (!frameworkOrigin || row.packageId === frameworkOrigin) &&
          (!group || group === row.group) &&
          (!status || row.state === status) &&
          [
            row.name,
            row.description,
            row.source,
            row.slug,
            row.remoteAssetId,
            row.plugin,
            ...row.versions.map((v) => v.label)
          ].some((value) => value.toLocaleLowerCase().includes(sourceTerm))
      )
    : [];
  const selectedSource = selected?.startsWith('skill:')
    ? installedSkills.find((row) => row.plugin === selected)
    : undefined;
  const installedSkillHref = (row: InstalledSkillRow) =>
    capabilityHref(
      params,
      {
        plugin: row.plugin,
        installation: row.installation,
        member: row.member,
        packageId: row.packageId,
        tab: null,
        external: null,
        service: null
      },
      base
    );
  const inventoryCandidates = connectedOnly
    ? connected
    : category === 'mcp' || (installedOnly && !showInstalledSkills)
      ? standaloneInventory
      : skillRegistry
        ? catalog
            .filter(
              (pkg) =>
                isLocalSkillPackage(pkg.packageKey) &&
                !installedSkills.some((row) => row.packageId === pkg.packageId)
            )
            .flatMap((pkg) => capabilityMembers('skills', pkg, language))
        : [];
  const matchesGroup = (key: string) => !group || group === key;
  const showCreatedSkills = skillRegistry && !!user && matchesGroup('created');
  const showLinkedSkills = skillRegistry && hasFrameworks && matchesGroup('linked');
  const originPackage =
    frameworkOrigin && packages.find((pkg) => pkg.packageId === frameworkOrigin);
  const independentOrigin =
    originPackage &&
    (isLocalSkillPackage(originPackage.packageKey) ||
      installedSkills.some((row) => row.packageId === frameworkOrigin));
  const showFrameworkSkills =
    hasFrameworks && (independentOrigin || (skillDiscovery && matchesGroup('frameworks')));
  const showMcpClients = mcpView === 'discover' && matchesGroup('frameworks');
  const inventoryRows = inventoryCandidates.filter(
    (row) =>
      (matchesGroup('external-skills') ||
        (mcpDirectory && group === (row.member ? 'client' : 'server'))) &&
      (!status || status === row.state) &&
      inventoryMatches(row, search)
  );
  const candidates = connectedOnly
    ? []
    : showInstalledSkills
      ? []
      : installedOnly || skillRegistry
        ? installed
        : category === 'skills'
          ? catalog.filter((pkg) => pkg.resource && resources.data?.listedIds.has(pkg.packageId))
          : category === 'mcp'
            ? []
            : catalog;
  const packageStatus = (pkg: Package) => catalogStatus(installs(pkg), pkg);
  const directory = isPluginDirectory
    ? pluginDirectorySections(
        candidates,
        searchModules ? cordisEntries : [],
        language,
        group,
        search,
        status,
        packageStatus
      )
    : null;
  const { filters, sections: groupedSections } =
    directory ?? pluginLibrarySections(candidates, category, language, group, search);
  const sections =
    !directory && status
      ? groupedSections
          .map((section) => ({
            ...section,
            rows: section.rows.filter((row) => packageStatus(row.pkg) === status)
          }))
          .filter((section) => section.rows.length > 0)
      : groupedSections;
  const cordisProduct = cordisDetail && catalog.find((pkg) => belongsToPackage(cordisDetail, pkg));
  const moduleFromProduct =
    !!cordisProduct && location.state?.fromPluginDigest === cordisProduct.digest;
  const cordisProductHref =
    href(cordisProduct?.packageKey ?? null, false, null, cordisProduct?.digest ?? null) +
    (moduleFromProduct ? '#runtime-modules' : '');
  const cordisRoot = cordisDetail?.rootKey
    ? cordisEntries.find((row) => row.key === cordisDetail.rootKey)
    : undefined;
  const moduleFromRoot = !!cordisRoot && location.state?.fromCordisRoot === cordisRoot.key;
  const cordisChildren = cordisDetail
    ? cordisEntries.filter((row) => row.rootKey === cordisDetail.key)
    : [];
  const detailModules =
    detail && readCordis ? cordisEntries.filter((row) => belongsToPackage(row, detail)) : [];
  const selectionQuery = selected?.startsWith('cordis:')
    ? cordisQuery
    : category === 'skills' && selected?.startsWith('skill:')
      ? installedSkillsQuery
      : selected?.startsWith('resource:')
        ? resources
        : query;
  const resultCount =
    installedSkillRows.length +
    inventoryRows.length +
    sections.reduce((sum, section) => sum + section.rows.length, 0) +
    (localRows?.length ?? 0) +
    registeredRows.length +
    authoredRows.length;
  const states = [
    ...new Set([
      ...(showInstalledSkills ? installedSkills.map((row) => row.state) : []),
      ...inventoryCandidates.map((row) => row.state),
      ...(directory?.states ?? candidates.map(packageStatus)),
      ...(registered.length ? ['registered'] : []),
      ...(localCandidates?.map(externalDirectory.statusOf) ?? [])
    ])
  ];
  const groupLabels: Record<string, string> = isPluginDirectory
    ? pluginCatalogLabels
    : {
        ...catalogGroups,
        local: '本机外部智能体',
        'external-skills': '从外部安装的技能',
        'installed-members': category === 'mcp' ? 'MCP 服务' : '从外部安装的技能',
        other: category === 'skills' ? '技能市场' : '其他',
        created: category === 'agents' ? '我创建的智能体' : 'KeeCo 创建的技能',
        linked: '已链接到外部智能体',
        frameworks: category === 'mcp' ? '本机客户端' : '从外部智能体发现',
        client: '外部服务',
        server: '对外服务'
      };
  const groupLabel = (value: string) =>
    value.startsWith('protocol:')
      ? value.slice('protocol:'.length)
      : (groupLabels[value] ?? '分类');
  const filterKeys = new Set<string>();
  for (const agent of registered) filterKeys.add('protocol:' + agent.protocol);
  if (localCandidates?.length) {
    filterKeys.add('local');
    if (!management)
      for (const agent of localCandidates)
        for (const protocol of agent.supportedProtocols ??
          (agent.connectionProtocol ? [agent.connectionProtocol] : []))
          filterKeys.add('protocol:' + protocol);
  }
  if (ownedAgents.length && (!installedOnly || management)) filterKeys.add('created');
  if (skillRegistry && skillRecords.created.data?.length) filterKeys.add('created');
  if (
    skillRegistry &&
    hasFrameworks &&
    skillRecords.links.data?.some(
      (link) => !link.packageKey || isLocalSkillPackage(link.packageKey)
    )
  )
    filterKeys.add('linked');
  if ((skillDiscovery && hasFrameworks) || (mcpView === 'discover' && registryQuery.data?.local))
    filterKeys.add('frameworks');
  if (mcpDirectory) {
    for (const row of inventoryCandidates) filterKeys.add(row.member ? 'client' : 'server');
  } else if (inventoryCandidates.length) filterKeys.add('external-skills');
  if (showInstalledSkills) for (const row of installedSkills) filterKeys.add(row.group);
  for (const [key] of filters) filterKeys.add(key);
  if (isPluginDirectory && group) filterKeys.add(group);
  const categoryOptions = [...filterKeys].map((value) => ({
    value,
    label: copy(groupLabel(value))
  }));
  const allCategories = { value: '', label: copy(isPluginDirectory ? '全部分区' : '全部分类') };
  const renderCategoryBar = (options: { value: string; label: string }[], actions?: ReactNode) =>
    options.length || group || actions ? (
      <ListToolbar divided className="plugin-catalog-tag-bar" actions={actions}>
        <MarketplaceTagFilter
          ariaLabel={copy(isPluginDirectory ? '插件分区' : '分类')}
          value={group ?? ''}
          options={[allCategories, ...options]}
          onChange={(value) =>
            change({
              group: value || null,
              ...((skillDiscovery || mcpView === 'discover') && value === 'frameworks'
                ? { status: null }
                : {})
            })
          }
        />
      </ListToolbar>
    ) : null;
  if (status && !states.includes(status)) states.push(status);
  const clearFilters = () => change({ group: null, q: null, search: null, status: null });
  const state = location.state as { pluginFocus?: string; pluginScroll?: number } | null;
  const list = useRef<HTMLDivElement>(null);
  const focus = useRef<string | null>(null);
  useLayoutEffect(() => {
    if (selected || externalSelected || !state?.pluginFocus || focus.current === location.key)
      return;
    const row = [
      ...(list.current?.querySelectorAll<HTMLAnchorElement>('[data-plugin-key]') ?? [])
    ].find((a) => a.dataset.pluginKey === state.pluginFocus);
    if (!row) return;
    focus.current = location.key;
    const scroller = list.current?.closest('.capabilities-content');
    if (scroller) scroller.scrollTop = state.pluginScroll ?? 0;
    row.focus({ preventScroll: true });
  }, [
    selected,
    externalSelected,
    external,
    query.data,
    resources.data,
    installedSkillsQuery.data,
    registryQuery.data,
    cordisQuery.data,
    state,
    location.key
  ]);
  const context = (key: string) => ({
    pluginFocus: key,
    pluginScroll: list.current?.closest('.capabilities-content')?.scrollTop ?? 0
  });
  const manage = (pkg: Package) => {
    const focus = selected ? state : context(pkg.packageKey);
    if (isPluginDirectory && !management)
      go('/settings/capabilities/plugins', {
        state: { ...focus, catalog: location.pathname + location.search }
      });
    else go(href(pkg.packageKey, true), { state: focus });
  };
  if (isPluginDirectory && requestedGroup && !group)
    return (
      <Navigate
        replace
        state={state}
        to={capabilityHref(
          params,
          { group: requestedGroup === 'klein-app' ? 'klein' : null },
          base
        )}
      />
    );
  if (originPackage && !independentOrigin && completeSkillCatalog)
    return (
      <Navigate
        replace
        to={capabilityHref(
          new URLSearchParams(),
          { plugin: originPackage.packageKey, digest: originPackage.digest },
          '/market/plugins'
        )}
      />
    );
  if (isPluginDirectory && requestedPackage === 'keeco-command-permission')
    return (
      <Navigate
        replace
        state={state}
        to={capabilityHref(
          params,
          {
            plugin: '@keeco/plugins/permission-control',
            digest: null,
            installation: null,
            packageId: null
          },
          base
        )}
      />
    );
  // Honor old category bookmarks without rendering another copy of a plugin member.
  if (category === 'agents' && selected && !selected.startsWith('resource:')) {
    return (
      <Navigate
        replace
        state={state}
        to={capabilityHref(
          params,
          {
            panel: params.has('member') || params.has('installation') ? 'agent' : null
          },
          '/market/plugins'
        )}
      />
    );
  }
  if (isPluginDirectory && detail?.resource?.item.kind === 'agent')
    return (
      <Navigate
        replace
        state={state}
        to={capabilityHref(params, { panel: null }, '/market/agents')}
      />
    );
  if (isPluginDirectory && detail?.externalAgentProvider)
    return (
      <Navigate
        replace
        state={state}
        to={capabilityHref(
          params,
          {
            plugin: null,
            panel: null,
            digest: null,
            installation: null,
            packageId: null,
            member: null,
            service: null,
            tab: null,
            external: detail.externalAgentProvider
          },
          pluginSettings ? '/settings/capabilities/agents' : '/market/agents'
        )}
      />
    );
  if (isPluginDirectory && detail && !memberPanel) {
    const standaloneMcp = installs(detail).find(
      (row) => 'standaloneMcp' in row && row.standaloneMcp && row.revision.digest === detail.digest
    );
    const component = standaloneMcp && detail.components.find((c) => c.kind === 'mcp-server');
    if (standaloneMcp && component)
      return (
        <Navigate replace to={registeredMcpHref(standaloneMcp.installation.id, component.id)} />
      );
    if (isLocalSkillPackage(detail.packageKey))
      return (
        <Navigate
          replace
          to={capabilityHref(
            new URLSearchParams(),
            { plugin: detail.packageKey, digest: detail.digest },
            '/market/skills'
          )}
        />
      );
  }
  if (
    inventoryCategory === 'mcp' &&
    pinned?.standaloneMcp &&
    pinned.installationId &&
    pinned.member
  )
    return <Navigate replace to={registeredMcpHref(pinned.installationId, pinned.member.key)} />;
  if (
    inventoryCategory &&
    detail &&
    !detail.resource &&
    !isLocalSkillPackage(detail.packageKey) &&
    !pinned?.standaloneSkill &&
    !pinned?.standaloneMcp
  ) {
    const to = pinned
      ? pluginMemberHref(
          detail.packageKey,
          inventoryCategory === 'skills' ? 'skill' : pinned.member ? 'mcp' : 'sharing',
          {
            installation: pinned.installationId,
            member: pinned.member?.key,
            digest: detail.digest
          }
        )
      : capabilityHref(
          new URLSearchParams(),
          { plugin: detail.packageKey, digest: detail.digest },
          '/market/plugins'
        );
    return <Navigate replace to={to} />;
  }
  if (selected && params.get('tab') === 'permissions')
    return (
      <Navigate
        replace
        to={
          isPluginDirectory
            ? capabilityHref(params, { tab: null, panel: null }, base)
            : href(selected, true, null)
        }
        state={state}
      />
    );
  const oldPanel = registry ? params.get('panel') : null;
  if (oldPanel === 'frameworks' || oldPanel === 'calls') {
    return (
      <Navigate
        replace
        state={state}
        to={capabilityHref(
          params,
          {
            view: oldPanel === 'frameworks' ? 'discover' : 'calls',
            section: null,
            panel: null,
            panelQuery: null,
            q: params.get('panelQuery'),
            search: null
          },
          base
        )}
      />
    );
  }
  const agentPackage =
    management && externalSelected
      ? standardPackages.find((pkg) => pkg.externalAgentProvider === params.get('external'))
      : undefined;
  const agentInstall =
    agentPackage &&
    preferredInstall(
      query.data?.installations.filter(
        (row) =>
          row.revision.packageKey === agentPackage.packageKey &&
          row.revision.digest === agentPackage.digest
      ) ?? []
    );
  const externalAgents =
    (showLocal || externalSelected) && !selected ? (
      <ExternalAgentsCatalog
        directory={externalDirectory}
        agents={localRows}
        context={context}
        management={management}
        hostControl={
          agentPackage &&
          agentInstall && (
            <PluginEnableSwitch
              row={describeInstall(agentInstall, agentPackage.hostRequirement)}
              name={copy('宿主插件')}
              busy={busy}
              onChange={(enabled) =>
                void operate(async () => {
                  await setPluginEnabled(
                    describeInstall(agentInstall, agentPackage.hostRequirement),
                    enabled
                  );
                  window.dispatchEvent(new Event('keeco:external-agents-changed'));
                }, agentPackage)
              }
            />
          )
        }
      />
    ) : null;
  const statusChoices = states.map((value) => ({
    value,
    label:
      value === 'registered'
        ? copy('已接入')
        : value.startsWith('local:')
          ? localAgentStatusLabel(value)
          : catalogStatusLabel(value)
  }));
  const statusSelectOptions = [{ value: '', label: copy('全部状态') }, ...statusChoices];
  const pluginStatusOptions = ['active', 'installed_disabled', 'not-installed', 'failed'].map(
    (value) => ({ value, label: catalogStatusLabel(value) })
  );
  const skillStatusOptions = ['active', 'installed_disabled', 'not-installed', 'failed'].map(
    (value) => ({ value, label: catalogStatusLabel(value) })
  );
  const agentStatusOptions = agentStatusTags.map((value) => ({
    value,
    label:
      value === 'registered'
        ? copy('已接入')
        : value.startsWith('local:')
          ? localAgentStatusLabel(value)
          : catalogStatusLabel(value)
  }));
  const statusFilter = (
    <Select
      aria-label={copy(isPluginDirectory ? '插件状态' : '安装状态')}
      value={status}
      options={statusSelectOptions}
      onChange={(value) => change({ status: value || null })}
    />
  );
  const searchLabel =
    mcpView === 'calls'
      ? copy('搜索调用记录')
      : registry
        ? copy('搜索服务名称或地址')
        : copy('搜索{{v0}}', { v0: copy(label) });
  const searchField = (
    <div className="application-search">
      <UnifiedSearchInput
        aria-label={searchLabel}
        value={search}
        onChange={(q) => change({ q, search: null }, true)}
        placeholder={searchLabel}
      />
    </div>
  );
  const viewHref = (view: string | null) =>
    capabilityHref(
      params,
      {
        view,
        section: null,
        group: null,
        status: null,
        ...(skillDirectory ? { origin: null } : {}),
        ...(mcpDirectory ? { panel: null, panelQuery: null } : {})
      },
      base
    );
  const pluginScopeOptions = [
    { value: '', label: copy('全部') },
    { value: 'installed', label: copy('已安装') },
    ...(['linkee', 'builtin', 'apps', 'commands', 'klein'] as const).map((value) => ({
      value,
      label: copy(pluginCatalogLabels[value])
    })),
    { value: 'community', label: copy('灵玑社区') }
  ];
  const pluginScope = community
    ? 'community'
    : installedOnly
      ? 'installed'
      : (pluginScopeOptions.find((option) => option.value === group)?.value ?? '');
  const agentScope = community
    ? 'community'
    : installedOnly
      ? 'installed'
      : group === 'local' ||
          group === 'created' ||
          group === 'protocol:ACP' ||
          group === 'protocol:A2A'
        ? group
        : '';
  const agentScopeOptions = [
    { value: '', label: copy('全部') },
    { value: 'installed', label: copy('已安装') },
    { value: 'local', label: copy('本机') },
    { value: 'created', label: copy('我创建的') },
    { value: 'protocol:ACP', label: 'ACP' },
    { value: 'protocol:A2A', label: 'A2A' }
  ];
  const openAgentScope = (value: string) => {
    if (value === 'installed') {
      go(viewHref(value));
      return;
    }
    change({
      view: null,
      section: null,
      group: value || null,
      ...(value ? {} : { status: null })
    });
  };
  const skillGroups = ['created', 'linked', 'external-skills', 'other'] as const;
  const skillScope = community
    ? 'community'
    : installedOnly
      ? 'installed'
      : skillDiscovery
        ? 'discover'
        : skillGroups.includes(group as (typeof skillGroups)[number])
          ? group!
          : '';
  const skillScopeOptions = [
    { value: '', label: copy('全部') },
    { value: 'discover', label: copy('发现技能') },
    { value: 'installed', label: copy('已安装') },
    { value: 'created', label: copy('我创建的') },
    { value: 'linked', label: copy('已链接') },
    { value: 'external-skills', label: copy('外部安装') },
    { value: 'other', label: copy('技能市场') },
    { value: 'community', label: copy(hubNames.skills) }
  ];
  const openSkillScope = (value: string) => {
    if (value === 'installed' || value === 'discover' || value === 'community') {
      go(viewHref(value));
      return;
    }
    change({
      view: null,
      section: null,
      origin: null,
      group: value || null,
      ...(value ? {} : { status: null })
    });
  };
  const mcpRoles = ['server', 'server-and-client', 'client', 'sources'] as const;
  const mcpDirection = group === 'in' || group === 'out' ? group : '';
  const mcpScope = mcpDirection
    ? 'calls'
    : mcpView === 'discover'
      ? 'discover'
      : mcpView === 'connected' || mcpView === 'calls'
        ? mcpView
        : mcpRoles.includes(group as (typeof mcpRoles)[number])
          ? group!
          : '';
  const mcpScopeOptions = [
    { value: '', label: copy('全部') },
    { value: 'discover', label: copy('发现 MCP') },
    { value: 'connected', label: copy('已连接') },
    { value: 'calls', label: copy('最近调用来源') },
    { value: 'server', label: copy('对外服务') },
    { value: 'server-and-client', label: copy('内嵌服务') },
    { value: 'client', label: copy('外部服务') },
    { value: 'sources', label: copy('客户端配置来源') }
  ];
  const mcpDirectionOptions = [
    { value: 'in', label: copy('入站') },
    { value: 'out', label: copy('出站') }
  ];
  const openMcpScope = (value: string) => {
    if (value === 'discover' || value === 'connected' || value === 'calls') {
      go(viewHref(value));
      return;
    }
    change({
      view: null,
      section: null,
      group: value || null,
      status: null,
      panel: null,
      panelQuery: null
    });
  };
  const openMcpDirection = (value: string) => {
    change({
      view: 'calls',
      section: null,
      group: value && value !== mcpDirection ? value : null,
      status: null,
      panel: null,
      panelQuery: null
    });
  };
  const openPluginScope = (value: string) => {
    if (value === 'installed' || value === 'community') {
      go(viewHref(value));
      return;
    }
    change({
      view: null,
      section: null,
      group: value || null,
      ...(value ? {} : { status: null })
    });
  };
  const CatalogHeader = management ? PageHeader : CapabilityCatalogHeader;
  const page = externalSelected ? (
    <ProPageContainer title={false} className="application-store plugin-library-page">
      {error && (
        <StatusNotice as="p" tone="error" role="alert">
          {error}
        </StatusNotice>
      )}
      {externalAgents}
    </ProPageContainer>
  ) : (
    <ProPageContainer
      className={
        'application-store plugin-library-page plugin-catalog-surface' +
        (management ? ' capability-settings' : '')
      }
      title={false}
      breadcrumbRender={false}
    >
      {error && (
        <StatusNotice as="p" tone="error" role="alert">
          {error}
        </StatusNotice>
      )}
      {browsing &&
        !selected &&
        (query.isPending ||
          (resources.isLoading && !catalog.length) ||
          (showInstalledSkills && installedSkillsQuery.isLoading)) && (
          <ContentState busy title={copy('正在读取目录')} />
        )}
      {(browsing || registry) && query.isError && (
        <LoadFailure title={copy('无法读取目录')} onRetry={query.refetch} />
      )}
      {readCordis && cordisQuery.isError && (
        <LoadFailure title={copy('无法读取 Cordis 插件')} onRetry={cordisQuery.refetch} />
      )}
      {browsing && (!selected || selected.startsWith('resource:')) && resources.isError && (
        <LoadFailure title={copy('无法读取已发布的技能和智能体')} onRetry={resources.refetch} />
      )}
      {(showInstalledSkills || (category === 'skills' && selected?.startsWith('skill:'))) &&
        (installedSkillsQuery.isError || !!installedSkillsQuery.data?.unavailable.length) && (
          <LoadFailure
            title={copy(installedSkillsQuery.isError ? '技能目录读取失败' : '部分技能加载失败')}
            onRetry={installedSkillsQuery.refetch}
          />
        )}
      {selected ? (
        memberPanel && detail ? (
          <PluginMemberManagement
            key={JSON.stringify([
              authSubjectId(user),
              user?.tenantId,
              detail.digest,
              selectedInstall?.installation.controlVersion,
              location.search
            ])}
            pkg={detail}
            panel={memberPanel}
            memberKey={params.get('member')}
            installations={query.data?.installations ?? []}
            installationId={params.get('installation')}
            onInstall={() => void installPackage(detail)}
            busy={busy || query.isError}
          />
        ) : cordisDetail ? (
          <CordisCatalogRecord
            row={cordisDetail}
            fromParent={moduleFromProduct || moduleFromRoot}
            product={cordisProduct}
            productHref={cordisProductHref}
            runtimeModules={
              cordisChildren.length > 0 && (
                <CordisPackageModules
                  rows={cordisChildren}
                  href={href}
                  rootKey={cordisDetail.key}
                />
              )
            }
            onBack={() => {
              if (moduleFromRoot)
                go(href(cordisRowKey(cordisRoot)) + '#runtime-modules', { state });
              else go(moduleFromProduct ? cordisProductHref : href(null), { state });
            }}
          />
        ) : selectedSource ? (
          <InstalledSkillRecord
            row={selectedSource}
            busy={busy}
            onEnable={toggleInstalledSkill}
            onBack={() => go(href(null), { state })}
          />
        ) : detail?.resource ? (
          <PublishedPluginResourceRecord
            pkg={detail}
            key={JSON.stringify([resourceScope, selected])}
            detail={detail.resource}
            icon={<PluginMark pkg={detail} />}
            status={catalogStatus(installs(detail), detail)}
            category={category}
            management={management}
            onManage={() => manage(detail)}
            onDetail={() => navigate(detail.packageKey)}
            installations={resourceInstalls(detail).filter(
              (row) => !params.has('installation') || row.id === params.get('installation')
            )}
            scope={resourceScope}
            onBack={() => go(href(null), { state })}
          />
        ) : pinned && inventoryCategory === 'skills' ? (
          <StandaloneSkillRecord
            key={pinned.key}
            row={pinned}
            onInstall={() => void installPackage(pinned.pkg)}
            busy={busy || query.isError}
            installation={installationControl(pinned.installationId)}
            onEnable={(enabled) => enableInventory(pinned, enabled)}
            onBack={() => go(href(null), { state })}
          />
        ) : detail && inventoryCategory && legacyMembers.length ? (
          <>
            <Button onClick={() => go(href(null), { state })}>{copy(labels.back)}</Button>
            {inventoryCategory === 'mcp' ? (
              <McpDiscoveryServices
                rows={legacyMembers}
                href={inventoryHref}
                context={context}
                heading={copy(labels.name)}
                busy={busy}
                installationFor={(row) => installationControl(row.installationId)}
                onEnable={enableInventory}
              />
            ) : (
              <CapabilityMemberSection
                rows={legacyMembers}
                category={inventoryCategory}
                href={inventoryHref}
                context={context}
                heading={copy(labels.name)}
                busy={busy}
                installationFor={(row) => installationControl(row.installationId)}
                onEnable={enableInventory}
              />
            )}
          </>
        ) : detail ? (
          <PluginLibraryRecord
            key={JSON.stringify([selected, management, pluginSettings])}
            pkg={detail}
            updateAvailable={
              updateKeys.has(detail.packageKey) &&
              standardPackages.some(
                (pkg) => pkg.packageKey === detail.packageKey && pkg.digest === detail.digest
              )
            }
            category={category}
            installations={installs(detail)}
            management={management || pluginSettings}
            onBack={() =>
              pluginSettings ? change({ panel: null }, true) : go(href(null), { state })
            }
            onManage={() => (isPluginDirectory ? change({ panel: 'settings' }) : manage(detail))}
            onDetail={() => navigate(detail.packageKey)}
            onInstall={(endpoint) => void installPackage(detail, endpoint)}
            enablement={
              !management && !detail.resource && preferredInstall(installs(detail))
                ? describeInstall(preferredInstall(installs(detail))!, detail.hostRequirement)
                : undefined
            }
            onSetEnabled={
              !management && !detail.resource
                ? (enabled) => {
                    const row = preferredInstall(installs(detail));
                    if (row)
                      void operate(
                        () =>
                          setPluginEnabled(describeInstall(row, detail.hostRequirement), enabled),
                        detail
                      );
                  }
                : undefined
            }
            busy={busy || query.isError}
            runtimeModules={
              detailModules.length > 0 && <CordisPackageModules rows={detailModules} href={href} />
            }
          />
        ) : selectionQuery.isError ? (
          <Button onClick={() => go(href(null), { state })}>{copy('返回目录')}</Button>
        ) : (
          <ContentState
            busy={selectionQuery.isFetching}
            title={copy(selectionQuery.isFetching ? '正在读取目录' : '找不到此资源')}
            actions={<Button onClick={() => go(href(null), { state })}>{copy('返回目录')}</Button>}
          />
        )
      ) : (
        <div ref={list} className="plugin-directory">
          <CatalogHeader
            title={
              management
                ? copy('已安装{{v0}}', { v0: copy(label) })
                : copy(
                    skillDirectory
                      ? '技能注册中心'
                      : category === 'mcp'
                        ? 'MCP 注册中心'
                        : labels.title
                  )
            }
            actions={
              management ? (
                <Button variant="outlined" onClick={() => go(href(null, false))}>
                  {copy('浏览目录')}
                </Button>
              ) : (
                <>
                  {searchField}
                  <CapabilityAddMenu
                    category={category}
                    externalDialogOpen={importing || !!connectorOpen}
                    busy={busy}
                    canImport={query.data?.capabilities.import === true}
                    directory={registrations}
                    onAgentAdded={() =>
                      change({
                        group: null,
                        status: null,
                        q: null,
                        search: null,
                        view: null,
                        section: null
                      })
                    }
                    onImport={() => setImporting(true)}
                    onMarket={() => setSource(true)}
                    onMcpConnect={setConnectorOpen}
                    onDiscover={
                      (skillDirectory && hasFrameworks) ||
                      (mcpDirectory && registryQuery.data?.local)
                        ? () =>
                            change({
                              view: 'discover',
                              section: null,
                              group: 'frameworks',
                              origin: null,
                              q: null,
                              search: null,
                              status: null,
                              panel: null,
                              panelQuery: null
                            })
                        : undefined
                    }
                  />
                </>
              )
            }
          />
          {!management ? (
            <ListToolbar divided className="plugin-catalog-tag-bar">
              <div className="plugin-catalog-tags">
                {isPluginDirectory ? (
                  <>
                    <MarketplaceTagFilter
                      ariaLabel={copy('插件目录')}
                      value={pluginScope}
                      options={pluginScopeOptions}
                      onChange={openPluginScope}
                    />
                    <MarketplaceTagFilter
                      ariaLabel={copy('插件状态')}
                      value={status}
                      options={pluginStatusOptions}
                      onChange={(value) =>
                        change({
                          ...(community ? { view: null, section: null } : {}),
                          status: value && value !== status ? value : null
                        })
                      }
                    />
                  </>
                ) : category === 'agents' ? (
                  <>
                    <MarketplaceTagFilter
                      ariaLabel={copy('智能体目录')}
                      value={agentScope}
                      options={agentScopeOptions}
                      onChange={openAgentScope}
                    />
                    <MarketplaceTagFilter
                      ariaLabel={copy('安装状态')}
                      value={status}
                      options={agentStatusOptions}
                      onChange={(value) =>
                        change({
                          ...(community ? { view: null, section: null } : {}),
                          status: value && value !== status ? value : null
                        })
                      }
                    />
                  </>
                ) : category === 'skills' ? (
                  <>
                    <MarketplaceTagFilter
                      ariaLabel={copy('技能筛选')}
                      value={skillScope}
                      options={skillScopeOptions}
                      onChange={openSkillScope}
                    />
                    <MarketplaceTagFilter
                      ariaLabel={copy('安装状态')}
                      value={status}
                      options={skillStatusOptions}
                      onChange={(value) =>
                        change({
                          ...(community ? { view: null, section: null } : {}),
                          status: value && value !== status ? value : null
                        })
                      }
                    />
                  </>
                ) : (
                  <>
                    <MarketplaceTagFilter
                      ariaLabel={copy('MCP 目录')}
                      value={mcpScope}
                      options={mcpScopeOptions}
                      onChange={openMcpScope}
                    />
                    <MarketplaceTagFilter
                      ariaLabel={copy('调用方向')}
                      value={mcpDirection}
                      options={mcpDirectionOptions}
                      onChange={openMcpDirection}
                    />
                  </>
                )}
              </div>
            </ListToolbar>
          ) : (
            <ListToolbar>
              {searchField}
              {browsing && !skillRegistry && !mcpServiceList && statusFilter}
              {browsing && !skillRegistry && !mcpServiceList && (
                <Popover
                  trigger="click"
                  placement="bottomRight"
                  content={
                    <label className="application-filters">
                      {copy(isPluginDirectory ? '插件分区' : '分类')}
                      <Select
                        value={group ?? ''}
                        aria-label={copy(isPluginDirectory ? '插件分区' : '分类')}
                        options={[allCategories, ...categoryOptions]}
                        onChange={(value) => change({ group: value })}
                      />
                    </label>
                  }
                >
                  <IconButton
                    label={copy(isPluginDirectory ? '筛选插件' : '筛选')}
                    icon={<SlidersHorizontal size={16} />}
                  />
                </Popover>
              )}
            </ListToolbar>
          )}
          {showFrameworkSkills && (
            <FrameworkSkillDisclosure
              key={frameworkOrigin ?? String(frameworkBookmark)}
              presentation="section"
              owner={frameworkOwner!}
              initiallyOpen={frameworkBookmark}
              detail={
                frameworkOrigin
                  ? packages.find((pkg) => pkg.packageId === frameworkOrigin)
                  : undefined
              }
            />
          )}
          {showCreatedSkills && (
            <CreatedSkills
              registry={skillRecords}
              frameworkOwner={hasFrameworks ? frameworkOwner : undefined}
            />
          )}
          {showLinkedSkills && (
            <RegisteredSkillLinks
              key={frameworkOwner}
              owner={frameworkOwner!}
              registry={skillRecords}
            />
          )}
          {source && !management && query.data?.capabilities.import && (
            <>
              <Button type="text" onClick={() => setSource(false)}>
                {copy('收起市场')}
              </Button>
              <PluginMarketSource busy={busy} operate={operate} install={install} />
            </>
          )}
          {management && browsing && group && (
            <Button className="plugin-filter-chip" onClick={() => change({ group: null })}>
              {copy('清除筛选')} · {copy(groupLabel(group))}
            </Button>
          )}
          {(registry || mcpView === 'discover' || mcpView === 'calls') && (
            <McpRegistry
              registry={registryQuery}
              group={group}
              renderFilters={() => null}
              key={JSON.stringify([...key, mcpView])}
              search={search}
              view={mcpView}
              canRegister={query.data?.capabilities.import === true}
              onRegister={setConnectorOpen}
            />
          )}
          {community ? (
            connection.data?.enabled ? (
              <CommunityPluginDirectory
                category={category}
                search={search}
                clear={clearFilters}
                group={isPluginDirectory ? null : group}
                renderFilters={isPluginDirectory ? undefined : renderCategoryBar}
              />
            ) : connection.isError ? (
              <LoadFailure title={copy('无法读取社区目录')} onRetry={connection.refetch} />
            ) : (
              <ContentState
                busy={connection.isLoading}
                title={copy(connection.isLoading ? '正在读取目录' : '请先在插件中心启用灵玑社区。')}
              />
            )
          ) : (
            browsing &&
            (catalogReady || category === 'agents' || installedSkillRows.length > 0) && (
              <div
                className="application-catalog-groups"
                aria-label={copy(isPluginDirectory ? '插件库' : labels.title)}
              >
                {category === 'agents' && registrations.query.isError && (
                  <LoadFailure
                    title={copy('无法读取已接入的智能体')}
                    onRetry={registrations.query.refetch}
                  />
                )}
                {loadAuthoredAgents && authoredAgents.isError && (
                  <LoadFailure
                    title={copy('无法读取我创建的智能体')}
                    onRetry={authoredAgents.refetch}
                  />
                )}
                {authoredRows.length > 0 && (
                  <CapabilityList title={copy('我创建的智能体')}>
                    {authoredRows.map((row) => (
                      <CapabilityListItem
                        key={row.id}
                        name={row.name}
                        icon={<Bot size={20} />}
                        description={row.description ?? ''}
                        link={{ to: marketAgentEditorHref(row.id) }}
                      />
                    ))}
                  </CapabilityList>
                )}
                <ProtocolAgentsList agents={registeredRows} directory={registrations} />
                {externalAgents}
                {installedSkillRows.length > 0 && (
                  <InstalledSkillSection
                    rows={installedSkillRows}
                    href={installedSkillHref}
                    context={context}
                    busy={busy}
                    onEnable={toggleInstalledSkill}
                  />
                )}
                {mcpServiceList && group !== 'frameworks' && (
                  <McpDiscoveryServices
                    rows={inventoryRows}
                    href={inventoryHref}
                    context={context}
                    heading={copy(connectedOnly ? '已连接' : installedOnly ? '已安装' : 'MCP 服务')}
                    filter={management && statusFilter}
                    busy={busy}
                    installationFor={(row) => installationControl(row.installationId)}
                    onEnable={enableInventory}
                  />
                )}
                {!mcpServiceList && inventoryCategory && inventoryRows.length > 0 && (
                  <CapabilityMemberSection
                    rows={inventoryRows}
                    category={inventoryCategory}
                    href={inventoryHref}
                    context={context}
                    busy={busy}
                    installationFor={(row) => installationControl(row.installationId)}
                    onEnable={enableInventory}
                    heading={copy(skillRegistry ? '已登记技能' : '已安装')}
                  />
                )}
                {sections.map(({ key, rows }) => (
                  <CapabilityList key={key} title={copy(groupLabel(key))}>
                    {rows.map(({ name, pkg }) => {
                      const keywords =
                        isPluginDirectory && !pkg.localizedTags
                          ? []
                          : packageKeywords(pkg, category, language);
                      const tags = isPluginDirectory ? [] : packageProductTags(pkg, category);
                      const attribution = isPluginDirectory
                        ? ''
                        : packageAttribution(pkg, language);
                      const installations = installs(pkg);
                      const hasInstall = installations.length > 0;
                      const marketSkill = pkg.resource && category === 'skills';
                      const updateAvailable = updateKeys.has(pkg.packageKey);
                      return (
                        <CapabilityListItem
                          key={pkg.packageKey}
                          name={name}
                          icon={<PluginMark pkg={pkg} />}
                          focusKey={pkg.packageKey}
                          link={{
                            to: href(pkg.packageKey),
                            onClick: (event) => {
                              if (
                                event.button ||
                                event.metaKey ||
                                event.ctrlKey ||
                                event.shiftKey ||
                                event.altKey
                              )
                                return;
                              event.preventDefault();
                              go(href(pkg.packageKey), { state: context(pkg.packageKey) });
                            }
                          }}
                          description={
                            localText(pkg.summary, language) ||
                            pkg.originalVersion ||
                            pkg.packageKey
                          }
                          meta={
                            updateAvailable || attribution || tags.length || keywords.length ? (
                              <>
                                {updateAvailable && (
                                  <PluginCatalogStatus state="update-available" />
                                )}
                                {attribution && (
                                  <span className="capability-item-origin">{attribution}</span>
                                )}
                                <ProductTags tags={tags} />
                                {keywords.length > 0 && (
                                  <GlobalTagList
                                    labels={keywords}
                                    max={isPluginDirectory ? 3 : 2}
                                    size="small"
                                  />
                                )}
                              </>
                            ) : undefined
                          }
                          source={
                            marketSkill && (
                              <CapabilitySourceTag
                                source={[copy('技能市场'), pkg.publisher]
                                  .filter(Boolean)
                                  .join(' · ')}
                                to={capabilityHref(
                                  new URLSearchParams(),
                                  { plugin: pkg.packageKey },
                                  '/market/skills'
                                )}
                              />
                            )
                          }
                          actions={
                            <>
                              {/* The menu only shows on hover, so it goes first and leaves the star against the switch. */}
                              {!pkg.platformState && hasInstall && (
                                <PluginMarketActions
                                  name={name}
                                  pkg={pkg}
                                  installations={
                                    isPluginDirectory && !management && !pkg.resource
                                      ? installations
                                      : undefined
                                  }
                                  busy={busy || query.isError}
                                  onDetail={() =>
                                    go(href(pkg.packageKey, false), {
                                      state: context(pkg.packageKey)
                                    })
                                  }
                                  onManage={() => manage(pkg)}
                                  manageLabel={copy(isPluginDirectory ? '管理插件' : '管理')}
                                />
                              )}
                              {isPluginDirectory && (
                                <PluginHomeFavoriteButton
                                  packageKey={pkg.packageKey}
                                  name={name}
                                  hostKey={pkg.hostKey ?? pkg.builtin}
                                  icon={pkg.icon}
                                  installationIds={installations.map((row) => row.installation.id)}
                                />
                              )}
                              {pkg.platformState && (
                                <PluginCatalogStatus state={pkg.platformState} />
                              )}
                              {!pkg.platformState && !hasInstall && (
                                <IconButton
                                  label={copy('安装{{v0}}', { v0: name })}
                                  icon={<Plus size={18} />}
                                  disabled={busy || query.isError}
                                  onClick={() =>
                                    pkg.resource
                                      ? navigate(pkg.packageKey)
                                      : void installPackage(pkg)
                                  }
                                />
                              )}
                              {/* The memory client and server have independent lifecycle controls in their detail view. */}
                              {!pkg.resource &&
                                pkg.builtin !== 'memory' &&
                                preferredInstall(installations) && (
                                  <PluginEnableSwitch
                                    row={describeInstall(
                                      preferredInstall(installations)!,
                                      pkg.hostRequirement
                                    )}
                                    name={name}
                                    busy={busy}
                                    onChange={(enabled) => {
                                      const row = preferredInstall(installs(pkg));
                                      if (row)
                                        void operate(
                                          () =>
                                            setPluginEnabled(
                                              describeInstall(row, pkg.hostRequirement),
                                              enabled
                                            ),
                                          pkg
                                        );
                                    }}
                                  />
                                )}
                              {pkg.resource &&
                                resourceInstalls(pkg).some(canTogglePublishedResource) && (
                                  <CatalogEnableSwitch
                                    name={name}
                                    checked={resourceInstalls(pkg).some(
                                      (row) => row.desiredState === 'enabled'
                                    )}
                                    busy={busy}
                                    onChange={(enabled) => {
                                      const row = resourceInstalls(pkg).find((item) =>
                                        enabled
                                          ? item.desiredState !== 'enabled'
                                          : item.desiredState === 'enabled'
                                      );
                                      if (row)
                                        void operate(async () => {
                                          await setPublishedResourceEnabled(row, enabled);
                                          await client.invalidateQueries({
                                            queryKey: resourceScope
                                          });
                                        }, pkg);
                                    }}
                                  />
                                )}
                            </>
                          }
                        />
                      );
                    })}
                  </CapabilityList>
                ))}
              </div>
            )
          )}
          {browsing && !skillRegistry && !management && !mcpServiceList && resultCount > 0 && (
            <p className="plugin-directory-count">
              {copy(isPluginDirectory ? '共 {{count}} 个插件' : '共 {{count}} 项', {
                count: resultCount
              })}
            </p>
          )}
          {browsing &&
            !resultCount &&
            (category !== 'agents' || !registrations.query.isError) &&
            (!loadAuthoredAgents || (!authoredAgents.isPending && !authoredAgents.isError)) &&
            (!showInstalledSkills || completeSkillCatalog) &&
            !(
              group === 'frameworks' &&
              (showFrameworkSkills || (showMcpClients && registryQuery.data?.local))
            ) &&
            (!showCreatedSkills ||
              (!skillRecords.createdRows.length &&
                !skillRecords.created.isLoading &&
                !skillRecords.created.isError)) &&
            (!showLinkedSkills ||
              (!skillRecords.linkedRows.length &&
                !skillRecords.links.isLoading &&
                !skillRecords.links.isError)) &&
            (!searchModules || (!cordisQuery.isLoading && !cordisQuery.isError)) &&
            !query.isPending &&
            !query.isError &&
            !resources.isError &&
            !resources.isFetching &&
            (!showLocal ||
              (externalDirectory.catalog.settled &&
                !!external &&
                !externalDirectory.catalog.error)) && (
              <ContentState
                title={copy(
                  search || group || status
                    ? isPluginDirectory
                      ? '没有匹配的插件'
                      : '没有匹配的结果'
                    : skillRegistry
                      ? '暂无已登记的技能'
                      : skillDiscovery
                        ? '暂无市场技能'
                        : connectedOnly
                          ? '未连接'
                          : '此分类暂无可用内容'
                )}
                description={
                  connectedOnly && !search && !group && !status
                    ? copy('连接服务并选择工具后，可在此管理权限')
                    : undefined
                }
                actions={
                  search || group || status ? (
                    <Button onClick={clearFilters}>{copy('清除筛选')}</Button>
                  ) : connectedOnly ? (
                    <Link className="mcp-empty-action" to={viewHref('discover')}>
                      {copy('发现 MCP')}
                    </Link>
                  ) : undefined
                }
              />
            )}
        </div>
      )}
      {category === 'mcp' && connectorOpen && (
        <McpRegistrationDialog
          open
          {...(typeof connectorOpen === 'string'
            ? { initialTransport: connectorOpen }
            : { discovered: connectorOpen })}
          onClose={() => setConnectorOpen(null)}
          onConnected={() => {
            void query.refetch();
            void client.invalidateQueries({ queryKey: ['mcp-registry'] });
            void client.invalidateQueries({ queryKey: ['custom-mcp-connectors'] });
          }}
        />
      )}
      {importing && (
        <StandardPluginImportModal
          skillOnly={skillDirectory}
          onClose={() => setImporting(false)}
          onImported={(pkg, installError) => {
            setError(installError ?? '');
            setImporting(false);
            go(
              capabilityHref(
                params,
                { plugin: pkg.packageKey },
                suppliesCategory(pkg, category) ? base : '/market/plugins'
              )
            );
            void client.invalidateQueries({ queryKey: key });
            void client.invalidateQueries({ queryKey: installedSkillCatalogKey });
          }}
        />
      )}
    </ProPageContainer>
  );
  if (management) return page;
  return (
    <>
      <CapabilitySidebarContent>
        {(category === 'mcp' ? connected.length : installedCount) > 0 && (
          <div className="plugin-shortcuts">
            <h3>{copy(category === 'mcp' ? '已连接' : '已安装')}</h3>
            <nav
              aria-label={
                category === 'mcp' ? copy('已连接') : copy('已安装{{v0}}', { v0: copy(label) })
              }
            >
              {installedLocal.map((agent) => (
                <SidebarLink
                  key={agent.provider}
                  to={capabilityHref(
                    params,
                    { plugin: null, external: agent.provider, tab: null },
                    base
                  )}
                  aria-current={
                    externalSelected && params.get('external') === agent.provider
                      ? 'page'
                      : undefined
                  }
                >
                  <img
                    className="capability-mark"
                    src={agent.icon ?? externalAgentIcons[agent.provider]}
                    alt=""
                  />
                  <span>{agent.name}</span>
                </SidebarLink>
              ))}
              {(category === 'mcp'
                ? connected
                : category === 'skills'
                  ? []
                  : standaloneInventory
              ).map((row) => (
                <SidebarLink
                  key={row.key}
                  to={inventoryHref(row)}
                  title={copy('来源 {{source}}', { source: row.source })}
                  aria-current={pinned?.key === row.key ? 'page' : undefined}
                >
                  <CapabilityCatalogMark
                    category={inventoryCategory!}
                    src={row.member?.icon ?? row.pkg.icon}
                  />
                  <span>{row.name}</span>
                </SidebarLink>
              ))}
              {installedSkills.map((row) => (
                <SidebarLink
                  key={row.key}
                  to={installedSkillHref(row)}
                  title={copy('来源 {{source}}', { source: row.source })}
                  aria-current={
                    location.pathname + location.search === installedSkillHref(row)
                      ? 'page'
                      : undefined
                  }
                >
                  <CapabilityCatalogMark category="skills" src={row.icon} />
                  <span>{row.name}</span>
                </SidebarLink>
              ))}
              {(category === 'skills' ? [] : installed).map((pkg) => (
                <SidebarLink
                  key={pkg.packageKey}
                  to={href(pkg.packageKey, false)}
                  aria-current={selected === pkg.packageKey ? 'page' : undefined}
                >
                  <PluginMark pkg={pkg} />
                  <span>{pluginName(pkg, language)}</span>
                  {updateKeys.has(pkg.packageKey) && (
                    <PluginCatalogStatus state="update-available" />
                  )}
                </SidebarLink>
              ))}
            </nav>
          </div>
        )}
      </CapabilitySidebarContent>
      {page}
    </>
  );
}
