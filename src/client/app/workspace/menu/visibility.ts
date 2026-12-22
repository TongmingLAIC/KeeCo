import type { RoleCode } from '@keeco/shared/domain';
import { hasPermission, type Permission } from '@keeco/shared/auth/rbac';
import { registryForScopes, type MenuRegistry } from './registry';
import type {
  ApplicationPage,
  DesktopMenuApplication,
  ManagementScope,
  MenuAccessContext
} from '@keeco/shared/menu/types';

/**
 * 权限聚合从叶子页面向上计算（设计方案 §4）：
 * 页面 = 入口权限（any-of）∧ 页面权限（any-of）；大菜单 ≥1 可访问页面；
 * 功能组 ≥1 可访问大菜单。权限数据只做入口可见性，后端仍是最终授权。
 */

function holdsAny(roles: string[], permissions?: string[]): boolean {
  if (!permissions || permissions.length === 0) return true;
  return permissions.some((permission) =>
    hasPermission(roles as RoleCode[], permission as Permission)
  );
}

export function pagesForHost(application: DesktopMenuApplication): ApplicationPage[] {
  return application.pages;
}

export function isPageAccessible(
  page: ApplicationPage,
  application: DesktopMenuApplication,
  context: MenuAccessContext
): boolean {
  if (page.accountOnly && context.localOwner) return false;
  if (application.scope !== 'personal' && context.managementEnabled !== true) return false;
  if (!context.signedIn) return false;
  if (application.scope !== 'personal' && context.managementScopes) {
    return context.managementScopes.some((scope) => {
      if ((application.scope === 'platform') !== (scope.tenantId === '')) return false;
      const scopedApplication = scope.menu?.applications.find(
        (app) => app.id === application.id && app.scope === application.scope
      );
      const scopedPage = scopedApplication?.pages.find(
        (item) => item.id === page.id && item.path === page.path
      );
      return (
        !!scopedApplication &&
        !!scopedPage &&
        (!scopedPage.requiresSharedSpace || scope.kind !== 'personal') &&
        (!(scopedApplication.requiresOrganization || scopedPage.requiresOrganization) ||
          scope.kind === 'organization') &&
        holdsAny(scope.roles, scopedApplication.entrancePermissions) &&
        holdsAny(scope.roles, scopedPage.permissions)
      );
    });
  }
  if (application.requiresTenant && !context.tenantId) return false;
  if (!holdsAny(context.roles, application.entrancePermissions)) return false;
  return holdsAny(context.roles, page.permissions);
}

/** 应用内可访问小菜单，保持注册顺序（左侧菜单顺序）。 */
export function visiblePages(
  application: DesktopMenuApplication,
  context: MenuAccessContext
): ApplicationPage[] {
  return application.pages.filter((page) => isPageAccessible(page, application, context));
}

/** 有 ≥1 个可访问页面的大菜单应用，保持注册顺序。 */
export function visibleApplications(
  applications: DesktopMenuApplication[],
  context: MenuAccessContext
): DesktopMenuApplication[] {
  return applications.filter((application) => visiblePages(application, context).length > 0);
}

export function visibleApplicationsForScope(
  registry: MenuRegistry,
  scope: ManagementScope,
  context: MenuAccessContext
): DesktopMenuApplication[] {
  return visibleApplications(registry.menuApplicationsForScope(scope), context);
}

/** 全部可访问的管理端应用（平台 → 控制台 → 个人顺序）。 */
export function visibleManagementApplications(
  context: MenuAccessContext
): DesktopMenuApplication[] {
  const registry = registryForScopes(context.managementScopes);
  return visibleApplications(registry.menuApplications, context);
}

/** 应用打开时的默认落点：第一个可访问页面（§4 规则 5 的“第一个可访问页面”）。 */
export function firstAccessiblePage(
  application: DesktopMenuApplication,
  context: MenuAccessContext
): ApplicationPage | null {
  return visiblePages(application, context)[0] ?? null;
}
