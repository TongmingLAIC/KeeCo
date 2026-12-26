import { uniqueEntries } from '@keeco/shared/pluginUI/discovery';
import type { WorkspaceApplication } from '@keeco/shared/pluginUI/routes';
import { workspaceApplications } from '../plugins/workspaceApplications';
import { applicationCatalog } from '../../shared/applications/catalog';
import { ApplicationGlyph as SharedApplicationGlyph } from '@keeco/components/basic/ApplicationGlyph';
import type { LucideIcon } from 'lucide-react';
import type { Location } from 'react-router-dom';
import {
  defaultApplicationForScope,
  normalizeManagementPathname,
  resolveManagementRoute,
  scopeOfPathname
} from './menu/resolve';
import { personalRegistry, type MenuRegistry, type DesktopMenuApplication } from './menu/registry';
import type { ApplicationScope, MenuIconDescriptor } from '../../shared/menu/types';
import '../../components/advanced/ApplicationIcon.css';
import { isSettingsManagedPath } from '../settings/settingsNavigation';
import { materialArea } from './materialSections';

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
  nativeSearch?: WorkspaceApplication['nativeSearch'];
}
const coreApplications = [
  { order: 30, id: 'files', identity: applicationCatalog.files },
  {
    order: 40,
    id: 'knowledge',
    identity: applicationCatalog.knowledge,
    nativeSearch: { feature: 'knowledge' }
  },
  { order: 50, id: 'highlights', identity: applicationCatalog.highlights },
  { order: 90, id: 'market', identity: applicationCatalog.market },
  { order: 100, id: 'session', identity: applicationCatalog.session },
  { order: 150, id: 'settings', identity: applicationCatalog.settings }
];
export const desktopApplications: DesktopApplication[] = [
  ...coreApplications,
  ...workspaceApplications
]
  .sort((a, b) => a.order - b.order)
  .map(({ id, identity, nativeSearch }) => ({ id, ...identity, nativeSearch }));
const byId = uniqueEntries(
  'route.application',
  desktopApplications.map((item) => [item.id, item] as const)
);

/**
 * 统一权限菜单注册表（2026-09-30 设计方案 §8.1）投影成桌面应用：
 * 平台管理 / 控制台 / 个人中心的大菜单参与全局搜索和窗口归属；
 * href 是大菜单入口（不含租户 tid，由打开方补全）。
 */
function managementDesktopApplication(application: DesktopMenuApplication): DesktopApplication {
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
    scope: application.scope
  };
}

export function isManagementApplication(application: DesktopApplication | undefined): boolean {
  return (
    application?.scope === 'tenant' ||
    application?.scope === 'platform' ||
    application?.scope === 'personal'
  );
}

export function applicationForLocation(
  location: Pick<Location, 'pathname' | 'search'>,
  registry: MenuRegistry = personalRegistry
): DesktopApplication {
  const pathname = normalizeManagementPathname(location.pathname, registry) ?? location.pathname;
  const legacySettings =
    pathname === '/tenant/settings' &&
    ['appearance', 'account', 'about', 'help-feedback'].includes(
      new URLSearchParams(location.search).get('section') ?? ''
    );
  if (legacySettings || isSettingsManagedPath(pathname)) {
    return byId.get('settings')!;
  }
  const scope = scopeOfPathname(pathname);
  if (scope) {
    const managed = resolveManagementRoute(pathname, registry);
    const id = managed?.applicationId ?? defaultApplicationForScope(scope, registry);
    const application = id && registry.menuApplicationById(id);
    if (application) return managementDesktopApplication(application);
  }
  // 收藏夹 shares the 资料 window identity: the materials main tab carries it,
  // so a /highlights link must not open a second knowledge window.
  if (/^\/highlights(\/|$)/.test(pathname))
    return desktopApplications.find((item) => item.id === 'files')!;
  const materials = materialArea(pathname, location.search);
  if (materials) return desktopApplications.find((item) => item.id === materials)!;
  let id = 'session';
  if (pathname === applicationCatalog.kee.href) id = 'kee';
  else if (pathname === '/settings') id = 'settings';
  else if (pathname === '/authorizations') id = 'settings';
  else if (pathname === '/whiteboards') id = 'whiteboard';
  else if (pathname === '/notifications') id = 'notifications';
  else if (pathname.startsWith('/matter')) id = 'matters';
  else if (pathname.startsWith('/automations')) id = 'automation';
  // Legacy purpose and asset-conversion links redirect into the session surface.
  // Give them the same window identity so the redirect leaves no empty window.
  else if (pathname.startsWith('/aaas/launch') || pathname.startsWith('/workspace')) id = 'agents';
  // /market retired into the session surface's market main tab (2026-12 三栏布局三期);
  // its routes redirect, so no window identity remains for them either.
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
