import { fireEvent, render, screen } from '@testing-library/react';
import { Suspense } from 'react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { MemoryRouter, Route, Routes, matchRoutes } from 'react-router-dom';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import {
  buildCenterNavigation,
  buildTenantNavigation,
  filterTenantNavigationForOwner
} from './navigation';
import { getAdminMenuLayout } from './shells/AdminConsoleMenu';
import { restoredManagementCapabilities } from '../shared/menu/restoredCapabilities';
import { adminRouteChildren } from './routes';
import CenterLandingPage from './pages/center/CenterLandingPage';
import { enterpriseCapabilities } from './pages/EnterpriseCapabilityPendingPage';

const auth = vi.hoisted(() => ({ permissions: [] as string[], loadingTenants: false }));
vi.mock('@keeco/shared/auth', () => ({
  useAuth: () => ({ user: { roles: auth.permissions } }),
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
  useTenants: () => ({
    data: auth.loadingTenants ? undefined : [],
    isLoading: auth.loadingTenants,
    error: null,
    refetch: vi.fn()
  }),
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

  it('keeps backed pages and required enterprise capabilities and gives every menu exactly one visible parent', () => {
    const center = buildCenterNavigation();
    const tenant = buildTenantNavigation('tenant-a');
    expect(center).toHaveLength(13);
    expect(new Set(tenant.map((item) => item.key)).size).toBe(tenant.length);
    expect(tenant.find((item) => item.key === 'session-monitor')?.to).toBe(
      '/tenant/session-monitor?tid=tenant-a'
    );
    const hiddenTenantKeys = new Set(['gateway-security', 'speech-recognition']);
    for (const [view, items] of [
      ['center', center],
      ['tenant', tenant]
    ] as const) {
      const layoutKeys = getAdminMenuLayout(view).flatMap((node) =>
        'itemKey' in node ? [node.itemKey] : node.children.map((child) => child.itemKey)
      );
      if (view === 'tenant') {
        for (const hiddenKey of hiddenTenantKeys) expect(layoutKeys).not.toContain(hiddenKey);
      }
      const expectedKeys =
        view === 'tenant'
          ? items.map((item) => item.key).filter((key) => !hiddenTenantKeys.has(key))
          : items.map((item) => item.key);
      expect(layoutKeys.sort()).toEqual(expectedKeys.sort());
      if (view === 'tenant')
        for (const key of hiddenTenantKeys)
          expect(items.find((item) => item.key === key)?.to).toBeTruthy();
    }
    expect(tenant.find((item) => item.key === 'agent-runtime-observability')).toBeDefined();
    expect(tenant.find((item) => item.key === 'usage')?.to).toBe('/tenant/usage?tid=tenant-a');
    // WP12 步骤 5 运维页: present, and gated on the sandbox.read ops permission.
    expect(tenant.find((item) => item.key === 'interaction-ops')?.requiredAnyPermissions).toEqual([
      'sandbox.read'
    ]);
    // Computer Use 引导页（slice ①）: same ops permission family.
    expect(
      tenant.find((item) => item.key === 'computer-use-guide')?.requiredAnyPermissions
    ).toEqual(['sandbox.read']);
    // 企业 overlay 配置页（slice ②）: member discovery view — writes are
    // server-gated tenant_admin acts, so no client permission gate.
    expect(tenant.find((item) => item.key === 'interaction-endpoints')).toBeDefined();
    expect(tenant.find((item) => item.key === 'interaction-devices')).toBeDefined();
    expect(
      tenant.find((item) => item.key === 'interaction-endpoints')?.requiredAnyPermissions
    ).toBeUndefined();
    expect(
      tenant.find((item) => item.key === 'interaction-devices')?.requiredAnyPermissions
    ).toBeUndefined();
    // 节点配对引导（slice ③）: account-owner scoped, no tenant permission gate.
    expect(
      tenant.find((item) => item.key === 'node-pairing')?.requiredAnyPermissions
    ).toBeUndefined();
  });

  const dedicatedRoutes = ['platform/instances', 'platform/usage', 'tenant/quotas', 'tenant/risks'];
  it.each(
    restoredManagementCapabilities.filter(
      (item) =>
        item.path &&
        !dedicatedRoutes.includes(`${item.scope}/${item.path}`) &&
        !(item.scope === 'tenant' && item.path === 'sandboxes')
    )
  )(
    'restores $scope/$path with its unavailable state and access control',
    async ({ scope, path, name, status, permissions }) => {
      auth.permissions = permissions ?? ['workspace.access'];
      const pathname = `/${scope === 'platform' ? 'center' : 'tenant'}${path ? `/${path}` : ''}`;
      const route = matchRoutes(adminRouteChildren, pathname)?.at(-1)?.route;
      const fetchSpy = vi.spyOn(globalThis, 'fetch');
      render(
        <MemoryRouter initialEntries={[pathname]}>
          <Suspense fallback={null}>{route?.element}</Suspense>
        </MemoryRouter>
      );
      const platformOps =
        scope === 'platform' &&
        ['sandboxes', 'capacity', 'observability', 'runtime-events'].includes(path);
      expect(await screen.findByText(platformOps ? '暂不可用' : `${name}暂不可用`)).toBeTruthy();
      expect(screen.getByText(status)).toBeTruthy();
      expect(fetchSpy).not.toHaveBeenCalled();
      fetchSpy.mockRestore();
    }
  );

  it.each([
    ['/center/instances', 'tenant.manage', '服务清单加载失败'],
    ['/center/usage', 'tenant.manage', '平台用量读取失败'],
    ['/tenant/quotas', 'quota.manage', '预算与配额暂不可用']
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
    '/platform/capacity',
    '/platform/runtime-events',
    '/platform/observability',
    '/tenant/quotas',
    '/tenant/sandboxes'
  ])('guards restored direct URL %s', (path) => {
    const route = matchRoutes(adminRouteChildren, path)?.at(-1)?.route;
    render(<MemoryRouter initialEntries={[path]}>{route?.element}</MemoryRouter>);
    expect(screen.getByText('无权访问')).toBeTruthy();
  });

  it.each([['/tenant/default-password', 'default-password', 'user.create']] as const)(
    'preserves %s with an honest unavailable state',
    (path, capability, permission) => {
      auth.permissions = [permission];
      const route = matchRoutes(adminRouteChildren, path)?.at(-1)?.route;
      const content = enterpriseCapabilities[capability];
      const fetchSpy = vi.spyOn(globalThis, 'fetch');
      render(<MemoryRouter initialEntries={[path]}>{route?.element}</MemoryRouter>);
      expect(screen.getByText(`${content.name}暂不可用`)).toBeTruthy();
      expect(screen.getByText(content.status)).toBeTruthy();
      expect(screen.queryByRole('button')).toBeNull();
      expect(fetchSpy).not.toHaveBeenCalled();
      fetchSpy.mockRestore();
    }
  );

  it.each(['/center/audit', '/tenant/audit', '/tenant/default-password', '/tenant/exchange-rates'])(
    'guards direct access to %s',
    (path) => {
      const route = matchRoutes(adminRouteChildren, path)?.at(-1)?.route;
      render(<MemoryRouter initialEntries={[path]}>{route?.element}</MemoryRouter>);
      expect(screen.getByText('无权访问')).toBeTruthy();
    }
  );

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

  it('keeps the platform operator on the restored overview instead of redirecting to tenants', () => {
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
    expect(screen.getByRole('link', { name: '域名与准入' })).toBeTruthy();
    expect(screen.getByRole('link', { name: '网站外观设置' })).toBeTruthy();
    expect(screen.getByText('平台统计暂不可用')).toBeTruthy();
    expect(screen.getByText('节点运行状态暂不可用')).toBeTruthy();
    expect(screen.queryByRole('link', { name: '标准模型资产' })).toBeNull();
    expect(screen.queryByRole('link', { name: '平台审计' })).toBeNull();
  });

  it('does not redirect an operator with no permissions into a forbidden page', () => {
    render(
      <MemoryRouter initialEntries={['/center']}>
        <CenterLandingPage />
      </MemoryRouter>
    );
    expect(screen.getByText('当前身份暂无可用的平台管理功能')).toBeTruthy();
    expect(screen.getByRole('link', { name: '返回桌面' })).toBeTruthy();
  });
});

describe('local owner tenant navigation', () => {
  it('drops enterprise workspace entries and keeps client-owned surfaces', () => {
    const items = buildTenantNavigation('tenant-1');
    const localItems = filterTenantNavigationForOwner(items, true);
    const localKeys = localItems.map((item) => item.key);
    for (const key of [
      'session-monitor',
      'agent-runtime-observability',
      'plugins',
      'websearch',
      'users',
      'login-events',
      'default-password',
      'enterprise-integration',
      'interaction-endpoints',
      'interaction-devices',
      'exchange-rates',
      'quotas',
      'capability-policies'
    ]) {
      expect(localKeys).not.toContain(key);
    }
    for (const key of ['agent-center', 'workflows', 'skills', 'usage', 'audit', 'node-pairing']) {
      expect(localKeys).toContain(key);
    }
    expect(filterTenantNavigationForOwner(items, false)).toEqual(items);
  });
});
