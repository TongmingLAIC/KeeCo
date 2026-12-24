import { settingsEntryState } from '../../settings/settingsNavigation';
import { useDirectoryReturn } from './useDirectoryReturn';
import { Link, useLocation, useSearchParams } from 'react-router-dom';
import { marketDetailOrigin } from '@keeco/components/advanced/market/MarketDetailBack';
import { ContentState, LoadFailure } from '@keeco/components/basic';
import { agentDirectory } from '../../plugins/agentCatalog';
import type { AgentCatalogView } from '@keeco/shared/api';
import sparkles from '@keeco/shared/assets/mobile/capabilities/catalog/sparkles.svg';
import { ResourceIconImage } from '@keeco/shared/icons/ResourceIconImage';
import { MobileAgentMark } from '@keeco/shared/icons/MobileAgentMark';
import { useAuth } from '@keeco/shared/auth';
import { useUserDefaultModel } from '@keeco/shared/hooks/useUserDefaultModel';
import { interfaceCopy as copy, useInterfaceLanguage } from '@keeco/shared/interfaceCopy';
import {
  marketAgentsPath,
  marketPluginsPath,
  marketRootPath
} from '@keeco/shared/menu/marketRoutes';
import type { CatalogCategory } from '../../workspace/capabilitySections';
import { pluginInventory } from '../capabilityInventory';
import { catalogTagLabels } from '../pluginLibraryPresentation';
import { usePluginCatalog, useSessionGrantRequired } from '../usePluginCatalog';
import { capabilityHref } from './capabilityNavigation';
import { pluginEntries, memberEntry, type MemberCategory } from './mobileCatalogEntries';
import {
  CapabilityScreen,
  CapabilitySummary,
  MobileCapabilityDirectory
} from './MobileCapabilityDirectory';

function directoryNotice(query: { isError: boolean; isPending: boolean; refetch: () => unknown }) {
  if (query.isError) return <LoadFailure title={copy('无法读取目录')} onRetry={query.refetch} />;
  if (query.isPending) return <ContentState title={copy('正在读取目录')} busy />;
  return null;
}

function MissingItem({ path }: { path: string }) {
  return (
    <ContentState
      title={copy('此项已变更或不可用')}
      actions={
        <Link to={path} replace>
          {copy('返回目录')}
        </Link>
      }
    />
  );
}

function NativeAgents({ useAgentCatalog }: NonNullable<typeof agentDirectory>) {
  const location = useLocation();
  const [params] = useSearchParams();
  const agents = useAgentCatalog(undefined, { retry: false });
  const defaults = useUserDefaultModel();
  const settingsState = settingsEntryState(location);
  const settings = (
    <Link to="/settings/models" state={settingsState}>
      {copy('模型设置')}
    </Link>
  );
  const entries = (agents.data ?? []).map((agent: AgentCatalogView) => {
    const description =
      agent.source === 'builtin'
        ? copy('在会话中整理资料、归纳要点和规划下一步。')
        : agent.description;
    const active = !!(agent.executionAvailable && defaults.isSuccess && defaults.data.available);
    return {
      id: agent.id,
      name: agent.name,
      subtitle: agent.subtitle,
      description,
      active,
      status: active
        ? copy('可用')
        : agent.missing?.includes('model_transport')
          ? copy('当前环境未提供')
          : defaults.isError
            ? copy('默认模型读取失败')
            : defaults.isPending
              ? copy('正在读取默认模型')
              : copy('待配置'),
      icon: params.has('agent') ? (
        <MobileAgentMark src={agent.avatarUrl} size={80} />
      ) : (
        <ResourceIconImage src={agent.avatarUrl} size={34}>
          <img className="mobile-capability-sparkles" src={sparkles} alt="" />
        </ResourceIconImage>
      ),
      href: capabilityHref(new URLSearchParams(), { agent: agent.id }, marketAgentsPath),
      matches: (term: string) =>
        [agent.name, description, agent.description, agent.subtitle, ...(agent.tags ?? [])]
          .join(' ')
          .toLocaleLowerCase()
          .includes(term)
    };
  });
  const notice = directoryNotice(agents);
  const item = entries.find((row) => row.id === params.get('agent'));
  const chat = (
    <Link to="/" state={{ newConversation: true }}>
      {copy('新建会话')}
    </Link>
  );
  if (params.has('agent'))
    return (
      <CapabilityScreen
        title={copy('智能体详情')}
        fallback={marketAgentsPath}
        footer={
          !notice &&
          item && (
            <>
              {settings}
              {item.active && chat}
            </>
          )
        }
      >
        {notice ??
          (item ? (
            <>
              <CapabilitySummary {...item} source={copy('内置智能体')} />
              <section className="mobile-directory-facts">
                <Link to="/settings/models" state={settingsState}>
                  {copy('默认模型')}
                  <strong>{defaults.data?.displayName || defaults.label}</strong>
                </Link>
                <Link to={marketAgentsPath + '?view=installed'}>
                  {copy('我的智能体')}
                  <strong>{copy('查看全部')}</strong>
                </Link>
              </section>
              {defaults.isError ? (
                <LoadFailure
                  title={copy('默认模型读取失败')}
                  onRetry={() => {
                    void defaults.refetch();
                    void agents.refetch();
                  }}
                />
              ) : (
                <section className="mobile-directory-note">
                  <h3>{copy(item.active ? '开始会话' : '会话准备')}</h3>
                  <p>
                    {item.active
                      ? copy('新建会话会使用这台设备的默认模型。')
                      : agents.data
                            ?.find((a) => a.id === item.id)
                            ?.missing?.includes('model_transport')
                        ? copy('当前设备无法连接模型服务。')
                        : defaults.isPending
                          ? defaults.label
                          : (defaults.errorMessage ?? copy('请先在模型设置中选择可用模型。'))}
                  </p>
                </section>
              )}
            </>
          ) : (
            <MissingItem path={marketAgentsPath} />
          ))}
      </CapabilityScreen>
    );
  return (
    <MobileCapabilityDirectory
      category="agents"
      entries={entries}
      notice={notice}
      action={!notice && entries.some((e) => e.active) ? chat : settings}
    />
  );
}

export function MobileMemberDetail({ category }: { category: MemberCategory }) {
  const [params] = useSearchParams();
  const location = useLocation();
  const language = useInterfaceLanguage();
  const catalog = usePluginCatalog(null, false);
  const path = '/market/' + category;
  const rows = catalog.data
    ? pluginInventory(category, catalog.data.packages, catalog.data.installations, language)
    : [];
  const matches = rows.filter(
    (row) =>
      row.pkg.packageKey === params.get('plugin') &&
      (!params.has('installation') || row.installationId === params.get('installation')) &&
      (!params.has('digest') || row.pkg.digest === params.get('digest')) &&
      (!params.has('packageId') || row.pkg.packageId === params.get('packageId')) &&
      (row.member?.key ?? null) === params.get('member')
  );
  const row = matches.length === 1 ? matches[0] : undefined;
  const notice = directoryNotice(catalog);
  const tags = row?.member?.localizedTags
    ? catalogTagLabels(row.member.localizedTags, language)
    : [];
  const source =
    row &&
    capabilityHref(
      new URLSearchParams(),
      { plugin: row.pkg.packageKey, digest: row.pkg.digest, installation: row.installationId },
      marketPluginsPath
    );
  const manage = source && source + '&panel=settings';
  const origin = marketDetailOrigin(location);
  return (
    <CapabilityScreen
      title={copy(category === 'skills' ? '技能详情' : '服务详情')}
      fallback={path}
      footer={
        manage &&
        !notice && (
          <Link to={manage} state={origin}>
            {copy('管理来源插件')}
          </Link>
        )
      }
    >
      {notice ??
        (row && source ? (
          <>
            <CapabilitySummary
              {...memberEntry(category, row)}
              source={[row.source, row.pkg.originalVersion].filter(Boolean).join(' · ')}
              description={row.summary}
            />
            <section className="mobile-directory-facts">
              <Link to={source} state={origin}>
                {copy('来源插件')}
                <strong>{row.source}</strong>
              </Link>
              {!!tags.length && (
                <div>
                  {copy('标签')}
                  <strong>{tags.join(' · ')}</strong>
                </div>
              )}
              {rows.some(
                (other) => other.pkg.packageKey === row.pkg.packageKey && other.key !== row.key
              ) && (
                <Link
                  to={capabilityHref(new URLSearchParams(), { source: row.pkg.packageKey }, path)}
                  state={origin}
                >
                  {copy(category === 'skills' ? '同一插件的技能' : '同一插件的服务')}
                  <strong>{copy('查看全部')}</strong>
                </Link>
              )}
            </section>
            <section className="mobile-directory-note">
              <h3>{copy(category === 'skills' ? '技能设置' : '连接设置')}</h3>
              <p>
                {copy(
                  category === 'skills'
                    ? '此技能随来源插件一起启停。手机会话暂不支持单独指定技能。'
                    : '连接和工具权限由来源插件管理。'
                )}
              </p>
            </section>
          </>
        ) : (
          <MissingItem path={path} />
        ))}
    </CapabilityScreen>
  );
}

export function MobileInstalledCapabilities({ category }: { category: CatalogCategory }) {
  const returnToDirectory = useDirectoryReturn();
  const { user } = useAuth();
  const location = useLocation();
  const [params] = useSearchParams();
  const language = useInterfaceLanguage();
  const catalog = usePluginCatalog(null, false, category !== 'agents');
  const needsSessionGrant = useSessionGrantRequired(category === 'plugins');
  if (category === 'agents')
    return !agentDirectory || user?.unavailableFeatures?.includes('agentCatalog') ? (
      <CapabilityScreen title={copy('智能体')} fallback={marketRootPath}>
        <ContentState title={copy('当前入口不可用。')} />
      </CapabilityScreen>
    ) : (
      <NativeAgents {...agentDirectory} />
    );
  const entries = !catalog.data
    ? []
    : category === 'plugins'
      ? pluginEntries(
          catalog.data,
          language,
          location.pathname.startsWith('/settings/') || params.get('view') === 'installed',
          needsSessionGrant
        )
      : pluginInventory(category, catalog.data.packages, catalog.data.installations, language).map(
          (row) => memberEntry(category, row)
        );
  const action =
    category === 'plugins' ? (
      <Link
        to="/settings/capabilities/plugins"
        onClick={(event) => returnToDirectory('/settings/capabilities/plugins', event)}
        state={settingsEntryState(location)}
      >
        {copy('管理插件')}
      </Link>
    ) : (
      <Link to={marketPluginsPath + '?view=installed'} state={marketDetailOrigin(location)}>
        {copy('查看已安装插件')}
      </Link>
    );
  return (
    <MobileCapabilityDirectory
      category={category}
      entries={entries}
      notice={directoryNotice(catalog)}
      action={action}
    />
  );
}
