import { spectrumIcons } from '@keeco/shared/icons/SpectrumIcon';
import { interfaceCopy } from '@keeco/shared/interfaceCopy';
import type { NavigationIconName } from '@keeco/shared/icons/NavigationIcon';
import { marketPluginsPath } from '@keeco/shared/menu/marketRoutes';
import { applicationCatalog } from '../../shared/applications/catalog';
import { keePanelRequest } from './keePanel';
import { materialsPanelRequest } from './materialsPanel';
import { marketPanelRequest } from './marketPanel';

/**
 * Shared workspace navigation config (phone bottom navigation design,
 * 2026-10-23): the desktop rail and the phone bottom bar consume the SAME
 * entries — grouping and display aliases live here, routes and permissions
 * stay with the application catalog and the pages themselves.
 */
export interface WorkspaceNavEntry {
  key: string;
  label: string;
  title: string;
  href: string;
  icon: NavigationIconName;
  matches: (path: string, search: string) => boolean;
}

const homeMatches = (path: string, search: string) =>
  ((path === '/' || path === '/desktop') && !new URLSearchParams(search).has('purpose')) ||
  /^\/session(\/|$)/.test(path);

export const workspaceHomeEntry: WorkspaceNavEntry = {
  key: 'home',
  get label() {
    return interfaceCopy('主页');
  },
  get title() {
    return interfaceCopy('主页');
  },
  href: '/',
  icon: 'home',
  matches: homeMatches
};

export const workspaceNavEntries: readonly WorkspaceNavEntry[] = [
  workspaceHomeEntry,
  {
    key: 'kee',
    get label() {
      return applicationCatalog.kee.name;
    },
    get title() {
      return applicationCatalog.kee.name;
    },
    href: applicationCatalog.kee.href,
    icon: 'agents',
    // The KeeBot main tab lives in the session window's tab strip (the /kee
    // surface retired the same way the market and materials did).
    matches: (path, search) =>
      path === applicationCatalog.kee.href ||
      (path === '/session' && keePanelRequest(search) !== null)
  },
  // 'projects' retired: projects enter through the session sidebar and the
  // session surface's dock tool panel (2026-12 三栏布局二期).
  {
    key: 'resources',
    get label() {
      return interfaceCopy('资料');
    },
    get title() {
      return interfaceCopy('资料');
    },
    href: '/files',
    icon: 'resources',
    // The materials surface retired into the session window's ?materials=
    // main tab; the retired route families stay for legacy addresses.
    matches: (path: string, search: string) =>
      /^\/(files|highlights|memory|knowledge)(\/|$)/.test(path) ||
      (path === '/session' && materialsPanelRequest(search) !== null)
  },
  {
    key: 'capabilities',
    get label() {
      return interfaceCopy('能力市场');
    },
    get title() {
      return interfaceCopy('能力市场');
    },
    href: marketPluginsPath,
    icon: 'capabilities',
    // Same retirement for the market: its main tab lives on /session?market=.
    matches: (path: string, search: string) =>
      /^\/(market|plugins|skills|maas)(\/|$)/.test(path) ||
      path === '/profile/model-access' ||
      (path === '/session' && marketPanelRequest(search) !== null)
  },
  {
    key: 'automation',
    get label() {
      return interfaceCopy('自动化');
    },
    get title() {
      return interfaceCopy('自动化任务');
    },
    href: '/automations',
    icon: 'automation',
    matches: (path: string) => path.startsWith('/automations')
  }
];

export const workspaceNavMoreEntries: readonly WorkspaceNavEntry[] = [];

/** Phone bottom bar display aliases; identity still comes from the catalog. */
export const workspaceMobileNav = {
  sessions: {
    get label() {
      return interfaceCopy('会话');
    },
    get title() {
      return interfaceCopy('会话');
    },
    Icon: spectrumIcons.chat,
    matches: homeMatches
  },
  applications: {
    get label() {
      return interfaceCopy('应用');
    },
    get title() {
      return interfaceCopy('全部应用');
    },
    Icon: spectrumIcons.application
  },
  account: {
    get label() {
      return interfaceCopy('我的');
    },
    get title() {
      return interfaceCopy('个人中心');
    },
    Icon: spectrumIcons.profile
  }
} as const;

export function isWorkspaceHomePath(pathname: string, search = ''): boolean {
  return homeMatches(pathname, search);
}
