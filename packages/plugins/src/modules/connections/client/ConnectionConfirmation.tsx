import { pluginDialogSlots } from '@keeco/components/advanced/market/PluginWorkspaceDialog';
import { StatusNotice } from '@keeco/components/basic/StatusNotice';
import { useEffect, useRef, useState } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { useHref, useInRouterContext, useLinkClickHandler } from 'react-router-dom';
import {
  enterpriseInvitationUrl,
  type ConnectionCode,
  type PeerNetworkService,
  type PeerConnectionsStatus
} from '@keeco/contracts';
import { Alert, Button, Checkbox, Modal } from '@keeco/components/basic';
import { apiRequest } from '@keeco/shared/api/client';
import { interfaceCopy, useInterfaceLanguage } from '@keeco/shared/interfaceCopy';
import type { AccountConnectionView } from '@keeco/shared/hooks/useAccountConnection';
import { LocalDeviceAuthorization } from './LocalDeviceAuthorization';
import {
  connectedService,
  pairingComplete,
  needsPairSync,
  syncPeerPair,
  preparePeerConnection,
  peerCommand as peer
} from './peerConnectionFlow';
import { ConnectionBrowserButton } from './ConnectionBrowserButton';
import { ConnectionIdentity } from './ConnectionInvitation';
import './ConnectionScanDialog.css';
import './LocalPeerConnections.css';
import { ConnectionVerification } from './ConnectionVerification';
import { PeerNetworkDurationField, type PeerNetworkDuration } from './PeerNetworkDuration';
import { joinRemotePeer, remoteRepairId } from './peerRemoteJoin';
import connectionIcon from '@keeco/shared/assets/mobile/devices/connection.png';
import verifiedIcon from '@keeco/shared/assets/mobile/devices/shield.png';
import { MobileTopBar } from '@keeco/components/mobile/MobileTopBar';
import completeIcon from '@keeco/shared/assets/mobile/welcome/circle-check.svg';
import deviceIcon from '@keeco/shared/assets/mobile/welcome/paired-device.svg';
import linkIcon from '@keeco/shared/assets/mobile/welcome/paired-link.svg';
import shieldIcon from '@keeco/shared/assets/mobile/welcome/shield.svg';
import { useMobileForm } from '@keeco/shared/hooks/useMobileForm';
import './MobilePeer.css';

type AccountPreview = {
  accountId: string;
  displayName: string;
  baseUrl: string;
  expiresAt: string;
  enterprises?: { id: string; name: string }[];
};
type DevicePreview = {
  deviceId?: string;
  label: string;
  endpoint: string | null;
  fingerprint: string;
  expiresAt: string;
  remote?: boolean;
  service?: Pick<PeerNetworkService, 'baseUrl' | 'instanceId'>;
};
function DeviceSessionsLink({
  device,
  mobile,
  onClose
}: {
  device: string;
  mobile: boolean;
  onClose(): void;
}) {
  const to = '/?homeDevice=' + encodeURIComponent(device);
  const href = useHref(to);
  const navigate = useLinkClickHandler<HTMLElement>(to);
  return (
    <Button
      href={href}
      mobileAction={mobile ? 'primary' : undefined}
      onClick={(event) => {
        onClose();
        navigate(event);
      }}
    >
      {interfaceCopy('查看设备会话')}
    </Button>
  );
}

export function ConnectionConfirmation({
  open,
  onClose,
  onRescan,
  rescanLabel = '重新扫描',
  onAccountConnected,
  onUseInvitation,
  enterpriseName,
  remoteService,
  confirmService = false,
  workspace = false,
  connection: parsed
}: {
  open: boolean;
  onClose(): void;
  onRescan?(): void;
  rescanLabel?: '重新扫描' | '更换连接码';
  onAccountConnected?(): void;
  onUseInvitation?(): void;
  enterpriseName?: string;
  remoteService?: PeerNetworkService;
  confirmService?: boolean;
  workspace?: boolean;
  connection: ConnectionCode;
}) {
  const locale = useInterfaceLanguage();
  const inRouter = useInRouterContext();
  const mobile = useMobileForm() && parsed.kind === 'device';
  const serviceOrigin =
    parsed.kind === 'device' && !parsed.remote ? parsed.serviceOrigin : undefined;
  const client = useQueryClient();
  const [preview, setPreview] = useState<AccountPreview | DevicePreview | null>(null);
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const [result, setResult] = useState('');
  const [waiting, setWaiting] = useState<string>();
  const [confirmedDevice, setConfirmedDevice] = useState<string>();
  const [repairAddress, setRepairAddress] = useState(false);
  const [repairId, setRepairId] = useState<string>();
  const [needsService, setNeedsService] = useState(false);
  const [withService, setWithService] = useState(true);
  const [duration, setDuration] = useState<PeerNetworkDuration>(3600);
  const [authorize, setAuthorize] = useState<{ origin: string; enterpriseCode?: string } | null>(
    null
  );
  const [existingInvite, setExistingInvite] = useState(false);
  const working = useRef(false);
  const verifiedDevice = useRef<DevicePreview | null>(null);
  const refresh = async () => {
    await Promise.all(
      [
        'account-connection',
        'local-peer-connections',
        'connections-view',
        'peer-session-navigation'
      ].map((key) => client.invalidateQueries({ queryKey: [key] }))
    );
    await client.invalidateQueries({
      predicate: (q) =>
        q.queryKey.includes('default-model') ||
        q.queryKey[0] === 'self' ||
        q.queryKey[0] === 'tenant'
    });
  };
  const accounts = () => apiRequest<AccountConnectionView>('/api/v1/account/connection');
  const existingPair = (status: PeerConnectionsStatus) =>
    parsed.kind === 'device'
      ? status.pairs?.find(
          (pair) =>
            pair.peerDeviceId === (parsed.deviceId ?? verifiedDevice.current?.deviceId) &&
            !pair.revocationPending &&
            ['pending', 'paired'].includes(pair.state)
        )
      : undefined;
  const inspect = async () => {
    setPreview(null);
    setRepairAddress(false);
    setRepairId(undefined);
    setResult('');
    if (parsed.kind === 'service' || parsed.kind === 'enterprise') {
      const linked = connectedService(await accounts(), parsed.origin);
      if (linked && parsed.kind === 'enterprise') setExistingInvite(true);
      else if (linked) setResult('账号已连接');
      else
        setAuthorize({
          origin: parsed.origin,
          ...(parsed.kind === 'enterprise' ? { enterpriseCode: parsed.code } : {})
        });
      return;
    }
    if (parsed.kind === 'account') {
      const value = await apiRequest<AccountPreview>('/api/v1/account/connection/preview', {
        method: 'POST',
        body: { authorizationCode: parsed.code }
      });
      const linked = connectedService(await accounts(), parsed.origin, value.accountId);
      setPreview(value);
      if (linked) setResult('账号已连接');
      return;
    }
    const status = await peer<PeerConnectionsStatus>('status');
    if (!status.available) throw new Error('此设备暂不支持安全配对。');
    if (parsed.remote && (!status.remoteAvailable || !remoteService))
      throw new Error(interfaceCopy('此设备暂不支持跨网络连接'));
    if (parsed.deviceId && status.device?.deviceId === parsed.deviceId) {
      setResult('这是本机名片');
      return;
    }
    const existing = existingPair(status);
    if (existing && serviceOrigin && !connectedService(await accounts(), serviceOrigin)) {
      setAuthorize({ origin: serviceOrigin });
      return;
    }
    if (existing && !pairingComplete(existing)) {
      setWaiting(existing.id);
      return;
    }
    const value = await peer<DevicePreview>('preview', {
      code: parsed.code,
      ...(parsed.remote && remoteService ? { connectionId: remoteService.id } : {})
    });
    if (
      Boolean(value.remote) !== Boolean(parsed.remote) ||
      (parsed.remote &&
        (!value.service ||
          value.service.baseUrl !== remoteService?.baseUrl ||
          value.service.instanceId !== remoteService.instanceId))
    )
      throw new Error(interfaceCopy('两台设备需要选择同一个连接服务'));
    if (parsed.remote && parsed.deviceId && parsed.deviceId !== value.deviceId)
      throw new Error(interfaceCopy('设备证书已更改，请检查原配对记录。'));
    verifiedDevice.current = value;
    if (value.deviceId && value.deviceId === status.device?.deviceId) {
      setResult('这是本机名片');
      return;
    }
    const resolvedPair = existingPair(status);
    if (parsed.remote) {
      const id = remoteRepairId(status, value);
      if (!resolvedPair || id) {
        setRepairId(id);
        setPreview(value);
      } else setWaiting(resolvedPair.id);
      return;
    }
    if (resolvedPair && pairingComplete(resolvedPair)) {
      if (value.fingerprint && resolvedPair.fingerprint !== value.fingerprint)
        throw new Error(interfaceCopy('设备证书已更改，请检查原配对记录。'));
      if (value.endpoint && resolvedPair.endpoint !== value.endpoint) {
        setRepairAddress(true);
        setPreview(value);
        setNeedsService(
          Boolean(serviceOrigin && !connectedService(await accounts(), serviceOrigin))
        );
        return;
      }
      if (serviceOrigin && !connectedService(await accounts(), serviceOrigin))
        setAuthorize({ origin: serviceOrigin });
      else {
        setConfirmedDevice(resolvedPair.peerDeviceId);
        setResult('设备已配对');
      }
      return;
    }
    if (resolvedPair) {
      setWaiting(resolvedPair.id);
      return;
    }
    const missing = serviceOrigin ? !connectedService(await accounts(), serviceOrigin) : false;
    setNeedsService(missing);
    setPreview(value);
  };
  const run = async (work: () => Promise<void>) => {
    if (working.current) return;
    working.current = true;
    setBusy(true);
    setError('');
    try {
      await work();
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : '连接未完成，请重试。');
    } finally {
      working.current = false;
      setBusy(false);
    }
  };
  const pairDevice = async () => {
    if (parsed.kind !== 'device') return;
    const status = await peer<PeerConnectionsStatus>('status');
    const existing = existingPair(status);
    if (
      existing &&
      verifiedDevice.current?.fingerprint &&
      existing.fingerprint !== verifiedDevice.current.fingerprint
    )
      throw new Error(interfaceCopy('设备证书已更改，请检查原配对记录。'));
    if (repairAddress && existing && pairingComplete(existing)) {
      await preparePeerConnection(parsed.code);
      const repaired = await peer<{ pairingId: string }>('join', { code: parsed.code });
      if (repaired.pairingId !== existing.id) throw new Error(interfaceCopy('连接状态读取失败'));
      setConfirmedDevice(existing.peerDeviceId);
      setResult('设备连接已恢复');
      setPreview(null);
      void refresh();
      return;
    }
    if (parsed.remote) {
      if (!repairId && existing && !pairingComplete(existing)) {
        setWaiting(existing.id);
        setPreview(null);
        return;
      }
      if (!remoteService || !verifiedDevice.current?.remote)
        throw new Error(interfaceCopy('此设备暂不支持跨网络连接'));
      const pair = await joinRemotePeer({
        code: parsed.code,
        connectionId: remoteService.id,
        duration,
        preview: verifiedDevice.current,
        repairId,
        status
      });
      if (repairId) {
        setConfirmedDevice(verifiedDevice.current.deviceId);
        setResult('跨网络连接已恢复');
      } else setWaiting(pair.pairingId);
      setPreview(null);
      void refresh();
      return;
    }
    if (existing && pairingComplete(existing)) {
      setConfirmedDevice(existing.peerDeviceId);
      setResult('设备已配对');
      return;
    }
    if (existing) setWaiting(existing.id);
    else {
      await preparePeerConnection(parsed.code);
      const pair = await peer<{ pairingId: string }>('join', { code: parsed.code });
      setWaiting(pair.pairingId);
    }
    setPreview(null);
    void refresh();
  };
  const progress = useQuery({
    queryKey: ['scan-pair-progress', waiting],
    enabled: open && !!waiting,
    networkMode: 'always',
    gcTime: 0,
    queryFn: async () => {
      let status = await peer<PeerConnectionsStatus>('status');
      let pair = status.pairs.find((item) => item.id === waiting);
      if (pair && needsPairSync(pair)) {
        try {
          await syncPeerPair(client, pair.id);
        } catch {
          // The locally verified pending record can still be compared or cancelled offline.
          return { pair, interrupted: true };
        }
        status = await peer<PeerConnectionsStatus>('status');
        pair = status.pairs.find((item) => item.id === waiting);
      }
      if (!pair) throw new Error('配对记录暂不可用，请重试。');
      return { pair, interrupted: false };
    },
    retry: false,
    refetchInterval: (query) =>
      query.state.error ||
      query.state.data?.interrupted ||
      pairingComplete(query.state.data?.pair) ||
      ['rejected', 'revoked', 'expired'].includes(query.state.data?.pair.state ?? '')
        ? false
        : 2000
  });
  useEffect(() => {
    if (open) void run(inspect);
  }, [open]);
  const currentPair = progress.data?.pair;
  const interrupted = progress.isError || progress.data?.interrupted;
  useEffect(() => {
    if (pairingComplete(currentPair)) void refresh();
  }, [currentPair?.state, currentPair?.acknowledged]);
  const [expired, setExpired] = useState(false);
  useEffect(() => {
    if (!preview || parsed.kind !== 'device') return;
    const expires = Date.parse(preview.expiresAt);
    const remaining = expires - Date.now();
    setExpired(!(remaining > 0));
    if (!(remaining > 0) || remaining > 2_147_483_647) return;
    const update = () => setExpired(Date.now() >= expires);
    const timer = window.setTimeout(update, remaining);
    document.addEventListener('visibilitychange', update);
    return () => {
      window.clearTimeout(timer);
      document.removeEventListener('visibilitychange', update);
    };
  }, [preview, parsed.kind]);
  const authorizationOrigin =
    authorize?.origin ??
    (onUseInvitation && parsed.kind === 'service' && !result && !error ? parsed.origin : undefined);
  if (authorizationOrigin)
    return (
      <LocalDeviceAuthorization
        open={open}
        checking={!authorize}
        autoStart={!confirmService && !onUseInvitation}
        onUseInvitation={onUseInvitation}
        enterpriseName={enterpriseName}
        initialOrigin={authorizationOrigin}
        enterpriseCode={authorize?.enterpriseCode}
        onClose={() => {
          setAuthorize(null);
          if (parsed.kind !== 'device') onClose();
        }}
        onConnected={() => {
          setAuthorize(null);
          setNeedsService(false);
          if (parsed.kind === 'device') void run(pairDevice);
          else {
            setResult('账号已连接');
            void refresh();
            onAccountConnected?.();
          }
        }}
      />
    );
  const pairState = currentPair?.revocationPending ? 'revoked' : currentPair?.state;
  const done = !!result || (pairingComplete(currentPair) && !currentPair?.revocationPending);
  const completedDevice =
    confirmedDevice ??
    (pairingComplete(currentPair) && !currentPair?.revocationPending
      ? currentPair?.peerDeviceId
      : undefined);
  const failed = pairState && ['rejected', 'revoked', 'expired'].includes(pairState);
  const deviceName = currentPair?.label || verifiedDevice.current?.label;
  const account = preview && 'accountId' in preview ? preview : null;
  const previewDevice =
    workspace &&
    !mobile &&
    parsed.kind === 'device' &&
    !repairId &&
    !repairAddress &&
    !done &&
    !waiting;
  const title = previewDevice
    ? '预览设备邀请'
    : workspace && waiting && pairState === 'pending'
      ? '核对配对数字'
      : done
        ? '连接结果'
        : parsed.kind === 'device'
          ? waiting
            ? '设备配对'
            : '连接设备'
          : parsed.kind === 'enterprise'
            ? '加入企业'
            : '连接账号';
  if (mobile && parsed.kind === 'device' && done && completedDevice) {
    const mode = currentPair?.connection?.path;
    const network = mode ? mode !== 'lan' : (currentPair?.remote ?? parsed.remote);
    const rows = [
      [deviceIcon, interfaceCopy('设备名称'), deviceName || interfaceCopy('设备')],
      [linkIcon, interfaceCopy('连接方式'), interfaceCopy(network ? '跨网络连接' : '局域网')],
      [shieldIcon, interfaceCopy('访问范围'), interfaceCopy('仅限已授权内容')]
    ] as const;
    return (
      <Modal
        classNames={pluginDialogSlots}
        open={open}
        headerHidden
        closable={false}
        aria-label={interfaceCopy('连接设备')}
        mobileFullscreen
        bodyLayout="canvas"
        footer={null}
        onCancel={onClose}
      >
        <div className="peer-mobile-result">
          <MobileTopBar title={interfaceCopy('连接设备')} back={{ onBack: onClose }} />
          <h2 role="status">
            <img src={completeIcon} alt="" />
            {interfaceCopy(result && result !== '设备已配对' ? result : '配对完成')}
          </h2>
          {deviceName && <p>{interfaceCopy('已经连接到{{device}}', { device: deviceName })}</p>}
          <h3>{interfaceCopy('设备信息')}</h3>
          <dl>
            {rows.map(([icon, label, value]) => (
              <div key={label}>
                <dt>
                  <img src={icon} alt="" />
                  {label}
                </dt>
                <dd>{value}</dd>
              </div>
            ))}
          </dl>
          <p>{interfaceCopy('电脑需要单独授权会话和模型。你只能查看已共享的内容。')}</p>
          <div className="peer-mobile-result-actions">
            <Button mobileAction={inRouter ? 'secondary' : 'primary'} onClick={onClose}>
              {interfaceCopy('返回本机')}
            </Button>
            {inRouter && <DeviceSessionsLink device={completedDevice} mobile onClose={onClose} />}
          </div>
        </div>
      </Modal>
    );
  }
  const rescan = onRescan && (
    <Button
      variant="outlined"
      mobileAction={mobile ? 'secondary' : undefined}
      disabled={busy}
      onClick={onRescan}
    >
      {interfaceCopy(rescanLabel)}
    </Button>
  );
  const useInvitation = onUseInvitation && (
    <Button variant="outlined" onClick={onUseInvitation} disabled={busy}>
      {interfaceCopy('使用已有邀请')}
    </Button>
  );
  return (
    <Modal
      classNames={pluginDialogSlots}
      open={open}
      title={
        <span className="connection-flow-title">
          {interfaceCopy(onUseInvitation ? '连接企业' : title)}
        </span>
      }
      overlaySize={mobile ? 'full' : 'compact'}
      footer={null}
      onCancel={() => {
        if (!busy) onClose();
      }}
    >
      <div
        className="connection-scan-form connection-scan-dialog"
        data-peer-mobile={mobile || undefined}
      >
        {mobile && (
          <img className="peer-mobile-art" alt="" src={waiting ? verifiedIcon : connectionIcon} />
        )}
        {error && <Alert type="error" title={error} />}
        {parsed.kind === 'device' && deviceName && !previewDevice && (
          <ConnectionIdentity kind="device" label={interfaceCopy('设备')} name={deviceName} />
        )}
        {account && (
          <ConnectionIdentity
            kind="account"
            label={interfaceCopy('账号')}
            name={account.displayName}
          />
        )}
        {(existingInvite || done || onUseInvitation) &&
          (parsed.kind === 'enterprise' || parsed.kind === 'service') && (
            <ConnectionIdentity
              kind={parsed.kind === 'enterprise' || onUseInvitation ? 'enterprise' : 'account'}
              label={interfaceCopy(enterpriseName ? '企业' : '站点')}
              name={enterpriseName ?? new URL(parsed.origin).host}
            />
          )}
        {done ? (
          <>
            <StatusNotice
              as="p"
              tone={result === '这是本机名片' ? 'info' : 'success'}
              role="status"
            >
              {interfaceCopy(result || '设备已配对')}
            </StatusNotice>
            <div className="connection-scan-actions">
              {useInvitation}
              <Button
                type={completedDevice && inRouter ? 'default' : 'primary'}
                mobileAction={
                  mobile ? (completedDevice && inRouter ? 'secondary' : 'primary') : undefined
                }
                onClick={onUseInvitation && onAccountConnected ? onAccountConnected : onClose}
              >
                {interfaceCopy('完成')}
              </Button>
              {completedDevice && inRouter && (
                <DeviceSessionsLink device={completedDevice} mobile={mobile} onClose={onClose} />
              )}
            </div>
          </>
        ) : waiting ? (
          <>
            <StatusNotice
              as="p"
              tone={
                pairState === 'rejected'
                  ? 'info'
                  : pairState === 'revoked'
                    ? 'warning'
                    : pairState === 'expired'
                      ? 'warning'
                      : pairState === 'paired' || currentPair?.awaitingReceipt
                        ? 'loading'
                        : 'info'
              }
              role="status"
            >
              {interfaceCopy(
                pairState === 'rejected'
                  ? '对方未同意连接'
                  : pairState === 'revoked'
                    ? '配对已撤销'
                    : pairState === 'expired'
                      ? '配对已过期'
                      : currentPair?.awaitingReceipt
                        ? '连接码已过期，正在向电脑确认配对结果…'
                        : pairState === 'paired'
                          ? '等待另一台设备确认完成…'
                          : '配对申请已发送，请在对方设备确认。'
              )}
            </StatusNotice>
            {pairState === 'pending' && !currentPair?.awaitingReceipt && (
              <ConnectionVerification code={currentPair?.verificationCode} comparison />
            )}
            {interrupted && <Alert type="warning" title={interfaceCopy('暂时无法确认配对状态')} />}
            <div className="connection-scan-actions">
              <Button
                variant="outlined"
                mobileAction={mobile ? 'secondary' : undefined}
                onClick={onClose}
              >
                {interfaceCopy('关闭')}
              </Button>
              {failed && rescan}
              {pairState === 'pending' && currentPair?.direction === 'outgoing' && (
                <Button
                  mobileAction={mobile ? 'secondary' : undefined}
                  className="keeco-decision-cancel"
                  loading={busy}
                  onClick={() =>
                    void run(async () => {
                      const current = await peer<PeerConnectionsStatus>('status');
                      if (
                        current.pairs.some(
                          (entry) =>
                            entry.id === waiting &&
                            entry.state === 'pending' &&
                            entry.direction === 'outgoing'
                        )
                      ) {
                        await peer('revoke', { pairingId: waiting });
                        void refresh();
                        onClose();
                      } else await progress.refetch();
                    })
                  }
                >
                  {interfaceCopy('取消请求')}
                </Button>
              )}
              {interrupted && (
                <Button
                  mobileAction={mobile ? 'primary' : undefined}
                  type="primary"
                  loading={progress.isFetching}
                  onClick={() => void progress.refetch()}
                >
                  {interfaceCopy('重试')}
                </Button>
              )}
            </div>
          </>
        ) : existingInvite && parsed.kind === 'enterprise' ? (
          <>
            <p className="connection-scan-notes">{interfaceCopy('在企业站点查看并接受邀请。')}</p>
            <div className="connection-scan-actions">
              <Button className="keeco-decision-cancel" onClick={onClose}>
                {interfaceCopy('关闭')}
              </Button>
              <ConnectionBrowserButton url={enterpriseInvitationUrl(parsed.origin, parsed.code)}>
                {interfaceCopy('打开企业邀请')}
              </ConnectionBrowserButton>
            </div>
          </>
        ) : (
          <>
            {preview && (
              <>
                {previewDevice && <p>{interfaceCopy('同意前请核对设备和邀请来源。')}</p>}
                <dl className="connection-scan-facts">
                  {previewDevice && (
                    <>
                      <dt>{interfaceCopy('邀请设备')}</dt>
                      <dd>{deviceName || interfaceCopy('设备')}</dd>
                      <dt>{interfaceCopy('连接方式')}</dt>
                      <dd>{interfaceCopy(parsed.remote ? '跨网络连接' : '局域网')}</dd>
                    </>
                  )}
                  {remoteService && (
                    <>
                      <dt>{interfaceCopy('连接服务')}</dt>
                      <dd>{new URL(remoteService.baseUrl).host}</dd>
                    </>
                  )}
                  {'accountId' in preview && (
                    <>
                      <dt>{interfaceCopy('站点')}</dt>
                      <dd>{new URL(preview.baseUrl).host}</dd>
                      {!!preview.enterprises?.length && (
                        <>
                          <dt>{interfaceCopy('企业')}</dt>
                          <dd>{preview.enterprises.map((item) => item.name).join('、')}</dd>
                        </>
                      )}
                    </>
                  )}
                  <dt>{interfaceCopy('有效至')}</dt>
                  <dd>
                    <time dateTime={preview.expiresAt}>
                      {new Date(preview.expiresAt).toLocaleString(locale, {
                        dateStyle: 'short',
                        timeStyle: 'short',
                        hourCycle: 'h23'
                      })}
                    </time>
                  </dd>
                </dl>
                {remoteService && (
                  <div className="local-peer-form">
                    <PeerNetworkDurationField
                      value={duration}
                      onChange={setDuration}
                      disabled={busy}
                    />
                    <p>
                      {interfaceCopy('双方同意后通过连接服务。服务可见连接时间，内容保持加密。')}
                    </p>
                  </div>
                )}
                {needsService && parsed.kind === 'device' && serviceOrigin && (
                  <Checkbox
                    checked={withService}
                    onChange={(event) => setWithService(event.target.checked)}
                  >
                    {interfaceCopy('同时连接账号')} · {new URL(serviceOrigin).host}
                  </Checkbox>
                )}
                <p className="connection-scan-notes">
                  {interfaceCopy(
                    parsed.kind === 'account'
                      ? '此设备将用该账号访问有权限的会话。'
                      : repairId
                        ? '此设备已配对。确认后可通过所选服务跨网络连接，已有授权不变。'
                        : repairAddress
                          ? '设备地址已变更，确认后将核对原连接。'
                          : '请在对方设备上核对数字并确认。可访问的内容由对方授权。'
                  )}
                </p>
              </>
            )}
            {!preview && busy && (
              <StatusNotice as="p" tone="loading" role="status">
                {interfaceCopy('正在核验…')}
              </StatusNotice>
            )}
            {preview && busy && repairId && (
              <StatusNotice as="p" tone="loading" role="status">
                {interfaceCopy('正在恢复连接…')}
              </StatusNotice>
            )}
            {preview && expired && (
              <StatusNotice as="p" tone="warning" role="status">
                {interfaceCopy('连接码已过期，请获取新的连接码')}
              </StatusNotice>
            )}
            {(preview || !busy || rescan) && (
              <div className="connection-scan-actions">
                {rescan}
                {useInvitation}
                {preview ? (
                  <Button
                    mobileAction={mobile ? 'primary' : undefined}
                    type="primary"
                    disabled={expired}
                    loading={busy}
                    onClick={() =>
                      void run(async () => {
                        if (parsed.kind === 'account' && 'accountId' in preview) {
                          await apiRequest('/api/v1/account/connection/connect', {
                            method: 'POST',
                            body: {
                              authorizationCode: parsed.code,
                              confirmAccountId: preview.accountId
                            }
                          });
                          setResult('账号已连接');
                          await refresh();
                          onAccountConnected?.();
                        } else if (parsed.kind === 'device') {
                          if (!(Date.parse(preview.expiresAt) > Date.now())) {
                            setExpired(true);
                            return;
                          }
                          if (needsService && withService && serviceOrigin)
                            setAuthorize({ origin: serviceOrigin });
                          else await pairDevice();
                        }
                      })
                    }
                  >
                    {interfaceCopy(
                      repairId
                        ? '恢复跨网络连接'
                        : repairAddress
                          ? '更新连接地址'
                          : previewDevice
                            ? '核对数字'
                            : '确认连接'
                    )}
                  </Button>
                ) : !busy ? (
                  <Button
                    type="primary"
                    mobileAction={mobile ? 'primary' : undefined}
                    onClick={() => void run(inspect)}
                  >
                    {interfaceCopy('重试')}
                  </Button>
                ) : null}
              </div>
            )}
          </>
        )}
      </div>
    </Modal>
  );
}
