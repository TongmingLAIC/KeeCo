import { StatusNotice } from '@keeco/components/basic/StatusNotice';
import { ConnectionQRCode } from './ConnectionQRCode';
import { useEffect, useRef, useState } from 'react';
import { Copy, ScanLine } from 'lucide-react';
import { Alert, Button, Modal, copyTextToClipboard } from '@keeco/components/basic';
import { apiRequest } from '@keeco/shared/api/client';
import { ApiError, apiProblemCode } from '@keeco/shared/api/errors';
import { interfaceCopy, useInterfaceLanguage } from '@keeco/shared/interfaceCopy';
import './ConnectionScanDialog.css';

type Issued = {
  authorizationCode: string;
  qrCode?: string;
  invitationId: string;
  expiresAt: string;
  displayName: string;
};
export function AccountConnectionCode({
  label,
  onConnected
}: { label?: string; onConnected?(): void } = {}) {
  const locale = useInterfaceLanguage();
  const [open, setOpen] = useState(false);
  const [issued, setIssued] = useState<Issued | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [now, setNow] = useState(Date.now());
  const [state, setState] = useState('pending');
  const [statusError, setStatusError] = useState(false);
  const [copied, setCopied] = useState(false);
  const pending = useRef(false);
  useEffect(() => {
    if (!open) return;
    const timer = window.setInterval(() => setNow(Date.now()), 1000);
    return () => window.clearInterval(timer);
  }, [open]);
  useEffect(() => {
    if (!open || !issued || state !== 'pending') return;
    let active = true;
    let timer: ReturnType<typeof setTimeout>;
    const check = async () => {
      try {
        const result = await apiRequest<{ state: string }>(
          `/api/v1/account/device-access/invitations/${issued.invitationId}`
        );
        if (active) {
          setState(result.state);
          setStatusError(false);
          if (result.state === 'used') onConnected?.();
        }
      } catch {
        if (active) setStatusError(true);
      }
      if (active) timer = setTimeout(() => void check(), 3000);
    };
    timer = setTimeout(() => void check(), 3000);
    return () => {
      active = false;
      clearTimeout(timer);
    };
  }, [open, issued, state, onConnected]);
  const run = async (work: () => Promise<void>) => {
    if (pending.current) return;
    pending.current = true;
    setBusy(true);
    setError('');
    try {
      await work();
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : '连接码未能生成，请重试。');
    } finally {
      pending.current = false;
      setBusy(false);
    }
  };
  const revoke = async () => {
    if (!issued) return;
    try {
      await apiRequest('/api/v1/connectors/devices/pairing/invitations/revoke', {
        method: 'POST',
        body: { invitationId: issued.invitationId }
      });
    } catch (cause) {
      // A consumed invitation is already unusable; closing must not revoke the new device.
      if (!(cause instanceof ApiError && apiProblemCode(cause) === 'PAIRING_ALREADY_USED'))
        throw cause;
    }
    setIssued(null);
  };
  const generate = () =>
    run(async () => {
      await revoke();
      setIssued(
        await apiRequest<Issued>('/api/v1/account/device-access', { method: 'POST', body: {} })
      );
      setState('pending');
      setStatusError(false);
      setCopied(false);
      setNow(Date.now());
    });
  const expired = issued && (Date.parse(issued.expiresAt) <= now || state === 'expired');
  const retired = state === 'used' || state === 'revoked';
  const active = expired || retired ? null : issued;
  return (
    <>
      <Button
        {...(label ? { type: 'primary' } : { variant: 'outlined' })}
        icon={<ScanLine size={16} />}
        onClick={() => {
          setOpen(true);
          void generate();
        }}
      >
        {label ?? interfaceCopy('扫码连接其他设备')}
      </Button>
      <Modal
        title={interfaceCopy('扫码连接其他设备')}
        open={open}
        overlaySize="compact"
        footer={
          active ? (
            <>
              <Button
                variant="outlined"
                icon={<Copy size={16} aria-hidden="true" />}
                disabled={busy}
                onClick={() =>
                  void run(async () => {
                    if (!(await copyTextToClipboard(active.qrCode ?? active.authorizationCode)))
                      throw new Error('复制失败，请重试。');
                    setCopied(true);
                  })
                }
              >
                {interfaceCopy('复制连接码')}
              </Button>
              <Button variant="outlined" danger loading={busy} onClick={() => void run(revoke)}>
                {interfaceCopy('撤销连接码')}
              </Button>
            </>
          ) : busy ? null : (
            <Button type="primary" onClick={() => void generate()}>
              {interfaceCopy('生成连接二维码')}
            </Button>
          )
        }
        onCancel={() => {
          if (!busy)
            void run(async () => {
              await revoke();
              setOpen(false);
            });
        }}
      >
        <div className="connection-scan-form">
          {error && <Alert type="error" title={interfaceCopy(error)} />}
          {active && (
            <div className="connection-scan-qr">
              <ConnectionQRCode value={active.qrCode ?? active.authorizationCode} size={224} />
            </div>
          )}
          {issued ? (
            <>
              <dl className="connection-scan-facts">
                <dt>{interfaceCopy('账号')}</dt>
                <dd>{issued.displayName}</dd>
                {active && (
                  <>
                    <dt>{interfaceCopy('有效至')}</dt>
                    <dd>
                      <time dateTime={active.expiresAt}>
                        {new Date(active.expiresAt).toLocaleTimeString(locale, {
                          hour: '2-digit',
                          minute: '2-digit',
                          hourCycle: 'h23'
                        })}
                      </time>
                    </dd>
                  </>
                )}
              </dl>
              {active ? (
                <div className="connection-scan-notes">
                  <p>{interfaceCopy('在另一台设备上扫码或输入连接码。')}</p>
                  <p>{interfaceCopy('此设备将用你的账号访问有权限的会话和企业资源。')}</p>
                </div>
              ) : retired ? (
                <StatusNotice as="p" tone={state === 'used' ? 'info' : 'warning'} role="status">
                  {interfaceCopy(state === 'used' ? '连接码已使用' : '连接码已撤销')}
                </StatusNotice>
              ) : (
                <StatusNotice as="p" tone="warning" role="status">
                  {interfaceCopy('连接码已过期')}
                </StatusNotice>
              )}
              {statusError && (
                <StatusNotice as="p" tone="warning" role="status">
                  {interfaceCopy('正在重试读取连接码状态…')}
                </StatusNotice>
              )}
              {active && copied && (
                <StatusNotice as="p" tone="success" role="status">
                  {interfaceCopy('已复制')}
                </StatusNotice>
              )}
            </>
          ) : busy ? (
            <StatusNotice as="p" tone="loading" role="status">
              {interfaceCopy('正在生成二维码…')}
            </StatusNotice>
          ) : null}
        </div>
      </Modal>
    </>
  );
}
