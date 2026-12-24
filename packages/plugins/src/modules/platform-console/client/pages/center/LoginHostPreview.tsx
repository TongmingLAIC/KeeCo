import { PagePanel } from '@keeco/components/advanced/PageSkeletons';
import { Button, Switch, Tag } from '@keeco/components/basic';
import type { LoginHost } from '@keeco/shared/api';
import { brandingApi, useManagedBrandingAsset, type BrandingProfile } from '@keeco/shared/branding';
import { interfaceCopy } from '@keeco/shared/interfaceCopy';
import { BrandLogoAvatar } from '@keeco/components/basic/BrandLogoAvatar';
import { resolveCommunicationLogo } from '@keeco/shared/brandLogos';
import { LockKeyhole } from 'lucide-react';
import type { ReactNode } from 'react';
import { useQuery } from '@tanstack/react-query';
import { useTranslation } from 'react-i18next';
import { useLocation } from 'react-router-dom';
import { rebaseAdminHref, withRouteQuery } from '@keeco/shared/menu/consoleRoutes';
import { ManagementRouteButton } from '@keeco/plugins/libraries/console/client/pages/ManagementRouteButton';
import './LoginHostPreview.css';

export type LoginMethod = 'passwordEnabled' | 'feishuEnabled';

type PreviewProps = { host: LoginHost; hostSelector?: ReactNode } & (
  | { profile: BrandingProfile; onToggle?: never }
  | { profile?: never; onToggle: (method: LoginMethod) => void }
);

export function LoginHostPreview({ host, profile, onToggle, hostSelector }: PreviewProps) {
  const { t } = useTranslation();
  const { pathname } = useLocation();
  const branding = useQuery({
    queryKey: ['branding', 'management', host.id],
    queryFn: () => brandingApi.manageProfile(host.id),
    enabled: !profile
  });
  const current = profile ?? branding.data;
  const mark = useManagedBrandingAsset(host.id, 'logo_mark', current?.assets?.logo_mark);
  const profileError = !profile && branding.isError;
  const destination = rebaseAdminHref(
    profile ? '/center/login-hosts' : '/center/branding',
    pathname
  );
  const loginHref =
    host.hostname === window.location.hostname ? '/login' : `https://${host.hostname}/login`;
  const feishuReady = host.feishuEnabled && host.feishuOAuthReady;
  function loginOption(label: ReactNode, primary = false) {
    if (profile) {
      return (
        <span className="login-host-preview-sample" data-primary={primary}>
          {label}
        </span>
      );
    }
    return (
      <Button
        presentation="login-preview-option"
        color="primary"
        variant={primary ? 'solid' : 'filled'}
        className="login-host-preview-option"
        href={loginHref}
        target="_blank"
        rel="noopener noreferrer"
        block
      >
        {label}
      </Button>
    );
  }
  return (
    <PagePanel
      className="login-host-preview"
      flush
      title={profile ? t('brandingPage.brandPreview') : interfaceCopy('Web 登录预览')}
      extra={
        (profile || host.isDefault) && (
          <Tag className="login-host-preview-badge" variant="filled" color="processing">
            {profile ? interfaceCopy('已保存') : t('loginHostsPage.setDefault')}
          </Tag>
        )
      }
    >
      <div className="login-host-preview-card">
        <div className="login-host-preview-icon">
          {profileError || mark.error ? (
            <Button type="link" onClick={profileError ? () => void branding.refetch() : mark.retry}>
              {t('brandingPage.retry')}
            </Button>
          ) : (
            current && mark.src && <img alt="" src={mark.src} />
          )}
        </div>
        <strong>{profile?.companyShortName || host.displayName}</strong>
        <small>{hostSelector || host.hostname}</small>
        {host.passwordEnabled && loginOption(interfaceCopy('账号密码登录'), true)}
        {feishuReady &&
          loginOption(
            <span className="login-host-method">
              <BrandLogoAvatar logo={resolveCommunicationLogo('feishu')} size={20} />
              {interfaceCopy('使用飞书登录')}
            </span>
          )}
        {!host.passwordEnabled && !feishuReady && <span>{interfaceCopy('无可用登录方式')}</span>}
      </div>
      {profile ? (
        <>
          <h3>{t('brandingPage.themeColor')}</h3>
          <div className="login-host-preview-row">
            <i style={{ backgroundColor: profile.themeColor }} aria-hidden />
            {interfaceCopy('当前品牌色')}
          </div>
          <p>{interfaceCopy('修改保存后将在当前域名生效。')}</p>
        </>
      ) : (
        <>
          <h3>{t('loginHostsPage.enabledMethods')}</h3>
          <div className="login-host-preview-row">
            <LockKeyhole size={18} aria-hidden />
            {interfaceCopy('账号密码')}
            <Switch
              checked={host.passwordEnabled}
              aria-label={interfaceCopy('账号密码')}
              onChange={() => onToggle('passwordEnabled')}
            />
          </div>
          <div className="login-host-preview-row">
            <BrandLogoAvatar logo={resolveCommunicationLogo('feishu')} size={18} />
            {t('loginHostDetailPage.feishuLoginTitle')}
            <Switch
              checked={host.feishuEnabled}
              aria-label={t('loginHostDetailPage.feishuLoginTitle')}
              onChange={() => onToggle('feishuEnabled')}
            />
          </div>
          <p>
            {host.feishuEnabled && !feishuReady
              ? interfaceCopy('飞书应用尚未配置，登录页暂不显示飞书登录。')
              : interfaceCopy('登录方式按用户访问的域名匹配。')}
          </p>
        </>
      )}
      <ManagementRouteButton
        to={withRouteQuery(destination, { hostId: host.id })}
        color="primary"
        variant="filled"
        className="login-host-preview-manage"
        block
      >
        {profile ? interfaceCopy('管理登录域名') : interfaceCopy('管理网站外观')}
      </ManagementRouteButton>
    </PagePanel>
  );
}
