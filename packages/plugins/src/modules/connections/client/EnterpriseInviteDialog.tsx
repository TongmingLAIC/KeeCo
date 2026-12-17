import { StatusNotice } from '@keeco/components/basic/StatusNotice';
import { ConnectionInvitation } from './ConnectionInvitation';
import { useEffect, useRef, useState } from 'react';
import { enterpriseInvitationUrl } from '@keeco/contracts';
import { Alert, Button, Modal, copyTextToClipboard } from '@keeco/components/basic';
import { apiRequest } from '@keeco/shared/api/client';
import { ApiError } from '@keeco/shared/api/errors';
import { interfaceCopy } from '@keeco/shared/interfaceCopy';
import './ConnectionScanDialog.css';

type InvitationDraft = { email: string; role: string; team?: string };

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
export function EnterpriseInviteDialog({
  open,
  onCancel,
  enterpriseName,
  emailDraft
}: {
  open: boolean;
  onCancel(): void;
  enterpriseName?: string;
  emailDraft?: InvitationDraft;
}) {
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
  const mail =
    emailDraft && enterpriseName && link && !expired
      ? invitationMail(enterpriseName, emailDraft, link)
      : undefined;
  return (
    <Modal
      title={
        <span className="connection-flow-title">
          {enterpriseName ? interfaceCopy('邀请成员') : interfaceCopy('邀请加入企业')}
        </span>
      }
      open={open}
      overlaySize={enterpriseName ? 'standard' : 'compact'}
      footer={null}
      onCancel={onCancel}
    >
      <div className="connection-scan-form">
        {enterpriseName && (
          <>
            <p>
              {interfaceCopy(
                '成员提交加入申请并通过审核后，可在成员详情中设置角色、团队和资源权限。'
              )}
            </p>
            <dl className="connection-scan-facts">
              <dt>{interfaceCopy('管理企业')}</dt>
              <dd>{enterpriseName}</dd>
              <dt>{interfaceCopy('邀请方式')}</dt>
              <dd>{interfaceCopy('一次性邀请链接')}</dd>
              {emailDraft && (
                <>
                  <dt>{interfaceCopy('成员邮箱')}</dt>
                  <dd>{emailDraft.email}</dd>
                  <dt>{interfaceCopy('拟定角色与团队')}</dt>
                  <dd>{[emailDraft.role, emailDraft.team].filter(Boolean).join(' · ')}</dd>
                </>
              )}
              {invitation && !expired && !link && (
                <>
                  <dt>{interfaceCopy('有效期至')}</dt>
                  <dd>
                    <time dateTime={invitation.expiresAt}>
                      {new Date(invitation.expiresAt).toLocaleString()}
                    </time>
                  </dd>
                </>
              )}
            </dl>
          </>
        )}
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
                instruction={
                  enterpriseName
                    ? interfaceCopy('请将二维码或邀请链接单独发给受邀人。')
                    : interfaceCopy('对方申请加入后，由企业审核。')
                }
              />
            ) : (
              <Alert
                type="warning"
                showIcon
                title={interfaceCopy('请使用 HTTPS 地址打开企业邀请。')}
              />
            )}
            <div className="connection-scan-actions">
              {enterpriseName && <Button onClick={onCancel}>{interfaceCopy('关闭')}</Button>}
              <Button
                type={mail ? 'default' : 'primary'}
                disabled={!link}
                onClick={async () => {
                  const ok = await copyTextToClipboard(link);
                  setCopied(ok);
                  if (!ok) setError('复制失败，请重试。');
                }}
              >
                {interfaceCopy(copied ? '已复制' : '复制邀请链接')}
              </Button>
              {mail && (
                <Button type="primary" color="primary" href={mail}>
                  {interfaceCopy('打开邀请邮件')}
                </Button>
              )}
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

function invitationMail(enterpriseName: string, draft: InvitationDraft, link: string) {
  const recipient = encodeURIComponent(draft.email).replace('%40', '@');
  const subject = encodeURIComponent(('邀请加入' + enterpriseName).replace(/[\r\n]/g, ' '));
  const body = [
    '请使用以下一次性链接申请加入' + enterpriseName + '，请勿转发。',
    link,
    '',
    '拟定企业角色：' + draft.role,
    ...(draft.team ? ['拟定所属团队：' + draft.team] : []),
    '实际角色与团队以审核通过后管理员的分配为准。'
  ].join('\r\n');
  return 'mailto:' + recipient + '?subject=' + subject + '&body=' + encodeURIComponent(body);
}
