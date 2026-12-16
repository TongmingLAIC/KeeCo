import { fireEvent, render, screen } from '@testing-library/react';
import { MemoryRouter, Route, Routes } from 'react-router-dom';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import CenterLandingPage from './CenterLandingPage';

const auth = vi.hoisted(() => ({ permissions: [] as string[], loadingTenants: false }));
vi.mock('@keeco/shared/auth', () => ({
  useAuth: () => ({ user: { roles: auth.permissions } }),
  useCan: (permission: string) => auth.permissions.includes(permission),
  hasPermission: (roles: string[], permission: string) => roles.includes(permission)
}));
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

describe('platform landing page', () => {
  beforeEach(() => {
    auth.permissions = [];
    auth.loadingTenants = false;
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
    expect(screen.getByRole('heading', { name: '企业调用排行' })).toBeTruthy();
    expect(screen.getByRole('button', { name: '创建企业' })).toBeTruthy();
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
