import { StatusNotice } from '@keeco/components/basic/StatusNotice';
import {
  createContext,
  useContext,
  useLayoutEffect,
  useRef,
  useState,
  type ReactNode
} from 'react';
import { Link, useLocation } from 'react-router-dom';
import next from '@keeco/shared/assets/mobile/chevronRight.svg';
import { interfaceCopy, useInterfaceLanguage } from '@keeco/shared/interfaceCopy';
import { MobileChromeScope, useMobilePageChrome } from '../mobile/MobileShell';
import { MobileTopBar } from '../mobile/MobileTopBar';
import { useMobileForm } from '@keeco/shared/hooks/useMobileForm';
import { UnifiedSearchInput } from '../basic/UnifiedSearchInput';
import { PageHeader } from './PageSkeletons';
import './SettingsLayout.css';

export interface SettingsNavigationItem {
  id: string;
  label: string;
  href: string;
  onClick?: React.MouseEventHandler<HTMLAnchorElement>;
  icon: ReactNode;
  detail?: ReactNode;
  keywords?: string;
}

export interface SettingsNavigationGroup {
  label: string;
  items: SettingsNavigationItem[];
}

const SettingsLayoutContext = createContext(false);
export const useSettingsLayout = () => useContext(SettingsLayoutContext);

/** The index keeps its scroll position while a panel is pushed over it. */
const indexScroll = new Map<string, number>();

/**
 * Shared page frame for settings, including full resource-management surfaces.
 * In a compact viewport it is two levels: the group list, then one pushed panel.
 */
export function SettingsLayout({
  title,
  panelTitle,
  groups,
  activeId,
  searchLabel,
  emptyLabel,
  navigationLabel,
  sidebar,
  toolbarRef,
  workspace = false,
  hideHeading = false,
  mobile,
  children
}: {
  title: string;
  panelTitle?: string;
  groups: SettingsNavigationGroup[];
  activeId: string;
  searchLabel: string;
  emptyLabel: string;
  navigationLabel: string;
  sidebar?: { id: string; open: boolean } | undefined;
  toolbarRef: (element: HTMLDivElement | null) => void;
  workspace?: boolean;
  hideHeading?: boolean;
  /** Route-owned mobile level. Without it the layout keeps the level itself. */
  mobile?:
    | {
        level: 'index' | 'panel';
        onBack: () => void;
        backLabel?: string;
        indexHeader?: ReactNode;
        indexTitle?: ReactNode;
      }
    | undefined;
  children: ReactNode;
}) {
  useInterfaceLanguage();
  const location = useLocation();
  const compact = useMobileForm();
  const sidebarCollapsed = !compact && sidebar?.open === false;
  const [query, setQuery] = useState('');
  const [browsing, setBrowsing] = useState(false);
  const items = groups.flatMap((group) => group.items);
  const active = items.find((item) => item.id === activeId);
  const heading = panelTitle ?? active?.label ?? title;
  const keyword = query.trim().toLocaleLowerCase();
  const visible = groups
    .map((group) => ({
      ...group,
      items: group.items.filter((item) =>
        `${group.label} ${item.label} ${item.keywords ?? ''}`.toLocaleLowerCase().includes(keyword)
      )
    }))
    .filter((group) => group.items.length > 0);
  const level = !compact ? undefined : (mobile?.level ?? (browsing ? 'index' : 'panel'));
  const back =
    level === 'panel'
      ? {
          onBack: mobile?.onBack ?? (() => setBrowsing(true)),
          label: mobile?.backLabel ?? interfaceCopy('返回设置')
        }
      : undefined;
  const barTitle = level === 'index' ? (mobile?.indexTitle ?? title) : heading;
  const { hoisted, chrome } = useMobilePageChrome({ title: barTitle, back }, Boolean(level));
  const index = useRef<HTMLElement>(null);
  useLayoutEffect(() => {
    if (index.current) index.current.scrollTop = indexScroll.get(title) ?? 0;
  }, [level, title]);

  return (
    <SettingsLayoutContext.Provider value>
      <div
        className={`settings-layout${workspace ? ' settings-layout-workspace' : ''}`}
        data-mobile-level={level}
        data-section={activeId}
        data-sidebar-collapsed={sidebarCollapsed || undefined}
      >
        {chrome}
        {level && !hoisted && <MobileTopBar title={barTitle} back={back} />}
        {level === 'index' && (
          <nav
            className="settings-layout-index"
            aria-label={navigationLabel}
            ref={index}
            onScroll={(event) => indexScroll.set(title, event.currentTarget.scrollTop)}
          >
            {mobile?.indexHeader}
            {groups.map((group) => (
              <section className="settings-layout-group" key={group.label} aria-label={group.label}>
                <h2>{group.label}</h2>
                <div className="settings-layout-items">
                  {group.items.map((item) => (
                    <Link
                      key={item.id}
                      to={item.href}
                      state={location.state}
                      aria-label={item.detail ? item.label : undefined}
                      onClick={(event) => {
                        item.onClick?.(event);
                        if (!event.defaultPrevented) setBrowsing(false);
                      }}
                    >
                      <span aria-hidden="true">{item.icon}</span>
                      <span className="settings-layout-nav-label">{item.label}</span>
                      {item.detail}
                      <img src={next} alt="" />
                    </Link>
                  ))}
                </div>
              </section>
            ))}
          </nav>
        )}
        {!level && (
          <aside
            className="settings-layout-sidebar"
            id={sidebar?.id}
            hidden={sidebarCollapsed}
            aria-label={title}
          >
            <UnifiedSearchInput
              type="search"
              value={query}
              onChange={setQuery}
              aria-label={searchLabel}
              placeholder={searchLabel}
            />
            <nav aria-label={navigationLabel}>
              {visible.map((group) => (
                <section
                  className="settings-layout-group"
                  key={group.label}
                  aria-label={group.label}
                >
                  <h2>{group.label}</h2>
                  {group.items.map((item) => (
                    <Link
                      key={item.id}
                      to={item.href}
                      state={
                        mobile && location.state?.settingsReturnTo
                          ? { settingsReturnTo: location.state.settingsReturnTo }
                          : undefined
                      }
                      onClick={item.onClick}
                      aria-current={item.id === activeId ? 'page' : undefined}
                    >
                      <span aria-hidden="true">{item.icon}</span>
                      <span className="settings-layout-nav-label">{item.label}</span>
                    </Link>
                  ))}
                </section>
              ))}
              {!visible.length && (
                <StatusNotice as="p" tone="neutral" role="status">
                  {emptyLabel}
                </StatusNotice>
              )}
            </nav>
          </aside>
        )}
        {level !== 'index' && (
          <section className="settings-layout-panel" aria-label={heading}>
            <div className="settings-layout-panel-inner">
              <PageHeader
                className="settings-layout-heading"
                mobileTitle="content"
                title={!hideHeading && !level && heading}
                actions={<div className="settings-layout-toolbar" ref={toolbarRef} />}
              />
              <div className="settings-layout-content">
                <MobileChromeScope>{children}</MobileChromeScope>
              </div>
            </div>
          </section>
        )}
      </div>
    </SettingsLayoutContext.Provider>
  );
}
