import { ManagementShellButton as Button } from '@keeco/components/advanced/ManagementShellButton';
import type { Ref } from 'react';
import { useTranslation } from 'react-i18next';
import { Link } from 'react-router-dom';
import { ChevronRight, PanelLeftClose, X } from 'lucide-react';
import { resolveBrandingAsset, useBranding } from '@keeco/shared/branding';
import type { AdminConsoleLayoutProps } from './AdminConsoleLayout';

export interface AdminBreadcrumbItem {
  label: string;
  to?: string;
}

type HeaderProps = Pick<AdminConsoleLayoutProps, 'rootLabel'> & {
  compact: boolean;
  navigationRef: Ref<HTMLButtonElement>;
  navigationOpen: boolean;
  toggleNavigation: () => void;
  breadcrumbs: AdminBreadcrumbItem[];
};

export function AdminConsoleHeader({
  rootLabel,
  compact,
  navigationRef,
  navigationOpen,
  toggleNavigation,
  breadcrumbs
}: HeaderProps) {
  const { profile: branding } = useBranding();
  const { t } = useTranslation();
  const brandName = branding.productShortName || branding.productName;
  const backToApp = t('settings.common.backToApp');
  return (
    <header className="console-global-header" data-navigation-open={navigationOpen || undefined}>
      {compact && (
        <Button
          type="text"
          ref={navigationRef}
          aria-label={navigationOpen ? '关闭导航' : '管理导航'}
          aria-expanded={navigationOpen}
          onClick={toggleNavigation}
          icon={navigationOpen ? <X size={18} /> : <PanelLeftClose size={18} />}
        />
      )}
      <div className="console-brand">
        <Link to="/" aria-label={`${brandName} · ${backToApp}`} title={backToApp}>
          <img src={resolveBrandingAsset(branding, 'logo_mark')} alt="" />
          <strong>{brandName}</strong>
        </Link>
        <span className="console-surface-name">{rootLabel}</span>
      </div>
      <nav className="console-breadcrumb" aria-label="当前位置">
        <ol>
          {breadcrumbs.map((item, index) => {
            const current = index === breadcrumbs.length - 1;
            return (
              <li key={`${item.label}-${index}`}>
                {index > 0 && <ChevronRight size={14} aria-hidden />}
                {current || !item.to ? (
                  <span aria-current={current ? 'page' : undefined}>{item.label}</span>
                ) : (
                  <Link to={item.to}>{item.label}</Link>
                )}
              </li>
            );
          })}
        </ol>
      </nav>
    </header>
  );
}
