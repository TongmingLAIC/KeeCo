import { interfaceCopy, useInterfaceLanguage } from '@keeco/shared/interfaceCopy';
import { Button as ControlButton } from '@keeco/components/basic/Controls';
import { applicationCatalog } from '../../shared/applications/catalog';
import {
  App,
  Button,
  Drawer,
  Layout,
  Modal,
  NameAvatar,
  PageErrorBoundary,
  Popover,
  Tooltip
} from '@keeco/components/basic';
import { BookOpen, Database, Menu, UserRound, type LucideIcon } from 'lucide-react';
import { NavigationMenuIcon } from '@keeco/components/basic/NavigationMenuIcon';
import {
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type KeyboardEvent as ReactKeyboardEvent,
  type PointerEvent as ReactPointerEvent
} from 'react';
import { useTranslation } from 'react-i18next';
import { Navigate, NavLink, Outlet, useLocation, useNavigate } from 'react-router-dom';
import { contributionEntries } from '@keeco/shared/pluginUI/discovery';
import type { ComponentType, ReactNode } from 'react';
import { useBranding } from '@keeco/shared/branding';
import { isDeckHomePath } from '../pages/agentCollaborationRoute';
import { isMarketAuthoringPath, isMarketFocusedSurfacePath } from '../../shared/menu/marketRoutes';
import { LOGIN_CONTINUE_PATH, readLoginContexts, useAuth } from '@keeco/shared/auth';
import { useAuthChallenge } from '@keeco/shared/auth/authChallengeContext';
import { readHostBridge } from '@keeco/shared/host/hostBridge';
import PlatformFeedback from '../components/PlatformFeedback';
import { appSiteConfig, createAppChromeStyle, resolveAppThemePalette } from '../siteConfig';
import { useAppSitePreferences } from '../sitePreferences';
import AppAccountCard from './AppAccountCard';
import { WorkspaceAccountMenu } from '../workspace/WorkspaceAccountMenu';
import { AppFrameProvider } from './AppFrame';
import { AppSidebar } from './AppSidebar';
import { appSidebarCollapsedStorageKey } from './appNav';
import { AppHeaderSearchProvider, AppHeaderSearchSlot } from './AppHeaderSearch';
import { isSandboxWorkspacePath } from './sandboxWorkspaceRoutes';
import { isDesktopHome } from '@keeco/shared/menu/homeDevice';
import { useDesktopWindow } from '@keeco/components/advanced/DesktopWindowContext';
import { isLocalOwner } from '@keeco/shared/auth/subject';

const { Content } = Layout;
type HeaderDropdownKey = 'account';

interface AppHeaderNavItem {
  key: string;
  to: string;
  label: string;
  description: string;
  icon: LucideIcon;
  external?: boolean;
  badge?: string;
  badgeTone?: 'default' | 'healthy' | 'warning' | 'error';
}

const headerNavCatalog: AppHeaderNavItem[] = [
  {
    key: 'market',
    to: '/market',
    label: applicationCatalog.market.name,
    description: applicationCatalog.market.description,
    icon: applicationCatalog.market.icon
  },
  {
    key: 'docs',
    to: '/docs/',
    get label() {
      return interfaceCopy('帮助中心');
    },
    get description() {
      return interfaceCopy('查看模型、智能体与 Coding Agent 接入指南');
    },
    icon: BookOpen,
    external: true
  },
  {
    key: 'memory',
    to: '/memory',
    get label() {
      return interfaceCopy('记忆');
    },
    get description() {
      return interfaceCopy('个人知识与长期记忆');
    },
    icon: Database
  }
];

export const sandboxMenuVerticalPositionStorageKey = 'tlaic.app.sandbox-menu.vertical-ratio';

const sandboxMenuDefaultVerticalRatio = 0.36;
const sandboxMenuTopSafeArea = 16;
const sandboxMenuBottomSafeArea = 16;
const sandboxMenuControlFallbackHeight = 48;
const sandboxMenuDragThreshold = 4;
const sandboxMenuKeyboardStep = 16;
const sandboxMenuKeyboardLargeStep = 48;

interface SandboxMenuVerticalBounds {
  min: number;
  max: number;
}

interface SandboxMenuDragState {
  pointerId: number;
  startClientY: number;
  startTop: number;
  moved: boolean;
}

const docks = contributionEntries<{
  Provider: ComponentType<{ children: ReactNode }>;
  Dock: ComponentType<{ hidden?: boolean }>;
}>(
  'workspace.dock',
  import.meta.glob(
    '../../../../packages/plugins/src/modules/**/client/contributions/workspace.dock.ts',
    { eager: true, import: 'default' }
  )
);
function DockProviders({ children }: { children: ReactNode }) {
  return docks.reduceRight<ReactNode>(
    (child, { value: { Provider } }) => <Provider>{child}</Provider>,
    children
  );
}

function clamp(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, value));
}

function sandboxMenuVerticalBounds(
  viewportHeight: number,
  controlHeight: number
): SandboxMenuVerticalBounds {
  const max = Math.max(
    sandboxMenuTopSafeArea,
    viewportHeight - Math.max(0, controlHeight) - sandboxMenuBottomSafeArea
  );
  return { min: sandboxMenuTopSafeArea, max };
}

function sandboxMenuTopFromRatio(ratio: number, bounds: SandboxMenuVerticalBounds): number {
  const normalizedRatio = clamp(
    Number.isFinite(ratio) ? ratio : sandboxMenuDefaultVerticalRatio,
    0,
    1
  );
  return Math.round(bounds.min + (bounds.max - bounds.min) * normalizedRatio);
}

function sandboxMenuRatioFromTop(top: number, bounds: SandboxMenuVerticalBounds): number {
  if (bounds.max <= bounds.min) return 0;
  return clamp((top - bounds.min) / (bounds.max - bounds.min), 0, 1);
}

function readStoredSandboxMenuRatio(): number {
  if (typeof window === 'undefined') return sandboxMenuDefaultVerticalRatio;
  try {
    const storedValue = window.localStorage.getItem(sandboxMenuVerticalPositionStorageKey);
    if (storedValue === null) return sandboxMenuDefaultVerticalRatio;
    const stored = Number(storedValue);
    return Number.isFinite(stored) ? clamp(stored, 0, 1) : sandboxMenuDefaultVerticalRatio;
  } catch {
    return sandboxMenuDefaultVerticalRatio;
  }
}

function persistSandboxMenuRatio(ratio: number): void {
  try {
    window.localStorage.setItem(sandboxMenuVerticalPositionStorageKey, String(ratio));
  } catch {
    // Storage can be unavailable; dragging still works for the current session.
  }
}

function readStoredSidebarCollapsed(): boolean {
  try {
    return window.localStorage.getItem(appSidebarCollapsedStorageKey) === '1';
  } catch {
    return false;
  }
}

export default function AppLayout() {
  useInterfaceLanguage();
  const windowContext = useDesktopWindow();
  const embedded = Boolean(windowContext?.embedded);
  const { t } = useTranslation();
  const { message } = App.useApp();
  const navigate = useNavigate();
  const location = useLocation();
  const collaborationId = isDeckHomePath(location.pathname)
    ? new URLSearchParams(location.search).get('cid')?.trim() || null
    : null;
  const { user, status, activateLogin, logout } = useAuth();
  const { requestLogin } = useAuthChallenge();
  const { resolvedThemeMode, themePackageId, customThemeColor } = useAppSitePreferences();
  const { profile: branding } = useBranding();
  const [logoutConfirmOpen, setLogoutConfirmOpen] = useState(false);
  const [feedbackOpen, setFeedbackOpen] = useState(false);
  const [openDropdown, setOpenDropdown] = useState<HeaderDropdownKey | null>(null);
  const [mobileNavOpen, setMobileNavOpen] = useState(false);
  const [sandboxMenuOpen, setSandboxMenuOpen] = useState(false);
  const [sandboxMenuTriggerTop, setSandboxMenuTriggerTop] = useState<number | null>(null);
  const [sandboxMenuTriggerDragging, setSandboxMenuTriggerDragging] = useState(false);
  const [sidebarCollapsed, setSidebarCollapsed] = useState(
    () => Boolean(collaborationId) || readStoredSidebarCollapsed()
  );
  const sandboxControlGroupRef = useRef<HTMLDivElement>(null);
  const sandboxMenuButtonRef = useRef<HTMLAnchorElement | HTMLButtonElement>(null);
  const sandboxMenuVerticalRatioRef = useRef<number | null>(null);
  const sandboxMenuDragStateRef = useRef<SandboxMenuDragState | null>(null);
  const suppressNextSandboxMenuOpenRef = useRef(false);
  const sandboxMenuSuppressResetTimerRef = useRef<number | null>(null);
  if (sandboxMenuVerticalRatioRef.current === null) {
    sandboxMenuVerticalRatioRef.current = readStoredSandboxMenuRatio();
  }

  const isSandboxWorkspace = isSandboxWorkspacePath(location.pathname);
  const isDeckHome = isDeckHomePath(location.pathname);
  const isAuthoringWorkspace = isMarketAuthoringPath(location.pathname);
  const isFocusedSurface = isMarketFocusedSurfacePath(location.pathname);
  const isOsDesktop = isDesktopHome(location);
  const isSessionSurface =
    location.pathname === '/session' || location.pathname.startsWith('/session/');
  const showAppNav =
    !windowContext?.navigationProvided &&
    !isSandboxWorkspace &&
    !isFocusedSurface &&
    !isOsDesktop &&
    (!embedded || isDeckHome || location.pathname === '/settings');

  useLayoutEffect(() => {
    // Each collaboration starts with an icon rail; manual expansion remains available.
    // Automatic folding does not replace the saved preference for other pages.
    setSidebarCollapsed(Boolean(collaborationId) || readStoredSidebarCollapsed());
  }, [collaborationId]);

  useEffect(() => {
    setSandboxMenuOpen(false);
    setMobileNavOpen(false);
    setOpenDropdown(null);
  }, [location.pathname]);

  useEffect(() => {
    if (!mobileNavOpen) return undefined;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') setMobileNavOpen(false);
    };
    window.addEventListener('keydown', onKeyDown);
    const active = document.activeElement;
    if (
      active instanceof HTMLElement &&
      !active.closest('#app-app-sidebar') &&
      !active.closest('.app-header-brand-menu')
    ) {
      active.blur();
    }
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [mobileNavOpen]);

  useEffect(() => {
    if (!isSandboxWorkspace) return undefined;

    const syncSandboxMenuTriggerTop = () => {
      const controlHeight =
        sandboxControlGroupRef.current?.getBoundingClientRect().height ||
        sandboxMenuControlFallbackHeight;
      const bounds = sandboxMenuVerticalBounds(window.innerHeight, controlHeight);
      setSandboxMenuTriggerTop(
        sandboxMenuTopFromRatio(
          sandboxMenuVerticalRatioRef.current ?? sandboxMenuDefaultVerticalRatio,
          bounds
        )
      );
    };

    syncSandboxMenuTriggerTop();
    window.addEventListener('resize', syncSandboxMenuTriggerTop);
    return () => {
      window.removeEventListener('resize', syncSandboxMenuTriggerTop);
      if (sandboxMenuSuppressResetTimerRef.current !== null) {
        window.clearTimeout(sandboxMenuSuppressResetTimerRef.current);
        sandboxMenuSuppressResetTimerRef.current = null;
      }
    };
  }, [isSandboxWorkspace]);

  const isWorkspaceHome =
    isDeckHome ||
    isSandboxWorkspace ||
    isAuthoringWorkspace ||
    location.pathname.startsWith('/agent');
  const userName = user?.name ?? interfaceCopy('成员');
  const headerNavItems = headerNavCatalog;
  const activeNavKey = computeHeaderNavKey(location.pathname);
  const accountMenuOpen =
    user?.productSurface === 'web' && !readHostBridge() && openDropdown === 'account';
  const availableContexts = useMemo(() => {
    if (!accountMenuOpen) return [];
    const seen = new Set<string>();
    return readLoginContexts().filter((candidate) => {
      if (
        candidate.surface !== 'app' ||
        !candidate.tenantId ||
        candidate.tenantId === user?.tenantId ||
        seen.has(candidate.tenantId)
      )
        return false;
      seen.add(candidate.tenantId);
      return true;
    });
  }, [accountMenuOpen, user?.tenantId]);

  const handleLogout = () => {
    setLogoutConfirmOpen(false);
    logout();
    navigate('/', { replace: true });
  };

  function currentSandboxMenuBounds(): SandboxMenuVerticalBounds {
    const controlHeight =
      sandboxControlGroupRef.current?.getBoundingClientRect().height ||
      sandboxMenuControlFallbackHeight;
    return sandboxMenuVerticalBounds(window.innerHeight, controlHeight);
  }

  function updateSandboxMenuTriggerPosition(
    requestedTop: number,
    bounds: SandboxMenuVerticalBounds,
    persist: boolean
  ) {
    const ratio = sandboxMenuRatioFromTop(requestedTop, bounds);
    sandboxMenuVerticalRatioRef.current = ratio;
    setSandboxMenuTriggerTop(sandboxMenuTopFromRatio(ratio, bounds));
    if (persist) persistSandboxMenuRatio(ratio);
  }

  function handleSandboxMenuPointerDown(event: ReactPointerEvent<HTMLElement>) {
    if (event.button !== 0 || sandboxMenuOpen) return;
    const bounds = currentSandboxMenuBounds();
    sandboxMenuDragStateRef.current = {
      pointerId: event.pointerId,
      startClientY: event.clientY,
      startTop:
        sandboxMenuTriggerTop ??
        sandboxMenuTopFromRatio(
          sandboxMenuVerticalRatioRef.current ?? sandboxMenuDefaultVerticalRatio,
          bounds
        ),
      moved: false
    };
    event.currentTarget.setPointerCapture?.(event.pointerId);
  }

  function handleSandboxMenuPointerMove(event: ReactPointerEvent<HTMLElement>) {
    const drag = sandboxMenuDragStateRef.current;
    if (!drag || event.pointerId !== drag.pointerId) return;
    const deltaY = event.clientY - drag.startClientY;
    if (!drag.moved && Math.abs(deltaY) < sandboxMenuDragThreshold) return;

    if (!drag.moved) {
      drag.moved = true;
      setOpenDropdown(null);
    }
    setSandboxMenuTriggerDragging(true);
    updateSandboxMenuTriggerPosition(drag.startTop + deltaY, currentSandboxMenuBounds(), false);
    event.preventDefault();
  }

  function finishSandboxMenuPointer(event: ReactPointerEvent<HTMLElement>) {
    const drag = sandboxMenuDragStateRef.current;
    if (!drag || event.pointerId !== drag.pointerId) return;

    if (drag.moved) {
      persistSandboxMenuRatio(
        sandboxMenuVerticalRatioRef.current ?? sandboxMenuDefaultVerticalRatio
      );
      suppressNextSandboxMenuOpenRef.current = true;
      if (sandboxMenuSuppressResetTimerRef.current !== null) {
        window.clearTimeout(sandboxMenuSuppressResetTimerRef.current);
      }
      sandboxMenuSuppressResetTimerRef.current = window.setTimeout(() => {
        suppressNextSandboxMenuOpenRef.current = false;
        sandboxMenuSuppressResetTimerRef.current = null;
      }, 0);
      event.preventDefault();
    }

    setSandboxMenuTriggerDragging(false);
    sandboxMenuDragStateRef.current = null;
    try {
      event.currentTarget.releasePointerCapture?.(event.pointerId);
    } catch {
      // Pointer capture may already be released by the browser.
    }
  }

  function handleSandboxMenuKeyDown(event: ReactKeyboardEvent<HTMLElement>) {
    if (event.key !== 'ArrowUp' && event.key !== 'ArrowDown') return;
    event.preventDefault();

    const bounds = currentSandboxMenuBounds();
    const currentTop =
      sandboxMenuTriggerTop ??
      sandboxMenuTopFromRatio(
        sandboxMenuVerticalRatioRef.current ?? sandboxMenuDefaultVerticalRatio,
        bounds
      );
    const step = event.shiftKey ? sandboxMenuKeyboardLargeStep : sandboxMenuKeyboardStep;
    const direction = event.key === 'ArrowUp' ? -1 : 1;
    updateSandboxMenuTriggerPosition(currentTop + direction * step, bounds, true);
  }

  function openSandboxMenu() {
    if (suppressNextSandboxMenuOpenRef.current) return;
    setOpenDropdown(null);
    setSandboxMenuOpen(true);
  }

  function handleSandboxAccountOpenChange(open: boolean) {
    if (open && suppressNextSandboxMenuOpenRef.current) return;
    setOpenDropdown(open ? 'account' : null);
  }

  const handleSwitchWorkspace = (tenantId: string) => {
    setOpenDropdown(null);
    void activateLogin('app', tenantId)
      .then(() => {
        window.location.replace('/');
      })
      .catch(() => message.error(t('auth.switchAccessFailed')));
  };

  const siteStyle = useMemo(
    () =>
      createAppChromeStyle(
        resolveAppThemePalette(
          themePackageId,
          customThemeColor,
          resolvedThemeMode,
          branding.themeColor
        ),
        resolvedThemeMode
      ),
    [branding.themeColor, customThemeColor, resolvedThemeMode, themePackageId]
  );

  function renderAccountCard() {
    return (
      <AppAccountCard
        userName={userName}
        activePath={location.pathname}
        availableContexts={availableContexts}
        themeStyle={siteStyle}
        onNavigate={() => setOpenDropdown(null)}
        onFeedback={() => {
          setOpenDropdown(null);
          setFeedbackOpen(true);
        }}
        onSwitchWorkspace={handleSwitchWorkspace}
        onLogout={() => {
          setOpenDropdown(null);
          setLogoutConfirmOpen(true);
        }}
      />
    );
  }

  const headerContent = (
    <>
      <div className="app-site-header-main">
        <div className="app-brand-cluster">
          <ControlButton
            type="text"
            htmlType="button"
            className="app-brand app-header-brand-menu"
            aria-label={
              mobileNavOpen ? interfaceCopy('关闭导航菜单') : interfaceCopy('打开导航菜单')
            }
            aria-expanded={mobileNavOpen}
            aria-controls="app-app-sidebar"
            onClick={() => {
              setOpenDropdown(null);
              setMobileNavOpen((open) => !open);
            }}
          >
            <NavigationMenuIcon mirrored={mobileNavOpen} />
          </ControlButton>
        </div>
      </div>

      {isDeckHome ? null : <AppHeaderSearchSlot />}
    </>
  );

  const guestAccount = (
    <ControlButton
      htmlType="button"
      className={`app-deck-side-account app-deck-side-guest${
        sidebarCollapsed ? ' is-collapsed' : ''
      }`}
      aria-label={t('auth.unsigned')}
      onClick={() => requestLogin('manual')}
    >
      <span className="app-deck-side-guest-mark" aria-hidden="true">
        <UserRound size={16} />
      </span>
      {sidebarCollapsed ? null : (
        <span className="app-deck-side-guest-copy">
          <strong>{t('auth.unsigned')}</strong>
          <em>{t('auth.signIn')}</em>
        </span>
      )}
    </ControlButton>
  );

  const signedAccount = (
    <Popover
      trigger={['click']}
      placement="rightBottom"
      open={openDropdown === 'account'}
      classNames={{ root: 'app-account-popover-overlay app-deck-account-popover-overlay' }}
      zIndex={1400}
      destroyOnHidden
      content={renderAccountCard()}
      onOpenChange={(open) => setOpenDropdown(open ? 'account' : null)}
    >
      <Button
        className="app-deck-side-account"
        type="text"
        aria-label={interfaceCopy('{{v0}}，账户菜单', { v0: userName })}
        aria-expanded={openDropdown === 'account'}
      >
        <NameAvatar
          backgroundColor="var(--app-primary)"
          className="app-deck-side-avatar"
          color="var(--app-surface)"
          fullText={userName}
          size={32}
        />
        {sidebarCollapsed ? null : <span className="app-deck-side-account-name">{userName}</span>}
      </Button>
    </Popover>
  );

  const sidebarAccount = isLocalOwner(user) ? (
    <WorkspaceAccountMenu />
  ) : status === 'authenticated' && user ? (
    signedAccount
  ) : status === 'loading' ? (
    <div className="app-deck-side-account app-deck-side-guest is-loading" aria-hidden />
  ) : (
    guestAccount
  );

  if (user?.passwordChangeRequired) {
    return <Navigate to={LOGIN_CONTINUE_PATH} replace />;
  }

  return (
    <AppHeaderSearchProvider>
      <DockProviders>
        <AppFrameProvider>
          <Layout
            className={`app-site-shell app-header-shell bg-transparent${
              isWorkspaceHome ? ' app-site-shell-workspace' : ''
            }${
              isAuthoringWorkspace ? ' app-site-shell-authoring-workspace' : ''
            }${isSandboxWorkspace ? ' app-site-shell-sandbox-workspace' : ''}${
              isDeckHome ? ' app-site-shell-deck-home' : ''
            }${isFocusedSurface ? ' app-site-shell-focused-surface' : ''}${
              showAppNav ? ' app-site-shell-with-sidebar' : ''
            }${showAppNav && mobileNavOpen ? ' is-mobile-nav-open' : ''}${isOsDesktop ? ' app-site-shell-os-desktop' : ''}${embedded ? ' app-site-shell-in-window' : ''}`}
            style={siteStyle}
          >
            {isSandboxWorkspace && !embedded ? (
              <>
                <div
                  ref={sandboxControlGroupRef}
                  role="group"
                  aria-label={interfaceCopy('沙箱工作区控制')}
                  className={`app-sandbox-control-group${
                    sandboxMenuOpen ? ' app-sandbox-control-group-open' : ''
                  }${sandboxMenuTriggerDragging ? ' app-sandbox-control-group-dragging' : ''}`}
                  style={
                    sandboxMenuTriggerTop === null ? undefined : { top: sandboxMenuTriggerTop }
                  }
                  aria-hidden={sandboxMenuOpen}
                  onPointerDown={handleSandboxMenuPointerDown}
                  onPointerMove={handleSandboxMenuPointerMove}
                  onPointerUp={finishSandboxMenuPointer}
                  onPointerCancel={finishSandboxMenuPointer}
                >
                  <Tooltip title={interfaceCopy('平台菜单（可上下拖动）')}>
                    <Button
                      ref={sandboxMenuButtonRef}
                      className="app-sandbox-control-menu"
                      type="text"
                      aria-label={interfaceCopy('打开平台菜单')}
                      aria-expanded={sandboxMenuOpen}
                      aria-controls="app-sandbox-menu-sidebar"
                      tabIndex={sandboxMenuOpen ? -1 : 0}
                      icon={<Menu size={20} />}
                      onKeyDown={handleSandboxMenuKeyDown}
                      onClick={openSandboxMenu}
                    />
                  </Tooltip>
                  {isLocalOwner(user) ? (
                    <WorkspaceAccountMenu />
                  ) : status === 'authenticated' && user ? (
                    <Popover
                      trigger={['click']}
                      placement="leftTop"
                      align={{ offset: [-48, 0] }}
                      open={openDropdown === 'account'}
                      classNames={{
                        root: 'app-account-popover-overlay app-sandbox-account-popover-overlay'
                      }}
                      zIndex={1400}
                      destroyOnHidden
                      content={renderAccountCard()}
                      onOpenChange={handleSandboxAccountOpenChange}
                    >
                      <Button
                        className="app-sandbox-control-account"
                        type="text"
                        aria-label={interfaceCopy('{{v0}}，账户菜单', { v0: userName })}
                        aria-expanded={openDropdown === 'account'}
                        tabIndex={sandboxMenuOpen ? -1 : 0}
                        onKeyDown={handleSandboxMenuKeyDown}
                      >
                        <NameAvatar
                          backgroundColor="var(--app-primary)"
                          className="app-sandbox-control-avatar"
                          color="var(--app-surface)"
                          fullText={userName}
                          size={30}
                        />
                      </Button>
                    </Popover>
                  ) : (
                    <ControlButton
                      htmlType="button"
                      className="app-sandbox-control-account app-deck-side-guest is-collapsed"
                      aria-label={t('auth.unsigned')}
                      tabIndex={sandboxMenuOpen ? -1 : 0}
                      onClick={() => requestLogin('manual')}
                      onKeyDown={handleSandboxMenuKeyDown}
                    >
                      <span className="app-deck-side-guest-mark" aria-hidden="true">
                        <UserRound size={16} />
                      </span>
                    </ControlButton>
                  )}
                </div>
                <Drawer
                  title={interfaceCopy('平台菜单')}
                  placement="right"
                  overlaySize="navigation"
                  open={sandboxMenuOpen}
                  mask={false}
                  rootClassName="app-sandbox-header-drawer"
                  onClose={() => setSandboxMenuOpen(false)}
                  afterOpenChange={(open) => {
                    if (!open) sandboxMenuButtonRef.current?.focus();
                  }}
                >
                  <nav
                    id="app-sandbox-menu-sidebar"
                    className="app-sandbox-menu-sidebar"
                    aria-label={interfaceCopy('平台菜单')}
                  >
                    {headerNavItems.map((item) => (
                      <HeaderNavLink
                        key={item.key}
                        item={item}
                        active={activeNavKey === item.key}
                        onNavigate={() => setSandboxMenuOpen(false)}
                      />
                    ))}
                  </nav>
                </Drawer>
              </>
            ) : showAppNav ? (
              <header
                className={`app-site-header app-header-topbar${
                  isDeckHome ? ' app-header-topbar-deck-home' : ''
                }`}
              >
                {headerContent}
              </header>
            ) : null}

            <div
              className={`app-site-body${isWorkspaceHome ? ' app-site-body-workspace' : ''}${
                isDeckHome ? ' app-site-body-deck-home' : ''
              }${showAppNav ? ' app-site-body-with-sidebar' : ''}`}
            >
              {showAppNav ? (
                <>
                  {mobileNavOpen ? (
                    <ControlButton
                      htmlType="button"
                      className="app-mobile-nav-dismiss"
                      aria-label={interfaceCopy('关闭侧栏')}
                      onClick={() => setMobileNavOpen(false)}
                    />
                  ) : null}
                  <AppSidebar
                    embedded={embedded}
                    collapsed={mobileNavOpen ? false : sidebarCollapsed}
                    mobileOpen={mobileNavOpen}
                    account={sidebarAccount}
                    onNavigate={() => setMobileNavOpen(false)}
                    onToggle={() => {
                      setSidebarCollapsed((current) => {
                        const next = !current;
                        try {
                          window.localStorage.setItem(
                            appSidebarCollapsedStorageKey,
                            next ? '1' : '0'
                          );
                        } catch {
                          // Ignore persistence failures; the current session still toggles.
                        }
                        return next;
                      });
                    }}
                  />
                </>
              ) : null}
              <Content
                className={
                  isWorkspaceHome || isSessionSurface
                    ? 'app-site-content app-site-content-workspace'
                    : 'app-site-content w-full'
                }
                inert={mobileNavOpen ? true : undefined}
                aria-hidden={mobileNavOpen}
              >
                <PageErrorBoundary
                  pageLabel={interfaceCopy('当前页面')}
                  resetKey={location.key}
                  collectLoadFailures={!embedded || !isSessionSurface}
                >
                  <Outlet />
                </PageErrorBoundary>
              </Content>
            </div>
            {docks.map(({ owner, value: { Dock } }) => (
              <Dock
                key={owner}
                hidden={
                  windowContext?.navigationProvided ||
                  isOsDesktop ||
                  isWorkspaceHome ||
                  isSessionSurface ||
                  !user
                }
              />
            ))}
            <PlatformFeedback variant="host" open={feedbackOpen} onOpenChange={setFeedbackOpen} />
            <Modal
              title={appSiteConfig.header.signOut}
              open={logoutConfirmOpen}
              okText={interfaceCopy('退出')}
              okType="danger"
              cancelText={interfaceCopy('取消')}
              onOk={handleLogout}
              onCancel={() => setLogoutConfirmOpen(false)}
            >
              {interfaceCopy('确定退出当前账号吗？')}
            </Modal>
          </Layout>
        </AppFrameProvider>
      </DockProviders>
    </AppHeaderSearchProvider>
  );
}

interface AppHeaderNavLinkProps {
  item: AppHeaderNavItem;
  active: boolean;
  onNavigate?: () => void;
  variant?: 'desktop' | 'mobile';
}

function HeaderNavLink({ item, active, onNavigate, variant = 'desktop' }: AppHeaderNavLinkProps) {
  useInterfaceLanguage();
  const Icon = item.icon;
  const isMobile = variant === 'mobile';
  const content = (
    <>
      <Icon size={isMobile ? 18 : 15} aria-hidden="true" />
      <span>{item.label}</span>
      {item.badge && (
        <span className={`app-site-nav-badge app-site-nav-badge-${item.badgeTone ?? 'default'}`}>
          {item.badge}
        </span>
      )}
    </>
  );
  const className = isMobile
    ? `app-mobile-nav-item${active ? ' app-mobile-nav-item-active' : ''}`
    : `app-site-nav-link${active ? ' app-site-nav-link-active' : ''}`;
  const link = item.external ? (
    <a href={item.to} aria-label={item.label} className={className} onClick={onNavigate}>
      {content}
    </a>
  ) : (
    <NavLink to={item.to} aria-label={item.label} className={className} onClick={onNavigate}>
      {content}
    </NavLink>
  );

  if (isMobile) return link;

  return <Tooltip title={item.description}>{link}</Tooltip>;
}

function computeHeaderNavKey(pathname: string) {
  if (pathname === '/' || pathname === '') return '';
  if (pathname.startsWith('/workspace')) return 'market';
  const exactMatch = headerNavCatalog.find((item) => pathname === item.to);
  if (exactMatch) return exactMatch.key;
  return (
    headerNavCatalog.find((item) => item.to !== '/' && pathname.startsWith(`${item.to}/`))?.key ??
    ''
  );
}
