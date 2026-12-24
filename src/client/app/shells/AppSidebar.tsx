import { interfaceCopy, useInterfaceLanguage } from '@keeco/shared/interfaceCopy';
import { resolveBrandingAsset, useBranding } from '@keeco/shared/branding';
import { publicWordmarkLightUrl, publicWordmarkUrl } from '@keeco/shared/productBrand';
import { App, Button, KeeCoLogo, Menu } from '@keeco/components/basic';
import { PanelLeft, Plus } from 'lucide-react';
import {
  useMemo,
  useRef,
  useState,
  type CSSProperties,
  type PointerEvent as ReactPointerEvent,
  type ReactNode
} from 'react';
import { Link, useLocation, useNavigate } from 'react-router-dom';
import { ApplicationGlyph } from '@keeco/components/basic/ApplicationGlyph';
import { useAppFrame } from './AppFrame';
import { appNavItems, appNavPlanningCopy, appNavSelectedKey, type AppRootNavItem } from './appNav';
import { AppSearch, AppSearchButton } from './AppSearch';
import './AppSidebar.css';
import { UserTaskDefaultsSettings } from './UserTaskDefaultsSettings';
import { DesktopUpdateButton } from '../components/DesktopUpdateButton';
import { useMobileForm } from '../../shared/hooks/useMobileForm';
import { hostCapability } from '@keeco/shared/host/hostCapabilities';

/** Persisted drag width of the sidebar (px). Scoped key, unrelated to any
    workspace layout storage; absent = the CSS default (10.5rem). */
const SIDEBAR_WIDTH_KEY = 'keeco.app-sidebar.width';
const SIDEBAR_MIN_WIDTH = 168; // 10.5rem
const SIDEBAR_MAX_WIDTH = 352; // 22rem
function readSidebarWidth(): number | undefined {
  try {
    const value = Number(localStorage.getItem(SIDEBAR_WIDTH_KEY));
    return Number.isFinite(value) && value >= SIDEBAR_MIN_WIDTH && value <= SIDEBAR_MAX_WIDTH
      ? value
      : undefined;
  } catch {
    return undefined;
  }
}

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
  const [width, setWidth] = useState<number | undefined>(readSidebarWidth);
  // The persisted width belongs to the desktop bar only; the narrow-viewport
  // drawer keeps its own --app-mobile-sidebar-width, so the inline value and
  // the drag handle both step aside there.
  const compactViewport = useMobileForm();
  const drag = useRef<{ x: number; width: number } | null>(null);
  const [dragging, setDragging] = useState(false);
  const onResizeStart = (event: ReactPointerEvent<HTMLDivElement>) => {
    if (event.button !== 0) return;
    event.preventDefault();
    drag.current = { x: event.clientX, width: width ?? SIDEBAR_MIN_WIDTH };
    setDragging(true);
    event.currentTarget.setPointerCapture(event.pointerId);
  };
  const onResizeMove = (event: ReactPointerEvent<HTMLDivElement>) => {
    if (!drag.current) return;
    const next = Math.max(
      SIDEBAR_MIN_WIDTH,
      Math.min(SIDEBAR_MAX_WIDTH, drag.current.width + event.clientX - drag.current.x)
    );
    setWidth(next);
  };
  const onResizeEnd = (event: ReactPointerEvent<HTMLDivElement>) => {
    if (!drag.current) return;
    drag.current = null;
    setDragging(false);
    if (event.currentTarget.hasPointerCapture(event.pointerId))
      event.currentTarget.releasePointerCapture(event.pointerId);
    setWidth((current) => {
      try {
        if (current === undefined) localStorage.removeItem(SIDEBAR_WIDTH_KEY);
        else localStorage.setItem(SIDEBAR_WIDTH_KEY, String(current));
      } catch {
        /* Best-effort persistence. */
      }
      return current;
    });
  };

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
      }${dragging ? ' is-resizing' : ''}`}
      style={
        !collapsed && !compactViewport && width !== undefined
          ? ({ '--app-app-sidebar-width': `${width}px` } as CSSProperties)
          : undefined
      }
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
      {!collapsed && (
        <div
          className="app-app-sidebar-resizer"
          role="separator"
          aria-orientation="vertical"
          aria-label={interfaceCopy('调整侧栏宽度')}
          title={interfaceCopy('拖动调整宽度；双击恢复默认')}
          onPointerDown={onResizeStart}
          onPointerMove={onResizeMove}
          onPointerUp={onResizeEnd}
          onPointerCancel={onResizeEnd}
          onLostPointerCapture={onResizeEnd}
          onDoubleClick={() => {
            drag.current = null;
            setDragging(false);
            setWidth(undefined);
            try {
              localStorage.removeItem(SIDEBAR_WIDTH_KEY);
            } catch {
              /* Best-effort persistence. */
            }
          }}
        />
      )}
    </aside>
  );
}
