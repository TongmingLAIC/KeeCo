import { StatusNotice } from '@keeco/components/basic/StatusNotice';
import {
  ConnectAccountRow,
  PluginConnectionIdentity,
  PluginConnectionSection,
  PluginConnectionMessage
} from '@keeco/components/advanced/market/PluginAccountRow';
import { Disclosure } from '@keeco/components/basic/Disclosure';
import { interfaceCopy, useInterfaceLanguage } from '@keeco/shared/interfaceCopy';
import { useState } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import { Alert, Button, Modal } from '@keeco/components/basic';
import { apiRequest } from '@keeco/shared/api/client';
import { Building2, Cloud, ExternalLink, LineChart, ReceiptText } from 'lucide-react';
import './ProfileConnectionsSection.css';
import { LocalDeviceAuthorization } from '@keeco/plugins/connections/client/LocalDeviceAuthorization';
import { ConnectedEnterpriseCards } from './ConnectedEnterpriseCards';
import { DeviceSessionGrants } from './DeviceSessionGrants';
import { AccountConnectionCode } from './AccountConnectionCode';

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
  const [sessionDevice, setSessionDevice] = useState<{ id: string; name: string } | null>(null);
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
              <Button onClick={() => void query.refetch()}>{interfaceCopy('重试')}</Button>
            )
          }
        >
          {interfaceCopy(query.isError ? '连接暂时无法加载' : '正在读取连接…')}
        </PluginConnectionMessage>
      </PluginConnectionSection>
    );
  if (query.isPending)
    return (
      <StatusNotice as="p" tone="loading" role="status">
        {interfaceCopy('正在读取连接…')}
      </StatusNotice>
    );
  if (query.isError)
    return (
      <Alert
        type="warning"
        title={interfaceCopy('连接暂时无法加载')}
        action={
          <Button type="text" onClick={() => void query.refetch()}>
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
                <Button
                  variant="outlined"
                  onClick={() =>
                    setSessionDevice({
                      id: connection.deviceId!,
                      name: connection.name || interfaceCopy('KeeCo 本地设备')
                    })
                  }
                >
                  {interfaceCopy('会话授权')}
                </Button>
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
                      ? interfaceCopy('本机访问已停止，等待云端确认撤销')
                      : connection.state === 'connecting'
                        ? interfaceCopy('连接尚未完成，请撤销后重新授权')
                        : connection.availability !== 'available'
                          ? interfaceCopy('暂时无法核验远端授权，请检查网络或在 Web 查看设备状态')
                          : interfaceCopy('个人资料与聊天记录保存在本机')}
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
              const target = event.target;
              if (target instanceof Element && target.closest('a, button')) return;
              event.preventDefault();
              setExpanded((current) => (current === connection.id ? null : connection.id));
            }}
          >
            <PluginConnectionIdentity
              name={name}
              status={
                <>
                  {status}
                  {!cloud && (
                    <>
                      {' '}
                      <a href={connection.baseUrl} target="_blank" rel="noopener noreferrer">
                        {connection.baseUrl}
                      </a>
                    </>
                  )}
                </>
              }
              icon={cloud ? <Cloud size={18} /> : <Building2 size={18} />}
            />
            {connection.state !== 'revoked' && (
              <span className="plugin-connection-links">
                {!cloud &&
                  connection.state === 'connected' &&
                  connection.availability === 'available' && (
                    <>
                      <Button
                        size="small"
                        variant="outlined"
                        href={`${connection.baseUrl.replace(/\/+$/, '')}/profile/token`}
                        target="_blank"
                        rel="noopener noreferrer"
                        icon={<LineChart size={15} />}
                        aria-label={interfaceCopy('在企业服务查看{{v0}}的 Token 用量', {
                          v0: name
                        })}
                      >
                        {interfaceCopy('Token 用量')}
                        <ExternalLink size={12} aria-hidden />
                      </Button>
                      <Button
                        size="small"
                        variant="outlined"
                        href={`${connection.baseUrl.replace(/\/+$/, '')}/profile/billing`}
                        target="_blank"
                        rel="noopener noreferrer"
                        icon={<ReceiptText size={15} />}
                        aria-label={interfaceCopy('在企业服务查看{{v0}}的费用账单', { v0: name })}
                      >
                        {interfaceCopy('费用账单')}
                        <ExternalLink size={12} aria-hidden />
                      </Button>
                    </>
                  )}
                <Button
                  size="small"
                  type="primary"
                  danger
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
              </span>
            )}
          </Disclosure.Summary>
          <div className="plugin-connection-details">{details}</div>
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
      aria-label={summary ? interfaceCopy(cloud ? '授权本地设备' : '企业连接') : undefined}
    >
      {!summary && (
        <PluginConnectionSection title={interfaceCopy(cloud ? '授权本地设备' : '企业连接')}>
          {current.map(renderConnection)}
          {cloud ? (
            <ConnectAccountRow
              centered={!current.length}
              href="/device/authorize"
              label={interfaceCopy('授权一台本地设备')}
            />
          ) : (
            <ConnectAccountRow
              centered={!current.length}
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
      {cloud && <AccountConnectionCode />}
      {error && !revokeId && <Alert type="error" title={interfaceCopy(error)} />}
      {notice && <Alert type="success" title={notice} />}
      {summary && current.map(renderConnection)}
      <Modal
        title={interfaceCopy('撤销连接')}
        open={revokeId !== null}
        overlaySize="standard"
        footer={
          <>
            <Button disabled={busy} onClick={() => setRevokeId(null)}>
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
        <p>
          {interfaceCopy(
            '将停止所选设备使用该账号的远端资源，并撤销云端设备授权。本机资料、历史额度和用量保留；企业成员关系、管理员分配的权限和其他设备不受影响。'
          )}
        </p>
      </Modal>
      <LocalDeviceAuthorization
        open={open}
        initialOrigin={current[0]?.baseUrl ?? ''}
        onClose={() => setOpen(false)}
        onConnected={() => {
          setOpen(false);
          setNotice('账号已连接');
          void refresh();
        }}
      />
      {cloud && (
        <DeviceSessionGrants device={sessionDevice} onClose={() => setSessionDevice(null)} />
      )}
    </section>
  );
}
