import { WorkspacePluginSwitch } from '../plugins/WorkspacePluginSwitch';
import { PluginOnlineConfiguration } from '../plugins/catalog/PluginOnlineConfiguration';
import { PluginMemberTags } from './PluginMemberTags';
import { CapabilityCatalogMark } from '@keeco/shared/icons/CapabilityCatalogMark';
import {
  CapabilityCardGrid,
  CapabilityListItem
} from '@keeco/components/advanced/market/CapabilityList';
import { DeclaredPluginCapabilities } from './DeclaredPluginCapabilities';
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
import { authSubjectId, isLocalOwner } from '@keeco/shared/auth/subject';
import { ScopedCatalogContext } from '@keeco/shared/pluginUI/scopedCatalog';
import { useContext, useRef, useState, type ReactNode } from 'react';
import { Link, useLocation, useNavigate } from 'react-router-dom';
import { marketDetailOrigin } from '@keeco/components/advanced/market/MarketDetailBack';
import { MessageCircle, Settings2, Download, BookOpen } from 'lucide-react';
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
import { isPluginReferenceUrl } from '@keeco/contracts';
import type { PluginInstallControl } from './pluginEnablement';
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
  busy
}: {
  pkg: PluginPackage;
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
  busy: boolean;
}) {
  const labels = catalogCopy[category];
  const language = useInterfaceLanguage();
  const { user } = useAuth();
  const go = useNavigate();
  const location = useLocation();
  const [headerActions, setHeaderActions] = useState<HTMLDivElement | null>(null);
  const name = pluginName(pkg, language),
    summary = localText(pkg.summary, language);
  const moreButton = useRef<HTMLButtonElement | HTMLAnchorElement>(null);
  const factsRef = useRef<HTMLElement>(null);
  const matching = installations.filter((row) => row.revision.digest === pkg.digest);
  const active = activePackageInstall(pkg, installations);
  const launch = active && category === 'plugins' && (
    <ApplicationSurface slot="plugin.launch" pluginPackage={pkg.packageKey} />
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
  const detail = bundledCatalogDetail({
    pkg,
    serverIds: servers.map((s) => s.key),
    matchingIds: matching.map((row) => row.installation.id),
    installed: pkg.platformState
      ? pkg.platformState !== 'not-installed'
      : !!pkg.runtimeControl || installations.length > 0,
    enabledId: enabled?.installation.id,
    active: pkg.runtimeControl?.active ?? (pkg.platformState === 'active' || !!active),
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
  const accountPage =
    category === 'plugins' &&
    (!!pkg.declaredConnections?.length || !!servicePanel || !!detail.accountLayout);
  const [showDetails, setShowDetails] = useState(false);
  const source = localText(pkg.source, language);
  const scoped = useContext(ScopedCatalogContext)?.presentation.get(pkg.packageKey);
  const facts = [
    { label: copy('分类'), value: categoryLabel },
    ...((!accountPage || pkg.localizedTags) && keywords.length
      ? [{ label: copy('标签'), value: keywords.join(' · ') }]
      : []),
    ...(pkg.publisher ? [{ label: copy('发布者'), value: pkg.publisher }] : []),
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
    ...((!accountPage && !pkg.platformState) || pkg.originalVersion
      ? [{ label: copy('版本'), value: pkg.originalVersion ?? copy('未声明版本') }]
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
  const sections: PluginDetailSection[] = [...(detail.leadingSections ?? [])];
  const exampleSection = examples.length
    ? {
        key: 'examples',
        label: copy('使用示例'),
        children: (
          <PluginScenarioShowcase examples={examples} {...(active ? { onTry: draft } : {})} />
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
      />
    ) : null);
  const capabilities = pkg.declaredCapabilities ?? [];
  const hasPublicActions =
    pkg.publicActions?.length ?? capabilities.some((cap) => cap.kind === 'tool');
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
  const access = hasOperationGrants ? (
    <DeclaredPluginAccessPanel
      pkg={pkg}
      installationId={enabled.installation.id}
      capabilities={protectedTools}
      readOnlyOperations={permissionOperations}
      title={accessTitle}
    />
  ) : permissionOperations.length > 0 ? (
    <PluginAccessPanel title={accessTitle} action={copy('查看权限')}>
      <PluginOperationList operations={permissionOperations} />
    </PluginAccessPanel>
  ) : null;
  const connectionAndAccess = (accounts || access) && (
    <div
      className="plugin-access-section"
      key={JSON.stringify([
        authSubjectId(user),
        user?.tenantId,
        enabled?.installation.id,
        pkg.digest
      ])}
    >
      {accounts}
      {access}
    </div>
  );
  const accessAfterEntry = !management && !accountPage && !!detail.leadingSections?.length;
  if (accessAfterEntry && connectionAndAccess) {
    sections.push({ key: 'access', children: connectionAndAccess });
  }
  const setupNotice = pkg.hostRequirement && (
    <p>{copy('请在具备此插件运行能力的 KeeCo 桌面端启用。')}</p>
  );
  if (setupNotice) sections.push({ key: 'host-setup', children: setupNotice });
  const enablePrompt = detail.enablePrompt;
  const headerEnablement =
    !management && !detail.ownsLifecycle && !enablePrompt && installations.length === 1
      ? enablement
      : undefined;
  const statusState = catalogStatus(installations, pkg);
  const status =
    (headerEnablement || (!management && builtinEnablement)) &&
    (statusState === 'active' || statusState === 'installed_disabled') ? null : (
      <PluginCatalogStatus state={statusState} label={scoped?.status} />
    );
  const updateStatus = (updateAvailable || scoped?.update) && (
    <PluginCatalogStatus state="update-available" />
  );
  const installControls = !detail.ownsLifecycle && installations.length > 0 && (
    <StandardPluginManagement
      packageKey={pkg.packageKey}
      packageId={pkg.packageId}
      {...(pinnedInstallation && { installationId: pinnedInstallation, digest: pkg.digest })}
      updateAvailable={updateAvailable}
      {...(pkg.hostRequirement ? { unavailableDigest: pkg.digest } : {})}
      headerActions={headerActions}
      enablePrompt={enablePrompt}
      hideRemove={category === 'plugins' && (!management || accountPage)}
      hideToggle={!!headerEnablement}
      showConnectionEditors={false}
    />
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
  if (hasPublicActions) {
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
  if (category === 'plugins' && !preview && exampleSection) sections.push(exampleSection);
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
    if (rows.length)
      sections.push({
        key,
        label: copy(kind === 'agent' ? '智能体' : '技能'),
        children: (
          <PluginMemberList
            pkg={pkg}
            kind={kind}
            members={rows}
            installationId={matching.length === 1 ? matching[0]!.installation.id : undefined}
          />
        )
      });
  }
  if (listedServers.length)
    sections.push({
      key: 'mcp',
      label: copy('MCP 服务'),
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
  if (packageDocs.length) {
    sections.push({
      key: 'documentation',
      label: copy('插件文档'),
      collapsible: true,
      children: (
        <PluginDocumentation presentation="reading" files={packageDocs} documentTitle={name} />
      )
    });
  } else if (!hasPublicActions && featureRows.length) {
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
  if (pkg.contents?.templateLibrary && !sections.some((section) => section.key === 'templates')) {
    sections.push({
      key: 'templates',
      label: copy('模板库'),
      children: active ? (
        <Link to={pkg.contents.templateLibrary}>{copy('打开模板库')}</Link>
      ) : (
        <p>{copy('启用插件后可使用此成员。')}</p>
      )
    });
  }
  if (category !== 'plugins' && exampleSection) sections.push(exampleSection);
  const primaryKeys = new Set([
    'host-setup',
    'agents',
    'workflows',
    ...(detail.primarySections ?? []),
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
  const showMoreActions = accountPage || !!detail.menuLinks?.length;
  const moreActions = (
    <PluginMarketActions
      triggerRef={moreButton}
      name={name}
      pkg={pkg}
      installations={installations}
      busy={busy}
      onDetail={openDetails}
      detailLabel={hasSupplementarySections ? supplementaryTitle : copy('关于插件')}
      menuLinks={detail.menuLinks}
    />
  );
  const description = detail.description ?? summary;
  if (!management && detail.runtimeView)
    return <div className="catalog-runtime-view">{detail.runtimeView}</div>;
  if (!management)
    return (
      <div
        className="plugin-record"
        data-preview={preview ? true : undefined}
        data-account-page={accountPage || undefined}
      >
        <PluginDetailLayout
          name={name}
          titleTags={
            <>
              {!accountPage && !detail.hideActiveBadges && (
                <>
                  {!scoped && <CapabilitySourceTag origin={packageOrigin(pkg)} />}
                  {status}
                </>
              )}
              {updateStatus}
            </>
          }
          icon={mark}
          publisher={accountPage ? undefined : pkg.publisher}
          onBack={onBack}
          backLabel={copy(labels.back)}
          backInlineLabel={copy(labels.name)}
          description={!preview && description !== name ? description : undefined}
          showcase={
            preview && (
              <PluginPreview
                preview={preview}
                entries={display?.examples}
                examples={examples}
                onTry={active ? draft : undefined}
                onOpen={application ? openApplication : undefined}
              />
            )
          }
          metadataLead={preview && !accessAfterEntry && connectionAndAccess}
          facts={facts}
          references={pkg.references}
          factsRef={factsRef}
          factsHeading={copy('关于')}
          actions={
            <>
              {category === 'plugins' && canOpenPlugin(pkg, installations) && (
                <WorkspacePluginSwitch packageKey={pkg.packageKey} disabled={busy} />
              )}
              {builtinEnablement}
              {application && preview && (
                <Button type="primary" onClick={() => openApplication()}>
                  {copy(preview.openLabel)}
                </Button>
              )}
              {installations.length > 0 && (
                <>
                  {launch}
                  {headerEnablement && (
                    <PluginEnableSwitch
                      row={headerEnablement}
                      name={name}
                      busy={busy}
                      onChange={onSetEnabled}
                    />
                  )}
                  <div className="plugin-header-install-slot" ref={setHeaderActions} />
                  {category !== 'plugins' && (
                    <Button variant="outlined" icon={<Settings2 size={16} />} onClick={onManage}>
                      {copy('管理')}
                    </Button>
                  )}
                </>
              )}
            </>
          }
          primaryAction={
            installations.length
              ? category !== 'plugins' &&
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
              : !builtinEnablement && !detail.ownsLifecycle && !servicePanel && install
          }
          more={(installations.length ? category === 'plugins' : showMoreActions) && moreActions}
          sections={primarySections}
        >
          {!preview && !accessAfterEntry && connectionAndAccess}
          {showDetails && hasSupplementarySections && detailSections}
          {installControls}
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
        titleTags={
          <>
            {!accountPage && status}
            {updateStatus}
          </>
        }
        facts={accountPage ? facts : []}
        references={accountPage ? pkg.references : undefined}
        factsRef={factsRef}
        factsHeading={copy('关于')}
        description={description}
        sections={sections.filter(
          (s) =>
            ['skills', 'mcp', 'shared-mcp'].includes(s.key) ||
            (accountPage && s.key === 'capabilities')
        )}
        actions={
          <>
            {detail.runtimeView && category === 'plugins' && canOpenPlugin(pkg, installations) && (
              <WorkspacePluginSwitch packageKey={pkg.packageKey} disabled={busy} />
            )}
            {builtinEnablement}
            {launch}
            <div className="plugin-header-install-slot" ref={setHeaderActions} />
            {category !== 'plugins' && (
              <Button variant="outlined" icon={<BookOpen size={16} />} onClick={onDetail}>
                {copy('查看详情')}
              </Button>
            )}
          </>
        }
        primaryAction={
          !builtinEnablement &&
          !detail.ownsLifecycle &&
          !servicePanel &&
          !installations.length &&
          install
        }
        more={showMoreActions && moreActions}
      >
        {detail.body}
        {managedService}
        {setupNotice}
        {showDetails && hasSupplementarySections && detailSections}
        {connectionAndAccess}
        {installControls}
      </PluginDetailLayout>
    </div>
  );
}
