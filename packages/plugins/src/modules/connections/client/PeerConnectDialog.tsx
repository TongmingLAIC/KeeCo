import { pluginDialogSlots } from '@keeco/components/advanced/market/PluginWorkspaceDialog';
import { ContentState } from '@keeco/components/basic/ContentState';
import { StatusNotice } from '@keeco/components/basic/StatusNotice';
import { Copy, ScanLine, Share2 } from 'lucide-react';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Link } from 'react-router-dom';
import { needsPairSync, syncPeerPair, refreshPeerDirectories } from './peerConnectionFlow';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { LocalDeviceAuthorization } from './LocalDeviceAuthorization';
import { AccountConnectionDialog } from './ConnectionScanDialog';
import {
  CONNECTION_CODE_LIMIT,
  readConnectionCode,
  type PeerConnectionsStatus,
  type PeerNetworkService
} from '@keeco/contracts';
import { PeerPairingStatus } from './PeerPairingStatus';
import { joinRemotePeer, remoteRepairId } from './peerRemoteJoin';
import {
  PeerNetworkDurationField,
  peerNetworkDurationInput,
  type PeerNetworkDuration
} from './PeerNetworkDuration';
import { ConnectionIdentity, ConnectionInvitation } from './ConnectionInvitation';
import { InvitationInputActions, SaveInvitation } from './InvitationInputActions';
import { PeerNearbyDevices } from './PeerNearbyDevices';
import { nativeCodeScanner, scannerError } from '@keeco/shared/scan/codeScanner';
import { resolveScanContent } from '@keeco/shared/scan/scanContent';
import './LocalPeerConnections.css';
import {
  Alert,
  Button,
  Input,
  Modal,
  Radio,
  Select,
  Tabs,
  copyTextToClipboard
} from '@keeco/components/basic';
import { apiRequest } from '@keeco/shared/api/client';
import { interfaceCopy } from '@keeco/shared/interfaceCopy';
import { hostCapability } from '@keeco/shared/host/hostCapabilities';
import { MobilePeerConnectDialog } from './MobilePeerConnectDialog';

const command = <T,>(action: string, body: unknown = {}) =>
  apiRequest<T>(`/api/v1/connectors/devices/lan/${action}`, { method: 'POST', body });
interface InvitationPreview {
  code: string;
  deviceId?: string;
  fingerprint?: string;
  repairId?: string;
  label: string;
  expiresAt: string;
  remote?: boolean;
  service?: { baseUrl: string; instanceId: string };
}

function deviceCode(value: string) {
  const action = resolveScanContent(value);
  if (action.kind !== 'connection' || action.connection.kind !== 'device')
    throw new Error(interfaceCopy('请扫描设备连接码'));
  return action.connection.code;
}

async function previewInvitation(value: string, connectionId?: string) {
  const rawCode = value.trim();
  const code = rawCode.startsWith('keeco-') ? deviceCode(rawCode) : rawCode;
  const preview = await command<Omit<InvitationPreview, 'code' | 'repairId'>>('preview', {
    code,
    ...(connectionId ? { connectionId } : {})
  });
  if (!preview.remote) return { ...preview, code };
  const repairId = remoteRepairId(await command<PeerConnectionsStatus>('status'), preview);
  return { ...preview, code, ...(repairId ? { repairId } : {}) };
}

function shareableCode(invitation: { code: string; qrCode?: string }) {
  if (typeof navigator.share !== 'function') return;
  for (const value of [invitation.qrCode, invitation.code]) {
    if (!value) continue;
    try {
      const text = deviceCode(value);
      if (!navigator.canShare || navigator.canShare({ text: 'keeco-pair:' })) return text;
    } catch {
      // A legacy invitation can still carry a valid device code without a usable QR value.
    }
  }
}

interface PeerConnectDialogProps {
  remoteAvailable: boolean;
  clientOnly?: boolean | undefined;
  name: string;
  onClose(): void;
  onChanged(): void;
  initialCode?: string;
  initialTab?: 'join' | 'invite' | 'nearby';
}

export function PeerConnectDialog(props: PeerConnectDialogProps) {
  if (props.clientOnly || !hostCapability('peerHosting'))
    return <MobilePeerConnectDialog {...props} />;
  return <HostingPeerConnectDialog {...props} />;
}

function HostingPeerConnectDialog({
  remoteAvailable,
  clientOnly,
  name,
  onClose,
  onChanged,
  initialCode,
  initialTab
}: PeerConnectDialogProps) {
  const client = useQueryClient();
  const [authorizing, setAuthorizing] = useState(false);
  const [tab, setTab] = useState(
    initialTab ?? (initialCode || nativeCodeScanner() ? 'join' : 'invite')
  );
  const [network, setNetwork] = useState<'remote' | 'nearby'>();
  const remote = remoteAvailable && network === 'remote';
  const [label, setLabel] = useState(name);
  const [serviceId, setServiceId] = useState('');
  const [inviteDuration, setInviteDuration] = useState<PeerNetworkDuration>(3600);
  const [joinDuration, setJoinDuration] = useState<PeerNetworkDuration>(3600);
  const [code, setCode] = useState(initialCode ?? '');
  const [invitation, setInvitation] = useState<{
    invitationId?: string;
    code: string;
    qrCode?: string;
    expiresAt: string;
  }>();
  const remoteReference = useMemo(() => {
    if (!code.trim()) return;
    try {
      const parsed = readConnectionCode(code);
      if (parsed.kind === 'device') return parsed.relayService;
    } catch {
      /* Invalid input is reported on preview. */
    }
  }, [code]);
  const [preview, setPreview] = useState<InvitationPreview>();
  const [checkingCode, setCheckingCode] = useState(Boolean(initialCode));
  const target = preview?.service ?? remoteReference;
  const serviceOrigin = target?.baseUrl;
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const [busy, setBusy] = useState(false);
  const working = useRef(false);
  const previewVersion = useRef(0);
  const [pairingId, setPairingId] = useState<string>();
  const [syncError, setSyncError] = useState('');
  const progress = useQuery({
    queryKey: ['peer-connect-progress', pairingId ?? invitation?.invitationId],
    networkMode: 'always',
    enabled: Boolean(invitation || pairingId || tab === 'nearby'),
    retry: false,
    refetchInterval: 2500,
    queryFn: async () => {
      let status = await command<PeerConnectionsStatus>('status');
      const pair = status.pairs.find((entry) => entry.id === pairingId);
      if (pair && needsPairSync(pair)) {
        try {
          await syncPeerPair(client, pair.id);
          setSyncError('');
          status = await command<PeerConnectionsStatus>('status');
        } catch (cause) {
          setSyncError(
            cause instanceof Error ? cause.message : interfaceCopy('暂时无法连接对方设备')
          );
        }
      }
      return status;
    }
  });
  const activePair = progress.data?.pairs.find((pair) => pair.id === pairingId);
  const complete =
    activePair?.state === 'paired' && activePair.acknowledged && !activePair.revocationPending;
  const completedPair = useRef<string | undefined>(undefined);
  useEffect(() => {
    if (complete && completedPair.current !== activePair.id) {
      completedPair.current = activePair.id;
      void refreshPeerDirectories(client);
      onChanged();
    }
  }, [complete, activePair?.id, client, onChanged]);
  const requests =
    invitation && !pairingId
      ? (progress.data?.pairs.filter(
          (pair) =>
            pair.state === 'pending' &&
            pair.direction === 'incoming' &&
            (!invitation.invitationId || pair.invitationId === invitation.invitationId)
        ) ?? [])
      : [];
  useEffect(
    () => () => {
      nativeCodeScanner()?.cancel();
    },
    []
  );
  const [now, setNow] = useState(Date.now());
  const inviteExpired = Boolean(invitation && !(Date.parse(invitation.expiresAt) > now));
  const shareCode =
    invitation && !inviteExpired && tab === 'invite' && !pairingId
      ? shareableCode(invitation)
      : undefined;
  useEffect(() => {
    if (!initialCode) return;
    let active = true;
    const version = ++previewVersion.current;
    void previewInvitation(initialCode)
      .then((value) => {
        if (active && version === previewVersion.current) setPreview(value);
      })
      .catch((cause) => {
        if (active && version === previewVersion.current)
          setError(cause instanceof Error ? cause.message : '连接码无法读取');
      })
      .finally(() => {
        if (active && version === previewVersion.current) setCheckingCode(false);
      });
    return () => {
      active = false;
    };
  }, [initialCode]);
  const activeDeadlineMs = Math.max(
    Number.isFinite(invitation ? Date.parse(invitation.expiresAt) : NaN)
      ? Date.parse(invitation!.expiresAt)
      : Number.NEGATIVE_INFINITY,
    Number.isFinite(preview ? Date.parse(preview.expiresAt) : NaN)
      ? Date.parse(preview!.expiresAt)
      : Number.NEGATIVE_INFINITY
  );
  useEffect(() => {
    if (!Number.isFinite(activeDeadlineMs)) return;
    const initialNow = Date.now();
    setNow(initialNow);
    if (initialNow >= activeDeadlineMs) return;
    let timer: number | undefined;
    const syncAndArm = () => {
      const current = Date.now();
      setNow(current);
      if (timer !== undefined) {
        window.clearInterval(timer);
        timer = undefined;
      }
      if (current >= activeDeadlineMs || document.visibilityState === 'hidden') return;
      timer = window.setInterval(() => {
        const tick = Date.now();
        setNow(tick);
        if (tick >= activeDeadlineMs && timer !== undefined) {
          window.clearInterval(timer);
          timer = undefined;
        }
      }, 1000);
    };
    syncAndArm();
    document.addEventListener('visibilitychange', syncAndArm);
    return () => {
      document.removeEventListener('visibilitychange', syncAndArm);
      if (timer !== undefined) window.clearInterval(timer);
    };
  }, [activeDeadlineMs]);
  const services = useQuery({
    queryKey: ['peer-network-services'],
    enabled: remoteAvailable && (remote || Boolean(preview?.remote || remoteReference)),
    queryFn: () => command<{ services: PeerNetworkService[] }>('remote-services'),
    retry: false
  });
  const matching = (services.data?.services ?? []).filter(
    (service) =>
      tab === 'invite' ||
      !target ||
      (service.baseUrl === target.baseUrl &&
        (!target.instanceId || service.instanceId === target.instanceId))
  );
  const selected =
    matching.find((service) => service.id === serviceId) ??
    (matching.length === 1 ? matching[0] : undefined);
  const createInvitation = useCallback(async () => {
    if (remote) {
      if (!selected) throw new Error(interfaceCopy('请选择连接服务'));
      setInvitation(
        await command('remote-invite', {
          connectionId: selected.id,
          ...peerNetworkDurationInput(inviteDuration),
          label: label.trim()
        })
      );
    } else {
      await command('prepare', { label: label.trim() });
      setInvitation(await command('invite'));
    }
  }, [remote, selected, inviteDuration, label]);
  const work = useCallback(
    async (action: () => Promise<void>) => {
      if (working.current) return;
      working.current = true;
      setBusy(true);
      setError('');
      setNotice('');
      try {
        await action();
      } catch (cause) {
        setError(cause instanceof Error ? cause.message : interfaceCopy('连接未完成，请重试'));
      } finally {
        working.current = false;
        setBusy(false);
        onChanged();
      }
    },
    [onChanged]
  );
  const serviceFields = (
    <>
      {services.isError ? (
        <Alert
          type="error"
          title={interfaceCopy('连接服务暂时无法加载')}
          action={
            <Button variant="outlined" onClick={() => void services.refetch()}>
              {interfaceCopy('重试')}
            </Button>
          }
        />
      ) : matching.length > 0 ? (
        <label>
          {interfaceCopy('连接服务')}
          <Select
            aria-label={interfaceCopy('连接服务')}
            value={selected?.id}
            loading={services.isPending}
            disabled={busy}
            onChange={setServiceId}
            options={matching.map((service) => ({ value: service.id, label: service.name }))}
          />
        </label>
      ) : services.isPending ? (
        <ContentState busy title={interfaceCopy('正在读取连接服务…')} />
      ) : null}
      {!services.isPending && !services.isError && !matching.length && (
        <StatusNotice as="p" tone="neutral">
          {interfaceCopy('尚未连接双方都能使用的服务。')}{' '}
          <Button variant="outlined" onClick={() => setAuthorizing(true)}>
            {interfaceCopy('连接服务')}
          </Button>
        </StatusNotice>
      )}
      {selected && <p>{interfaceCopy('连接经此服务协助建立，传输内容保持加密。')}</p>}
      <PeerNetworkDurationField
        value={tab === 'invite' ? inviteDuration : joinDuration}
        onChange={tab === 'invite' ? setInviteDuration : setJoinDuration}
        disabled={busy}
      />
    </>
  );
  const finishServiceConnection = () => {
    setAuthorizing(false);
    void services.refetch();
    onChanged();
  };
  return (
    <>
      <Modal
        classNames={pluginDialogSlots}
        title={
          <span className="connection-flow-title">
            {interfaceCopy(pairingId || requests.length ? '设备配对' : '连接设备')}
          </span>
        }
        open
        overlaySize="compact"
        footer={null}
        onCancel={() => {
          if (!busy) onClose();
        }}
      >
        <div className="local-peer-form local-peer-connect-form">
          {!pairingId && !requests.length && !preview && (
            <Tabs
              activeKey={tab}
              onChange={(key) => {
                if (!busy && (key === 'invite' || key === 'join' || key === 'nearby')) {
                  setTab(key);
                  setError('');
                  setNotice('');
                }
              }}
              items={[
                ...(!clientOnly
                  ? [{ key: 'invite', label: interfaceCopy('让对方连接'), disabled: busy }]
                  : []),
                {
                  key: 'join',
                  label: interfaceCopy('连接对方'),
                  disabled: busy
                },
                { key: 'nearby', label: interfaceCopy('查找附近设备'), disabled: busy }
              ]}
            />
          )}
          {error && <Alert type="error" title={error} />}
          {notice && (
            <StatusNotice as="p" tone="info" role="status">
              {notice}
            </StatusNotice>
          )}
          {(progress.isError || syncError) && (
            <Alert
              type="warning"
              title={syncError || interfaceCopy('连接状态读取失败')}
              action={
                <Button
                  variant="outlined"
                  loading={progress.isFetching}
                  onClick={() => void progress.refetch()}
                >
                  {interfaceCopy('重试')}
                </Button>
              }
            />
          )}
          {pairingId || requests.length > 0 ? (
            <>
              {(activePair ? [activePair] : requests).map((pair) => (
                <PeerPairingStatus
                  key={pair.id}
                  pair={pair}
                  restored={preview?.repairId === pair.id}
                  localDeviceLabel={
                    progress.data?.device?.label || progress.data?.defaultDeviceLabel || name
                  }
                  busy={busy}
                  ownerSessionAccessAvailable={progress.data?.ownerSessionAccessAvailable}
                  onDecide={(approve, useOwnerSessions) =>
                    void work(async () => {
                      await command('decide', {
                        pairingId: pair.id,
                        approve,
                        ...(useOwnerSessions ? { useOwnerSessions } : {})
                      });
                      setPairingId(pair.id);
                      await progress.refetch();
                    })
                  }
                />
              ))}
              {pairingId && !activePair && !progress.isError && (
                <ContentState busy title={interfaceCopy('正在读取连接状态…')} />
              )}
              {activePair && (
                <div className="local-peer-connect-result">
                  {complete && (
                    <Link
                      className="local-peer-open-sessions"
                      to={`/?homeDevice=${encodeURIComponent(activePair.peerDeviceId)}`}
                      onClick={() => {
                        onChanged();
                        onClose();
                      }}
                    >
                      {interfaceCopy('查看设备会话')}
                    </Link>
                  )}
                  {activePair.state === 'pending' && activePair.direction === 'outgoing' && (
                    <Button
                      className="keeco-decision-cancel"
                      disabled={busy}
                      onClick={() =>
                        void work(async () => {
                          await command('revoke', { pairingId: activePair.id });
                          setPairingId(undefined);
                          setPreview(undefined);
                          setNotice(interfaceCopy('连接请求已取消'));
                        })
                      }
                    >
                      {interfaceCopy('取消请求')}
                    </Button>
                  )}
                  <Button
                    type={activePair.state === 'expired' ? 'default' : 'primary'}
                    className={activePair.state === 'expired' ? 'keeco-decision-cancel' : undefined}
                    disabled={busy}
                    onClick={() => {
                      onChanged();
                      onClose();
                    }}
                  >
                    {interfaceCopy(complete ? '完成' : '关闭')}
                  </Button>
                  {activePair.state === 'expired' && (
                    <Button
                      type="primary"
                      disabled={busy}
                      onClick={() => {
                        setPairingId(undefined);
                        setCode('');
                        setPreview(undefined);
                        setInvitation(undefined);
                        setSyncError('');
                        setNotice('');
                        setError('');
                      }}
                    >
                      {interfaceCopy('重新配对')}
                    </Button>
                  )}
                </div>
              )}
            </>
          ) : tab === 'nearby' ? (
            <PeerNearbyDevices
              status={progress.data}
              busy={busy}
              onInvite={() => {
                setTab('invite');
                setError('');
                setNotice('');
              }}
              onJoin={() => {
                setTab('join');
                setError('');
                setNotice('');
              }}
              onPairUpdated={async () => {
                const refreshed = await progress.refetch();
                onChanged();
                return refreshed.isSuccess ? refreshed.data : undefined;
              }}
            />
          ) : tab === 'invite' ? (
            invitation ? (
              <>
                {!inviteExpired ? (
                  <ConnectionInvitation
                    kind="device"
                    value={invitation.qrCode ?? `keeco-peer:${invitation.code}`}
                    name={progress.data?.device?.label || label}
                    expiresAt={invitation.expiresAt}
                    instruction={interfaceCopy('在另一台设备的 KeeCo 中扫码，或输入连接码。')}
                  />
                ) : (
                  <StatusNotice as="p" tone="warning" role="status">
                    {interfaceCopy('连接码已过期，请重新生成。')}
                  </StatusNotice>
                )}
                {!inviteExpired && (
                  <StatusNotice as="p" tone="neutral" role="status">
                    {interfaceCopy('等待另一台设备连接…')}
                  </StatusNotice>
                )}
                <div className="peer-connect-actions">
                  {remoteAvailable && !remote && (
                    <Button
                      disabled={busy}
                      onClick={() =>
                        void work(async () => {
                          await command('cancel-invite');
                          setInvitation(undefined);
                          setNetwork('remote');
                        })
                      }
                    >
                      {interfaceCopy('不同网络连接')}
                    </Button>
                  )}
                  <Button
                    type={inviteExpired ? 'primary' : 'text'}
                    danger={!inviteExpired}
                    disabled={busy}
                    onClick={() =>
                      void work(async () => {
                        await command('cancel-invite');
                        setInvitation(undefined);
                        if (inviteExpired) await createInvitation();
                        else setInviteDuration(3600);
                      })
                    }
                  >
                    {interfaceCopy(inviteExpired ? '重新生成' : '撤销连接码')}
                  </Button>
                  <SaveInvitation
                    code={invitation.qrCode ?? invitation.code}
                    disabled={busy || inviteExpired}
                  />
                  {shareCode && (
                    <Button
                      icon={<Share2 size={16} aria-hidden />}
                      disabled={busy}
                      onClick={() =>
                        void work(async () => {
                          if (!(Date.parse(invitation.expiresAt) > Date.now()))
                            throw new Error(interfaceCopy('连接码已过期，请重新生成。'));
                          try {
                            await navigator.share({ text: shareCode });
                          } catch (cause) {
                            if (
                              cause &&
                              typeof cause === 'object' &&
                              'name' in cause &&
                              cause.name === 'AbortError'
                            )
                              return;
                            throw new Error(interfaceCopy('无法分享，请复制连接码或扫码。'), {
                              cause
                            });
                          }
                        })
                      }
                    >
                      {interfaceCopy('分享连接码')}
                    </Button>
                  )}
                  {!inviteExpired && (
                    <Button
                      type="primary"
                      icon={<Copy size={16} aria-hidden />}
                      disabled={busy}
                      onClick={() =>
                        void work(async () => {
                          if (!(await copyTextToClipboard(invitation.qrCode ?? invitation.code)))
                            throw new Error(interfaceCopy('复制失败，请重试'));
                          setNotice(interfaceCopy('连接码已复制'));
                        })
                      }
                    >
                      {interfaceCopy('复制连接码')}
                    </Button>
                  )}
                </div>
              </>
            ) : busy && !remote ? (
              <StatusNotice as="p" tone="loading" role="status">
                {interfaceCopy('正在生成连接码…')}
              </StatusNotice>
            ) : (
              <>
                <label>
                  {interfaceCopy('这台设备的名称')}
                  <Input
                    aria-label={interfaceCopy('这台设备的名称')}
                    value={label}
                    maxLength={64}
                    disabled={busy}
                    onChange={(event) => setLabel(event.target.value)}
                  />
                </label>
                {remoteAvailable && (
                  <Radio.Group
                    aria-label={interfaceCopy('设备所在网络')}
                    optionType="button"
                    value={network}
                    disabled={busy}
                    onChange={(event) => setNetwork(event.target.value)}
                    options={[
                      { value: 'nearby', label: interfaceCopy('同一 Wi-Fi 或有线网络') },
                      { value: 'remote', label: interfaceCopy('不同网络连接') }
                    ]}
                  />
                )}
                {(!remoteAvailable || network === 'nearby') && (
                  <p>{interfaceCopy('生成连接码后，本机会开启附近设备连接。')}</p>
                )}
                {remote && serviceFields}
                <Button
                  type="primary"
                  loading={busy}
                  disabled={!label.trim() || (remoteAvailable && !network) || (remote && !selected)}
                  onClick={() => void work(createInvitation)}
                >
                  {interfaceCopy('生成连接码')}
                </Button>
              </>
            )
          ) : (
            <>
              {nativeCodeScanner() && !preview && (
                <Button
                  type={code.trim() ? 'default' : 'primary'}
                  className="local-peer-scan"
                  loading={busy}
                  disabled={checkingCode}
                  onClick={() =>
                    void work(async () => {
                      previewVersion.current += 1;
                      let result;
                      try {
                        result = await nativeCodeScanner()!.scan();
                      } catch (cause) {
                        throw new Error(interfaceCopy(scannerError(cause)), { cause });
                      }
                      if (result.status === 'cancelled') return;
                      const scanned = deviceCode(result.value);
                      setCode(scanned);
                      setJoinDuration(3600);
                      setPreview(await previewInvitation(scanned));
                    })
                  }
                >
                  <ScanLine size={18} aria-hidden />
                  {interfaceCopy('扫一扫')}
                </Button>
              )}
              {!preview && (
                <label>
                  {interfaceCopy('连接码')}
                  <Input.TextArea
                    aria-label={interfaceCopy('连接码')}
                    value={code}
                    rows={2}
                    placeholder={interfaceCopy('粘贴对方设备的连接码')}
                    maxLength={CONNECTION_CODE_LIMIT}
                    disabled={busy}
                    onChange={(event) => {
                      previewVersion.current += 1;
                      setCode(event.target.value);
                      setCheckingCode(false);
                      setJoinDuration(3600);
                      setPreview(undefined);
                      setError('');
                    }}
                  />
                </label>
              )}
              {!preview && (
                <InvitationInputActions
                  disabled={busy || checkingCode}
                  onCode={(code) => {
                    setCode(code);
                    setJoinDuration(3600);
                    setError('');
                  }}
                  onError={setError}
                />
              )}
              {!preview && (
                <StatusNotice as="p" tone={checkingCode || busy ? 'loading' : 'info'}>
                  {interfaceCopy(
                    checkingCode || busy ? '正在核验设备…' : '请核对发起邀请的设备及站点。'
                  )}
                </StatusNotice>
              )}
              {!preview &&
                remoteReference &&
                (remoteAvailable ? (
                  serviceFields
                ) : (
                  <Alert type="warning" title={interfaceCopy('此设备暂不支持跨网络连接')} />
                ))}
              {preview && (
                <>
                  <ConnectionIdentity
                    kind="device"
                    label={interfaceCopy('邀请方设备')}
                    name={preview.label}
                  />
                  <p>
                    {interfaceCopy(
                      preview.repairId
                        ? '此设备已配对。确认后可通过所选服务跨网络连接，已有授权不变。'
                        : '请在对方设备上确认连接。'
                    )}
                  </p>
                  {preview.repairId && busy && (
                    <StatusNotice as="p" tone="loading" role="status">
                      {interfaceCopy('正在恢复连接…')}
                    </StatusNotice>
                  )}
                  {!(Date.parse(preview.expiresAt) > now) && (
                    <StatusNotice as="p" tone="warning" role="status">
                      {interfaceCopy('连接码已过期，请获取新的连接码')}
                    </StatusNotice>
                  )}
                  {preview.remote &&
                    (remoteAvailable ? (
                      serviceFields
                    ) : (
                      <Alert type="warning" title={interfaceCopy('此设备暂不支持跨网络连接')} />
                    ))}
                </>
              )}
              {(!nativeCodeScanner() || code.trim()) && (
                <div className="peer-connect-actions">
                  {!preview && (
                    <Button className="keeco-decision-cancel" disabled={busy} onClick={onClose}>
                      {interfaceCopy('取消')}
                    </Button>
                  )}
                  {preview && (
                    <Button
                      variant="outlined"
                      disabled={busy}
                      onClick={() => {
                        previewVersion.current += 1;
                        setPreview(undefined);
                        setNotice('');
                        setError('');
                      }}
                    >
                      {interfaceCopy('输入连接码')}
                    </Button>
                  )}
                  <Button
                    type="primary"
                    loading={busy}
                    disabled={
                      checkingCode ||
                      !code.trim() ||
                      Boolean(preview && !(Date.parse(preview.expiresAt) > now)) ||
                      Boolean(
                        (preview?.remote || remoteReference) && (!remoteAvailable || !selected)
                      )
                    }
                    onClick={() =>
                      void work(async () => {
                        if (!preview) {
                          previewVersion.current += 1;
                          setPreview(
                            await previewInvitation(
                              code,
                              remoteReference && selected ? selected.id : undefined
                            )
                          );
                          return;
                        }
                        if (!(Date.parse(preview.expiresAt) > Date.now())) {
                          setNow(Date.now());
                          return;
                        }
                        let result: { pairingId: string };
                        if (preview.remote)
                          result = await joinRemotePeer({
                            code: preview.code,
                            connectionId: selected!.id,
                            duration: joinDuration,
                            preview,
                            repairId: preview.repairId,
                            status: await command<PeerConnectionsStatus>('status')
                          });
                        else {
                          await command('prepare', { code: preview.code });
                          result = await command('join', { code: preview.code });
                        }
                        setPairingId(result.pairingId);
                      })
                    }
                  >
                    {interfaceCopy(
                      preview?.repairId ? '恢复跨网络连接' : preview ? '连接这台设备' : '继续'
                    )}
                  </Button>
                </div>
              )}
            </>
          )}
        </div>
      </Modal>
      {authorizing &&
        (serviceOrigin ? (
          <LocalDeviceAuthorization
            open
            initialOrigin={serviceOrigin}
            onClose={() => setAuthorizing(false)}
            onConnected={finishServiceConnection}
          />
        ) : (
          <AccountConnectionDialog
            open
            title={interfaceCopy('连接服务')}
            onClose={() => setAuthorizing(false)}
            onAccountConnected={finishServiceConnection}
          />
        ))}
    </>
  );
}
