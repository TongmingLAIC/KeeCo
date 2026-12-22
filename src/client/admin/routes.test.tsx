import type { PluginClientModule } from '@keeco/contracts';
import { AuthContext, type AuthContextValue } from '@keeco/shared/auth/AuthContext';
import { ManagementScopeContext } from '@keeco/shared/auth/ManagementScopeContext';
import { useAdminPageTitle } from '@keeco/shared/menu/consoleRoutes';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { MemoryRouter, Outlet, useRoutes } from 'react-router-dom';
import { afterEach, expect, it, vi } from 'vitest';
import { loadConsoleClient } from '../app/plugins/consoleClient';
import { adminRouteChildren } from './routes';

vi.mock('../app/plugins/consoleClient', () => ({ loadConsoleClient: vi.fn() }));

afterEach(() => {
  cleanup();
  vi.resetAllMocks();
});

function Router() {
  return useRoutes(adminRouteChildren);
}

function Title() {
  return <h1>{useAdminPageTitle()}</h1>;
}

function consolePage(
  generation: string,
  moduleId = '@keeco/plugins/tenant-console',
  reload?: () => void
) {
  const clientModule = {
    moduleId,
    generation,
    installationId: 'installation'
  } as PluginClientModule;
  return (
    <MemoryRouter initialEntries={['/console/users/1?tid=team']}>
      <ManagementScopeContext.Provider value={{ tenantId: 'team', clientModule, reload }}>
        <Router />
      </ManagementScopeContext.Provider>
    </MemoryRouter>
  );
}

it('loads nested pages with their title, replaces upgraded routes and releases the old client', async () => {
  vi.mocked(loadConsoleClient).mockImplementation(async ({ generation }) => ({
    dispose: vi.fn(),
    createRoutes: () => ({
      paths: ['/console', '/tenant'],
      element: (
        <>
          <Title />
          <Outlet />
        </>
      ),
      pages: [
        { path: 'users/:id', element: <p>{generation}</p>, handle: { adminPageTitle: '成员详情' } }
      ]
    })
  }));
  const view = render(consolePage('first'));
  expect(await screen.findByRole('heading', { name: '成员详情' })).toBeTruthy();
  expect(screen.getByText('first')).toBeTruthy();
  view.rerender(consolePage('first'));
  expect(loadConsoleClient).toHaveBeenCalledTimes(1);
  view.rerender(consolePage('second'));
  expect(screen.queryByText('first')).toBeNull();
  expect(await screen.findByText('second')).toBeTruthy();
  const [[, first], [, second]] = vi.mocked(loadConsoleClient).mock.calls;
  expect(first.aborted).toBe(true);
  expect(second.aborted).toBe(false);
  view.unmount();
  expect(second.aborted).toBe(true);
});

it('keeps a deployment client out of a tenant route', () => {
  render(consolePage('other', '@keeco/plugins/platform-console'));
  expect(loadConsoleClient).not.toHaveBeenCalled();
  expect(screen.getByRole('link').getAttribute('href')).toBe(
    '/market/plugins?plugin=%40keeco%2Fplugins%2Ftenant-console'
  );
});

it.each([
  ['/console', 'tenant-console', 'team', '/console?tid=team'],
  ['/platform', 'platform-console', '', '/platform']
])('offers the correct home for unknown pages under %s', async (prefix, key, tenantId, home) => {
  const clientModule = { moduleId: '@keeco/plugins/' + key } as PluginClientModule;
  vi.mocked(loadConsoleClient).mockResolvedValue({
    dispose: vi.fn(),
    createRoutes: () => ({
      paths: [prefix],
      element: <Outlet />,
      pages: [{ index: true, element: <p>首页</p> }]
    })
  });
  render(
    <MemoryRouter initialEntries={[prefix + '/unknown']}>
      <ManagementScopeContext.Provider value={{ tenantId, clientModule }}>
        <Router />
      </ManagementScopeContext.Provider>
    </MemoryRouter>
  );
  const link = await screen.findByRole('link', { name: '返回控制台首页' });
  expect(link.getAttribute('href')).toBe(home);
});

it('preserves the current plugin destination when a page permission is denied', async () => {
  render(
    <MemoryRouter initialEntries={['/forbidden']}>
      <AuthContext.Provider value={{ logout: vi.fn() } as unknown as AuthContextValue}>
        <ManagementScopeContext.Provider
          value={{
            tenantId: '',
            clientModule: { moduleId: '@keeco/plugins/platform-console' } as PluginClientModule
          }}
        >
          <Router />
        </ManagementScopeContext.Provider>
      </AuthContext.Provider>
    </MemoryRouter>
  );
  const link = await screen.findByRole('link', { name: '前往插件市场' });
  expect(link.getAttribute('href')).toBe(
    '/market/plugins?plugin=%40keeco%2Fplugins%2Fplatform-console'
  );
});

it('rechecks the active grant on failure instead of replaying a stale script', async () => {
  const reload = vi.fn();
  vi.mocked(loadConsoleClient).mockRejectedValue(new Error('unavailable'));
  render(consolePage('stale', undefined, reload));
  await screen.findByRole('alert');
  expect(screen.getByRole('link').getAttribute('href')).toBe(
    '/market/plugins?plugin=%40keeco%2Fplugins%2Ftenant-console'
  );
  fireEvent.click(screen.getByRole('button', { name: '重试' }));
  expect(reload).toHaveBeenCalledTimes(1);
  expect(loadConsoleClient).toHaveBeenCalledTimes(1);
});
