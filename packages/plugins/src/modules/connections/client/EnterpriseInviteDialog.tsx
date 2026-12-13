import { StatusNotice } from '@keeco/components/basic/StatusNotice';
import { ConnectionInvitation } from './ConnectionInvitation';
import { useEffect, useRef, useState } from 'react';
import { enterpriseInvitationUrl } from '@keeco/contracts';
import { Alert, Button, Modal, copyTextToClipboard } from '@keeco/components/basic';
import { apiRequest } from '@keeco/shared/api/client';
import { ApiError } from '@keeco/shared/api/errors';
import { interfaceCopy } from '@keeco/shared/interfaceCopy';
import './ConnectionScanDialog.css';

type Invitation = { id: string; code: string; expiresAt: string };

/**
 * 503 identity_unavailable marks a deployment whose host has no
 * enterprise-code plane (the personal-local desktop host mounts the route
 * family with a null service): an honest absence, not a permission failure,
 * so the copy must not send the admin hunting for grants.
 */
function invitationUnavailable(error: ApiError): boolean {
  if (error.status !== 503 && error.status !== 501) return false;
  const code = (error.body as { error?: { code?: string } } | null | undefined)?.error?.code;
  return code === 'identity_unavailable' || code === 'business_operation_not_implemented';
}
export function EnterpriseInviteDialog({ open, onCancel }: { open: boolean; onCancel(): void }) {
  const [invitation, setInvitation] = useState<Invitation | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [copied, setCopied] = useState(false);
  const [now, setNow] = useState(Date.now());
  const started = useRef(false);
  const working = useRef(false);
  const issue = async () => {
    if (working.current) return;
    working.current = true;
    setBusy(true);
    setError('');
    setCopied(false);
    try {
      setInvitation(
        await apiRequest<Invitation>('/api/v1/enterprise-codes', {
          method: 'POST',
          body: { label: '成员邀请', expiresAt: new Date(Date.now() + 86400000).toISOString() }
        })
      );
    } catch (error) {
      setError(
        error instanceof ApiError && invitationUnavailable(error)
          ? '当前部署不支持成员邀请，请在企业 Web 部署操作。'
          : '邀请未能生成，请确认企业管理权限后重试。'
      );
    } finally {
      working.current = false;
      setBusy(false);
    }
  };
  useEffect(() => {
    if (!open) {
      started.current = false;
      return;
    }
    if (!started.current) {
      started.current = true;
      setInvitation(null);
      void issue();
    }
  }, [open]);
  const invitationExpiresAt = invitation?.expiresAt;
  useEffect(() => {
    if (!open || !invitationExpiresAt) return;
    const deadline = Date.parse(invitationExpiresAt);
    const initialNow = Date.now();
    setNow(initialNow);
    if (!Number.isFinite(deadline) || initialNow >= deadline) return;
    let timer: ReturnType<typeof setInterval> | undefined;
    const syncAndArm = () => {
      const current = Date.now();
      setNow(current);
      if (timer !== undefined) {
        clearInterval(timer);
        timer = undefined;
      }
      if (current >= deadline || document.visibilityState === 'hidden') return;
      timer = setInterval(() => {
        const tick = Date.now();
        setNow(tick);
        if (tick >= deadline && timer !== undefined) {
          clearInterval(timer);
          timer = undefined;
        }
      }, 1000);
    };
    syncAndArm();
    document.addEventListener('visibilitychange', syncAndArm);
    return () => {
      document.removeEventListener('visibilitychange', syncAndArm);
      if (timer !== undefined) clearInterval(timer);
    };
  }, [open, invitationExpiresAt]);
  const expired = invitation && Date.parse(invitation.expiresAt) <= now;
  const link =
    invitation && window.location.protocol === 'https:'
      ? enterpriseInvitationUrl(window.location.origin, invitation.code)
      : '';
  return (
    <Modal
      title={<span className="connection-flow-title">{interfaceCopy('邀请加入企业')}</span>}
      open={open}
      overlaySize="compact"
      footer={null}
      onCancel={onCancel}
    >
      <div className="connection-scan-form">
        {error && <Alert type="error" title={interfaceCopy(error)} />}
        {busy ? (
          <StatusNotice as="p" tone="loading" role="status">
            {interfaceCopy('正在生成邀请…')}
          </StatusNotice>
        ) : invitation && !expired ? (
          <>
            {link ? (
              <ConnectionInvitation
                kind="enterprise"
                name={window.location.origin}
                value={link}
                expiresAt={invitation.expiresAt}
                instruction={interfaceCopy('对方申请加入后，由企业审核。')}
              />
            ) : (
              <p>{interfaceCopy('请使用 HTTPS 地址打开企业邀请。')}</p>
            )}
            <div className="connection-scan-actions">
              <Button
                type="primary"
                disabled={!link}
                onClick={async () => {
                  const ok = await copyTextToClipboard(link);
                  setCopied(ok);
                  if (!ok) setError('复制失败，请重试。');
                }}
              >
                {interfaceCopy(copied ? '已复制' : '复制邀请链接')}
              </Button>
            </div>
          </>
        ) : (
          <>
            {expired && (
              <StatusNotice as="p" tone="warning" role="status">
                {interfaceCopy('邀请已过期')}
              </StatusNotice>
            )}
            <Button type="primary" onClick={() => void issue()}>
              {interfaceCopy('重新生成')}
            </Button>
          </>
        )}
      </div>
    </Modal>
  );
}
