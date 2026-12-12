import { ContentState } from '@keeco/components/basic/ContentState';
import { StatusNotice } from '@keeco/components/basic/StatusNotice';
import {
  ConnectAccountRow,
  PluginAccountRow,
  PluginConnectionIdentity,
  PluginConnectionSection,
  PluginConnectionMessage
} from '@keeco/components/advanced/market/PluginAccountRow';
import { Disclosure } from '@keeco/components/basic/Disclosure';
import { interfaceCopy, useInterfaceLanguage } from '@keeco/shared/interfaceCopy';
import { desktopConnectionLink } from '@keeco/contracts';
import { useState } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import { Alert, Button, Modal } from '@keeco/components/basic';
import { ListToolbar } from '@keeco/components/advanced/PageSkeletons';
import { apiRequest } from '@keeco/shared/api/client';
import { Building2, Cloud, ExternalLink, Monitor, Unplug } from 'lucide-react';
import './ProfileConnectionsSection.css';
import { AccountConnectionDialog } from '@keeco/plugins/connections/client/SystemScanDialog';
import { ConnectedEnterpriseCards, EnterpriseUsageLinks } from './ConnectedEnterpriseCards';
import { AccountConnectionCode } from '@keeco/plugins/connections/client/AccountConnectionCode';

export {
  useAccountConnection,
  type AccountConnectionView
} from '../../shared/hooks/useAccountConnection';
import {
  accountConnectionQueryKey,
  useAccountConnection,
  type AccountConnectionView
} from '../../shared/hooks/useAccountConnection';

export function ProfileUnifiedConnection({ summary = false }: { summary?: boolean }) {
  useInterfaceLanguage();
  const query = useAccountConnection();
  const client = useQueryClient();
  const [expanded, setExpanded] = useState<string | null>(null);
  const [open, setOpen] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const [revokeId, setRevokeId] = useState<string | null>(null);
  const run = async (work: () => Promise<void>) => {
    setBusy(true);
    setError('');
    setNotice('');
    try {
      await work();
    } catch {
      setError('操作未完成，请重试。');
    } finally {
      setBusy(false);
    }
  };
  const refresh = async () => {
    await Promise.all([
      client.invalidateQueries({ queryKey: accountConnectionQueryKey }),
      client.invalidateQueries({
        predicate: (query) =>
          query.queryKey.includes('default-model') ||
          query.queryKey[0] === 'peer-session-navigation' ||
          (query.queryKey[0] === 'self' && query.queryKey[1] === 'models') ||
          // First-use readiness: a just-authorized (or revoked) enterprise
          // connection changes the authorized execution catalog AND the
          // agent/runtime availability projections — the mounted
          // runtime-modes and agent-center views must re-read immediately,
          // not wait out their 30s staleTime. The SAME shared query keys the
          // hooks own; there is no second mobile cache to clear.
          (query.queryKey[0] === 'tenant' && query.queryKey[1] === 'runtimeModes') ||
          (query.queryKey[0] === 'self' &&
            query.queryKey[1] === 'agentCenter' &&
            query.queryKey[2] === 'agents')
      })
    ]);
  };
  if (!summary && (query.isPending || query.isError))
    return (
      <PluginConnectionSection title={interfaceCopy('服务连接')}>
        <PluginConnectionMessage
          error={query.isError}
          action={
            query.isError && (
              <Button variant="outlined" onClick={() => void query.refetch()}>
                {interfaceCopy('重试')}
              </Button>
            )
          }
        >
          {interfaceCopy(query.isError ? '连接暂时无法加载' : '正在读取连接…')}
        </PluginConnectionMessage>
      </PluginConnectionSection>
    );
  if (query.isPending) return <ContentState busy title={interfaceCopy('正在读取连接…')} />;
  if (query.isError)
    return (
      <Alert
        type="warning"
        title={interfaceCopy('连接暂时无法加载')}
        action={
          <Button variant="outlined" onClick={() => void query.refetch()}>
            {interfaceCopy('重试')}
          </Button>
        }
      />
    );
  const cloud = query.data.mode === 'cloud';
  const current = query.data.connections.filter((connection) => connection.state !== 'revoked');
  const renderConnection = (connection: AccountConnectionView['connections'][number]) => {
    const details = (
      <>
        {summary && !cloud && (
          <div className="profile-enterprise-summary">
            <Building2 size={22} aria-hidden />
            <div>
              {(connection.enterprises?.length
                ? connection.enterprises
                : [{ id: connection.id, name: connection.baseUrl }]
              ).map((enterprise) => (
                <strong key={enterprise.id}>{enterprise.name}</strong>
              ))}
              <StatusNotice
                as="span"
                tone={
                  connection.state === 'revoked'
                    ? 'warning'
                    : connection.state === 'revocation_pending'
                      ? 'info'
                      : connection.state !== 'connected'
                        ? 'info'
                        : connection.availability !== 'available'
                          ? 'warning'
                          : connection.enterprises?.length
                            ? 'info'
                            : 'neutral'
                }
                className="profile-enterprise-state"
                data-connected={
                  (connection.state === 'connected' && connection.availability === 'available') ||
                  undefined
                }
              >
                {interfaceCopy(
                  connection.state === 'revoked'
                    ? '已断开'
                    : connection.state === 'revocation_pending'
                      ? '断开待确认'
                      : connection.state !== 'connected'
                        ? '连接未完成'
                        : connection.availability !== 'available'
                          ? '暂不可用'
                          : connection.enterprises?.length
                            ? '已连接'
                            : '账号已连接，尚未加入企业'
                )}
              </StatusNotice>
            </div>
            <Button
              variant="outlined"
              aria-expanded={expanded === connection.id}
              onClick={() => setExpanded(expanded === connection.id ? null : connection.id)}
            >
              {interfaceCopy(expanded === connection.id ? '收起' : '管理')}
            </Button>
          </div>
        )}
        {!cloud && expanded === connection.id && (
          <ConnectedEnterpriseCards connection={connection} headerChrome={summary} />
        )}
        {expanded === connection.id &&
          (cloud ||
            summary ||
            connection.state !== 'connected' ||
            connection.availability !== 'available') && (
            <div className="account-connection-footer">
              {cloud && connection.state === 'connected' && (
                <p>{interfaceCopy('此设备可用你的账号访问会话。')}</p>
              )}
              {(connection.state !== 'connected' || connection.availability !== 'available') && (
                <StatusNotice
                  as="p"
                  tone={
                    connection.state === 'revoked'
                      ? 'warning'
                      : connection.state === 'revocation_pending'
                        ? 'warning'
                        : connection.state === 'connecting'
                          ? 'warning'
                          : connection.availability !== 'available'
                            ? 'warning'
                            : 'info'
                  }
                  role="status"
                >
                  {connection.state === 'revoked'
                    ? interfaceCopy('设备授权已撤销，本地使用不受影响')
                    : connection.state === 'revocation_pending'
                      ? interfaceCopy('本机访问已停止，服务尚未确认撤销。')
                      : connection.state === 'connecting'
                        ? interfaceCopy('连接尚未完成，请撤销后重新授权')
                        : interfaceCopy('无法核验授权，请检查网络或在网页查看设备状态。')}
                </StatusNotice>
              )}
              {summary && connection.state !== 'revoked' && (
                <Button
                  variant="outlined"
                  onClick={() => {
                    setNotice('');
                    setError('');
                    setRevokeId(connection.id);
                  }}
                >
                  {connection.state === 'revocation_pending'
                    ? interfaceCopy('重试云端撤销')
                    : interfaceCopy('断开此设备连接')}
                </Button>
              )}
            </div>
          )}
      </>
    );
    if (!summary) {
      const name = cloud
        ? connection.name || interfaceCopy('KeeCo 本地设备')
        : connection.enterprises?.map((enterprise) => enterprise.name).join('、') ||
          new URL(connection.baseUrl).host;
      const status =
        connection.state === 'revoked'
          ? interfaceCopy('已撤销')
          : connection.state === 'revocation_pending'
            ? interfaceCopy('撤销待确认')
            : connection.state === 'connecting'
              ? interfaceCopy('待完成')
              : connection.availability === 'available'
                ? interfaceCopy('已连接')
                : interfaceCopy('暂不可用');
      return (
        <Disclosure
          key={connection.id}
          className="plugin-connection-disclosure"
          open={expanded === connection.id}
        >
          <Disclosure.Summary
            onClick={(event) => {
              event.preventDefault();
              setExpanded((current) => (current === connection.id ? null : connection.id));
            }}
          >
            <PluginConnectionIdentity
              name={name}
              status={status}
              icon={cloud ? <Cloud size={18} /> : <Building2 size={18} />}
            />
          </Disclosure.Summary>
          {expanded === connection.id && (
            <div className="plugin-connection-details">
              {!cloud && (
                <a
                  className="plugin-connection-address"
                  href={connection.baseUrl}
                  target="_blank"
                  rel="noopener noreferrer"
                >
                  {connection.baseUrl}
                  <ExternalLink size={14} aria-hidden />
                </a>
              )}
              <ListToolbar
                filters={false}
                className="plugin-connection-controls"
                actions={
                  <Button
                    size="small"
                    variant="outlined"
                    danger
                    icon={<Unplug size={16} />}
                    onClick={() => {
                      setNotice('');
                      setError('');
                      setRevokeId(connection.id);
                    }}
                  >
                    {connection.state === 'revocation_pending'
                      ? interfaceCopy('重试云端撤销')
                      : interfaceCopy('撤销连接')}
                  </Button>
                }
              >
                {!cloud &&
                  connection.state === 'connected' &&
                  connection.availability === 'available' && (
                    <EnterpriseUsageLinks baseUrl={connection.baseUrl} name={name} />
                  )}
              </ListToolbar>
              {details}
            </div>
          )}
        </Disclosure>
      );
    }
    return (
      <article className="account-connection-row" key={connection.id}>
        {details}
      </article>
    );
  };
  const beginConnection = () => {
    setOpen(true);
    setError('');
    setNotice('');
  };
  return (
    <section
      className={summary ? 'account-connection' : undefined}
      aria-label={summary ? interfaceCopy(cloud ? '设备授权' : '企业连接') : undefined}
    >
      {!summary && (
        <PluginConnectionSection title={interfaceCopy(cloud ? '设备授权' : '企业连接')}>
          {cloud && (
            <PluginAccountRow
              name={interfaceCopy('当前浏览器')}
              status={interfaceCopy('已登录')}
              icon={<Monitor size={20} />}
            >
              <Button variant="outlined" href="/profile/devices">
                {interfaceCopy('管理登录设备')}
              </Button>
            </PluginAccountRow>
          )}
          {current.map(renderConnection)}
          {cloud ? (
            <div className="account-connection-actions">
              {window.location.protocol === 'https:' && (
                <Button variant="outlined" href={desktopConnectionLink(window.location.origin)}>
                  {interfaceCopy('连接本机桌面应用')}
                </Button>
              )}
              <AccountConnectionCode />
            </div>
          ) : (
            <ConnectAccountRow
              prompt={!current.length}
              label={interfaceCopy('连接企业')}
              onConnect={beginConnection}
            />
          )}
        </PluginConnectionSection>
      )}
      {summary && current.length === 0 && (
        <StatusNotice as="p" tone="warning">
          {interfaceCopy('尚未连接企业')}
        </StatusNotice>
      )}
      {error && !revokeId && <Alert type="error" title={interfaceCopy(error)} />}
      {notice && <Alert type="success" title={notice} />}
      {summary && current.map(renderConnection)}
      <Modal
        title={interfaceCopy('撤销连接')}
        open={revokeId !== null}
        overlaySize="standard"
        footer={
          <>
            <Button variant="outlined" disabled={busy} onClick={() => setRevokeId(null)}>
              {interfaceCopy('取消')}
            </Button>
            <Button
              type="primary"
              loading={busy}
              danger
              onClick={() =>
                void run(async () => {
                  await apiRequest(
                    `/api/v1/account/${cloud ? 'device-access' : 'connection'}/${revokeId}/revoke`,
                    { method: 'POST' }
                  );
                  setRevokeId(null);
                  setNotice('撤销请求已提交');
                  await refresh();
                })
              }
            >
              {interfaceCopy('确认撤销')}
            </Button>
          </>
        }
        onCancel={() => {
          if (!busy) setRevokeId(null);
        }}
      >
        {error && <Alert type="error" title={interfaceCopy(error)} />}
        <p>{interfaceCopy('撤销后，此设备将无法访问该账号的会话和企业资源。')}</p>
      </Modal>
      {open && (
        <AccountConnectionDialog
          open
          onClose={() => setOpen(false)}
          onAccountConnected={() => {
            setOpen(false);
            setNotice('账号已连接');
          }}
        />
      )}
    </section>
  );
}
