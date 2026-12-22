import { InvitationInputActions } from './InvitationInputActions';
import { useEffect, useRef, useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import type { ConnectionCode, PeerConnectionsStatus, PeerNetworkService } from '@keeco/contracts';
import { Alert, Button, ContentState, Input, ListItemButton, Modal } from '@keeco/components/basic';
import { SpectrumIcon, type SpectrumIconName } from '@keeco/shared/icons/SpectrumIcon';
import { interfaceCopy as copy } from '@keeco/shared/interfaceCopy';
import { nativeCodeScanner, scannerError } from '@keeco/shared/scan/codeScanner';
import { resolveScanContent } from '@keeco/shared/scan/scanContent';
import connection from '@keeco/shared/assets/mobile/devices/connection.png';
import keyIcon from '@keeco/shared/assets/mobile/welcome/key.png';
import next from '@keeco/shared/assets/mobile/chevronRight.svg';
import { ConnectionConfirmation } from './ConnectionConfirmation';
import { AccountConnectionDialog } from './ConnectionScanDialog';
import { LocalDeviceAuthorization } from './LocalDeviceAuthorization';
import { peerCommand } from './peerConnectionFlow';
import { PeerNearbyDevices } from './PeerNearbyDevices';
import './MobilePeer.css';

type DeviceCode = Extract<ConnectionCode, { kind: 'device' }>;
function deviceCode(value: string): DeviceCode {
  const action = resolveScanContent(value);
  if (action.kind !== 'connection' || action.connection.kind !== 'device')
    throw new Error(copy('请扫描设备连接码'));
  return action.connection;
}

function MobileRemoteJoin({
  connection,
  ...props
}: {
  connection: DeviceCode;
  onClose(): void;
  onRescan(): void;
  rescanLabel: '重新扫描' | '更换连接码';
}) {
  const origin = connection.relayService?.baseUrl;
  const instanceId = connection.relayService?.instanceId;
  const [authorizing, setAuthorizing] = useState(false);
  const [selected, setSelected] = useState<string>();
  const services = useQuery({
    queryKey: ['peer-network-services'],
    queryFn: () => peerCommand<{ services: PeerNetworkService[] }>('remote-services'),
    retry: false
  });
  const choices = (services.data?.services ?? []).filter(
    (service) =>
      (!origin || service.baseUrl === origin) && (!instanceId || service.instanceId === instanceId)
  );
  const service =
    choices.length === 1 ? choices[0] : choices.find((entry) => entry.id === selected);
  if (service && !services.isError)
    return (
      <ConnectionConfirmation
        key={service.id}
        open
        connection={connection}
        remoteService={service}
        {...props}
      />
    );
  if (authorizing) {
    const onClose = () => setAuthorizing(false);
    const onConnected = () => {
      onClose();
      void services.refetch();
    };
    return origin ? (
      <LocalDeviceAuthorization
        open
        initialOrigin={origin}
        autoStart={false}
        onClose={onClose}
        onConnected={onConnected}
      />
    ) : (
      <AccountConnectionDialog open onClose={onClose} onAccountConnected={onConnected} />
    );
  }
  return (
    <Modal
      open
      title={copy('不同网络连接')}
      overlaySize="compact"
      footer={null}
      onCancel={props.onClose}
    >
      <div className="local-peer-form">
        {services.isPending ? (
          <ContentState busy title={copy('正在读取连接服务…')} />
        ) : services.isError ? (
          <Alert
            type="error"
            title={copy('连接服务读取失败')}
            action={<Button onClick={() => void services.refetch()}>{copy('重试')}</Button>}
          />
        ) : choices.length ? (
          <>
            <p>{copy('请选择连接服务')}</p>
            {choices.map((entry) => (
              <Button key={entry.id} onClick={() => setSelected(entry.id)}>
                {entry.name}
              </Button>
            ))}
          </>
        ) : (
          <>
            <p>{copy('尚未连接双方都能使用的服务。')}</p>
            {origin && <strong>{new URL(origin).host}</strong>}
            <Button type="primary" onClick={() => setAuthorizing(true)}>
              {copy('连接服务')}
            </Button>
          </>
        )}
        <Button onClick={props.onRescan}>{copy(props.rescanLabel)}</Button>
      </div>
    </Modal>
  );
}

export function MobilePeerConnectDialog({
  initialCode,
  initialTab,
  remoteAvailable,
  onClose,
  onChanged
}: {
  initialCode?: string;
  initialTab?: 'join' | 'invite' | 'nearby';
  remoteAvailable: boolean;
  onClose(): void;
  onChanged(): void;
}) {
  const [mode, setMode] = useState<'choose' | 'nearby' | 'manual'>(
    initialCode || initialTab === 'join' ? 'manual' : initialTab === 'nearby' ? 'nearby' : 'choose'
  );
  const [value, setValue] = useState(initialCode ?? '');
  const [parsed, setParsed] = useState<DeviceCode>();
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const scanning = useRef(false);
  const scanner = nativeCodeScanner();
  const status = useQuery({
    queryKey: ['local-peer-connections'],
    queryFn: () => peerCommand<PeerConnectionsStatus>('status'),
    enabled: mode === 'nearby' && !parsed,
    networkMode: 'always',
    retry: false
  });
  function accept(input: string) {
    try {
      setError('');
      const code = deviceCode(input);
      if (code.remote && !remoteAvailable) throw new Error(copy('此设备暂不支持跨网络连接'));
      setParsed(code);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : copy('连接码无法读取'));
    }
  }
  useEffect(() => {
    if (initialCode) accept(initialCode);
    return () => {
      if (scanning.current) {
        scanning.current = false;
        nativeCodeScanner()?.cancel();
      }
    };
  }, [initialCode, remoteAvailable]);
  async function scan() {
    if (!scanner || scanning.current) return;
    scanning.current = true;
    setBusy(true);
    setError('');
    try {
      const result = await scanner.scan();
      if (scanning.current && result.status === 'scanned') accept(result.value);
    } catch (cause) {
      if (scanning.current) setError(copy(scannerError(cause)));
    } finally {
      scanning.current = false;
      setBusy(false);
    }
  }
  const choose = (next: typeof mode) => {
    setError('');
    setMode(next);
  };
  if (parsed) {
    const Confirm = parsed.remote ? MobileRemoteJoin : ConnectionConfirmation;
    return (
      <Confirm
        open
        connection={parsed}
        onClose={onClose}
        onRescan={() => {
          setParsed(undefined);
          if (mode === 'choose' && scanner) void scan();
        }}
        rescanLabel={mode === 'choose' && scanner ? '重新扫描' : '更换连接码'}
      />
    );
  }
  const choice = (icon: SpectrumIconName, title: string, hint: string, run: () => void) => (
    <ListItemButton variant="row" className="peer-mobile-row" onClick={run} disabled={busy}>
      <span className="peer-mobile-icon">
        <SpectrumIcon name={icon} size={30} fitArtwork />
      </span>
      <span>
        {copy(title)}
        <small>{copy(hint)}</small>
      </span>
      <img src={next} alt="" />
    </ListItemButton>
  );
  const exit = () => (mode === 'choose' ? onClose() : choose('choose'));
  return (
    <Modal
      open
      title={copy(mode === 'manual' ? '使用连接码' : mode === 'nearby' ? '附近设备' : '连接设备')}
      overlaySize="full"
      footer={null}
      onCancel={exit}
    >
      <div className="peer-mobile">
        <img className="peer-mobile-art" src={mode === 'manual' ? keyIcon : connection} alt="" />
        <h2>
          {copy(
            mode === 'manual' ? '粘贴设备连接码' : mode === 'nearby' ? '附近设备' : '连接另一台设备'
          )}
        </h2>
        {error && <Alert type="error" title={error} />}
        {mode === 'choose' ? (
          <>
            <p>
              {copy(
                remoteAvailable
                  ? '使用蜂窝网络时，请在电脑上选择「不同网络连接」，再扫码或粘贴连接码。'
                  : '在另一台设备上打开 KeeCo 的「设备名片」，然后扫码或粘贴对方的连接码。'
              )}
            </p>
            <div className="peer-mobile-choices">
              {scanner && choice('mobile', '扫一扫', '扫描电脑上的设备二维码', () => void scan())}
              {choice('key', '使用连接码', '粘贴另一台设备的连接码', () => choose('manual'))}
              {choice('connection', '查找附近设备', '连接同一局域网的电脑', () => choose('nearby'))}
            </div>
            <p>{copy('只连接你认识的设备。请在对方设备上核对配对数字并确认。')}</p>
            <div className="peer-mobile-actions">
              <Button className="keeco-decision-cancel" mobileAction="secondary" onClick={onClose}>
                {copy('取消')}
              </Button>
              <Button
                mobileAction="primary"
                type="primary"
                loading={busy}
                onClick={() => (scanner && !error ? void scan() : choose('manual'))}
              >
                {copy(scanner && !error ? '扫描设备名片' : '粘贴连接码')}
              </Button>
            </div>
          </>
        ) : mode === 'manual' ? (
          <form
            onSubmit={(event) => {
              event.preventDefault();
              accept(value);
            }}
          >
            <p>
              {copy(
                remoteAvailable
                  ? '使用蜂窝网络时，请在电脑上选择「不同网络连接」，再扫码或粘贴连接码。'
                  : '在电脑的「设备名片」中复制完整的连接码。'
              )}
            </p>
            <div className="connection-scan-actions">
              <InvitationInputActions onCode={accept} onError={setError} disabled={busy} />
              {scanner && remoteAvailable && (
                <Button loading={busy} onClick={() => void scan()}>
                  {copy('扫一扫')}
                </Button>
              )}
            </div>
            <label className="peer-mobile-code keeco-sheet-fields">
              {copy('连接码')}
              <Input
                type="password"
                aria-label={copy('连接码')}
                autoComplete="off"
                autoCapitalize="off"
                spellCheck={false}
                value={value}
                onChange={(event) => {
                  setError('');
                  setValue(event.target.value);
                }}
              />
            </label>
            <p>{copy('只接受来自可信设备的邀请。收到邀请文件后，可直接导入。')}</p>
            <div className="peer-mobile-actions">
              <Button className="keeco-decision-cancel" mobileAction="secondary" onClick={exit}>
                {copy('取消')}
              </Button>
              <Button
                type="primary"
                mobileAction="primary"
                htmlType="submit"
                disabled={busy || !value.trim()}
              >
                {copy('继续')}
              </Button>
            </div>
          </form>
        ) : (
          <>
            <PeerNearbyDevices
              mobile
              status={status.data}
              busy={busy}
              onJoin={() => choose('manual')}
              onPairUpdated={async () => {
                const result = await status.refetch();
                onChanged();
                return result.data;
              }}
            />
            <Button onClick={exit}>{copy('返回')}</Button>
          </>
        )}
      </div>
    </Modal>
  );
}
