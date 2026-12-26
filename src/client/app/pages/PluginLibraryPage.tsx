import { PluginGuidePage, guideHref, useGuides } from './capabilities/PluginGuide';
import { useDirectoryReturn } from './capabilities/useDirectoryReturn';
import { LoadFailure, LoadFailureScope } from '@keeco/components/basic/LoadFailure';
import { StatusNotice } from '@keeco/components/basic/StatusNotice';
import { bundledCatalogOwnsLifecycle } from '../plugins/catalog/bundledDetail';
import { catalogRedirect } from '@keeco/shared/pluginUI/catalogDisplay';
import { optionalContribution } from '@keeco/shared/pluginUI/discovery';
import type { CatalogCommunity } from '@keeco/shared/pluginUI/catalogCommunity';
import { catalogRefreshKeys } from '../plugins/catalog/managementContributions';
import { refreshUIPlugins } from '../plugins/uiPluginRefresh';
import {
  CapabilityList,
  CapabilityListItem,
  CapabilityListSkeleton
} from '@keeco/components/advanced/market/CapabilityList';
import {
  MarketDetailBack,
  MarketDetailLoading,
  marketDetailOrigin,
  useMarketDetailBack
} from '@keeco/components/advanced/market/MarketDetailBack';
import { ListToolbar, PageHeader } from '@keeco/components/advanced/PageSkeletons';
import { ProPageContainer } from '@keeco/components/advanced/ProPageContainer';
import {
  Button,
  ContentState,
  Drawer,
  GlobalTagList,
  IconButton,
  Modal,
  Popover,
  PrimaryActionButton,
  Switch,
  Select
} from '@keeco/components/basic';
import { ViewTabs } from '@keeco/components/basic/ViewTabs';
import { UnifiedSearchInput } from '@keeco/components/basic/UnifiedSearchInput';
import type {
  CapabilityOrigin,
  CordisInventoryEntry,
  DiscoveredMcpService,
  McpRegistryEntry
} from '@keeco/contracts';
import { externalAgentProviderSchema, isLocalSkillPackage } from '@keeco/contracts';
import {
  communityPackage,
  communityQueryKey,
  CommunityPluginDirectory,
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
import { RuntimePluginManagement } from '../plugins/RuntimePluginManagement';
import { runtimePluginControlsKey, runtimePluginsApi } from '@keeco/shared/api/runtimePlugins';
import { assetDisplayView } from '@keeco/shared/assetLocalization';
import { ScopedCatalogContext } from '@keeco/shared/pluginUI/scopedCatalog';
import { useScopedPluginCatalog } from '../plugins/catalog/scopedPlugins';
import { useAuth } from '@keeco/shared/auth';
import { useMobileForm } from '@keeco/shared/hooks/useMobileForm';
import { useRouteReturn } from '@keeco/shared/hooks/useRouteReturn';
import { hasPermission } from '@keeco/shared/auth/rbac';
import { authSubjectId, isLocalOwner } from '@keeco/shared/auth/subject';
import { interfaceCopy as copy, useInterfaceLanguage } from '@keeco/shared/interfaceCopy';
import { useQuery, useQueryClient, type QueryKey } from '@tanstack/react-query';
import { Bot, History, Plus, SlidersHorizontal } from 'lucide-react';
import { useLayoutEffect, useRef, useState, type ReactNode } from 'react';
import { Link, Navigate, useLocation, useNavigate, useSearchParams } from 'react-router-dom';
import { marketAgentEditorHref } from '../../shared/menu/marketRoutes';
import {
  catalogAccountConnectionHref,
  catalogConnectionManagementHref,
  catalogHiddenPackages,
  catalogPackageSelection
} from '../plugins/catalog/managementContributions';
import { standardPluginActionFailure } from '../plugins/catalog/standardFailure';
import { CapabilityCatalogHeader } from '../workspace/CapabilitiesWorkspace';
import {
  catalogCopy,
  capabilitySections,
  type CatalogCategory
} from '../workspace/capabilitySections';
import { CapabilityAddMenu } from './capabilities/CapabilityAddMenu';
import {
  CatalogAnchorBar,
  InstalledCapabilityTabs,
  installedManagementHref,
  useInstalledCapabilityCounts,
  type InstalledManagementTab
} from './capabilities/InstalledCapabilityManagement';
import './capabilities/CapabilityCatalog.css';
import './capabilities/CapabilityDetail.css';
import {
  capabilityHref,
  pluginMemberHref,
  registeredMcpHref
} from './capabilities/capabilityNavigation';
import { hostNavigate } from '@keeco/shared/pluginUI/hostNavigate';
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
  type InventoryRow
} from './capabilityInventory';
import { CapabilityMemberSection, StandaloneSkillRecord } from './CapabilityMemberRecord';
import { CordisCatalogRecord } from './CordisCatalog';
import {
  EnterpriseCapabilityRows,
  EnterpriseCapabilityStatus,
  useEnterpriseCapabilityCatalog
} from './EnterpriseCapabilityCatalog';
import { FrameworkSkillDisclosure, useSkillFrameworkTargets } from './FrameworkSkills';
import { MarketplaceTagFilter } from './MarketplaceTagFilter';
import { McpDiscoveryServices } from './McpDiscoveryServices';
import { McpRegistrationDialog } from './McpRegistrationDialog';
import { McpRegistry, useMcpRegistry } from './McpRegistry';
import { PluginCatalogStatus, catalogStatus, catalogStatusLabel } from './PluginCatalogStatus';
import {
  pluginCatalogKey,
  belongsToPackage,
  arrangePluginShelves,
  isCollaborationPlugin,
  catalogSections,
  cordisRowKey,
  isPluginPurpose,
  pluginPurposes
} from './pluginDirectory';
import {
  describeInstall,
  loadStandardInstall,
  preferredInstall,
  setPluginEnabled
} from './pluginEnablement';
import { PluginActivationSwitch, PluginEnableSwitch } from './PluginEnableSwitch';
import { PluginHomeFavoriteButton } from './PluginHomeFavorite';
import { homePanelScope, useHomePanels } from '@keeco/shared/pluginUI/homePanels';
import { favoriteOwnsPanel } from '@keeco/shared/systemAppearance/homeFavorites';
import {
  installImportedPlugin,
  isModelServicePackage,
  modelServiceInstallNotice,
  refreshPluginInstallations
} from './pluginInstallationActions';
import { PluginMark } from './PluginLibraryMark';
import './PluginLibraryPage.css';
import { pluginSummary } from '@keeco/components/advanced/market/pluginSummary';
import {
  CollaborationBanner,
  PluginImportFooter,
  PluginSearch,
  PluginTags
} from './capabilities/DesktopPluginCatalog';
import chevron from './capabilities/artwork/chevron.svg';
import { PluginFilterEmpty } from './capabilities/PluginFilterEmpty';
import { loadAuthoredAgents } from './authoredAgents';
import { capabilityOriginLabel, packageOrigin, presentOriginOptions } from './capabilityOrigin';
import {
  localText,
  activePackageInstall,
  packageDisplay,
  packageExamples,
  packageKeywords,
  pluginCatalog,
  pluginDirectoryEntry,
  pluginName,
  suppliesCategory,
  type PluginPackage as Package
} from './pluginLibraryPresentation';
import {
  usePluginCatalog,
  usePluginImportPermission,
  usePublishedCatalog,
  useSessionGrantRequired
} from './usePluginCatalog';
import { PluginLibraryRecord } from './PluginLibraryRecord';
import { PluginMarketActions } from './PluginMarketActions';
import { PluginMarketSource } from './PluginMarketSource';
import { PluginMemberManagement } from './PluginMemberManagement';
import { PublishedPluginResourceRecord } from './PublishedPluginResourceRecord';
import {
  canTogglePublishedResource,
  resourceStatus,
  setPublishedResourceEnabled,
  type PublishedPluginKind
} from './publishedPluginResources';
import {
  CreatedSkills,
  InstalledSkillRecord,
  InstalledSkillSection,
  installedSkillCanEnable,
  installedSkillRow,
  useSkillRegistry,
  type InstalledSkillRow
} from './SkillRegistry';
import { StandardPluginImportModal } from './StandardPluginImportModal';
import { usePluginUpdates } from './usePluginUpdates';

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

const communityDetails = optionalContribution<CatalogCommunity>(
  'catalog.community',
  import.meta.glob(
    '../../../../packages/plugins/src/modules/**/client/contributions/catalog.community.ts',
    { eager: true, import: 'default' }
  )
);
const CommunityAccount = communityDetails?.Account;
const CommunitySectionDirectory = communityDetails?.Directory;
const useCommunityStatus =
  communityDetails?.useStatus ?? (() => ({ data: undefined, refetch: async () => undefined }));

/** An empty source names what is missing, in the words of the directory it sits in. */
const sourceEmptyTitles: Record<CapabilityOrigin, Partial<Record<CatalogCategory, string>>> = {
  builtin: {
    plugins: '暂无 KeeCo 内置的插件',
    agents: '暂无 KeeCo 内置的智能体',
    skills: '暂无 KeeCo 内置的技能'
  },
  user: {
    plugins: '暂无仅自己可用的插件',
    agents: '暂无仅自己可用的智能体',
    skills: '暂无仅自己可用的技能'
  },
  enterprise: {
    plugins: '暂无企业授权的插件',
    agents: '暂无企业授权的智能体',
    skills: '暂无企业授权的技能'
  },
  community: {
    plugins: '暂无来自社区的插件',
    agents: '暂无来自社区的智能体',
    skills: '暂无来自社区的技能'
  }
};

/** Package discovery and installation share the same owner-scoped lifecycle for both formats. */
/** Three-section mode wraps the shared shelves under the KeeCo 内置 heading;
    other views keep them at the top level. */
function CatalogGroup({
  wrap,
  label,
  controls,
  children
}: {
  wrap: boolean;
  label: string;
  controls?: ReactNode;
  children: ReactNode;
}) {
  if (!wrap) return <>{children}</>;
  return (
    <section className="capability-list-section" aria-label={label}>
      <header>
        <h2>{label}</h2>
        {controls}
      </header>
      {children}
    </section>
  );
}

export function PluginLibraryPage({
  category,
  management = false
}: {
  category: CatalogCategory;
  management?: boolean;
}) {
  const labels = catalogCopy[category];
  const mobile = useMobileForm();
  const label = labels.name;
  const [connectorOpen, setConnectorOpen] = useState<true | DiscoveredMcpService | null>(null);
  const language = useInterfaceLanguage();
  const { user } = useAuth();
  const homePanels = useHomePanels({ scopeKey: homePanelScope(authSubjectId(user)), active: true });
  const client = useQueryClient();
  const updates = usePluginUpdates(false);
  const updateKeys = new Set(updates.data?.packageKeys);
  const go = useNavigate();
  const location = useLocation();
  const { back, previous, returnedFrom } = useRouteReturn();
  const returnToList = useDirectoryReturn();
  const [urlParams, setParams] = useSearchParams();
  const [pendingFilters, setPendingFilters] = useState<{
    base: URLSearchParams;
    next: URLSearchParams;
  } | null>(null);
  // Apply consecutive filter edits together while the router commits the URL.
  const params = pendingFilters?.base === urlParams ? pendingFilters.next : urlParams;
  const requestedPackage = params.get('plugin');
  const isPluginDirectory = category === 'plugins';
  const desktopPlugins = isPluginDirectory && !mobile && !management;
  const showGuide = desktopPlugins && !requestedPackage && params.has('guide');
  const community =
    !!CommunityPluginDirectory &&
    !requestedPackage &&
    !management &&
    params.get('view') === 'community';
  const connection = useCommunityConnection(
    !management &&
      !showGuide &&
      category !== 'mcp' &&
      (!requestedPackage || requestedPackage === communityPackage),
    community || requestedPackage === communityPackage ? 'use' : 'installed'
  );
  // The skills community strip reads the raw connection status (account chip
  // needs settingsUrl and account); the contribution shares the adapter's fetch.
  const communityStatus = useCommunityStatus(
    !management &&
      !showGuide &&
      category !== 'mcp' &&
      (!requestedPackage || requestedPackage === communityPackage),
    community || requestedPackage === communityPackage ? 'use' : 'installed'
  );
  const communityStatusData = communityStatus.data?.enabled ? communityStatus.data : undefined;
  const canBrowseCommunity = !!connection?.canBrowse;
  const scopedCatalog = useScopedPluginCatalog(category === 'plugins' && !management && !community);
  const needsSessionGrant = useSessionGrantRequired(
    category === 'plugins' && !management && !community && !showGuide
  );
  const frameworkOwner =
    category === 'skills' && isLocalOwner(user) && !management
      ? `local-owner:${user.ownerId}`
      : undefined;
  const frameworkTargets = useSkillFrameworkTargets(requestedPackage ? undefined : frameworkOwner);
  const hasFrameworks =
    !!frameworkOwner && (frameworkTargets.isError || !!frameworkTargets.data?.length);
  const inventoryCategory = category === 'skills' || category === 'mcp' ? category : null;
  const view = params.get('view') ?? params.get('section');
  const skillDirectory = category === 'skills' && !management;
  const skillRegistry = skillDirectory && (!view || view === 'registry');
  const frameworkBookmark = !!frameworkOwner && view === 'frameworks';
  const skillDiscovery =
    skillDirectory && (view === 'discover' || (frameworkBookmark && !params.has('origin')));
  const mcpDirectory = category === 'mcp' && !management;
  const mcpView =
    mcpDirectory && !requestedPackage ? (view && view !== 'connected' ? view : 'registry') : null;
  const registry = mcpView === 'registry';
  const mcpConnected = registry && (view === 'connected' || params.get('status') === 'connected');
  const registryQuery = useMcpRegistry(category === 'mcp' && !requestedPackage);
  const browsing = !community && !registry && mcpView !== 'calls';
  const mcpServiceList = category === 'mcp' && browsing;
  const externalSelected =
    category === 'agents' &&
    !requestedPackage &&
    externalAgentProviderSchema.safeParse(params.get('external')).success;
  const listAuthoredAgents =
    category === 'agents' &&
    !requestedPackage &&
    !!user?.id &&
    !user.unavailableFeatures?.includes('agentCatalog') &&
    hasPermission(user.roles, 'agent.manage');
  const authoredAgents = useQuery({
    queryKey: ['authored-agent-directory', authSubjectId(user), user?.tenantId, user?.id],
    enabled: listAuthoredAgents,
    queryFn: ({ signal }) => loadAuthoredAgents(signal),
    retry: false
  });
  const registrations = useProtocolAgents(category === 'agents');
  const externalDirectory = useExternalAgentDirectory(category === 'agents', externalSelected);
  const frameworkOrigin = frameworkBookmark ? params.get('origin') : null;
  const [importing, setImporting] = useState(false);
  const [runtimePlugin, setRuntimePlugin] = useState<string>();
  const [communityDrawer, setCommunityDrawer] = useState(false);
  const [busy, setBusy] = useState(false);
  const [failure, setFailure] = useState<{
    message: string;
    page?: string;
    installationId?: string;
  }>();
  const error = !failure?.page || failure.page === location.key ? failure?.message : undefined;
  const [source, setSource] = useState(false);
  const key = ['plugin-installations', authSubjectId(user), user?.tenantId];
  const skillList =
    category === 'skills' && (!requestedPackage || requestedPackage.startsWith('skill:'));
  const query = usePluginCatalog(
    inventoryCategory,
    skillList,
    true,
    isPluginDirectory ? requestedPackage : undefined
  );
  const permission = usePluginImportPermission(
    !requestedPackage && !externalSelected && !params.has('guide')
  );
  const canImport = permission.isSuccess && permission.data.import;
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
  const installedSkillsQuery = useInstalledSkillCatalog(category === 'skills');
  const installedSkills =
    category === 'skills' && user
      ? (installedSkillsQuery.data?.data
          .filter(
            ({ source }) =>
              source.kind !== 'standard' ||
              (source.standalone ?? (source.framework || isLocalSkillPackage(source.packageKey)))
          )
          .map((entry) => installedSkillRow(entry, language)) ?? [])
      : [];
  const completeSkillCatalog =
    installedSkillsQuery.isSuccess && !installedSkillsQuery.data.unavailable.length;
  const { resources, resourceScope } = usePublishedCatalog(
    category,
    skillList,
    resourceKinds,
    !community &&
      !showGuide &&
      !externalSelected &&
      (!requestedPackage || requestedPackage.startsWith('resource:'))
  );
  const base = management ? `/settings/capabilities/${category}` : `/market/${category}`;
  const href = (
    plugin: string | null,
    settings = management,
    tab: string | null = plugin && plugin === selected ? params.get('tab') : null,
    digest = plugin && plugin === selected ? params.get('digest') : null,
    detailParams?: Record<string, string>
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
          : {
              installation: null,
              member: null,
              service: null,
              packageId: null,
              connections: null
            }),
        ...detailParams
      },
      settings ? `/settings/capabilities/${category}` : `/market/${category}`
    );
  const change = (values: Record<string, string | null>) => {
    const next = new URLSearchParams(capabilityHref(params, values, '').slice(1));
    setPendingFilters({ base: urlParams, next });
    setParams(next, { replace: true, state: location.state });
  };
  const openRelated = (to: string) => {
    if (to === location.pathname + location.search) return;
    if (previous && previous.pathname + previous.search === to && back()) return;
    const origin = location.state?.marketReturnTo;
    if (origin && origin.pathname + (origin.search ?? '') === to)
      go(to, { replace: true, state: origin.state });
    else go(to, { state: marketDetailOrigin(location) });
  };
  const operate = async (run: () => Promise<void>, pkg?: Package) => {
    if (busy) return;
    setBusy(true);
    setFailure(undefined);
    const refresh: QueryKey[] = [];
    try {
      await run();
      refresh.push(
        pkg
          ? ['standard-plugin-management', authSubjectId(user), user?.tenantId, pkg.packageKey]
          : key,
        installedSkillCatalogKey,
        ...(communityQueryKey ? [communityQueryKey] : [])
      );
    } catch (cause) {
      const failures = pkg?.servicePanel?.failures;
      setFailure({
        page: location.key,
        message: standardPluginActionFailure(cause, (reason) =>
          failures && Object.hasOwn(failures, reason)
            ? localText(failures[reason], language)
            : undefined
        )
      });
    } finally {
      // A server failure can follow a successful package installation.
      refresh.push(...catalogRefreshKeys(pkg));
      if (category === 'mcp') refresh.push(['mcp-registry']);
      if (pkg?.servicePanel) refresh.push(['managed-plugin-service', pkg.builtin]);
      await Promise.all([
        pkg && refreshUIPlugins(client),
        ...refresh.map((queryKey) => client.invalidateQueries({ queryKey }))
      ]);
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
    else await installImportedPlugin(pkg);
    setSource(false);
    if (!management) {
      const target = capabilityHref(
        params,
        { plugin: pkg.packageKey },
        suppliesCategory(pkg, category) ? base : '/market/plugins'
      );
      // Installing from a detail page must retain the link back to its caller.
      if (target !== location.pathname + location.search)
        go(target, { state: context(pkg.packageKey) });
    }
  };
  const installPackage = (pkg: Package, endpoint?: string) => {
    const run = () => operate(() => install(pkg, endpoint), pkg);
    if (!pkg.builtin && isModelServicePackage(pkg)) {
      Modal.confirm({
        title: copy('安装{{v0}}', { v0: pluginName(pkg, language) }),
        content: copy(modelServiceInstallNotice),
        okText: copy('安装'),
        cancelText: copy('取消'),
        onOk: run
      });
      return;
    }
    return run();
  };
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
  // Offline discovery entries have no release yet. Keep them from displacing the live results.
  const standardPackages = pluginCatalog(query.data?.packages ?? [], [
    ...(query.isPending && !requestedPackage
      ? scopedCatalog.offers.filter((offer) => offer.digest)
      : scopedCatalog.offers),
    ...(query.data?.offers ?? [])
  ]);
  const packages = [...standardPackages, ...(resources.data?.packages ?? [])].filter(
    (pkg) =>
      suppliesCategory(pkg, category) &&
      (category !== 'plugins' || !hiddenPackages.includes(pkg.packageKey))
  );
  const catalog =
    category === 'plugins'
      ? packages.filter((pkg) => pluginDirectoryEntry(pkg, query.data?.installations ?? []))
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
  const connected = standaloneInventory.filter(
    (row) =>
      row.state === 'connected' &&
      registryQuery.data?.entries.some(
        (entry) =>
          entry.kind === 'connection' &&
          entry.standaloneMcp &&
          entry.connected &&
          entry.installationId === row.installationId &&
          entry.componentId === row.member?.key
      )
  );
  const mcpConnectionControl = (entry: Extract<McpRegistryEntry, { kind: 'connection' }>) => {
    const row = connected.find(
      (row) => row.installationId === entry.installationId && row.member?.key === entry.componentId
    );
    const control = row && installationControl(row.installationId);
    return (
      row &&
      control && (
        <PluginEnableSwitch
          row={control}
          name={row.name}
          busy={busy}
          onChange={(enabled) => enableInventory(row, enabled)}
        />
      )
    );
  };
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
  const pinnedSettings =
    mobile && category === 'plugins' && panel === 'settings' && params.has('installation');
  const selectedInstall =
    (memberPanel || pinnedSettings) && params.get('installation')
      ? query.data?.installations.find(
          (row) =>
            row.installation.id === params.get('installation') &&
            row.revision.packageKey === selected
        )
      : undefined;
  const requestedRelease =
    params.get('packageId') ?? (pinnedSettings ? selectedInstall?.revision.packageId : null);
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
      ? (catalogConnectionManagementHref(row.pkg.packageKey, row.member.key, row.installationId) ??
        registeredMcpHref(row.installationId, row.member.key))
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
  // A settings link must never fall through to another installation of the same package.
  const detail = memberSelected
    ? pinned?.pkg
    : pinnedSettings &&
        (!selectedInstall ||
          !query.isSuccess ||
          selectedInstall.revision.packageId !== selectedPackage?.packageId ||
          selectedInstall.revision.digest !== selectedPackage?.digest)
      ? undefined
      : selectedPackage;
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
              (row) =>
                row.revision.packageKey === pkg.packageKey &&
                (!pinnedSettings || pkg !== detail || row === selectedInstall)
            ) ?? []);
  const installed = catalog.filter(
    (pkg) =>
      (!inventoryCategory || pkg.resource) &&
      (pkg.platformState
        ? pkg.platformState !== 'not-installed'
        : pkg.runtimeControl || installs(pkg).length)
  );
  const search = params.get('q') ?? params.get('search') ?? '';
  const skillRecords = useSkillRegistry(
    skillRegistry && !selected && !!user,
    JSON.stringify(resourceScope),
    search
  );
  // The installed view doubles as the one management page for the tabbed
  // categories; the hook sits before the redirect returns so its position
  // stays stable across renders.
  const managementTab: InstalledManagementTab | null =
    category === 'plugins' || category === 'skills' || category === 'mcp' ? category : null;
  const installedManage =
    !mobile && !management && view === 'installed' && !frameworkOrigin && !!managementTab;
  const installedCounts = useInstalledCapabilityCounts(installedManage);
  const displayGuides = desktopPlugins && language.startsWith('zh');
  const guides = useGuides(displayGuides);
  const shortDescriptions = new Map(
    guides.data?.filter((entry) => !entry.parent).map((entry) => [entry.key, entry.summary])
  );
  const cardSummary = (pkg: Package) =>
    (displayGuides &&
      !pkg.generatedBy &&
      packageOrigin(pkg) === 'builtin' &&
      shortDescriptions.get(pluginCatalogKey(pkg))) ||
    localText(pkg.summary, language) ||
    pkg.originalVersion ||
    pkg.packageKey;
  const pluginRows = desktopPlugins && !community && params.get('layout') === 'list';
  const collaboration = desktopPlugins && !pluginRows && view === 'collaboration';
  const installedOnly = management || !!frameworkOrigin || view === 'installed' || pluginRows;
  const pluginSettings =
    isPluginDirectory && !!requestedPackage && params.get('panel') === 'settings';
  const builtinEnablement = (pkg: Package, name: string) => {
    if (!isPluginDirectory || management) return;
    const control = pkg.runtimeControl;
    if (control)
      return (
        <PluginActivationSwitch
          key={control.key}
          confirmDisable={desktopPlugins && isLocalOwner(user) && 'catalog'}
          name={name}
          checked={control.active}
          busy={busy || control.status === 'changing'}
          disabled={query.isError}
          onChange={(enabled) => {
            if (!isLocalOwner(user)) {
              setRuntimePlugin(control.key);
              return;
            }
            void operate(async () => {
              try {
                const result = await runtimePluginsApi.change({
                  key: control.key,
                  enabled,
                  expectedRevision: control.revision,
                  idempotencyKey: createClientIdempotencyKey('runtime-plugin-control')
                });
                if (result.status !== (enabled ? 'enabled' : 'disabled'))
                  throw new ApiError(503, copy('操作未确认，请刷新状态后重试。'), {
                    error: { code: 'plugin_control_unsettled' }
                  });
              } finally {
                await client.invalidateQueries({ queryKey: runtimePluginControlsKey });
              }
            }, pkg);
          }}
        />
      );
  };
  // Management lists installed plugins. The previous card filter is restored on return.
  const status = browsing && !pluginRows ? (params.get('status') ?? '') : '';
  const readCordis =
    isPluginDirectory && !management && !community && !!selected?.startsWith('cordis:');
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
      : isPluginPurpose(requestedGroup)
        ? requestedGroup
        : null;
  const purpose = group && isPluginPurpose(group) ? group : null;
  // The one source filter shared by plugins, agents and skills. KeeCo's own and the user's are
  // always offered; the host reports which connection plugins run, and with them the other two.
  const offeredSources = new Set<CapabilityOrigin>(['builtin', 'user']);
  if (query.data?.connections.enterprise) offeredSources.add('enterprise');
  if (query.data?.connections.community) offeredSources.add('community');
  const requestedSource = params.get('source');
  const sourceFilter =
    browsing && requestedSource && offeredSources.has(requestedSource as CapabilityOrigin)
      ? (requestedSource as CapabilityOrigin)
      : '';
  const showsOrigin = (origin: CapabilityOrigin) => !sourceFilter || sourceFilter === origin;
  const sourceTerm = search.trim().toLocaleLowerCase();
  const readEnterprise =
    !showGuide &&
    !!query.data?.connections.enterprise &&
    !collaboration &&
    isLocalOwner(user) &&
    category !== 'mcp' &&
    !management &&
    browsing &&
    !selected &&
    !installedOnly &&
    !frameworkOrigin &&
    !group &&
    !status &&
    showsOrigin('enterprise');
  const enterpriseDirectory = useEnterpriseCapabilityCatalog({
    kind: category === 'mcp' ? 'agents' : category,
    enabled: readEnterprise,
    search: sourceTerm,
    language
  });
  const enterpriseIssue =
    readEnterprise && sourceFilter === 'enterprise' && enterpriseDirectory.status !== 'ready';
  const loadingPlugins = desktopPlugins && query.isPending;
  const catalogReady = !loadingPlugins && Boolean(query.data || resources.data);
  const external = category === 'agents' ? externalDirectory?.records : undefined;
  const localCandidates = external?.filter((agent) => !installedOnly || agent.installed);
  const selectedProtocol = group?.startsWith('protocol:') ? group.slice('protocol:'.length) : null;
  const showLocal =
    !!externalDirectory &&
    browsing &&
    category === 'agents' &&
    showsOrigin('user') &&
    (!group || group === 'local' || !!selectedProtocol);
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
  const registered = category === 'agents' ? (registrations.query.data ?? []) : [];
  const ownedAgents = listAuthoredAgents
    ? (authoredAgents.data ?? [])
        .filter((row) => row.createdBy === user.id)
        .map((row) => assetDisplayView(row, language))
    : [];
  // What the user authored or connected on this host is theirs.
  const authoredRows =
    browsing &&
    showsOrigin('user') &&
    (!installedOnly || management) &&
    !status &&
    (!group || group === 'created')
      ? ownedAgents.filter((row) =>
          [row.name, row.description].some((text) =>
            text?.toLocaleLowerCase().includes(search.trim().toLocaleLowerCase())
          )
        )
      : [];
  const registeredRows =
    browsing &&
    showsOrigin('user') &&
    (!status || status === 'registered') &&
    (!group || !!selectedProtocol)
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
  // The installed list is the "已安装" view's content, never a block inside the browse page.
  const showInstalledSkills = category === 'skills' && !!user && installedOnly;
  const installedSkillRows = showInstalledSkills
    ? installedSkills.filter(
        (row) =>
          showsOrigin(row.origin) &&
          (!frameworkOrigin || row.packageId === frameworkOrigin) &&
          (!group || group === row.group) &&
          (!status || row.state === status) &&
          [
            row.name,
            row.description,
            row.source,
            capabilityOriginLabel(row.origin),
            row.slug,
            row.remoteAssetId,
            row.plugin,
            ...row.versions.map((v) => v.label)
          ].some((value) => value.toLocaleLowerCase().includes(sourceTerm))
      )
    : [];
  const selectedSource = selected
    ? installedSkills.find(
        (row) =>
          row.plugin === selected &&
          (row.plugin.startsWith('skill:') ||
            (row.builtin && (!params.get('member') || row.member === params.get('member'))))
      )
    : undefined;
  // Builtin skills without a shipped package (resident agents, host bundles) have no plugin
  // detail to fall back to; their record lives in this skill catalog.
  const installedSkillHref = (row: InstalledSkillRow) =>
    row.builtin && !standardPackages.some((pkg) => pkg.packageKey === row.plugin)
      ? capabilityHref(
          params,
          {
            plugin: row.plugin,
            installation: null,
            member: row.member,
            packageId: null,
            tab: null,
            external: null,
            service: null
          },
          base
        )
      : row.builtin
        ? pluginMemberHref(row.plugin, 'skill', { member: row.member })
        : capabilityHref(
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
  const inventoryCandidates =
    category === 'mcp' || (installedOnly && !showInstalledSkills)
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
  const showCreatedSkills =
    skillRegistry && !!user && showsOrigin('user') && matchesGroup('created');
  const originPackage =
    frameworkOrigin && packages.find((pkg) => pkg.packageId === frameworkOrigin);
  const independentOrigin =
    originPackage &&
    (isLocalSkillPackage(originPackage.packageKey) ||
      installedSkills.some((row) => row.packageId === frameworkOrigin));
  const showFrameworkSkills =
    hasFrameworks &&
    showsOrigin('user') &&
    (independentOrigin || (skillDiscovery && matchesGroup('frameworks')));
  const showMcpClients = mcpView === 'discover' && matchesGroup('frameworks');
  const inventoryRows = inventoryCandidates.filter(
    (row) =>
      (category === 'mcp' || showsOrigin(row.origin)) &&
      (matchesGroup('external-skills') ||
        (mcpDirectory && group === (row.member ? 'client' : 'server'))) &&
      (!status || status === row.state) &&
      inventoryMatches(row, search)
  );
  // The browse page lists market content; the installed listing lives in the "已安装" view.
  const candidates = showInstalledSkills
    ? []
    : installedOnly
      ? installed
      : category === 'skills'
        ? catalog.filter((pkg) => pkg.resource && resources.data?.listedIds.has(pkg.packageId))
        : category === 'mcp'
          ? []
          : catalog;
  const packageStatus = (pkg: Package) => catalogStatus(installs(pkg), pkg);
  const {
    filters,
    sections: purposeSections,
    states: catalogStates
  } = catalogSections(
    candidates,
    language,
    { purpose, origin: sourceFilter, search, status, ...(desktopPlugins && { cardSummary }) },
    packageStatus
  );
  const sections = isPluginDirectory
    ? arrangePluginShelves(
        purposeSections.flatMap((section) => section.rows),
        language,
        collaboration
          ? 'collaboration'
          : desktopPlugins && search.trim() && !pluginRows
            ? 'search'
            : 'shelves'
      )
    : purposeSections;
  const cordisProduct = cordisDetail && catalog.find((pkg) => belongsToPackage(cordisDetail, pkg));
  const moduleFromProduct =
    !!cordisProduct && location.state?.fromPluginDigest === cordisProduct.digest;
  const cordisProductHref = href(
    cordisProduct?.packageKey ?? null,
    false,
    null,
    cordisProduct?.digest ?? null
  );
  const cordisRoot = cordisDetail?.rootKey
    ? cordisEntries.find((row) => row.key === cordisDetail.rootKey)
    : undefined;
  const moduleFromRoot = !!cordisRoot && location.state?.fromCordisRoot === cordisRoot.key;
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
    authoredRows.length +
    enterpriseDirectory.matches.length;
  const catalogLoading =
    browsing &&
    resultCount === 0 &&
    !(showMcpClients && registryQuery.data?.local) &&
    !(showCreatedSkills && skillRecords.createdRows.length) &&
    (query.isPending ||
      scopedCatalog.grants.loading ||
      resources.isLoading ||
      enterpriseDirectory.status === 'loading' ||
      (showLocal && !external && externalDirectory.catalog.loading) ||
      (listAuthoredAgents && authoredAgents.isLoading) ||
      (category === 'agents' && registrations.query.isLoading) ||
      (showCreatedSkills && skillRecords.created.isLoading) ||
      (showInstalledSkills && installedSkillsQuery.isLoading));
  const states = [
    ...new Set([
      ...(showInstalledSkills ? installedSkills.map((row) => row.state) : []),
      ...inventoryCandidates.map((row) => row.state),
      ...catalogStates,
      ...(registered.length ? ['registered'] : []),
      ...(externalDirectory && localCandidates
        ? localCandidates.map(externalDirectory.statusOf)
        : [])
    ])
  ];
  const groupLabels: Record<string, string> = {
    'builtin-skills': '内置技能',
    'skill-market': '已发布的技能',
    'external-skills': '从外部安装的技能',
    'installed-members': category === 'mcp' ? 'MCP 服务' : '从外部安装的技能',
    local: '本机外部智能体',
    created: category === 'agents' ? '我创建的智能体' : 'KeeCo 创建的技能',
    frameworks: category === 'mcp' ? '本机客户端' : '从外部智能体发现',
    client: '外部服务',
    server: '对外服务'
  };
  const groupLabel = (value: string) =>
    value.startsWith('protocol:')
      ? value.slice('protocol:'.length)
      : isPluginPurpose(value)
        ? pluginPurposes[value]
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
  const allCategories = { value: '', label: copy('全部分类') };
  const renderCategoryBar = (options: { value: string; label: string }[], actions?: ReactNode) =>
    options.length || group || actions ? (
      <ListToolbar divided className="plugin-catalog-tag-bar" actions={actions}>
        <MarketplaceTagFilter
          presentation={desktopPlugins ? 'catalog' : undefined}
          ariaLabel={copy('分类')}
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
  const clearFilters = () =>
    change({
      group: null,
      q: null,
      search: null,
      source: null,
      status: null,
      ...(collaboration ||
      (desktopPlugins && view === 'installed') ||
      (registry && view === 'connected')
        ? { view: null, section: null }
        : {})
    });
  const state = location.state as { pluginFocus?: string; pluginScroll?: number } | null;
  const restoration = returnedFrom?.state?.pluginFocus ? returnedFrom.state : state;
  const visit = returnedFrom?.key ?? location.key;
  const list = useRef<HTMLDivElement>(null);
  const focus = useRef<string | null>(null);
  const returnTo = (fallback: string) => {
    if (!back()) go(fallback, { replace: true, state });
  };
  const returnToDirectory = () => returnTo(href(null));
  const mcpBack = useMarketDetailBack(() => returnTo(viewHref(null)));
  useLayoutEffect(() => {
    if (selected || externalSelected || !restoration?.pluginFocus || focus.current === visit)
      return;
    const row = [
      ...(list.current?.querySelectorAll<HTMLAnchorElement>('[data-plugin-key]') ?? [])
    ].find((a) => a.dataset.pluginKey === restoration.pluginFocus);
    if (!row) return;
    focus.current = visit;
    const scroller = list.current?.closest('.capabilities-content');
    if (scroller) scroller.scrollTop = restoration.pluginScroll ?? 0;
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
    restoration,
    visit
  ]);
  const context = (key: string) => ({
    pluginFocus: key,
    pluginScroll: list.current?.closest('.capabilities-content')?.scrollTop ?? 0
  });
  const manage = (pkg: Package) => {
    const focus = selected ? state : context(pkg.packageKey);
    if (isPluginDirectory && !management) {
      const state = { ...focus, catalog: location.pathname + location.search + location.hash };
      if (!returnToList('/settings/capabilities/plugins'))
        if (!hostNavigate('/settings/capabilities/plugins', state))
          go('/settings/capabilities/plugins', { state });
    } else if (selected) openRelated(href(pkg.packageKey, true));
    else go(href(pkg.packageKey, true), { state: focus });
  };
  if (skillDirectory && requestedGroup === 'linked')
    return <Navigate replace state={state} to={capabilityHref(params, { group: null }, base)} />;
  // Section bookmarks predate the source filter: the shipped sections became KeeCo built-in, Klein's became the user's.
  const legacySources: Record<string, CapabilityOrigin> = {
    linkee: 'builtin',
    builtin: 'builtin',
    klein: 'user',
    'klein-app': 'user'
  };
  if (isPluginDirectory && requestedGroup && !group)
    return (
      <Navigate
        replace
        state={state}
        to={capabilityHref(
          params,
          { group: null, source: legacySources[requestedGroup] ?? null },
          base
        )}
      />
    );
  if (originPackage && !independentOrigin && completeSkillCatalog)
    return (
      <Navigate
        replace
        state={state}
        to={capabilityHref(
          new URLSearchParams(),
          { plugin: originPackage.packageKey, digest: originPackage.digest },
          '/market/plugins'
        )}
      />
    );
  const redirectPackage =
    isPluginDirectory && requestedPackage && catalogRedirect(requestedPackage);
  if (redirectPackage)
    return (
      <Navigate
        replace
        state={state}
        to={capabilityHref(
          params,
          {
            plugin: redirectPackage,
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
        <Navigate
          replace
          state={state}
          to={
            catalogConnectionManagementHref(
              detail.packageKey,
              component.id,
              standaloneMcp.installation.id
            ) ?? registeredMcpHref(standaloneMcp.installation.id, component.id)
          }
        />
      );
    if (isLocalSkillPackage(detail.packageKey))
      return (
        <Navigate
          replace
          state={state}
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
    return <Navigate replace state={state} to={inventoryHref(pinned)} />;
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
    return <Navigate replace state={state} to={to} />;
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
    externalDirectory && (showLocal || externalSelected) && !selected ? (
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
  const setSearch = (q: string) =>
    change({ q, search: null, ...(collaboration ? { view: null } : {}) });
  const searchField = desktopPlugins ? (
    <PluginSearch label={searchLabel} value={search} onChange={setSearch} />
  ) : (
    <div className="application-search">
      <UnifiedSearchInput
        aria-label={searchLabel}
        value={search}
        onChange={setSearch}
        placeholder={searchLabel}
      />
    </div>
  );
  const viewHref = (view: string | null, overrides: Record<string, string | null> = {}) =>
    capabilityHref(
      params,
      {
        view,
        section: null,
        group: null,
        status: null,
        ...(skillDirectory ? { origin: null } : {}),
        ...(mcpDirectory ? { panel: null, panelQuery: null } : {}),
        ...overrides
      },
      base
    );
  const communityAction = {
    label: canBrowseCommunity ? '浏览灵玑社区' : '关联社区账号',
    // An unlinked account authorizes in place; browsing the community still changes views.
    run: () => {
      if (!connection) return;
      if (!canBrowseCommunity) return setCommunityDrawer(true);
      setSource(false);
      go(viewHref('community'));
    }
  };
  // 技能注册中心默认视图的三节形态：本机 / KeeCo 内置 / 社区；其余筛选态保持
  // 单列过滤视图，三节的「查看更多」跳到对应过滤视图。
  const skillsThreeSection =
    skillDirectory &&
    !mobile &&
    !management &&
    skillRegistry &&
    !selected &&
    !community &&
    !search.trim() &&
    !group &&
    !status &&
    !sourceFilter &&
    !frameworkOrigin &&
    !params.has('guide');
  const skillsMore = (onClick: () => void) => (
    <Button type="text" className="capability-section-more" onClick={onClick}>
      {copy('查看更多')}
    </Button>
  );
  const sourceOptions = [
    { value: '', label: copy('全部') },
    ...presentOriginOptions(offeredSources)
  ];
  // A source and the installed view answer different questions, so choosing one keeps the other.
  const installedView = view === 'installed' && !management && !frameworkOrigin;
  const showBanner =
    desktopPlugins &&
    !pluginRows &&
    !installedView &&
    !community &&
    !sourceFilter &&
    !group &&
    !search &&
    !status &&
    candidates.some(isCollaborationPlugin);
  const filteredPlugins =
    desktopPlugins &&
    !search &&
    !group &&
    !pluginRows &&
    !community &&
    !collaboration &&
    (status ||
      (sourceFilter && installedView) ||
      sourceFilter === 'enterprise' ||
      (sourceFilter === 'community' && !canBrowseCommunity));
  const emptyInstalled =
    desktopPlugins &&
    (installedView || pluginRows) &&
    !search &&
    !group &&
    !status &&
    !sourceFilter;
  const sourceOnly =
    !!sourceFilter && !search && !group && !status && !installedView && !pluginRows;
  const connectedEnterpriseSource = readEnterprise && sourceFilter === 'enterprise';
  const defaultSourceEmptyTitle = sourceFilter
    ? sourceEmptyTitles[sourceFilter][category]
    : undefined;
  const sourceEmptyTitle = connectedEnterpriseSource
    ? copy('当前账号暂无可用的企业{{v0}}', { v0: copy(label) })
    : defaultSourceEmptyTitle && copy(defaultSourceEmptyTitle);
  const canEditAgent =
    !!user &&
    hasPermission(user.roles, 'agent.manage') &&
    !user.unavailableFeatures?.includes('agentCatalog');
  const openEnterpriseConnection = () => go(catalogAccountConnectionHref('enterprise'));
  // The one next step of an empty state is the view's primary action.
  const sourceEmptyAction = (origin: CapabilityOrigin) =>
    origin === 'community' && connection ? (
      <PrimaryActionButton onClick={communityAction.run}>
        {copy(communityAction.label)}
      </PrimaryActionButton>
    ) : origin === 'enterprise' && connectedEnterpriseSource ? (
      <Button
        loading={enterpriseDirectory.refreshing}
        onClick={() => void enterpriseDirectory.refresh()}
      >
        {copy('刷新企业资源')}
      </Button>
    ) : origin === 'user' && category === 'agents' ? (
      canEditAgent ? (
        <PrimaryActionButton onClick={() => go(marketAgentEditorHref())}>
          {copy('创建智能体')}
        </PrimaryActionButton>
      ) : undefined
    ) : origin === 'user' && canImport ? (
      <PrimaryActionButton onClick={() => setImporting(true)}>
        {copy('本地导入')}
      </PrimaryActionButton>
    ) : undefined;
  const openSource = (value: string) =>
    change({
      source: value || null,
      group: null,
      section: null,
      ...(installedView ? {} : { view: null }),
      ...(value || desktopPlugins ? {} : { status: null })
    });
  const mcpPageTitle =
    mcpView === 'discover' ? copy('发现 MCP') : mcpView === 'calls' ? copy('最近调用来源') : null;
  const discoverFilters = { group: 'frameworks', origin: null, q: null, search: null };
  const openMcpView = (target: 'discover' | 'calls') =>
    go(viewHref(target, target === 'discover' ? discoverFilters : {}), {
      state: mcpPageTitle ? location.state : marketDetailOrigin(location)
    });
  const searchInToolbar = mobile && !management && !mcpPageTitle;
  const recentCalls = mcpDirectory && !mcpPageTitle && (
    <IconButton
      label={copy('最近调用来源')}
      icon={<History size={18} aria-hidden />}
      onClick={() => openMcpView('calls')}
    />
  );
  const mcpSource = group === 'client' || group === 'sources' ? group : '';
  const mcpDirection = group === 'in' || group === 'out' ? group : '';
  const filterMcpRegistry = (source: string, connected: boolean) =>
    change({
      view: null,
      section: null,
      group: source || null,
      status: connected ? 'connected' : null,
      panel: null,
      panelQuery: null
    });
  const mcpToolbar = !mcpPageTitle ? (
    <ListToolbar
      divided
      className="plugin-catalog-tag-bar mcp-registry-filters"
      actions={
        <>
          <label className="mcp-connected-filter">
            {copy('仅显示已连接')}
            <Switch
              aria-label={copy('仅显示已连接')}
              checked={mcpConnected}
              onChange={(checked) => filterMcpRegistry(mcpSource, checked)}
            />
          </label>
          {!searchInToolbar && recentCalls}
        </>
      }
    >
      {searchInToolbar && (
        <div className="plugin-directory-search">
          {searchField}
          {recentCalls}
        </div>
      )}
      <MarketplaceTagFilter
        ariaLabel={copy('来源')}
        value={mcpSource}
        options={[
          { value: '', label: copy('全部') },
          { value: 'client', label: copy('外部服务') },
          ...(registryQuery.data?.local || mcpSource === 'sources'
            ? [{ value: 'sources', label: copy('客户端配置') }]
            : [])
        ]}
        onChange={(value) => filterMcpRegistry(value, mcpConnected)}
      />
    </ListToolbar>
  ) : mcpView === 'calls' ? (
    <ListToolbar divided className="plugin-catalog-tag-bar">
      <MarketplaceTagFilter
        ariaLabel={copy('调用方向')}
        value={mcpDirection}
        options={[
          { value: '', label: copy('全部') },
          { value: 'in', label: copy('入站') },
          { value: 'out', label: copy('出站') }
        ]}
        onChange={(value) => change({ group: value || null })}
      />
    </ListToolbar>
  ) : null;
  const CatalogHeader = management ? PageHeader : CapabilityCatalogHeader;
  const detailError =
    category === 'plugins' &&
    detail &&
    !detail.resource &&
    !memberPanel &&
    !cordisDetail &&
    !bundledCatalogOwnsLifecycle(detail) &&
    error;
  const catalogFeedback = (
    <>
      {error && !detailError && (
        <StatusNotice as="p" tone="error" role="alert">
          {error}
        </StatusNotice>
      )}
      {(browsing || registry) && query.isError && (
        <LoadFailure title={copy('无法读取目录')} onRetry={query.refetch} />
      )}
      {permission.isEnabled && permission.isError && (
        <LoadFailure title={copy('无法读取导入权限')} onRetry={permission.refetch} />
      )}
      {scopedCatalog.grants.error && (
        <LoadFailure
          title={copy('暂时无法读取管理授权，请重试。')}
          onRetry={scopedCatalog.grants.reload}
        />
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
    </>
  );
  const addMenu = (
    <CapabilityAddMenu
      category={category}
      externalDialogOpen={importing || !!connectorOpen}
      busy={busy}
      canImport={canImport}
      directory={registrations}
      onAgentAdded={() =>
        change({
          group: null,
          status: null,
          q: null,
          search: null,
          source: null,
          view: null,
          section: null
        })
      }
      onImport={() => setImporting(true)}
      onMarket={() => setSource(true)}
      onMcpConnect={() => setConnectorOpen(true)}
      onDiscoverSkills={skillDirectory ? () => go(viewHref('discover')) : undefined}
      communityAction={category !== 'mcp' ? communityAction : undefined}
      onDiscover={
        mcpDirectory && registryQuery.data?.local
          ? () => openMcpView('discover')
          : skillDirectory && hasFrameworks
            ? () =>
                go(
                  viewHref('discover', {
                    ...discoverFilters,
                    panel: null,
                    panelQuery: null
                  }),
                  {
                    state: location.state
                  }
                )
            : undefined
      }
    />
  );
  const page = showGuide ? (
    <ProPageContainer
      title={false}
      className="application-store plugin-library-page plugin-catalog-surface"
    >
      <PluginGuidePage params={params} packages={catalog} statusOf={packageStatus} />
    </ProPageContainer>
  ) : externalSelected ? (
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
      {selected && catalogFeedback}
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
            onBack={() => {
              if (moduleFromRoot) returnTo(href(cordisRowKey(cordisRoot)));
              else returnTo(moduleFromProduct ? cordisProductHref : href(null));
            }}
          />
        ) : selectedSource ? (
          <InstalledSkillRecord
            key={selectedSource.key}
            row={
              // A host-bundled builtin skill has no client-readable revision document, so the
              // record keeps the version label without a document section.
              selectedSource.builtin
                ? {
                    ...selectedSource,
                    versions: selectedSource.versions
                      .slice(0, 1)
                      .map(({ label }) => ({ label, selections: [] }))
                  }
                : selectedSource
            }
            busy={busy}
            onEnable={toggleInstalledSkill}
            onBack={returnToDirectory}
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
            onDetail={() => openRelated(href(detail.packageKey, false))}
            installations={resourceInstalls(detail).filter(
              (row) => !params.has('installation') || row.id === params.get('installation')
            )}
            scope={resourceScope}
            onBack={returnToDirectory}
          />
        ) : pinned && inventoryCategory === 'skills' ? (
          <StandaloneSkillRecord
            key={pinned.key}
            row={pinned}
            onInstall={() => void installPackage(pinned.pkg)}
            busy={busy || query.isError}
            installation={installationControl(pinned.installationId)}
            onEnable={(enabled) => enableInventory(pinned, enabled)}
            onBack={returnToDirectory}
          />
        ) : detail && inventoryCategory && legacyMembers.length ? (
          <>
            <Button onClick={returnToDirectory}>{copy(labels.back)}</Button>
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
          <ScopedCatalogContext.Provider value={scopedCatalog}>
            <PluginLibraryRecord
              key={JSON.stringify([selected, management, pluginSettings])}
              pkg={detail}
              onBusyChange={setBusy}
              actionFailure={detailError ? failure : undefined}
              onActionFailure={(issue) =>
                setFailure(issue ? { ...issue, page: location.key } : undefined)
              }
              needsSessionGrant={needsSessionGrant(detail)}
              updateAvailable={
                updateKeys.has(detail.packageKey) &&
                standardPackages.some(
                  (pkg) => pkg.packageKey === detail.packageKey && pkg.digest === detail.digest
                )
              }
              category={category}
              installations={installs(detail)}
              {...(pinnedSettings &&
                selectedInstall && { pinnedInstallation: selectedInstall.installation.id })}
              management={management || pluginSettings}
              onBack={
                pluginSettings
                  ? () => returnTo(capabilityHref(params, { panel: null }, base))
                  : returnToDirectory
              }
              onManage={() => {
                if (pluginSettings) return;
                if (isPluginDirectory)
                  openRelated(capabilityHref(params, { panel: 'settings' }, base));
                else manage(detail);
              }}
              onDetail={() => openRelated(href(detail.packageKey, false))}
              onInstall={(endpoint) => void installPackage(detail, endpoint)}
              builtinEnablement={builtinEnablement(detail, pluginName(detail, language))}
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
            />
          </ScopedCatalogContext.Provider>
        ) : selectionQuery.isError ? (
          <Button onClick={returnToDirectory}>{copy('返回目录')}</Button>
        ) : selectionQuery.isFetching || scopedCatalog.grants.loading ? (
          <MarketDetailLoading
            onBack={returnToDirectory}
            label={copy(labels.back)}
            title={copy('正在读取目录')}
          />
        ) : (
          <ContentState
            title={copy('找不到此资源')}
            actions={<Button onClick={returnToDirectory}>{copy('返回目录')}</Button>}
          />
        )
      ) : desktopPlugins && importing ? (
        catalogFeedback
      ) : desktopPlugins && source && canImport ? (
        <>
          {catalogFeedback}
          <PluginMarketSource
            busy={busy}
            operate={operate}
            install={install}
            onBack={() => setSource(false)}
            communityAction={connection ? communityAction : undefined}
          />
        </>
      ) : (
        <div
          ref={list}
          className="plugin-directory"
          data-catalog={desktopPlugins ? (pluginRows ? 'list' : 'cards') : undefined}
          onKeyDown={(event) => {
            if (
              !desktopPlugins ||
              event.key !== 'Escape' ||
              event.defaultPrevented ||
              event.nativeEvent.isComposing ||
              !(event.target instanceof Element) ||
              !event.target.closest('.capabilities-main') ||
              event.target.closest('[role="dialog"], [role="menu"], [aria-expanded="true"]')
            )
              return;
            if (search) setSearch('');
            else if (pluginRows) change({ layout: null });
            else if (collaboration || status || sourceFilter || installedView) clearFilters();
            else return;
            event.preventDefault();
          }}
        >
          {management ? (
            <CatalogHeader
              title={copy('已安装{{v0}}', { v0: copy(label) })}
              actions={
                <Button
                  variant="outlined"
                  onClick={() => {
                    if (!returnToList(`/market/${category}`))
                      go(href(null, false), { state: marketDetailOrigin(location) });
                  }}
                >
                  {copy('浏览目录')}
                </Button>
              }
            />
          ) : (
            <PageHeader
              className="catalog-page-header plugin-catalog-heading"
              title={
                mcpPageTitle ??
                copy(
                  skillDirectory
                    ? '技能注册中心'
                    : category === 'mcp'
                      ? 'MCP 注册中心'
                      : labels.title
                )
              }
              description={!mobile ? copy(labels.about) : undefined}
              leading={
                installedManage ? (
                  <MarketDetailBack
                    placement="heading"
                    label={copy('返回市场')}
                    onBack={() => go(viewHref(null))}
                  />
                ) : (
                  mcpPageTitle && (
                    <MarketDetailBack placement="heading" onBack={() => returnTo(viewHref(null))} />
                  )
                )
              }
              back={mcpPageTitle ? mcpBack : undefined}
              actions={
                mcpPageTitle ? (
                  mobile ? undefined : (
                    <>
                      {addMenu}
                      <Button
                        variant="outlined"
                        onClick={() => go(installedManagementHref('plugins'))}
                      >
                        {copy('管理')}
                      </Button>
                    </>
                  )
                ) : mobile ? undefined : (
                  <>
                    {addMenu}
                    <Button
                      variant="outlined"
                      onClick={() => go(installedManagementHref('plugins'))}
                    >
                      {copy('管理')}
                    </Button>
                  </>
                )
              }
              primaryAction={mobile && !mcpPageTitle && addMenu}
            />
          )}
          {!mobile && !management && (
            <CatalogAnchorBar
              bar={
                installedManage ? (
                  <>
                    <InstalledCapabilityTabs
                      category={managementTab!}
                      counts={installedCounts.counts}
                      onChange={(tab) => go(installedManagementHref(tab))}
                    />
                    <div className="plugin-catalog-sticky-search">{searchField}</div>
                  </>
                ) : (
                  <>
                    <ViewTabs
                      id="plugin-catalog-sections"
                      label={copy('能力分类')}
                      value={category}
                      onChange={(key) => {
                        if (key !== category) go(`/market/${key}`);
                      }}
                      items={capabilitySections.map(({ key, label: sectionLabel }) => ({
                        key,
                        label: copy(sectionLabel)
                      }))}
                    />
                    <div className="plugin-catalog-sticky-search">{searchField}</div>
                  </>
                )
              }
            />
          )}
          {showBanner && (
            <CollaborationBanner
              active={collaboration}
              onToggle={() => change({ view: collaboration ? null : 'collaboration' })}
            />
          )}
          {mcpDirectory ? (
            mcpToolbar
          ) : !management ? (
            installedManage ? (
              <ListToolbar divided className="plugin-catalog-tag-bar plugin-management-filters">
                {searchInToolbar && searchField}
                <MarketplaceTagFilter
                  ariaLabel={copy('来源')}
                  value={sourceFilter || (search ? 'none' : '')}
                  options={sourceOptions}
                  onChange={openSource}
                />
                {statusFilter}
                {mcpDirectory && recentCalls}
              </ListToolbar>
            ) : (
              <ListToolbar divided={!desktopPlugins} className="plugin-catalog-tag-bar">
                {searchInToolbar && searchField}
                <MarketplaceTagFilter
                  presentation={desktopPlugins ? 'catalog' : undefined}
                  ariaLabel={copy('来源')}
                  value={
                    community
                      ? ''
                      : sourceFilter ||
                        (collaboration || pluginRows || (desktopPlugins && search) ? 'none' : '')
                  }
                  options={sourceOptions}
                  onChange={openSource}
                />
              </ListToolbar>
            )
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
                      {copy('分类')}
                      <Select
                        value={group ?? ''}
                        aria-label={copy('分类')}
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
          <LoadFailureScope>{catalogFeedback}</LoadFailureScope>
          {enterpriseIssue && (
            <EnterpriseCapabilityStatus
              directory={enterpriseDirectory}
              label={label}
              partial={resultCount > 0}
              openConnection={openEnterpriseConnection}
            />
          )}
          {showFrameworkSkills && !skillsThreeSection && (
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
          {skillsThreeSection && showCreatedSkills && (
            <CreatedSkills
              registry={skillRecords}
              frameworkOwner={hasFrameworks ? frameworkOwner : undefined}
              localOnly
              sectionTitle={copy('本机')}
              controls={skillsMore(() => go(viewHref('installed')))}
            />
          )}
          {showCreatedSkills && !skillsThreeSection && (
            <CreatedSkills
              registry={skillRecords}
              frameworkOwner={hasFrameworks ? frameworkOwner : undefined}
            />
          )}
          {source && !management && !desktopPlugins && canImport && (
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
              group={(registry ? mcpSource : mcpView === 'calls' ? mcpDirection : group) || null}
              key={JSON.stringify([...key, mcpView])}
              search={search}
              view={mcpView}
              connectedOnly={mcpConnected}
              discoverHref={viewHref('discover')}
              onClearFilters={clearFilters}
              renderConnectionControl={mcpConnectionControl}
              canRegister={canImport}
              onRegister={setConnectorOpen}
            />
          )}
          {community && connection && CommunityPluginDirectory ? (
            connection.enabled ? (
              <CommunityPluginDirectory
                category={category}
                search={search}
                clear={clearFilters}
                group={isPluginDirectory ? null : group}
                renderFilters={isPluginDirectory ? undefined : renderCategoryBar}
              />
            ) : connection.isError ? (
              <LoadFailure title={copy('无法读取社区目录')} onRetry={connection.refetch} />
            ) : connection.isLoading ? (
              <CapabilityListSkeleton heading label={copy('正在读取目录')} />
            ) : (
              <ContentState
                title={copy('请先在插件中心启用灵玑社区。')}
                actions={sourceEmptyAction('community')}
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
                {listAuthoredAgents && authoredAgents.isError && (
                  <LoadFailure
                    title={copy('无法读取我创建的智能体')}
                    onRetry={authoredAgents.refetch}
                  />
                )}
                {authoredRows.length > 0 && (
                  <CapabilityList
                    title={copy('我创建的智能体')}
                    heading={resultCount !== authoredRows.length}
                  >
                    {authoredRows.map((row) => (
                      <CapabilityListItem
                        key={row.id}
                        name={row.name}
                        icon={<Bot size={18} />}
                        meta={copy('我创建的')}
                        description={row.description ?? ''}
                        link={{
                          to: marketAgentEditorHref(row.id),
                          'aria-label': row.name,
                          'aria-description': [copy('我创建的'), row.description]
                            .filter(Boolean)
                            .join(' · '),
                          state: marketDetailOrigin(location)
                        }}
                      />
                    ))}
                  </CapabilityList>
                )}
                <ProtocolAgentsList agents={registeredRows} directory={registrations} />
                {externalAgents}
                <CatalogGroup
                  wrap={skillsThreeSection}
                  label={copy('KeeCo 内置')}
                  controls={skillsMore(() => go(viewHref(null, { source: 'builtin' })))}
                >
                  {skillsThreeSection && showCreatedSkills && (
                    <CreatedSkills
                      registry={skillRecords}
                      frameworkOwner={hasFrameworks ? frameworkOwner : undefined}
                      authoredOnly
                    />
                  )}
                  {readEnterprise && (
                    <EnterpriseCapabilityRows
                      key={category}
                      kind={category}
                      directory={enterpriseDirectory}
                      heading={
                        sourceFilter !== 'enterprise' ||
                        resultCount > enterpriseDirectory.matches.length
                      }
                    />
                  )}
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
                      heading={copy(installedOnly ? '已安装' : 'MCP 服务')}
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
                  {sections.map(({ key, label, rows }) => (
                    <CapabilityList
                      key={key}
                      title={copy(label)}
                      heading={sections.length > 1}
                      controls={
                        desktopPlugins && <span className="plugin-group-count">{rows.length}</span>
                      }
                    >
                      {rows.map(({ name, pkg }) => {
                        const keywords =
                          isPluginDirectory && !pkg.localizedTags
                            ? []
                            : packageKeywords(pkg, category, language);
                        const installations = installs(pkg);
                        const hasInstall = installations.length > 0;
                        const cardInstalled = Boolean(
                          pkg.platformState || pkg.runtimeControl || hasInstall
                        );
                        const grantRequired = needsSessionGrant(pkg);
                        const enablement = builtinEnablement(pkg, name);
                        const summary = cardSummary(pkg);
                        const needsAccount =
                          desktopPlugins &&
                          pkg.packageKey === communityPackage &&
                          connection?.needsAccount;
                        const scoped = scopedCatalog.presentation.get(pkg.packageKey);
                        const updateAvailable = scoped?.update || updateKeys.has(pkg.packageKey);
                        const cardHref = href(
                          pkg.packageKey,
                          management,
                          null,
                          null,
                          desktopPlugins && packageOrigin(pkg) === 'builtin'
                            ? packageDisplay(pkg)?.detailParams
                            : undefined
                        );
                        const framedIcon =
                          desktopPlugins &&
                          (pkg.packageKey === communityPackage ||
                            !!pkg.declaredConnections?.length);
                        const mark = <PluginMark pkg={pkg} />;
                        const availability = (
                          <>
                            {grantRequired && (
                              <PluginCatalogStatus state="enterprise-grant-required" />
                            )}
                            {updateAvailable && <PluginCatalogStatus state="update-available" />}
                            {desktopPlugins &&
                              !pluginRows &&
                              !pkg.platformState &&
                              hasInstall &&
                              !grantRequired &&
                              !updateAvailable && (
                                // A visual marker only: the card link's name stays the name.
                                <span aria-hidden="true">
                                  <PluginCatalogStatus state="installed" />
                                </span>
                              )}
                          </>
                        );
                        // The card's session reference: the same launch prompt the detail menu's trial uses.
                        const catalogExample =
                          !grantRequired &&
                          !pkg.platformState &&
                          hasInstall &&
                          activePackageInstall(pkg, installations)
                            ? packageExamples(pkg)[0]
                            : undefined;
                        const panelPlugin = {
                          packageKey: pkg.packageKey,
                          hostKey: pkg.hostKey ?? pkg.builtin,
                          installationIds: installations.map((row) => row.installation.id)
                        };
                        return (
                          <CapabilityListItem
                            key={pkg.packageKey}
                            name={name}
                            icon={
                              framedIcon ? (
                                <span className="plugin-account-mark">{mark}</span>
                              ) : (
                                mark
                              )
                            }
                            focusKey={pkg.packageKey}
                            link={{
                              to: cardHref,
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
                                go(cardHref, { state: context(pkg.packageKey) });
                              }
                            }}
                            description={
                              desktopPlugins ? pluginSummary(summary, language) : summary
                            }
                            status={
                              <>
                                {needsAccount && !pluginRows && (
                                  <span className="plugin-needs-account">{copy('待配置')}</span>
                                )}
                                {desktopPlugins && availability}
                              </>
                            }
                            interactiveMeta={desktopPlugins && keywords.length > 3}
                            meta={
                              (!desktopPlugins && (grantRequired || updateAvailable)) ||
                              keywords.length ? (
                                <>
                                  {!desktopPlugins && availability}
                                  {keywords.length > 0 &&
                                    (desktopPlugins ? (
                                      <PluginTags keywords={keywords} />
                                    ) : (
                                      <GlobalTagList
                                        labels={keywords}
                                        max={isPluginDirectory ? 3 : 2}
                                        size="small"
                                      />
                                    ))}
                                </>
                              ) : undefined
                            }
                            actions={
                              <>
                                {pluginRows && (
                                  <span className="plugin-row-source">
                                    {scoped?.source ??
                                      (key === 'linkee'
                                        ? copy('灵玑')
                                        : packageOrigin(pkg) === 'builtin'
                                          ? copy('KeeCo 内置')
                                          : capabilityOriginLabel(packageOrigin(pkg)))}
                                    {needsAccount && <> · {copy('待配置')}</>}
                                  </span>
                                )}
                                {/* Market cards carry three states only: a light
                                  install button before installation, `use`, or the
                                  installed switch/marker; uninstall stays on the
                                  management page. */}
                                {desktopPlugins &&
                                  !pluginRows &&
                                  !grantRequired &&
                                  !cardInstalled && (
                                    <Button
                                      variant="outlined"
                                      className="plugin-card-install"
                                      disabled={busy || query.isError}
                                      onClick={() => {
                                        if (pkg.resource)
                                          go(href(pkg.packageKey, false), {
                                            state: location.state
                                          });
                                        else installPackage(pkg);
                                      }}
                                    >
                                      {copy('安装')}
                                    </Button>
                                  )}
                                {desktopPlugins &&
                                  !pluginRows &&
                                  catalogExample &&
                                  !pkg.platformState && (
                                    <Button
                                      type="text"
                                      className="plugin-card-use"
                                      disabled={busy || query.isError}
                                      onClick={() => {
                                        // Inside the market main tab the private
                                        // router owns no /session route; hand the
                                        // launch to the host router.
                                        if (
                                          !hostNavigate('/session', {
                                            launchPrompt: catalogExample
                                          })
                                        )
                                          go('/session', {
                                            state: { launchPrompt: catalogExample }
                                          });
                                      }}
                                    >
                                      {copy('使用')}
                                    </Button>
                                  )}
                                {!(desktopPlugins && !pluginRows && !grantRequired) &&
                                  !pkg.platformState &&
                                  hasInstall && (
                                    <PluginMarketActions
                                      needsSessionGrant={grantRequired}
                                      name={name}
                                      pkg={pkg}
                                      hideTrial={desktopPlugins && !pluginRows && !!catalogExample}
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
                                {isPluginDirectory &&
                                  homePanels.some((panel) =>
                                    favoriteOwnsPanel(panelPlugin, panel)
                                  ) && (
                                    <PluginHomeFavoriteButton
                                      {...panelPlugin}
                                      name={name}
                                      nameZh={pluginName(pkg, 'zh-CN')}
                                      nameEn={pluginName(pkg, 'en-US')}
                                      icon={pkg.icon}
                                    />
                                  )}
                                {pkg.platformState &&
                                  (!enablement ||
                                    !['active', 'installed_disabled'].includes(
                                      pkg.platformState
                                    )) && (
                                    <PluginCatalogStatus
                                      state={pkg.platformState}
                                      label={scoped?.status}
                                    />
                                  )}
                                {!desktopPlugins && !cardInstalled && !enablement && (
                                  <IconButton
                                    presentation="catalog-install"
                                    label={copy('安装{{v0}}', { v0: name })}
                                    icon={<Plus size={18} />}
                                    disabled={busy || query.isError}
                                    onClick={() =>
                                      pkg.resource
                                        ? go(href(pkg.packageKey, false), { state: location.state })
                                        : void installPackage(pkg)
                                    }
                                  />
                                )}
                                {enablement}
                                {!pkg.resource &&
                                  !enablement &&
                                  !bundledCatalogOwnsLifecycle(pkg) &&
                                  preferredInstall(installations) && (
                                    <PluginEnableSwitch
                                      catalog={desktopPlugins}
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
                                    <PluginActivationSwitch
                                      confirmDisable={desktopPlugins && 'catalog'}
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
                                {pluginRows && (
                                  <img className="plugin-row-chevron" src={chevron} alt="" />
                                )}
                              </>
                            }
                          />
                        );
                      })}
                    </CapabilityList>
                  ))}
                </CatalogGroup>
                {skillsThreeSection &&
                  (canBrowseCommunity &&
                  connection?.enabled &&
                  communityStatusData &&
                  CommunityAccount &&
                  CommunitySectionDirectory ? (
                    <section className="capability-list-section" aria-label={copy('社区')}>
                      <header>
                        <h2>{copy('社区')}</h2>
                        <CommunityAccount
                          chipOnly
                          key={JSON.stringify([
                            category,
                            authSubjectId(user),
                            user?.tenantId,
                            communityStatusData.settingsUrl,
                            communityStatusData.account?.id
                          ])}
                          category="skills"
                          status={communityStatusData}
                          reload={() => communityStatus.refetch()}
                        />
                      </header>
                      <CommunitySectionDirectory
                        category="skills"
                        search={search}
                        clear={clearFilters}
                        group={null}
                        section={{ limit: 5, onViewMore: () => go(viewHref('community')) }}
                      />
                    </section>
                  ) : connection?.isLoading ? (
                    <CapabilityListSkeleton label={copy('正在读取社区目录')} />
                  ) : connection?.isError ? (
                    <LoadFailure
                      title={copy('无法读取社区授权状态')}
                      onRetry={() => connection.refetch()}
                    />
                  ) : (
                    <section className="capability-list-section" aria-label={copy('社区')}>
                      <header>
                        <h2>{copy('社区')}</h2>
                      </header>
                      <ContentState
                        title={copy('关联社区账号后可浏览灵玑社区技能。')}
                        actions={
                          <Button onClick={() => setCommunityDrawer(true)}>
                            {copy('关联社区账号')}
                          </Button>
                        }
                      />
                    </section>
                  ))}
              </div>
            )
          )}
          {catalogLoading && !(mcpView === 'discover' && registryQuery.isPending) && (
            <CapabilityListSkeleton
              heading={
                isPluginDirectory && !management && !search && !group && !status && !sourceFilter
              }
              label={copy('正在读取目录')}
            />
          )}
          {browsing &&
            !loadingPlugins &&
            !skillRegistry &&
            !management &&
            !mcpServiceList &&
            resultCount > 0 && (
              <p className="plugin-directory-count">
                {copy(isPluginDirectory ? '共 {{count}} 个插件' : '共 {{count}} 项', {
                  count: resultCount
                })}
              </p>
            )}
          {desktopPlugins &&
            browsing &&
            !loadingPlugins &&
            !community &&
            !collaboration &&
            !sourceFilter &&
            !status &&
            !installedView &&
            !pluginRows &&
            !search &&
            !group && (
              <Link className="plugin-guide-directory" to={guideHref()}>
                {copy('插件与服务')}
              </Link>
            )}
          {(collaboration || (desktopPlugins && sourceOnly && sourceFilter === 'user')) &&
            resultCount > 0 &&
            canImport && <PluginImportFooter busy={busy} onImport={() => setImporting(true)} />}
          {browsing &&
            !catalogLoading &&
            !enterpriseIssue &&
            !resultCount &&
            (category !== 'agents' || !registrations.query.isError) &&
            (!listAuthoredAgents || (!authoredAgents.isPending && !authoredAgents.isError)) &&
            (!showInstalledSkills || completeSkillCatalog) &&
            !(
              group === 'frameworks' &&
              (showFrameworkSkills || (showMcpClients && registryQuery.data?.local))
            ) &&
            (!showCreatedSkills ||
              (!skillRecords.createdRows.length &&
                !skillRecords.created.isLoading &&
                !skillRecords.created.isError)) &&
            !query.isPending &&
            !scopedCatalog.grants.loading &&
            !query.isError &&
            !resources.isError &&
            !resources.isFetching &&
            (!showLocal ||
              (externalDirectory.catalog.settled &&
                !!external &&
                !externalDirectory.catalog.error)) &&
            (filteredPlugins ? (
              <PluginFilterEmpty
                source={sourceFilter}
                status={status}
                hasSourcePlugins={candidates.some((pkg) => showsOrigin(packageOrigin(pkg)))}
                canBrowseCommunity={canBrowseCommunity}
                openEnterprise={openEnterpriseConnection}
                openCommunity={communityAction.run}
                clear={clearFilters}
              />
            ) : (
              <ContentState
                className={desktopPlugins ? 'plugin-directory-empty' : ''}
                title={
                  emptyInstalled
                    ? copy('暂无已安装的插件')
                    : sourceOnly && sourceEmptyTitle
                      ? sourceEmptyTitle
                      : copy(
                          search || group || status || sourceFilter
                            ? isPluginDirectory
                              ? '没有匹配的插件'
                              : '没有匹配的结果'
                            : skillRegistry
                              ? '暂无已登记的技能'
                              : skillDiscovery
                                ? '暂无市场技能'
                                : '此分类暂无可用内容'
                        )
                }
                description={
                  sourceOnly && connectedEnterpriseSource
                    ? copy('已查询当前连接的企业。')
                    : undefined
                }
                actions={
                  emptyInstalled ? (
                    <Button onClick={() => go(viewHref(null, { layout: null }))}>
                      {copy('查看全部插件')}
                    </Button>
                  ) : sourceOnly ? (
                    sourceFilter ? (
                      sourceEmptyAction(sourceFilter)
                    ) : null
                  ) : search || group || status || sourceFilter || collaboration ? (
                    <Button onClick={clearFilters}>{copy('清除筛选')}</Button>
                  ) : undefined
                }
              />
            ))}
        </div>
      )}
      {category === 'mcp' && connectorOpen && (
        <McpRegistrationDialog
          open
          {...(connectorOpen === true ? {} : { discovered: connectorOpen })}
          onClose={() => setConnectorOpen(null)}
          onConnected={() => {
            void query.refetch();
            void client.invalidateQueries({ queryKey: ['mcp-registry'] });
            void client.invalidateQueries({ queryKey: ['custom-mcp-connectors'] });
          }}
        />
      )}
      {runtimePlugin && (
        <RuntimePluginManagement
          pluginKey={runtimePlugin}
          onClose={() => {
            setRuntimePlugin(undefined);
            void query.refetch();
          }}
        />
      )}
      {importing && (
        <StandardPluginImportModal
          page={desktopPlugins}
          installations={query.data?.installations}
          skillOnly={skillDirectory}
          onClose={() => setImporting(false)}
          onImported={(pkg, installError) => {
            setFailure(installError ? { message: installError } : undefined);
            setImporting(false);
            go(
              capabilityHref(
                params,
                { plugin: pkg.packageKey },
                suppliesCategory(pkg, category) ? base : '/market/plugins'
              )
            );
            void refreshPluginInstallations(client, ['standard-plugin-management']);
          }}
        />
      )}
      <Drawer
        open={communityDrawer}
        overlaySize="standard"
        title={copy('灵玑社区账号')}
        onClose={() => setCommunityDrawer(false)}
      >
        {communityDrawer &&
          connection &&
          (connection.enabled ? (
            connection.authorization
          ) : connection.isError ? (
            <LoadFailure title={copy('无法读取社区授权状态')} onRetry={connection.refetch} />
          ) : (
            <ContentState
              busy={connection.isLoading}
              title={copy(
                connection.isLoading ? '正在读取社区授权状态' : '请先在插件中心启用灵玑社区。'
              )}
            />
          ))}
      </Drawer>
    </ProPageContainer>
  );
  return page;
}
