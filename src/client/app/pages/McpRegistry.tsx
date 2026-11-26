import { LoadFailure } from '@keeco/components/basic/LoadFailure';
import { StatusNotice } from '@keeco/components/basic/StatusNotice';
import {
  CapabilityList,
  CapabilityListItem
} from '@keeco/components/advanced/market/CapabilityList';
import { Button, ContentState, Disclosure } from '@keeco/components/basic';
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
import type { ReactNode } from 'react';
import { Link, Navigate, useLocation, useSearchParams } from 'react-router-dom';
import { catalogRegistryWorkspace } from '../plugins/catalog/managementContributions';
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

const serviceRoles = [
  { value: 'server', label: '对外服务' },
  { value: 'server-and-client', label: '内嵌服务' },
  { value: 'client', label: '外部服务' }
] as const;

function pluginServiceHref(entry: ManagedService) {
  if (entry.kind === 'embedded')
    return entry.serviceKey === 'keeco.memory' ? pluginMemberHref('linkeemem', 'sharing') : null;
  if (entry.kind === 'connection' && entry.standaloneMcp && !entry.coreMemoryClient) return null;
  const owner =
    entry.kind === 'connection' && entry.coreMemoryClient ? 'linkeemem' : entry.packageKey;
  return pluginMemberHref(owner, entry.kind === 'publication' ? 'sharing' : 'mcp', {
    member: entry.kind === 'connection' ? entry.componentId : null,
    installation: entry.installationId,
    digest: entry.packageSource?.digest
  });
}

export function McpRegistry({
  registry,
  group,
  renderFilters,
  search,
  view,
  canRegister,
  onRegister
}: {
  registry: ReturnType<typeof useMcpRegistry>;
  group: string | null;
  renderFilters(options: { value: string; label: string }[]): ReactNode;
  search: string;
  view: 'registry' | 'discover' | 'calls';
  canRegister: boolean;
  onRegister(service: DiscoveredMcpService): void;
}) {
  const language = useInterfaceLanguage();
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
    return (
      <LoadFailure title={copy('无法读取 MCP 注册中心')} onRetry={registry.refetch} />
    );
  if (!registry.data) return <ContentState busy title={copy('正在读取目录')} />;
  const refreshError = registry.isError && (
    <LoadFailure title={copy('无法刷新注册中心。')} onRetry={registry.refetch} />
  );
  if (view === 'discover') {
    return (
      <>
        {refreshError}
        {registry.data.local && (
          <div hidden={!!group && group !== 'frameworks'}>
            <McpFrameworkDiscovery
              key={ownerKey}
              ownerKey={ownerKey}
              search={search}
              pluginClientNames={registry.data.local.pluginClientNames}
              sources={registry.data.local.sources?.filter(
                (s) => !registry.data?.local?.pluginClientNames?.[s.framework]?.includes(s.name)
              )}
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
    const directions = [
      { value: 'in', label: copy('入站') },
      { value: 'out', label: copy('出站') }
    ];
    return (
      <>
        {renderFilters(directions)}
        <div className="mcp-registry">
          {refreshError}
          <McpRecentCalls
            direction={group}
            search={search}
            local={registry.data.local}
            outbound={registry.data.outbound ?? []}
            serverNames={serverNames}
            refresh={() => void registry.refetch()}
            refreshing={registry.isFetching}
          />
        </div>
      </>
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
      ? !entry.managedByMemory
      : entry.kind === 'connection' &&
        entry.standaloneMcp &&
        !entry.coreMemoryClient &&
        !importedIds.has(entry.installationId)
  );
  const entries = catalogEntries.filter(
    (entry) =>
      (!group || group === entry.role) &&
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
  const catalogSources = registeredSources.filter((source) => {
    if (registry.data?.local?.pluginClientNames?.[source.framework]?.includes(source.name))
      return false;
    const connection = source.installationId && externalConnections.get(source.installationId);
    return !connection || (connection.standaloneMcp && !connection.coreMemoryClient);
  });
  const sources = (!group || group === 'sources' ? catalogSources : []).filter((source) =>
    [source.name, mcpFrameworkNames[source.framework], source.transport, source.origin]
      .join(' ')
      .toLocaleLowerCase()
      .includes(term)
  );
  const options: { value: string; label: string }[] = [
    ...serviceRoles.map(({ value, label }) => ({ value, label: copy(label) })),
    { value: 'sources', label: copy('客户端配置来源') }
  ];
  const managed =
    registry.data.entries.find(
      (entry): entry is ManagedService =>
        entry.kind !== 'discovered' &&
        (entry.kind !== 'embedded' || !!registry.data.local) &&
        serviceIdentifier(entry) === managedKey
    ) ??
    (managedKey === 'keeco.memory'
      ? registry.data.entries.find(
          (entry): entry is Extract<ManagedService, { kind: 'connection' }> =>
            entry.kind === 'connection' && !!entry.coreMemoryClient
        )
      : undefined);
  const redirect = managed && pluginServiceHref(managed);
  if (redirect) return <Navigate replace to={redirect} />;
  const manageAction = (entry: ManagedService) => (
    <Button onClick={() => setManagedKey(serviceIdentifier(entry))}>{copy('连接设置')}</Button>
  );
  return (
    <>
      {renderFilters(options)}
      <div className="mcp-registry" aria-label={copy('MCP 注册中心')}>
        {refreshError}
        {registry.data.local?.scanFailed && (
          <StatusNotice as="p" tone="warning" role="alert">
            {copy('无法枚举本机监听端口。')}
          </StatusNotice>
        )}
        {!entries.length && !sources.length && (
          <ContentState title={copy(term || group ? '没有匹配的结果' : '尚未登记 MCP 服务')} />
        )}
        {serviceRoles.map(({ value: role, label }) => {
          const rows = entries.filter((entry) => entry.role === role);
          if (!rows.length) return null;
          return (
            <CapabilityList key={role} title={copy(label)}>
              {rows.map((entry) => {
                const listenerUrl =
                  entry.kind === 'discovered'
                    ? entry.url
                    : entry.kind === 'connection'
                      ? entry.detectedUrl
                      : undefined;
                const listener = registry.data?.local?.listeners.find((s) => s.url === listenerUrl);
                const key = serviceIdentifier(entry);
                const identifier =
                  entry.kind === 'discovered'
                    ? entry.url
                    : 'packageKey' in entry
                      ? entry.packageKey
                      : undefined;
                const source =
                  entry.kind === 'connection'
                    ? '已登记'
                    : listener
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
                    status={
                      <>
                        <ServiceRoles role={entry.role} />
                        {entry.kind === 'connection' && (
                          <PluginMemberTags tags={entry.localizedTags} />
                        )}
                        {entry.kind === 'connection' && (
                          <PluginCatalogStatus
                            state={entry.connected ? 'connected' : 'not-connected'}
                          />
                        )}
                      </>
                    }
                    meta={copy(source)}
                    actions={
                      <>
                        {entry.kind === 'discovered' && canRegister && (
                          <Button onClick={() => onRegister(entry)}>{copy('配置客户端')}</Button>
                        )}
                        {entry.kind === 'connection' && manageAction(entry)}
                        {entry.kind === 'connection' && entry.memoryLibrary && (
                          <Link
                            to={catalogRegistryWorkspace(entry)!}
                            state={{ mcpRegistryReturn: location.pathname + location.search }}
                          >
                            {copy('打开记忆库')}
                          </Link>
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
                      {entry.kind === 'connection' && (
                        <small>{entry.serverOrigin ?? 'stdio'}</small>
                      )}
                      {'packageSource' in entry && entry.packageSource && (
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
          );
        })}
        {!!sources.length && (
          <CapabilityList title={copy('客户端配置来源')}>
            {sources.map((source) => {
              const connection = source.installationId
                ? externalConnections.get(source.installationId)
                : undefined;
              return (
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
                    <small>{copy('请从「添加 MCP」选择接入方式。')}</small>
                  )}
                </CapabilityListItem>
              );
            })}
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
    </>
  );
}
