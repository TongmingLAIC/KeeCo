import type { MenuRegistry } from './registry';
import { resolveManagementRoute } from './resolve';
import { firstAccessiblePage, isPageAccessible } from './visibility';
import type { DesktopMenuApplication, MenuAccessContext } from '@keeco/shared/menu/types';

/**
 * 桌面菜单偏好（设计方案 §9）：固定、组内排序与最近入口按账户保存在
 * 版本化 localStorage 中；损坏数据回退默认。只持久化导航与布局信息，
 * 不保存业务数据。
 */

const MENU_PREFERENCES_KEY = 'keeco.desktop.menuPreferences.v1';
const MENU_PREFERENCES_VERSION = 1;

export interface MenuPreferences {
  version: number;
  /** 固定到常用区的应用 ID，按固定顺序。 */
  pinned: string[];
  /** 组内应用展示顺序覆盖（groupId → 应用 ID 列表）。 */
  order: Record<string, string[]>;
  /** 最近入口：applicationId → 最近访问的完整 location（pathname+search）。 */
  lastPages: Record<string, string>;
}

export function defaultMenuPreferences(): MenuPreferences {
  return { version: MENU_PREFERENCES_VERSION, pinned: [], order: {}, lastPages: {} };
}

function readStore(): Record<string, MenuPreferences> {
  try {
    const parsed: unknown = JSON.parse(window.localStorage.getItem(MENU_PREFERENCES_KEY) ?? '{}');
    if (!parsed || typeof parsed !== 'object') return {};
    return parsed as Record<string, MenuPreferences>;
  } catch {
    return {};
  }
}

function writeStore(store: Record<string, MenuPreferences>): void {
  try {
    window.localStorage.setItem(MENU_PREFERENCES_KEY, JSON.stringify(store));
  } catch {
    // 存储不可用时偏好仅保留在本次会话。
  }
}

/** 读取账户维度的菜单偏好；缺失或损坏时返回默认值。 */
export function readMenuPreferences(accountKey: string): MenuPreferences {
  const stored = readStore()[accountKey];
  if (
    !stored ||
    stored.version !== MENU_PREFERENCES_VERSION ||
    !Array.isArray(stored.pinned) ||
    typeof stored.lastPages !== 'object' ||
    stored.lastPages === null
  ) {
    return defaultMenuPreferences();
  }
  return {
    version: MENU_PREFERENCES_VERSION,
    pinned: stored.pinned.filter((id) => typeof id === 'string'),
    order: typeof stored.order === 'object' && stored.order !== null ? stored.order : {},
    lastPages: stored.lastPages
  };
}

export function updateMenuPreferences(
  accountKey: string,
  update: (preferences: MenuPreferences) => MenuPreferences
): MenuPreferences {
  const store = readStore();
  const next = update(readMenuPreferences(accountKey));
  store[accountKey] = next;
  writeStore(store);
  return next;
}

/** 账户偏好命名空间：登录用户为 `${tenantId}:${userId}`，未登录为 `anonymous`。 */
export function menuAccountKey(user: { id: string; tenantId?: string } | null): string {
  return user ? `${user.tenantId ?? ''}:${user.id}` : 'anonymous';
}

export function rememberLastPage(
  accountKey: string,
  applicationId: string,
  location: string
): void {
  updateMenuPreferences(accountKey, (preferences) => ({
    ...preferences,
    lastPages: { ...preferences.lastPages, [applicationId]: location }
  }));
}

export function togglePinnedApplication(accountKey: string, applicationId: string): string[] {
  return updateMenuPreferences(accountKey, (preferences) => {
    const pinned = preferences.pinned.includes(applicationId)
      ? preferences.pinned.filter((id) => id !== applicationId)
      : [...preferences.pinned, applicationId];
    return { ...preferences, pinned };
  }).pinned;
}

function appendTenantScope(location: string, tenantId?: string): string {
  if (!tenantId) return location;
  const [pathname, search = ''] = location.split('?');
  const params = new URLSearchParams(search);
  if (params.get('tid')) return location;
  params.set('tid', tenantId);
  return `${pathname}?${params.toString()}`;
}

/** 小菜单页面的规范路由（tenant 应用携带当前工作区 tid）。 */
export function pageLocation(
  application: DesktopMenuApplication,
  page: { path: string },
  tenantId?: string
): string {
  if (application.scope === 'tenant') {
    const suffix = page.path ? `/${page.path}` : '';
    return appendTenantScope(`/tenant${suffix}`, tenantId);
  }
  if (application.scope === 'platform') {
    return page.path ? `/center/${page.path}` : '/center';
  }
  return page.path;
}

/**
 * 打开大菜单的落点（§4 规则 5）：优先恢复该身份与范围下最近且仍有权限的
 * 小菜单；否则进入第一个可访问页面。无任何可访问页面时返回 null。
 */
export function accessibleEntryLocation(
  application: DesktopMenuApplication,
  context: MenuAccessContext,
  options: { lastLocation?: string; registry?: MenuRegistry } = {}
): string | null {
  const fallback = firstAccessiblePage(application, context);
  if (!fallback) return null;
  // Scope selection belongs to the management boundary. A personal owner ID
  // or a remembered enterprise query must not preselect a different grant.
  if (application.scope === 'tenant' && context.managementScopes) {
    const resolution =
      options.lastLocation && resolveManagementRoute(options.lastLocation, options.registry);
    const restored =
      resolution && resolution.applicationId === application.id
        ? application.pages.find((page) => page.id === resolution.pageId)
        : undefined;
    if (restored && isPageAccessible(restored, application, context)) {
      const location = new URL(options.lastLocation!, 'http://menu.local');
      location.searchParams.delete('tid');
      return location.pathname + location.search + location.hash;
    }
    return pageLocation(application, fallback);
  }
  const { lastLocation } = options;
  if (lastLocation) {
    const resolution = resolveManagementRoute(lastLocation, options.registry);
    const restored =
      resolution &&
      resolution.applicationId === application.id &&
      application.pages.find((page) => page.id === resolution.pageId);
    if (restored && isPageAccessible(restored, application, context)) {
      return application.scope === 'tenant'
        ? appendTenantScope(lastLocation, context.tenantId)
        : lastLocation;
    }
  }
  return pageLocation(application, fallback, context.tenantId);
}

/** 打开注册表应用的便捷入口：应用不存在或无可访问页面时返回 null。 */
export function registryEntryLocation(
  registry: MenuRegistry,
  applicationId: string,
  context: MenuAccessContext,
  options: { lastLocation?: string } = {}
): string | null {
  const application = registry.menuApplicationById(applicationId);
  if (!application) return null;
  return accessibleEntryLocation(application, context, { ...options, registry });
}
