import { ManagementShellButton as Button } from '@keeco/components/advanced/ManagementShellButton';
import { Dropdown, KeeCoLogo } from '@keeco/components/basic';
import { AuthContext } from '@keeco/shared/auth/AuthContext';
import { useManagementScopes } from '@keeco/shared/auth/useManagementScopes';
import { useContext, useState, type ReactNode, type Ref } from 'react';
import { useTranslation } from 'react-i18next';
import { Link } from 'react-router-dom';
import { Building2, Check, ChevronRight, Menu, Repeat, X } from 'lucide-react';
import { resolveBrandingAsset, useBranding } from '@keeco/shared/branding';
import { ManagementToolbarContext } from '@keeco/shared/auth/ManagementScopeContext';
import type { AdminConsoleLayoutProps } from './AdminConsoleLayout';

export interface AdminBreadcrumbItem {
  label: string;
  to?: string;
}

type HeaderProps = Pick<AdminConsoleLayoutProps, 'rootLabel' | 'surface'> & {
  compact: boolean;
  collapsed: boolean;
  navigationRef: Ref<HTMLButtonElement>;
  navigationOpen: boolean;
  toggleNavigation: () => void;
  breadcrumbs: AdminBreadcrumbItem[];
  tabs?: ReactNode;
  search?: ReactNode;
};

export function AdminConsoleHeader({
  rootLabel,
  surface,
  compact,
  collapsed,
  navigationRef,
  navigationOpen,
  toggleNavigation,
  breadcrumbs,
  tabs,
  search
}: HeaderProps) {
  const { profile: branding } = useBranding();
  const { t } = useTranslation();
  const toolbar = useContext(ManagementToolbarContext);
  const auth = useContext(AuthContext);
  const [choosing, setChoosing] = useState(false);
  const grants = useManagementScopes(auth?.user ?? null, choosing);
  const enterprises = grants.scopes.filter((scope) => scope.tenantId);
  const brandName = branding.productShortName || branding.productName;
  const showWordmark = !compact && !collapsed;
  const useDefaultMark =
    brandName === 'KeeCo' &&
    !branding.assets?.logo_mark &&
    !(showWordmark && branding.assets?.logo);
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
          icon={navigationOpen ? <X size={18} /> : <Menu size={18} />}
        />
      )}
      <div className="console-brand">
        <Link to="/" aria-label={`${brandName} · ${backToApp}`} title={backToApp}>
          {useDefaultMark ? (
            <KeeCoLogo
              wordmark={showWordmark}
              className={showWordmark ? 'console-brand-wordmark' : undefined}
            />
          ) : showWordmark && branding.assets?.logo ? (
            <img
              className="console-brand-wordmark"
              src={resolveBrandingAsset(branding, 'logo')}
              alt={brandName}
            />
          ) : (
            <>
              <img src={resolveBrandingAsset(branding, 'logo_mark')} alt="" />
              <strong>{brandName}</strong>
            </>
          )}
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
      {tabs}
      {search}
      {surface === 'admin' && toolbar && (
        <div className="console-header-actions">
          <Dropdown
            trigger={['click']}
            placement="bottomRight"
            disabled={toolbar.busy || !toolbar.chooseEnterprise}
            open={choosing}
            onOpenChange={setChoosing}
            menu={{
              className: 'enterprise-switch-menu',
              items: [
                {
                  key: 'title',
                  type: 'group',
                  label: '更换管理企业',
                  children: grants.loading
                    ? [{ key: 'loading', label: '正在读取企业…', disabled: true }]
                    : grants.error || !enterprises.length
                      ? [{ key: 'retry', label: '重新读取管理授权', onClick: grants.reload }]
                      : enterprises.map((scope) => ({
                          key: scope.tenantId,
                          icon: <Building2 size={16} aria-hidden />,
                          label: (
                            <span className="enterprise-switch-label">
                              {scope.name}
                              {scope.tenantId === toolbar.tenantId && (
                                <Check size={16} aria-label="当前企业" />
                              )}
                            </span>
                          ),
                          onClick: () => {
                            setChoosing(false);
                            toolbar.chooseEnterprise?.(scope);
                          }
                        }))
                }
              ]
            }}
          >
            <Button
              type="text"
              presentation="console-scope"
              className="console-header-scope"
              disabled={toolbar.busy}
              loading={toolbar.busy}
              title={`当前企业：${toolbar.name}。点击更换管理企业`}
              aria-label={`当前企业：${toolbar.name}，更换管理企业`}
              onClick={toolbar.chooseEnterprise ? undefined : toolbar.chooseScope}
            >
              <Building2 size={16} aria-hidden />
              <span className="console-header-scope-name">{toolbar.name}</span>
              <Repeat size={16} aria-hidden className="console-header-scope-switch" />
            </Button>
          </Dropdown>
        </div>
      )}
    </header>
  );
}
