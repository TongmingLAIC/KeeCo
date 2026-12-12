import { spectrumIcons } from '@keeco/shared/icons/SpectrumIcon';
import { interfaceCopy } from '@keeco/shared/interfaceCopy';
import type { NavigationIconName } from '@keeco/shared/icons/NavigationIcon';
import { marketPluginsPath } from '@keeco/shared/menu/marketRoutes';
import { applicationCatalog } from '@keeco/shared/applications/catalog';
import { materialArea } from './materialSections';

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
    label: applicationCatalog.kee.name,
    title: applicationCatalog.kee.name,
    href: applicationCatalog.kee.href,
    icon: 'agents',
    matches: (path) => path === applicationCatalog.kee.href
  },
  {
    key: 'projects',
    get label() {
      return interfaceCopy('项目');
    },
    get title() {
      return interfaceCopy('项目');
    },
    href: '/projects',
    icon: 'projects',
    matches: (path: string) => path === '/projects'
  },
  {
    key: 'files',
    get label() {
      return applicationCatalog.files.name;
    },
    get title() {
      return applicationCatalog.files.name;
    },
    href: applicationCatalog.files.href,
    icon: 'files',
    matches: (path, search) => materialArea(path, search) === 'files'
  },
  {
    key: 'knowledge',
    get label() {
      return applicationCatalog.knowledge.name;
    },
    get title() {
      return applicationCatalog.knowledge.name;
    },
    href: applicationCatalog.knowledge.href,
    icon: 'resources',
    matches: (path, search) => materialArea(path, search) === 'knowledge'
  },
  {
    key: 'capabilities',
    get label() {
      return interfaceCopy('能力');
    },
    get title() {
      return interfaceCopy('能力');
    },
    href: marketPluginsPath,
    icon: 'capabilities',
    matches: (path: string) =>
      /^\/(market|plugins|skills|maas)(\/|$)/.test(path) || path === '/profile/model-access'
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
