import { ManagementShellButton as Button } from '@keeco/components/advanced/ManagementShellButton';
import { useContext, type Ref } from 'react';
import { useTranslation } from 'react-i18next';
import { Link } from 'react-router-dom';
import {
  ArrowUpRight,
  Building2,
  ChevronRight,
  CircleHelp,
  PanelLeftClose,
  Repeat2,
  X
} from 'lucide-react';
import { resolveBrandingAsset, useBranding } from '@keeco/shared/branding';
import type { AuthUser } from '@keeco/shared/auth';
import { useManagementScopes } from '@keeco/shared/auth/useManagementScopes';
import { ManagementToolbarContext } from '../../shared/auth/ManagementScopeContext';
import type { AdminConsoleLayoutProps } from './AdminConsoleLayout';

export interface AdminBreadcrumbItem {
  label: string;
  to?: string;
}

type HeaderProps = Pick<AdminConsoleLayoutProps, 'rootLabel' | 'surface'> & {
  compact: boolean;
  navigationRef: Ref<HTMLButtonElement>;
  navigationOpen: boolean;
  toggleNavigation: () => void;
  breadcrumbs: AdminBreadcrumbItem[];
  docsHref: string;
  user: AuthUser | null;
};

export function AdminConsoleHeader({
  rootLabel,
  surface,
  compact,
  navigationRef,
  navigationOpen,
  toggleNavigation,
  breadcrumbs,
  docsHref,
  user
}: HeaderProps) {
  const { profile: branding } = useBranding();
  const { t } = useTranslation();
  const toolbar = useContext(ManagementToolbarContext);
  const brandName = branding.productShortName || branding.productName;
  const backToApp = t('settings.common.backToApp');
  // Surface entry follows live management grants, not the scoped /me roles.
  const { scopes } = useManagementScopes(user);
  const switchTarget =
    surface === 'platform'
      ? scopes.some((scope) => scope.tenantId) && { label: '控制台', href: '/console' }
      : scopes.some((scope) => !scope.tenantId) && { label: '平台管理', href: '/platform' };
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
        <span className="console-surface-name" data-surface={surface}>
          {rootLabel}
        </span>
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
      <div className="console-header-actions">
        {surface === 'admin' && toolbar && (
          <Button
            type="text"
            className="console-header-scope"
            disabled={toolbar.busy}
            loading={toolbar.busy}
            title={`当前企业：${toolbar.name}。点击更换管理企业`}
            aria-label={`当前企业：${toolbar.name}，更换管理企业`}
            onClick={() => void toolbar.leave()}
          >
            <Building2 size={16} aria-hidden />
            <span className="console-header-scope-name">{toolbar.name}</span>
            <Repeat2 size={14} aria-hidden className="console-header-scope-switch" />
          </Button>
        )}
        {switchTarget && !compact && (
          <Button type="text" className="console-header-link" href={switchTarget.href}>
            <span>{switchTarget.label}</span>
            <ArrowUpRight size={14} aria-hidden />
          </Button>
        )}
        {!compact && (
          <Button
            type="text"
            className="console-header-link"
            href={docsHref}
            target="_blank"
            rel="noopener noreferrer"
            icon={<CircleHelp size={16} aria-hidden />}
          >
            帮助
          </Button>
        )}
      </div>
    </header>
  );
}
