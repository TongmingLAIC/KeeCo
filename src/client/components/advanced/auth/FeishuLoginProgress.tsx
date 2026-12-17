import { BrandLogoAvatar } from '@keeco/components/basic/BrandLogoAvatar';
import { resolveBrandingAsset, useBranding } from '@keeco/shared/branding';
import { resolveCommunicationLogo } from '@keeco/shared/brandLogos';
import {
  ArrowRight,
  CornerDownLeft,
  LoaderCircle,
  LockKeyhole,
  Mail,
  UserRound
} from 'lucide-react';
import { useTranslation } from 'react-i18next';

export function FeishuLoginProgress({ step }: { step: 'redirect' | 'callback' }) {
  const { t } = useTranslation();
  const { profile } = useBranding();
  const title = t(`auth.feishuProgress.${step}`);
  const items = [
    [UserRound, 'profile'],
    [Mail, 'email'],
    [CornerDownLeft, 'workspace']
  ] as const;

  return (
    <section className="tm-feishu-login" aria-label={title}>
      <div className="tm-feishu-login-brands">
        <img src={resolveBrandingAsset(profile, 'logo_mark')} alt={profile.productName} />
        <ArrowRight size={22} aria-hidden="true" />
        <BrandLogoAvatar logo={resolveCommunicationLogo('feishu')} label={t('auth.feishu')} />
      </div>
      <h2>{title}</h2>
      <div className="tm-feishu-login-status" role="status" aria-label={title}>
        <LoaderCircle size={14} aria-hidden="true" />
        {t(`auth.feishuProgress.${step}Hint`)}
      </div>
      <ul>
        {items.map(([Icon, key]) => (
          <li key={key}>
            <span>
              <Icon size={18} strokeWidth={1.7} aria-hidden="true" />
            </span>
            <div>
              <strong>{t(`auth.feishuProgress.${key}`)}</strong>
              <p>{t(`auth.feishuProgress.${key}Hint`, { product: profile.productName })}</p>
            </div>
          </li>
        ))}
      </ul>
      <div className="tm-feishu-login-origin">
        <LockKeyhole size={13} aria-hidden="true" />
        {step === 'redirect' ? 'open.feishu.cn' : window.location.hostname}
      </div>
    </section>
  );
}
