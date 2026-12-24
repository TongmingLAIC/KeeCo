import { LoadFailure } from '@keeco/components/basic/LoadFailure';
import { StatusNotice } from '@keeco/components/basic/StatusNotice';
import {
  CapabilityList,
  CapabilityListItem,
  CapabilityListSkeleton
} from '@keeco/components/advanced/market/CapabilityList';
import { marketDetailOrigin } from '@keeco/components/advanced/market/MarketDetailBack';
import { App, Button, ContentState, Disclosure, IconButton } from '@keeco/components/basic';
import type {
  DiscoveredMcpService,
  LocalMcpInventory,
  McpOutboundCall,
  McpRegistryEntry
} from '@keeco/contracts';
import { mcpFrameworkNames } from '@keeco/contracts';
import { apiGet } from '@keeco/shared/api/client';
import { useAuth } from '@keeco/shared/auth';
import { authSubjectId } from '@keeco/shared/auth/subject';
import { CapabilityCatalogMark } from '@keeco/shared/icons/CapabilityCatalogMark';
import { interfaceCopy as copy, useInterfaceLanguage } from '@keeco/shared/interfaceCopy';
import { useQuery } from '@tanstack/react-query';
import { Plug, Settings2 } from 'lucide-react';
import type { ReactNode } from 'react';
import { Link, Navigate, useLocation, useSearchParams } from 'react-router-dom';
import {
  catalogConnectionManagementHref,
  catalogEmbeddedPackage
} from '../plugins/catalog/managementContributions';
import { pluginMemberHref } from './capabilities/capabilityNavigation';
import { McpFrameworkIcon } from './McpFrameworkPicker';
import './McpRegistry.css';
import { McpFrameworkDiscovery, McpRecentCalls } from './McpRegistryActivity';
import {
  McpServiceDrawer,
  ServiceRoles,
  serviceIdentifier,
  type ManagedService
} from './McpServiceDrawer';
import { PluginCatalogStatus } from './PluginCatalogStatus';
import { localText } from './pluginLibraryPresentation';
import { PluginMemberTags } from './PluginMemberTags';

export function useMcpRegistry(enabled: boolean) {
  const { user } = useAuth();
  return useQuery({
    enabled,
    queryKey: ['mcp-registry', authSubjectId(user), user?.tenantId],
    queryFn: ({ signal }) =>
      apiGet<{
        entries: McpRegistryEntry[];
        local?: LocalMcpInventory;
        outbound?: McpOutboundCall[];
      }>('/api/v1/standard-plugins/mcp-registry', { signal }),
    refetchInterval: (query) => (query.state.data?.local ? 60_000 : false),
    retry: false
  });
}

function pluginServiceHref(entry: ManagedService) {
  if (entry.kind === 'embedded') {
    const packageKey = catalogEmbeddedPackage(entry.serviceKey);
    return packageKey ? pluginMemberHref(packageKey, 'sharing') : null;
  }
  if (entry.kind === 'connection') {
    const href = catalogConnectionManagementHref(
      entry.packageKey,
      entry.componentId,
      entry.installationId
    );
    if (href || entry.standaloneMcp) return href;
  }
  return pluginMemberHref(entry.packageKey, entry.kind === 'publication' ? 'sharing' : 'mcp', {
    member: entry.kind === 'connection' ? entry.componentId : null,
    installation: entry.installationId,
    digest: entry.packageSource?.digest
  });
}

export function McpRegistry({
  registry,
  group,
  search,
  view,
  connectedOnly,
  discoverHref,
  onClearFilters,
  renderConnectionControl,
  canRegister,
  onRegister
}: {
  registry: ReturnType<typeof useMcpRegistry>;
  group: string | null;
  search: string;
  view: 'registry' | 'discover' | 'calls';
  connectedOnly: boolean;
  discoverHref: string;
  onClearFilters(): void;
  renderConnectionControl(entry: Extract<ManagedService, { kind: 'connection' }>): ReactNode;
  canRegister: boolean;
  onRegister(service: DiscoveredMcpService): void;
}) {
  const language = useInterfaceLanguage();
  const { message } = App.useApp();
  const location = useLocation();
  const { user } = useAuth();
  const ownerKey = JSON.stringify([authSubjectId(user), user?.tenantId]);
  const [params, setParams] = useSearchParams();
  const managedKey = params.get('manage');
  const setManagedKey = (value: string | null) => {
    const next = new URLSearchParams(params);
    if (value) next.set('manage', value);
    else next.delete('manage');
    setParams(next, { replace: true, state: location.state });
  };
  if (registry.isError && !registry.data)
    return <LoadFailure title={copy('无法读取 MCP 注册中心')} onRetry={registry.refetch} />;
  if (!registry.data)
    return view === 'registry' ? (
      <CapabilityListSkeleton heading label={copy('正在读取目录')} />
    ) : (
      <ContentState busy title={copy('正在读取目录')} />
    );
  const refreshError = registry.isError && (
    <LoadFailure title={copy('无法刷新注册中心。')} onRetry={registry.refetch} />
  );
  if (view === 'discover') {
    const showClients = !group || group === 'frameworks';
    return (
      <>
        {refreshError}
        {registry.data.local && (
          <div hidden={!showClients}>
            <McpFrameworkDiscovery
              key={ownerKey}
              active={showClients}
              ownerKey={ownerKey}
              search={search}
              pluginClientNames={registry.data.local.pluginClientNames}
            />
          </div>
        )}
      </>
    );
  }
  if (view === 'calls') {
    const serverNames = new Map<string, string>();
    for (const entry of registry.data.entries) {
      if (entry.kind === 'embedded')
        serverNames.set(entry.serviceKey, localText(entry.name, language));
      if (entry.kind === 'publication')
        serverNames.set(entry.packageKey, localText(entry.name, language));
    }
    return (
      <div className="mcp-registry">
        {refreshError}
        <McpRecentCalls
          direction={group}
          search={search}
          local={registry.data.local}
          outbound={registry.data.outbound ?? []}
          serverNames={serverNames}
          refresh={async () => {
            const result = await registry.refetch();
            if (result.isSuccess)
              void message.success(
                copy(
                  group === 'in'
                    ? '入站调用已更新'
                    : group === 'out'
                      ? '出站调用已更新'
                      : '调用记录已更新'
                )
              );
          }}
          refreshing={registry.isFetching}
        />
      </div>
    );
  }
  const term = search.trim().toLocaleLowerCase();
  const registeredSources = registry.data.local?.sources ?? [];
  const importedIds = new Set(registeredSources.map((source) => source.installationId));
  const externalConnections = new Map(
    registry.data.entries
      .filter((entry) => entry.kind === 'connection')
      .map((entry) => [entry.installationId, entry])
  );
  const catalogEntries = registry.data.entries.filter((entry) =>
    entry.kind === 'discovered'
      ? !entry.managedBy
      : entry.kind === 'connection' && entry.standaloneMcp && !importedIds.has(entry.installationId)
  );
  const entries = catalogEntries.filter(
    (entry) =>
      group !== 'sources' &&
      (!connectedOnly || (entry.kind === 'connection' && entry.connected)) &&
      [
        localText(entry.name, language),
        entry.kind === 'discovered' && entry.url,
        entry.kind === 'connection' && entry.serverOrigin,
        entry.kind === 'connection' && entry.componentId,
        'packageKey' in entry && entry.packageKey
      ]
        .filter(Boolean)
        .join(' ')
        .toLocaleLowerCase()
        .includes(term)
  );
  const sources =
    group === 'client'
      ? []
      : registeredSources.flatMap((source) => {
          if (registry.data?.local?.pluginClientNames?.[source.framework]?.includes(source.name))
            return [];
          const connection = source.installationId
            ? externalConnections.get(source.installationId)
            : undefined;
          if (connection && !connection.standaloneMcp) return [];
          if (connectedOnly && (!source.enabled || !connection?.connected)) return [];
          return [source.name, mcpFrameworkNames[source.framework], source.transport, source.origin]
            .join(' ')
            .toLocaleLowerCase()
            .includes(term)
            ? [{ source, connection }]
            : [];
        });
  const filtered = Boolean(term || group);
  const managed =
    registry.data.entries.find(
      (entry): entry is ManagedService =>
        entry.kind !== 'discovered' &&
        (entry.kind !== 'embedded' || !!registry.data.local) &&
        serviceIdentifier(entry) === managedKey
    ) ??
    registry.data.entries.find(
      (entry): entry is Extract<ManagedService, { kind: 'connection' }> =>
        entry.kind === 'connection' &&
        entry.management?.primary === true &&
        entry.management.serviceKey === managedKey
    );
  const redirect = managed && pluginServiceHref(managed);
  if (redirect) return <Navigate replace to={redirect} state={location.state} />;
  const manageAction = (entry: Extract<ManagedService, { kind: 'connection' }>) => {
    const href = catalogConnectionManagementHref(
      entry.packageKey,
      entry.componentId,
      entry.installationId
    );
    if (href) return <Link to={href}>{copy('在插件中管理')}</Link>;
    return (
      <>
        <IconButton
          type="default"
          label={copy('连接设置')}
          icon={<Settings2 size={16} aria-hidden />}
          onClick={() => setManagedKey(serviceIdentifier(entry))}
        />
        {connectedOnly && renderConnectionControl(entry)}
      </>
    );
  };
  return (
    <div className="mcp-registry" aria-label={copy('MCP 注册中心')}>
      {refreshError}
      {registry.data.local?.scanFailed && (
        <StatusNotice as="p" tone="warning" role="alert">
          {copy('无法枚举本机监听端口。')}
        </StatusNotice>
      )}
      {!entries.length && !sources.length && (
        <ContentState
          title={copy(filtered ? '没有匹配的结果' : connectedOnly ? '未连接' : '尚未登记 MCP 服务')}
          description={
            connectedOnly && !filtered ? copy('连接服务并选择工具后，可在此管理权限') : undefined
          }
          actions={
            filtered ? (
              <Button onClick={onClearFilters}>{copy('清除筛选')}</Button>
            ) : connectedOnly ? (
              <Link
                className="mcp-empty-action"
                to={discoverHref}
                state={marketDetailOrigin(location)}
              >
                {copy('发现 MCP')}
              </Link>
            ) : undefined
          }
        />
      )}
      {!!entries.length && (
        <CapabilityList title={copy('外部服务')}>
          {entries.map((entry) => {
            const listenerUrl =
              entry.kind === 'discovered'
                ? entry.url
                : entry.kind === 'connection'
                  ? entry.detectedUrl
                  : undefined;
            const listener = registry.data?.local?.listeners.find((s) => s.url === listenerUrl);
            const key = serviceIdentifier(entry);
            const standalone = entry.kind === 'connection' && entry.standaloneMcp;
            const identifier =
              entry.kind === 'discovered'
                ? entry.url
                : 'packageKey' in entry && !standalone
                  ? entry.packageKey
                  : undefined;
            const source = listener
              ? listener.requiresAuthorization
                ? '等待连接授权'
                : '本机 MCP 握手'
              : '实例配置';
            return (
              <CapabilityListItem
                key={key}
                name={localText(entry.name, language)}
                {...(entry.kind === 'connection' && {
                  description: localText(entry.summary, language)
                })}
                icon={<CapabilityCatalogMark category="mcp" src={entry.icon} />}
                identifier={identifier}
                meta={
                  <>
                    <ServiceRoles role={entry.role} />
                    {entry.kind === 'connection' ? (
                      <>
                        <span className="mcp-service-origin">
                          {(standalone &&
                            entry.serverOrigin &&
                            URL.parse(entry.serverOrigin)?.host) ||
                            entry.serverOrigin ||
                            'stdio'}
                        </span>
                        <PluginMemberTags tags={entry.localizedTags} />
                      </>
                    ) : (
                      copy(source)
                    )}
                  </>
                }
                actions={
                  <>
                    {entry.kind === 'discovered' && canRegister && (
                      <IconButton
                        type="default"
                        label={copy('配置客户端')}
                        icon={<Plug size={16} aria-hidden />}
                        onClick={() => onRegister(entry)}
                      />
                    )}
                    {entry.kind === 'connection' && (
                      <>
                        <PluginCatalogStatus
                          state={entry.connected ? 'connected' : 'not-connected'}
                        />
                        {manageAction(entry)}
                      </>
                    )}
                  </>
                }
              >
                <div className="mcp-service-source">
                  {listener && (
                    <small>
                      {[
                        listener.version && 'v' + listener.version,
                        listener.process,
                        listener.pid && 'PID ' + listener.pid
                      ]
                        .filter(Boolean)
                        .join(' · ')}
                    </small>
                  )}
                  {!standalone && 'packageSource' in entry && entry.packageSource && (
                    <Disclosure className="mcp-package">
                      <Disclosure.Summary>{copy('软件包来源')}</Disclosure.Summary>
                      <dl className="mcp-facts">
                        {entry.packageSource.publisher && (
                          <>
                            <dt>{copy('清单发布者')}</dt>
                            <dd>{entry.packageSource.publisher}</dd>
                          </>
                        )}
                        <dt>{copy('软件包')}</dt>
                        <dd>
                          <code>{entry.packageKey}</code>
                        </dd>
                        {entry.packageSource.version && (
                          <>
                            <dt>{copy('版本')}</dt>
                            <dd>{entry.packageSource.version}</dd>
                          </>
                        )}
                        <dt>{copy('摘要')}</dt>
                        <dd>
                          <code>{entry.packageSource.digest}</code>
                        </dd>
                      </dl>
                    </Disclosure>
                  )}
                </div>
              </CapabilityListItem>
            );
          })}
        </CapabilityList>
      )}
      {!!sources.length && (
        <CapabilityList title={copy('客户端配置来源')}>
          {sources.map(({ source, connection }) => (
            <CapabilityListItem
              key={source.id}
              name={source.name}
              icon={<McpFrameworkIcon framework={source.framework} />}
              status={<ServiceRoles role="client" />}
              identifier={source.origin ?? undefined}
              description={mcpFrameworkNames[source.framework] + ' · ' + source.transport}
              meta={copy(
                !source.enabled ? '来源已停用' : connection?.connected ? '已连接' : '已登记'
              )}
              actions={connection && manageAction(connection)}
            >
              {source.enabled && !connection && (
                <small>{copy('请从「添加 MCP」导入 MCP JSON。')}</small>
              )}
            </CapabilityListItem>
          ))}
        </CapabilityList>
      )}
      {managed && (
        <McpServiceDrawer
          key={managedKey}
          entry={managed}
          name={localText(managed.name, language)}
          ownerKey={ownerKey}
          local={Boolean(registry.data.local)}
          onClose={() => setManagedKey(null)}
        />
      )}
    </div>
  );
}
