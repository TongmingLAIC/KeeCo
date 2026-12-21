import { useState } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import { pluginDigestSchema, storedBuiltinPackageName } from '@keeco/contracts';
import { mobileDevicePluginOrigins } from '@keeco/contracts/mobile-device';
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
import { mobilePluginApplication } from '@keeco/shared/applications/catalog';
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
import { MobileDeviceAccess, deviceActionsOf } from './MobileDeviceAccess';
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

function replacementsFor(catalog: Catalog, params: URLSearchParams) {
  const key = storedBuiltinPackageName(params.get('plugin') ?? '');
  return Object.entries(mobileDevicePluginOrigins).flatMap(([domain, origin]) => {
    if (key !== '@keeco/plugins/' + origin) return [];
    const replacement = catalog.packages.find(
      ({ hostKey, builtin, packageKey }) =>
        hostKey === domain && builtin === domain && packageKey === '@keeco/plugins/' + domain
    );
    return replacement ? [replacement] : [];
  });
}

function pluginHref(pkg: PluginPackage) {
  return capabilityHref(new URLSearchParams(), { plugin: pkg.packageKey }, marketPluginsPath);
}

function SystemPluginList({ packages }: { packages: PluginPackage[] }) {
  const language = useInterfaceLanguage();
  return (
    <section className="mobile-plugin-replacements" data-installed="">
      <p>{copy('原来的系统操作已分开管理。请选择要查看的插件。')}</p>
      <div className="mobile-directory-rows">
        {packages.map((pkg) => (
          <Link key={pkg.packageKey} className="mobile-directory-item" to={pluginHref(pkg)}>
            <span className="mobile-directory-mark">
              <PluginMark pkg={pkg} />
            </span>
            <span className="mobile-directory-info">
              <strong>{pluginName(pkg, language)}</strong>
              <small>{localText(pkg.summary, language)}</small>
            </span>
            <ChevronRight size={16} aria-hidden />
          </Link>
        ))}
      </div>
    </section>
  );
}

export function MobilePluginDetail() {
  const [params] = useSearchParams();
  const catalog = usePluginCatalog(null, false);
  const selected = catalog.isSuccess ? selectPlugin(catalog.data, params) : undefined;
  const replacements = !selected && catalog.isSuccess ? replacementsFor(catalog.data, params) : [];
  const replacement = replacements[0];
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
  const title = copy(replacements.length > 1 ? '系统操作' : management ? '插件设置' : '插件详情');
  if (!selected)
    return (
      <CapabilityScreen title={title} fallback={fallback}>
        {catalog.isError ? (
          <LoadFailure title={copy('无法读取目录')} onRetry={catalog.refetch} />
        ) : catalog.isPending ? (
          <ContentState busy title={copy('正在读取目录')} />
        ) : replacements.length > 1 ? (
          <SystemPluginList packages={replacements} />
        ) : replacement ? (
          <ContentState
            title={copy('此插件已按系统拆分')}
            actions={
              <Link replace to={pluginHref(replacement)}>
                {copy('查看本机插件')}
              </Link>
            }
          />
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
  const review =
    pkg.reinstallAfter || (builtin && Object.hasOwn(mobileDevicePluginOrigins, builtin));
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
  const application = open
    ? mobilePluginApplication(pkg.hostKey, user?.unavailableFeatures)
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
              confirmTitle={copy(review ? '安装本机插件？' : '安装并启用插件？')}
              confirmLabel={copy(review ? '确认安装' : '确认启用')}
              confirmContent={
                <>
                  <div className="mobile-plugin-install-review">
                    <strong dir="auto">{name}</strong>
                    {pkg.reinstallAfter ? (
                      <p>{copy('恢复安装后，可以重新配置授权并启用服务。')}</p>
                    ) : (
                      review && (
                        <p>
                          {copy(
                            '安装后会尝试启用。若曾停用旧版、撤回授权或权限有变，请先审核再启用。'
                          )}
                        </p>
                      )
                    )}
                    {deviceActionsOf(pkg).length > 0 && (
                      <p>{copy('启用插件不会自动授予系统权限。')}</p>
                    )}
                  </div>
                  <PluginVersion pkg={pkg} />
                </>
              }
              describeError={standardPluginActionFailure}
              onConfirm={async () => {
                try {
                  await apiCommand(
                    '/api/v1/standard-plugins/builtins/' + encodeURIComponent(builtin) + '/install',
                    {
                      digest: pkg.digest,
                      ...(pkg.reinstallAfter && { reinstallAfter: pkg.reinstallAfter })
                    }
                  );
                } finally {
                  await refreshUIPlugins(client);
                }
              }}
            >
              {copy(review ? '安装插件' : '安装并启用')}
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
        {open && (
          <ApplicationSurface
            slot="plugin.launch"
            pluginPackage={pkg.packageKey}
            installationId={row.installation.id}
          />
        )}
      </section>
      {row && active && <MobileDeviceAccess pkg={pkg} row={open ? row : undefined} busy={busy} />}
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
