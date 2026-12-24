import { App, ConfigProvider } from 'antd';
import { cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { Link, MemoryRouter, useLocation } from 'react-router-dom';
import { lazy, type ReactNode } from 'react';
import { buildCenterNavigation } from '@keeco/plugins/platform-console/client/navigation';
import { buildTenantNavigation } from '@keeco/plugins/tenant-console/client/navigation';
import { resolveAdminActiveKey } from '@keeco/shared/menu/consoleNavigation';
import { AdminPageTabs } from '../../../libraries/console/client/shells/AdminPageTabs';
import { AdminConsoleLayout } from '../../../libraries/console/client/shells/AdminConsoleLayout';
import { ManagementToolbarContext } from '@keeco/shared/auth/ManagementScopeContext';
import { MOBILE_FORM_QUERY } from '@keeco/shared/hooks/useMobileForm';
import { apiRequest } from '@keeco/shared/api/client';
import { markUrl, wordmarkUrl } from '@keeco/shared/productBrand';
import type { AuthUser } from '@keeco/shared/auth/AuthContext';

vi.mock('@keeco/shared/branding', () => ({
  useBranding: () => ({
    profile: {
      productName: 'KeeCo',
      logo: '/logo.svg',
      logo_mark: '/mark.svg'
    }
  }),
  resolveBrandingAsset: (_profile: unknown, key: string) =>
    key === 'logo_mark' ? '/mark.svg' : '/logo.svg'
}));

vi.mock('@keeco/shared/api/client', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@keeco/shared/api/client')>()),
  apiRequest: vi.fn()
}));

const managementUser: AuthUser = {
  accountId: 'account-1',
  id: 'user-1',
  name: '管理员',
  email: '',
  roles: [],
  productSurface: 'web'
};
const tenantScope = {
  tenantId: 'tenant-1',
  userId: 'user-1',
  name: '示例企业',
  roles: ['tenant_admin']
};

describe('AdminConsoleLayout', () => {
  beforeAll(() => {
    Object.defineProperty(window, 'matchMedia', {
      writable: true,
      value: (query: string) => ({
        matches: false,
        media: query,
        onchange: null,
        addListener: () => undefined,
        removeListener: () => undefined,
        addEventListener: () => undefined,
        removeEventListener: () => undefined,
        dispatchEvent: () => false
      })
    });
  });

  afterEach(() => {
    cleanup();
    vi.mocked(apiRequest).mockReset();
  });

  it('keeps the header, navigation and tab strip outside the route page', async () => {
    vi.mocked(apiRequest).mockResolvedValue({ scopes: [tenantScope] });
    let finish!: () => void;
    const Page = lazy(
      () =>
        new Promise<{ default: () => ReactNode }>((resolve) => {
          finish = () => resolve({ default: () => <div>content</div> });
        })
    );
    render(
      <ConfigProvider>
        <App>
          <MemoryRouter initialEntries={['/center/workspaces']}>
            <AdminConsoleLayout
              surface="platform"
              activeKey="tenants"
              items={buildCenterNavigation()}
              rootLabel="平台控制台"
              ariaLabel="平台控制台导航"
              pageLabel="平台控制台"
              account={{
                user: managementUser,
                onLogout: () => undefined
              }}
            >
              <Page />
            </AdminConsoleLayout>
          </MemoryRouter>
        </App>
      </ConfigProvider>
    );

    const main = screen.getByRole('main', { name: '企业' });
    expect(within(main).getByRole('status', { name: '加载中' })).toBeTruthy();
    const tabList = screen.getByRole('tablist');
    finish();
    expect(await within(main).findByText('content')).toBeTruthy();
    expect(screen.getByRole('tablist')).toBe(tabList);
    expect(main.contains(screen.getByRole('banner'))).toBe(false);
    expect(main.contains(screen.getByRole('navigation', { name: '平台控制台导航' }))).toBe(false);
    expect(main.contains(screen.getByRole('tablist'))).toBe(false);
    const tabs = screen.getAllByRole('tab');
    expect(tabs[0]).toBe(screen.getByRole('tab', { name: '首页' }));
    expect(screen.getByRole('tab', { name: '企业' }).getAttribute('aria-selected')).toBe('true');
    expect(screen.queryByRole('button', { name: /关闭标签页：首页/ })).toBeNull();
    expect(screen.getByRole('button', { name: '关闭标签页：企业' })).toBeTruthy();
    const brand = screen.getByRole('link', { name: 'KeeCo · 返回应用' });
    expect(brand.getAttribute('href')).toBe('/');
    expect(within(brand).getByRole('img', { name: 'KeeCo' }).getAttribute('src')).toBe(wordmarkUrl);
    expect(brand.textContent).toBe('');
    expect(
      within(screen.getByRole('banner')).getByRole('button', { name: '查找页面' })
    ).toBeTruthy();
    expect(screen.getByRole('menuitem', { name: '平台审计日志' })).toBeTruthy();
    fireEvent.keyDown(window, { key: 'k', metaKey: true });
    const search = await screen.findByRole('combobox', { name: '搜索管理页面' });
    expect(screen.getByRole('option', { name: /服务实例/ })).toBeTruthy();
    fireEvent.keyDown(search, { key: 'Escape' });
    const menuTrigger = screen.getByRole('button', { name: '应用菜单' });
    expect(menuTrigger.closest('.console-sidebar-footer')).toBeTruthy();
    expect(screen.queryByRole('menuitem', { name: '帮助文档' })).toBeNull();
    fireEvent.click(menuTrigger);
    const tools = within(await screen.findByRole('menu', { name: '应用菜单' }));
    expect(
      (await tools.findByRole('menuitem', { name: '进入企业管理' })).getAttribute('href')
    ).toBe('/console');
    const docsButton = tools.getByRole('menuitem', { name: '帮助文档' });
    expect(docsButton.getAttribute('href')).toBe('/docs/platform/workbench/workspaces');
    expect(docsButton.getAttribute('target')).toBe('_blank');
    expect(tools.getByRole('menuitem', { name: '账号设置' })).toBeTruthy();
    const header = within(screen.getByRole('banner'));
    expect(header.queryByRole('button', { name: '应用菜单' })).toBeNull();
    expect(header.queryByRole('link', { name: '控制台' })).toBeNull();
    expect(header.queryByRole('link', { name: '帮助' })).toBeNull();
  });

  it('keeps the current page while searching compact navigation and restores the trigger on Escape', async () => {
    vi.mocked(apiRequest).mockResolvedValue({ scopes: [tenantScope] });
    const original = window.matchMedia;
    const compact = vi.spyOn(window, 'matchMedia').mockImplementation((query) => ({
      ...original(query),
      matches: query === MOBILE_FORM_QUERY
    }));
    try {
      render(
        <ConfigProvider>
          <App>
            <MemoryRouter initialEntries={['/platform']}>
              <AdminConsoleLayout
                surface="platform"
                activeKey="overview"
                items={buildCenterNavigation()}
                rootLabel="平台管理"
                ariaLabel="平台管理导航"
                pageLabel="首页"
                account={{ user: managementUser, onLogout: () => undefined }}
              >
                <input aria-label="页内草稿" defaultValue="未提交" />
              </AdminConsoleLayout>
            </MemoryRouter>
          </App>
        </ConfigProvider>
      );
      const trigger = screen.getByRole('button', { name: '管理导航' });
      const draft = screen.getByRole('textbox', { name: '页内草稿' });
      expect(screen.queryByRole('button', { name: '应用菜单' })).toBeNull();
      fireEvent.click(trigger);
      const search = screen.getByRole('textbox', { name: '搜索管理页面' });
      expect(screen.getByRole('button', { name: '应用菜单' })).toBeTruthy();
      expect(document.activeElement).toBe(search);
      expect(screen.queryByRole('main')).toBeNull();
      fireEvent.click(screen.getByRole('menuitem', { name: '运行与运维' }));
      fireEvent.change(search, { target: { value: '企业' } });
      fireEvent.keyDown(search, { key: 'Escape' });
      expect(screen.getByRole('textbox', { name: '搜索管理页面' })).toBe(search);
      fireEvent.keyDown(search, { key: 'Escape' });
      expect(screen.getByRole('textbox', { name: '页内草稿' })).toBe(draft);
      expect(document.activeElement).toBe(trigger);
      fireEvent.click(trigger);
      expect(
        screen.getByRole('menuitem', { name: '运行与运维' }).getAttribute('aria-expanded')
      ).toBe('true');
      const menuTrigger = screen.getByRole('button', { name: '应用菜单' });
      fireEvent.keyDown(menuTrigger, { key: 'ArrowDown' });
      const consoleEntry = await screen.findByRole('menuitem', { name: '控制台' });
      expect(consoleEntry.getAttribute('href')).toBe('/console');
      fireEvent.keyDown(consoleEntry, { key: 'Escape' });
      expect(document.activeElement).toBe(menuTrigger);
    } finally {
      compact.mockRestore();
    }
  });

  it('updates the open editor tab when a draft deep link resolves to its canonical URL', () => {
    render(
      <MemoryRouter initialEntries={['/tenant/models?tid=one&create=provider-model']}>
        <AdminPageTabs
          activeKey="models"
          labels={new Map([['models', '模型']])}
          detail="新增模型"
        />
        <Link to="/tenant/models/new?tid=one&create=provider-model" replace>
          打开编辑页
        </Link>
      </MemoryRouter>
    );
    fireEvent.click(screen.getByRole('link', { name: '打开编辑页' }));
    expect(screen.getAllByRole('tab')).toHaveLength(2);
    expect(screen.getByRole('tab', { name: '首页' }).getAttribute('aria-selected')).toBe('false');
    expect(screen.getByRole('tab', { name: '新增模型' }).getAttribute('aria-selected')).toBe(
      'true'
    );
  });

  it('collapses the navigation without moving the page or replacing its chrome', async () => {
    const chooseScope = vi.fn(async () => {});
    vi.mocked(apiRequest).mockResolvedValue({
      scopes: [{ tenantId: '', userId: 'user-1', name: '平台管理', roles: ['system_admin'] }]
    });
    render(
      <ConfigProvider>
        <App>
          <MemoryRouter initialEntries={['/tenant/agent/packages?tid=tenant-1']}>
            <ManagementToolbarContext.Provider
              value={{ name: '示例企业', busy: false, chooseScope }}
            >
              <AdminConsoleLayout
                surface="admin"
                activeKey="agent-packages"
                items={buildTenantNavigation('tenant-1')}
                rootLabel="租户控制台"
                ariaLabel="租户控制台导航"
                pageLabel="租户控制台"
                excludedGroups={['platform-settings']}
                account={{
                  user: managementUser,
                  onLogout: () => undefined
                }}
              >
                <div>content</div>
              </AdminConsoleLayout>
            </ManagementToolbarContext.Provider>
          </MemoryRouter>
        </App>
      </ConfigProvider>
    );

    const toggle = screen.getByRole('button', { name: '收起菜单' });
    const brand = screen.getByRole('link', { name: 'KeeCo · 返回应用' });
    fireEvent.click(toggle);
    expect(brand.querySelector('img')?.getAttribute('src')).toBe(markUrl);
    expect(screen.getByRole('button', { name: '展开菜单' }).getAttribute('aria-expanded')).toBe(
      'false'
    );
    expect(screen.getByRole('navigation', { name: '租户控制台导航' })).toBeTruthy();
    expect(screen.queryByRole('textbox', { name: '搜索管理页面' })).toBeNull();
    expect(screen.getByRole('main').textContent).toContain('content');
    const menuTrigger = screen.getByRole('button', { name: '应用菜单' });
    fireEvent.keyDown(menuTrigger, { key: 'ArrowDown' });
    const platformEntry = await screen.findByRole('menuitem', { name: '平台管理' });
    expect(platformEntry.getAttribute('href')).toBe('/platform');
    expect(within(screen.getByRole('banner')).queryByRole('link', { name: '平台管理' })).toBeNull();
    const scope = await screen.findByRole('menuitem', { name: /更换管理企业.*示例企业/ });
    fireEvent.click(scope);
    expect(chooseScope).toHaveBeenCalledOnce();
    fireEvent.keyDown(scope, { key: 'Escape' });
    expect(document.activeElement).toBe(menuTrigger);
    fireEvent.click(screen.getByRole('button', { name: '展开菜单' }));
    expect(within(brand).getByRole('img', { name: 'KeeCo' }).getAttribute('src')).toBe(wordmarkUrl);
    expect(screen.getByRole('button', { name: '查找页面' })).toBeTruthy();
  });

  it('searches visible pages by group and opens the selection without expanding the sidebar', async () => {
    renderConsole('/console?tid=tenant-1');
    fireEvent.click(screen.getByRole('button', { name: '收起菜单' }));
    fireEvent.keyDown(window, { key: 'k', ctrlKey: true });
    const input = await screen.findByRole('combobox', { name: '搜索管理页面' });
    fireEvent.change(input, { target: { value: '不存在的页面' } });
    expect(screen.getByText('没有匹配的管理页面')).toBeTruthy();
    fireEvent.change(input, { target: { value: '组织与访问 邀请成员' } });
    expect(screen.getByRole('option').textContent).toContain('成员');
    fireEvent.change(input, { target: { value: '组织与访问' } });
    fireEvent.keyDown(input, { key: 'ArrowDown' });
    expect(screen.getByRole('option', { selected: true }).textContent).toContain('团队');
    expect(fireEvent.keyDown(input, { key: 'Enter', keyCode: 13 })).toBe(false);
    expect(screen.getByTestId('console-path').textContent).toBe('/console/teams?tid=tenant-1');
    expect(screen.getByRole('button', { name: '展开菜单' })).toBeTruthy();
    expect(screen.getByRole('tab', { name: '团队', selected: true })).toBeTruthy();
    const trigger = screen.getByRole('button', { name: '查找页面' });
    fireEvent.click(trigger);
    fireEvent.keyDown(await screen.findByRole('combobox', { name: '搜索管理页面' }), {
      key: 'Escape'
    });
    expect(document.activeElement).toBe(trigger);
  });

  it('keeps Workflow management selected on the workflow editor route', () => {
    render(
      <ConfigProvider>
        <App>
          <MemoryRouter initialEntries={['/tenant/workflow?tid=tenant-1&id=workflow-1']}>
            <AdminConsoleLayout
              surface="admin"
              activeKey="workflows"
              items={buildTenantNavigation('tenant-1')}
              rootLabel="租户控制台"
              ariaLabel="租户控制台导航"
              pageLabel="租户控制台"
              account={{
                user: null,
                onLogout: () => undefined
              }}
            >
              <div>workflow editor</div>
            </AdminConsoleLayout>
          </MemoryRouter>
        </App>
      </ConfigProvider>
    );

    const menuItem = screen.getByRole('link', { name: '工作流' }).closest('.ant-menu-item');
    expect(menuItem?.className).toContain('ant-menu-item-selected');
  });

  it('returns to the enterprise home from a menu page and keeps the page draft', () => {
    renderConsole('/console?tid=tenant-1');
    fireEvent.click(screen.getByRole('menuitem', { name: '企业设置' }));
    fireEvent.click(screen.getByRole('menuitem', { name: '标签' }));
    expect(screen.getByTestId('console-path').textContent).toBe('/console/tags?tid=tenant-1');
    expect(screen.getByRole('menuitem', { name: '标签' }).className).toContain(
      'ant-menu-item-selected'
    );
    expect(
      screen
        .getByRole('main', { name: '标签' })
        .contains(screen.getByRole('textbox', { name: '页内草稿' }))
    ).toBe(true);
    fireEvent.click(screen.getByRole('menuitem', { name: '企业首页' }));
    expect(screen.getByTestId('console-path').textContent).toBe('/console?tid=tenant-1');
    expect(screen.getByRole('menuitem', { name: '企业首页' }).className).toContain(
      'ant-menu-item-selected'
    );
    expect(
      screen
        .getByRole('main', { name: '首页' })
        .contains(screen.getByRole('textbox', { name: '页内草稿' }))
    ).toBe(true);
  });

  it('returns from an enterprise deep link to the app without carrying the management scope', async () => {
    renderConsole('/console/tags?tid=tenant-1');
    fireEvent.click(screen.getByRole('button', { name: '应用菜单' }));
    fireEvent.click(await screen.findByRole('menuitem', { name: '返回应用' }));
    expect(screen.getByTestId('console-path').textContent).toBe('/');
  });

  it('closes narrow navigation and restores focus after clicks and keyboard search', () => {
    const original = window.matchMedia;
    const compact = vi.spyOn(window, 'matchMedia').mockImplementation((query) => ({
      ...original(query),
      matches: query === MOBILE_FORM_QUERY
    }));
    try {
      renderConsole('/console?tid=tenant-1');
      const trigger = screen.getByRole('button', { name: '管理导航' });
      fireEvent.click(trigger);
      expect(screen.getAllByRole('button', { name: '关闭导航' })).toHaveLength(2);
      fireEvent.click(screen.getByRole('menuitem', { name: '企业设置' }));
      fireEvent.click(screen.getByRole('menuitem', { name: '标签' }));
      expect(screen.queryByRole('navigation', { name: '控制台导航' })).toBeNull();
      expect(screen.getByTestId('console-path').textContent).toBe('/console/tags?tid=tenant-1');
      expect(document.activeElement).toBe(trigger);
      fireEvent.click(trigger);
      expect(screen.getByRole('menuitem', { name: '标签' }).className).toContain(
        'ant-menu-item-selected'
      );
      fireEvent.click(screen.getByRole('menuitem', { name: '企业首页' }));
      expect(screen.getByTestId('console-path').textContent).toBe('/console?tid=tenant-1');
      expect(screen.queryByRole('navigation', { name: '控制台导航' })).toBeNull();
      expect(document.activeElement).toBe(trigger);
      fireEvent.click(trigger);
      const search = screen.getByRole('textbox', { name: '搜索管理页面' });
      fireEvent.change(search, { target: { value: '监控与排障 链路追踪' } });
      expect(screen.getByRole('menuitem', { name: '模型请求' })).toBeTruthy();
      expect(fireEvent.keyDown(search, { key: 'Enter', keyCode: 13 })).toBe(false);
      expect(screen.getByTestId('console-path').textContent).toBe('/console/traces?tid=tenant-1');
      expect(screen.queryByRole('navigation', { name: '控制台导航' })).toBeNull();
      expect(document.activeElement).toBe(trigger);
    } finally {
      compact.mockRestore();
    }
  });
});

function renderConsole(path: string) {
  render(
    <ConfigProvider>
      <App>
        <MemoryRouter initialEntries={[path]}>
          <EnterpriseConsoleJourney />
        </MemoryRouter>
      </App>
    </ConfigProvider>
  );
}

function EnterpriseConsoleJourney() {
  const location = useLocation();
  const items = buildTenantNavigation('tenant-1');
  return (
    <AdminConsoleLayout
      surface="admin"
      activeKey={resolveAdminActiveKey(location.pathname, items, 'overview')}
      items={items}
      rootLabel="控制台"
      ariaLabel="控制台导航"
      pageLabel="控制台"
      excludedGroups={['platform-settings']}
      account={{ user: null, onLogout: () => undefined }}
    >
      <input aria-label="页内草稿" defaultValue="未提交" />
      <output data-testid="console-path">
        {location.pathname}
        {location.search}
      </output>
    </AdminConsoleLayout>
  );
}

function TabJourney() {
  const { pathname } = useLocation();
  const page = pathname.split('/')[2];
  const activeKey = page === 'models' || page === 'users' ? page : 'overview';
  return (
    <>
      <AdminPageTabs
        activeKey={activeKey}
        labels={
          new Map([
            ['overview', '首页'],
            ['models', '模型'],
            ['users', '成员']
          ])
        }
        homeHref="/platform"
      />
      <Link to="/platform/models?search=keeco">打开模型</Link>
      <Link to="/platform/users">打开成员</Link>
      <Link to="/center/models/?search=latest">通过别名打开模型</Link>
      <Link to="/center">通过别名打开首页</Link>
      <Link to="/center/unlisted">打开没有菜单项的页面</Link>
      <Link to="/platform/users" replace>
        重定向到成员
      </Link>
      <output data-testid="current-path">
        {useLocation().pathname}
        {useLocation().search}
      </output>
    </>
  );
}

describe('management page close operations', () => {
  afterEach(cleanup);
  it('reuses the same page and pinned home tab across console aliases', () => {
    render(
      <MemoryRouter initialEntries={['/platform']}>
        <TabJourney />
      </MemoryRouter>
    );
    fireEvent.click(screen.getByRole('link', { name: '打开模型' }));
    fireEvent.click(screen.getByRole('link', { name: '通过别名打开模型' }));
    expect(screen.getByRole('tab', { name: '模型' }).getAttribute('aria-selected')).toBe('true');
    fireEvent.click(screen.getByRole('link', { name: '通过别名打开首页' }));
    expect(screen.getByRole('tab', { name: '首页' }).getAttribute('aria-selected')).toBe('true');
    fireEvent.click(screen.getByRole('link', { name: '打开没有菜单项的页面' }));
    expect(screen.getAllByRole('tab')).toHaveLength(2);
    fireEvent.click(screen.getByRole('tab', { name: '模型' }));
    expect(screen.getByTestId('current-path').textContent).toBe('/center/models/?search=latest');
  });
  it('lets a redirect take over the tab of the page it replaces', () => {
    render(
      <MemoryRouter initialEntries={['/platform']}>
        <TabJourney />
      </MemoryRouter>
    );
    fireEvent.click(screen.getByRole('link', { name: '打开模型' }));
    fireEvent.click(screen.getByRole('link', { name: '重定向到成员' }));
    expect(screen.getAllByRole('tab').map((tab) => tab.textContent)).toEqual(['首页', '成员']);
    expect(screen.getByRole('tab', { name: '成员' }).getAttribute('aria-selected')).toBe('true');
  });
  it('closes a range, restores the stored query, and keeps home after closing all', async () => {
    render(
      <MemoryRouter initialEntries={['/platform']}>
        <TabJourney />
      </MemoryRouter>
    );
    fireEvent.click(screen.getByRole('link', { name: '打开模型' }));
    fireEvent.click(screen.getByRole('link', { name: '打开成员' }));
    fireEvent.click(screen.getByRole('tab', { name: '模型' }));
    expect(screen.getByTestId('current-path').textContent).toBe('/platform/models?search=keeco');
    fireEvent.click(screen.getByRole('button', { name: '标签页操作' }));
    fireEvent.click(await screen.findByRole('menuitem', { name: '关闭右侧' }));
    expect(screen.getAllByRole('tab')).toHaveLength(2);
    expect(screen.queryByRole('tab', { name: '成员' })).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: '标签页操作' }));
    fireEvent.click(await screen.findByRole('menuitem', { name: '关闭全部' }));
    expect(screen.getAllByRole('tab')).toHaveLength(1);
    expect(screen.getByRole('tab', { name: '首页' }).getAttribute('aria-selected')).toBe('true');
    fireEvent.click(screen.getByRole('button', { name: '标签页操作' }));
    expect(
      (await screen.findByRole('menuitem', { name: '关闭全部' })).getAttribute('aria-disabled')
    ).toBe('true');
  });
  it('supports keyboard endpoints and closing the active page with focus restored', () => {
    render(
      <MemoryRouter initialEntries={['/platform']}>
        <TabJourney />
      </MemoryRouter>
    );
    fireEvent.click(screen.getByRole('link', { name: '打开模型' }));
    fireEvent.click(screen.getByRole('link', { name: '打开成员' }));
    fireEvent.keyDown(screen.getByRole('tab', { name: '成员' }), { key: 'Home' });
    expect(screen.getByRole('tab', { name: '首页' }).getAttribute('aria-selected')).toBe('true');
    fireEvent.keyDown(screen.getByRole('tab', { name: '首页' }), { key: 'End' });
    fireEvent.keyDown(screen.getByRole('tab', { name: '首页' }), { key: 'Delete' });
    expect(screen.getAllByRole('tab')).toHaveLength(3);
    fireEvent.keyDown(screen.getByRole('tab', { name: '成员' }), { key: 'Delete' });
    expect(screen.getByTestId('current-path').textContent).toBe('/platform/models?search=keeco');
    expect(document.activeElement).toBe(screen.getByRole('tab', { name: '模型' }));
  });
});
