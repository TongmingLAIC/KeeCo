import { PluginOnlineConfiguration } from '../plugins/catalog/PluginOnlineConfiguration';
import { PluginMemberTags } from './PluginMemberTags';
import { CapabilityCatalogMark } from '@keeco/shared/icons/CapabilityCatalogMark';
import {
  CapabilityCardGrid,
  CapabilityListItem
} from '@keeco/components/advanced/market/CapabilityList';
import { DeclaredPluginCapabilities, DeclaredPluginContracts } from './DeclaredPluginCapabilities';
import { DeclaredOperationGrant, DeclaredPluginConnections } from './DeclaredPluginAccess';
import { PluginMemberList } from './PluginMemberList';
import { catalogCopy, type CatalogCategory } from '../workspace/capabilitySections';
import { PluginCatalogStatus, catalogStatus } from './PluginCatalogStatus';
import { pluginMemberHref, registeredMcpHref } from './capabilities/capabilityNavigation';
import { bundledCatalogDetail } from '../plugins/catalog/bundledDetail';
import { ManagedPluginServicePanel } from './ManagedPluginServicePanel';
import { PluginMcpAccessSummary } from './PluginMcpAccessSummary';
import { PluginMcpSharing } from './PluginMcpSharing';
import { useAuth } from '@keeco/shared/auth';
import { authSubjectId } from '@keeco/shared/auth/subject';
import { useRef, useState, type ReactNode } from 'react';
import { Link, useLocation, useNavigate } from 'react-router-dom';
import { MessageCircle, Settings2, Download, BookOpen } from 'lucide-react';
import { Button, Modal, ProductTags } from '@keeco/components/basic';
import {
  PluginDetailLayout,
  type PluginDetailSection
} from '@keeco/components/advanced/market/PluginDetailLayout';
import { interfaceCopy as copy, useInterfaceLanguage } from '@keeco/shared/interfaceCopy';
import { PluginScenarioShowcase } from '../plugins/catalog/PluginScenarioShowcase';
import { PluginMarketActions } from './PluginMarketActions';
import type { CatalogInstall } from './capabilityInventory';
import { ProfileUnifiedConnection } from './ProfileUnifiedConnection';
import {
  PluginAccessPanel,
  PluginOperationList
} from '@keeco/components/advanced/market/PluginAccessPanel';
import { PluginDocumentation } from './PluginDocumentation';
import { StandardPluginManagement } from './StandardPluginManagement';
import { PluginEnableSwitch } from './PluginEnableSwitch';
import { PluginMark } from './PluginLibraryMark';
import { isPluginReferenceUrl } from '@keeco/contracts';
import type { PluginInstallControl } from './pluginEnablement';
import {
  packagePurpose,
  pluginCatalogLabels,
  pluginCatalogPlacement,
  pluginPurposes
} from './pluginDirectory';
import {
  activePackageInstall,
  packageExamples,
  componentMembers,
  pluginMembers,
  groups,
  localText,
  packageProductTags,
  packageKeywords,
  pluginGroup,
  pluginName,
  type PluginPackage
} from './pluginLibraryPresentation';

export function PluginLibraryRecord({
  pkg,
  updateAvailable = false,
  installations,
  management,
  category,
  onBack,
  onDetail,
  onManage,
  onInstall,
  onSetEnabled,
  enablement,
  runtimeModules,
  busy
}: {
  pkg: PluginPackage;
  updateAvailable?: boolean;
  installations: CatalogInstall[];
  management: boolean;
  category: CatalogCategory;
  onBack: () => void;
  onDetail: () => void;
  onManage: () => void;
  onInstall: (endpoint?: string) => void;
  onSetEnabled?: (enabled: boolean) => void;
  enablement?: PluginInstallControl;
  runtimeModules?: ReactNode;
  busy: boolean;
}) {
  const labels = catalogCopy[category];
  const language = useInterfaceLanguage();
  const { user } = useAuth();
  const go = useNavigate();
  const [headerActions, setHeaderActions] = useState<HTMLDivElement | null>(null);
  const name = pluginName(pkg, language),
    summary = localText(pkg.summary, language);
  const moreButton = useRef<HTMLButtonElement | HTMLAnchorElement>(null);
  const factsRef = useRef<HTMLElement>(null);
  const matching = installations.filter((row) => row.revision.digest === pkg.digest);
  const active = activePackageInstall(pkg, installations);
  const enabled = matching.find((row) =>
    ['active', 'partially_active'].includes(row.installation.observedState)
  );
  const features = pkg.features ?? [];
  const examples = packageExamples(pkg);
  const draft = (launchPrompt: string) => go('/session', { state: { launchPrompt } });
  const keywords = packageKeywords(pkg, category, language);
  const categoryLabel =
    category === 'plugins'
      ? copy(pluginPurposes[packagePurpose(pkg)])
      : copy(groups[pluginGroup(pkg)]);
  const servicePanel = pkg.builtin && pkg.servicePanel;
  const servers = componentMembers(pkg, ['mcp-server']);
  const accountManagement = management || category === 'plugins';
  const detail = bundledCatalogDetail({
    pkg,
    serverIds: servers.map((s) => s.key),
    matchingIds: matching.map((row) => row.installation.id),
    installed: !!pkg.platformState || installations.length > 0,
    enabledId: enabled?.installation.id,
    active: pkg.platformState === 'active' || !!active,
    localOwner: user?.kind === 'local-owner',
    management,
    manageAccounts: accountManagement,
    onInstall,
    onManage,
    busy,
    hostAccountConnection: <ProfileUnifiedConnection />
  });
  const accountPage =
    category === 'plugins' &&
    (!!pkg.declaredConnections?.length || !!servicePanel || !!detail.accountLayout);
  const { hash } = useLocation();
  const [showDetails, setShowDetails] = useState(accountPage && hash === '#runtime-modules');
  const source = localText(pkg.source, language);
  const facts = [
    ...(category === 'plugins'
      ? [{ label: copy('分区'), value: copy(pluginCatalogLabels[pluginCatalogPlacement(pkg)]) }]
      : []),
    { label: copy(!accountPage && category === 'plugins' ? '用途' : '类别'), value: categoryLabel },
    ...((!accountPage || pkg.localizedTags) && keywords.length
      ? [{ label: copy('标签'), value: keywords.join(' · ') }]
      : []),
    ...(pkg.publisher
      ? [{ label: copy(accountPage ? '开发者' : '发布者'), value: pkg.publisher }]
      : []),
    ...(source
      ? [
          {
            label: copy('来源'),
            value: isPluginReferenceUrl(source) ? (
              <a href={source} target="_blank" rel="noopener noreferrer">
                {source}
              </a>
            ) : (
              source
            )
          }
        ]
      : []),
    ...(!accountPage || pkg.originalVersion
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
  const skills = pluginMembers(pkg, 'skills');
  const agents = pluginMembers(pkg, 'agents');
  const listedServers = servers.filter((s) => !detail.representedServers?.includes(s.key));
  const workflows = pluginMembers(pkg, 'workflows');
  const components = pkg.components.filter(
    (c) =>
      !['agent', 'agent-adapter', 'agent-skill', 'skill', 'mcp-server', 'workflow'].includes(c.kind)
  );
  const sections: PluginDetailSection[] = [];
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
  const connectionAndAccess = (accounts ||
    hasOperationGrants ||
    declaredAccess.length > 0 ||
    declaredPermissionList.length > 0) && (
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
      {(hasOperationGrants || declaredAccess.length > 0 || declaredPermissionList.length > 0) && (
        <PluginAccessPanel
          title={detail.accessTitle ?? copy('操作授权')}
          action={copy(hasOperationGrants ? '管理权限' : '查看权限')}
        >
          {declaredAccess.length > 0 && <PluginOperationList operations={declaredAccess} />}
          {declaredPermissionList.length > 0 && (
            <PluginOperationList operations={declaredPermissionList} />
          )}
          {hasOperationGrants &&
            protectedTools.map((cap) => (
              <DeclaredOperationGrant
                key={enabled.installation.id + pkg.digest + cap.id}
                pkg={pkg}
                installationId={enabled.installation.id}
                capability={cap}
              />
            ))}
        </PluginAccessPanel>
      )}
    </div>
  );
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
    headerEnablement &&
    (statusState === 'active' || statusState === 'installed_disabled') ? null : (
      <PluginCatalogStatus state={statusState} />
    );
  const updateStatus = updateAvailable && <PluginCatalogStatus state="update-available" />;
  const installControls = !detail.ownsLifecycle && installations.length > 0 && (
    <StandardPluginManagement
      packageKey={pkg.packageKey}
      packageId={pkg.packageId}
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
            to={pluginMemberHref(pkg.packageKey, 'sharing', {
              installation: matching.length === 1 ? matching[0]!.installation.id : null,
              digest: pkg.digest
            })}
          >
            {copy('管理共享')}
          </Link>
          {user?.kind === 'local-owner' && matching.length === 1 && (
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
  const packageDocs = pkg.documentationFiles?.filter(
    (file) => !/^(?:en\/)?skills\/[^/]+\//.test(file.path)
  );
  if (packageDocs?.length) {
    sections.push({
      key: 'documentation',
      label: copy('插件文档'),
      children: (
        <PluginDocumentation
          presentation="reading"
          files={pkg.documentationFiles!}
          documentTitle={name}
        />
      )
    });
  } else if (
    !hasPublicActions &&
    !pkg.contents?.tools.length &&
    (featureRows.length || (!features.length && components.length))
  ) {
    sections.push({
      key: 'features',
      label: copy('提供的功能'),
      children: (
        <ul className="plugin-features">
          {features.length
            ? featureRows.map((f) => (
                <li key={f.key}>
                  <strong>{localText(f.name, language)}</strong>
                  <p>{localText(f.summary, language)}</p>
                </li>
              ))
            : components.map((c) => (
                <li key={c.id}>
                  <strong>{pkg.command ?? c.name}</strong>
                  <span>{copy(componentLabels[c.kind] ?? '插件组件')}</span>
                </li>
              ))}
        </ul>
      )
    });
  }
  if (!detail.accountLayout) sections.push(...(detail.sections ?? []));
  if (pkg.contents?.tools.length && !sections.some((section) => section.key === 'tools')) {
    const { tools } = pkg.contents;
    sections.push({
      key: 'tools',
      label: copy('内置 MCP 工具（{{count}}）', { count: tools.length }),
      children: (
        <ul className="plugin-tool-list">
          {tools.map((tool) => (
            <li key={tool}>
              <code>{tool}</code>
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
  if (examples.length)
    sections.push({
      key: 'examples',
      label: copy('使用示例'),
      children: <PluginScenarioShowcase examples={examples} {...(active ? { onTry: draft } : {})} />
    });
  if (runtimeModules)
    sections.push({
      key: 'runtime-modules',
      label: copy('运行模块'),
      children: runtimeModules
    });
  if (capabilities.length)
    sections.push({
      key: 'public-contracts',
      label: copy('接口契约（{{count}}）', { count: capabilities.length }),
      children: <DeclaredPluginContracts pkg={pkg} />
    });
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
  const detailSections = (
    <Modal
      open
      title={copy('插件详情')}
      overlaySize="standard"
      mobileFullscreen
      footer={null}
      onCancel={() => {
        setShowDetails(false);
        requestAnimationFrame(() => moreButton.current?.focus({ preventScroll: true }));
      }}
      afterOpenChange={(open) => {
        if (open && hash === '#runtime-modules')
          document.getElementById('runtime-modules')?.focus();
      }}
    >
      {secondarySections.map((section) => (
        <section key={section.key} className="plugin-detail-section">
          {section.label && <h2>{section.label}</h2>}
          {section.children}
        </section>
      ))}
    </Modal>
  );
  const openDetails = () =>
    accountPage && secondarySections.length ? setShowDetails(true) : factsRef.current?.focus();
  const showMoreActions = accountPage || !!detail.menuLinks?.length;
  const moreActions = (
    <PluginMarketActions
      triggerRef={moreButton}
      name={name}
      pkg={pkg}
      installations={installations}
      busy={busy}
      onDetail={openDetails}
      menuLinks={detail.menuLinks}
    />
  );
  const description = detail.description ?? summary;
  if (!management)
    return (
      <div className="plugin-record" data-account-page={accountPage || undefined}>
        <PluginDetailLayout
          name={name}
          titleTags={
            <>
              {!accountPage && (
                <>
                  <ProductTags tags={packageProductTags(pkg, category)} />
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
          description={description !== name ? description : undefined}
          facts={facts}
          references={pkg.references}
          factsRef={factsRef}
          factsHeading={copy('关于')}
          actions={
            installations.length ? (
              <>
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
                {category === 'plugins'
                  ? moreActions
                  : active &&
                    examples[0] && (
                      <Button
                        type="primary"
                        icon={<MessageCircle size={16} />}
                        onClick={() => draft(examples[0]!)}
                      >
                        {copy('立即试用')}
                      </Button>
                    )}
              </>
            ) : detail.ownsLifecycle || servicePanel ? (
              showMoreActions && moreActions
            ) : (
              <>
                {install}
                {showMoreActions && moreActions}
              </>
            )
          }
          sections={primarySections}
        >
          {connectionAndAccess}
          {showDetails && detailSections}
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
            <div className="plugin-header-install-slot" ref={setHeaderActions} />
            {category !== 'plugins' && (
              <Button variant="outlined" icon={<BookOpen size={16} />} onClick={onDetail}>
                {copy('查看详情')}
              </Button>
            )}
            {!detail.ownsLifecycle && !servicePanel && !installations.length && install}
            {showMoreActions && moreActions}
          </>
        }
      >
        {detail.body}
        {managedService}
        {setupNotice}
        {showDetails && detailSections}
        {connectionAndAccess}
        {installControls}
      </PluginDetailLayout>
    </div>
  );
}

const componentLabels: Record<string, string> = {
  'bundle-host': '宿主扩展',
  'session-command': '会话指令',
  'mcp-server': 'MCP 服务',
  'agent-skill': '技能',
  skill: '技能',
  agent: '智能体'
};
