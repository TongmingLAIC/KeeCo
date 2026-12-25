import {
  useGuides,
  GuideExample,
  GuideContent,
  catalogKey,
  WorkflowFeatures
} from './capabilities/PluginGuide';
import { PluginConnectionOverview } from '@keeco/components/advanced/market/PluginAccountRow';
import { PluginVersionSection } from '@keeco/components/advanced/market/PluginVersionSection';
import { StatusNotice } from '@keeco/components/basic/StatusNotice';
import { PluginOnlineConfiguration } from '../plugins/catalog/PluginOnlineConfiguration';
import { PluginMemberTags } from './PluginMemberTags';
import { CapabilityCatalogMark } from '@keeco/shared/icons/CapabilityCatalogMark';
import {
  CapabilityCardGrid,
  CapabilityListItem
} from '@keeco/components/advanced/market/CapabilityList';
import { DeclaredPluginCapabilities, PluginFeatureOverview } from './DeclaredPluginCapabilities';
import { DeclaredPluginAccessPanel, DeclaredPluginConnections } from './DeclaredPluginAccess';
import { PluginMemberList } from './PluginMemberList';
import { catalogCopy, type CatalogCategory } from '../workspace/capabilitySections';
import { PluginCatalogStatus, catalogStatus } from './PluginCatalogStatus';
import { pluginMemberHref, registeredMcpHref } from './capabilities/capabilityNavigation';
import { bundledCatalogDetail } from '../plugins/catalog/bundledDetail';
import { ApplicationSurface } from '../plugins/runtime';
import { ManagedPluginServicePanel } from './ManagedPluginServicePanel';
import { PluginMcpAccessSummary } from './PluginMcpAccessSummary';
import { PluginMcpSharing } from './PluginMcpSharing';
import { useAuth } from '@keeco/shared/auth';
import { useMobileForm } from '@keeco/shared/hooks/useMobileForm';
import { authSubjectId, isLocalOwner } from '@keeco/shared/auth/subject';
import { ScopedCatalogContext } from '@keeco/shared/pluginUI/scopedCatalog';
import { useContext, useRef, useState, type ReactNode } from 'react';
import { Link, useLocation, useNavigate } from 'react-router-dom';
import { marketDetailOrigin } from '@keeco/components/advanced/market/MarketDetailBack';
import {
  ChevronDown,
  ChevronRight,
  MessageCircle,
  Settings2,
  Download,
  BookOpen
} from 'lucide-react';
import { Button, Modal } from '@keeco/components/basic';
import {
  PluginDetailLayout,
  PluginDetailSectionView,
  type PluginDetailSection
} from '@keeco/components/advanced/market/PluginDetailLayout';
import { interfaceCopy as copy, useInterfaceLanguage } from '@keeco/shared/interfaceCopy';
import { applicationCatalog, type ApplicationId } from '@keeco/shared/applications/catalog';
import { PluginPreview } from '../plugins/catalog/PluginPreview';
import { PluginScenarioShowcase } from '../plugins/catalog/PluginScenarioShowcase';
import { ResourceInstallActions } from './plugin-resources/ResourceInstallActions';
import { ResourceInstallationSettings } from './plugin-resources/ResourceInstallationSettings';
import { PluginMarketActions } from './PluginMarketActions';
import type { CatalogInstall } from './capabilityInventory';
import { ProfileUnifiedConnection } from './ProfileUnifiedConnection';
import {
  PluginAccessPanel,
  PluginOperationList
} from '@keeco/components/advanced/market/PluginAccessPanel';
import { PluginDocumentation } from './PluginDocumentation';
import { pluginUsageFiles } from '../plugins/catalog/pluginUsageDocumentation';
import { StandardPluginManagement } from './StandardPluginManagement';
import { PluginEnableSwitch } from './PluginEnableSwitch';
import { PluginMark } from './PluginLibraryMark';
import { isPluginReferenceUrl, pluginPublicActions } from '@keeco/contracts';
import { pluginControlFailed, type PluginInstallControl } from './pluginEnablement';
import { packagePurpose, pluginPurposes } from './pluginDirectory';
import {
  activePackageInstall,
  canOpenPlugin,
  packageDisplay,
  packageExamples,
  componentMembers,
  pluginMembers,
  localText,
  packageKeywords,
  pluginName,
  type PluginPackage
} from './pluginLibraryPresentation';
import { capabilityOriginLabel, packageOrigin } from './capabilityOrigin';
import { CapabilitySourceTag } from './CapabilitySourceTag';

export function PluginLibraryRecord({
  pkg,
  actionFailure,
  onActionFailure,
  needsSessionGrant,
  updateAvailable = false,
  installations,
  pinnedInstallation,
  management,
  category,
  onBack,
  onDetail,
  onManage,
  onInstall,
  onSetEnabled,
  enablement,
  builtinEnablement,
  onBusyChange,
  busy
}: {
  pkg: PluginPackage;
  actionFailure?: { message: string; installationId?: string } | undefined;
  onActionFailure: (issue?: { message: string; installationId: string }) => void;
  needsSessionGrant: boolean;
  updateAvailable?: boolean;
  installations: CatalogInstall[];
  pinnedInstallation?: string;
  management: boolean;
  category: CatalogCategory;
  onBack: () => void;
  onDetail: () => void;
  onManage: () => void;
  onInstall: (endpoint?: string) => void;
  onSetEnabled?: (enabled: boolean) => void;
  enablement?: PluginInstallControl;
  builtinEnablement?: ReactNode;
  onBusyChange: (busy: boolean) => void;
  busy: boolean;
}) {
  const labels = catalogCopy[category];
  const language = useInterfaceLanguage();
  const { user } = useAuth();
  const go = useNavigate();
  const location = useLocation();
  const name = pluginName(pkg, language),
    summary = localText(pkg.summary, language);
  const moreButton = useRef<HTMLButtonElement | HTMLAnchorElement>(null);
  const documentationButton = useRef<HTMLButtonElement | HTMLAnchorElement>(null);
  const factsRef = useRef<HTMLElement>(null);
  const matching = installations.filter((row) => row.revision.digest === pkg.digest);
  const active = activePackageInstall(pkg, installations);
  const canTry = active && !needsSessionGrant;
  const launch = active && category === 'plugins' && (
    <ApplicationSurface
      slot="plugin.launch"
      pluginPackage={pkg.packageKey}
      installationId={active.installation.id}
    />
  );
  const enabled = matching.find((row) =>
    ['active', 'partially_active'].includes(row.installation.observedState)
  );
  const features = pkg.features ?? [];
  const examples = packageExamples(pkg);
  const draft = (launchPrompt: string) => go('/session', { state: { launchPrompt } });
  const host = pkg.hostKey ?? pkg.builtin;
  const display = category === 'plugins' && !management ? packageDisplay(pkg) : undefined;
  const preview = display?.preview;
  const mobile = useMobileForm();
  const overview = category === 'plugins' && !management && !mobile;
  const previewInBody = !!preview && !overview;
  const application =
    preview &&
    host &&
    Object.hasOwn(applicationCatalog, host) &&
    canOpenPlugin(pkg, installations) &&
    !user?.unavailableFeatures?.includes(preview.feature)
      ? applicationCatalog[host as ApplicationId]
      : undefined;
  const openApplication = (create = false) => {
    if (application)
      go(application.href, {
        state: {
          returnTo: location.pathname + location.search + location.hash,
          ...(create ? { create: true } : {})
        }
      });
  };
  const keywords = packageKeywords(pkg, category, language);
  const categoryLabel = copy(pluginPurposes[packagePurpose(pkg)]);
  const servicePanel = pkg.builtin && pkg.servicePanel;
  const servers = componentMembers(pkg, ['mcp-server']);
  const accountManagement = management || category === 'plugins';
  const isActive = pkg.runtimeControl?.active ?? (pkg.platformState === 'active' || !!active);
  const detail = bundledCatalogDetail({
    search: new URLSearchParams(location.search),
    pkg,
    serverIds: servers.map((s) => s.key),
    matchingIds: matching.map((row) => row.installation.id),
    installed: pkg.platformState
      ? pkg.platformState !== 'not-installed'
      : !!pkg.runtimeControl || installations.length > 0,
    enabledId: enabled?.installation.id,
    active: isActive,
    localOwner: isLocalOwner(user),
    management,
    manageAccounts: accountManagement,
    onInstall,
    onManage,
    busy,
    hostAccountConnection: <ProfileUnifiedConnection />,
    resourceControls: { Actions: ResourceInstallActions, Settings: ResourceInstallationSettings },
    renderCapabilities: (groups) => <DeclaredPluginCapabilities pkg={pkg} groupIds={groups} />
  });
  const [usageOpen, setUsageOpen] = useState(false);
  const [documentationOpen, setDocumentationOpen] = useState(false);
  const scoped = useContext(ScopedCatalogContext)?.presentation.get(pkg.packageKey);
  const guideKey =
    overview && language.startsWith('zh')
      ? scoped && pkg.platformState && detail.ownsLifecycle
        ? pkg.builtin
        : catalogKey(pkg)
      : undefined;
  const guides = useGuides(!!guideKey);
  const guide = guideKey
    ? guides.data?.find((entry) => !entry.parent && entry.key === guideKey)
    : undefined;
  const productOverview = overview ? detail.overview : undefined;
  const guided = !!guide || !!productOverview;
  const accountPage =
    category === 'plugins' &&
    (!!pkg.declaredConnections?.length || !!servicePanel || !!detail.accountLayout);
  const [expandedMembers, setExpandedMembers] = useState<string[]>([]);
  const [showDetails, setShowDetails] = useState(false);
  const source = localText(pkg.source, language);
  const tags =
    (!accountPage || pkg.localizedTags) && keywords.length
      ? [{ label: copy('标签'), value: keywords.join(' · ') }]
      : [];
  const version =
    (!accountPage && !pkg.platformState) || pkg.originalVersion
      ? [{ label: copy('版本'), value: pkg.originalVersion ?? copy('未声明版本') }]
      : [];
  const facts = [
    { label: copy('分类'), value: guide?.category ?? categoryLabel },
    ...(guide ? [{ label: copy('适用平台'), value: guide.platform }] : tags),
    ...(pkg.publisher || guide?.publisher
      ? [{ label: copy('发布者'), value: pkg.publisher ?? guide?.publisher }]
      : []),
    ...(guide ? version : []),
    {
      label: copy('来源'),
      value: (
        <>
          {scoped?.source ?? capabilityOriginLabel(packageOrigin(pkg))}
          {isPluginReferenceUrl(source) && (
            <>
              {' · '}
              <a href={source} target="_blank" rel="noopener noreferrer">
                {source}
              </a>
            </>
          )}
        </>
      )
    },
    ...(guide ? tags : version),
    ...(guide && summary && summary !== guide.summary && summary !== guide.about
      ? [{ label: copy('简介'), value: summary }]
      : [])
  ];
  const mark = <PluginMark pkg={pkg} />;
  const install = !pkg.platformState && (
    <Button
      type="primary"
      icon={<Download size={16} />}
      disabled={busy}
      onClick={() => onInstall()}
    >
      {copy('安装插件')}
    </Button>
  );
  const skills = detail.hideSkills ? [] : pluginMembers(pkg, 'skills');
  const agents = pluginMembers(pkg, 'agents');
  const listedServers = servers.filter((s) => !detail.representedServers?.includes(s.key));
  const workflows = pluginMembers(pkg, 'workflows');
  const memberCount = (count: number) =>
    overview && <span className="plugin-member-count">{count}</span>;
  const sections: PluginDetailSection[] = [...(detail.leadingSections ?? [])];
  const exampleSection = examples.length
    ? {
        key: 'examples',
        label: copy('使用示例'),
        children: (
          <PluginScenarioShowcase examples={examples} {...(canTry ? { onTry: draft } : {})} />
        )
      }
    : undefined;
  const accounts =
    (pkg.onlineConfigurationKey && pkg.configurationTenantId ? (
      <PluginOnlineConfiguration
        configurationKey={pkg.onlineConfigurationKey}
        tenantId={pkg.configurationTenantId}
      />
    ) : null) ||
    detail.accounts ||
    (pkg.declaredConnections?.length ? (
      <DeclaredPluginConnections
        pkg={pkg}
        installationId={enabled?.installation.id}
        management={accountManagement}
        catalogOverview={!!guide}
      />
    ) : null);
  const capabilities = pkg.declaredCapabilities ?? [];
  const actionCount = (pkg.publicActions ?? pluginPublicActions(capabilities)).length;
  const hasPublicActions = actionCount > 0;
  const showFeatures =
    overview &&
    !!hasPublicActions &&
    !detail.capabilitiesInDetails &&
    (!accountPage || !!pkg.capabilityGroups?.length);
  const protectedTools = capabilities.filter(
    (cap) => cap.kind === 'tool' && cap.permissions.length
  );
  const hasOperationGrants = accountManagement && enabled && protectedTools.length > 0;
  const declaredAccess =
    pkg.declaredConnections?.length && !detail.handlesDeclaredAccess
      ? capabilities.filter(
          (cap) => cap.permissions.length && !(hasOperationGrants && cap.kind === 'tool')
        )
      : [];
  // Declared permissions surface as titles only; raw ids stay with the capability
  // policy views, and operation grants cover them once tools are manageable.
  const declaredPermissionList =
    !detail.handlesDeclaredAccess && !hasOperationGrants && declaredAccess.length === 0
      ? (pkg.declaredPermissions ?? [])
      : [];
  const permissionOperations = [...declaredAccess, ...declaredPermissionList];
  const accessTitle = detail.accessTitle ?? copy('操作授权');
  const inlinePermissions = !!guide && !accounts;
  const access = hasOperationGrants ? (
    <DeclaredPluginAccessPanel
      inline={inlinePermissions}
      pkg={pkg}
      installationId={enabled.installation.id}
      capabilities={protectedTools}
      readOnlyOperations={permissionOperations}
      title={accessTitle}
    />
  ) : permissionOperations.length > 0 ? (
    <PluginAccessPanel
      title={accessTitle}
      action={copy('查看权限')}
      triggerMode={inlinePermissions ? 'link' : 'summary'}
    >
      <PluginOperationList operations={permissionOperations} />
    </PluginAccessPanel>
  ) : null;
  const accountOverview = !!(
    guide &&
    detail.accountLayout &&
    detail.accounts &&
    !detail.primaryAction
  );
  const accountContent =
    accountOverview && guide ? (
      <PluginConnectionOverview.Provider
        value={{ scope: guide.scope, permission: guide.permission }}
      >
        {accounts}
      </PluginConnectionOverview.Provider>
    ) : (
      accounts
    );
  const connectionAndAccess = !inlinePermissions && (accounts || access) && (
    <div
      className="plugin-access-section"
      key={JSON.stringify([
        authSubjectId(user),
        user?.tenantId,
        enabled?.installation.id,
        pkg.digest
      ])}
    >
      {accountContent}
      {access}
    </div>
  );
  const accessAfterEntry =
    !management && !guide && !accountPage && !!detail.leadingSections?.length;
  if (accessAfterEntry && connectionAndAccess) {
    sections.push({ key: 'access', children: connectionAndAccess });
  }
  const setupNotice = pkg.hostRequirement && (
    <p>{copy('请在具备此插件运行能力的 KeeCo 桌面端启用。')}</p>
  );
  if (setupNotice) sections.push({ key: 'host-setup', children: setupNotice });
  const enablePrompt = overview ? undefined : detail.enablePrompt;
  const headerEnablement =
    !management && !detail.ownsLifecycle && !enablePrompt && installations.length === 1
      ? enablement
      : undefined;
  const statusState = catalogStatus(installations, pkg);
  const builtinTarget =
    statusState === 'other-version' &&
    isLocalOwner(user) &&
    pkg.builtin &&
    !pkg.packageId &&
    !servicePanel &&
    !pkg.hostRequirement &&
    !detail.ownsLifecycle &&
    installations.some((row) => row.revision.components.some((part) => part.kind === 'bundle-host'))
      ? { key: pkg.builtin, digest: pkg.digest }
      : undefined;
  const status =
    (headerEnablement || (!management && builtinEnablement)) &&
    (statusState === 'active' || statusState === 'installed_disabled') ? null : (
      <PluginCatalogStatus state={statusState} label={scoped?.status} />
    );
  const versionStatus =
    updateAvailable || scoped?.update ? (
      <PluginCatalogStatus state="update-available" />
    ) : detail.hideActiveBadges ? null : (
      status
    );
  const installAction =
    !builtinEnablement &&
    !detail.ownsLifecycle &&
    !servicePanel &&
    !installations.length &&
    install;
  const installControls =
    !detail.ownsLifecycle && installations.length > 0 ? (
      <StandardPluginManagement
        packageKey={pkg.packageKey}
        packageId={pkg.packageId}
        {...(builtinTarget && { builtinTarget })}
        {...(pinnedInstallation && { installationId: pinnedInstallation, digest: pkg.digest })}
        updateAvailable={updateAvailable}
        {...(pkg.hostRequirement ? { unavailableDigest: pkg.digest } : {})}
        catalog={{
          version: pkg.originalVersion,
          digest: pkg.digest,
          status: versionStatus,
          actionFailure,
          onActionFailure,
          onBusyChange,
          busy
        }}
        enablePrompt={enablePrompt}
        hideRemove={category === 'plugins' && (!management || accountPage)}
        hideToggle={!!headerEnablement}
        showConnectionEditors={false}
      />
    ) : (
      (installAction || versionStatus || actionFailure) && (
        <PluginVersionSection
          version={pkg.originalVersion}
          status={versionStatus}
          actions={installAction}
        >
          {actionFailure && (
            <StatusNotice as="p" tone="error" role="alert">
              {actionFailure.message}
            </StatusNotice>
          )}
        </PluginVersionSection>
      )
    );
  const managedService = pkg.builtin && servicePanel && (
    <ManagedPluginServicePanel
      builtin={pkg.builtin}
      panel={servicePanel}
      installed={matching.length > 0}
      busy={busy}
      start={onInstall}
    />
  );
  if (detail.accountLayout) sections.push(...(detail.sections ?? []));
  if (hasPublicActions && !showFeatures && (!guide || detail.capabilitiesInDetails)) {
    sections.push({
      key: 'capabilities',
      label: copy('功能概览'),
      children: (
        <DeclaredPluginCapabilities
          pkg={pkg}
          compact={accountPage && !detail.capabilitiesInDetails}
        />
      )
    });
  }
  const examplesAfterMembers = overview && !preview && !detail.leadingSections?.length;
  if (category === 'plugins' && !preview && !examplesAfterMembers && exampleSection)
    sections.push(exampleSection);
  if (listedServers.length)
    sections.push({
      key: 'mcp-access',
      children: (
        <PluginMcpAccessSummary
          servers={listedServers.map((server) => ({
            key: server.key,
            name: localText(server.displayName, language)
          }))}
          installationIds={matching.map((row) => row.installation.id)}
          digest={pkg.digest}
        />
      )
    });
  for (const [key, kind, rows] of [
    ['agents', 'agent', agents],
    ['skills', 'skill', skills]
  ] as const) {
    const listKey = JSON.stringify([pkg.packageKey, pkg.digest, key]);
    const expandable = !!productOverview && rows.length > 2;
    const expanded = expandedMembers.includes(listKey);
    const label = copy(kind === 'agent' ? '智能体' : '技能');
    if (rows.length)
      sections.push({
        key,
        label,
        action: expandable ? (
          <>
            {memberCount(rows.length)}
            <Button
              className="plugin-all-features"
              type="link"
              aria-expanded={expanded}
              aria-label={
                expanded ? copy('收起{{label}}', { label }) : copy('更多{{label}}', { label })
              }
              icon={expanded ? <ChevronDown size={15} /> : <ChevronRight size={15} />}
              iconPlacement="end"
              onClick={() =>
                setExpandedMembers((keys) =>
                  expanded ? keys.filter((item) => item !== listKey) : [...keys, listKey]
                )
              }
            >
              {expanded ? copy('收起') : copy('更多')}
            </Button>
          </>
        ) : (
          memberCount(rows.length)
        ),
        children: (
          <PluginMemberList
            pkg={pkg}
            kind={kind}
            members={expandable && !expanded ? rows.slice(0, 2) : rows}
            installationId={matching.length === 1 ? matching[0]!.installation.id : undefined}
          />
        )
      });
  }
  if (listedServers.length)
    sections.push({
      key: 'mcp',
      label: copy('MCP 服务'),
      action: memberCount(listedServers.length),
      children: (
        <CapabilityCardGrid>
          {listedServers.map((item) => {
            const summary = localText(item.summary, language);
            return (
              <CapabilityListItem
                key={item.key}
                name={localText(item.displayName, language)}
                icon={<CapabilityCatalogMark category="mcp" src={item.icon} />}
                description={summary || undefined}
                meta={
                  item.localizedTags ? <PluginMemberTags tags={item.localizedTags} /> : undefined
                }
                link={{
                  state: marketDetailOrigin(location),
                  to:
                    matching.length === 1 && matching[0]!.standaloneMcp
                      ? registeredMcpHref(matching[0]!.installation.id, item.key)
                      : pluginMemberHref(pkg.packageKey, 'mcp', {
                          member: item.key,
                          installation: matching.length === 1 ? matching[0]!.installation.id : null,
                          digest: pkg.digest
                        })
                }}
              />
            );
          })}
        </CapabilityCardGrid>
      )
    });
  if (workflows.length)
    sections.push({
      key: 'workflows',
      label: copy('工作流'),
      action: memberCount(workflows.length),
      children: (
        <PluginMemberList
          pkg={pkg}
          kind="workflow"
          members={workflows}
          installationId={matching.length === 1 ? matching[0]!.installation.id : undefined}
        />
      )
    });
  if (pkg.sharesMcpTools && matching.length && !detail.ownsLifecycle) {
    sections.push({
      key: 'shared-mcp',
      children: (
        <>
          <Link
            state={marketDetailOrigin(location)}
            to={pluginMemberHref(pkg.packageKey, 'sharing', {
              installation: matching.length === 1 ? matching[0]!.installation.id : null,
              digest: pkg.digest
            })}
          >
            {copy('管理共享')}
          </Link>
          {isLocalOwner(user) && matching.length === 1 && (
            <PluginMcpSharing
              installationId={matching[0]!.installation.id}
              packageKey={pkg.packageKey}
              readOnly
            />
          )}
        </>
      )
    });
  }
  const featureRows = features.filter(
    (f) => localText(f.name, language) !== name || localText(f.summary, language) !== summary
  );
  if (!detail.accountLayout) sections.push(...(detail.sections ?? []));
  const packageDocs = pluginUsageFiles(pkg.documentationFiles ?? []).filter(
    (file) =>
      !/^(?:en\/)?(?:skills|agents|workflows)\//.test(file.path) &&
      // Older AppWeave releases declared their agent instructions as the product guide.
      !((pkg.hostKey ?? pkg.builtin) === 'appweave' && file.path === 'guides/appweave.md')
  );
  const documentation = packageDocs.length > 0 && (
    <>
      <Button
        ref={documentationButton}
        type="link"
        inline
        icon={<BookOpen size={16} aria-hidden />}
        aria-haspopup="dialog"
        onClick={() => setDocumentationOpen(true)}
      >
        {copy('插件文档')}
      </Button>
      {documentationOpen && (
        <Modal
          open
          mobileFullscreen
          overlaySize="standard"
          title={copy('插件文档')}
          footer={null}
          onCancel={() => {
            setDocumentationOpen(false);
            requestAnimationFrame(() =>
              documentationButton.current?.focus({ preventScroll: true })
            );
          }}
        >
          <PluginDocumentation presentation="reading" files={packageDocs} documentTitle={name} />
        </Modal>
      )}
    </>
  );
  if (!packageDocs.length && !hasPublicActions && featureRows.length) {
    sections.push({
      key: 'features',
      label: copy('提供的功能'),
      children: (
        <ul className="plugin-features">
          {featureRows.map((f) => (
            <li key={f.key}>
              <strong>{localText(f.name, language)}</strong>
              <p>{localText(f.summary, language)}</p>
            </li>
          ))}
        </ul>
      )
    });
  }
  if ((category !== 'plugins' || examplesAfterMembers) && exampleSection)
    sections.push(exampleSection);
  const primaryKeys = new Set([
    'host-setup',
    'agents',
    'workflows',
    ...(detail.primarySections ?? []),
    ...(overview && !detail.capabilitiesInDetails && !detail.primarySections
      ? ['examples', 'skills', 'mcp', 'mcp-access']
      : []),
    ...(servicePanel ? ['skills', 'mcp', 'shared-mcp'] : []),
    ...(!detail.capabilitiesInDetails && pkg.capabilityGroups?.length ? ['capabilities'] : [])
  ]);
  const primarySections = accountPage ? sections.filter((s) => primaryKeys.has(s.key)) : sections;
  const secondarySections = accountPage ? sections.filter((s) => !primaryKeys.has(s.key)) : [];
  const hasSupplementarySections = secondarySections.length > 0;
  const supplementaryTitle = copy('插件详情');
  const detailSections = (
    <Modal
      open
      title={supplementaryTitle}
      overlaySize="standard"
      mobileFullscreen
      footer={null}
      onCancel={() => {
        setShowDetails(false);
        requestAnimationFrame(() => moreButton.current?.focus({ preventScroll: true }));
      }}
    >
      <div className="plugin-detail-supplementary">
        {secondarySections.map((section) => (
          <PluginDetailSectionView key={section.key} section={section} />
        ))}
      </div>
    </Modal>
  );
  const openDetails = () =>
    hasSupplementarySections ? setShowDetails(true) : factsRef.current?.focus();
  const detailName = productOverview?.title ?? name;
  const showMoreActions =
    accountPage ||
    !!detail.menuLinks?.length ||
    (category === 'plugins' &&
      (!management || !!detail.runtimeView) &&
      canOpenPlugin(pkg, installations));
  const moreActions = (
    <PluginMarketActions
      triggerRef={moreButton}
      name={detailName}
      pkg={pkg}
      installations={installations}
      busy={busy}
      onDetail={openDetails}
      detailLabel={hasSupplementarySections ? supplementaryTitle : copy('关于插件')}
      menuLinks={detail.menuLinks}
      needsSessionGrant={needsSessionGrant}
    />
  );
  const description =
    productOverview?.summary ??
    guide?.summary ??
    (preview ? copy(preview.summary) : (detail.description ?? summary));
  const enableSwitch = headerEnablement &&
    headerEnablement.installation.observedState !== 'failed' &&
    !pluginControlFailed(headerEnablement.control?.phase) && (
      <PluginEnableSwitch
        catalog={overview}
        row={headerEnablement}
        name={detailName}
        busy={busy}
        onChange={onSetEnabled}
      />
    );
  const headerMenu =
    (installations.length ? category === 'plugins' : showMoreActions) && moreActions;
  const readingSections = guide
    ? primarySections.filter((section) => section.key !== 'skills' && section !== exampleSection)
    : primarySections;
  const showUsage =
    guide &&
    isActive &&
    !detail.primaryAction &&
    !productOverview &&
    !accountOverview &&
    !application &&
    !scoped;
  const showcase = preview && (
    <PluginPreview
      preview={preview}
      showSummary={previewInBody}
      entries={display?.examples}
      examples={examples}
      expandedGuide={!!guide}
      onTry={canTry ? draft : undefined}
      onOpen={application ? openApplication : undefined}
    />
  );
  if (!management && detail.runtimeView)
    return (
      <div className="catalog-runtime-view">
        {actionFailure && (
          <StatusNotice as="p" tone="error" role="alert">
            {actionFailure.message}
          </StatusNotice>
        )}
        {detail.runtimeView}
      </div>
    );
  if (!management)
    return (
      <div
        className={guide ? 'plugin-record plugin-guide-record' : 'plugin-record'}
        data-integration={guide?.section === 'integrations' || undefined}
        data-overview={overview || undefined}
        data-product-overview={guided || undefined}
        data-account-page={accountPage || undefined}
      >
        <PluginDetailLayout
          name={detailName}
          catalogOverview={overview}
          {...(guided && {
            aboutDescription: guide?.about ?? productOverview?.workflow?.about ?? summary
          })}
          status={
            needsSessionGrant && (
              <StatusNotice tone="warning">
                {copy('当前企业未授权此账号在会话中使用该插件，请联系管理员。')}
              </StatusNotice>
            )
          }
          titleTags={
            !guided &&
            !accountPage &&
            !detail.hideActiveBadges &&
            !scoped && <CapabilitySourceTag origin={packageOrigin(pkg)} />
          }
          icon={mark}
          publisher={accountPage || overview ? undefined : pkg.publisher}
          onBack={onBack}
          backLabel={copy(labels.back)}
          backInlineLabel={copy(labels.name)}
          description={!previewInBody && description !== name ? description : undefined}
          showcase={showcase}
          metadataLead={previewInBody && !accessAfterEntry && connectionAndAccess}
          facts={facts}
          references={pkg.references}
          factsRef={factsRef}
          factsHeading={copy('关于')}
          factsAction={documentation}
          actions={
            <>
              {showUsage && (
                <Button
                  type="primary"
                  className="plugin-guide-usage"
                  aria-haspopup="dialog"
                  onClick={() => setUsageOpen(true)}
                >
                  {copy('查看用法')}
                </Button>
              )}
              {overview && isActive && detail.primaryAction}
              {application && preview && (
                <Button type="primary" onClick={() => openApplication()}>
                  {copy(preview.openLabel)}
                </Button>
              )}
              {installations.length > 0 && (
                <>
                  {launch}
                  {category !== 'plugins' && (
                    <Button variant="outlined" icon={<Settings2 size={16} />} onClick={onManage}>
                      {copy('管理')}
                    </Button>
                  )}
                </>
              )}
              {builtinEnablement || enableSwitch}
            </>
          }
          primaryAction={
            installations.length > 0 &&
            category !== 'plugins' &&
            active &&
            examples[0] && (
              <Button
                type="primary"
                icon={<MessageCircle size={16} />}
                onClick={() => draft(examples[0]!)}
              >
                {copy('立即试用')}
              </Button>
            )
          }
          more={headerMenu}
          sections={readingSections}
        >
          {installControls}
          {guide && guides.data && (
            <GuideContent
              key={guide.key}
              entry={guide}
              guides={guides.data}
              usageOpen={usageOpen}
              onCloseUsage={() => setUsageOpen(false)}
              declaredCount={actionCount || undefined}
              live={{
                access: connectionAndAccess,
                examples:
                  exampleSection &&
                  primarySections.includes(exampleSection) &&
                  exampleSection.children,
                permissions: inlinePermissions && access,
                links: isActive && !needsSessionGrant ? productOverview?.featureLinks : undefined,
                operations: hasPublicActions && <DeclaredPluginCapabilities pkg={pkg} />,
                ...(!detail.hideSkills && {
                  skills: skills.map((skill) => {
                    const title = localText(skill.name, language);
                    const guideSkill = guide.skills?.find((row) => row.title === title);
                    return {
                      title,
                      ...(guideSkill?.preview && { preview: guideSkill.preview }),
                      description:
                        localText(skill.summary, language) || guideSkill?.description || title,
                      href: pluginMemberHref(pkg.packageKey, 'skill', {
                        installation:
                          matching.length === 1 ? matching[0]!.installation.id : undefined,
                        member: skill.key,
                        digest: pkg.digest
                      })
                    };
                  })
                })
              }}
            />
          )}
          {!guide &&
            showFeatures &&
            (productOverview?.workflow ? (
              <WorkflowFeatures workflow={productOverview.workflow} />
            ) : (
              <PluginFeatureOverview pkg={pkg} highlights={productOverview?.highlights} />
            ))}
          {!guide && !previewInBody && !accessAfterEntry && connectionAndAccess}
          {productOverview?.workflow && <GuideExample example={productOverview.workflow.example} />}
          {showDetails && hasSupplementarySections && detailSections}
          {detail.body}
          {managedService}
        </PluginDetailLayout>
      </div>
    );
  return (
    <div
      className="plugin-settings-record"
      data-account-settings={detail.settingsStyle || undefined}
      data-account-page={accountPage || undefined}
    >
      <PluginDetailLayout
        name={name}
        icon={mark}
        onBack={onBack}
        backLabel={copy(category === 'plugins' ? '返回插件详情' : labels.settings)}
        backInlineLabel={category === 'plugins' ? name : copy(labels.settings)}
        facts={accountPage ? facts : []}
        references={accountPage ? pkg.references : undefined}
        factsRef={factsRef}
        factsHeading={copy('关于')}
        factsAction={accountPage && documentation}
        description={description}
        sections={sections.filter(
          (s) =>
            ['skills', 'mcp', 'shared-mcp'].includes(s.key) ||
            (accountPage && s.key === 'capabilities')
        )}
        actions={
          <>
            {builtinEnablement}
            {launch}
            {category !== 'plugins' && (
              <Button variant="outlined" icon={<BookOpen size={16} />} onClick={onDetail}>
                {copy('查看详情')}
              </Button>
            )}
          </>
        }
        more={showMoreActions && moreActions}
      >
        {installControls}
        {detail.body}
        {managedService}
        {setupNotice}
        {showDetails && hasSupplementarySections && detailSections}
        {connectionAndAccess}
      </PluginDetailLayout>
    </div>
  );
}
