import { pluginDialogSlots } from '@keeco/components/advanced/market/PluginWorkspaceDialog';
import { InvitationInputActions } from './InvitationInputActions';
import { ContentState } from '@keeco/components/basic/ContentState';
import { useEffect, useRef, useState, type ReactNode } from 'react';
import { ScanLine } from 'lucide-react';
import { Alert, Button, Input, Modal } from '@keeco/components/basic';
import { interfaceCopy } from '@keeco/shared/interfaceCopy';
import { useDefaultEnterprise } from '@keeco/shared/hooks/useAccountConnection';
import { nativeCodeScanner, scannerError } from '@keeco/shared/scan/codeScanner';
import { resolveScanContent, type ScanAction } from '@keeco/shared/scan/scanContent';
import { ConnectionConfirmation } from './ConnectionConfirmation';
import { GatewayKeyConfirmation } from './GatewayKeyConfirmation';
import { ConnectionBrowserButton } from './ConnectionBrowserButton';
import './ConnectionScanDialog.css';

const invalidAccountInput = '请使用 KeeCo 网页的连接码或企业邀请。';

export type ScanDialogProps = {
  open: boolean;
  onClose(): void;
  startCamera?: boolean;
  title?: string;
  renderManualEntry?(preview: (value: string) => void, error: string): ReactNode;
};

export function ConnectionScanDialog({
  open,
  onClose,
  startCamera = true,
  title,
  renderManualEntry,
  accountOnly = false,
  onAccountConnected,
  renderRemoteDevice
}: ScanDialogProps & {
  accountOnly?: boolean;
  onAccountConnected?(): void;
  renderRemoteDevice?(code: string): ReactNode;
}) {
  const [action, setAction] = useState<ScanAction | null>(null);
  const [value, setValue] = useState('');
  const showInputInitially = !startCamera || (!accountOnly && !nativeCodeScanner());
  const [manual, setManual] = useState(showInputInitially);
  const [error, setError] = useState('');
  const [scanning, setScanning] = useState(false);
  const request = useRef(0);
  const scanningRef = useRef(false);
  const closeRef = useRef(onClose);
  closeRef.current = onClose;
  const accept = (text: string) => {
    setError('');
    try {
      const next = resolveScanContent(text);
      if (accountOnly && (next.kind !== 'connection' || next.connection.kind === 'device'))
        throw new Error(invalidAccountInput);
      if (next.kind === 'gateway-key') setValue('');
      setAction(next);
    } catch (cause) {
      setError(accountOnly ? invalidAccountInput : (cause as Error).message);
    }
  };
  const scan = async () => {
    const scanner = nativeCodeScanner();
    if (!scanner || scanningRef.current) return;
    const current = ++request.current;
    scanningRef.current = true;
    setScanning(true);
    setError('');
    try {
      const result = await scanner.scan();
      if (current !== request.current) return;
      if (result.status === 'cancelled') closeRef.current();
      else accept(result.value);
    } catch (cause) {
      if (current === request.current) setError(scannerError(cause));
    } finally {
      if (current === request.current) {
        scanningRef.current = false;
        setScanning(false);
      }
    }
  };
  useEffect(() => {
    if (!open) return;
    setAction(null);
    setValue('');
    setError('');
    setManual(showInputInitially);
    if (startCamera) void scan();
    return () => {
      request.current += 1;
      scanningRef.current = false;
      nativeCodeScanner()?.cancel();
    };
    // A system scan owns one native request until closed or dispatched.
  }, [open]);
  const rescan = () => {
    setAction(null);
    if (startCamera && nativeCodeScanner()) void scan();
  };
  if (action?.kind === 'gateway-key')
    return (
      <GatewayKeyConfirmation
        open={open}
        transfer={action.transfer}
        onClose={onClose}
        onRescan={rescan}
      />
    );
  if (action?.kind === 'agent-card')
    return (
      <Modal
        classNames={pluginDialogSlots}
        open={open}
        title={<span className="connection-flow-title">{interfaceCopy('KeeCo 智能体名片')}</span>}
        onCancel={onClose}
        footer={null}
        overlaySize="compact"
      >
        <div className="connection-scan-form connection-scan-dialog">
          <dl className="connection-scan-facts">
            <dt>{interfaceCopy('站点')}</dt>
            <dd>{action.origin}</dd>
          </dl>
          <p className="connection-scan-notes">
            {interfaceCopy('将在这个站点查看名片。不会连接设备，也不会共享当前账号。')}
          </p>
          <div className="connection-scan-actions">
            <ConnectionBrowserButton url={`${action.origin}/agent-cards/${action.agentId}`}>
              {interfaceCopy('查看名片')}
            </ConnectionBrowserButton>
          </div>
        </div>
      </Modal>
    );
  if (
    action?.kind === 'connection' &&
    action.connection.kind === 'device' &&
    action.connection.remote
  )
    return renderRemoteDevice?.(action.connection.code);
  if (action?.kind === 'connection')
    return (
      <ConnectionConfirmation
        open={open}
        connection={action.connection}
        workspace={Boolean(renderManualEntry)}
        onClose={onClose}
        rescanLabel={startCamera && nativeCodeScanner() ? '重新扫描' : '更换连接码'}
        {...(onAccountConnected ? { onAccountConnected } : {})}
        onRescan={rescan}
      />
    );
  if (renderManualEntry && manual && !scanning && !accountOnly)
    return renderManualEntry(accept, error);
  return (
    <Modal
      classNames={pluginDialogSlots}
      open={open}
      title={
        <span className="connection-flow-title">
          {title ??
            interfaceCopy(accountOnly ? '连接 KeeCo 账号' : manual ? '使用连接码' : '扫一扫')}
        </span>
      }
      overlaySize="compact"
      footer={null}
      onCancel={onClose}
    >
      <div className="connection-scan-form connection-scan-dialog">
        {error && <Alert type="error" title={interfaceCopy(error)} />}
        {accountOnly && !scanning && !manual && (
          <p className="connection-scan-notes">
            {interfaceCopy(
              nativeCodeScanner()
                ? '在 KeeCo 网页选择「扫码连接其他设备」。'
                : '在 KeeCo 网页选择「连接本机桌面应用」。'
            )}
          </p>
        )}
        {scanning ? (
          <ContentState busy title={interfaceCopy('正在打开相机…')} />
        ) : manual ? (
          <form
            className="connection-scan-form"
            onSubmit={(event) => {
              event.preventDefault();
              accept(value);
            }}
          >
            <label className="connection-scan-field">
              <span>{interfaceCopy(accountOnly ? '连接码或企业邀请' : '二维码内容')}</span>
              <Input.TextArea
                placeholder={interfaceCopy(
                  accountOnly ? '粘贴连接码或企业邀请链接' : '粘贴二维码内容或邀请链接'
                )}
                value={value}
                rows={3}
                maxLength={16000}
                onChange={(event) => setValue(event.target.value)}
              />
            </label>
            <div className="connection-scan-actions">
              {!accountOnly && (
                <InvitationInputActions
                  allowOtherCodes
                  disabled={scanning}
                  onCode={accept}
                  onError={setError}
                />
              )}
              {nativeCodeScanner() && (
                <Button
                  variant="outlined"
                  icon={<ScanLine size={16} />}
                  onClick={() => void scan()}
                >
                  {interfaceCopy('扫一扫')}
                </Button>
              )}
              <Button type="primary" htmlType="submit" disabled={!value.trim()}>
                {interfaceCopy('继续')}
              </Button>
            </div>
          </form>
        ) : (
          <div className="connection-scan-actions">
            <Button
              type={nativeCodeScanner() ? 'default' : 'primary'}
              onClick={() => setManual(true)}
            >
              {interfaceCopy(accountOnly ? '使用已有邀请' : '粘贴内容')}
            </Button>
            {nativeCodeScanner() && (
              <Button type="primary" icon={<ScanLine size={16} />} onClick={() => void scan()}>
                {interfaceCopy('扫一扫')}
              </Button>
            )}
          </div>
        )}
      </div>
    </Modal>
  );
}

export function AccountConnectionDialog({
  enterprise,
  ...props
}: Omit<ScanDialogProps, 'startCamera'> & { enterprise?: boolean; onAccountConnected(): void }) {
  const preset = useDefaultEnterprise();
  const [invitation, setInvitation] = useState(false);
  if (enterprise && preset && !invitation)
    return (
      <ConnectionConfirmation
        open={props.open}
        connection={{ kind: 'service', origin: preset.origin }}
        enterpriseName={preset.name}
        onUseInvitation={() => setInvitation(true)}
        onAccountConnected={props.onAccountConnected}
        onClose={props.onClose}
      />
    );
  return <ConnectionScanDialog {...props} accountOnly startCamera={!invitation} />;
}
