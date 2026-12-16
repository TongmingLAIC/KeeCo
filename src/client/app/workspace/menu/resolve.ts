import { canonicalAdminPathname } from '@keeco/shared/menu/consoleRoutes';
import { personalRegistry, type MenuRegistry } from './registry';
import type { ManagementScope } from '@keeco/shared/menu/types';

export interface ManagementRouteResolution {
  applicationId: string;
  pageId: string;
  scope: ManagementScope;
  /** 规范化后的绝对路径（无查询、无尾斜杠）。 */
  pathname: string;
}

interface RouteCandidate {
  applicationId: string;
  pageId: string;
  /** 参与匹配的绝对路径。 */
  fullPath: string;
  /** 页面主路径命中优先于详情命中（同长度时）。 */
  isDetail: boolean;
}

export function normalizeManagementPathname(
  pathname: string,
  registry: MenuRegistry = personalRegistry
): string | null {
  let value = pathname.split('?')[0]?.split('#')[0] ?? '';
  if (!value) return null;
  if (value === '/admin' || value === '/admin/') return '/tenant';
  if (/^\/admin\/tenant(?:\/|$)/.test(value) || /^\/admin\/center(?:\/|$)/.test(value)) {
    value = value.slice('/admin'.length) || '/tenant';
  }
  value = canonicalAdminPathname(value);
  if (
    !value.startsWith('/tenant') &&
    !value.startsWith('/center') &&
    !value.startsWith('/profile')
  ) {
    return null;
  }
  if (value.length > 1) value = value.replace(/\/+$/, '') || value;
  return registry.aliases[value] ?? value;
}

export function scopeOfPathname(pathname: string): ManagementScope | null {
  if (pathname === '/tenant' || pathname.startsWith('/tenant/')) return 'tenant';
  if (pathname === '/center' || pathname.startsWith('/center/')) return 'platform';
  if (pathname === '/profile' || pathname.startsWith('/profile/')) return 'personal';
  return null;
}

function absolutePagePath(scope: ManagementScope, candidate: string): string {
  if (scope === 'tenant') return candidate ? `/tenant/${candidate}` : '/tenant';
  if (scope === 'platform') return candidate ? `/center/${candidate}` : '/center';
  return candidate;
}

/**
 * 解析管理端路径的所属应用与小菜单。返回 null 表示不属于注册表页面
 * （例如非管理业务路径），调用方沿用现有路由行为。
 */
export function resolveManagementRoute(
  pathname: string,
  registry: MenuRegistry = personalRegistry
): ManagementRouteResolution | null {
  const normalized = normalizeManagementPathname(pathname, registry);
  if (!normalized) return null;
  const scope = scopeOfPathname(normalized);
  if (!scope) return null;

  let best: (RouteCandidate & { specificity: number }) | null = null;
  for (const application of registry.menuApplicationsForScope(scope)) {
    for (const page of application.pages) {
      const candidates: Array<[string, boolean]> = [
        [page.path, false],
        ...(page.details ?? []).map((detail) => [detail, true] as [string, boolean])
      ];
      for (const [candidate, isDetail] of candidates) {
        const fullPath = absolutePagePath(scope, candidate);
        const matched =
          normalized === fullPath || (Boolean(candidate) && normalized.startsWith(`${fullPath}/`));
        if (!matched) continue;
        // Longer paths win; equal length prefers the page path over a detail.
        const specificity = fullPath.length * 2 + (isDetail ? 0 : 1);
        if (!best || specificity > best.specificity) {
          best = {
            applicationId: application.id,
            pageId: page.id,
            fullPath,
            isDetail,
            specificity
          };
        }
      }
    }
  }
  if (!best) return null;
  return {
    applicationId: best.applicationId,
    pageId: best.pageId,
    scope,
    pathname: normalized
  };
}

/** 各范围的默认应用（用于 `/center`、`/tenant`、`/profile` 索引的窗口归属）。 */
export function defaultApplicationForScope(
  scope: ManagementScope,
  registry: MenuRegistry
): string | undefined {
  return registry.menuApplicationsForScope(scope)[0]?.id;
}
