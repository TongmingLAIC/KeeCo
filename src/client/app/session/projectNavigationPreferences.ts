import type { AuthUser } from '@keeco/shared/auth';

export type ProjectDisplayMode = 'project' | 'recent';
export interface NavigationPreferences {
  mode: ProjectDisplayMode;
  sort: 'activity' | 'name' | 'manual';
  order: string[];
  pinned: string[];
  collapsed: string[];
  sectionCollapsed?: boolean;
}
export function projectNavigationKey(user: AuthUser | null | undefined) {
  return `keeco.project.navigation.${user?.tenantId}:${user?.id}`;
}

export function readProjectNavigation(key: string): NavigationPreferences {
  try {
    const raw = JSON.parse(localStorage.getItem(key) ?? '{}');
    return {
      mode: raw.mode === 'recent' ? 'recent' : 'project',
      sectionCollapsed: raw.sectionCollapsed === true,
      sort: raw.sort === 'manual' ? 'manual' : raw.sort === 'name' ? 'name' : 'activity',
      order: Array.isArray(raw.order)
        ? ([
            ...new Set(raw.order.filter((id: unknown): id is string => typeof id === 'string'))
          ] as string[])
        : [],
      pinned: Array.isArray(raw.pinned)
        ? raw.pinned.filter((id: unknown) => typeof id === 'string')
        : [],
      collapsed: Array.isArray(raw.collapsed)
        ? raw.collapsed.filter((id: unknown) => typeof id === 'string')
        : []
    };
  } catch {
    return { mode: 'project', sort: 'activity', order: [], pinned: [], collapsed: [] };
  }
}
