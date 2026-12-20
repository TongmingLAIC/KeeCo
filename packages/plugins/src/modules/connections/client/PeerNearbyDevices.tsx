import { ContentState } from '@keeco/components/basic/ContentState';
import { StatusNotice } from '@keeco/components/basic/StatusNotice';
import { useEffect, useRef, useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import type {
  DeviceDiscoveryCandidate,
  DeviceDiscoveryResult,
  HostNetworkAddress,
  PeerConnectionsStatus,
  PeerNearbyIdentification
} from '@keeco/contracts';
import { Alert, Button, ProductStatus, Select } from '@keeco/components/basic';
import { Radio, ScanSearch } from 'lucide-react';
import { apiRequest } from '@keeco/shared/api/client';
import { interfaceCopy } from '@keeco/shared/interfaceCopy';
import { formatDateTime } from '@keeco/shared/dateTime';
import './LocalPeerConnections.css';

const discoveryRequest = <T,>(action: 'interfaces' | 'scan', body: unknown = {}) =>
  apiRequest<T>(`/api/v1/connectors/devices/discovery/${action}`, { method: 'POST', body });

/** Candidates carry no identity: only the pinned-certificate probe in
 * nearby-verify may claim a device is already paired. */
export function PeerNearbyDevices({
  status,
  busy,
  onInvite,
  onJoin,
  mobile = false,
  onPairUpdated
}: {
  status?: PeerConnectionsStatus | undefined;
  busy: boolean;
  mobile?: boolean;
  onInvite?: (() => void) | undefined;
  onJoin(): void;
  onPairUpdated(): Promise<PeerConnectionsStatus | undefined>;
}) {
  const interfaces = useQuery({
    queryKey: ['peer-discovery-interfaces'],
    networkMode: 'always',
    queryFn: () => discoveryRequest<{ addresses: HostNetworkAddress[] }>('interfaces'),
    retry: false
  });
  const available = (interfaces.data?.addresses ?? []).filter(
    (address) => address.discoveryAvailable
  );
  const [choice, setChoice] = useState<string>();
  const selected =
    available.find((address) => address.address === choice) ??
    available.find(
      (address) =>
        address.interfaceName === status?.settings?.interfaceName &&
        address.address === status?.settings?.address
    ) ??
    available[0];
  const interfaceAddress = selected?.address;
  const [result, setResult] = useState<DeviceDiscoveryResult>();
  const [scanning, setScanning] = useState(false);
  const [identifying, setIdentifying] = useState(false);
  const [identified, setIdentified] = useState<PeerNearbyIdentification[]>([]);
  const [error, setError] = useState('');
  const [scanFailed, setScanFailed] = useState(false);
  const [notice, setNotice] = useState('');
  useEffect(() => {
    setResult(undefined);
    setIdentified([]);
    setError('');
    setScanFailed(false);
    setNotice('');
  }, [interfaceAddress]);
  const scan = async () => {
    if (!selected || scanning || busy) return;
    setChoice(selected.address);
    setScanning(true);
    setScanFailed(false);
    setResult(undefined);
    setIdentified([]);
    setError('');
    setNotice('');
    try {
      const fresh = await discoveryRequest<DeviceDiscoveryResult>('scan', {
        interfaceName: selected.interfaceName,
        address: selected.address
      });
      setResult(fresh);
      const candidates = fresh.candidates.filter(
        (candidate) => candidate.supportedDiscoveryVersion
      );
      if (candidates.length) {
        setIdentifying(true);
        try {
          const verification = await apiRequest<{ identified: PeerNearbyIdentification[] }>(
            '/api/v1/connectors/devices/lan/nearby-verify',
            {
              method: 'POST',
              body: {
                candidates: candidates
                  .slice(0, 8)
                  .map((candidate) => ({ address: candidate.address, port: candidate.port }))
              }
            }
          );
          setIdentified(verification.identified);
        } catch {
          /* Identification is advisory; unknown rows simply show no pairing claim. */
        } finally {
          setIdentifying(false);
        }
      } else setIdentified([]);
    } catch (cause) {
      setScanFailed(true);
      setError(
        cause instanceof Error ? cause.message : interfaceCopy('附近设备发现不可用，请检查网络')
      );
    } finally {
      setScanning(false);
    }
  };
  const started = useRef(false);
  useEffect(() => {
    if (
      mobile &&
      selected &&
      !busy &&
      !started.current &&
      !interfaces.isFetching &&
      !interfaces.isError
    ) {
      started.current = true;
      void scan();
    }
  }, [mobile, selected, busy, interfaces.isFetching, interfaces.isError]);
  const pairs = status?.pairs ?? [];
  const rowFor = (candidate: DeviceDiscoveryCandidate) => {
    const claim = identified.find(
      (item) =>
        item.candidate.address === candidate.address && item.candidate.port === candidate.port
    );
    const pair = claim ? pairs.find((entry) => entry.id === claim.pairingId) : undefined;
    return { claim, pair, changed: Boolean(claim && pair && pair.endpoint !== claim.endpoint) };
  };
  const updateAddress = async (claim: PeerNearbyIdentification) => {
    setIdentifying(true);
    setError('');
    setNotice('');
    try {
      await apiRequest('/api/v1/connectors/devices/lan/check-connection', {
        method: 'POST',
        body: { pairingId: claim.pairingId }
      });
      const refreshed = await onPairUpdated();
      const updated = refreshed?.pairs.some(
        (pair) => pair.id === claim.pairingId && pair.endpoint === claim.endpoint
      );
      setNotice(interfaceCopy(updated ? '已配对设备的地址已更新' : '连接正常'));
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : interfaceCopy('连接未完成，请重试'));
    } finally {
      setIdentifying(false);
    }
  };
  const alternatives = (
    <div className="peer-connect-alternatives">
      {onInvite && (
        <Button disabled={busy} onClick={onInvite}>
          {interfaceCopy('显示连接码')}
        </Button>
      )}
      <Button disabled={busy} onClick={onJoin}>
        {interfaceCopy('输入连接码')}
      </Button>
    </div>
  );
  if (interfaces.isPending) return <ContentState busy title={interfaceCopy('正在读取网络…')} />;
  if (mobile && (interfaces.isError || !available.length || scanFailed)) {
    return (
      <>
        <div className="peer-mobile-choices">
          <h3>{interfaceCopy('暂时无法查找附近设备')}</h3>
          <p>
            {interfaceCopy(
              '请确认两台设备已连接同一局域网，并在系统设置中允许 KeeCo 访问本地网络。'
            )}
          </p>
          {error && (
            <StatusNotice tone="warning" role="status">
              {error}
            </StatusNotice>
          )}
        </div>
        <div className="peer-mobile-actions">
          <Button
            mobileAction="secondary"
            loading={interfaces.isFetching || scanning}
            onClick={async () => {
              const current = await interfaces.refetch();
              if (
                selected &&
                current.isSuccess &&
                current.data.addresses.some(
                  (entry) =>
                    entry.discoveryAvailable &&
                    entry.address === selected.address &&
                    entry.interfaceName === selected.interfaceName
                )
              )
                await scan();
            }}
          >
            {interfaceCopy('重试')}
          </Button>
          <Button type="primary" mobileAction="primary" onClick={onJoin}>
            {interfaceCopy('使用连接码')}
          </Button>
        </div>
      </>
    );
  }
  if (interfaces.isError)
    return (
      <>
        <Alert
          type="warning"
          title={interfaceCopy('附近设备发现不可用，请检查网络')}
          action={
            <Button
              variant="outlined"
              loading={interfaces.isFetching}
              onClick={() => void interfaces.refetch()}
            >
              {interfaceCopy('重试')}
            </Button>
          }
        />
        {alternatives}
      </>
    );
  if (!available.length)
    return (
      <>
        <StatusNotice as="p" tone="warning" role="status">
          {interfaceCopy('当前网络无法搜索设备')}
        </StatusNotice>
        {alternatives}
      </>
    );
  const candidates = result?.candidates ?? [];
  return (
    <div className="peer-nearby-devices">
      {available.length > 1 ? (
        <label>
          {interfaceCopy('连接网络')}
          <Select
            aria-label={interfaceCopy('连接网络')}
            value={interfaceAddress}
            disabled={busy || scanning}
            onChange={setChoice}
            options={available.map((address) => ({
              value: address.address,
              label: `${address.interfaceName} · ${address.address}`
            }))}
          />
        </label>
      ) : (
        <div className="local-peer-confirm-identity">
          <span className="peer-pairing-icon" aria-hidden>
            <Radio size={24} />
          </span>
          <div>
            <span>{interfaceCopy('连接网络')}</span>
            <strong>
              {selected?.interfaceName} · {selected?.address}
            </strong>
          </div>
        </div>
      )}
      {error && <Alert type="error" title={error} />}
      {notice && (
        <StatusNotice as="p" tone="info" role="status">
          {notice}
        </StatusNotice>
      )}
      {scanning && (
        <StatusNotice as="p" tone="loading" role="status">
          {interfaceCopy('正在扫描附近设备…')}
        </StatusNotice>
      )}
      {result && !scanning && (
        <p className="peer-connect-hint">
          {interfaceCopy('扫描于 ')}
          <time dateTime={result.completedAt}>{formatDateTime(result.completedAt)}</time>
        </p>
      )}
      {result && !scanning && !candidates.length && (
        <StatusNotice as="p" tone="info" role="status">
          {interfaceCopy('未发现附近的 KeeCo 设备')}
        </StatusNotice>
      )}
      {candidates.length > 0 && (
        <ul className="peer-nearby-list">
          {candidates.map((candidate) => {
            const { claim, changed } = rowFor(candidate);
            return (
              <li key={`${candidate.address}:${candidate.port}:${candidate.serviceName}`}>
                <div className="peer-nearby-row">
                  <strong>{claim?.label ?? candidate.serviceName}</strong>
                  <span>
                    {claim && `${candidate.serviceName} · `}
                    {candidate.address}:{candidate.port}
                  </span>
                  {!candidate.supportedDiscoveryVersion && (
                    <p className="plugin-action-requirement">
                      <strong>{interfaceCopy('版本不兼容')}</strong> ·{' '}
                      {interfaceCopy('请更新对方设备上的 KeeCo，再查找附近设备。')}
                    </p>
                  )}
                  {claim ? (
                    <p>
                      <ProductStatus domain="device" value="paired" />
                      {changed && (
                        <>
                          {' · '}
                          <Button
                            variant="outlined"
                            size="small"
                            disabled={busy || identifying}
                            onClick={() => void updateAddress(claim)}
                          >
                            {interfaceCopy('更新地址')}
                          </Button>
                        </>
                      )}
                    </p>
                  ) : (
                    identifying && (
                      <StatusNotice as="p" tone="loading" role="status">
                        {interfaceCopy('正在核对已配对设备…')}
                      </StatusNotice>
                    )
                  )}
                </div>
              </li>
            );
          })}
        </ul>
      )}
      {candidates.length > 0 && (
        <p className="peer-connect-hint">{interfaceCopy('请用连接码核对设备。')}</p>
      )}
      <div className="peer-connect-actions">
        {(result || mobile) && alternatives}
        <Button
          type="primary"
          icon={<ScanSearch size={16} aria-hidden />}
          loading={scanning}
          disabled={busy || identifying || !selected}
          onClick={() => void scan()}
        >
          {interfaceCopy(result ? '重新扫描' : '扫描附近设备')}
        </Button>
      </div>
    </div>
  );
}
