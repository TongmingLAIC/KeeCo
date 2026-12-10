import { StatusNotice } from '@keeco/components/basic/StatusNotice';
import { useEffect, useRef, useState } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import {
  enterpriseInvitationUrl,
  type ConnectionCode,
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
  endpoint: string;
  fingerprint: string;
  expiresAt: string;
};
export function ConnectionConfirmation({
  open,
  onClose,
  onRescan,
  rescanLabel = '重新扫描',
  onAccountConnected,
  confirmService = false,
  connection: parsed
}: {
  open: boolean;
  onClose(): void;
  onRescan?(): void;
  rescanLabel?: '重新扫描' | '更换连接码';
  onAccountConnected?(): void;
  confirmService?: boolean;
  connection: ConnectionCode;
}) {
  const locale = useInterfaceLanguage();
  const client = useQueryClient();
  const [preview, setPreview] = useState<AccountPreview | DevicePreview | null>(null);
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const [result, setResult] = useState('');
  const [waiting, setWaiting] = useState<string>();
  const [repairAddress, setRepairAddress] = useState(false);
  const [needsService, setNeedsService] = useState(false);
  const [withService, setWithService] = useState(true);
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
            ['pending', 'paired'].includes(pair.state)
        )
      : undefined;
  const inspect = async () => {
    setPreview(null);
    setRepairAddress(false);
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
    if (parsed.deviceId && status.device?.deviceId === parsed.deviceId) {
      setResult('这是本机名片');
      return;
    }
    const existing = existingPair(status);
    if (
      existing &&
      parsed.serviceOrigin &&
      !connectedService(await accounts(), parsed.serviceOrigin)
    ) {
      setAuthorize({ origin: parsed.serviceOrigin });
      return;
    }
    if (existing && !pairingComplete(existing)) {
      setWaiting(existing.id);
      return;
    }
    const value = await peer<DevicePreview>('preview', { code: parsed.code });
    verifiedDevice.current = value;
    if (value.deviceId && value.deviceId === status.device?.deviceId) {
      setResult('这是本机名片');
      return;
    }
    const resolvedPair = existingPair(status);
    if (resolvedPair && pairingComplete(resolvedPair)) {
      if (value.fingerprint && resolvedPair.fingerprint !== value.fingerprint)
        throw new Error(interfaceCopy('设备证书已更改，请检查原配对记录。'));
      if (value.endpoint && resolvedPair.endpoint !== value.endpoint) {
        setRepairAddress(true);
        setPreview(value);
        setNeedsService(
          Boolean(parsed.serviceOrigin && !connectedService(await accounts(), parsed.serviceOrigin))
        );
        return;
      }
      if (parsed.serviceOrigin && !connectedService(await accounts(), parsed.serviceOrigin))
        setAuthorize({ origin: parsed.serviceOrigin });
      else setResult('设备已配对');
      return;
    }
    if (resolvedPair) {
      setWaiting(resolvedPair.id);
      return;
    }
    const missing = parsed.serviceOrigin
      ? !connectedService(await accounts(), parsed.serviceOrigin)
      : false;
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
    if (repairAddress && existing && pairingComplete(existing)) {
      await preparePeerConnection(parsed.code);
      const repaired = await peer<{ pairingId: string }>('join', { code: parsed.code });
      if (repaired.pairingId !== existing.id) throw new Error(interfaceCopy('连接状态读取失败'));
      setResult('设备连接已恢复');
      setPreview(null);
      await refresh();
      return;
    }
    if (pairingComplete(existing)) {
      setResult('设备已配对');
      return;
    }
    if (!existing) await preparePeerConnection(parsed.code);
    const pair = existing || (await peer<{ pairingId: string }>('join', { code: parsed.code }));
    setWaiting('id' in pair ? pair.id : pair.pairingId);
    setPreview(null);
    await refresh();
  };
  const progress = useQuery({
    queryKey: ['scan-pair-progress', waiting],
    enabled: open && !!waiting,
    queryFn: async () => {
      let status = await peer<PeerConnectionsStatus>('status');
      let pair = status.pairs.find((item) => item.id === waiting);
      if (pair && needsPairSync(pair)) {
        await syncPeerPair(client, pair.id);
        status = await peer<PeerConnectionsStatus>('status');
        pair = status.pairs.find((item) => item.id === waiting);
      }
      if (!pair) throw new Error('配对记录暂不可用，请重试。');
      return pair;
    },
    retry: false,
    refetchInterval: (query) =>
      query.state.error ||
      pairingComplete(query.state.data) ||
      ['rejected', 'revoked', 'expired'].includes(query.state.data?.state ?? '')
        ? false
        : 2000
  });
  useEffect(() => {
    if (open) void run(inspect);
  }, [open]);
  useEffect(() => {
    if (pairingComplete(progress.data)) void refresh();
  }, [progress.data?.state, progress.data?.acknowledged]);
  if (authorize)
    return (
      <LocalDeviceAuthorization
        open={open}
        autoStart={!confirmService}
        initialOrigin={authorize.origin}
        enterpriseCode={authorize.enterpriseCode}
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
  const pairState = progress.data?.state;
  const done = !!result || pairingComplete(progress.data);
  const failed = pairState && ['rejected', 'revoked', 'expired'].includes(pairState);
  const deviceName = progress.data?.label || verifiedDevice.current?.label;
  const account = preview && 'accountId' in preview ? preview : null;
  const title = done
    ? '连接结果'
    : parsed.kind === 'device'
      ? waiting
        ? '设备配对'
        : '连接设备'
      : parsed.kind === 'enterprise'
        ? '加入企业'
        : '连接账号';
  const rescan = onRescan && (
    <Button variant="outlined" disabled={busy} onClick={onRescan}>
      {interfaceCopy(rescanLabel)}
    </Button>
  );
  return (
    <Modal
      open={open}
      title={<span className="connection-flow-title">{interfaceCopy(title)}</span>}
      overlaySize="compact"
      footer={null}
      onCancel={() => {
        if (!busy) onClose();
      }}
    >
      <div className="connection-scan-form connection-scan-dialog">
        {error && <Alert type="error" title={error} />}
        {parsed.kind === 'device' && deviceName && (
          <ConnectionIdentity kind="device" label={interfaceCopy('设备')} name={deviceName} />
        )}
        {account && (
          <ConnectionIdentity
            kind="account"
            label={interfaceCopy('账号')}
            name={account.displayName}
          />
        )}
        {(existingInvite || done) &&
          (parsed.kind === 'enterprise' || parsed.kind === 'service') && (
            <ConnectionIdentity
              kind={parsed.kind === 'enterprise' ? 'enterprise' : 'account'}
              label={interfaceCopy('站点')}
              name={new URL(parsed.origin).host}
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
              <Button type="primary" onClick={onClose}>
                {interfaceCopy('完成')}
              </Button>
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
                      : pairState === 'paired'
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
                      : pairState === 'paired'
                        ? '等待另一台设备确认完成…'
                        : '配对申请已发送，请在对方设备确认。'
              )}
            </StatusNotice>
            {pairState === 'pending' && (
              <ConnectionVerification code={progress.data?.verificationCode} comparison />
            )}
            {progress.isError && (
              <Alert type="warning" title={interfaceCopy('暂时无法确认配对状态')} />
            )}
            <div className="connection-scan-actions">
              <Button variant="outlined" onClick={onClose}>
                {interfaceCopy('关闭')}
              </Button>
              {failed && rescan}
              {progress.isError && (
                <Button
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
              <Button variant="outlined" onClick={onClose}>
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
                <dl className="connection-scan-facts">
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
                {needsService && parsed.kind === 'device' && parsed.serviceOrigin && (
                  <Checkbox
                    checked={withService}
                    onChange={(event) => setWithService(event.target.checked)}
                  >
                    {interfaceCopy('同时连接账号')} · {new URL(parsed.serviceOrigin).host}
                  </Checkbox>
                )}
                <p className="connection-scan-notes">
                  {interfaceCopy(
                    parsed.kind === 'account'
                      ? '此设备将用该账号访问有权限的会话。'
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
            {(preview || !busy || rescan) && (
              <div className="connection-scan-actions">
                {rescan}
                {preview ? (
                  <Button
                    type="primary"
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
                          if (needsService && withService && parsed.serviceOrigin)
                            setAuthorize({ origin: parsed.serviceOrigin });
                          else await pairDevice();
                        }
                      })
                    }
                  >
                    {interfaceCopy(repairAddress ? '更新连接地址' : '确认连接')}
                  </Button>
                ) : !busy ? (
                  <Button type="primary" onClick={() => void run(inspect)}>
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
