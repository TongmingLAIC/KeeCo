import type { AccountPresentation } from './AccountPresentation';
import { StatusNotice } from '@keeco/components/basic/StatusNotice';
import {
  PluginConnectionOverview,
  PluginConnectionCard,
  PluginConnectionMessage,
  PluginConnectionSection,
  PluginAccountRow,
  ConnectAccountRow
} from '@keeco/components/advanced/market/PluginAccountRow';
import { Alert, Button, Empty, Modal, Skeleton } from '@keeco/components/basic';
import {
  ConnectionDialogTitle,
  DisconnectAccountButton
} from '@keeco/components/basic/ConnectionDialogTitle';
import { FormActions } from '@keeco/components/basic/FormLayout';
import { apiCommand, apiGet } from '@keeco/shared/api';
import { reserveAuthorizationWindow } from '@keeco/shared/authorizationWindow';
import { useAuth } from '@keeco/shared/auth';
import { authSubjectId, isLocalOwner } from '@keeco/shared/auth/subject';
import { interfaceCopy, useInterfaceLanguage } from '@keeco/shared/interfaceCopy';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { useCallback, useContext, useEffect, useRef, useState } from 'react';
import { managedConnectionSchema, type ManagedConnection } from '@keeco/contracts';
import { BookMarked, Link2, Plus, RefreshCw, UserRound } from 'lucide-react';
import { ServiceAccountRow, serviceAccountName } from './ServiceAccountRow';
import { isIndexedConnection } from './connectionRows';
import { listConnections } from './connectionAttempt';
import { ServiceAccountReview } from './ServiceAccountReview';
import { ServiceAuthorizationDialog } from './ServiceAuthorizationDialog';
import { PluginAccountGrant } from './PluginAccountGrant';
export { PluginAccountGrant };
export type PluginAccountProvider = string;
import { ConnectServiceForm, type ServiceCredentialTarget } from './ConnectServiceForm';
import './PluginServiceAccounts.css';

import {
  PluginAccessPanel,
  PluginOperationList
} from '@keeco/components/advanced/market/PluginAccessPanel';

type ServiceCatalog = {
  connectors: { connectorId: string; kind: string; operations: { id: string; title: string }[] }[];
};
const statusLabels = {
  active: '已连接',
  pending: '待确认',
  degraded: '连接异常',
  expired: '授权已过期',
  revoked: '已断开'
};
const methodLabels = {
  oauth: 'OAuth',
  'access-token': '访问令牌',
  bearer: 'Bearer Token',
  'app-password': '日历同步密码',
  'provider-authorization': '服务网页授权'
};

export function PluginServiceAccounts({
  provider,
  presentation,
  embedded = false,
  summary = false,
  compact = false,
  readOnly = false
}: {
  provider: PluginAccountProvider;
  presentation?: AccountPresentation;
  /** Omit the section title when a parent already names 连接与授权. */
  embedded?: boolean;
  summary?: boolean;
  compact?: boolean;
  readOnly?: boolean;
}) {
  useInterfaceLanguage();
  const ui: AccountPresentation = presentation ?? { title: provider, connectorIds: [provider] };
  const ConnectionDialog = ui.ConnectionDialog;
  const SecondaryConnectionDialog = ui.SecondaryConnectionDialog;
  const ConnectionMethods = ui.ConnectionMethods;
  const ResourceDialog = ui.ResourceDialog;
  const accountName = ui.accountName ?? serviceAccountName;
  const { user } = useAuth();
  const client = useQueryClient();
  const accounts = useQuery({
    queryKey: ['connections-view', 'plugin', authSubjectId(user), user?.tenantId, provider],
    queryFn: listConnections,
    retry: false
  });
  const catalog = useQuery({
    queryKey: ['connections-catalog'],
    queryFn: () => apiGet<ServiceCatalog>('/api/v1/connectors'),
    retry: false
  });
  const connectorIds = ui.connectorIds;
  const services = (catalog.data?.connectors ?? []).filter(
    (item) => item.kind === 'service' && connectorIds.includes(item.connectorId)
  );
  const service = services[0];
  const connections = (accounts.data?.connections ?? [])
    .filter(
      (row) =>
        !isIndexedConnection(row) &&
        row.kind === 'service' &&
        connectorIds.includes(String(row.connectorId))
    )
    .map((row) => managedConnectionSchema.parse(row));
  const indexed = (accounts.data?.connections ?? [])
    .filter(isIndexedConnection)
    .filter((row) => row.providerId === provider);
  const [open, setOpen] = useState(false);
  const [target, setTarget] = useState<ServiceCredentialTarget>();
  const [busy, setBusy] = useState(false);
  const [repositoryAccount, setRepositoryAccount] = useState<string>();
  const hasResourceBrowser = !!ResourceDialog;
  const [authorizationWindow, setAuthorizationWindow] =
    useState<ReturnType<typeof reserveAuthorizationWindow>>();
  useEffect(() => () => authorizationWindow?.cancel(), [authorizationWindow]);
  function openConnection(authorize: boolean) {
    setAuthorizationWindow(
      authorize && compact && !ConnectionDialog && ui.authorization?.autoOpenAuthorization
        ? reserveAuthorizationWindow()
        : undefined
    );
    setOpen(true);
  }
  function closeConnection() {
    setAuthorizationWindow(undefined);
    setOpen(false);
  }
  const hasConnectionMethods = !!ConnectionMethods;
  const accountPanel = hasResourceBrowser || hasConnectionMethods;
  const [calendarOpen, setCalendarOpen] = useState(false);
  const subjectId = authSubjectId(user);
  const currentSubject = useRef(subjectId);
  currentSubject.current = subjectId;
  const assertActive = useCallback(() => {
    if (!subjectId || currentSubject.current !== subjectId)
      throw new Error('当前身份已变化，请重新打开插件。');
  }, [subjectId]);
  const refreshAccounts = useCallback(async () => {
    await Promise.all(
      ['connections-view', 'repository-connections', 'agent-connector-accounts'].map((key) =>
        client.invalidateQueries({ queryKey: [key] })
      )
    );
  }, [client]);
  async function disconnect(connectionId: string) {
    assertActive();
    const connection = connections.find((item) => item.connectionId === connectionId);
    if (connection && ui.disconnect) await ui.disconnect(connection);
    else await apiCommand(`/api/v1/connections/${encodeURIComponent(connectionId)}/disconnect`, {});
    await refreshAccounts();
  }
  function browseRepositories(connectionId: string) {
    return (
      <Button
        type="primary"
        icon={<BookMarked size={16} aria-hidden />}
        onClick={() => setRepositoryAccount(connectionId)}
      >
        {interfaceCopy(ui.resourceTitle ?? '打开资源')}
      </Button>
    );
  }
  function isOwner(connection: ManagedConnection) {
    return isLocalOwner(user)
      ? !!user.ownerId && connection.ownerId === user.ownerId
      : !!user?.accountId && connection.ownerAccountId === user.accountId;
  }
  const hasAccounts = connections.length > 0 || indexed.length > 0;
  const [detailsId, setDetailsId] = useState<string>();
  const reviewing =
    ui.domain &&
    !indexed.some((row) => row.connectionId === detailsId) &&
    connections.find((row) => row.connectionId === detailsId && row.status !== 'revoked');
  const primaryAvailable = services.some((entry) => entry.connectorId === ui.primaryConnectorId);
  const secondaryAvailable = services.some(
    (entry) => entry.connectorId === ui.secondaryConnectorId
  );
  const hasPrimaryAccount = connections.some(
    (item) =>
      item.connectorId === ui.primaryConnectorId && item.status !== 'revoked' && isOwner(item)
  );
  const summaryRows =
    summary || compact
      ? [
          ...indexed
            .filter((row) => row.status !== 'revoked')
            .map((row) => {
              const active =
                row.status === 'active' &&
                (!row.expiresAt || Date.parse(row.expiresAt) > Date.now());
              return {
                id: row.connectionId,
                webAuthorization:
                  row.authMethod === 'oauth-pkce' || row.authMethod === 'device-code',
                label:
                  row.displayLabel || interfaceCopy('账号') + ' · ' + row.connectionId.slice(-8),
                active,
                status:
                  row.status === 'revoke_pending' ? '正在断开' : active ? '已连接' : '需要重新授权'
              };
            }),
          ...connections
            .filter(
              (row) =>
                row.status !== 'revoked' &&
                !indexed.some((item) => item.connectionId === row.connectionId)
            )
            .map((row) => ({
              id: row.connectionId,
              webAuthorization:
                row.authorizationMethod === 'oauth' || row.connectorId === ui.primaryConnectorId,
              label: accountName(row.accountLabel, row.connectorId),
              active: row.status === 'active',
              status: statusLabels[row.status]
            }))
        ]
      : [];
  const connectionMethods = ConnectionMethods && (
    <ConnectionMethods
      webAvailable={primaryAvailable}
      calendarAvailable={secondaryAvailable}
      hasWebAccount={hasPrimaryAccount}
      onWeb={() => {
        setOpen(true);
      }}
      onCalendar={() => {
        setCalendarOpen(true);
      }}
    />
  );
  function manageRepositories(connection: ManagedConnection) {
    setTarget({
      connectionId: connection.connectionId,
      provider,
      accountLabel: connection.accountLabel
    });
    setDetailsId(undefined);
    openConnection(connection.status !== 'active');
  }
  function accountRows(id?: string) {
    return (
      <ul className="plugin-service-list">
        {indexed
          .filter(
            (row) => (!id || row.connectionId === id) && (!compact || row.status !== 'revoked')
          )
          .map((row) => (
            <PluginAccountGrant
              key={row.connectionId}
              row={row}
              readOnly={
                readOnly ||
                connections.some((item) => item.connectionId === row.connectionId && !isOwner(item))
              }
              refresh={refreshAccounts}
              repositoryAction={
                hasResourceBrowser &&
                !readOnly &&
                connections.some(
                  (item) => item.connectionId === row.connectionId && item.status === 'active'
                ) &&
                browseRepositories(row.connectionId)
              }
            />
          ))}
        {connections
          .filter(
            (connection) =>
              (!id || connection.connectionId === id) &&
              (!compact || connection.status !== 'revoked') &&
              !indexed.some((row) => row.connectionId === connection.connectionId)
          )
          .map((connection) => {
            const owner = isOwner(connection);
            const ownership = interfaceCopy(
              connection.visibility === 'organization'
                ? '企业共享'
                : owner
                  ? '我的账号'
                  : '共享账号'
            );
            const method = interfaceCopy(
              connection.authorizationMethod
                ? methodLabels[connection.authorizationMethod]
                : '未记录'
            );
            const supported =
              services.find((entry) => entry.connectorId === connection.connectorId)?.operations ??
              [];
            const canManage = !readOnly && owner && connection.status !== 'revoked';
            const editOperations =
              canManage && connection.status === 'active' && !!supported.length;
            const operations = (
              editOperations
                ? [...new Set([...supported.map((op) => op.id), ...connection.grantedOperations])]
                : connection.grantedOperations
            ).map((id) => ({ id, title: supported.find((op) => op.id === id)?.title ?? id }));
            const remove = canManage && (
              <DisconnectAccountButton
                name={accountName(connection.accountLabel, connection.connectorId)}
                detail={interfaceCopy(
                  'KeeCo 将停止使用这个账号。第三方平台的授权可前往该平台管理。'
                )}
                onConfirm={() => disconnect(connection.connectionId)}
              />
            );
            if (accountPanel) {
              return (
                <ServiceAccountRow
                  key={connection.connectionId}
                  connection={connection}
                  displayName={accountName(connection.accountLabel, connection.connectorId)}
                  statusLabel={interfaceCopy(statusLabels[connection.status])}
                  ownership={ownership}
                  method={method}
                  operations={operations}
                  onChangeOperation={
                    editOperations
                      ? async (id, allowed) => {
                          assertActive();
                          await apiCommand(
                            `/api/v1/connections/${encodeURIComponent(connection.connectionId)}/operations`,
                            {
                              operations: [id],
                              allowed
                            }
                          );
                          await refreshAccounts();
                        }
                      : undefined
                  }
                >
                  {!readOnly &&
                    (canManage || (hasResourceBrowser && connection.status === 'active')) && (
                      <>
                        {hasResourceBrowser &&
                          connection.status === 'active' &&
                          browseRepositories(connection.connectionId)}
                        {hasResourceBrowser && canManage && (
                          <Button
                            {...(connection.status === 'active'
                              ? { variant: 'outlined' as const }
                              : { type: 'primary' as const })}
                            disabled={!service}
                            onClick={() => manageRepositories(connection)}
                          >
                            {interfaceCopy(
                              connection.status === 'active' ? '管理仓库访问' : '重新授权'
                            )}
                          </Button>
                        )}
                        {remove}
                      </>
                    )}
                </ServiceAccountRow>
              );
            }
            return (
              <li key={connection.connectionId}>
                <div className="plugin-service-account-heading">
                  <strong>{connection.accountLabel}</strong>
                  <span>{interfaceCopy(statusLabels[connection.status])}</span>
                </div>
                <dl className="plugin-service-facts">
                  <dt>{interfaceCopy('归属')}</dt>
                  <dd>{ownership}</dd>
                  <dt>{interfaceCopy('使用的认证方式')}</dt>
                  <dd>{method}</dd>
                  <dt>{interfaceCopy('已授权操作')}</dt>
                  <dd>{operations.map((op) => op.title).join('、') || interfaceCopy('未授权')}</dd>
                </dl>
                {canManage && <div className="plugin-service-account-actions">{remove}</div>}
              </li>
            );
          })}
      </ul>
    );
  }
  const [managing, setManaging] = useState(false);
  const first = summaryRows[0];
  const connected = summaryRows.some((row) => row.active);
  const manageInPermissions =
    summaryRows.length > 1 || indexed.some((row) => row.connectionId === first?.id);
  const overview =
    !!useContext(PluginConnectionOverview) &&
    compact &&
    !!ui.domain &&
    !readOnly &&
    accounts.isSuccess &&
    catalog.isSuccess &&
    !!service;
  const connectLabel = interfaceCopy(
    hasConnectionMethods && !primaryAvailable
      ? '配置日历同步'
      : first
        ? '连接另一个账号'
        : ui.domain
          ? '连接账号'
          : '去认证'
  );
  const startConnection = () => {
    setManaging(false);
    setTarget(undefined);
    if (hasConnectionMethods && !primaryAvailable) setCalendarOpen(true);
    else openConnection(true);
  };
  const permissions = compact && accounts.isSuccess && (!!service || summaryRows.length > 0) && (
    <PluginAccessPanel
      triggerMode={!overview ? 'summary' : manageInPermissions ? 'external' : 'link'}
      open={managing}
      onOpenChange={setManaging}
      title={interfaceCopy(ui.accessTitle ?? '操作授权')}
      action={interfaceCopy(summaryRows.length && !readOnly ? '管理权限' : '查看权限')}
    >
      {summaryRows.length ? (
        accountRows()
      ) : service ? (
        <PluginOperationList
          operations={services.flatMap((entry) =>
            entry.operations.map((op) => ({ ...op, id: entry.connectorId + '/' + op.id }))
          )}
        />
      ) : (
        <p>{interfaceCopy('当前后端没有启用此服务。')}</p>
      )}
      {overview && first && (!hasConnectionMethods || !hasPrimaryAccount) && (
        <FormActions>
          <Button onClick={startConnection}>{connectLabel}</Button>
        </FormActions>
      )}
      {primaryAvailable && secondaryAvailable && !readOnly && (
        <FormActions>
          <Button type="primary" onClick={() => setCalendarOpen(true)}>
            {interfaceCopy('配置日历同步')}
          </Button>
        </FormActions>
      )}
    </PluginAccessPanel>
  );
  return (
    <section
      className={
        accountPanel ? 'plugin-service-accounts service-accounts-panel' : 'plugin-service-accounts'
      }
      aria-label={interfaceCopy('账号与授权')}
    >
      {!compact && !summary && (!embedded || (!readOnly && !hasConnectionMethods)) && (
        <header>
          {!embedded && <h2>{interfaceCopy('账号与授权')}</h2>}
          {hasConnectionMethods && !readOnly && service && accounts.isSuccess && !hasAccounts && (
            <StatusNotice as="span" tone="warning" className="connection-empty">
              {interfaceCopy('尚未连接账号')}
            </StatusNotice>
          )}
          {!readOnly && !hasConnectionMethods && (
            <Button
              {...(!hasAccounts ? { type: 'primary' as const } : { variant: 'outlined' as const })}
              icon={hasResourceBrowser && <Plus size={16} aria-hidden />}
              disabled={!service || accounts.isPending || accounts.isError}
              onClick={() => {
                setTarget(undefined);
                setOpen(true);
              }}
            >
              {interfaceCopy('连接账号')}
            </Button>
          )}
        </header>
      )}
      {!compact && !summary && !accountPanel && (
        <dl className="plugin-service-facts">
          <dt>{interfaceCopy('连接方式')}</dt>
          <dd>{ui.defaultAuthentication ?? interfaceCopy('按提供方声明')}</dd>
        </dl>
      )}
      {!compact && catalog.isError && (
        <Alert
          type="error"
          title={interfaceCopy('无法读取可连接的服务。')}
          action={
            <Button
              variant="outlined"
              icon={<RefreshCw size={15} />}
              onClick={() => void catalog.refetch()}
            >
              {interfaceCopy('重试')}
            </Button>
          }
        />
      )}
      {!compact && !catalog.isPending && !catalog.isError && !service && (
        <StatusNotice as="p" tone="info" role="status">
          {interfaceCopy('当前后端没有启用此服务。')}
        </StatusNotice>
      )}
      {summary && accounts.isSuccess && (
        <div className="plugin-account-row">
          <UserRound size={18} aria-hidden />
          <div className="plugin-account-description">
            <strong>{interfaceCopy('账号')}</strong>
            {summaryRows.length ? (
              summaryRows.map((row) => (
                <small key={row.id}>
                  {row.label && row.label + ' · '}
                  {interfaceCopy(row.status)}
                </small>
              ))
            ) : (
              <StatusNotice as="small" tone="warning">
                {interfaceCopy('未连接')}
              </StatusNotice>
            )}
          </div>
          {!readOnly && service && !summaryRows.length && (
            <Button
              variant="outlined"
              icon={<Link2 size={16} />}
              onClick={() => {
                if (
                  hasConnectionMethods &&
                  !services.some((s) => s.connectorId === ui.primaryConnectorId)
                )
                  setCalendarOpen(true);
                else setOpen(true);
              }}
            >
              {interfaceCopy('连接账号')}
            </Button>
          )}
        </div>
      )}
      {compact ? (
        <>
          <PluginConnectionSection
            label={interfaceCopy('已连接的账号')}
            title={interfaceCopy(
              !overview && hasConnectionMethods && !primaryAvailable && secondaryAvailable
                ? '日历同步'
                : ui.domain
                  ? '连接与授权'
                  : '账号认证'
            )}
          >
            {accounts.isSuccess &&
              !overview &&
              summaryRows.map((row) => (
                <PluginAccountRow
                  key={row.id}
                  name={row.label}
                  status={interfaceCopy(
                    row.status === '已连接' && row.webAuthorization ? '已认证' : row.status
                  )}
                  onManage={() => setDetailsId(row.id)}
                >
                  {ui.domain && (
                    <Button variant="outlined" onClick={() => setDetailsId(row.id)}>
                      {interfaceCopy('管理连接')}
                    </Button>
                  )}
                </PluginAccountRow>
              ))}
            {accounts.isError || catalog.isError ? (
              <PluginConnectionMessage
                error
                action={
                  <Button
                    variant="outlined"
                    onClick={() => {
                      if (accounts.isError) void accounts.refetch();
                      if (catalog.isError) void catalog.refetch();
                    }}
                  >
                    {interfaceCopy('重试')}
                  </Button>
                }
              >
                {interfaceCopy(
                  accounts.isError ? '账号授权暂时无法读取' : '无法读取可连接的服务。'
                )}
              </PluginConnectionMessage>
            ) : accounts.isPending || catalog.isPending ? (
              <PluginConnectionMessage>{interfaceCopy('正在读取账号状态')}</PluginConnectionMessage>
            ) : !service ? (
              <PluginConnectionMessage>
                {interfaceCopy('当前后端没有启用此服务。')}
              </PluginConnectionMessage>
            ) : readOnly && !summaryRows.length ? (
              <PluginConnectionMessage>{interfaceCopy('尚未连接账号')}</PluginConnectionMessage>
            ) : overview ? (
              <PluginConnectionCard
                connected={connected}
                account={
                  summaryRows.length > 1
                    ? interfaceCopy('{{count}} 个账号', { count: summaryRows.length })
                    : first?.label
                }
                status={!connected && first ? interfaceCopy(first.status) : undefined}
                description={
                  connected && ui.connectedDescription
                    ? interfaceCopy(ui.connectedDescription)
                    : undefined
                }
                action={{
                  label: first ? interfaceCopy('管理连接') : connectLabel,
                  onClick: !first
                    ? startConnection
                    : manageInPermissions
                      ? () => setManaging(true)
                      : () => setDetailsId(first.id)
                }}
              >
                {permissions}
              </PluginConnectionCard>
            ) : (
              !readOnly &&
              (!hasConnectionMethods || !hasPrimaryAccount) && (
                <ConnectAccountRow
                  prompt={!summaryRows.length}
                  hint={
                    ui.domain &&
                    !summaryRows.length && (
                      <span className="service-connect-summary">
                        <Link2 size={19} aria-hidden />
                        <span>
                          <strong>{interfaceCopy('{{v0}} 账号', { v0: ui.title })}</strong>
                          <small>{interfaceCopy('待连接')}</small>
                          <span>
                            {interfaceCopy(
                              hasResourceBrowser
                                ? '初次连接仅启用仓库和分支读取。'
                                : '读取已授权账号的会议日程。'
                            )}
                          </span>
                        </span>
                      </span>
                    )
                  }
                  label={connectLabel}
                  onConnect={startConnection}
                />
              )
            )}
          </PluginConnectionSection>
          {!overview && permissions}
          {reviewing && ui.domain ? (
            <ServiceAccountReview
              key={reviewing.connectionId}
              logo={ui.icon}
              domain={ui.domain}
              service={ui.title}
              name={accountName(reviewing.accountLabel, reviewing.connectorId)}
              active={reviewing.status === 'active'}
              status={interfaceCopy(statusLabels[reviewing.status])}
              permissions={reviewing.grantedOperations.map(
                (id) =>
                  services
                    .find((entry) => entry.connectorId === reviewing.connectorId)
                    ?.operations.find((op) => op.id === id)?.title ?? id
              )}
              onClose={() => setDetailsId(undefined)}
              onDisconnect={
                !readOnly && isOwner(reviewing)
                  ? () => disconnect(reviewing.connectionId)
                  : undefined
              }
            >
              {!readOnly && hasResourceBrowser && (
                <div className="plugin-service-account-actions">
                  {reviewing.status === 'active' && browseRepositories(reviewing.connectionId)}
                  {isOwner(reviewing) && (
                    <Button
                      variant="outlined"
                      disabled={!service}
                      onClick={() => manageRepositories(reviewing)}
                    >
                      {interfaceCopy(reviewing.status === 'active' ? '管理仓库访问' : '重新授权')}
                    </Button>
                  )}
                </div>
              )}
            </ServiceAccountReview>
          ) : (
            detailsId &&
            summaryRows.some((row) => row.id === detailsId) && (
              <Modal
                open
                footer={null}
                title={summaryRows.find((row) => row.id === detailsId)?.label}
                onCancel={() => setDetailsId(undefined)}
              >
                {accountRows(detailsId)}
              </Modal>
            )
          )}
        </>
      ) : accounts.isPending ? (
        <Skeleton active paragraph={{ rows: summary ? 1 : 3 }} />
      ) : accounts.isError ? (
        <Alert
          type="error"
          title={interfaceCopy('账号授权暂时无法读取')}
          action={
            <Button
              variant="outlined"
              icon={<RefreshCw size={15} />}
              onClick={() => void accounts.refetch()}
            >
              {interfaceCopy('重试')}
            </Button>
          }
        />
      ) : summary ? null : !hasAccounts ? (
        hasConnectionMethods && !readOnly && service ? null : (
          <Empty image={Empty.PRESENTED_IMAGE_SIMPLE} description={interfaceCopy('尚未连接账号')} />
        )
      ) : (
        accountRows()
      )}
      {!summary &&
        hasConnectionMethods &&
        !readOnly &&
        service &&
        !accounts.isError &&
        !accounts.isPending &&
        !compact &&
        connectionMethods}
      {!ConnectionDialog && compact && ui.authorization && open ? (
        <ServiceAuthorizationDialog
          service={ui.authorization}
          dialogTitle={interfaceCopy(target ? '管理仓库访问' : '连接账号') + ' · ' + ui.title}
          connectionId={target?.connectionId}
          authorizationWindow={authorizationWindow}
          onClose={closeConnection}
          onConnected={async () => {
            closeConnection();
            await refreshAccounts();
          }}
        />
      ) : (
        !ConnectionDialog &&
        !(compact && ui.authorization) && (
          <Modal
            title={
              <ConnectionDialogTitle mark={ui.icon}>
                {interfaceCopy(
                  target
                    ? connections.some(
                        (item) =>
                          item.connectionId === target.connectionId && item.status === 'active'
                      )
                      ? '管理仓库访问'
                      : '重新授权'
                    : '连接账号'
                )}{' '}
                · {ui.title}
              </ConnectionDialogTitle>
            }
            open={open}
            onCancel={() => {
              if (!busy) setOpen(false);
            }}
            closable={!busy}
            mask={{ closable: !busy }}
            footer={null}
            overlaySize="compact"
            destroyOnHidden
          >
            <ConnectServiceForm
              {...(ui.authorization && { authorization: ui.authorization.Authorization })}
              showTitle={false}
              fixedProvider={provider}
              connection={target}
              onBusyChange={setBusy}
              onConnected={async () => {
                setOpen(false);
                await refreshAccounts();
              }}
            />
          </Modal>
        )
      )}
      {ConnectionDialog && open && (
        <ConnectionDialog
          onClose={() => setOpen(false)}
          onConnected={refreshAccounts}
          assertActive={assertActive}
        />
      )}
      {SecondaryConnectionDialog && calendarOpen && (
        <SecondaryConnectionDialog
          onClose={() => setCalendarOpen(false)}
          onConnected={refreshAccounts}
          assertActive={assertActive}
        />
      )}
      {ResourceDialog && (
        <ResourceDialog
          open={Boolean(repositoryAccount)}
          onClose={() => setRepositoryAccount(undefined)}
          initialConnectionId={repositoryAccount}
        />
      )}
    </section>
  );
}
