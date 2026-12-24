import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it } from 'vitest';
import { MemoryRouter, useLocation } from 'react-router-dom';
import { buildCenterNavigation } from '@keeco/plugins/platform-console/client/navigation';
import { buildTenantNavigation } from '@keeco/plugins/tenant-console/client/navigation';
import { AdminConsoleMenu } from '../../../libraries/console/client/shells/AdminConsoleMenu';

describe('AdminConsoleMenu', () => {
  afterEach(cleanup);

  it('renders Ant Design selected state and navigates to the chosen center item', () => {
    render(
      <MemoryRouter initialEntries={['/center/workspaces']}>
        <AdminConsoleMenu
          activeKey="tenants"
          ariaLabel="平台控制台菜单"
          collapsed={false}
          items={buildCenterNavigation()}
        />
        <LocationProbe />
      </MemoryRouter>
    );

    const menu = screen.getByRole('menu', { name: '平台控制台菜单' });
    expect(menu.classList.contains('ant-menu-inline')).toBe(true);
    expect(screen.getByRole('menuitem', { name: '企业' }).classList).toContain(
      'ant-menu-item-selected'
    );

    fireEvent.click(screen.getByRole('menuitem', { name: '审计日志' }));
    expect(screen.getByTestId('location').textContent).toBe('/center/audit');
  });

  it('shows a group with a single entry as a top-level item', () => {
    render(
      <MemoryRouter initialEntries={['/center']}>
        <AdminConsoleMenu
          activeKey="model-specs"
          ariaLabel="平台控制台菜单"
          collapsed={false}
          items={buildCenterNavigation()}
        />
        <LocationProbe />
      </MemoryRouter>
    );

    expect(screen.queryByRole('menuitem', { name: '模型与供应商' })).toBeNull();
    expect(screen.getByRole('menuitem', { name: '模型规格' }).classList).toContain(
      'ant-menu-item-selected'
    );
    fireEvent.click(screen.getByRole('menuitem', { name: '平台设置' }));
    fireEvent.click(screen.getByRole('menuitem', { name: '域名与登录' }));
    expect(screen.getByTestId('location').textContent).toBe('/center/login-hosts');
  });

  it.each([
    ['企业', buildTenantNavigation('tenant-1'), 'platform-settings', '平台设置'],
    ['平台', buildCenterNavigation(), 'tenant-settings', '企业设置']
  ] as const)('keeps an icon for every collapsed %s entry', (scope, items, excluded, label) => {
    render(
      <MemoryRouter>
        <AdminConsoleMenu
          activeKey="overview"
          ariaLabel={scope}
          collapsed
          excludedGroups={[excluded]}
          items={items}
        />
      </MemoryRouter>
    );

    const menu = screen.getByRole('menu', { name: scope });
    expect(menu.classList.contains('ant-menu-inline-collapsed')).toBe(true);
    expect(screen.queryByRole('menuitem', { name: label })).toBeNull();
    for (const entry of screen.getAllByRole('menuitem')) {
      expect(entry.querySelectorAll('.keeco-app-glyph svg')).toHaveLength(1);
    }
  });

  it('renders the tenant model domain as a real Ant Design submenu', () => {
    render(
      <MemoryRouter>
        <AdminConsoleMenu
          activeKey="endpoints"
          ariaLabel="租户控制台菜单"
          collapsed={false}
          excludedGroups={['platform-settings']}
          items={buildTenantNavigation('tenant-1')}
        />
      </MemoryRouter>
    );

    const submenu = screen.getByRole('menuitem', { name: '模型与供应商' });
    expect(submenu.getAttribute('aria-expanded')).toBe('true');
    expect(screen.getByRole('menuitem', { name: '供应商' })).not.toBeNull();
    expect(screen.getByRole('menuitem', { name: '模型' })).not.toBeNull();
    expect(screen.queryByRole('menuitem', { name: '模型请求' })).toBeNull();
    expect(screen.getByRole('menuitem', { name: '网关安全' })).not.toBeNull();
    expect(screen.getByRole('menuitem', { name: '语音识别' })).not.toBeNull();
  });

  it('opens monitoring separately from resource management', () => {
    render(
      <MemoryRouter initialEntries={['/tenant?tid=tenant-1']}>
        <AdminConsoleMenu
          activeKey="agent-runtime-observability"
          ariaLabel="租户控制台菜单"
          collapsed={false}
          excludedGroups={['platform-settings']}
          items={buildTenantNavigation('tenant-1')}
        />
        <LocationProbe />
      </MemoryRouter>
    );

    expect(
      screen.getByRole('menuitem', { name: '智能体与应用' }).getAttribute('aria-expanded')
    ).toBe('false');
    expect(screen.getByRole('menuitem', { name: '监控与排障' }).getAttribute('aria-expanded')).toBe(
      'true'
    );
    expect(screen.getByRole('menuitem', { name: '会话监控' })).not.toBeNull();
    expect(screen.getByRole('menuitem', { name: '模型请求' })).not.toBeNull();

    fireEvent.click(screen.getByRole('menuitem', { name: '运行监控' }));
    expect(screen.getByTestId('location').textContent).toBe('/tenant/agent/observability');
  });

  it('renders members, teams and login records under organization access', () => {
    render(
      <MemoryRouter>
        <AdminConsoleMenu
          activeKey="login-events"
          ariaLabel="租户控制台菜单"
          collapsed={false}
          excludedGroups={['platform-settings']}
          items={buildTenantNavigation('tenant-1')}
        />
      </MemoryRouter>
    );

    expect(screen.getByRole('menuitem', { name: '组织与访问' }).getAttribute('aria-expanded')).toBe(
      'true'
    );
    expect(screen.getByRole('menuitem', { name: '成员' })).not.toBeNull();
    expect(screen.getByRole('menuitem', { name: '团队' })).not.toBeNull();
    expect(screen.getByRole('menuitem', { name: '登录记录' })).not.toBeNull();
  });
});

function LocationProbe() {
  const location = useLocation();
  return <span data-testid="location">{location.pathname}</span>;
}
