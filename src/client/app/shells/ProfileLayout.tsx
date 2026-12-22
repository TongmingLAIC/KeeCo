import { interfaceCopy, useInterfaceLanguage } from '@keeco/shared/interfaceCopy';
import { resolveBrandingAsset, useBranding } from '@keeco/shared/branding';
import { useMobileForm } from '@keeco/shared/hooks/useMobileForm';
import { useTranslation } from 'react-i18next';
import { Navigate, Outlet } from 'react-router-dom';
import { LOGIN_CONTINUE_PATH, useAuth } from '@keeco/shared/auth';
import { ProductSurfaceNavigation } from '@keeco/components/advanced';
import { KeeCoLogo } from '@keeco/components/basic';
import './ProfileLayout.css';

export default function ProfileLayout() {
  useInterfaceLanguage();
  const { i18n } = useTranslation();
  const { profile: branding } = useBranding();
  const mobile = useMobileForm();
  const { user } = useAuth();
  const wordmark = !mobile && !branding.assets.logo_mark && branding.productShortName === 'KeeCo';

  if (user?.passwordChangeRequired) {
    return <Navigate to={LOGIN_CONTINUE_PATH} replace />;
  }

  return (
    <div className="profile-site-shell">
      <header className="profile-site-header">
        <a href="/" className="profile-site-brand" aria-label={interfaceCopy('返回桌面')}>
          {branding.assets.logo_mark ? (
            <img src={resolveBrandingAsset(branding, 'logo_mark')} alt="" />
          ) : (
            <KeeCoLogo wordmark={wordmark} alt="" />
          )}
          {!mobile && !wordmark && <span>{branding.productShortName}</span>}
          <em>{interfaceCopy('个人中心')}</em>
        </a>
        <ProductSurfaceNavigation
          current="profile"
          locale={i18n.resolvedLanguage || i18n.language}
        />
      </header>
      <div className="profile-site-content">
        <Outlet />
      </div>
    </div>
  );
}
