import { canonicalAdminPathname } from './consoleRoutes';
import type { ComponentType } from 'react';
import type { Permission } from '@keeco/shared/auth';

export { consoleGlyphs } from './consoleIcons';

export type AdminNavigationView = 'center' | 'tenant';

export type AdminNavigationGroupKey =
  | 'workbench'
  | 'ai-resources'
  | 'agent-apps'
  | 'monitoring'
  | 'organization'
  | 'devices'
  | 'operations'
  | 'cost-governance'
  | 'security-audit'
  | 'platform-settings'
  | 'tenant-settings';

export interface AdminNavigationGroup {
  key: AdminNavigationGroupKey;
  i18nKey: string;
  label: string;
  icon: ComponentType<{ size?: number; className?: string }>;
}

export interface AdminNavigationItemDefinition {
  key: string;
  view: AdminNavigationView;
  group: AdminNavigationGroupKey;
  icon: ComponentType<{ size?: number; className?: string }>;
  i18nKey: string;
  fallbackLabel: string;
  to: string;
  activePaths?: string[];
  searchAliases?: readonly string[];
  requiredAnyPermissions?: Permission[];
}

export function resolveAdminActiveKey(
  pathname: string,
  items: AdminNavigationItemDefinition[],
  fallbackKey: string
): string {
  pathname = canonicalAdminPathname(pathname);
  let longest = 0;
  let active = fallbackKey;
  for (const item of items) {
    for (const path of [item.to.split('?')[0], ...(item.activePaths ?? [])]) {
      if (path.length > longest && (pathname === path || pathname.startsWith(path + '/'))) {
        longest = path.length;
        active = item.key;
      }
    }
  }
  return active;
}
