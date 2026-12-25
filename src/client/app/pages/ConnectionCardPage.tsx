import { ContentState } from '@keeco/components/basic/ContentState';
import { StatusNotice } from '@keeco/components/basic/StatusNotice';
import { Disclosure } from '@keeco/components/basic/Disclosure';
import { useEffect, useRef, useState } from 'react';
import { pollWhileVisible } from '@keeco/shared/hooks/pollWhileVisible';
import { useQueryFocus } from '@keeco/shared/hooks/useQueryFocus';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { Link, useLocation } from 'react-router-dom';
import {
  ChevronRight,
  Copy,
  Building2,
  Globe2,
  Plus,
  QrCode,
  UserRoundPlus,
  ChartNoAxesColumn,
  Monitor,
  ScanLine,
  ShieldCheck
} from 'lucide-react';
import {
  deviceConnectionCard,
  serviceConnectionCard,
  type PeerConnectionsStatus
} from '@keeco/contracts';
import { Alert, Button, NameAvatar, copyTextToClipboard } from '@keeco/components/basic';
import { useAuth, useCan } from '@keeco/shared/auth';
import {
  ConnectionQRCode,
  EnterpriseInviteDialog,
  peerCommand as contributedPeerCommand,
  preparePeerConnection as contributedPreparePeerConnection,
  SystemScanDialog,
  ConnectionVerification
} from '@keeco/shared/pluginUI/workspaceConnections';
import { interfaceCopy, useInterfaceLanguage } from '@keeco/shared/interfaceCopy';
import {
  useAccountConnection,
  type AccountConnectionView
} from '../../shared/hooks/useAccountConnection';
import { nativeCodeScanner } from '../../shared/scan/codeScanner';
import { hostCapability } from '@keeco/shared/host/hostCapabilities';
import { ProfileUnifiedConnection } from './ProfileUnifiedConnection';
import { EnterpriseConnectionAction } from '../components/EnterpriseConnectionAction';
import { AccountWorkContexts } from '@keeco/components/advanced/auth/AccountWorkContexts';
import { AccountLoginMethods } from '@keeco/components/advanced/auth/AccountLoginMethods';
import { catalogAccountConnectionHref } from '../plugins/catalog/managementContributions';
import './ConnectionCardPage.css';

export default function ConnectionCardPage() {
  if (!contributedPeerCommand || !contributedPreparePeerConnection)
    return <ContentState title={interfaceCopy('当前入口不可用。')} />;
  return <AvailableConnectionCard />;
}
function AvailableConnectionCard() {
  useInterfaceLanguage();
  const location = useLocation();
  const { user, refreshUser } = useAuth();
  const canInvite = useCan('user.create');
  const [invite, setInvite] = useState(false);
  const account = useAccountConnection();
  const [scan, setScan] = useState(false);
  const [notice, setNotice] = useState('');
  const cloud = account.data?.mode === 'cloud';
  const local = account.data?.mode === 'local';
  return (
    <div className="connection-card-page">
      <div className="profile-overview-grid">
        <div className="profile-overview-main">
          {cloud && (
            <section
              className="profile-overview-person profile-overview-card"
              aria-label={interfaceCopy('账号')}
            >
              <header className="profile-card-person">
                <NameAvatar fullText={user?.name || 'KeeCo'} size={56} />
                <div className="profile-card-person-text">
                  <strong>{user?.name || 'KeeCo'}</strong>
                  <span>{user?.email || interfaceCopy('未绑定邮箱')}</span>
                </div>
              </header>
              <Disclosure className="profile-card-account">
                <Disclosure.Summary>
                  <ShieldCheck size={20} aria-hidden />
                  <span>{interfaceCopy('账号与安全')}</span>
                </Disclosure.Summary>
                <div className="profile-card-account-content">
                  <div className="profile-card-account-id">
                    <span>{interfaceCopy('账号 ID')}</span>
                    <div>
                      <code>{user?.accountId || interfaceCopy('账号 ID 暂不可用')}</code>
                      {user?.accountId ? (
                        <Button
                          variant="outlined"
                          aria-label={interfaceCopy('复制账号 ID')}
                          icon={<Copy size={16} />}
                          onClick={async () =>
                            setNotice(
                              (await copyTextToClipboard(user.accountId!))
                                ? '账号 ID 已复制'
                                : '复制失败，请重试。'
                            )
                          }
                        />
                      ) : (
                        <Button
                          variant="outlined"
                          onClick={async () => {
                            try {
                              await refreshUser();
                            } catch {
                              setNotice('账号读取失败，请重试。');
                            }
                          }}
                        >
                          {interfaceCopy('重试')}
                        </Button>
                      )}
                    </div>
                  </div>
                  {notice && (
                    <StatusNotice as="p" tone="info" role="status">
                      {interfaceCopy(notice)}
                    </StatusNotice>
                  )}
                  <AccountLoginMethods />
                </div>
              </Disclosure>
              <Link className="profile-usage-link" to="/profile/token" state={location.state}>
                <ChartNoAxesColumn size={20} aria-hidden />
                <span>{interfaceCopy('用量与账单')}</span>
                <ChevronRight size={14} aria-hidden />
              </Link>
            </section>
          )}
          <section
            className="profile-current-device profile-overview-card"
            data-local={local || undefined}
          >
            <div className="profile-current-device-row">
              <span className="profile-device-icon">
                <Monitor size={24} aria-hidden />
              </span>
              <div className="profile-current-device-copy">
                <h2>{interfaceCopy(cloud ? '设备' : '当前设备')}</h2>
                <strong>
                  {cloud ? (
                    interfaceCopy('已授权设备')
                  ) : local ? (
                    <CurrentDeviceName />
                  ) : (
                    interfaceCopy(account.isError ? '暂不可用' : '正在读取…')
                  )}
                </strong>
              </div>
              <Link className="profile-action-link" to={catalogAccountConnectionHref('devices')}>
                {interfaceCopy('管理设备')}
                <ChevronRight size={15} aria-hidden />
              </Link>
            </div>
          </section>
          {local && !account.isError && (
            <section
              className="profile-card-enterprises profile-overview-card"
              aria-label={interfaceCopy('企业')}
            >
              <header className="connection-card-heading">
                <h2>
                  <Building2 size={19} aria-hidden />
                  {interfaceCopy('企业')}
                </h2>
                <EnterpriseConnectionAction className="profile-action-link">
                  <Plus size={16} aria-hidden />
                  {interfaceCopy('连接企业')}
                </EnterpriseConnectionAction>
              </header>
              <ProfileUnifiedConnection summary />
            </section>
          )}
          {cloud && (
            <AccountWorkContexts
              action={
                canInvite && (
                  <Button
                    variant="outlined"
                    icon={<UserRoundPlus size={16} />}
                    onClick={() => setInvite(true)}
                  >
                    {interfaceCopy('邀请加入企业')}
                  </Button>
                )
              }
            />
          )}
        </div>
        <aside
          className="profile-card-code profile-overview-card"
          aria-label={interfaceCopy('名片二维码')}
        >
          <header className="connection-card-heading">
            <h2>
              <QrCode size={19} aria-hidden />
              {interfaceCopy(cloud ? '连接 KeeCo' : local ? '连接设备' : '名片二维码')}
            </h2>
          </header>
          {account.isPending ? (
            <ContentState busy title={interfaceCopy('正在读取名片…')} />
          ) : account.isError ? (
            <>
              <Alert type="error" title={interfaceCopy('连接暂时无法加载')} />
              <Button
                variant="outlined"
                loading={account.isFetching}
                onClick={() => void account.refetch()}
              >
                {interfaceCopy('重试')}
              </Button>
            </>
          ) : cloud ? (
            <div className="connection-card-body">
              {window.location.protocol === 'https:' ? (
                <ConnectionQRCode value={serviceConnectionCard(window.location.origin)} />
              ) : (
                <StatusNotice as="p" tone="warning">
                  {interfaceCopy('请使用 HTTPS 地址打开名片。')}
                </StatusNotice>
              )}
              <div className="connection-card-host">
                <Globe2 size={15} aria-hidden />
                <span>{window.location.host}</span>
              </div>
              {window.location.protocol === 'https:' && (
                <p>{interfaceCopy('扫码后使用自己的账号登录。')}</p>
              )}
            </div>
          ) : (
            <LocalConnectionCard account={account.data} />
          )}
          <div className="profile-card-scan-action">
            <Button variant="outlined" icon={<ScanLine size={20} />} onClick={() => setScan(true)}>
              {interfaceCopy(nativeCodeScanner() ? '扫一扫' : '输入连接码')}
            </Button>
          </div>
        </aside>
      </div>
      {invite && <EnterpriseInviteDialog open onCancel={() => setInvite(false)} />}
      {scan && <SystemScanDialog open onClose={() => setScan(false)} />}
    </div>
  );
}

function CurrentDeviceName() {
  const peerCommand = contributedPeerCommand;
  const status = useQuery({
    queryKey: ['local-peer-connections'],
    enabled: !!peerCommand,
    queryFn: peerCommand ? () => peerCommand<PeerConnectionsStatus>('status') : undefined,
    retry: false
  });
  return <>{status.data?.device?.label || interfaceCopy('本机')}</>;
}

function LocalConnectionCard({ account }: { account: AccountConnectionView }) {
  const peerCommand = contributedPeerCommand;
  const preparePeerConnection = contributedPreparePeerConnection;
  const client = useQueryClient();
  const [pairing, setPairing] = useState(false);
  const focused = useQueryFocus();
  const status = useQuery({
    queryKey: ['local-peer-connections'],
    enabled: !!peerCommand,
    queryFn: peerCommand ? () => peerCommand<PeerConnectionsStatus>('status') : undefined,
    retry: false,
    refetchInterval: pairing && focused ? 2000 : false
  });
  const [issued, setIssued] = useState<{ code: string; qrCode?: string; expiresAt: string } | null>(
    null
  );
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const [now, setNow] = useState(Date.now());
  const lock = useRef(false);
  const renewed = useRef<string | undefined>(undefined);
  const baseline = useRef<Set<string>>(new Set());
  const services = [
    ...new Map(
      account.connections
        .filter((item) => item.state === 'connected' && item.availability !== 'stopped')
        .flatMap((item) => {
          try {
            const url = new URL(item.baseUrl);
            if (url.protocol !== 'https:' || url.username || url.password) return [];
            return [
              [
                url.origin,
                {
                  origin: url.origin,
                  name: item.enterprises?.map((value) => value.name).join('、') || url.host
                }
              ] as const
            ];
          } catch {
            return [];
          }
        })
    ).values()
  ];
  const origin = services.length === 1 ? services[0]!.origin : '';
  const run = async (work: () => Promise<void>) => {
    if (lock.current) return;
    lock.current = true;
    setBusy(true);
    setError('');
    setNotice('');
    try {
      await work();
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : '操作未完成，请重试。');
    } finally {
      lock.current = false;
      setBusy(false);
    }
  };
  const canHost = hostCapability('peerHosting') && !status.data?.clientOnly;
  const issue = () =>
    run(async () => {
      if (!canHost) return;
      if (!peerCommand || !preparePeerConnection) return;
      const ready = await preparePeerConnection();
      client.setQueryData(['local-peer-connections'], ready);
      if (ready.clientOnly) return;
      baseline.current = new Set(ready.pairs.map((pair) => pair.id));
      setIssued(await peerCommand<{ code: string; qrCode?: string; expiresAt: string }>('invite'));
      await status.refetch();
    });
  useEffect(() => {
    if (!pairing) return;
    return pollWhileVisible(() => setNow(Date.now()), 1000);
  }, [pairing]);
  useEffect(() => {
    if (!issued || busy || error || renewed.current === issued.code) return;
    const used = status.data?.pairs.some(
      (pair) => pair.direction === 'incoming' && !baseline.current.has(pair.id)
    );
    if (Date.parse(issued.expiresAt) <= now || used) {
      renewed.current = issued.code;
      void issue();
    }
  }, [issued, busy, error, now, status.data?.pairs]);
  if (status.isPending)
    return (
      <StatusNotice as="p" tone="loading" role="status">
        {interfaceCopy('正在准备设备名片…')}
      </StatusNotice>
    );
  if (status.isError || !status.data)
    return (
      <>
        <Alert type="error" title={interfaceCopy('设备连接暂不可用')} />
        <Button variant="outlined" onClick={() => void status.refetch()}>
          {interfaceCopy('重试')}
        </Button>
      </>
    );
  const data = status.data;
  if (!data.available)
    return (
      <StatusNotice as="p" tone="warning" role="status">
        {interfaceCopy('当前设备暂不支持安全配对。')}
      </StatusNotice>
    );
  if (!canHost)
    return (
      <p>
        {interfaceCopy(
          data.remoteAvailable
            ? '使用蜂窝网络时，请在电脑上选择「不同网络连接」，再扫码或粘贴连接码。'
            : '在另一台设备上打开 KeeCo 的「设备名片」，然后扫码或粘贴对方的连接码。'
        )}
      </p>
    );
  const requests = data.pairs.filter(
    (pair) => pair.direction === 'incoming' && pair.state === 'pending'
  );
  const latestRequest = data.pairs.find(
    (pair) => !baseline.current.has(pair.id) && pair.direction === 'incoming'
  );
  const expires = !!issued && Date.parse(issued.expiresAt) <= now;
  const value = issued
    ? deviceConnectionCard(issued.qrCode ?? issued.code, origin || undefined)
    : '';
  return (
    <>
      {error && <Alert type="error" title={error} />}
      {notice && (
        <StatusNotice as="p" tone="info" role="status">
          {notice}
        </StatusNotice>
      )}
      <div className="connection-card-body">
        {!pairing && (
          <Button
            type="primary"
            icon={<Plus size={17} />}
            onClick={() => {
              setPairing(true);
              void issue();
            }}
          >
            {interfaceCopy('添加设备')}
          </Button>
        )}
        {latestRequest && busy ? (
          <StatusNotice as="p" tone="info" role="status">
            {interfaceCopy(
              latestRequest.state === 'paired'
                ? latestRequest.acknowledged
                  ? '设备已连接'
                  : '已允许连接，等待对方确认'
                : latestRequest.state === 'pending'
                  ? '有设备请求连接'
                  : '本次连接已结束'
            )}
          </StatusNotice>
        ) : expires ? (
          <StatusNotice as="p" tone="warning" role="status">
            {interfaceCopy('二维码已过期')}
          </StatusNotice>
        ) : data.listener === 'listening' && value && value.length <= 2900 ? (
          <ConnectionQRCode value={value} size={280} />
        ) : data.listener === 'listening' && value ? (
          <p>{interfaceCopy('请复制连接码，在另一台设备中粘贴。')}</p>
        ) : busy ? (
          <StatusNotice as="p" tone="loading" role="status">
            {interfaceCopy('正在生成二维码…')}
          </StatusNotice>
        ) : null}
        {data.listener === 'listening' && !latestRequest && issued && !expires && (
          <p>{interfaceCopy('连接同一个 Wi-Fi，扫码后在本机确认。')}</p>
        )}
        {issued && !expires && (
          <Button
            variant="outlined"
            aria-label={interfaceCopy('复制连接码')}
            title={interfaceCopy('复制连接码')}
            icon={<Copy size={15} />}
            disabled={busy}
            onClick={() =>
              void run(async () => {
                if (!(await copyTextToClipboard(value))) throw new Error('复制失败，请重试。');
                setNotice('连接码已复制');
              })
            }
          >
            {interfaceCopy('复制连接码')}
          </Button>
        )}
        {error && !busy && (
          <Button
            variant="outlined"
            onClick={() => {
              renewed.current = undefined;
              void issue();
            }}
          >
            {interfaceCopy('重试')}
          </Button>
        )}
      </div>
      {requests.map((pair) => (
        <div className="connection-card-request" key={pair.id}>
          <strong>{pair.label}</strong>
          <p>{interfaceCopy('请求连接此设备，文件和会话需另行授权。')}</p>
          <ConnectionVerification code={pair.verificationCode} />
          <div className="keeco-decision-actions">
            <Button
              className="keeco-decision-cancel"
              disabled={busy}
              onClick={() =>
                void run(async () => {
                  if (!peerCommand) return;
                  await peerCommand('decide', { pairingId: pair.id, approve: false });
                  await status.refetch();
                  setNotice('已拒绝连接');
                })
              }
            >
              {interfaceCopy('拒绝')}
            </Button>
            <Button
              type="primary"
              loading={busy}
              disabled={!pair.verificationCode}
              onClick={() =>
                void run(async () => {
                  if (!peerCommand) return;
                  await peerCommand('decide', { pairingId: pair.id, approve: true });
                  await status.refetch();
                  setNotice('已允许连接');
                  await client.invalidateQueries({ queryKey: ['connections-view'] });
                })
              }
            >
              {interfaceCopy('一致，允许连接')}
            </Button>
          </div>
        </div>
      ))}
    </>
  );
}
