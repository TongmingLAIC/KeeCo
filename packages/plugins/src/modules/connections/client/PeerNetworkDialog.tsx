import { pluginDialogSlots } from '@keeco/components/advanced/market/PluginWorkspaceDialog';
import { StatusNotice } from '@keeco/components/basic/StatusNotice';
import { useRef, useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import {
  peerErrorMessage,
  type PeerConnectionView,
  type PeerNetworkService
} from '@keeco/contracts';
import { Alert, Button, ContentState, Modal, Select } from '@keeco/components/basic';
import { apiRequest } from '@keeco/shared/api/client';
import { ApiError, apiProblemCode } from '@keeco/shared/api/errors';
import { interfaceCopy } from '@keeco/shared/interfaceCopy';
import { ConnectionIdentity } from './ConnectionInvitation';
import { AccountConnectionDialog } from './ConnectionScanDialog';
import {
  PeerNetworkDurationField,
  peerNetworkDurationInput,
  type PeerNetworkDuration
} from './PeerNetworkDuration';

const command = <T,>(action: string, body: unknown = {}) =>
  apiRequest<T>(`/api/v1/connectors/devices/lan/${action}`, { method: 'POST', body });

export function PeerNetworkDialog({
  pair,
  relayOnly = false,
  onClose,
  onChanged
}: {
  pair: PeerConnectionView;
  relayOnly?: boolean;
  onClose(): void;
  onChanged(): void;
}) {
  const [serviceId, setServiceId] = useState(
    pair.networkServiceId ?? pair.relayRoutes?.[0]?.connectionId ?? ''
  );
  const [duration, setDuration] = useState<PeerNetworkDuration>(
    pair.networkAutoRenew ? 'auto' : 3600
  );
  const [preferred, setMode] = useState<'direct-preferred' | 'relay-only'>(
    pair.connectionMode === 'direct-preferred' ? 'direct-preferred' : 'relay-only'
  );
  const mode = relayOnly ? 'relay-only' : preferred;
  const [saving, setSaving] = useState<'allow' | 'stop'>();
  const busy = !!saving;
  const [waiting, setWaiting] = useState(false);
  const working = useRef(false);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const [authorizing, setAuthorizing] = useState(false);
  const services = useQuery({
    queryKey: ['peer-network-services'],
    queryFn: () => command<{ services: PeerNetworkService[] }>('remote-services'),
    retry: false
  });
  const options = services.data?.services ?? [];
  const selected =
    options.find((service) => service.id === serviceId) ??
    (options.length === 1 ? options[0] : undefined);
  const save = async (enabled: boolean) => {
    if (working.current) return;
    working.current = true;
    setSaving(enabled ? 'allow' : 'stop');
    setWaiting(false);
    setError('');
    setNotice('');
    try {
      const result = await command<{ ready: boolean; mutualAutoRenew?: boolean }>(
        'remote-configure',
        {
          pairingId: pair.id,
          connectionId: enabled ? selected!.id : null,
          ...peerNetworkDurationInput(duration, enabled),
          mode
        }
      );
      onChanged();
      if (!enabled) {
        setDuration(3600);
        setNotice(interfaceCopy('已停止跨网络连接。'));
      } else if (!result.ready) {
        setWaiting(true);
      } else if (duration === 'auto') {
        setNotice(
          interfaceCopy(
            result.mutualAutoRenew
              ? '双方已开启自动续期。'
              : '本机已选择“持续允许”，连接时长仍受对方许可限制。'
          )
        );
      } else {
        setNotice(interfaceCopy('已允许跨网络连接。'));
      }
    } catch (cause) {
      if (cause instanceof ApiError && apiProblemCode(cause) === 'peer_renewal_upgrade_required') {
        onChanged();
        setError(interfaceCopy(peerErrorMessage('peer_renewal_upgrade_required')));
      } else {
        setError(cause instanceof Error ? cause.message : interfaceCopy('保存失败，请重试'));
      }
    } finally {
      working.current = false;
      setSaving(undefined);
    }
  };
  return (
    <>
      <Modal
        classNames={pluginDialogSlots}
        open
        title={<span className="connection-flow-title">{interfaceCopy('跨网络连接')}</span>}
        overlaySize="compact"
        footer={null}
        onCancel={() => {
          if (!busy) onClose();
        }}
      >
        <div className="local-peer-form">
          <ConnectionIdentity kind="device" label={interfaceCopy('设备')} name={pair.label} />
          {error && <Alert type="error" title={error} />}
          {busy && (
            <StatusNotice as="p" tone="loading" role="status">
              {interfaceCopy(
                saving === 'stop' ? '正在停止跨网络连接…' : '正在与另一台设备建立连接…'
              )}
            </StatusNotice>
          )}
          {!busy && !error && (waiting || (!notice && pair.networkNegotiating)) && (
            <StatusNotice as="p" tone="info" role="status">
              {interfaceCopy(
                pair.networkMutualAutoRenew
                  ? '双方已开启自动续期。'
                  : !pair.networkNegotiating &&
                      pair.relayRoutes?.length &&
                      pair.networkServiceId === selected?.id
                    ? '已允许跨网络连接。'
                    : pair.direction === 'incoming'
                      ? '请在另一台设备上允许连接，并保持织星打开。'
                      : '正在等待对方允许连接。双方已允许时，请保持电脑在线，手机会自动重试。'
              )}
            </StatusNotice>
          )}
          {notice && (
            <StatusNotice as="p" tone="info" role="status">
              {notice}
            </StatusNotice>
          )}
          {services.isError ? (
            <Alert
              type="error"
              title={interfaceCopy('连接服务读取失败')}
              action={
                <Button variant="outlined" onClick={() => void services.refetch()}>
                  {interfaceCopy('重试')}
                </Button>
              }
            />
          ) : services.isPending ? (
            <ContentState busy title={interfaceCopy('正在读取连接服务…')} />
          ) : !options.length ? (
            <StatusNotice tone="info" role="status">
              {interfaceCopy('尚未连接双方都能使用的服务。')}
            </StatusNotice>
          ) : (
            <label>
              {interfaceCopy('连接服务')}
              <Select
                aria-label={interfaceCopy('连接服务')}
                loading={services.isFetching}
                disabled={busy}
                value={selected?.id}
                onChange={setServiceId}
                options={options.map((service) => ({ value: service.id, label: service.name }))}
              />
            </label>
          )}
          <Button variant="outlined" disabled={busy} onClick={() => setAuthorizing(true)}>
            {interfaceCopy('连接其他服务')}
          </Button>
          {!relayOnly && (
            <label>
              {interfaceCopy('连接方式')}
              <Select
                aria-label={interfaceCopy('连接方式')}
                disabled={busy}
                value={mode}
                onChange={setMode}
                options={[
                  { value: 'direct-preferred', label: interfaceCopy('自动直连') },
                  { value: 'relay-only', label: interfaceCopy('通过连接服务') }
                ]}
              />
            </label>
          )}
          <PeerNetworkDurationField value={duration} onChange={setDuration} disabled={busy} />
          <StatusNotice as="p" tone={mode === 'direct-preferred' ? 'warning' : 'info'}>
            {interfaceCopy(
              mode === 'direct-preferred'
                ? '双方同意后尝试直连，失败时改用连接服务。对方和服务可见网络地址，内容保持加密。'
                : '双方同意后通过连接服务。服务可见连接时间，内容保持加密。'
            )}
          </StatusNotice>
          {!pair.networkMutualAutoRenew && pair.networkExpiresAt && (
            <p>
              {interfaceCopy('有效至 {{v0}}', {
                v0: new Date(pair.networkExpiresAt).toLocaleString()
              })}
            </p>
          )}
          <div className="keeco-decision-actions">
            <Button
              className="keeco-decision-cancel"
              loading={saving === 'stop'}
              disabled={busy}
              onClick={() => void save(false)}
            >
              {interfaceCopy('停止跨网络连接')}
            </Button>
            <Button
              type="primary"
              loading={saving === 'allow'}
              disabled={busy || !selected || services.isError}
              onClick={() => void save(true)}
            >
              {interfaceCopy('允许跨网络连接')}
            </Button>
          </div>
        </div>
      </Modal>
      {authorizing && (
        <AccountConnectionDialog
          open
          title={interfaceCopy('连接其他服务')}
          onClose={() => setAuthorizing(false)}
          onAccountConnected={() => {
            setAuthorizing(false);
            void services.refetch();
          }}
        />
      )}
    </>
  );
}
