import { interfaceCopy, useInterfaceLanguage } from '@keeco/shared/interfaceCopy';
import { resolveBrandingAsset, useBranding } from '@keeco/shared/branding';
import { publicWordmarkLightUrl, publicWordmarkUrl } from '@keeco/shared/productBrand';
import { App, Button, KeeCoLogo, Menu } from '@keeco/components/basic';
import { PanelLeft, Plus } from 'lucide-react';
import { useMemo, useState, type ReactNode } from 'react';
import { Link, useLocation, useNavigate } from 'react-router-dom';
import { ApplicationGlyph } from '@keeco/components/basic/ApplicationGlyph';
import { useAppFrame } from './AppFrame';
import { appNavItems, appNavPlanningCopy, appNavSelectedKey, type AppRootNavItem } from './appNav';
import { AppSearch, AppSearchButton } from './AppSearch';
import './AppSidebar.css';
import { UserTaskDefaultsSettings } from './UserTaskDefaultsSettings';
import { DesktopUpdateButton } from '../components/DesktopUpdateButton';
import { hostCapability } from '@keeco/shared/host/hostCapabilities';

export function AppSidebar({
  collapsed,
  onToggle,
  account,
  mobileOpen = false,
  embedded = false,
  onNavigate
}: {
  collapsed: boolean;
  onToggle: () => void;
  account: ReactNode;
  mobileOpen?: boolean;
  embedded?: boolean;
  onNavigate?: () => void;
}) {
  useInterfaceLanguage();
  const { profile: branding } = useBranding();
  const { message } = App.useApp();
  const navigate = useNavigate();
  const location = useLocation();
  const frame = useAppFrame();
  const selectedKey = appNavSelectedKey(location.pathname, location.search);
  const [searchOpen, setSearchOpen] = useState(false);

  function activateItem(item: AppRootNavItem) {
    if (item.to) {
      navigate(item.to);
      onNavigate?.();
      return;
    }
    if (item.action) {
      message.info(appNavPlanningCopy[item.action]);
      onNavigate?.();
    }
  }

  const menuItems = useMemo(
    () =>
      appNavItems
        .filter((item) => item.key !== 'kee' || hostCapability('keeApplication'))
        .map((item) => {
          const Icon = item.icon;
          const label = item.to ? (
            <Link to={item.to} aria-label={item.label}>
              {item.label}
            </Link>
          ) : (
            item.label
          );
          return {
            key: item.key,
            icon: <ApplicationGlyph icon={Icon} className="app-app-sidebar-item-icon" size={18} />,
            label
          };
        }),
    [location.pathname, location.search]
  );

  return (
    <aside
      id="app-app-sidebar"
      className={`app-app-sidebar${collapsed ? ' is-collapsed' : ''}${
        mobileOpen ? ' is-mobile-open' : ''
      }`}
      aria-label={interfaceCopy('业务导航')}
    >
      <div className={`app-app-sidebar-brand${embedded ? ' is-window-local' : ''}`}>
        <div className="app-app-sidebar-brand-lead">
          <Link
            to="/"
            className="app-app-sidebar-logo"
            aria-label={interfaceCopy('返回桌面')}
            onClick={() => onNavigate?.()}
          >
            {collapsed && !branding.assets.logo_mark ? (
              <KeeCoLogo className="app-app-sidebar-mark" draggable={false} />
            ) : collapsed ? (
              <span className="app-app-sidebar-mark-well">
                <img
                  className="app-app-sidebar-mark"
                  src={resolveBrandingAsset(branding, 'logo_mark')}
                  alt=""
                  draggable={false}
                  data-brand-asset="custom"
                />
              </span>
            ) : (
              <>
                <img
                  className="app-app-sidebar-lockup app-app-sidebar-lockup-light"
                  src={resolveBrandingAsset(branding, 'logo', publicWordmarkUrl)}
                  alt={branding.productName}
                  draggable={false}
                  data-brand-asset={branding.assets.logo ? 'custom' : undefined}
                />
                <img
                  className="app-app-sidebar-lockup app-app-sidebar-lockup-dark"
                  src={resolveBrandingAsset(branding, 'logo_dark', publicWordmarkLightUrl)}
                  alt=""
                  draggable={false}
                  data-brand-asset={branding.assets.logo_dark ? 'custom' : undefined}
                />
              </>
            )}
          </Link>
          {collapsed ? (
            <Button
              className="app-app-sidebar-toggle"
              type="text"
              aria-label={interfaceCopy('展开侧栏')}
              aria-expanded={false}
              icon={<PanelLeft size={18} aria-hidden />}
              onClick={onToggle}
            />
          ) : null}
        </div>
        {collapsed ? null : <AppSearchButton onClick={() => setSearchOpen(true)} />}
        {collapsed ? null : (
          <Button
            className="app-app-sidebar-toggle app-app-sidebar-toggle-end"
            type="text"
            aria-label={mobileOpen ? interfaceCopy('收起侧栏') : interfaceCopy('折叠侧栏')}
            aria-expanded={!collapsed || mobileOpen}
            icon={<PanelLeft size={18} aria-hidden />}
            onClick={() => {
              if (mobileOpen) {
                onNavigate?.();
                return;
              }
              onToggle();
            }}
          />
        )}
      </div>

      {collapsed ? <AppSearchButton onClick={() => setSearchOpen(true)} /> : null}

      {!embedded && (
        <nav className="app-app-sidebar-nav" aria-label={interfaceCopy('主要功能入口')}>
          <Menu
            className="app-app-sidebar-menu"
            mode="inline"
            inlineCollapsed={collapsed}
            inlineIndent={0}
            selectedKeys={selectedKey ? [selectedKey] : []}
            items={menuItems}
            onClick={({ key }) => {
              const item = appNavItems.find((entry) => entry.key === key);
              if (item) activateItem(item);
            }}
          />
        </nav>
      )}

      {frame?.collaborationRail && !collapsed ? (
        <div className="app-app-sidebar-collaborations">
          <div className="app-app-sidebar-collaborations-heading">
            <h2 id="agent-home-recents">{interfaceCopy('最近会话')}</h2>
            <div className="app-app-sidebar-collaborations-heading-actions">
              {frame.collaborationRailHeadingActions}
              <Button
                className="app-app-sidebar-collaborations-icon"
                type="text"
                aria-label={interfaceCopy('新会话')}
                icon={<Plus size={16} strokeWidth={1.75} aria-hidden />}
                onClick={() => {
                  const item = appNavItems.find((entry) => entry.key === 'session');
                  if (item) activateItem(item);
                }}
              />
            </div>
          </div>
          {frame.collaborationRail}
        </div>
      ) : null}

      {!embedded && (
        <div className="app-app-sidebar-footer">
          <DesktopUpdateButton collapsed={collapsed} />
          {account}
          <UserTaskDefaultsSettings collapsed={collapsed} onNavigate={onNavigate} />
        </div>
      )}
      <AppSearch
        open={searchOpen}
        onOpen={() => setSearchOpen(true)}
        onClose={() => setSearchOpen(false)}
      />
    </aside>
  );
}
