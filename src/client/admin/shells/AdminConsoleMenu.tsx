import { ApplicationGlyph } from '@keeco/components/basic/ApplicationGlyph';
import { Menu } from '@keeco/components/basic';
import type { MenuProps } from '@keeco/components/basic';
import { ChevronDown, ChevronRight } from 'lucide-react';
import { useEffect, useMemo, useState, type ComponentType } from 'react';
import { useTranslation } from 'react-i18next';
import { Link, useLocation, useNavigate } from 'react-router-dom';
import { rebaseAdminHref } from '../routing';
import {
  adminNavigationGroups,
  type AdminNavigationGroupKey,
  type AdminNavigationItemDefinition
} from '../navigation';

interface AdminConsoleMenuProps {
  activeKey: string;
  ariaLabel: string;
  collapsed: boolean;
  searching?: boolean;
  onNavigate?: () => void;
  excludedGroups?: AdminNavigationGroupKey[];
  items: AdminNavigationItemDefinition[];
}

export interface DirectMenuNode {
  itemKey: string;
  label: string;
}

export interface SubMenuNode {
  key: AdminNavigationGroupKey;
  label: string;
  icon: ComponentType<{ size?: number; className?: string }>;
  children: Array<DirectMenuNode>;
}

export type MenuNode = DirectMenuNode | SubMenuNode;

export function AdminConsoleMenu({
  activeKey,
  ariaLabel,
  collapsed,
  excludedGroups = [],
  searching = false,
  onNavigate,
  items
}: AdminConsoleMenuProps) {
  const { t } = useTranslation();
  const navigate = useNavigate();
  const location = useLocation();
  const visibleItems = useMemo(
    () => items.filter((item) => !excludedGroups.includes(item.group)),
    [excludedGroups, items]
  );
  const layout = useMemo(() => getAdminMenuLayout(visibleItems, t), [visibleItems, t]);
  const activeParent = findAdminMenuParent(layout, activeKey);
  const activeParentKey = activeParent ? `group:${activeParent.key}` : undefined;
  const [openKeys, setOpenKeys] = useState<string[]>(() =>
    activeParentKey ? [activeParentKey] : []
  );

  useEffect(() => {
    if (!activeParentKey) return;
    setOpenKeys((current) =>
      current.includes(activeParentKey) ? current : [...current, activeParentKey]
    );
  }, [activeParentKey]);

  const menuItems = useMemo<MenuProps['items']>(
    () =>
      layout
        .map((node) => buildMenuNode(node, visibleItems, location.pathname, activeKey, onNavigate))
        .filter((item): item is NonNullable<typeof item> => item !== null),
    [activeKey, layout, location.pathname, onNavigate, visibleItems]
  );

  return (
    <Menu
      aria-label={ariaLabel}
      className="admin-console-menu"
      inlineCollapsed={collapsed}
      inlineIndent={12}
      expandIcon={({ isOpen }) =>
        isOpen ? (
          <ChevronDown className="keeco-console-menu-chevron" size={16} aria-hidden />
        ) : (
          <ChevronRight className="keeco-console-menu-chevron" size={16} aria-hidden />
        )
      }
      items={menuItems}
      mode="inline"
      openKeys={
        searching
          ? layout.flatMap((node) => ('children' in node ? [`group:${node.key}`] : []))
          : openKeys
      }
      selectedKeys={activeKey ? [activeKey] : []}
      onClick={({ key }) => {
        const target = visibleItems.find((item) => item.key === key);
        if (target) {
          navigate(rebaseAdminHref(target.to, location.pathname));
          onNavigate?.();
        }
      }}
      onOpenChange={(keys) => {
        if (!searching) setOpenKeys(keys);
      }}
    />
  );
}

function buildMenuNode(
  node: MenuNode,
  items: AdminNavigationItemDefinition[],
  pathname: string,
  activeKey: string,
  onNavigate?: () => void
): NonNullable<MenuProps['items']>[number] | null {
  if ('itemKey' in node) return buildDirectItem(node, items, pathname, activeKey, onNavigate);

  const children = node.children
    .map((child) => buildDirectItem(child, items, pathname, activeKey, onNavigate))
    .filter((item): item is NonNullable<typeof item> => item !== null);
  if (children.length === 0) return null;

  const Icon = node.icon;
  const open = node.children.some((child) => child.itemKey === activeKey);
  return {
    key: `group:${node.key}`,
    icon: <ApplicationGlyph icon={Icon} size={16} className={open ? 'is-current' : ''} />,
    label: <span className={open ? 'console-menu-link is-current' : undefined}>{node.label}</span>,
    popupClassName: 'admin-console-submenu-popup',
    children
  };
}

function buildDirectItem(
  node: DirectMenuNode,
  items: AdminNavigationItemDefinition[],
  pathname: string,
  activeKey: string,
  onNavigate?: () => void
): NonNullable<MenuProps['items']>[number] | null {
  const item = items.find((candidate) => candidate.key === node.itemKey);
  if (!item) return null;
  const Icon = item.icon;
  const label = node.label;
  const current = item.key === activeKey;
  return {
    key: item.key,
    icon: <ApplicationGlyph icon={Icon} size={16} className={current ? 'is-current' : ''} />,
    label: (
      <Link
        className={current ? 'console-menu-link is-current' : 'console-menu-link'}
        to={rebaseAdminHref(item.to, pathname)}
        onClick={(event) => {
          event.stopPropagation();
          if (!event.metaKey && !event.ctrlKey && !event.shiftKey && !event.altKey) onNavigate?.();
        }}
      >
        {label}
      </Link>
    ),
    title: label
  };
}

/** The menu follows the navigation groups: top-level entries, then each group; a group with one
 * visible entry shows it flat. */
export function getAdminMenuLayout(
  items: AdminNavigationItemDefinition[],
  t: (key: string) => string
): MenuNode[] {
  const entry = (item: AdminNavigationItemDefinition): DirectMenuNode => ({
    itemKey: item.key,
    label: tFallback(t, item.i18nKey, item.fallbackLabel)
  });
  return adminNavigationGroups.flatMap((group): MenuNode[] => {
    const members = items.filter((item) => item.group === group.key);
    if (group.key === 'workbench' || members.length < 2) return members.map(entry);
    return [
      {
        key: group.key,
        label: tFallback(t, group.i18nKey, group.label),
        icon: group.icon,
        children: members.map(entry)
      }
    ];
  });
}

export function findAdminMenuParent(layout: MenuNode[], itemKey: string) {
  return layout.find(
    (node): node is SubMenuNode =>
      'children' in node && node.children.some((item) => item.itemKey === itemKey)
  );
}

export function findAdminMenuItem(layout: MenuNode[], itemKey: string) {
  for (const node of layout) {
    if ('itemKey' in node && node.itemKey === itemKey) return node;
    if ('children' in node) {
      const child = node.children.find((item) => item.itemKey === itemKey);
      if (child) return child;
    }
  }
  return undefined;
}

function tFallback(t: (key: string) => string, key: string, fallback: string) {
  const value = t(key);
  return value === key ? fallback : value;
}
