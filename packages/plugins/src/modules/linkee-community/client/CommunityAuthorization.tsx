import { StatusNotice } from '@keeco/components/basic/StatusNotice';
import {
  ConnectAccountRow,
  PluginAccountRow
} from '@keeco/components/advanced/market/PluginAccountRow';
import { useState } from 'react';
import { useMutation } from '@tanstack/react-query';
import {
  ArrowUpRight,
  Clock3,
  ExternalLink,
  Fingerprint,
  KeyRound,
  ShieldCheck,
  Unplug,
  UserRound
} from 'lucide-react';
import { Button, CopyButton } from '@keeco/components/basic';
import { reserveAuthorizationWindow } from '@keeco/shared/authorizationWindow';
import { readHostBridge } from '@keeco/shared/host/hostBridge';
import { apiCommand } from '@keeco/shared/api/client';
import { ApiError, apiProblemCode } from '@keeco/shared/api/errors';
import { interfaceCopy as copy } from '@keeco/shared/interfaceCopy';
import type { LinkeeCommunityStatus as CommunityStatus } from '@keeco/contracts';
import {
  ConnectionReview,
  ConnectionReviewDialog
} from '../../connections/client/ConnectionReview';
import mark from '../icon.svg';
import { communityPath, connectionPhase } from './connection';
import './community.css';

export const communityGuidance = {
  unpaired: '关联社区账号后，即可浏览社区市场。',
  active: '社区身份已核验',
  profile: '完成社区实名认证后，即可使用已获授权的投稿功能。',
  unavailable: '暂时无法核验社区身份',
  expired: '灵玑授权已到期，请重新授权。',
  reconnect: '社区授权已失效，请重新授权。'
} as const;

export function CommunityAuthorization({
  status,
  pluginView = false,
  onClose,
  now,
  reload
}: {
  status: CommunityStatus;
  pluginView?: boolean;
  onClose?: () => void;
  now: number;
  reload: () => Promise<unknown>;
}) {
  const [manage, setManage] = useState(false);
  const [confirming, setConfirming] = useState(false);
  const [reviewOpenFailed, setReviewOpenFailed] = useState(false);
  const phase = connectionPhase(status, now);
  const launch = useMutation({
    mutationFn: async (
      popup: ReturnType<typeof reserveAuthorizationWindow>
    ): Promise<
      { kind: 'attached' } | { kind: 'opened' } | { kind: 'review'; settingsUrl: string }
    > => {
      try {
        // A desktop shell opens the authorization page in the system browser, which
        // cannot return to the host UI, so only a plain web page sends its origin.
        const returnTo = readHostBridge() ? undefined : window.location.origin;
        const request = await apiCommand<{ url: string } | { attached: true }>(
          communityPath + '/authorize',
          returnTo ? { returnTo } : {}
        );
        // 'attached' means the pending grant was exchanged directly; nothing to open.
        if ('attached' in request) {
          popup.cancel();
          return { kind: 'attached' };
        }
        popup.navigate(request.url);
        return { kind: 'opened' };
      } catch (error) {
        const settingsUrl =
          error instanceof ApiError &&
          apiProblemCode(error) === 'community_identity_untrusted' &&
          error.body &&
          typeof error.body === 'object' &&
          'settingsUrl' in error.body &&
          typeof error.body.settingsUrl === 'string'
            ? error.body.settingsUrl
            : null;
        popup.cancel();
        // An untrusted identity asks for review on the site, not for a grant;
        // report it in place instead of reusing the reserved tab.
        if (!settingsUrl) throw error;
        return { kind: 'review', settingsUrl };
      }
    },
    onSuccess: (result) => {
      setReviewOpenFailed(false);
      if (result.kind !== 'review') return reload();
    }
  });
  const disconnect = useMutation({
    mutationFn: () => apiCommand(communityPath + '/disconnect', {}),
    onSuccess: () => {
      setManage(false);
      setConfirming(false);
      onClose?.();
      return reload();
    }
  });
  const request = status.authorizationRequest;
  const expires = status.expiresAt && new Date(status.expiresAt);
  const active = phase === 'active';
  const Icon = active ? ShieldCheck : Fingerprint;
  const verified = status.authorization?.state === 'verified' ? status.authorization : null;
  const allowed = verified?.canPublish
    ? [
        verified.scopes.includes('skills:publish') && copy('技能'),
        verified.scopes.includes('capabilities:submit') && copy('插件和智能体')
      ]
        .filter(Boolean)
        .join(' · ')
    : '';
  const connect = () => launch.mutate(reserveAuthorizationWindow());
  const firstConnection = pluginView && phase === 'unpaired' && !request && !status.account;
  const canAuthorize = ['unpaired', 'expired', 'reconnect'].includes(phase);
  const reviewUrl = launch.data?.kind === 'review' ? launch.data.settingsUrl : null;
  const needsIdentityReview = canAuthorize && !request && !!reviewUrl;
  const identityStatus = copy(
    request
      ? '网页授权中，请前往网页操作。'
      : launch.isPending
        ? '正在核验社区授权…'
        : needsIdentityReview
          ? '社区尚未信任当前 KeeCo 身份，请先在社区完成实名核验。'
          : communityGuidance[phase]
  );
  const openReview = () => {
    if (!reviewUrl) return;
    // 'noopener' makes window.open return null even on success, and the desktop
    // guard answers the same null while handing the link to the system browser.
    // A null therefore only proves no in-app window opened, so the copyable URL
    // stays as the recovery path rather than an error claim.
    setReviewOpenFailed(!window.open(reviewUrl, '_blank', 'noopener,noreferrer'));
  };
  const authorizeLabel = copy(needsIdentityReview ? '重试授权' : '前往社区授权');
  const body = (
    <div className="community-authorization" data-plugin-view={pluginView || undefined}>
      {onClose ? null : firstConnection ? (
        <ConnectAccountRow
          prompt
          hint={<span role="status">{identityStatus}</span>}
          label={authorizeLabel}
          loading={launch.isPending}
          disabled={!status.credentialStorage}
          onConnect={connect}
        />
      ) : pluginView ? (
        <PluginAccountRow
          name={status.account?.username ?? copy('关联灵玑社区账号')}
          status={<span role="status">{identityStatus}</span>}
        />
      ) : (
        <div className="community-identity">
          <span className="community-identity-mark">
            <Icon size={23} aria-hidden />
          </span>
          <div className="community-identity-copy">
            <h3>{status.account?.username ?? copy('关联灵玑社区账号')}</h3>
            <StatusNotice as="p" tone="info" role="status">
              {identityStatus}
            </StatusNotice>
          </div>
        </div>
      )}
      <div className="community-account-body">
        {launch.data?.kind === 'attached' && phase !== 'active' && (
          <StatusNotice as="p" tone="info" role="status">
            {copy('检测到待使用的社区授权，已直接换取凭据。')}
          </StatusNotice>
        )}
        {status.authorizationNotice && !needsIdentityReview && (
          <StatusNotice
            as="p"
            tone={status.authorizationNotice === 'denied' ? 'info' : 'warning'}
            role="status"
          >
            {copy(
              status.authorizationNotice === 'denied'
                ? '你已拒绝本次授权。'
                : status.authorizationNotice === 'unreachable'
                  ? '暂时无法连接社区核验授权，请稍后重试。'
                  : '授权请求已过期，请重新发起。'
            )}
          </StatusNotice>
        )}
        {status.permanent ? (
          <p>{copy('授权永久有效')}</p>
        ) : (
          expires && (
            <p>
              {copy(
                expires.getTime() > now && expires.getTime() - now < 7 * 86400000
                  ? '灵玑授权即将到期，可在社区续期。'
                  : '有效期至'
              )}{' '}
              <time dateTime={status.expiresAt!}>{expires.toLocaleDateString()}</time>
            </p>
          )
        )}
        {needsIdentityReview && reviewUrl && (
          <StatusNotice as="div" tone="warning" role="status" className="community-review">
            {copy('社区尚未信任当前 KeeCo 身份，请先在社区完成实名核验。')}
            <div className="community-actions">
              <Button type="primary" onClick={openReview}>
                {copy('去社区完成实名核验')} <ExternalLink size={14} />
              </Button>
            </div>
            {reviewOpenFailed && (
              <div className="community-review-fallback">
                <p>{copy('若浏览器未打开，可复制链接继续：')}</p>
                <p className="community-review-url">{reviewUrl}</p>
                <CopyButton value={reviewUrl}>{copy('复制核验链接')}</CopyButton>
              </div>
            )}
          </StatusNotice>
        )}
        <div className="community-actions">
          {request ? (
            <>
              <Button type="primary" href={request.url} target="_blank" rel="noreferrer">
                {copy('继续社区授权')} <ExternalLink size={14} />
              </Button>
              <CopyButton value={request.url}>{copy('复制授权链接')}</CopyButton>
            </>
          ) : (
            !onClose &&
            !firstConnection &&
            canAuthorize && (
              <Button
                type="primary"
                loading={launch.isPending}
                disabled={!status.credentialStorage}
                onClick={connect}
              >
                {authorizeLabel} <ExternalLink size={14} />
              </Button>
            )
          )}
          {phase === 'profile' && (
            <Button
              type="primary"
              href={new URL('/admin/publish/profile', status.settingsUrl).href}
              target="_blank"
              rel="noreferrer"
            >
              {copy('前往社区实名认证')}
            </Button>
          )}
          {(phase === 'profile' || phase === 'unavailable') && (
            <Button variant="outlined" onClick={() => void reload()}>
              {copy('重新核验')}
            </Button>
          )}
          {!onClose && (status.account || status.reconnectRequired) && (
            <Button aria-expanded={manage} variant="outlined" onClick={() => setManage(!manage)}>
              {copy('管理社区授权')}
            </Button>
          )}
        </div>
        {!status.credentialStorage && (
          <StatusNotice as="p" tone="error" role="alert">
            {copy('凭据库尚未就绪。')}
          </StatusNotice>
        )}
        {launch.isError && (
          <StatusNotice as="p" tone="error" role="alert">
            {launch.error.message}
          </StatusNotice>
        )}
        {(manage || (onClose && status.account)) && (
          <>
            <dl className="community-facts">
              <div>
                <dt>{copy('投稿权限')}</dt>
                <dd>{allowed || copy(phase === 'profile' ? '待实名认证' : '未获投稿权限')}</dd>
              </div>
              <div>
                <dt>{copy('公开投稿署名')}</dt>
                <dd>{status.attribution}</dd>
              </div>
            </dl>
            <div className="community-actions">
              <Button href={status.settingsUrl} target="_blank" rel="noreferrer">
                {copy('去社区管理或续期')} <ExternalLink size={14} />
              </Button>
              {(phase === 'active' || phase === 'profile') && !request && (
                <Button
                  variant="outlined"
                  onClick={connect}
                  loading={launch.isPending}
                  disabled={!status.credentialStorage}
                >
                  {copy('调整授权范围')}
                </Button>
              )}
              {!onClose && (
                <Button
                  variant="outlined"
                  onClick={() => disconnect.mutate()}
                  loading={disconnect.isPending}
                >
                  {copy('断开连接')}
                </Button>
              )}
            </div>
            {disconnect.isError && (
              <StatusNotice as="p" tone="error" role="alert">
                {disconnect.error.message}
              </StatusNotice>
            )}
          </>
        )}
      </div>
    </div>
  );
  if (!onClose) return body;
  const title = copy(
    confirming
      ? '断开灵玑社区连接？'
      : request
        ? '等待社区授权'
        : status.account
          ? '管理社区授权'
          : '关联灵玑社区'
  );
  const busy = launch.isPending || disconnect.isPending;
  const cancel = () => (confirming ? setConfirming(false) : onClose());
  const failed =
    launch.isError ||
    (canAuthorize && !request && !!status.authorizationNotice) ||
    needsIdentityReview;
  return (
    <ConnectionReviewDialog title={title} busy={busy} onCancel={cancel}>
      <ConnectionReview
        logo={<img src={mark} alt="" />}
        title={title}
        domain={new URL(status.settingsUrl).hostname}
        phase={
          confirming
            ? 'review'
            : request
              ? 'waiting'
              : failed
                ? 'failed'
                : active
                  ? 'connected'
                  : 'review'
        }
        hint={
          confirming
            ? copy('断开后，KeeCo 将停止通过这个账号访问服务。你可以随时重新连接。')
            : phase === 'unpaired' && !request && !needsIdentityReview && !launch.isPending
              ? copy('请在灵玑社区核对账号及授权范围')
              : identityStatus
        }
        lines={
          confirming
            ? [
                [UserRound, status.account?.username || status.attribution, copy('灵玑社区账号')],
                [
                  Unplug,
                  copy('断开连接'),
                  copy('KeeCo 将停止使用这个账号。第三方平台的授权可前往该平台管理。')
                ],
                [KeyRound, copy('重新连接'), copy('需要时，可以重新授权。')]
              ]
            : status.account
              ? [[UserRound, status.account.username, copy('灵玑社区账号')]]
              : [
                  [UserRound, copy('关联社区账号'), copy('关联社区账号后，即可浏览社区市场。')],
                  [
                    ShieldCheck,
                    copy('投稿需要单独授权'),
                    copy('提交作品还需实名认证和对应投稿权限。')
                  ],
                  [Clock3, copy('管理授权期限'), copy('可在社区续期，或随时断开连接。')]
                ]
        }
        actions={
          <>
            {!confirming && (status.account || status.reconnectRequired) && (
              <Button variant="outlined" disabled={busy} onClick={() => setConfirming(true)}>
                {copy('断开连接')}
              </Button>
            )}
            <Button variant="outlined" disabled={busy} onClick={cancel}>
              {copy(confirming || (!status.account && !request) ? '取消' : '完成')}
            </Button>
            {confirming ? (
              <Button
                type="primary"
                danger
                data-danger
                loading={busy}
                onClick={() => disconnect.mutate()}
              >
                {copy('断开连接')}
              </Button>
            ) : request ? (
              <Button type="primary" onClick={() => void reload()}>
                {copy('检查状态')}
              </Button>
            ) : (
              canAuthorize && (
                <Button
                  type="primary"
                  loading={launch.isPending}
                  disabled={!status.credentialStorage}
                  onClick={connect}
                  icon={<ArrowUpRight size={14} aria-hidden />}
                  iconPlacement="end"
                >
                  {phase === 'unpaired' && !failed ? copy('前往关联') : authorizeLabel}
                </Button>
              )
            )}
          </>
        }
      >
        {confirming
          ? disconnect.isError && (
              <StatusNotice tone="error" role="alert">
                {disconnect.error.message}
              </StatusNotice>
            )
          : body}
      </ConnectionReview>
    </ConnectionReviewDialog>
  );
}
