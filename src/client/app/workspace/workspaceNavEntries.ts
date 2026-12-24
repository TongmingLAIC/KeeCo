import { hostCapability } from '@keeco/shared/host/hostCapabilities';
import { spectrumIcons } from '@keeco/shared/icons/SpectrumIcon';
import { interfaceCopy } from '@keeco/shared/interfaceCopy';
import type { WorkspaceRail } from '@keeco/shared/pluginUI/routes';
import { workspaceApplications } from '../plugins/workspaceApplications';
import { uniqueEntries } from '@keeco/shared/pluginUI/discovery';
import { marketPluginsPath } from '@keeco/shared/menu/marketRoutes';
import { applicationCatalog } from '@keeco/shared/applications/catalog';
import { materialArea } from './materialSections';

export interface WorkspaceNavEntry extends WorkspaceRail {
  key: string;
  label: string;
  title: string;
  href: string;
  matches: (path: string, search: string) => boolean;
}

const homeMatches = (path: string, search: string) =>
  ((path === '/' || path === '/desktop') && !new URLSearchParams(search).has('purpose')) ||
  /^\/session(\/|$)/.test(path);

export const workspaceHomeEntry: WorkspaceNavEntry = {
  key: 'home',
  order: 0,
  mobileIcon: 'home',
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

const coreEntries: WorkspaceNavEntry[] = [
  workspaceHomeEntry,
  {
    order: 30,
    mobileIcon: 'folder',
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
    order: 40,
    mobileIcon: 'knowledge',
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
    order: 50,
    mobileIcon: 'agent',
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
  }
];

const links = workspaceApplications.flatMap<WorkspaceNavEntry>(({ id, identity, rail, matches }) =>
  rail
    ? [
        {
          ...rail,
          key: id,
          href: identity.href,
          matches,
          get label() {
            return rail.label ? interfaceCopy(rail.label) : identity.name;
          },
          get title() {
            return identity.name;
          }
        }
      ]
    : []
);
export const workspaceNavEntries: readonly WorkspaceNavEntry[] = [
  ...uniqueEntries(
    'route.application.rail',
    [...coreEntries, ...links].map((entry) => [entry.key, entry] as const)
  ).values()
].sort((a, b) => a.order - b.order);

export function availableWorkspaceNavEntries() {
  return workspaceNavEntries.filter(({ requires }) => !requires || hostCapability(requires));
}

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
