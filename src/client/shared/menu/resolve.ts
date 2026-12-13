import { menuApplications, menuApplicationsForScope } from './registry';
import type { ManagementScope } from './types';

/**
 * 路由 → { applicationId, pageId, scope } 的唯一归属解析（设计方案 §3.4 / §8.2）。
 * 详情与编辑路由归属其小菜单页面，不产生独立桌面应用；
 * `/tenant/agent/observability` 优先于 `/tenant/agent`（最长匹配）。
 */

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

// Redirect aliases must share their destination's window and menu identity.
const legacyManagementPaths: Record<string, string> = {
  '/tenant/gateway-requests': '/tenant/traces',
  '/tenant/roles': '/tenant/users',
  '/tenant/sso': '/tenant/enterprise-integration',
  '/tenant/runtime-policy': '/tenant/sandboxes',
  '/tenant/agent/sorcestudio': '/tenant/agent/source-studio',
  '/center/tenants': '/center/workspaces',
  '/center/feishu-app': '/center/login-hosts'
};

/** Destination shared by the old settings redirect and desktop window ownership. */
export function legacyTenantSettingsTarget(section: string): string {
  switch (section) {
    case 'appearance':
    case 'account':
    case 'about':
      return `/settings?section=${section}`;
    case 'help-feedback':
      return '/settings?section=access';
    case 'default-initial-password':
      return '/tenant/users';
    case 'speech-recognition':
      return '/tenant/speech-recognition';
    default:
      return '/tenant/enterprise-integration';
  }
}

/**
 * 旧管理站前缀规范化：`/admin/tenant|center/*` → `/tenant|center/*`，
 * `/platform/*` → `/center/*`。其余 `/admin/*` 交由路由层的旧链接重定向处理。
 */
export function normalizeManagementPathname(pathname: string): string | null {
  let value = pathname.split('?')[0]?.split('#')[0] ?? '';
  if (!value) return null;
  if (value === '/admin' || value === '/admin/') return '/tenant';
  if (/^\/admin\/tenant(?:\/|$)/.test(value) || /^\/admin\/center(?:\/|$)/.test(value)) {
    value = value.slice('/admin'.length) || '/tenant';
  } else if (value === '/platform' || value === '/platform/') {
    value = '/center';
  } else if (value.startsWith('/platform/')) {
    value = `/center/${value.slice('/platform/'.length)}`;
  }
  if (
    !value.startsWith('/tenant') &&
    !value.startsWith('/center') &&
    !value.startsWith('/profile')
  ) {
    return null;
  }
  if (value.length > 1) value = value.replace(/\/+$/, '') || value;
  return legacyManagementPaths[value] ?? value;
}

function scopeOfPathname(pathname: string): ManagementScope | null {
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
export function resolveManagementRoute(pathname: string): ManagementRouteResolution | null {
  const normalized = normalizeManagementPathname(pathname);
  if (!normalized) return null;
  const scope = scopeOfPathname(normalized);
  if (!scope) return null;

  let best: (RouteCandidate & { specificity: number }) | null = null;
  for (const application of menuApplicationsForScope(scope)) {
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
export function defaultApplicationForScope(scope: ManagementScope): string {
  switch (scope) {
    case 'platform':
      return 'platform.overview';
    case 'personal':
      return 'personal.center';
    default:
      return 'tenant.overview';
  }
}

/** 注册表内是否存在该应用（供旧工作应用判断回落）。 */
export function isManagementApplicationId(id: string): boolean {
  return menuApplications.some((application) => application.id === id);
}
