import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { createMemoryRouter, RouterProvider, type Location } from 'react-router-dom';
import { expect, it, onTestFinished, vi } from 'vitest';
import { MobileShellProvider, MobileShellTopBar } from '@keeco/components/mobile/MobileShell';
import PersonalContactsPage from '@keeco/plugins/directory/client/PersonalContactsPage';
import { starmapMarketHref, starmapProjection } from '@keeco/plugins/starmap/client';
import * as mobileDevice from '@keeco/shared/api/mobileDevice';
import { loginLandingPath } from '@keeco/shared/auth/loginFlow';
import { MOBILE_FORM_QUERY } from '@keeco/shared/hooks/useMobileForm';
import { UISurfaceProvider } from '@keeco/shared/pluginUI/index';
import { TodoHomeSection } from '../../desktop/TodoHomeSection';
import { createApplicationUI } from '../../plugins/runtime';
import StarmapPage from '../../../../../packages/plugins/src/modules/starmap/client/StarmapPage';
import { MobileCapabilities } from './MobileCapabilities';

const connections = vi.hoisted(() => vi.fn());

vi.mock('@keeco/shared/auth', () => ({
  useAuth: () => ({
    status: 'authenticated',
    user: {
      kind: 'local-owner',
      ownerId: 'owner',
      unavailableFeatures: ['agentCatalog', 'meetingAgenda', 'externalAgents']
    }
  })
}));
vi.mock('@keeco/shared/api', async (original) => ({
  ...(await original<typeof import('@keeco/shared/api')>()),
  apiGet: async () => ({ todos: [], connections: [], sources: [], events: [] })
}));
vi.mock('@keeco/shared/api/client', async (original) => ({
  ...(await original<typeof import('@keeco/shared/api/client')>()),
  apiQuery: async () => ({ available: true, displayName: '默认模型' }),
  apiGet: async () => ({ contacts: [] }),
  apiRequest: async (path: string) => {
    if (path.endsWith('/account/connection'))
      return { mode: 'local', connections: connections() ?? [] };
    if (path.endsWith('/lan/status')) return { available: false, pairs: [] };
    if (path.endsWith('/agent-groups')) return { groups: [], candidates: [] };
    throw new Error(path);
  }
}));

async function openTool(entry: Partial<Location> = { pathname: '/market' }, starmap = false) {
  vi.stubGlobal('__keecoNativeBridge', { request: vi.fn() });
  vi.stubGlobal('matchMedia', (media: string) => ({
    media,
    matches: media === MOBILE_FORM_QUERY,
    addEventListener: vi.fn(),
    removeEventListener: vi.fn()
  }));
  const runtime = createApplicationUI({
    bindings: starmap
      ? [
          {
            pluginKey: starmapProjection.key,
            version: starmapProjection.version,
            active: true,
            generation: 'installed'
          }
        ]
      : []
  });
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const router = createMemoryRouter(
    [
      { path: '/market', element: <MobileCapabilities /> },
      { path: '/contacts', element: <PersonalContactsPage /> },
      { path: '/', element: <TodoHomeSection /> },
      { path: '/starmap', element: <StarmapPage /> },
      { path: '*', element: <div /> }
    ],
    { initialEntries: [entry] }
  );
  onTestFinished(async () => {
    connections.mockReset();
    router.dispose();
    client.clear();
    vi.unstubAllGlobals();
    await runtime.dispose();
  });
  await runtime.ready;
  render(
    <UISurfaceProvider value={runtime.registry}>
      <QueryClientProvider client={client}>
        <MobileShellProvider>
          <MobileShellTopBar title="KeeCo" />
          <RouterProvider router={router} />
        </MobileShellProvider>
      </QueryClientProvider>
    </UISurfaceProvider>
  );
  return router;
}

const site = {
  id: 'link',
  accountId: 'account',
  deviceId: 'device',
  instanceId: 'instance',
  state: 'connected',
  availability: 'available',
  baseUrl: 'https://team.example'
};

async function openFeishu() {
  const browser = vi
    .spyOn(mobileDevice, 'performMobileDeviceAction')
    .mockResolvedValue({ status: 'opened' });
  onTestFinished(() => {
    browser.mockRestore();
  });
  const router = await openTool({
    pathname: '/market',
    search: '?token=private&next=https://other.example'
  });
  fireEvent.click(
    screen.getByRole('button', { name: /连接本机账号，在会话中查询日程、任务和协作内容/ })
  );
  fireEvent.click(await screen.findByRole('button', { name: /飞书（网页版）/ }));
  await screen.findByRole('dialog');
  return { browser, router };
}

it('opens only the selected KeeCo site and keeps the Feishu detail after web login', async () => {
  connections.mockReturnValue([
    site,
    { ...site, id: 'other', baseUrl: 'https://work.example:9443/' }
  ]);
  const { browser } = await openFeishu();
  fireEvent.click(await screen.findByRole('button', { name: 'https://work.example:9443' }));
  const url = new URL(
    'https://work.example:9443/market/plugins?plugin=%40keeco%2Fplugins%2Ffeishu&login=1'
  );
  await waitFor(() =>
    expect(browser).toHaveBeenCalledWith('browser.open', { url: url.href }, expect.any(AbortSignal))
  );
  expect(loginLandingPath([], url.pathname + url.search)).toBe(
    '/market/plugins?plugin=%40keeco%2Fplugins%2Ffeishu'
  );
  await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
});

it('offers enterprise setup instead of opening unavailable sites or untrusted addresses', async () => {
  connections.mockReturnValue([
    { ...site, state: 'revoked' },
    { ...site, id: 'offline', availability: 'unavailable' },
    ...[
      'http://team.example',
      'https://account@team.example',
      'https://team.example/?token=private',
      'https://team.example/redirect',
      'https://team.example#fragment',
      'invalid'
    ].map((baseUrl, id) => ({ ...site, id: String(id), baseUrl }))
  ]);
  const { browser, router } = await openFeishu();
  await screen.findByText('请先连接可用的 KeeCo 企业站点。');
  fireEvent.click(screen.getByRole('link', { name: '管理企业连接' }));
  const { pathname, search } = router.state.location;
  expect(pathname + search).toBe(starmapMarketHref + '&connections=enterprise');
  expect(browser).not.toHaveBeenCalled();
});

it('does not open a site when its linked account changed after selection', async () => {
  connections.mockReturnValue([site]);
  const { browser } = await openFeishu();
  const target = await screen.findByRole('button', { name: site.baseUrl });
  connections.mockReturnValue([{ ...site, accountId: 'replaced' }]);
  fireEvent.click(target);
  await screen.findByText('连接已变化，请重新选择。');
  expect(browser).not.toHaveBeenCalled();
});

it('respects browser cancellation and explains how to continue without the browser plugin', async () => {
  connections.mockReturnValue([site]);
  const { browser } = await openFeishu();
  browser
    .mockResolvedValueOnce({ status: 'cancelled' })
    .mockRejectedValueOnce(new Error('device_plugin_unavailable'));
  const target = await screen.findByRole('button', { name: site.baseUrl });
  fireEvent.click(target);
  await waitFor(() => expect(target.hasAttribute('disabled')).toBe(false));
  expect(screen.queryByRole('alert')).toBeNull();
  fireEvent.click(target);
  await screen.findByText(/未能打开网页，请在浏览器中登录该站点/);
  expect(browser).toHaveBeenCalledTimes(2);
});

it.each([
  ['我的待办', '/?homeView=todos', false],
  ['我的联系人', '/contacts', false],
  ['KeeCo 链图', '/starmap', true],
  ['KeeCo 链图', '/starmap', false]
] as const)(
  'returns from %s at %s to the mobile catalog (starmap %s)',
  async (name, path, active) => {
    const router = await openTool(undefined, active);
    fireEvent.click(screen.getByRole('link', { name: new RegExp(name) }));
    const { pathname, search } = router.state.location;
    expect(pathname + search).toBe(path);
    if (path === '/contacts')
      fireEvent.change(screen.getByLabelText('搜索联系人'), { target: { value: '林一' } });
    if (path === '/starmap') await screen.findByText(active ? '添加连接' : '插件已停用或暂不可用');
    fireEvent.click(await screen.findByRole('button', { name: /^返回/ }));
    await waitFor(() => expect(router.state.location.pathname).toBe('/market'));
  }
);

it('restores the exact plugin and prior directory state from the mobile todo list', async () => {
  const origin = {
    pathname: '/market/plugins',
    search: '?plugin=%40keeco%2Fplugins%2Ftodos&digest=release&panel=settings',
    state: { marketReturnTo: { pathname: '/market/plugins', search: '?view=installed&q=待办' } }
  };
  const router = await openTool({
    pathname: '/',
    search: '?homeView=todos',
    state: { marketReturnTo: origin }
  });
  fireEvent.click(screen.getByRole('button', { name: '返回上一详情' }));
  expect(router.state.location).toMatchObject(origin);
});

it('returns from the map to the exact plugin release and its filtered source', async () => {
  const origin = {
    pathname: '/market/plugins',
    search: '?plugin=%40keeco%2Fplugins%2Fstarmap&digest=release',
    state: { marketReturnTo: { pathname: '/market/plugins', search: '?q=织星' } }
  };
  const router = await openTool({ pathname: '/starmap', state: { marketReturnTo: origin } }, true);
  await screen.findByText('添加连接');
  fireEvent.click(screen.getByRole('button', { name: '返回' }));
  expect(router.state.location).toMatchObject(origin);
});

it('keeps the device topology as the destination when it launched the map', async () => {
  const router = await openTool({ pathname: '/starmap', state: { fromDevices: true } }, true);
  await screen.findByText('添加连接');
  fireEvent.click(screen.getByRole('button', { name: '返回' }));
  expect(router.state.location).toMatchObject({
    pathname: '/profile/devices',
    search: '?view=topology'
  });
});

it.each([
  ['/contacts', '', { pathname: '//outside.invalid' }, '/'],
  ['/', '?homeView=todos', { pathname: '/market/plugins', search: '?q=x#break' }, '/'],
  ['/starmap', '', { pathname: '/market/../settings' }, starmapMarketHref]
] as const)(
  'refuses an invalid tool origin at %s%s',
  async (pathname, search, marketReturnTo, fallback) => {
    const router = await openTool({ pathname, search, state: { marketReturnTo } });
    fireEvent.click(screen.getByRole('button', { name: /^返回/ }));
    const next = router.state.location;
    expect(next.pathname + next.search).toBe(fallback);
  }
);
