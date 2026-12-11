import { applicationCatalog } from '../../shared/applications/catalog';
import { ApplicationGlyph as SharedApplicationGlyph } from '@keeco/components/basic/ApplicationGlyph';
import type { LucideIcon } from 'lucide-react';
import type { Location } from 'react-router-dom';
import {
  legacyTenantSettingsTarget,
  normalizeManagementPathname,
  resolveManagementRoute
} from '../../shared/menu/resolve';
import { menuApplications } from '../../shared/menu/registry';
import type { ApplicationScope, MenuIconDescriptor } from '../../shared/menu/types';
import '../../components/advanced/ApplicationIcon.css';
import { isSettingsManagedPath } from '../settings/settingsNavigation';

export interface DesktopApplication {
  id: string;
  name: string;
  description: string;
  href: string;
  icon?: LucideIcon;
  /** 现有工作应用的九宫格符号下标；管理端大菜单改用 glyph。 */
  artwork?: number;
  /** 统一权限菜单注册表图标（管理端大菜单）。 */
  glyph?: MenuIconDescriptor;
  scope?: ApplicationScope;
  /** 全部小菜单都是“待接通”入口时标记。 */
  pending?: boolean;
}
export const desktopApplications: DesktopApplication[] = (
  [
    'whiteboard',
    'files',
    'knowledge',
    'highlights',
    'memory',
    'agents',
    'matters',
    'market',
    'session',
    'projects',
    'automation',
    'conversion',
    'notifications',
    'settings'
  ] as const
).map((id) => ({ id, ...applicationCatalog[id] }));

/**
 * 统一权限菜单注册表（2026-09-30 设计方案 §8.1）投影成桌面应用：
 * 平台管理 / 控制台 / 个人中心的大菜单参与全局搜索和窗口归属；
 * href 是大菜单入口（不含租户 tid，由打开方补全）。
 */
export const managementDesktopApplications: DesktopApplication[] = menuApplications.map(
  (application) => {
    const firstPage = application.pages[0];
    const href =
      application.scope === 'tenant'
        ? '/tenant'
        : application.scope === 'platform'
          ? firstPage?.path
            ? `/center/${firstPage.path}`
            : '/center'
          : (firstPage?.path ?? '/profile');
    return {
      id: application.id,
      name: application.name,
      description: application.description,
      href,
      glyph: application.icon,
      scope: application.scope,
      pending: application.pages.every((page) => page.pending === true)
    };
  }
);

export function isManagementApplication(application: DesktopApplication | undefined): boolean {
  return (
    application?.scope === 'tenant' ||
    application?.scope === 'platform' ||
    application?.scope === 'personal'
  );
}

export function applicationForLocation(
  location: Pick<Location, 'pathname' | 'search'>
): DesktopApplication {
  const pathname =
    normalizeManagementPathname(location.pathname) === '/tenant/settings'
      ? legacyTenantSettingsTarget(new URLSearchParams(location.search).get('section') ?? '').split(
          '?'
        )[0]
      : location.pathname;
  // All settings categories share one retained surface and navigation frame.
  if (isSettingsManagedPath(pathname)) {
    return desktopApplications.find((item) => item.id === 'settings')!;
  }
  const managed = resolveManagementRoute(pathname);
  if (managed) {
    const application = managementDesktopApplications.find(
      (item) => item.id === managed.applicationId
    );
    if (application) return application;
  }
  // 详情路由之外的管理端路径（如 /profile/security 重定向目标）按范围归属。
  const fallbackScopeId =
    pathname === '/tenant' || pathname.startsWith('/tenant/')
      ? 'tenant.overview'
      : pathname === '/center' ||
          pathname.startsWith('/center/') ||
          pathname.startsWith('/platform')
        ? 'platform.overview'
        : pathname === '/profile' || pathname.startsWith('/profile/')
          ? 'personal.center'
          : null;
  if (fallbackScopeId) {
    const application = managementDesktopApplications.find((item) => item.id === fallbackScopeId);
    if (application) return application;
  }
  let id = 'session';
  // /projects retired into the session surface's dock panel; the route itself
  // redirects, so no window identity remains for it.
  if (pathname === '/settings') id = 'settings';
  else if (pathname === '/authorizations') id = 'settings';
  else if (pathname === '/whiteboards') id = 'whiteboard';
  else if (pathname === '/notifications') id = 'notifications';
  else if (pathname.startsWith('/files')) id = 'files';
  else if (/^\/(knowledge|highlights|memory)(\/|$)/.test(pathname)) id = 'files';
  else if (pathname.startsWith('/matter')) id = 'matters';
  else if (pathname.startsWith('/automations')) id = 'automation';
  // Legacy purpose and asset-conversion links redirect into the session surface.
  // Give them the same window identity so the redirect leaves no empty window.
  else if (pathname.startsWith('/aaas/launch') || pathname.startsWith('/workspace')) id = 'agents';
  else if (
    pathname.startsWith('/market') ||
    pathname === '/aaas' ||
    pathname.startsWith('/plugins') ||
    pathname.startsWith('/skills') ||
    pathname === '/maas' ||
    pathname.startsWith('/maas/')
  )
    id = 'market';
  return desktopApplications.find((item) => item.id === id)!;
}
export { ApplicationIcon } from '@keeco/components/advanced/ApplicationIcon';

export function ApplicationGlyph({
  application,
  className = ''
}: {
  application: DesktopApplication;
  className?: string;
}) {
  const Icon = application.glyph?.glyph ?? application.icon ?? applicationCatalog.applications.icon;
  return (
    <span
      aria-hidden="true"
      className={`desktop-application-artwork desktop-application-symbol ${className}`}
    >
      <SharedApplicationGlyph icon={Icon} />
    </span>
  );
}
