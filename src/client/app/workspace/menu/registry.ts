import { interfaceCopy } from '@keeco/shared/interfaceCopy';
import { applicationCatalog } from '@keeco/shared/applications/catalog';
import {
  Activity,
  Bot,
  Boxes,
  Building2,
  ChartColumn,
  Gauge,
  Globe2,
  MonitorCog,
  Palette,
  ScrollText,
  Settings,
  ShieldCheck,
  UserRoundCog,
  WalletCards
} from 'lucide-react';
import type {
  ApplicationPage,
  DesktopMenuApplication,
  DesktopMenuGroup,
  ManagementScope,
  ConsoleMenuApplication,
  ConsoleMenu,
  MenuAccessContext,
  MenuIconDescriptor
} from '@keeco/shared/menu/types';

const personalApplications: DesktopMenuApplication[] = [
  {
    id: 'personal.center',
    get name() {
      return applicationCatalog.profile.name;
    },
    get description() {
      return applicationCatalog.profile.description;
    },
    scope: 'personal',
    icon: { glyph: applicationCatalog.profile.icon },
    pages: [
      {
        id: 'overview',
        get label() {
          return interfaceCopy('概览');
        },
        path: '/profile',
        aliases: ['个人概览', '账户']
      },
      {
        id: 'token',
        get label() {
          return interfaceCopy('Token 用量');
        },
        path: '/profile/token',
        accountOnly: true,
        aliases: ['Token', '令牌用量']
      },
      {
        id: 'billing',
        get label() {
          return interfaceCopy('费用账单');
        },
        path: '/profile/billing',
        accountOnly: true,
        aliases: ['账单', '费用']
      },
      {
        id: 'model-access',
        get label() {
          return interfaceCopy('模型接入');
        },
        path: '/profile/model-access',
        aliases: ['个人模型']
      },
      {
        id: 'api-keys',
        label: 'API Keys',
        path: '/profile/api-keys',
        aliases: ['API Key', '密钥']
      },
      {
        id: 'devices',
        get label() {
          return interfaceCopy('登录设备');
        },
        path: '/profile/devices',
        accountOnly: true,
        aliases: ['设备管理', '主设备', '在线设备']
      }
    ]
  }
];

const glyphs: Record<string, MenuIconDescriptor['glyph']> = {
  Activity,
  Bot,
  Boxes,
  Building2,
  ChartColumn,
  Gauge,
  Globe2,
  MonitorCog,
  Palette,
  ScrollText,
  Settings,
  ShieldCheck,
  UserRoundCog,
  WalletCards
};

export function createMenuRegistry(menus: readonly ConsoleMenu[]) {
  const applications = new Map<string, ConsoleMenuApplication>();
  const aliases: Record<string, string> = Object.create(null);
  for (const menu of menus) {
    for (const app of menu.applications) {
      if (applications.has(app.id)) continue;
      const glyph = Object.hasOwn(glyphs, app.icon) ? glyphs[app.icon] : Boxes;
      applications.set(app.id, { ...app, icon: { glyph } });
    }
    Object.assign(aliases, menu.aliases);
  }
  const consoleApplications = [...applications.values()];

  function groupApplications(group: ConsoleMenuApplication['group']) {
    return consoleApplications
      .filter((app) => app.group === group)
      .sort((a, b) => a.order - b.order)
      .map(({ id }) => id);
  }

  const menuApplications: DesktopMenuApplication[] = [
    ...consoleApplications,
    ...personalApplications
  ];

  /**
   * 按功能范畴组织的展示目录；工作应用、个人中心优先。分组可以混合不同
   * 管理范围，权限与路由仍由各应用的 scope 决定。系统入口引用现有桌面应用 ID。
   */
  const menuGroups: DesktopMenuGroup[] = [
    {
      id: 'group.work',
      name: '工作应用',
      applicationIds: [
        'files',
        'knowledge',
        'memory',
        'agents',
        'matters',
        'market',
        'session',
        'automation',
        'conversion'
      ]
    },
    {
      id: 'group.personal',
      name: '个人中心',
      applicationIds: ['personal.center', 'settings', 'notifications']
    },
    {
      id: 'group.overview',
      name: '运营总览',
      applicationIds: groupApplications('overview')
    },
    {
      id: 'group.organization',
      name: '组织与空间',
      applicationIds: groupApplications('organization')
    },
    {
      id: 'group.ai',
      name: 'AI 与应用管理',
      applicationIds: groupApplications('ai')
    },
    {
      id: 'group.cost',
      name: '用量与成本',
      applicationIds: groupApplications('cost')
    },
    {
      id: 'group.operations',
      name: '运行与审计',
      applicationIds: groupApplications('operations')
    },
    {
      id: 'group.site',
      name: '设置',
      applicationIds: groupApplications('site')
    }
  ];

  function menuApplicationById(id: string): DesktopMenuApplication | undefined {
    return menuApplications.find((application) => application.id === id);
  }

  function menuApplicationsForScope(scope: ManagementScope): DesktopMenuApplication[] {
    return menuApplications.filter((application) => application.scope === scope);
  }

  /** 注册表页面总数——结构校验与验收统计用。 */
  function countRegistryPages(): number {
    return menuApplications.reduce((total, application) => total + application.pages.length, 0);
  }

  return {
    menuApplications,
    menuGroups,
    aliases,
    menuApplicationById,
    menuApplicationsForScope,
    countRegistryPages
  };
}

export type MenuRegistry = ReturnType<typeof createMenuRegistry>;
export const personalRegistry = createMenuRegistry([]);

export function registryForScopes(
  scopes: MenuAccessContext['managementScopes'],
  tenantId?: string
) {
  if (!scopes?.length) return personalRegistry;
  return createMenuRegistry(
    scopes.flatMap((scope) => {
      if (!scope.menu || (tenantId !== undefined && scope.tenantId !== tenantId)) return [];
      const expected = scope.tenantId ? 'tenant' : 'platform';
      const prefix = scope.tenantId ? '/tenant' : '/center';
      return [
        {
          applications: scope.menu.applications.filter(
            (app) => app.scope === expected && app.id.startsWith(expected + '.')
          ),
          aliases: Object.fromEntries(
            Object.entries(scope.menu.aliases).filter(
              ([from, to]) =>
                from.startsWith(prefix + '/') && (to === prefix || to.startsWith(prefix + '/'))
            )
          )
        }
      ];
    })
  );
}

export type { ApplicationPage, DesktopMenuApplication, DesktopMenuGroup };
