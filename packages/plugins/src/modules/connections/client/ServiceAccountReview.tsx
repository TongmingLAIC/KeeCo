import { useState, type ReactNode } from 'react';
import { KeyRound, ShieldCheck, Unplug, UserRound } from 'lucide-react';
import { Button } from '@keeco/components/basic';
import { StatusNotice } from '@keeco/components/basic/StatusNotice';
import { interfaceCopy as copy } from '@keeco/shared/interfaceCopy';
import { ConnectionReview, ConnectionReviewDialog } from './ConnectionReview';

export function ServiceAccountReview({
  logo,
  service,
  domain,
  name,
  status,
  active,
  permissions,
  children,
  onDisconnect,
  onClose
}: {
  logo: ReactNode;
  service: string;
  domain: string;
  name: string;
  status: string;
  active: boolean;
  permissions: string[];
  children: ReactNode;
  onDisconnect?: (() => Promise<void>) | undefined;
  onClose(): void;
}) {
  const [confirming, setConfirming] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const disconnecting = !!onDisconnect && confirming;
  const title = disconnecting
    ? copy('断开「{{name}}」的连接？', { name })
    : copy('管理连接') + ' · ' + service;
  const cancel = () => {
    setError('');
    if (disconnecting) setConfirming(false);
    else onClose();
  };
  const disconnect = async () => {
    if (!onDisconnect || busy) return;
    setBusy(true);
    setError('');
    try {
      await onDisconnect();
      onClose();
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : copy('断开连接失败，请重试。'));
    } finally {
      setBusy(false);
    }
  };
  return (
    <ConnectionReviewDialog title={title} busy={busy} onCancel={cancel}>
      <ConnectionReview
        logo={logo}
        domain={domain}
        title={title}
        phase={disconnecting ? 'review' : active ? 'connected' : 'failed'}
        hint={disconnecting ? copy('请确认要断开的账号。') : status}
        lines={[
          [UserRound, name, service],
          disconnecting
            ? [
                Unplug,
                copy('断开连接'),
                copy('KeeCo 将停止使用这个账号。第三方平台的授权可前往该平台管理。')
              ]
            : [ShieldCheck, copy('已授权操作'), permissions.join('、') || copy('未授权')],
          ...(disconnecting
            ? [[KeyRound, copy('重新连接'), copy('需要时，可以重新授权。')] as const]
            : [])
        ]}
        actions={
          <>
            {onDisconnect && !disconnecting && (
              <Button variant="outlined" onClick={() => setConfirming(true)}>
                {copy('断开连接')}
              </Button>
            )}
            <Button type={disconnecting ? 'default' : 'primary'} disabled={busy} onClick={cancel}>
              {copy(disconnecting ? '取消' : '完成')}
            </Button>
            {disconnecting && (
              <Button
                type="primary"
                danger
                data-danger
                loading={busy}
                onClick={() => void disconnect()}
              >
                {copy('断开连接')}
              </Button>
            )}
          </>
        }
      >
        {error && (
          <StatusNotice as="p" role="alert" tone="error">
            {error}
          </StatusNotice>
        )}
        {!disconnecting && children}
      </ConnectionReview>
    </ConnectionReviewDialog>
  );
}
