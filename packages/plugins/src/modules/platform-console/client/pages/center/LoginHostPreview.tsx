import { PagePanel } from '@keeco/components/advanced/PageSkeletons';
import { Button, Switch, Tag } from '@keeco/components/basic';
import type { LoginHost } from '@keeco/shared/api';
import { useManagedBrandingAsset, type BrandingProfile } from '@keeco/shared/branding';
import { interfaceCopy } from '@keeco/shared/interfaceCopy';
import { Cloud, Link2, LockKeyhole } from 'lucide-react';
import type { ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import { useLocation } from 'react-router-dom';
import { rebaseAdminHref, withRouteQuery } from '@keeco/shared/menu/consoleRoutes';
import { ManagementRouteButton } from '@keeco/plugins/console-ui/client/pages/ManagementRouteButton';
import './LoginHostPreview.css';

export type LoginMethod = 'passwordEnabled' | 'feishuEnabled';

type PreviewProps = { host: LoginHost; hostSelector?: ReactNode } & (
  | { profile: BrandingProfile; onToggle?: never }
  | { profile?: never; onToggle: (method: LoginMethod) => void }
);

export function LoginHostPreview({ host, profile, onToggle, hostSelector }: PreviewProps) {
  const { t } = useTranslation();
  const { pathname } = useLocation();
  const { src, error, retry } = useManagedBrandingAsset(
    host.id,
    'logo_mark',
    profile?.assets.logo_mark
  );
  const destination = rebaseAdminHref(
    profile ? '/center/login-hosts' : '/center/branding',
    pathname
  );
  const loginHref =
    host.hostname === window.location.hostname ? '/login' : `https://${host.hostname}/login`;
  const feishuReady = host.feishuEnabled && host.feishuOAuthReady;
  function loginOption(label: string, primary = false) {
    if (profile) {
      return (
        <span className="login-host-preview-sample" data-primary={primary}>
          {label}
        </span>
      );
    }
    return (
      <Button
        color="primary"
        variant={primary ? 'solid' : 'outlined'}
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
          {error ? (
            <Button type="link" onClick={retry}>
              {t('brandingPage.retry')}
            </Button>
          ) : profile?.assets.logo_mark && src ? (
            <img alt="" src={src} />
          ) : (
            <Cloud size={24} aria-hidden />
          )}
        </div>
        <strong>{profile?.companyShortName || host.displayName}</strong>
        <small>{hostSelector || host.hostname}</small>
        {host.passwordEnabled && loginOption(interfaceCopy('账号密码登录'), true)}
        {feishuReady && loginOption(interfaceCopy('使用飞书登录'))}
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
            <Link2 size={18} aria-hidden />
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
        variant="outlined"
        block
      >
        {profile ? interfaceCopy('管理登录域名') : interfaceCopy('管理网站外观')}
      </ManagementRouteButton>
    </PagePanel>
  );
}
