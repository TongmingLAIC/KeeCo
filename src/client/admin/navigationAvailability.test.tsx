import { fireEvent, render, screen } from '@testing-library/react';
import { Suspense } from 'react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { MemoryRouter, Route, Routes, matchRoutes } from 'react-router-dom';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { buildCenterNavigation, buildTenantNavigation } from './navigation';
import { getAdminMenuLayout } from './shells/AdminConsoleMenu';
import { adminRouteChildren } from './routes';
import { menuApplicationsForScope } from '../shared/menu/registry';
import zhCN from '../shared/locales/zh-CN.json';
import CenterLandingPage from './pages/center/CenterLandingPage';

const auth = vi.hoisted(() => ({ permissions: [] as string[], loadingTenants: false }));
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
    data: auth.loadingTenants ? undefined : [],
    isLoading: auth.loadingTenants,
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
    auth.loadingTenants = false;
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
      '模型与供应商: 供应商, 模型, 模型服务, 模型请求, 网关安全, 语音识别',
      '智能体与应用: 智能体, 工作流, 运行监控, 会话监控, 插件, 技能',
      '组织与访问: 成员, 团队, 登录记录',
      '设备与终端: 浏览器与桌面, 浏览器端点, 共享设备, 节点配对, 电脑操作',
      '用量与成本: 用量分析, 预算与配额, 汇率',
      '安全与审计: 能力策略, 审计日志',
      '企业设置: 企业集成, 标签'
    ]);
    const visible = buildTenantNavigation('tenant-a').filter((item) =>
      ['overview', 'usage', 'audit'].includes(item.key)
    );
    expect(shape(getAdminMenuLayout(visible, t))).toEqual(['首页', '用量分析', '审计日志']);
  });

  it('names every management page the same in the menu, its translation and the desktop registry', () => {
    const translation = (key: string) =>
      key
        .split('.')
        .reduce<unknown>((node, part) => (node as Record<string, unknown>)?.[part], zhCN);
    for (const [scope, items] of [
      ['platform', buildCenterNavigation()],
      ['tenant', buildTenantNavigation('tenant-a')]
    ] as const) {
      const menu = items.map((item) => {
        expect(translation(item.i18nKey)).toBe(item.fallbackLabel);
        const path = item.to.split('?')[0].replace(/^\/(center|tenant)\/?/, '');
        return `${path}=${item.fallbackLabel}`;
      });
      const registry = menuApplicationsForScope(scope).flatMap((application) =>
        application.pages.map((page) => `${page.path}=${page.label}`)
      );
      expect(registry.sort()).toEqual(menu.sort());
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
    ['/center/sandboxes', 'tenant.manage', '隔离环境加载失败'],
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
    '/center/audit',
    '/tenant/audit',
    '/tenant/exchange-rates'
  ])('guards direct access to %s', (path) => {
    const route = matchRoutes(adminRouteChildren, path)?.at(-1)?.route;
    render(<MemoryRouter initialEntries={[path]}>{route?.element}</MemoryRouter>);
    expect(screen.getByText('无权访问')).toBeTruthy();
  });

  it.each([
    [['platform.catalog.manage'], '/center/model-specs'],
    [['platform.audit.view'], '/center/audit']
  ] as const)('lands on an available page for %j', (permissions, expected) => {
    auth.permissions = [...permissions];
    render(
      <MemoryRouter initialEntries={['/center']}>
        <Routes>
          <Route path="/center" element={<CenterLandingPage />} />
          <Route path={expected} element={<div>可访问的平台页面</div>} />
        </Routes>
      </MemoryRouter>
    );
    expect(screen.getByText('可访问的平台页面')).toBeTruthy();
  });

  it('restores the account scroll position after the enterprise list loads and remembers scrolling', () => {
    auth.permissions = ['tenant.manage'];
    auth.loadingTenants = true;
    const key = 'keeco.platform-home.scroll:';
    sessionStorage.setItem(key, '240');
    const overview = () => (
      <MemoryRouter initialEntries={['/center']}>
        <div className="console-page-scroll">
          <CenterLandingPage />
        </div>
      </MemoryRouter>
    );
    const view = render(overview());
    const scroller = view.container.querySelector<HTMLElement>('.console-page-scroll')!;
    expect(scroller.scrollTop).toBe(0);
    auth.loadingTenants = false;
    view.rerender(overview());
    expect(scroller.scrollTop).toBe(240);
    scroller.scrollTop = 160;
    fireEvent.scroll(scroller);
    expect(sessionStorage.getItem(key)).toBe('160');
    sessionStorage.removeItem(key);
  });

  it('keeps the platform operator on the overview instead of redirecting to tenants', () => {
    auth.permissions = ['tenant.manage'];
    render(
      <MemoryRouter initialEntries={['/center']}>
        <CenterLandingPage />
      </MemoryRouter>
    );
    expect(screen.getByRole('heading', { name: '企业' })).toBeTruthy();
    expect(screen.getByRole('link', { name: '全部企业' }).getAttribute('href')).toBe(
      '/center/workspaces'
    );
    expect(screen.getByRole('heading', { name: '用量读取失败' })).toBeTruthy();
    expect(screen.getByText('节点运行状态暂不可用')).toBeTruthy();
    expect(screen.getByRole('heading', { name: '还没有企业' })).toBeTruthy();
  });

  it('does not redirect an operator with no permissions into a forbidden page', () => {
    render(
      <MemoryRouter initialEntries={['/center']}>
        <CenterLandingPage />
      </MemoryRouter>
    );
    expect(screen.getByText('当前身份暂无可用的平台管理功能')).toBeTruthy();
    expect(screen.getByRole('link', { name: '返回应用' })).toBeTruthy();
  });
});
