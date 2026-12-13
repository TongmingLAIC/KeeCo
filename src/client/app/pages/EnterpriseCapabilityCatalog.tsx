import { useQueries } from '@tanstack/react-query';
import { Bot } from 'lucide-react';
import { useState } from 'react';
import type { AccountResourceCatalogEntry, EnterpriseCapabilityKind } from '@keeco/contracts';
import {
  CapabilityList,
  CapabilityListItem
} from '@keeco/components/advanced/market/CapabilityList';
import { Button, ContentState, PrimaryActionButton } from '@keeco/components/basic';
import { StatusNotice } from '@keeco/components/basic/StatusNotice';
import { ApiError, apiProblemCode } from '@keeco/shared/api/errors';
import { assetDisplayView } from '@keeco/shared/assetLocalization';
import { useAccountConnection } from '@keeco/shared/hooks/useAccountConnection';
import { CapabilityCatalogMark } from '@keeco/shared/icons/CapabilityCatalogMark';
import { interfaceCopy as copy } from '@keeco/shared/interfaceCopy';
import {
  accountResourceCatalogOptions,
  isResourceConnectionAvailable,
  type ResourceConnection
} from '@keeco/shared/api/accountResourceCatalog';
import { ConnectedResourceDialog } from './ConnectedResources';

type EnterpriseRow = { resource: AccountResourceCatalogEntry; connection: ResourceConnection };
type DirectoryStatus =
  | 'loading'
  | 'disconnected'
  | 'no-enterprise'
  | 'connection-error'
  | 'connection-unavailable'
  | 'catalog-error'
  | 'denied'
  | 'unsupported'
  | 'ready';

export function useEnterpriseCapabilityCatalog({
  kind,
  enabled,
  search,
  language
}: {
  kind: EnterpriseCapabilityKind;
  enabled: boolean;
  search: string;
  language: string;
}) {
  const connectionQuery = useAccountConnection({ enabled });
  const connections =
    enabled && !connectionQuery.isError && connectionQuery.data?.mode === 'local'
      ? connectionQuery.data.connections.filter((connection) => connection.state !== 'revoked')
      : [];
  const active = connections.filter(isResourceConnectionAvailable);
  const targets = active.filter((connection) => connection.enterprises?.length);
  const catalogs = useQueries({ queries: targets.map(accountResourceCatalogOptions) });
  const rows: EnterpriseRow[] = [];
  let denied = false;
  let unsupported = 0;
  let catalogFailed = false;
  let connectionUnavailable = active.length < connections.length;
  for (const [index, catalog] of catalogs.entries()) {
    const connection = targets[index]!;
    if (catalog.isError) {
      const error = catalog.error;
      if (error instanceof ApiError && apiProblemCode(error) === 'device_access_revoked')
        connectionUnavailable = true;
      else if (error instanceof ApiError && (error.status === 401 || error.status === 403))
        denied = true;
      else catalogFailed = true;
      continue;
    }
    if (catalog.isPending) continue;
    const entries = catalog.data?.[kind];
    const access = catalog.data?.enterpriseCatalog?.[kind];
    const isMember = (id: string) =>
      connection.enterprises?.some((enterprise) => enterprise.id === id);
    if (access?.denied?.some(isMember)) denied = true;
    if (access?.unavailable?.some(isMember)) catalogFailed = true;
    if (!Array.isArray(entries)) {
      unsupported++;
      continue;
    }
    for (const resource of entries) {
      if (
        resource?.source?.kind === 'organization' &&
        isMember(resource.source.id) &&
        !access?.denied?.includes(resource.source.id) &&
        !access?.unavailable?.includes(resource.source.id)
      )
        rows.push({ resource, connection });
    }
  }

  let status: DirectoryStatus = 'ready';
  if (enabled) {
    if (connectionQuery.isError) status = 'connection-error';
    else if (connectionQuery.isPending || catalogs.some((catalog) => catalog.isPending))
      status = 'loading';
    else if (!connections.length) status = 'disconnected';
    else if (catalogFailed) status = 'catalog-error';
    else if (connectionUnavailable) status = 'connection-unavailable';
    else if (denied) status = 'denied';
    else if (unsupported) status = 'unsupported';
    else if (!targets.length) status = 'no-enterprise';
  }
  return {
    rows,
    matches: rows
      .map((row) => ({ ...row, display: assetDisplayView(row.resource, language) }))
      .filter(({ display }) =>
        [display.name, display.description, display.source.name].some((value) =>
          value?.toLocaleLowerCase().includes(search)
        )
      ),
    status,
    unsupportedEverywhere: unsupported === catalogs.length,
    refreshing: connectionQuery.isFetching || catalogs.some((catalog) => catalog.isFetching),
    refresh: () =>
      Promise.all([connectionQuery.refetch(), ...catalogs.map((catalog) => catalog.refetch())]),
    refreshCatalog: (id: string) =>
      catalogs[targets.findIndex((connection) => connection.id === id)]?.refetch(),
    isConnected: (selected: ResourceConnection) =>
      active.some(
        (connection) =>
          connection.id === selected.id &&
          connection.deviceId === selected.deviceId &&
          connection.accountId === selected.accountId
      )
  };
}

const rowKey = ({ resource, connection }: EnterpriseRow) =>
  JSON.stringify([
    connection.id,
    connection.deviceId,
    connection.accountId,
    resource.source.id,
    resource.id
  ]);

function enterpriseServiceUrl(baseUrl: string) {
  const url = URL.parse(baseUrl);
  if (!url || url.username || url.password) return undefined;
  if (
    url.protocol === 'https:' ||
    (url.protocol === 'http:' && ['127.0.0.1', '[::1]'].includes(url.hostname))
  )
    return url.origin;
  return undefined;
}

export function EnterpriseCapabilityRows({
  kind,
  directory,
  heading
}: {
  kind: Extract<EnterpriseCapabilityKind, 'agents' | 'skills' | 'plugins' | 'mcp'>;
  directory: ReturnType<typeof useEnterpriseCapabilityCatalog>;
  heading: boolean;
}) {
  const [selection, select] = useState<EnterpriseRow>();
  return (
    <>
      {directory.matches.length > 0 && (
        <CapabilityList title={copy('企业资源')} heading={heading}>
          {directory.matches.map((row) => {
            const { display, connection } = row;
            const href = kind !== 'agents' ? enterpriseServiceUrl(connection.baseUrl) : undefined;
            return (
              <CapabilityListItem
                key={rowKey(row)}
                name={display.name || display.id}
                description={display.description}
                icon={
                  kind === 'agents' ? <Bot size={20} /> : <CapabilityCatalogMark category={kind} />
                }
                meta={display.source.name}
                {...(kind === 'agents' ? { onOpen: () => select(row) } : {})}
                actions={
                  href && (
                    <Button href={href} target="_blank" rel="noopener noreferrer">
                      {copy('打开企业服务')}
                    </Button>
                  )
                }
              />
            );
          })}
        </CapabilityList>
      )}
      {kind === 'agents' && selection && (
        <ConnectedResourceDialog
          key={rowKey(selection)}
          connectionId={selection.connection.id}
          kind={kind}
          resource={selection.resource}
          connected={directory.isConnected(selection.connection)}
          available={directory.rows.some((row) => rowKey(row) === rowKey(selection))}
          onClose={() => select(undefined)}
          onRefresh={() => directory.refreshCatalog(selection.connection.id)}
        />
      )}
    </>
  );
}

export function EnterpriseCapabilityStatus({
  directory,
  label,
  partial,
  openConnection
}: {
  directory: ReturnType<typeof useEnterpriseCapabilityCatalog>;
  label: string;
  partial: boolean;
  openConnection: () => void;
}) {
  const { status, refresh, refreshing } = directory;
  if (status === 'ready') return null;
  if (status === 'loading')
    return partial ? null : <ContentState busy title={copy('正在读取授权资源…')} />;
  const titles = {
    disconnected: copy('尚未连接企业'),
    'no-enterprise': copy('当前账号没有可访问的企业'),
    'connection-error': copy('连接暂时无法加载'),
    'connection-unavailable': copy('有企业连接暂不可用'),
    'catalog-error': copy('授权资源暂时无法读取'),
    denied: copy('当前账号缺少企业{{v0}}的查看权限', { v0: copy(label) }),
    unsupported: copy(
      directory.unsupportedEverywhere
        ? '企业服务尚未提供{{v0}}目录'
        : '部分企业服务尚未提供{{v0}}目录',
      { v0: copy(label) }
    )
  };
  const description =
    status === 'denied'
      ? copy('请联系企业管理员确认当前账号的访问权限。')
      : status === 'unsupported'
        ? copy('企业连接可用。企业服务更新后即可查询此类资源。')
        : undefined;
  const connection = ['disconnected', 'no-enterprise', 'connection-unavailable'].includes(status);
  const retry = status === 'connection-error' || status === 'catalog-error';
  const action = connection ? (
    <PrimaryActionButton onClick={openConnection}>
      {copy(status === 'disconnected' ? '企业连接' : '查看企业连接')}
    </PrimaryActionButton>
  ) : retry ? (
    <Button
      type={partial ? 'default' : 'primary'}
      loading={refreshing}
      onClick={() => void refresh()}
    >
      {copy('重试')}
    </Button>
  ) : undefined;
  if (partial)
    return (
      <StatusNotice tone="warning" role="status" actions={action}>
        {titles[status]}
      </StatusNotice>
    );
  return (
    <ContentState
      tone={connection && status !== 'connection-unavailable' ? 'neutral' : 'warning'}
      title={titles[status]}
      description={description}
      actions={action}
    />
  );
}
