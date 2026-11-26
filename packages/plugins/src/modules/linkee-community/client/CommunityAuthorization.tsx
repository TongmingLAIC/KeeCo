import { StatusNotice } from '@keeco/components/basic/StatusNotice';
import {
  ConnectAccountRow,
  PluginAccountRow
} from '@keeco/components/advanced/market/PluginAccountRow';
import { useState } from 'react';
import { useMutation } from '@tanstack/react-query';
import { ExternalLink, Fingerprint, ShieldCheck } from 'lucide-react';
import { Button } from '@keeco/components/basic';
import { reserveAuthorizationWindow } from '@keeco/shared/authorizationWindow';
import { apiCommand } from '@keeco/shared/api/client';
import { interfaceCopy as copy } from '@keeco/shared/interfaceCopy';
import type { LinkeeCommunityStatus as CommunityStatus } from '@keeco/contracts';
import { communityPath, connectionPhase } from './connection';
import './community.css';

const guidance = {
  unpaired: '授权后，KeeCo 可以用你的社区账号提交作品送审。',
  active: '社区身份已核验',
  profile: '完成社区实名认证后，即可使用已获授权的投稿功能。',
  unavailable: '暂时无法核验社区身份',
  expired: '灵玑授权已到期，请重新授权。',
  reconnect: '社区授权已失效，请重新授权。'
} as const;

export function CommunityAuthorization({
  status,
  pluginView = false,
  now,
  reload
}: {
  status: CommunityStatus;
  pluginView?: boolean;
  now: number;
  reload: () => Promise<unknown>;
}) {
  const [manage, setManage] = useState(false);
  const phase = connectionPhase(status, now);
  const launch = useMutation({
    mutationFn: async (popup: ReturnType<typeof reserveAuthorizationWindow>) => {
      try {
        const request = await apiCommand<{ url: string }>(communityPath + '/authorize', {});
        popup.navigate(request.url);
      } catch (error) {
        popup.cancel();
        throw error;
      }
    },
    onSuccess: () => reload()
  });
  const disconnect = useMutation({
    mutationFn: () => apiCommand(communityPath + '/disconnect', {}),
    onSuccess: () => {
      setManage(false);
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
  const identityStatus = copy(request ? '等待你在社区确认授权' : guidance[phase]);
  return (
    <div className="community-authorization" data-plugin-view={pluginView || undefined}>
      {firstConnection ? (
        <ConnectAccountRow
          centered
          hint={identityStatus}
          label={copy('前往社区授权')}
          loading={launch.isPending}
          disabled={!status.credentialStorage}
          onConnect={connect}
        />
      ) : pluginView ? (
        <PluginAccountRow
          name={status.account?.username ?? copy('关联灵玑社区账号')}
          status={identityStatus}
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
        {status.authorizationNotice && (
          <StatusNotice
            as="p"
            tone={status.authorizationNotice === 'denied' ? 'info' : 'warning'}
            role="status"
          >
            {copy(
              status.authorizationNotice === 'denied'
                ? '你已拒绝本次授权。'
                : '授权请求已过期，请重新发起。'
            )}
          </StatusNotice>
        )}
        {expires && (
          <p>
            {copy(
              expires.getTime() > now && expires.getTime() - now < 7 * 86400000
                ? '灵玑授权即将到期，可在社区续期。'
                : '有效期至'
            )}{' '}
            <time dateTime={status.expiresAt!}>{expires.toLocaleDateString()}</time>
          </p>
        )}
        <div className="community-actions">
          {request ? (
            <Button type="primary" href={request.url} target="_blank" rel="noreferrer">
              {copy('继续社区授权')} <ExternalLink size={14} />
            </Button>
          ) : (
            !firstConnection &&
            ['unpaired', 'expired', 'reconnect'].includes(phase) && (
              <Button
                type="primary"
                loading={launch.isPending}
                disabled={!status.credentialStorage}
                onClick={connect}
              >
                {copy('前往社区授权')} <ExternalLink size={14} />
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
            <Button onClick={() => void reload()}>{copy('重新核验')}</Button>
          )}
          {(status.account || status.reconnectRequired) && (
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
        {manage && (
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
              <Button onClick={() => disconnect.mutate()} loading={disconnect.isPending}>
                {copy('断开连接')}
              </Button>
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
}
