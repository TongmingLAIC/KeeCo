import { StatusNotice } from '@keeco/components/basic/StatusNotice';
import { ConnectionActionButton } from '@keeco/components/advanced/market/PluginAccountRow';
import { ConnectionInvitation } from './ConnectionInvitation';
import { useEffect, useRef, useState } from 'react';
import { Copy, QrCode } from 'lucide-react';
import { Alert, Button, Modal, copyTextToClipboard } from '@keeco/components/basic';
import { apiRequest } from '@keeco/shared/api/client';
import { ApiError, apiProblemCode } from '@keeco/shared/api/errors';
import { interfaceCopy } from '@keeco/shared/interfaceCopy';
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
    if (!issued || state === 'used' || state === 'revoked') return;
    try {
      await apiRequest('/api/v1/connectors/devices/pairing/invitations/revoke', {
        method: 'POST',
        body: { invitationId: issued.invitationId }
      });
      setState('revoked');
    } catch (cause) {
      // A consumed invitation is already unusable; closing must not revoke the new device.
      if (!(cause instanceof ApiError && apiProblemCode(cause) === 'PAIRING_ALREADY_USED'))
        throw cause;
      setState('used');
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
      <ConnectionActionButton
        {...(label ? { type: 'primary' } : { variant: 'outlined' })}
        icon={<QrCode size={16} />}
        onClick={() => {
          setOpen(true);
          void generate();
        }}
      >
        {label ?? interfaceCopy('扫码连接其他设备')}
      </ConnectionActionButton>
      <Modal
        title={<span className="connection-flow-title">{interfaceCopy('扫码连接其他设备')}</span>}
        open={open}
        overlaySize="compact"
        footer={
          active ? (
            <>
              <Button variant="outlined" danger loading={busy} onClick={() => void run(revoke)}>
                {interfaceCopy('撤销连接码')}
              </Button>
              <Button
                type="primary"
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
                {interfaceCopy(copied ? '已复制' : '复制连接码')}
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
          {active ? (
            <>
              <ConnectionInvitation
                kind="account"
                name={active.displayName}
                value={active.qrCode ?? active.authorizationCode}
                expiresAt={active.expiresAt}
                instruction={interfaceCopy('在另一台设备上扫码或输入连接码。')}
              />
              <p className="connection-scan-notes">
                {interfaceCopy('此设备将用你的账号访问有权限的会话和企业资源。')}
              </p>
              {statusError && (
                <StatusNotice as="p" tone="warning" role="status">
                  {interfaceCopy('正在重试读取连接码状态…')}
                </StatusNotice>
              )}
            </>
          ) : (issued || retired) && !busy ? (
            <StatusNotice as="p" tone={state === 'used' ? 'success' : 'warning'} role="status">
              {interfaceCopy(
                state === 'used'
                  ? '连接码已使用'
                  : state === 'revoked'
                    ? '连接码已撤销'
                    : '连接码已过期'
              )}
            </StatusNotice>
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
