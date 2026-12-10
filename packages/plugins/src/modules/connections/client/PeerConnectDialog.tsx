import { ContentState } from '@keeco/components/basic/ContentState';
import { StatusNotice } from '@keeco/components/basic/StatusNotice';
import { ScanLine, MonitorSmartphone } from 'lucide-react';
import { CapabilityRecordHeader } from '@keeco/components/advanced/market/PluginDetailLayout';
import { SpectrumIcon } from '@keeco/shared/icons/SpectrumIcon';
import { useCallback, useEffect, useRef, useState } from 'react';
import { Link } from 'react-router-dom';
import { needsPairSync, syncPeerPair, refreshPeerDirectories } from './peerConnectionFlow';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { LocalDeviceAuthorization } from './LocalDeviceAuthorization';
import { AccountConnectionDialog } from './ConnectionScanDialog';
import {
  readPeerConnectionReference,
  type PeerConnectionsStatus,
  type PeerNetworkService
} from '@keeco/contracts';
import { PeerPairingStatus } from './PeerPairingStatus';
import { PeerNearbyDevices } from './PeerNearbyDevices';
import { nativeCodeScanner, scannerError } from '@keeco/shared/scan/codeScanner';
import { resolveScanContent } from '@keeco/shared/scan/scanContent';
import './LocalPeerConnections.css';
import {
  Alert,
  Button,
  Input,
  Modal,
  QRCode,
  Select,
  Tabs,
  copyTextToClipboard
} from '@keeco/components/basic';
import { apiRequest } from '@keeco/shared/api/client';
import { interfaceCopy } from '@keeco/shared/interfaceCopy';
import { interfaceLocale } from '@keeco/shared/interfaceLocale';
import { hostCapability } from '@keeco/shared/host/hostCapabilities';

const command = <T,>(action: string, body: unknown = {}) =>
  apiRequest<T>(`/api/v1/connectors/devices/lan/${action}`, { method: 'POST', body });
interface InvitationPreview {
  label: string;
  expiresAt: string;
  remote?: boolean;
  service?: { baseUrl: string; instanceId: string };
}

export function PeerConnectDialog({
  remoteAvailable,
  clientOnly = !hostCapability('peerHosting'),
  name,
  onClose,
  onChanged,
  initialCode,
  initialTab
}: {
  remoteAvailable: boolean;
  clientOnly?: boolean | undefined;
  name: string;
  onClose(): void;
  onChanged(): void;
  initialCode?: string;
  initialTab?: 'join' | 'invite' | 'nearby';
}) {
  const client = useQueryClient();
  const [authorizing, setAuthorizing] = useState(false);
  const [tab, setTab] = useState(
    initialTab && !(clientOnly && initialTab === 'invite')
      ? initialTab
      : clientOnly || initialCode || nativeCodeScanner()
        ? 'join'
        : 'invite'
  );
  const offeredInvitation = useRef(false);
  const [remote, setRemote] = useState(false);
  const [label, setLabel] = useState(name);
  const [serviceId, setServiceId] = useState('');
  const [ttl, setTtl] = useState(3600);
  const [code, setCode] = useState(initialCode ?? '');
  const [invitation, setInvitation] = useState<{
    invitationId?: string;
    code: string;
    qrCode?: string;
    expiresAt: string;
  }>();
  let reference;
  try {
    reference = readPeerConnectionReference(code.trim());
  } catch {
    /* Invalid input is reported on preview. */
  }
  const remoteReference = reference?.relay ? reference : undefined;
  const [preview, setPreview] = useState<InvitationPreview>();
  const serviceOrigin = preview?.service?.baseUrl ?? remoteReference?.endpoint;
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const [busy, setBusy] = useState(false);
  const working = useRef(false);
  const previewVersion = useRef(0);
  const [pairingId, setPairingId] = useState<string>();
  const [syncError, setSyncError] = useState('');
  const progress = useQuery({
    queryKey: ['peer-connect-progress', pairingId ?? invitation?.invitationId],
    enabled: Boolean(invitation || pairingId),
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
  const complete = activePair?.state === 'paired' && activePair.acknowledged;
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
  const inviteExpired = Boolean(invitation && Date.parse(invitation.expiresAt) <= now);
  useEffect(() => {
    if (!initialCode) return;
    let active = true;
    const version = ++previewVersion.current;
    void command<InvitationPreview>('preview', { code: initialCode })
      .then((value) => {
        if (active && version === previewVersion.current) setPreview(value);
      })
      .catch((cause) => {
        if (active && version === previewVersion.current)
          setError(cause instanceof Error ? cause.message : '连接码无法读取');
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
      (!preview?.service && (!remoteReference || service.baseUrl === remoteReference.endpoint)) ||
      (preview?.service &&
        service.baseUrl === preview.service.baseUrl &&
        service.instanceId === preview.service.instanceId)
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
          ttlSeconds: ttl,
          label: label.trim()
        })
      );
    } else {
      await command('prepare', { label: label.trim() });
      setInvitation(await command('invite'));
    }
  }, [remote, selected, ttl, label]);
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
  useEffect(() => {
    // Choosing to display this device's code is already the invitation action.
    if (tab !== 'invite' || offeredInvitation.current) return;
    offeredInvitation.current = true;
    void work(createInvitation);
  }, [tab, work, createInvitation]);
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
      <label>
        {interfaceCopy('允许连接多久')}
        <Select
          aria-label={interfaceCopy('允许连接多久')}
          value={ttl}
          onChange={setTtl}
          disabled={busy}
          options={[
            { value: 900, label: '15 分钟' },
            { value: 3600, label: '1 小时' },
            { value: 86400, label: '24 小时' }
          ]}
        />
      </label>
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
        title={
          <CapabilityRecordHeader
            compact
            name={interfaceCopy('连接设备')}
            icon={<SpectrumIcon name="desktop" size={32} />}
          />
        }
        open
        overlaySize="compact"
        footer={null}
        onCancel={() => {
          if (!busy) onClose();
        }}
      >
        <div className="local-peer-form local-peer-connect-form">
          {!clientOnly && !pairingId && requests.length === 0 && (
            <Tabs
              activeKey={tab}
              onChange={(key) => {
                if (!busy && (key === 'invite' || key === 'join')) {
                  setTab(key);
                  setError('');
                  setNotice('');
                }
              }}
              items={[
                { key: 'invite', label: interfaceCopy('让对方连接'), disabled: busy },
                {
                  key: 'join',
                  label: interfaceCopy('连接对方'),
                  disabled: busy
                }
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
                  busy={busy}
                  clientOnly={clientOnly}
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
                      variant="outlined"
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
                    type="primary"
                    disabled={busy}
                    onClick={() => {
                      onChanged();
                      onClose();
                    }}
                  >
                    {interfaceCopy(
                      activePair.state === 'paired' && activePair.acknowledged
                        ? '完成'
                        : '返回设备列表'
                    )}
                  </Button>
                </div>
              )}
            </>
          ) : tab === 'nearby' ? (
            <PeerNearbyDevices
              status={
                progress.data ?? {
                  available: true,
                  listener: 'off',
                  error: null,
                  endpoint: null,
                  device: null,
                  settings: null,
                  pairs: []
                }
              }
              busy={busy}
              onInvite={
                clientOnly
                  ? undefined
                  : () => {
                      setTab('invite');
                      setError('');
                      setNotice('');
                    }
              }
              onJoin={() => {
                setTab('join');
                setError('');
                setNotice('');
              }}
              onPairUpdated={() => void progress.refetch()}
            />
          ) : tab === 'invite' ? (
            invitation ? (
              <>
                <p>{label}</p>
                <p>{interfaceCopy('在另一台设备上扫码或输入连接码。')}</p>
                {!inviteExpired ? (
                  <QRCode value={invitation.qrCode ?? `keeco-peer:${invitation.code}`} />
                ) : (
                  <StatusNotice as="p" tone="warning" role="status">
                    {interfaceCopy('连接码已过期，请重新生成。')}
                  </StatusNotice>
                )}
                <p>
                  {interfaceCopy('有效期至')}{' '}
                  {new Date(invitation.expiresAt).toLocaleTimeString(interfaceLocale())}
                </p>
                {!inviteExpired && (
                  <StatusNotice as="p" tone="loading" role="status">
                    {interfaceCopy('等待另一台设备连接…')}
                  </StatusNotice>
                )}
                <div className="local-peer-actions">
                  <Button
                    variant="outlined"
                    disabled={busy || inviteExpired}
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
                  <Button
                    variant="outlined"
                    danger={!inviteExpired}
                    disabled={busy}
                    onClick={() =>
                      void work(async () => {
                        await command('cancel-invite');
                        setInvitation(undefined);
                        if (inviteExpired) await createInvitation();
                      })
                    }
                  >
                    {interfaceCopy(inviteExpired ? '重新生成' : '撤销连接码')}
                  </Button>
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
                  <label>
                    {interfaceCopy('设备所在网络')}
                    <Select
                      aria-label={interfaceCopy('设备所在网络')}
                      value={remote ? 'remote' : 'nearby'}
                      disabled={busy}
                      onChange={(value) => setRemote(value === 'remote')}
                      options={[
                        { value: 'nearby', label: interfaceCopy('同一 Wi-Fi 或有线网络') },
                        { value: 'remote', label: interfaceCopy('不同网络') }
                      ]}
                    />
                  </label>
                )}
                {remote && serviceFields}
                <Button
                  type="primary"
                  loading={busy}
                  disabled={!label.trim() || (remote && !selected)}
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
                  type="primary"
                  className="local-peer-scan"
                  loading={busy}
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
                      const action = resolveScanContent(result.value);
                      if (action.kind !== 'connection' || action.connection.kind !== 'device')
                        throw new Error(interfaceCopy('请扫描设备连接码'));
                      setCode(action.connection.code);
                      setPreview(await command('preview', { code: action.connection.code }));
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
                    maxLength={16000}
                    disabled={busy}
                    onChange={(event) => {
                      previewVersion.current += 1;
                      setCode(event.target.value);
                      setPreview(undefined);
                      setError('');
                    }}
                  />
                </label>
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
                  <div className="local-peer-confirm-identity">
                    <MonitorSmartphone size={24} aria-hidden />
                    <strong>{preview.label}</strong>
                  </div>
                  <p>{interfaceCopy('请在对方设备上确认连接。')}</p>
                  {Date.parse(preview.expiresAt) <= now && (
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
                <Button
                  type="primary"
                  loading={busy}
                  disabled={
                    !code.trim() ||
                    Boolean(preview && Date.parse(preview.expiresAt) <= now) ||
                    Boolean((preview?.remote || remoteReference) && (!remoteAvailable || !selected))
                  }
                  onClick={() =>
                    void work(async () => {
                      const cleanCode = code.trim().replace(/^keeco-peer:/, '');
                      if (!preview) {
                        previewVersion.current += 1;
                        setPreview(
                          await command('preview', {
                            code: cleanCode,
                            ...(remoteReference && selected ? { connectionId: selected.id } : {})
                          })
                        );
                        return;
                      }
                      let result: { pairingId: string };
                      if (preview.remote)
                        result = await command('remote-join', {
                          code: cleanCode,
                          connectionId: selected!.id,
                          ttlSeconds: ttl
                        });
                      else {
                        await command('prepare', { code: cleanCode });
                        result = await command('join', { code: cleanCode });
                      }
                      setPairingId(result.pairingId);
                    })
                  }
                >
                  {interfaceCopy(preview ? '连接这台设备' : '继续')}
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
            </>
          )}
          {!pairingId && !requests.length && !preview && tab !== 'nearby' && (
            <div className="local-peer-connection-options">
              {tab === 'invite' && invitation && remoteAvailable && !remote && (
                <Button
                  variant="outlined"
                  disabled={busy}
                  onClick={() =>
                    void work(async () => {
                      await command('cancel-invite');
                      setInvitation(undefined);
                      setRemote(true);
                    })
                  }
                >
                  {interfaceCopy('不同网络连接')}
                </Button>
              )}
              <Button
                variant="outlined"
                disabled={busy}
                onClick={() => {
                  setTab('nearby');
                  setError('');
                }}
              >
                {interfaceCopy('查找附近设备')}
              </Button>
            </div>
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
