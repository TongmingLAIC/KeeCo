import { ManagementShellButton as Button } from '@keeco/components/advanced/ManagementShellButton';
import { useContext, useLayoutEffect, useRef, useState } from 'react';
import { useLocation, useNavigate, useNavigationType } from 'react-router-dom';
import { Dropdown } from '@keeco/components/basic';
import {
  ArrowLeft,
  ArrowRight,
  ChevronDown,
  Columns2,
  MoreHorizontal,
  PanelTop,
  Square,
  X
} from 'lucide-react';
import {
  EditorTab,
  EditorTabHeader,
  EditorTabList
} from '@keeco/components/advanced/EditorTabStrip';

import { ManagementDraftContext } from '@keeco/shared/auth/managementDrafts';
import type { AdminNavigationItemDefinition } from '../navigation';
import { canonicalAdminPathname } from '@keeco/shared/menu/consoleRoutes';

function managementTabPath(pathname: string) {
  return canonicalAdminPathname(pathname.replace(/\/+$/, '') || '/');
}

export function managementTabKey(activeKey: string, detail: string | undefined, pathname: string) {
  return JSON.stringify([activeKey, detail ?? managementTabPath(pathname)]);
}

interface PageTab {
  key: string;
  menuKey: string;
  href: string;
  detail?: string;
}

/** 首页常驻标签：永远排在第一位，且不可关闭。 */
function pinnedHomeTab(homeHref: string): PageTab {
  const homePath = homeHref.split(/[?#]/)[0];
  return {
    key: managementTabKey('overview', undefined, homePath),
    menuKey: 'overview',
    href: homeHref
  };
}

export function AdminPageTabs({
  activeKey,
  labels,
  items,
  detail,
  onListLocationsChange,
  onClosed,
  compact = false,
  homeHref = '/'
}: {
  activeKey: string;
  labels: Map<string, string>;
  items?: AdminNavigationItemDefinition[];
  detail?: string;
  onListLocationsChange?: (locations: ReadonlyMap<string, string>) => void;
  compact?: boolean;
  homeHref?: string;
  onClosed?: (keys: ReadonlySet<string>) => void;
}) {
  const location = useLocation();
  const navigate = useNavigate();
  const list = useRef<HTMLDivElement>(null);
  const actions = useRef<HTMLButtonElement>(null);
  const restoreFocus = useRef(false);
  const href = location.pathname + location.search + location.hash;
  const home = pinnedHomeTab(homeHref);
  const homePath = home.href.split(/[?#]/)[0];
  // A home page without a detail title is always the pinned home tab, whatever
  // active key the surrounding shell resolved for it (the platform console falls
  // back to its first menu item on the landing page).
  const atHome = !detail && managementTabPath(location.pathname) === managementTabPath(homePath);
  const fallsBackToHome = !atHome && !detail && activeKey === home.menuKey;
  const key = atHome ? home.key : managementTabKey(activeKey, detail, location.pathname);
  const drafts = useContext(ManagementDraftContext);
  const [tabs, setTabs] = useState<PageTab[]>([]);
  useLayoutEffect(() => {
    onListLocationsChange?.(
      new Map(tabs.filter((tab) => !tab.detail).map((tab) => [tab.menuKey, tab.href]))
    );
  }, [tabs, onListLocationsChange]);
  const navigationType = useNavigationType();
  const lastKey = useRef<string | undefined>(undefined);
  const closed = useRef(onClosed);
  closed.current = onClosed;
  useLayoutEffect(() => {
    if (fallsBackToHome) return;
    // A redirect replaces the page it left, so that page's tab does not stay behind.
    const left = lastKey.current;
    lastKey.current = key;
    const replaced =
      navigationType === 'REPLACE' && left && left !== key && left !== home.key ? left : undefined;
    if (replaced) closed.current?.(new Set([replaced]));
    setTabs((previous) => {
      const tab = {
        key,
        menuKey: atHome ? home.menuKey : activeKey,
        href,
        detail: atHome ? undefined : detail
      };
      const existing = previous.find((item) => item.key === key);
      if (!existing)
        return replaced && previous.some((item) => item.key === replaced)
          ? previous.map((item) => (item.key === replaced ? tab : item))
          : [...previous, tab];
      const kept = replaced ? previous.filter((item) => item.key !== replaced) : previous;
      if (existing.href === href && existing.menuKey === tab.menuKey) return kept;
      return kept.map((item) => (item.key === key ? tab : item));
    });
  }, [
    key,
    activeKey,
    atHome,
    fallsBackToHome,
    home.menuKey,
    home.key,
    href,
    detail,
    navigationType
  ]);
  // The pinned home tab always leads; other pages follow in visit order. A home
  // visit registers under the home key, so it never duplicates the pinned tab.
  const visible = [
    { ...home, href: tabs.find((tab) => tab.key === home.key)?.href ?? home.href },
    ...tabs.filter((tab) => tab.key !== home.key && labels.has(tab.menuKey))
  ];
  useLayoutEffect(() => {
    const strip = list.current;
    const selected = strip?.querySelector<HTMLButtonElement>('[aria-selected="true"]');
    if (!strip || !selected) return;
    const tab = selected.closest('[data-active="true"]') ?? selected;
    const reveal = () => tab.scrollIntoView?.({ block: 'nearest', inline: 'nearest' });
    reveal();
    if (restoreFocus.current) {
      restoreFocus.current = false;
      selected.focus({ preventScroll: true });
    }
    if (typeof ResizeObserver === 'undefined') return;
    const resize = new ResizeObserver(reveal);
    resize.observe(strip);
    resize.observe(tab);
    return () => resize.disconnect();
  }, [key, tabs]);
  const currentIndex = visible.findIndex((tab) => tab.key === key);
  async function closeTabs(targets: PageTab[]) {
    const removed = new Set(targets.filter((tab) => tab.key !== home.key).map((tab) => tab.key));
    if (!removed.size) return;
    const origin = document.activeElement;
    if (drafts && !(await drafts.confirm('close', removed))) {
      const trigger =
        origin instanceof HTMLElement && list.current?.contains(origin) ? origin : actions.current;
      trigger?.focus({ preventScroll: true });
      return;
    }
    drafts?.forget(removed);
    restoreFocus.current = true;
    if (removed.has(key)) {
      const destination = visible
        .slice(0, currentIndex)
        .reverse()
        .find((tab) => !removed.has(tab.key))?.href;
      if (destination) {
        if (drafts) drafts.navigate(() => navigate(destination));
        else navigate(destination);
      }
    }
    onClosed?.(removed);
    setTabs((previous) => previous.filter((tab) => !removed.has(tab.key)));
  }
  const homeTitle = labels.get('overview') ?? '首页';
  return (
    <EditorTabHeader
      role="presentation"
      className="admin-page-tabs"
      variant={items ? 'pill' : 'card'}
    >
      <EditorTabList ref={list} aria-label="已打开的管理页面">
        {visible.map((tab, index) => {
          const Icon = items?.find((item) => item.key === tab.menuKey)?.icon;
          return (
            <EditorTab
              key={tab.key}
              icon={Icon && <Icon size={17} />}
              selected={tab.key === key}
              title={tab.key === home.key ? homeTitle : (tab.detail ?? labels.get(tab.menuKey)!)}
              tabProps={{
                tabIndex: tab.key === key ? 0 : -1,
                onClick: () => navigate(tab.href),
                onKeyDown: (event) => {
                  const next =
                    event.key === 'Home'
                      ? 0
                      : event.key === 'End'
                        ? visible.length - 1
                        : event.key === 'ArrowRight'
                          ? (index + 1) % visible.length
                          : event.key === 'ArrowLeft'
                            ? (index + visible.length - 1) % visible.length
                            : undefined;
                  if (event.key === 'Delete' && tab.key !== home.key) {
                    event.preventDefault();
                    closeTabs([tab]);
                    return;
                  }
                  if (next === undefined) return;
                  event.preventDefault();
                  list.current?.querySelectorAll<HTMLButtonElement>('[role="tab"]')[next]?.focus();
                  navigate(visible[next]!.href);
                }
              }}
              onClose={tab.key !== home.key ? () => closeTabs([tab]) : undefined}
            />
          );
        })}
      </EditorTabList>
      <Dropdown
        placement="bottomRight"
        trigger={['click']}
        menu={{
          items: [
            {
              key: 'current',
              icon: items && <X size={16} aria-hidden />,
              label: '关闭当前',
              disabled: currentIndex < 0 || visible[currentIndex]!.key === home.key,
              onClick: () => closeTabs(visible.filter((tab) => tab.key === key))
            },
            {
              key: 'others',
              icon: items && <Columns2 size={16} aria-hidden />,
              label: '关闭其他',
              disabled: !visible.some((tab) => tab.key !== key && tab.key !== home.key),
              onClick: () => closeTabs(visible.filter((tab) => tab.key !== key))
            },
            {
              key: 'left',
              icon: items && <ArrowLeft size={16} aria-hidden />,
              label: '关闭左侧',
              disabled: !visible.slice(0, currentIndex).some((tab) => tab.key !== home.key),
              onClick: () => closeTabs(visible.slice(0, currentIndex))
            },
            {
              key: 'right',
              icon: items && <ArrowRight size={16} aria-hidden />,
              label: '关闭右侧',
              disabled: currentIndex < 0 || currentIndex >= visible.length - 1,
              onClick: () => closeTabs(visible.slice(currentIndex + 1))
            },
            { type: 'divider' },
            {
              key: 'all',
              icon: items && <Square size={16} aria-hidden />,
              label: '关闭全部',
              disabled: visible.length <= 1,
              onClick: () => closeTabs(visible)
            }
          ]
        }}
      >
        <Button
          ref={actions}
          htmlType="button"
          className="admin-page-tab-actions"
          aria-label="标签页操作"
          title={compact || items ? '标签页操作' : undefined}
          icon={
            compact ? (
              <MoreHorizontal size={18} aria-hidden />
            ) : (
              <ChevronDown size={14} aria-hidden />
            )
          }
          iconPlacement="end"
        >
          {compact ? null : items ? (
            <span className="enterprise-tabs-menu">
              <PanelTop size={17} aria-hidden />
              <span>标签页操作</span>
            </span>
          ) : (
            '标签页操作'
          )}
        </Button>
      </Dropdown>
    </EditorTabHeader>
  );
}
