import { interfaceCopy } from '@keeco/shared/interfaceCopy';
import type { LucideIcon } from 'lucide-react';
import { applicationCatalog, type ApplicationId } from '../../shared/applications/catalog';
import { materialArea } from '../workspace/materialSections';

export type AppRootNavAction = 'automation';

export interface AppRootNavItem {
  key: string;
  label: string;
  description: string;
  icon: LucideIcon;
  to?: string;
  action?: AppRootNavAction;
}

const rootApplications = [
  'kee',
  'session',
  'files',
  'knowledge',
  'automation'
] as const satisfies readonly ApplicationId[];
export const appNavItems: AppRootNavItem[] = rootApplications.map((key) => {
  const application = applicationCatalog[key];
  return {
    key,
    get label() {
      return application.name;
    },
    get description() {
      return application.description;
    },
    icon: application.icon,
    to: application.href,
    ...(key === 'automation' ? { action: 'automation' as const } : {})
  };
});

export const appNavPlanningCopy: Record<AppRootNavAction, string> = {
  get automation() {
    return interfaceCopy('打开{{v0}}', { v0: applicationCatalog.automation.name });
  }
};

export function isAppRootNavActive(item: AppRootNavItem, pathname: string, search = ''): boolean {
  if (item.key === 'desktop') return (pathname === '/' || pathname === '/desktop') && !search;
  if (item.key === 'session') {
    return pathname === '/session' || pathname.startsWith('/session/');
  }
  if (item.key === 'files' || item.key === 'knowledge')
    return materialArea(pathname, search) === item.key;
  const purpose = new URLSearchParams(search).get('purpose')?.trim();
  if (item.key === 'automation' && pathname === '/' && purpose === 'automation') return true;
  if (item.key === 'market') {
    return (
      pathname === '/market' ||
      pathname.startsWith('/market/') ||
      pathname === '/aaas' ||
      pathname.startsWith('/aaas/') ||
      pathname.startsWith('/skills') ||
      pathname.startsWith('/plugins')
    );
  }
  if (item.key === 'conversion') {
    return (
      (pathname === '/' && purpose === 'conversion') ||
      pathname === '/asset-conversion' ||
      pathname.startsWith('/asset-conversion/')
    );
  }
  if (!item.to) return false;
  return pathname === item.to || pathname.startsWith(`${item.to}/`);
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
