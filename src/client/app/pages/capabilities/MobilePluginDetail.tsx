import { useState } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import { pluginDigestSchema } from '@keeco/contracts';
import { ChevronRight } from 'lucide-react';
import { Link, useLocation, useNavigate, useSearchParams } from 'react-router-dom';
import {
  marketDetailOrigin,
  useMarketDetailBack
} from '@keeco/components/advanced/market/MarketDetailBack';
import { PluginDetailSectionView } from '@keeco/components/advanced/market/PluginDetailLayout';
import { Button, ContentState, LoadFailure } from '@keeco/components/basic';
import { ConfirmActionButton } from '@keeco/components/basic/ConfirmActionButton';
import { apiCommand } from '@keeco/shared/api/client';
import { hostCapability } from '@keeco/shared/host/hostCapabilities';
import { standardPluginActionFailure } from '../../plugins/catalog/standardFailure';
import { refreshUIPlugins } from '../../plugins/uiPluginRefresh';
import { applicationCatalog } from '@keeco/shared/applications/catalog';
import { useAuth } from '@keeco/shared/auth';
import { isLocalOwner } from '@keeco/shared/auth/subject';
import { interfaceCopy as copy, useInterfaceLanguage } from '@keeco/shared/interfaceCopy';
import { marketPluginsPath } from '@keeco/shared/menu/marketRoutes';
import { bundledCatalogDetail } from '../../plugins/catalog/bundledDetail';
import { ApplicationSurface } from '../../plugins/runtime';
import { capabilityMembers, type CatalogInstall } from '../capabilityInventory';
import {
  MobilePluginSheet,
  PluginVersion,
  pluginOperations,
  type PluginPanel
} from './MobilePluginSheet';
import { catalogStatusLabel } from '../PluginCatalogStatus';
import { PluginMark } from '../PluginLibraryMark';
import { ProfileUnifiedConnection } from '../ProfileUnifiedConnection';
import { describeInstall, pluginInstallActive, preferredInstall } from '../pluginEnablement';
import {
  canOpenPlugin,
  componentMembers,
  localText,
  pluginName,
  type PluginPackage
} from '../pluginLibraryPresentation';
import { usePluginCatalog, useSessionGrantRequired } from '../usePluginCatalog';
import { StatusNotice } from '@keeco/components/basic/StatusNotice';
import { capabilityHref, pluginMemberHref } from './capabilityNavigation';
import { CapabilityScreen, CapabilitySummary } from './MobileCapabilityDirectory';
import { MobileDeviceAccess } from './MobileDeviceAccess';
import { MobilePluginControl } from './MobilePluginControl';
import './MobilePluginDetail.css';

type Catalog = NonNullable<ReturnType<typeof usePluginCatalog>['data']>;

function selectPlugin(catalog: Catalog, params: URLSearchParams) {
  const matches = (pkg: PluginPackage) =>
    pkg.packageKey === params.get('plugin') &&
    (!params.has('digest') || pkg.digest === params.get('digest')) &&
    (!params.has('packageId') || pkg.packageId === params.get('packageId'));
  const row = preferredInstall(
    catalog.installations.filter(
      (item) =>
        matches(item.revision) &&
        (!params.has('installation') || item.installation.id === params.get('installation'))
    )
  );
  if (!row && params.has('installation')) return;
  const pkg = catalog.packages.find(
    (item) =>
      matches(item) &&
      (!row || (item.packageId === row.revision.packageId && item.digest === row.revision.digest))
  );
  if (!pkg) return;
  return { pkg, row: row && describeInstall(row, pkg.hostRequirement) };
}

export function MobilePluginDetail() {
  const [params] = useSearchParams();
  const catalog = usePluginCatalog(null, false);
  const selected = catalog.isSuccess ? selectPlugin(catalog.data, params) : undefined;
  const management = params.get('panel') === 'settings';
  const fallback = management
    ? capabilityHref(params, { panel: null }, marketPluginsPath)
    : capabilityHref(
        params,
        {
          plugin: null,
          installation: null,
          digest: null,
          packageId: null,
          member: null,
          panel: null
        },
        marketPluginsPath
      );
  const title = copy(management ? '插件设置' : '插件详情');
  if (!selected)
    return (
      <CapabilityScreen title={title} fallback={fallback}>
        {catalog.isError ? (
          <LoadFailure title={copy('无法读取目录')} onRetry={catalog.refetch} />
        ) : catalog.isPending ? (
          <ContentState busy title={copy('正在读取目录')} />
        ) : (
          <ContentState
            title={copy('此项已变更或不可用')}
            actions={
              <Link replace to={marketPluginsPath + '?view=installed'}>
                {copy('查看已安装插件')}
              </Link>
            }
          />
        )}
      </CapabilityScreen>
    );
  return (
    <PluginRecord
      key={JSON.stringify([
        selected.pkg.packageId,
        selected.pkg.digest,
        selected.row?.installation.id
      ])}
      {...selected}
      title={title}
      fallback={fallback}
      management={management}
      busy={catalog.isFetching}
    />
  );
}

function PluginRecord({
  pkg,
  row,
  title,
  fallback,
  management,
  busy
}: {
  pkg: PluginPackage;
  row: CatalogInstall | undefined;
  title: string;
  fallback: string;
  management: boolean;
  busy: boolean;
}) {
  const { user } = useAuth();
  const client = useQueryClient();
  const builtin =
    hostCapability('mobileRuntime') &&
    isLocalOwner(user) &&
    pkg.builtin &&
    pkg.builtin === pkg.hostKey &&
    pkg.packageKey === '@keeco/plugins/' + pkg.builtin &&
    pluginDigestSchema.safeParse(pkg.digest).success &&
    pkg.components.some(({ kind, id }) => kind === 'bundle-host' && id === 'host')
      ? pkg.builtin
      : undefined;
  const language = useInterfaceLanguage();
  const location = useLocation();
  const origin = marketDetailOrigin(location);
  const navigate = useNavigate();
  const back = useMarketDetailBack(() => navigate(fallback, { replace: true }));
  const [panel, setPanel] = useState<PluginPanel | null>(null);
  const name = pluginName(pkg, language);
  const state = row?.installation.observedState ?? 'not-installed';
  const needsSessionGrant = useSessionGrantRequired(!management);
  const active = pluginInstallActive(state);
  const open = !!row && !!pkg.hostKey && canOpenPlugin(pkg, [row]);
  const manage = capabilityHref(
    new URLSearchParams(),
    {
      plugin: pkg.packageKey,
      digest: pkg.digest,
      installation: row?.installation.id ?? null,
      panel: 'settings'
    },
    marketPluginsPath
  );
  const onManage = () => navigate(manage, { state: origin });
  const detail = row
    ? bundledCatalogDetail({
        pkg,
        serverIds: componentMembers(pkg, ['mcp-server']).map((s) => s.key),
        matchingIds: [row.installation.id],
        installed: true,
        enabledId: open ? row.installation.id : undefined,
        active: open,
        localOwner: isLocalOwner(user),
        management,
        manageAccounts: true,
        busy,
        onManage,
        onInstall: onManage,
        hostAccountConnection: <ProfileUnifiedConnection />
      })
    : {};
  const summary = detail.description ?? localText(pkg.summary, language);
  const operations = pluginOperations(pkg, language);
  const actions =
    pkg.publicActions?.length ??
    pkg.declaredCapabilities?.filter((cap) => cap.kind === 'tool').length;
  const openPanel = (target: PluginPanel, label: string) => (
    <Button
      htmlType="button"
      type="link"
      inline
      icon={<ChevronRight size={15} aria-hidden />}
      iconPlacement="end"
      aria-haspopup="dialog"
      onClick={() => setPanel(target)}
    >
      {label}
    </Button>
  );
  const application =
    open &&
    (pkg.hostKey === 'todos' ||
      pkg.hostKey === 'projects' ||
      (pkg.hostKey === 'agenda' && !user?.unavailableFeatures?.includes('meetingAgenda')))
      ? applicationCatalog[pkg.hostKey]
      : undefined;
  const sections = [...(detail.leadingSections ?? []), ...(detail.sections ?? [])];
  if (!management && detail.runtimeView)
    return (
      <CapabilityScreen title={name} fallback={fallback}>
        <div className="catalog-runtime-view">{detail.runtimeView}</div>
      </CapabilityScreen>
    );
  return (
    <CapabilityScreen
      title={title}
      fallback={fallback}
      footer={
        !row ? (
          <Link to={marketPluginsPath + '?view=installed'}>{copy('查看已安装插件')}</Link>
        ) : (
          <>
            {management ? (
              <Button
                mobileAction={application ? 'secondary' : 'primary'}
                className="mobile-plugin-done"
                onClick={back.onBack}
              >
                {copy('完成')}
              </Button>
            ) : (
              <Link to={manage} state={origin}>
                {copy('管理')}
              </Link>
            )}
            {application && (
              <Link to={application.href} state={origin}>
                {copy('查看{{v0}}', { v0: application.name })}
              </Link>
            )}
          </>
        )
      }
    >
      <CapabilitySummary
        name={name}
        icon={<PluginMark pkg={pkg} />}
        active={active}
        source={[
          pkg.publisher || localText(pkg.developer, language),
          pkg.originalVersion || copy('本机')
        ]
          .filter(Boolean)
          .join(' · ')}
        status={catalogStatusLabel(state)}
        description={management || summary === name ? '' : summary}
      />
      {needsSessionGrant(pkg) && (
        <StatusNotice tone="warning">
          {copy('当前企业未授权此账号在会话中使用该插件，请联系管理员。')}
        </StatusNotice>
      )}
      <section className="mobile-directory-facts mobile-plugin-facts">
        {row ? (
          <div className="mobile-plugin-state">
            {copy('插件状态')}
            <MobilePluginControl pkg={pkg} row={row} name={name} busy={busy} />
          </div>
        ) : builtin ? (
          <div className="mobile-plugin-state">
            {copy('插件状态')}
            <ConfirmActionButton
              mobileSheet
              danger={false}
              disabled={busy}
              confirmTitle={copy('安装并启用{{name}}？', { name })}
              confirmLabel={copy('确认启用')}
              confirmContent={<PluginVersion pkg={pkg} />}
              describeError={standardPluginActionFailure}
              onConfirm={async () => {
                try {
                  await apiCommand(
                    '/api/v1/standard-plugins/builtins/' + encodeURIComponent(builtin) + '/install',
                    { digest: pkg.digest }
                  );
                } finally {
                  await refreshUIPlugins(client);
                }
              }}
            >
              {copy('安装并启用')}
            </ConfirmActionButton>
          </div>
        ) : (
          <div>{copy('此版本未安装在本机。')}</div>
        )}
        {row && (
          <div>
            {copy('使用范围')}
            <strong>{copy('本机')}</strong>
          </div>
        )}
        <div>
          {copy('所需权限')}
          {operations.length ? (
            openPanel('permissions', copy('查看权限'))
          ) : (
            <strong>{copy('未声明权限')}</strong>
          )}
        </div>
        {!!actions && (
          <div>
            {copy('功能列表')}
            {openPanel('actions', copy('{{count}} 项操作', { count: actions }))}
          </div>
        )}
        <div>
          {copy('版本信息')}
          {openPanel('version', copy('查看版本'))}
        </div>
        {open && <ApplicationSurface slot="plugin.launch" pluginPackage={pkg.packageKey} />}
      </section>
      {row && active && <MobileDeviceAccess pkg={pkg} />}
      {row &&
        (['skills', 'mcp'] as const).map((category) => {
          const members = capabilityMembers(category, pkg, language, row);
          if (!members.length) return null;
          return (
            <section className="mobile-plugin-members" key={category}>
              <h3>
                {copy(category === 'skills' ? '技能' : 'MCP 服务')} <small>{members.length}</small>
              </h3>
              <div className="mobile-directory-facts">
                {members.map((item) => (
                  <Link
                    key={item.key}
                    to={pluginMemberHref(
                      pkg.packageKey,
                      category === 'skills' ? 'skill' : item.member ? 'mcp' : 'sharing',
                      {
                        member: item.member?.key,
                        installation: row.installation.id,
                        digest: pkg.digest
                      }
                    )}
                    state={origin}
                  >
                    <span>
                      {item.name}
                      {item.summary && item.summary !== item.name && <small>{item.summary}</small>}
                    </span>
                  </Link>
                ))}
              </div>
            </section>
          );
        })}
      <MobilePluginSheet
        pkg={pkg}
        panel={panel}
        operations={operations}
        onClose={() => setPanel(null)}
      />
      {(detail.accounts || detail.body || sections.length > 0) && (
        <section className="mobile-directory-note mobile-plugin-contributions">
          {detail.accounts}
          {detail.body}
          {sections.map((section) => (
            <PluginDetailSectionView key={section.key} section={section} />
          ))}
        </section>
      )}
    </CapabilityScreen>
  );
}
