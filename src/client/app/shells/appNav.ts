import type { ApplicationIdentity } from '@keeco/shared/applications/catalog';
import type { WorkspaceApplication } from '@keeco/shared/pluginUI/routes';
import { workspaceApplications } from '../plugins/workspaceApplications';
import { applicationCatalog } from '@keeco/shared/applications/catalog';
import { materialArea } from '../workspace/materialSections';

type Sidebar = NonNullable<WorkspaceApplication['sidebar']>;
export type AppRootNavItem = Sidebar & {
  key: string;
  label: string;
  description: string;
  icon: ApplicationIdentity['icon'];
  to: string;
};
const roots: { id: string; identity: ApplicationIdentity; sidebar: Sidebar }[] = [
  { id: 'session', identity: applicationCatalog.session, sidebar: { order: 20 } },
  { id: 'files', identity: applicationCatalog.files, sidebar: { order: 30 } },
  { id: 'knowledge', identity: applicationCatalog.knowledge, sidebar: { order: 40 } },
  ...workspaceApplications.flatMap(({ id, identity, sidebar }) =>
    sidebar ? [{ id, identity, sidebar }] : []
  )
];
export const appNavItems: AppRootNavItem[] = roots
  .sort((a, b) => a.sidebar.order - b.sidebar.order)
  .map(({ id, identity, sidebar }) => ({
    ...sidebar,
    key: id,
    get label() {
      return identity.name;
    },
    get description() {
      return identity.description;
    },
    icon: identity.icon,
    to: identity.href
  }));
export function isAppRootNavActive(item: AppRootNavItem, pathname: string, search = '') {
  if (item.key === 'files' || item.key === 'knowledge')
    return materialArea(pathname, search) === item.key;
  return (
    item.matches?.(pathname, search) || pathname === item.to || pathname.startsWith(item.to + '/')
  );
}

export function appNavSelectedKey(pathname: string, search = ''): string | undefined {
  return appNavItems.find((item) => isAppRootNavActive(item, pathname, search))?.key;
}

export function isAppSettingsPath(pathname: string): boolean {
  return pathname === '/settings' || pathname.startsWith('/settings/');
}

export function settingsReturnPath(from: unknown): string {
  if (typeof from !== 'string') return '/';
  const path = from.trim();
  if (
    !path.startsWith('/') ||
    path.startsWith('//') ||
    isAppSettingsPath(path.split('?')[0] ?? '')
  ) {
    return '/';
  }
  return path;
}

export const appSidebarCollapsedStorageKey = 'tlaic.app.sidebar-collapsed';
