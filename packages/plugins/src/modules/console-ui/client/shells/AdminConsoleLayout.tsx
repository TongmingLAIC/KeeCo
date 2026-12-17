import { interfaceCopy } from '@keeco/shared/interfaceCopy';
import { StatusNotice } from '@keeco/components/basic/StatusNotice';
import { ManagementShellButton as Button } from '@keeco/components/advanced/ManagementShellButton';
import { useMemo, useEffect, useRef, useState, type ReactNode } from 'react';
import { Link, useLocation, useNavigate } from 'react-router-dom';
import { useTranslation } from 'react-i18next';
import { PageErrorBoundary } from '@keeco/components/basic';
import { PageActionsHost } from '@keeco/components/advanced/PageSkeletons';
import { UnifiedSearchInput } from '@keeco/components/basic/UnifiedSearchInput';
import { CornerUpLeft, PanelLeftClose, PanelLeftOpen } from 'lucide-react';
import { useMobileForm } from '@keeco/shared/hooks/useMobileForm';
import { buildAdminDocsHref } from '../docsNavigation';
import { rebaseAdminHref } from '@keeco/shared/menu/consoleRoutes';
import {
  adminNavigationGroups,
  searchAdminPages,
  type AdminNavigationGroupKey,
  type AdminNavigationItemDefinition
} from '../navigation';
import type { AdminBreadcrumbItem } from './AdminConsoleHeader';
import {
  AdminConsoleMenu,
  getAdminMenuLayout,
  platformMenuLabel,
  findAdminMenuItem
} from './AdminConsoleMenu';
import { AdminConsoleHeader } from './AdminConsoleHeader';
import { SidebarAccountMenu, type SidebarAccountMenuProps } from './SidebarAccountMenu';
import { AdminPageTabs, managementTabKey } from './AdminPageTabs';
import { ManagementTabContext } from '@keeco/shared/auth/managementDrafts';
import { ManagementDraftBoundary } from './ManagementDraftBoundary';
import { useManagementTabScroll } from './useManagementTabScroll';
import { EnterprisePageSearch } from './EnterprisePageSearch';

export interface AdminConsoleLayoutProps {
  surface: 'admin' | 'platform';
  activeKey: string;
  items: AdminNavigationItemDefinition[];
  rootLabel: string;
  ariaLabel: string;
  pageLabel: string;
  detailTitle?: string;
  localView?: { label: string; parentHref: string };
  excludedGroups?: AdminNavigationGroupKey[];
  account: SidebarAccountMenuProps;
  children: ReactNode;
}

export function AdminConsoleLayout(props: AdminConsoleLayoutProps) {
  const location = useLocation();
  const scope = JSON.stringify([
    props.surface,
    props.account.user?.accountId,
    new URLSearchParams(location.search).get('tid') ?? props.account.user?.tenantId
  ]);
  return (
    <ManagementDraftBoundary
      enterprise={props.surface === 'admin'}
      key={scope}
      currentKey={managementTabKey(props.activeKey, props.detailTitle, location.pathname)}
    >
      <ScopedAdminConsoleLayout {...props} />
    </ManagementDraftBoundary>
  );
}

function ScopedAdminConsoleLayout({
  surface,
  activeKey,
  items,
  rootLabel,
  ariaLabel,
  pageLabel,
  detailTitle,
  localView,
  excludedGroups = [],
  account,
  children
}: AdminConsoleLayoutProps) {
  const { t } = useTranslation();
  const location = useLocation();
  const navigate = useNavigate();
  const compact = useMobileForm();
  const enterprise = surface === 'admin';
  const quickAccess = !compact;
  const [collapsed, setCollapsed] = useState(false);
  const [drawerOpen, setDrawerOpen] = useState(false);
  const [search, setSearch] = useState('');
  const [listLocations, setListLocations] = useState<ReadonlyMap<string, string>>(new Map());
  const navigationRef = useRef<HTMLButtonElement>(null);
  const compactNavOpen = compact && drawerOpen;
  const searchRef = useRef<HTMLInputElement>(null);
  const collapseRef = useRef<HTMLButtonElement>(null);
  const focusCollapse = useRef(false);
  const [focusRequest, setFocusRequest] = useState(0);
  const visible = items.filter((item) => !excludedGroups.includes(item.group));
  const layout = getAdminMenuLayout(visible, t);
  const labels = new Map(
    visible.map((item) => {
      const text = t(item.i18nKey);
      const label =
        findAdminMenuItem(layout, item.key)?.label ??
        (text === item.i18nKey ? item.fallbackLabel : text);
      return [
        item.key,
        enterprise || item.key === 'overview' ? label : platformMenuLabel(item.key, label)
      ];
    })
  );
  const term = quickAccess ? '' : search.trim().toLowerCase();
  const groups = new Map(
    adminNavigationGroups.map((group) => [
      group.key,
      t(group.i18nKey, { defaultValue: group.label })
    ])
  );
  const matches = searchAdminPages(visible, labels, groups, term);
  const active = visible.find((item) => item.key === activeKey);
  const menuMatches = matches.map((item) => {
    const saved = listLocations.get(item.key);
    const target = rebaseAdminHref(item.to, location.pathname);
    return saved && saved.split(/[?#]/, 1)[0] === target.split(/[?#]/, 1)[0]
      ? { ...item, to: saved }
      : item;
  });
  const docsHref = active
    ? buildAdminDocsHref(active)
    : surface === 'platform'
      ? '/docs/platform/'
      : '/docs/admin/';
  const title = localView?.label ?? detailTitle ?? labels.get(activeKey) ?? pageLabel;
  useEffect(() => {
    if (quickAccess) return;
    const focusNavigation = (e: KeyboardEvent) => {
      if (!(e.ctrlKey || e.metaKey) || e.key.toLowerCase() !== 'k') return;
      e.preventDefault();
      setDrawerOpen(true);
      setFocusRequest((n) => n + 1);
    };
    window.addEventListener('keydown', focusNavigation);
    return () => window.removeEventListener('keydown', focusNavigation);
  }, [quickAccess]);
  useEffect(() => {
    if (focusRequest) searchRef.current?.focus();
  }, [focusRequest]);
  useEffect(() => {
    if (!focusCollapse.current) return;
    focusCollapse.current = false;
    collapseRef.current?.focus();
  }, [collapsed]);
  useEffect(() => {
    if (compactNavOpen) searchRef.current?.focus();
    if (!compact) setDrawerOpen(false);
  }, [compact, compactNavOpen]);
  function closeCompactNavigation() {
    setDrawerOpen(false);
    navigationRef.current?.focus();
  }
  function finishNavigation() {
    setSearch('');
    if (compactNavOpen) closeCompactNavigation();
  }
  const shortcutLabel =
    typeof navigator !== 'undefined' && /Mac|iPhone|iPad|iPod/.test(navigator.platform)
      ? '⌘K'
      : 'Ctrl K';
  function toggleCollapsed() {
    focusCollapse.current = true;
    setCollapsed((value) => !value);
  }
  const homeItem = visible.find((item) => item.key === 'overview');
  const homeLabel = labels.get('overview') ?? '首页';
  const homeHref = rebaseAdminHref(homeItem?.to ?? overviewFallback(surface), location.pathname);
  const currentLabel = labels.get(activeKey) ?? pageLabel;
  const breadcrumbs: AdminBreadcrumbItem[] = buildBreadcrumbs({
    homeLabel,
    homeHref,
    currentLabel,
    currentHref:
      localView?.parentHref ?? (active ? rebaseAdminHref(active.to, location.pathname) : undefined),
    detail: localView?.label ?? detailTitle,
    atHome: !active || active.key === 'overview'
  });
  const tabKey = managementTabKey(activeKey, detailTitle, location.pathname);
  const tab = useMemo(
    () => ({ key: tabKey, label: detailTitle ?? currentLabel }),
    [tabKey, detailTitle, currentLabel]
  );
  const scroll = useManagementTabScroll(tabKey, location.pathname);
  const tabs = (
    <AdminPageTabs
      onClosed={(keys) => scroll.forget(keys)}
      onListLocationsChange={setListLocations}
      activeKey={activeKey}
      labels={labels}
      items={visible}
      detail={detailTitle}
      compact={compact}
      homeHref={homeHref}
    />
  );
  const navigation = (
    <nav className="console-navigation" aria-label={ariaLabel}>
      {!quickAccess && (
        <div className="console-navigation-search">
          <UnifiedSearchInput
            presentation="navigation"
            value={search}
            onChange={setSearch}
            allowClear
            inputRef={searchRef}
            aria-label={interfaceCopy('搜索管理页面')}
            placeholder={interfaceCopy('搜索管理页面')}
            onPressEnter={(event) => {
              if (term && menuMatches[0]) {
                event.preventDefault();
                navigate(rebaseAdminHref(menuMatches[0].to, location.pathname));
                finishNavigation();
              }
            }}
            onKeyDown={(e) => {
              if (e.key === 'Escape' && search) {
                e.stopPropagation();
                setSearch('');
              }
            }}
          />
          {!term && (
            <kbd className="console-search-kbd" aria-hidden>
              {shortcutLabel}
            </kbd>
          )}
        </div>
      )}
      <div className="console-menu-scroll">
        {matches.length ? (
          <AdminConsoleMenu
            collapsed={collapsed && !compact}
            ariaLabel={ariaLabel}
            activeKey={activeKey}
            items={menuMatches}
            grouped={!enterprise && !compact && !collapsed}
            searching={Boolean(term)}
            onNavigate={finishNavigation}
          />
        ) : (
          <StatusNotice as="p" tone="info" role="status">
            {interfaceCopy('没有匹配的管理页面')}
          </StatusNotice>
        )}
      </div>
    </nav>
  );
  return (
    <div
      className={`admin-console-shell console-frame${enterprise ? '' : ' keeco-platform-console'}`}
      onKeyDown={(event) => {
        if (
          compactNavOpen &&
          event.key === 'Escape' &&
          !event.defaultPrevented &&
          event.target instanceof Node &&
          event.currentTarget.contains(event.target)
        ) {
          event.preventDefault();
          closeCompactNavigation();
        }
      }}
      data-surface={surface}
      data-sidebar={compact ? 'hidden' : collapsed ? 'collapsed' : 'open'}
    >
      <AdminConsoleHeader
        rootLabel={rootLabel}
        surface={surface}
        compact={compact}
        collapsed={collapsed}
        navigationRef={navigationRef}
        navigationOpen={compactNavOpen}
        toggleNavigation={() => (compactNavOpen ? closeCompactNavigation() : setDrawerOpen(true))}
        breadcrumbs={breadcrumbs}
        tabs={tabs}
        search={
          quickAccess && (
            <EnterprisePageSearch
              items={menuMatches}
              labels={labels}
              groups={groups}
              shortcut={shortcutLabel}
            />
          )
        }
      />

      <aside
        className={compact ? 'console-sidebar console-compact-navigation' : 'console-sidebar'}
        data-collapsed={collapsed && !compact}
        hidden={compact && !compactNavOpen}
      >
        {navigation}
        <div className="console-sidebar-footer">
          {compact ? (
            <Button
              type="text"
              htmlType="button"
              className="console-sidebar-collapse"
              onClick={closeCompactNavigation}
            >
              <PanelLeftClose size={18} aria-hidden />
              关闭导航
            </Button>
          ) : (
            <Button
              ref={collapseRef}
              type="text"
              htmlType="button"
              className="console-sidebar-collapse"
              aria-expanded={!collapsed}
              title={collapsed ? '展开菜单' : '收起菜单'}
              aria-label={collapsed ? '展开菜单' : '收起菜单'}
              onClick={toggleCollapsed}
            >
              {collapsed ? (
                <PanelLeftOpen size={18} aria-hidden />
              ) : (
                <PanelLeftClose size={18} aria-hidden />
              )}
            </Button>
          )}
          <Link
            to="/"
            className="enterprise-return"
            title={interfaceCopy('返回工作区')}
            aria-label={interfaceCopy('返回工作区')}
          >
            <CornerUpLeft size={17} aria-hidden />
            {(compact || !collapsed) && interfaceCopy('返回工作区')}
          </Link>
          {(!compact || compactNavOpen) && (
            <SidebarAccountMenu
              {...account}
              compact={compact}
              docsHref={docsHref}
              surface={surface}
            />
          )}
        </div>
      </aside>
      <section className="console-workspace" aria-label="管理工作区" hidden={compactNavOpen}>
        <main
          ref={scroll.scroller}
          aria-label={title}
          className="console-page-scroll"
          key={location.pathname}
        >
          <div className="admin-pro-layout-content">
            <PageErrorBoundary pageLabel={title}>
              <PageActionsHost disabled={compact}>
                <ManagementTabContext.Provider value={tab}>
                  {children}
                </ManagementTabContext.Provider>
              </PageActionsHost>
            </PageErrorBoundary>
          </div>
        </main>
      </section>
    </div>
  );
}

function overviewFallback(surface: 'admin' | 'platform') {
  return surface === 'platform' ? '/center' : '/tenant';
}

function buildBreadcrumbs({
  homeLabel,
  homeHref,
  currentLabel,
  currentHref,
  detail,
  atHome
}: {
  homeLabel: string;
  homeHref: string;
  currentLabel: string;
  currentHref?: string;
  detail?: string;
  atHome: boolean;
}): AdminBreadcrumbItem[] {
  if (atHome) {
    return detail && detail !== homeLabel
      ? [{ label: homeLabel, to: homeHref }, { label: detail }]
      : [{ label: homeLabel }];
  }
  if (detail && detail !== currentLabel) {
    return [
      { label: homeLabel, to: homeHref },
      { label: currentLabel, to: currentHref },
      { label: detail }
    ];
  }
  return [{ label: homeLabel, to: homeHref }, { label: currentLabel }];
}
