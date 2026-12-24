import { act, render, screen } from '@testing-library/react';
import { Suspense } from 'react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { MemoryRouter, matchRoutes } from 'react-router-dom';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { buildCenterNavigation } from '@keeco/plugins/platform-console/client/navigation';
import { buildTenantNavigation } from '@keeco/plugins/tenant-console/client/navigation';
import {
  getAdminMenuLayout,
  findAdminMenuParent
} from '@keeco/plugins/console-ui/client/shells/AdminConsoleMenu';
import { createPlatformConsoleRoutes } from '@keeco/plugins/platform-console/client/routes';
import { createTenantConsoleRoutes } from '@keeco/plugins/tenant-console/client/routes';
import { testRegistry } from '../app/workspace/menu/fixtures.test-support';
import zhCN from '../shared/locales/zh-CN.json';

const adminRouteChildren = [createPlatformConsoleRoutes(), createTenantConsoleRoutes()].flatMap(
  ({ paths, element, pages }) => paths.map((path) => ({ path, element, children: pages }))
);

const auth = vi.hoisted(() => ({ permissions: [] as string[] }));
vi.mock('@keeco/shared/auth', () => ({
  useAuth: () => ({ user: { roles: auth.permissions } }),
  useCan: (permission: string) => auth.permissions.includes(permission),
  hasPermission: (roles: string[], permission: string) => roles.includes(permission)
}));
vi.mock('@keeco/components/advanced/auth/ExternalRedirect', async (importOriginal) => {
  const actual =
    await importOriginal<typeof import('@keeco/components/advanced/auth/ExternalRedirect')>();
  return { ...actual, ExternalRedirect: () => null };
});

vi.mock('@keeco/shared/hooks', () => ({
  usePlatformUsage: () => ({ error: new Error('暂时无法读取统计'), refetch: vi.fn() }),
  usePlatformServiceMonitor: () => ({ error: new Error('暂时无法读取服务'), refetch: vi.fn() }),
  useSandboxFleet: () => ({ error: new Error('暂时无法读取隔离环境'), refetch: vi.fn() }),
  useTenants: () => ({
    data: [],
    isLoading: false,
    error: null,
    refetch: vi.fn()
  }),
  useTenantQuota: () => ({ error: new Error('暂时无法读取预算'), refetch: vi.fn() }),
  useTenantUsage: () => ({ error: null, refetch: vi.fn() }),
  useQuotaRisks: () => ({ error: null, refetch: vi.fn() }),
  useUpdateTenantQuota: () => ({ mutateAsync: vi.fn(), isPending: false }),
  useCreateTenant: () => ({
    mutateAsync: vi.fn(),
    isPending: false
  })
}));

vi.mock('@keeco/components/advanced/auth/RequirePermission', async (importOriginal) => {
  const actual =
    await importOriginal<typeof import('@keeco/components/advanced/auth/RequirePermission')>();
  return {
    ...actual,
    RequirePermission: ({ children, perm }: { children: React.ReactNode; perm: string }) =>
      auth.permissions.includes(perm) ? children : <div>无权访问</div>
  };
});

vi.mock('@keeco/components/advanced/auth/RequireAnyPermission', async (importOriginal) => {
  const actual =
    await importOriginal<typeof import('@keeco/components/advanced/auth/RequireAnyPermission')>();
  return {
    ...actual,
    RequireAnyPermission: ({ children, perms }: { children: React.ReactNode; perms: string[] }) =>
      perms.some((perm) => auth.permissions.includes(perm)) ? children : <div>无权访问</div>
  };
});

describe('management menu availability', () => {
  beforeEach(() => {
    auth.permissions = [];
  });

  it('shows every navigation entry once, grouping only groups with several entries', () => {
    const t = (key: string) => key;
    const center = getAdminMenuLayout(buildCenterNavigation(), t);
    const tenant = getAdminMenuLayout(buildTenantNavigation('tenant-a'), t);
    const shape = (layout: typeof center) =>
      layout.map((node) =>
        'itemKey' in node
          ? node.label
          : `${node.label}: ${node.children.map((c) => c.label).join(', ')}`
      );
    expect(shape(center)).toEqual([
      '首页',
      '企业',
      '模型规格',
      '运行与运维: 服务实例, 隔离环境',
      '用量分析',
      '审计日志',
      '平台设置: 域名与登录, 网站外观'
    ]);
    expect(shape(tenant)).toEqual([
      '首页',
      '模型与供应商: 供应商, 模型, 模型服务, 服务账号, 网关安全, 语音识别',
      '智能体与应用: 智能体, 工作流, 插件, 技能',
      '监控与排障: 运行监控, 会话监控, 模型请求',
      '组织与访问: 成员, 团队, 登录记录',
      '设备与终端: 浏览器与桌面, 浏览器端点, 共享设备, 节点配对, 电脑操作',
      '用量与成本: 用量分析, 预算与配额, 汇率',
      '安全与审计: 资源授权, 审计日志',
      '企业设置: 企业集成, 标签'
    ]);
    const visible = buildTenantNavigation('tenant-a').filter((item) =>
      ['overview', 'usage', 'audit'].includes(item.key)
    );
    expect(shape(getAdminMenuLayout(visible, t))).toEqual(['首页', '用量分析', '审计日志']);
  });

  it('keeps desktop and console identities in sync and distinguishes parent and child icons', () => {
    const translation = (key: string) =>
      key
        .split('.')
        .reduce<unknown>((node, part) => (node as Record<string, unknown>)?.[part], zhCN);
    for (const [scope, items] of [
      ['platform', buildCenterNavigation()],
      ['tenant', buildTenantNavigation('tenant-a')]
    ] as const) {
      const menu = new Map(
        items.map((item) => {
          expect(translation(item.i18nKey)).toBe(item.fallbackLabel);
          const path = item.to.split('?')[0].replace(/^\/(center|tenant)\/?/, '');
          return [path, item] as const;
        })
      );
      const layout = getAdminMenuLayout(items, (key) => key);
      const applications = testRegistry.menuApplicationsForScope(scope);
      expect(applications.flatMap((app) => app.pages)).toHaveLength(items.length);
      for (const app of applications) {
        const pages = app.pages.map((page) => {
          const item = menu.get(page.path)!;
          expect(item.fallbackLabel).toBe(page.label);
          return item;
        });
        if (pages.length === 1) {
          expect(app.icon.glyph).toBe(pages[0].icon);
          continue;
        }
        const group = findAdminMenuParent(layout, pages[0].key)!;
        expect(app.icon.glyph).toBe(group.icon);
        expect(new Set([group.icon, ...pages.map((item) => item.icon)]).size).toBe(
          pages.length + 1
        );
      }
    }
  });

  it.each([
    '/center/risks',
    '/center/capacity',
    '/center/observability',
    '/center/runtime-events',
    '/tenant/risks',
    '/tenant/instances',
    '/tenant/sandboxes',
    '/tenant/capacity',
    '/tenant/observability',
    '/tenant/runtime-events',
    '/tenant/default-password',
    '/tenant/runtime-policy',
    '/tenant/websearch'
  ])('does not route the removed page %s', (path) => {
    expect(matchRoutes(adminRouteChildren, path)).toBeNull();
  });

  it.each([
    ['/center/instances', 'tenant.manage', '服务清单加载失败'],
    ['/center/usage', 'tenant.manage', '平台用量读取失败'],
    ['/center/sandboxes', 'tenant.manage', '暂时无法读取运行状态'],
    ['/tenant/quotas?tid=tenant-a', 'quota.manage', '预算读取失败']
  ])('opens the dedicated page for %s', async (path, permission, expected) => {
    auth.permissions = [permission];
    const route = matchRoutes(adminRouteChildren, path)?.at(-1)?.route;
    const queryClient = new QueryClient();
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockRejectedValue(new Error('暂时无法读取服务'));
    try {
      render(
        <QueryClientProvider client={queryClient}>
          <MemoryRouter initialEntries={[path]}>
            <Suspense fallback={null}>{route?.element}</Suspense>
          </MemoryRouter>
        </QueryClientProvider>
      );
      await act(() => vi.dynamicImportSettled());
      expect(await screen.findByText(expected)).toBeTruthy();
    } finally {
      fetchSpy.mockRestore();
      queryClient.clear();
    }
  });

  it.each([
    '/center/instances',
    '/center/usage',
    '/platform/sandboxes',
    '/tenant/quotas',
    '/tenant/agent/observability',
    '/tenant/session-monitor',
    '/tenant/traces',
    '/tenant/traces/detail',
    '/tenant/traces/span',
    '/center/audit',
    '/tenant/audit',
    '/tenant/exchange-rates'
  ])('guards direct access to %s', (path) => {
    const route = matchRoutes(adminRouteChildren, path)?.at(-1)?.route;
    render(<MemoryRouter initialEntries={[path]}>{route?.element}</MemoryRouter>);
    expect(screen.getByText('无权访问')).toBeTruthy();
  });

  it.each([
    ['/center', 'workspace.access'],
    ['/platform', 'workspace.access'],
    ['/tenant', 'platform.audit.view'],
    ['/console', 'platform.audit.view']
  ])('keeps %s closed to operators of the other console', (path, permission) => {
    auth.permissions = [permission];
    const shell = matchRoutes(adminRouteChildren, path)?.[0].route;
    render(<MemoryRouter initialEntries={[path]}>{shell?.element}</MemoryRouter>);
    expect(screen.getByText('无权访问')).toBeTruthy();
  });
});
