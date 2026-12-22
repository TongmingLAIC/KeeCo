import { Boxes, Globe2, MonitorCog, WalletCards } from 'lucide-react';
import { describe, expect, it, vi } from 'vitest';
import { tenantMenu, testRegistry } from './fixtures.test-support';
import { createMenuRegistry, registryForScopes } from './registry';
import {
  defaultApplicationForScope,
  normalizeManagementPathname,
  resolveManagementRoute
} from './resolve';
import {
  firstAccessiblePage,
  visibleApplicationsForScope,
  visibleManagementApplications,
  visiblePages
} from './visibility';
import { searchMenuGroups } from '@keeco/shared/menu/search';
import {
  accessibleEntryLocation,
  defaultMenuPreferences,
  pageLocation,
  registryEntryLocation
} from './preferences';

const { countRegistryPages, menuApplicationById, menuApplications, menuGroups } = testRegistry;
const adminRoles = ['system_admin'];
const tenantAdminRoles = ['tenant_admin'];
const memberRoles = ['member'];

it.each(['web', 'desktop'])(
  'selects account pages by identity rather than the %s UI',
  (surface) => {
    const application = menuApplicationById('personal.center')!;
    const access = { signedIn: true, roles: [] };
    try {
      vi.stubGlobal(
        'keecoHost',
        surface === 'desktop' ? { version: 1, getStatus: vi.fn(), onStatus: vi.fn() } : undefined
      );
      expect(visiblePages(application, access).some((page) => page.id === 'billing')).toBe(true);
      expect(
        visiblePages(application, { ...access, localOwner: true }).some((page) =>
          ['token', 'billing'].includes(page.id)
        )
      ).toBe(false);
      expect(
        application.pages.some((page) => ['delegations', 'exit', 'downloads'].includes(page.id))
      ).toBe(false);
    } finally {
      vi.unstubAllGlobals();
    }
  }
);

function context(roles: string[], tenantId = 'tenant-0001') {
  return { signedIn: true, roles, tenantId, managementEnabled: true };
}

describe('application use surface', () => {
  it('keeps an installed menu and its permissions on the same enterprise grant', () => {
    const grants = [
      { tenantId: 'a', roles: memberRoles, menu: tenantMenu },
      { tenantId: 'b', roles: tenantAdminRoles }
    ];
    const app = { ...context(tenantAdminRoles), managementScopes: grants };
    expect(visibleManagementApplications(app).map(({ scope }) => scope)).toEqual(['personal']);
    expect(resolveManagementRoute('/tenant/users', registryForScopes(grants, 'b'))).toBeNull();
    expect(resolveManagementRoute('/tenant/roles', registryForScopes(grants, 'a'))?.pageId).toBe(
      'users'
    );
    expect(resolveManagementRoute('/tenant/users', registryForScopes([]))).toBeNull();
  });
  it.each([adminRoles, tenantAdminRoles, memberRoles].map((roles) => ({ roles })))(
    'never exposes management for roles $roles',
    ({ roles }) => {
      const app = { ...context(roles), managementEnabled: false };
      expect(visibleApplicationsForScope(testRegistry, 'platform', app)).toEqual([]);
      expect(visibleApplicationsForScope(testRegistry, 'tenant', app)).toEqual([]);
      expect(visibleApplicationsForScope(testRegistry, 'personal', app)).not.toEqual([]);
      expect(
        registryEntryLocation(testRegistry, 'platform.tenants', app, {
          lastLocation: '/center/workspaces'
        })
      ).toBeNull();
    }
  );
  it('does not infer the Web management capability from an administrator role', () => {
    expect(
      visibleApplicationsForScope(testRegistry, 'tenant', {
        signedIn: true,
        roles: tenantAdminRoles,
        tenantId: 'tenant-0001'
      })
    ).toEqual([]);
  });
});

describe('complete management menu registry', () => {
  it.each([
    ['Globe2', Globe2],
    ['MonitorCog', MonitorCog],
    ['WalletCards', WalletCards],
    ['unknown', Boxes],
    ['constructor', Boxes]
  ] as const)('resolves installed console menu icon %s', (icon, expected) => {
    const app = { ...tenantMenu.applications[0], icon };
    const registry = createMenuRegistry([{ ...tenantMenu, applications: [app] }]);
    expect(registry.menuApplicationById(app.id)?.icon.glyph).toBe(expected);
  });

  it('keeps memory in its existing work application instead of personal-center submenus', () => {
    expect(menuApplicationById('personal.center')!.pages.map((page) => page.id)).toEqual([
      'overview',
      'token',
      'billing',
      'model-access',
      'api-keys',
      'devices'
    ]);
    expect(
      menuGroups.filter((group) => group.applicationIds.includes('memory')).map(({ id }) => id)
    ).toEqual(['group.work']);
  });

  it('keeps application and page ids unique', () => {
    const applicationIds = menuApplications.map((application) => application.id);
    expect(new Set(applicationIds).size).toBe(applicationIds.length);
    for (const application of menuApplications) {
      const pageIds = application.pages.map((page) => page.id);
      expect(pageIds.length).toBeGreaterThan(0);
      expect(new Set(pageIds).size).toBe(pageIds.length);
    }
  });

  it('splits the catalog into 8 platform, 9 tenant and 1 personal applications', () => {
    expect(menuApplications).toHaveLength(18);
    expect(countRegistryPages()).toBe(44);
    expect(menuApplications.filter(({ scope }) => scope === 'platform')).toHaveLength(8);
    expect(menuApplications.filter(({ scope }) => scope === 'tenant')).toHaveLength(9);
    expect(menuApplications.filter(({ scope }) => scope === 'personal')).toHaveLength(1);
  });

  it('references every application from exactly one menu group', () => {
    const registryIds = menuApplications.map(({ id }) => id);
    const grouped = menuGroups.flatMap(({ applicationIds }) => applicationIds);
    for (const id of registryIds) expect(grouped).toContain(id);
    const managementGrouped = grouped.filter((id) => id.includes('.'));
    expect(new Set(managementGrouped).size).toBe(managementGrouped.length);
  });

  it('requires workspace.access and a tenant context for every tenant application', () => {
    for (const application of menuApplications.filter(({ scope }) => scope === 'tenant')) {
      expect(application.entrancePermissions).toEqual(['workspace.access']);
      expect(application.requiresTenant).toBe(true);
    }
  });
});

describe('management route resolution', () => {
  it('resolves every registered page to its own application and page', () => {
    for (const application of menuApplications) {
      for (const page of application.pages) {
        const absolute =
          application.scope === 'tenant'
            ? page.path
              ? `/tenant/${page.path}`
              : '/tenant'
            : application.scope === 'platform'
              ? page.path
                ? `/center/${page.path}`
                : '/center'
              : page.path;
        const resolution = resolveManagementRoute(absolute, testRegistry);
        expect(resolution, absolute).not.toBeNull();
        expect(resolution!.applicationId).toBe(application.id);
        expect(resolution!.pageId).toBe(page.id);
      }
    }
  });

  it('prefers the longer submenu path so 运行监控 is not swallowed by 智能体管理', () => {
    const resolution = resolveManagementRoute('/tenant/agent/observability', testRegistry);
    expect(resolution?.applicationId).toBe('tenant.monitoring');
    expect(resolution?.pageId).toBe('observability');
    expect(resolveManagementRoute('/tenant/agent', testRegistry)?.pageId).toBe('agent-center');
  });

  it('keeps detail and editor routes inside their owning submenu page', () => {
    expect(resolveManagementRoute('/tenant/models/new', testRegistry)).toEqual(
      expect.objectContaining({ applicationId: 'tenant.models-and-providers', pageId: 'models' })
    );
    expect(resolveManagementRoute('/tenant/workflow', testRegistry)).toEqual(
      expect.objectContaining({ applicationId: 'tenant.agent-apps', pageId: 'workflows' })
    );
    expect(resolveManagementRoute('/tenant/agent/studio', testRegistry)).toEqual(
      expect.objectContaining({ applicationId: 'tenant.agent-apps', pageId: 'agent-center' })
    );
    expect(resolveManagementRoute('/tenant/traces/detail', testRegistry)).toEqual(
      expect.objectContaining({ applicationId: 'tenant.monitoring', pageId: 'traces' })
    );
    expect(resolveManagementRoute('/tenant/traces/span', testRegistry)).toEqual(
      expect.objectContaining({ applicationId: 'tenant.monitoring', pageId: 'traces' })
    );
  });

  it('resolves old bookmarks and plugin shortcuts to the same workspace pages', () => {
    expect(normalizeManagementPathname('/admin/tenant/users', testRegistry)).toBe('/tenant/users');
    expect(normalizeManagementPathname('/platform/workspaces', testRegistry)).toBe(
      '/center/workspaces'
    );
    expect(resolveManagementRoute('/console/users?tid=enterprise', testRegistry)).toEqual(
      resolveManagementRoute('/tenant/users', testRegistry)
    );
    expect(resolveManagementRoute('/admin/center/model-specs', testRegistry)).toEqual(
      expect.objectContaining({ applicationId: 'platform.ai-resources', pageId: 'model-specs' })
    );
  });

  it.each([
    ['/tenant/gateway-requests', '/tenant/traces'],
    ['/tenant/roles', '/tenant/users'],
    ['/tenant/sso', '/tenant/enterprise-integration'],
    ['/tenant/runtime-policy', '/tenant/sandboxes'],
    ['/tenant/agent/sorcestudio', '/tenant/agent/source-studio'],
    ['/center/tenants', '/center/workspaces'],
    ['/center/feishu-app', '/center/login-hosts']
  ])('keeps legacy %s in the destination window', (legacy, destination) => {
    expect(resolveManagementRoute(legacy, testRegistry)).toEqual(
      resolveManagementRoute(destination, testRegistry)
    );
    expect(resolveManagementRoute(`/admin${legacy}`, testRegistry)).toEqual(
      resolveManagementRoute(destination, testRegistry)
    );
  });

  it('matches tenant subpages by path prefix (e.g. team details)', () => {
    const resolution = resolveManagementRoute('/tenant/teams/team-1/members', testRegistry);
    expect(resolution).toEqual(
      expect.objectContaining({ applicationId: 'tenant.organization', pageId: 'teams' })
    );
  });

  it('resolves management pages while leaving work surfaces alone', () => {
    expect(resolveManagementRoute('/files', testRegistry)).toBeNull();
    expect(resolveManagementRoute('/tenant/quotas', testRegistry)?.applicationId).toBe(
      'tenant.cost-governance'
    );
    expect(resolveManagementRoute('/center', testRegistry)?.applicationId).toBe(
      'platform.overview'
    );
    expect(resolveManagementRoute('/session', testRegistry)).toBeNull();
    expect(defaultApplicationForScope('platform', testRegistry)).toBe('platform.overview');
  });
});

describe('permission aggregation', () => {
  it('shows workspace members the open tenant pages and hides protected ones', () => {
    // team_owner 持有 workspace.access，但没有 user.create / api.manage / audit.view。
    const owner = context(['team_owner']);
    const visible = new Set(
      visibleApplicationsForScope(testRegistry, 'tenant', owner).flatMap((application) =>
        visiblePages(application, owner).map((page) => page.id)
      )
    );
    expect(visible.has('overview')).toBe(true);
    expect(visible.has('endpoints')).toBe(true);
    expect(visible.has('gateway-security')).toBe(false);
    expect(visible.has('users')).toBe(false);
    expect(visible.has('audit')).toBe(false);
  });

  it('opens model requests for usage admins even after a previous session monitor visit', () => {
    const usage = context(['usage_admin'], 't1');
    const monitoring = menuApplicationById('tenant.monitoring')!;
    expect(visiblePages(monitoring, usage).map(({ id }) => id)).toEqual(['traces']);
    expect(
      registryEntryLocation(testRegistry, monitoring.id, usage, {
        lastLocation: '/tenant/session-monitor?tid=t1'
      })
    ).toBe('/tenant/traces?tid=t1');
  });

  it('hides the whole platform group without platform permissions', () => {
    expect(
      visibleApplicationsForScope(testRegistry, 'platform', context(tenantAdminRoles))
    ).toEqual([]);
  });

  it('lets an audit-only operator see only the platform audit application', () => {
    const auditor = context(['platform_auditor']);
    const applications = visibleApplicationsForScope(testRegistry, 'platform', auditor);
    expect(applications.map(({ id }) => id)).toEqual(['platform.audit']);
    expect(firstAccessiblePage(applications[0], auditor)).toMatchObject({
      id: 'audit',
      path: 'audit'
    });
  });

  it.each(['gateway-security', 'service-accounts'])(
    'requires api.manage to show %s in the tenant models menu',
    (pageId) => {
      const models = menuApplicationById('tenant.models-and-providers')!;
      expect(visiblePages(models, context(['api_admin'])).map(({ id }) => id)).toContain(pageId);
      expect(visiblePages(models, context(['model_admin'])).map(({ id }) => id)).not.toContain(
        pageId
      );
    }
  );

  it('hides organization administration when the management scope is not an organization', () => {
    const access = (kind: 'personal' | 'team' | 'organization') => ({
      signedIn: true,
      roles: tenantAdminRoles,
      managementEnabled: true,
      managementScopes: [
        { tenantId: 'tenant-0001', roles: tenantAdminRoles, kind, menu: tenantMenu }
      ]
    });
    const grants = (kind: 'personal' | 'team' | 'organization') =>
      visibleManagementApplications(access(kind)).map(({ id }) => id);
    const settings = menuApplicationById('tenant.settings')!;
    expect(visiblePages(settings, access('personal')).map((page) => page.id)).toEqual(['tags']);
    expect(visiblePages(settings, access('organization')).map((page) => page.id)).toContain(
      'enterprise-integration'
    );
    const audit = menuApplicationById('tenant.audit')!;
    expect(visiblePages(audit, access('personal')).map((page) => page.id)).not.toContain(
      'resource-grants'
    );
    for (const kind of ['team', 'organization'] as const)
      expect(visiblePages(audit, access(kind)).map((page) => page.id)).toContain('resource-grants');
    expect(grants('personal')).not.toContain('tenant.organization');
    expect(grants('team')).not.toContain('tenant.organization');
    expect(grants('organization')).toContain('tenant.organization');
    expect(grants('personal')).toContain('tenant.overview');
  });

  it('hides tenant applications without a tenant context', () => {
    expect(
      visibleApplicationsForScope(testRegistry, 'tenant', {
        signedIn: true,
        roles: tenantAdminRoles
      })
    ).toEqual([]);
  });
});

describe('menu search', () => {
  const groups = menuGroups.map((group) => ({
    group,
    applications: group.applicationIds.flatMap((id) => {
      const application = menuApplicationById(id);
      return application ? [application] : [];
    })
  }));

  it('finds submenus by alias and reports the source path', () => {
    const matches = searchMenuGroups(groups, '语音');
    const pageMatch = matches.find(({ kind }) => kind === 'page');
    expect(pageMatch).toEqual(
      expect.objectContaining({
        applicationId: 'tenant.models-and-providers',
        pageId: 'speech-recognition',
        sourcePath: 'AI 与应用管理 → 模型与供应商 → 语音识别'
      })
    );
  });

  it('matches legacy aliases such as “API 网关路由” case-insensitively', () => {
    const matches = searchMenuGroups(groups, 'api 网关路由');
    expect(matches.some(({ pageId }) => pageId === 'endpoints')).toBe(true);
  });

  it('finds the platform isolation page by its former name', () => {
    const matches = searchMenuGroups(groups, '沙箱').filter(({ kind }) => kind === 'page');
    expect(matches.map(({ sourcePath }) => sourcePath)).toEqual([
      '运行与审计 → 运行与运维 → 隔离环境'
    ]);
    expect(searchMenuGroups(groups, '')).toEqual([]);
  });

  it('does not return pages the identity cannot access', () => {
    const memberGroups = [
      {
        group: { id: 'group.tenant', name: '控制台' },
        applications: visibleApplicationsForScope(testRegistry, 'tenant', context(memberRoles))
      }
    ];
    expect(searchMenuGroups(memberGroups, '审计')).toEqual([]);
  });
});

describe('menu preferences and entry locations', () => {
  it('starts with empty menu preferences', () => {
    expect(defaultMenuPreferences()).toMatchObject({ pinned: [], order: {}, lastPages: {} });
  });

  it('builds tenant page locations with the active tenant id', () => {
    const models = menuApplicationById('tenant.models-and-providers')!;
    expect(pageLocation(models, { path: 'models' }, 'tenant-1')).toBe(
      '/tenant/models?tid=tenant-1'
    );
    expect(pageLocation(menuApplicationById('tenant.overview')!, { path: '' }, 'tenant-1')).toBe(
      '/tenant?tid=tenant-1'
    );
    expect(pageLocation(menuApplicationById('personal.center')!, { path: '/profile/token' })).toBe(
      '/profile/token'
    );
  });

  it('falls back to the first accessible page when the last page lost permission', () => {
    const organization = menuApplicationById('tenant.organization')!;
    const member = context(memberRoles);
    // member 没有 workspace.access，整个应用不可访问 → null。
    expect(accessibleEntryLocation(organization, member)).toBeNull();
    // api_admin 无 user.create，无法回到“用户管理” → 第一个可访问页面“团队与成员”。
    // 回退页的租户参数来自访问上下文的 tenantId，而不是旧入口的查询串。
    const apiAdmin = context(['api_admin']);
    expect(
      registryEntryLocation(testRegistry, 'tenant.organization', apiAdmin, {
        lastLocation: '/tenant/users?tid=t1'
      })
    ).toBe('/tenant/teams?tid=tenant-0001');
    // 仍可访问的最近页面原样恢复。
    expect(
      registryEntryLocation(testRegistry, 'tenant.organization', apiAdmin, {
        lastLocation: '/tenant/teams?tid=t1'
      })
    ).toBe('/tenant/teams?tid=t1');
  });

  it('restores the last accessible page for the same application', () => {
    const location = registryEntryLocation(testRegistry, 'tenant.monitoring', context(adminRoles), {
      lastLocation: '/tenant/traces/detail?request=r1&tid=t1'
    });
    expect(location).toBe('/tenant/traces/detail?request=r1&tid=t1');
  });

  it('keeps old monitoring bookmarks out of the resource menu when reopening it', () => {
    expect(
      resolveManagementRoute('/console/session-monitor?tid=t1', testRegistry)?.applicationId
    ).toBe('tenant.monitoring');
    expect(
      registryEntryLocation(testRegistry, 'tenant.agent-apps', context(adminRoles, 't1'), {
        lastLocation: '/tenant/agent/observability?tid=t1'
      })
    ).toBe('/tenant/agent?tid=t1');
  });

  it('appends the tenant scope to stored locations that lack one', () => {
    const location = registryEntryLocation(
      testRegistry,
      'tenant.settings',
      context(adminRoles, 'tenant-9'),
      {
        lastLocation: '/tenant/tags'
      }
    );
    expect(location).toBe('/tenant/tags?tid=tenant-9');
  });

  it('preserves platform and personal routes without injecting the console tenant', () => {
    expect(
      registryEntryLocation(testRegistry, 'platform.tenants', context(adminRoles, 'tenant-9'), {
        lastLocation: '/center/workspaces'
      })
    ).toBe('/center/workspaces');
    expect(
      registryEntryLocation(testRegistry, 'personal.center', context(memberRoles, 'tenant-9'), {
        lastLocation: '/profile/token?span=month'
      })
    ).toBe('/profile/token?span=month');
  });
});
