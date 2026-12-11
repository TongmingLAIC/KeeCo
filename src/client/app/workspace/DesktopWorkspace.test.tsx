import { App as ComponentsApp, ContentState } from '@keeco/components/basic';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { applicationCatalog } from '../../shared/applications/catalog';
import { workspaceNavEntries } from './workspaceNavEntries';
import { createPortal } from 'react-dom';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { lazy, useContext, useEffect, useState } from 'react';
import { SettingsCenter } from '../settings/SettingsCenter';
import {
  createMemoryRouter,
  RouterProvider,
  Link,
  Navigate,
  Outlet,
  useLocation,
  useNavigate,
  useOutletContext,
  type RouteObject
} from 'react-router-dom';
import { afterEach, describe, expect, it, vi } from 'vitest';
import DesktopWorkspace from './DesktopWorkspace';
import SessionLayout from '../session/SessionLayout';
import type { SessionLayoutContext } from '../session/SessionLayoutContext';
import { applicationForLocation } from './applications';
import { tenantMenu, testRegistry } from './menu/fixtures.test-support';
import { useDesktopWindow } from '@keeco/components/advanced/DesktopWindowContext';
import { LoadFailure } from '@keeco/components/basic/LoadFailure';
import { HomeSessionOpeningContext } from '../session/HomeSessionOpening';
import { CapabilitiesWorkspace } from './CapabilitiesWorkspace';
import { ResourcesCenter } from './ResourcesCenter';

vi.mock('@keeco/shared/auth/useManagementScopes', () => ({
  useManagementScopes: () => ({
    offers: [],
    scopes: [{ tenantId: 'acme', roles: ['tenant_admin'], menu: tenantMenu }]
  })
}));
vi.mock('../../shared/hooks/useAccountConnection', () => ({
  useAccountConnection: () => ({ data: { mode: 'local' } })
}));
vi.mock('../session/RemoteSessionNavigation', () => ({ RemoteSessionNavigation: () => null }));

vi.mock('@keeco/plugins/documents/client/api/office', () => ({
  fetchOfficeCapabilities: async () => ({
    formatCapabilities: [{ format: 'text', creatable: true, mediaType: 'text/plain' }]
  }),
  invokeOffice: vi.fn()
}));

vi.mock('@keeco/shared/hooks', () => ({ useAppNotifications: () => ({ data: { data: [] } }) }));

const state = vi.hoisted(() => ({
  user: {
    id: 'user',
    accountId: 'account',
    tenantId: 'tenant',
    productSurface: 'application' as 'application' | 'web'
  },
  appearance: { style: 'web', compact: false },
  emptyHistory: false,
  historyStartup: undefined as Promise<void> | undefined
}));
vi.mock('@keeco/shared/auth', () => ({
  useAuth: () => ({ status: 'authenticated', user: state.user })
}));
vi.mock('@keeco/shared/auth/authChallengeContext', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@keeco/shared/auth/authChallengeContext')>();
  return { ...actual, useAuthChallenge: () => ({ requestLogin: vi.fn() }) };
});

vi.mock('@keeco/plugins/projects/client/projectApi', () => ({
  getProjectRecovery: async () => ({
    available: false,
    revision: '',
    entries: [],
    truncated: false
  }),
  listProjects: async () => ({ available: state.emptyHistory, projects: [] })
}));
// The dock panel's market tab carries the real catalog; these tests only need
// its hosting behavior, so the content stays a stub.
vi.mock('../pages/CapabilitiesPage', () => ({ default: () => <div>能力市场面板</div> }));
vi.mock('../session/sessionApi', () => ({
  listSessions: async () => {
    await state.historyStartup;
    return {
      sessions: state.emptyHistory
        ? []
        : [{ id: 'one', title: '已有会话', updatedAt: '2026-10-16', lifecycle: 'open' }]
    };
  }
}));
vi.mock('../desktop/WorkspaceSearch', () => ({
  WorkspaceSearch: ({ open, onClose }: { open: boolean; onClose: () => void }) =>
    open ? (
      <div role="dialog" aria-label="搜索工作空间">
        <button onClick={onClose}>关闭搜索</button>
      </div>
    ) : null
}));
vi.mock('../desktop/DesktopHome', () => ({ default: MockHome }));
vi.mock('../../shared/hooks/useMobileForm', () => ({
  useMobileForm: () => state.appearance.compact
}));

function MockHome({ unified, openingText }: { unified?: boolean; openingText?: string }) {
  const opening = useContext(HomeSessionOpeningContext);
  const navigate = useNavigate();
  return (
    <div aria-label="首页内容">
      <label>
        首页草稿
        <input />
      </label>
      <span>{unified ? '统一首页' : '旧桌面'}</span>
      <button
        onClick={() => {
          opening?.begin('created', '首条消息');
          void navigate('/session/created', { replace: true });
        }}
      >
        发送首条消息
      </button>
      {openingText && <p role="status">{openingText}</p>}
    </div>
  );
}

function Editor({ name }: { name: string }) {
  const [draft, setDraft] = useState('');
  const location = useLocation();
  const host = useDesktopWindow();
  const layout = useOutletContext<SessionLayoutContext | undefined>();
  useEffect(() => {
    host?.setCloseWarning(draft ? '尚未保存' : undefined);
  }, [draft, host]);
  return (
    <div>
      {host?.titlebarElement && createPortal(<h1>{name}工具栏</h1>, host.titlebarElement)}
      <label>
        {name}草稿
        <input value={draft} onChange={(event) => setDraft(event.target.value)} />
      </label>
      <output aria-label={`${name}地址`}>{location.pathname + location.search}</output>
      {name === '会话' && (
        <button
          aria-label={state.appearance.compact ? '展开导航' : undefined}
          onClick={layout?.toggleHistory}
        >
          切换已有历史栏
        </button>
      )}
      <Link to="/knowledge?id=next">另一知识库</Link>
    </div>
  );
}
function HomeRoute() {
  const location = useLocation();
  return new URLSearchParams(location.search).has('purpose') ? (
    <Navigate to="/session" replace />
  ) : (
    <div />
  );
}
const queryClients: QueryClient[] = [];
function setup(initial = '/', settingsRoutes?: RouteObject[]) {
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  queryClient.setQueryData(['app-store', 'account:account', 'updates'], { itemIds: [] });
  queryClients.push(queryClient);
  const routes: RouteObject[] = settingsRoutes ?? [
    { path: '/', element: <HomeRoute /> },
    { path: '/desktop', element: <div /> },
    {
      path: '/session',
      element: <SessionLayout />,
      children: [
        { index: true, element: <Editor name="会话" /> },
        { path: ':id', element: <Editor name="会话" /> }
      ]
    },
    { path: '/agent', element: <Navigate to="/session" replace /> },
    { path: '/knowledge', element: <Editor name="知识库" /> },
    { path: '/files', element: <Editor name="文件" /> },
    { path: '/tenant/users', element: <Editor name="成员管理" /> },
    { path: '/tenant/unregistered', element: <Editor name="未注册管理页" /> },
    { path: '/highlights', element: <Editor name="收藏" /> },
    { path: '/settings', element: <Editor name="设置" /> },
    { path: '/memory/personal', element: <Editor name="记忆" /> },
    { path: '/automations', element: <Editor name="自动化" /> },
    { path: '/kee', element: <Editor name="KeeBot" /> },
    { path: '/projects', element: <Editor name="项目" /> },
    { path: '/applications', element: <Editor name="应用" /> },
    {
      path: '/market/:tab',
      element: (
        <CapabilitiesWorkspace>
          <Editor name="商店" />
        </CapabilitiesWorkspace>
      )
    }
  ];
  const router = createMemoryRouter(
    [{ element: <DesktopWorkspace routes={routes} />, children: routes }],
    { initialEntries: [initial] }
  );
  render(
    <QueryClientProvider client={queryClient}>
      <ComponentsApp>
        <RouterProvider router={router} />
      </ComponentsApp>
    </QueryClientProvider>
  );
  return router;
}
afterEach(() => {
  cleanup();
  queryClients.splice(0).forEach((client) => client.clear());
  localStorage.clear();
  state.user = {
    id: 'user',
    accountId: 'account',
    tenantId: 'tenant',
    productSurface: 'application'
  };
  state.appearance = { style: 'web', compact: false };
  state.emptyHistory = false;
  state.historyStartup = undefined;
});

it('keeps the home draft editable while history loads independently', async () => {
  let finishHistory!: () => void;
  state.historyStartup = new Promise((resolve) => {
    finishHistory = resolve;
  });
  setup();
  const rail = screen.getByRole('navigation', { name: '主导航' });
  const draft = await screen.findByLabelText<HTMLInputElement>('首页草稿');
  expect(rail.closest('[inert]')).toBeNull();
  expect(draft.closest('[inert]')).toBeNull();
  const history = within(screen.getByRole('navigation', { name: '会话历史' }));
  expect(history.getByText('读取中…').closest('[role="status"]')).toBeTruthy();
  fireEvent.change(draft, { target: { value: '等待时输入' } });
  await act(async () => finishHistory());
  expect(screen.getByLabelText('首页草稿')).toBe(draft);
  expect(draft.value).toBe('等待时输入');
  expect(screen.getByRole('navigation', { name: '主导航' })).toBe(rail);
  expect(screen.getByRole('link', { name: '已有会话' })).toBeTruthy();
});

it('retires the projects rail entry into the session surface and mounts the tool panel', async () => {
  setup();
  const rail = await screen.findByRole('navigation', { name: '主导航' });
  const entries = rail.querySelectorAll('.workspace-rail-primary > a, .workspace-rail-primary > button');
  expect(
    Array.from(entries)
      .slice(0, 5)
      .map((entry) => entry.getAttribute('aria-label'))
  ).toEqual(['主页', 'KeeBot', '文件', '知识']);
  fireEvent.click(within(rail).getByRole('link', { name: '文件' }));
  await screen.findByLabelText('文件草稿');
  expect(
    applicationForLocation({ pathname: '/projects', search: '?project=a&tab=memory' }).id
  ).toBe('session');
  // The dock tool panel starts collapsed; the conversation surface stays mounted.
  const strip = screen.getByRole('button', { name: '展开工具面板' });
  expect(strip.getAttribute('aria-expanded')).toBe('false');
  fireEvent.click(strip);
  const panel = screen.getByRole('complementary', { name: '工具面板' });
  expect(panel.getAttribute('data-open')).toBe('true');
  expect(screen.getByRole('button', { name: '收起工具面板' })).toBeTruthy();
  expect(screen.getByLabelText('首页内容')).toBeTruthy();
});

it('opens KeeBot from the rail and retains its selected view across session navigation', async () => {
  const router = setup();
  const rail = screen.getByRole('navigation', { name: '主导航' });
  const link = within(rail).getByRole('link', { name: 'KeeBot' });
  fireEvent.click(link);
  await screen.findByLabelText('KeeBot草稿');
  expect(router.state.location.pathname).toBe('/kee');
  expect(link.getAttribute('aria-current')).toBe('page');
  await act(() => router.navigate('/kee?view=activity'));
  await act(() => router.navigate('/session/one'));
  fireEvent.click(link);
  expect(router.state.location.pathname + router.state.location.search).toBe('/kee?view=activity');
});

it('shares the workspace notice across session routes, history and other applications', async () => {
  const reconnect = vi.fn();
  const router = setup('/session/one', [
    {
      path: '/session',
      element: <SessionLayout />,
      children: [
        {
          path: ':id',
          element: <LoadFailure primary title="会话连接已中断" onRetry={reconnect} />
        }
      ]
    },
    { path: '/knowledge', element: <Editor name="知识库" /> }
  ]);
  const notice = await screen.findByRole('alert');
  expect(within(notice).getByText('会话连接已中断')).toBeTruthy();
  expect(notice.parentElement).toBe(document.querySelector('.sess-frame'));
  await act(async () => router.navigate('/knowledge'));
  // The session surface and its sidebar stay mounted behind other windows,
  // so their shared notice follows the reader there.
  expect(screen.getAllByRole('alert')).toEqual([notice]);
  await act(async () => router.navigate('/session/one'));
  expect(screen.getAllByRole('alert')).toHaveLength(1);
  expect(screen.getByText('会话连接已中断')).toBeTruthy();
});

it('keeps the sending conversation visible while the new session opens in the background', async () => {
  let open!: () => void;
  const loaded = new Promise<void>((resolve) => (open = resolve));
  function OpeningSession() {
    const opening = useContext(HomeSessionOpeningContext);
    const [ready, setReady] = useState(false);
    useEffect(() => {
      void loaded.then(() => {
        setReady(true);
        opening?.complete('created');
      });
    }, [opening]);
    return ready ? <p>会话时间线</p> : <p role="status">正在读取会话记录…</p>;
  }
  const router = setup('/', [
    { path: '/', element: <HomeRoute /> },
    { path: '/session/created', element: <OpeningSession /> }
  ]);
  const home = await screen.findByLabelText('首页内容');
  fireEvent.click(screen.getByRole('button', { name: '发送首条消息' }));
  const loading = await screen.findByText('正在读取会话记录…');
  expect(router.state.location.pathname).toBe('/session/created');
  expect(loading.closest('section')?.hidden).toBe(true);
  expect(screen.getByLabelText('首页内容')).toBe(home);
  expect(home.closest('section')?.hidden).toBe(false);
  expect(within(home).getByRole('status').textContent).toBe('首条消息');
  await act(async () => open());
  expect(screen.getByText('会话时间线').closest('section')?.hidden).toBe(false);
  expect(home.closest('section')?.hidden).toBe(true);
});

describe('unified application shell', () => {
  it.each(['web', 'application'] as const)('uses the shared home layout on %s', async (surface) => {
    state.user.productSurface = surface;
    setup();
    const home = await screen.findByText('统一首页');
    const shell = home.closest('.unified-workspace.sess-root');
    expect(shell?.querySelector('.workspace-rail')).toBe(
      screen.getByRole('navigation', { name: '主导航' })
    );
    expect(shell?.querySelector('.sess-history')).toBe(
      await screen.findByRole('navigation', { name: '会话历史' })
    );
    expect(shell?.querySelector('.sess-main .unified-surface-content')?.contains(home)).toBe(true);
  });

  it('supplies both rail icon states without an image request', () => {
    setup('/files');
    const rail = screen.getByRole('navigation', { name: '主导航' });
    const icons = rail.querySelectorAll<HTMLElement>('[data-icon]');
    expect(icons.length).toBeGreaterThan(0);
    for (const icon of icons) {
      if (icon.querySelector('svg')) continue;
      for (const variant of ['default', 'active']) {
        const mask = icon.style.getPropertyValue(`--navigation-icon-${variant}`);
        expect(mask, `${icon.dataset.icon} ${variant}`).toContain('data:image/svg+xml');
      }
    }
  });

  it('opens capability management directly from the rail', async () => {

  it('opens the market tab of the dock panel from the rail without leaving the surface', async () => {
    const router = setup();
    const rail = screen.getByRole('navigation', { name: '主导航' });
    expect(
      Array.from(
        rail.querySelectorAll('.workspace-rail-primary > a, .workspace-rail-primary > button')
      ).map((link) => link.getAttribute('aria-label'))
    ).toEqual([
      '主页',
      ...workspaceNavEntries.filter(({ key }) => key !== 'home').map(({ title }) => title)
    ]);
    const home = within(rail).getByRole('link', { name: '主页' });
    expect(home.textContent).toBe('');
    expect(home.querySelector('[data-icon="home"]')?.hasAttribute('data-active')).toBe(true);
    const capability = within(rail).getByRole('button', { name: '能力市场' });
    fireEvent.click(capability);
    // The market tab opens beside the current surface; the route stays put.
    expect(await screen.findByText('能力市场面板')).toBeTruthy();
    expect(screen.getByRole('tab', { name: '能力市场' }).getAttribute('aria-selected')).toBe('true');
    expect(router.state.location.pathname).toBe('/');
    expect(
      within(rail)
        .getByRole('link', { name: '主页' })
        .querySelector('[data-icon="home"]')
        ?.hasAttribute('data-active')
    ).toBe(true);
    expect(screen.queryByRole('menu', { name: '能力分类' })).toBeNull();
    for (const name of ['记忆', '智能体中心', '系统设置', '授权'])
      expect(within(rail).queryByRole('link', { name })).toBeNull();
    expect(within(rail).getByRole('button', { name: '应用菜单' })).toBeTruthy();
  });

  it('opens settings from the account menu and closes the menu after navigation', async () => {
    const router = setup();
    const trigger = screen.getByRole('button', { name: '应用菜单' });
    fireEvent.click(trigger);
    const menu = await screen.findByRole('menu', { name: '应用菜单' });
    fireEvent.click(within(menu).getByRole('menuitem', { name: '设置' }));
    await waitFor(() => expect(router.state.location.pathname).toBe('/settings'));
    expect(trigger.getAttribute('aria-expanded')).toBe('false');
  });

  it('keeps the session sidebar beside the capability catalog and toggles it from the rail', async () => {
    const router = setup('/market/plugins?search=插件');
    console.log(
      'NOTICE_AT_SETUP:',
      JSON.stringify(screen.queryAllByRole('alert').map((alert) => alert.textContent).join('|'))
    );
    const rail = screen.getByRole('navigation', { name: '主导航' });
    const navigation = screen.getByRole('navigation', { name: '能力分类' });
    expect(within(navigation).getByRole('link', { name: '模型服务' }).getAttribute('href')).toBe(
      '/market/models'
    );
    const categories = navigation;
    const history = screen.getByRole('navigation', { name: '会话历史' });
    const toggle = within(rail).getByRole('button', { name: '收起会话侧栏' });
    const home = within(rail).getByRole('link', { name: '主页' });
    const draft = (await screen.findByLabelText('商店草稿')) as HTMLInputElement;
    fireEvent.change(draft, { target: { value: '正在编辑' } });
    const location = router.state.location;

    expect(toggle.getAttribute('aria-controls')).toBe(history.id);
    expect(toggle.parentElement?.nextElementSibling).toBe(home);
    fireEvent.click(toggle);
    expect(within(rail).getByRole('button', { name: '展开会话侧栏' })).toBe(toggle);
    expect(toggle.getAttribute('aria-expanded')).toBe('false');
    expect(screen.queryByRole('navigation', { name: '会话历史' })).toBeNull();
    // The capability catalog column stays put: its collapse belongs to a
    // later phase of the navigation rework.
    expect(screen.getByRole('navigation', { name: '能力分类' })).toBe(categories);
    expect(router.state.location).toBe(location);
    expect(draft.value).toBe('正在编辑');

    fireEvent.click(home);
    expect(await screen.findByLabelText('首页草稿')).toBeTruthy();
    expect(within(rail).getByRole('button', { name: '展开会话侧栏' })).toBe(toggle);
    expect((screen.getByLabelText('商店草稿') as HTMLInputElement).value).toBe('正在编辑');
    fireEvent.click(within(rail).getByRole('button', { name: '能力市场' }));
    expect(await screen.findByText('能力市场面板')).toBeTruthy();
    // The rail opens the panel's market tab in place; the retired market
    // surface is no longer restored as a route.
    expect(router.state.location.pathname).toBe('/');
    fireEvent.click(toggle);
    expect(toggle.getAttribute('aria-expanded')).toBe('true');
    expect(screen.getByRole('navigation', { name: '会话历史' })).toBe(history);
    // The catalog column stays mounted behind the home surface, so its
    // navigation is hidden from the accessibility tree until restored.
    expect(
      screen.getByRole('navigation', { name: '能力分类', hidden: true })
    ).toBe(categories);
  });

  it('supports keyboard traversal and restores focus after Escape in the account menu', async () => {
    setup();
    const trigger = screen.getByRole('button', { name: '应用菜单' });
    trigger.focus();
    fireEvent.keyDown(trigger, { key: 'ArrowDown' });
    const menu = await screen.findByRole('menu', { name: '应用菜单' });
    const items = within(menu).getAllByRole('menuitem');
    await waitFor(() => expect(document.activeElement).toBe(items[0]));
    fireEvent.keyDown(items[0], { key: 'ArrowDown' });
    expect(document.activeElement).toBe(items[1]);
    fireEvent.keyDown(items[1], { key: 'Escape' });
    expect(trigger.getAttribute('aria-expanded')).toBe('false');
    expect(document.activeElement).toBe(trigger);
  });

  it.each(['/tenant/users', '/tenant/unregistered'])(
    'does not mount or retain management deep links in application mode (%s)',
    (path) => {
      setup(path);
      expect(screen.getByRole('heading', { name: '当前入口不可用。' })).toBeTruthy();
      expect(screen.getByRole('link', { name: '返回首页' }).getAttribute('href')).toBe('/');
      expect(screen.queryByLabelText('成员管理草稿')).toBeNull();
      expect(screen.queryByLabelText('未注册管理页草稿')).toBeNull();
      expect(localStorage.length).toBe(0);
    }
  );

  it('allows Web management pages through to their own permission guards', async () => {
    state.user.productSurface = 'web';
    setup('/tenant/users');
    expect(await screen.findByLabelText('成员管理草稿')).toBeTruthy();
  });

  it('shows only the new conversation action when there are no projects or conversations', async () => {
    state.emptyHistory = true;
    setup();
    const sidebar = screen.getByRole('navigation', { name: '会话历史' });
    const history = within(sidebar);
    await waitFor(() => expect(sidebar.querySelector('.sess-history-scroll:empty')).toBeTruthy());
    expect(history.getByRole('link', { name: '新会话' })).toBeTruthy();
    expect(history.queryByRole('button', { name: '新建项目' })).toBeNull();
    expect(history.queryByRole('region', { name: '全部项目' })).toBeNull();
    expect(history.queryByRole('button', { name: '最近会话' })).toBeNull();
    expect(history.queryByText('暂无会话')).toBeNull();
  });

  it('starts a new conversation on the unified home from an existing session', async () => {
    const router = setup('/session/one');
    await screen.findByLabelText('会话草稿');
    fireEvent.click(screen.getByRole('link', { name: '新会话' }));
    await screen.findByLabelText('首页草稿');
    expect(router.state.location.pathname).toBe('/');
    expect(router.state.location.state).toEqual({ newConversation: true });
  });

  it('opens one global search from the shortcut and main entry without a conversation search', async () => {
    setup();
    const rail = screen.getByRole('navigation', { name: '主导航' });
    const historyToggle = within(rail).getByRole('button', { name: '收起会话侧栏' });
    const home = within(rail).getByRole('link', { name: '主页' });
    expect(historyToggle.getAttribute('aria-expanded')).toBe('true');
    expect(historyToggle.parentElement?.nextElementSibling).toBe(home);
    expect(rail.querySelector('img')).toBeNull();
    expect(within(rail).queryByRole('button', { name: '展开会话侧栏' })).toBeNull();
    const history = screen.getByRole('navigation', { name: '会话历史' });
    expect(historyToggle.getAttribute('aria-controls')).toBe(history.id);
    expect(within(history).getByRole('link', { name: '新会话' }).getAttribute('href')).toBe('/');
    fireEvent.keyDown(document, { key: 'k', ctrlKey: true });
    expect(await screen.findByRole('dialog', { name: '搜索工作空间' })).toBeTruthy();
    expect(screen.getAllByRole('dialog')).toHaveLength(1);
    fireEvent.click(screen.getByRole('button', { name: '关闭搜索' }));
    fireEvent.click(screen.getByRole('button', { name: '搜索全部内容' }));
    expect(await screen.findByRole('dialog', { name: '搜索工作空间' })).toBeTruthy();
    expect(screen.getAllByRole('dialog')).toHaveLength(1);
    fireEvent.click(screen.getByRole('button', { name: '关闭搜索' }));
    expect(within(history).queryByRole('button', { name: '搜索会话' })).toBeNull();
    window.dispatchEvent(new Event('keeco:open-search'));
    expect(await screen.findByRole('dialog', { name: '搜索工作空间' })).toBeTruthy();
    expect(screen.getAllByRole('dialog')).toHaveLength(1);
  });

  it('switches the entire right area and restores home navigation state on return', async () => {
    setup();
    const rail = screen.getByRole('navigation', { name: '主导航' });
    const history = screen.getByRole('navigation', { name: '会话历史' });
    fireEvent.click(await within(history).findByRole('button', { name: '最近会话' }));
    for (const name of [applicationCatalog.files.name, '自动化任务']) {
      fireEvent.click(within(rail).getByRole('link', { name }));
      await waitFor(() =>
        expect(within(rail).getByRole('link', { name }).getAttribute('aria-current')).toBe('page')
      );
      // The history column persists behind every application window.
      expect(screen.getByRole('navigation', { name: '会话历史' })).toBe(history);
      expect(
        within(rail).getByRole('button', { name: '收起会话侧栏' }).getAttribute('aria-expanded')
      ).toBe('true');
    }
    fireEvent.click(within(rail).getByRole('link', { name: '主页' }));
    await waitFor(() => expect(screen.getByRole('navigation', { name: '会话历史' })).toBe(history));
    expect(
      within(history).getByRole('button', { name: '最近会话' }).getAttribute('aria-expanded')
    ).toBe('false');
    fireEvent.click(within(history).getByRole('link', { name: '新会话' }));
    await screen.findByLabelText('首页草稿');
    expect(within(rail).getByRole('link', { name: '主页' }).getAttribute('aria-current')).toBe(
      'page'
    );
  });

  it('keeps the session sidebar beside the file and knowledge navigation across pages', async () => {
    const router = setup('/files');
    const draft = await screen.findByLabelText('文件草稿');
    expect(screen.queryByLabelText('首页内容')).toBeNull();
    fireEvent.change(draft, { target: { value: '文件草稿内容' } });
    const rail = screen.getByRole('navigation', { name: '主导航' });
    const homeEntry = within(rail).getByRole('link', { name: '主页' });
    const toggle = within(rail).getByRole('button', { name: '收起会话侧栏' });
    const panel = screen.getByRole('navigation', { name: '文件位置' });
    const history = screen.getByRole('navigation', { name: '会话历史' });
    expect(rail.querySelector('img')).toBeNull();
    expect(toggle.getAttribute('aria-controls')).toBe(history.id);
    fireEvent.click(toggle);
    expect(screen.queryByRole('navigation', { name: '会话历史' })).toBeNull();
    // The file column stays put: its collapse belongs to a later phase
    // of the navigation rework.
    expect(screen.getByRole('navigation', { name: '文件位置' })).toBe(panel);
    expect(router.state.location.pathname).toBe('/files');
    expect(screen.getByLabelText('文件草稿')).toBe(draft);
    await act(async () => {
      await router.navigate('/knowledge');
    });
    expect(screen.getByRole('navigation', { name: '知识分类' })).toBeTruthy();
    expect(within(rail).getByRole('button', { name: '展开会话侧栏' })).toBe(toggle);
    fireEvent.click(toggle);
    expect(screen.getByRole('navigation', { name: '会话历史' })).toBe(history);
    fireEvent.click(homeEntry);
    fireEvent.click(homeEntry);
    expect(await screen.findByRole('navigation', { name: '会话历史' })).toBeTruthy();
    expect(within(rail).getByRole('link', { name: '主页' })).toBe(homeEntry);
    expect(within(rail).getByRole('button', { name: '收起会话侧栏' })).toBeTruthy();
  });

  it('closes pushed navigation when switching applications', async () => {
    state.appearance = { style: 'android', compact: true };
    setup('/session/one');
    fireEvent.click(screen.getByRole('button', { name: '展开导航' }));
    const sidebar = screen.getByRole('complementary', { name: '主导航' });
    expect(screen.getByRole('navigation', { name: '会话历史' })).toBeTruthy();
    expect(screen.queryByRole('dialog')).toBeNull();
    fireEvent.click(within(sidebar).getByRole('link', { name: '文件' }));
    await screen.findByLabelText('文件草稿');
    expect(document.querySelector('.sess-main')?.hasAttribute('inert')).toBe(false);
  });

  it('reuses one history sidebar across home and nested session routes', async () => {
    const router = setup();
    const history = await screen.findByRole('navigation', { name: '会话历史' });
    const rail = screen.getByRole('navigation', { name: '主导航' });
    expect(screen.getByText('统一首页')).toBeTruthy();
    fireEvent.click(await within(history).findByRole('button', { name: '最近会话' }));
    await act(async () => {
      await router.navigate('/session/one');
    });
    await screen.findByLabelText('会话草稿');
    expect(screen.getAllByRole('navigation', { name: '会话历史' })).toHaveLength(1);
    expect(screen.getByRole('navigation', { name: '会话历史' })).toBe(history);
    expect(screen.getByRole('navigation', { name: '主导航' })).toBe(rail);
    expect(
      within(history).getByRole('button', { name: '最近会话' }).getAttribute('aria-expanded')
    ).toBe('false');
    expect(document.querySelector('.desktop-application-window')).toBeNull();
    expect(screen.queryByRole('navigation', { name: '桌面应用栏' })).toBeNull();
    expect(await screen.findByText('会话工具栏')).toBeTruthy();
    fireEvent.click(screen.getByText('切换已有历史栏'));
    expect(screen.queryByRole('navigation', { name: '会话历史' })).toBeNull();
    fireEvent.click(within(rail).getByRole('button', { name: '展开会话侧栏' }));
    expect(screen.getByRole('navigation', { name: '会话历史' })).toBe(history);
  });

  it('toggles history independently of Home and preserves the conversation draft', async () => {
    const router = setup('/session/one?view=current#draft');
    const input = (await screen.findByLabelText('会话草稿')) as HTMLInputElement;
    fireEvent.change(input, { target: { value: '未发送的会话草稿' } });
    const history = screen.getByRole('navigation', { name: '会话历史' });
    const location = router.state.location;
    const rail = screen.getByRole('navigation', { name: '主导航' });
    const home = within(rail).getByRole('link', { name: '主页' });
    const toggle = within(rail).getByRole('button', { name: '收起会话侧栏' });
    const toggleMark = toggle.querySelector('[data-icon="workspace-sidebar"]');
    const homeIcon = home.querySelector('[data-icon="home"]');
    expect(toggleMark).toBeTruthy();
    expect(home.hasAttribute('aria-expanded')).toBe(false);
    for (let index = 0; index < 3; index++) {
      expect(toggle.getAttribute('aria-expanded')).toBe('true');
      fireEvent.click(toggle);
      expect(screen.queryByRole('navigation', { name: '会话历史' })).toBeNull();
      expect(toggle.getAttribute('aria-expanded')).toBe('false');
      expect(toggle.querySelector('[data-icon="workspace-sidebar"]')).toBe(toggleMark);
      expect(toggleMark?.getAttribute('data-active')).toBe('true');
      expect(within(rail).getByRole('button', { name: '展开会话侧栏' })).toBe(toggle);
      expect(home.querySelector('[data-icon="home"]')).toBe(homeIcon);
      expect(router.state.location).toBe(location);
      expect(input.value).toBe('未发送的会话草稿');
      fireEvent.click(toggle);
      expect(screen.getByRole('navigation', { name: '会话历史' })).toBe(history);
      expect(router.state.location).toBe(location);
      expect(screen.getByLabelText('会话草稿')).toBe(input);
      expect(input.value).toBe('未发送的会话草稿');
    }
    fireEvent.click(toggle);
    fireEvent.click(home);
    await screen.findByLabelText('首页草稿');
    expect(router.state.location.pathname).toBe('/');
    expect(within(rail).getByRole('button', { name: '展开会话侧栏' })).toBe(toggle);
    expect(screen.queryByRole('navigation', { name: '会话历史' })).toBeNull();
  });

  it('toggles compact navigation while preserving the conversation draft', async () => {
    state.appearance = { style: 'android', compact: true };
    const router = setup('/session/one');
    const input = (await screen.findByLabelText('会话草稿')) as HTMLInputElement;
    fireEvent.change(input, { target: { value: '窄屏会话草稿' } });
    const location = router.state.location;
    fireEvent.click(screen.getByRole('button', { name: '展开导航' }));
    const sidebar = screen.getByRole('complementary', { name: '主导航' });
    fireEvent.click(within(sidebar).getByRole('button', { name: '收起导航' }));
    expect(router.state.location).toBe(location);
    expect(input.value).toBe('窄屏会话草稿');
    expect(document.querySelector('.sess-main')?.hasAttribute('inert')).toBe(false);
  });

  it('restores retained surfaces and drafts through the mobile menu', async () => {
    state.appearance = { style: 'android', compact: true };
    const router = setup('/session/one');
    fireEvent.change(await screen.findByLabelText('会话草稿'), {
      target: { value: '会话里的草稿' }
    });
    await act(async () => {
      await router.navigate('/files?id=first');
    });
    fireEvent.change(await screen.findByLabelText('文件草稿'), {
      target: { value: '文件里的草稿' }
    });
    const open = () => {
      fireEvent.click(screen.getByRole('button', { name: '展开导航' }));
      return screen.getByRole('complementary', { name: '主导航' });
    };
    fireEvent.click(within(open()).getByRole('button', { name: '应用菜单' }));
    fireEvent.click(await screen.findByRole('menuitem', { name: '设置' }));
    await screen.findByLabelText('设置草稿');
    fireEvent.click(screen.getByRole('button', { name: '关闭设置' }));
    await waitFor(() => expect(router.state.location.search).toBe('?id=first'));
    expect((screen.getByLabelText('文件草稿') as HTMLInputElement).value).toBe('文件里的草稿');
    fireEvent.click(within(open()).getByRole('link', { name: '主页' }));
    await waitFor(() => expect(router.state.location.pathname).toBe('/session/one'));
    expect((screen.getByLabelText('会话草稿') as HTMLInputElement).value).toBe('会话里的草稿');
    fireEvent.click(within(open()).getByRole('link', { name: '文件' }));
    await waitFor(() => expect(router.state.location.search).toBe('?id=first'));
    expect((screen.getByLabelText('文件草稿') as HTMLInputElement).value).toBe('文件里的草稿');
  });

  it('preserves home and conversation drafts while other applications are active', async () => {
    const router = setup();
    const home = screen.getByLabelText('首页草稿') as HTMLInputElement;
    fireEvent.change(home, { target: { value: '还没有发送的想法' } });
    await act(async () => {
      await router.navigate('/session/one');
    });
    const session = (await screen.findByLabelText('会话草稿')) as HTMLInputElement;
    fireEvent.change(session, { target: { value: '继续讨论的草稿' } });
    await act(async () => {
      await router.navigate('/files');
    });
    expect(screen.queryByRole('textbox', { name: '会话草稿' })).toBeNull();
    await act(async () => {
      await router.navigate('/');
    });
    expect((screen.getByLabelText('首页草稿') as HTMLInputElement).value).toBe('还没有发送的想法');
    await act(async () => {
      await router.navigate('/session/one');
    });
    await waitFor(() =>
      expect((screen.getByLabelText('会话草稿') as HTMLInputElement).value).toBe('继续讨论的草稿')
    );
  });

  it('restores file and knowledge locations independently from the rail', async () => {
    const router = setup('/files?id=first');
    await screen.findByLabelText('文件草稿');
    const categories = screen.getByRole('navigation', { name: '文件位置' });
    const rail = within(screen.getByRole('navigation', { name: '主导航' }));
    const files = rail.getByRole('link', { name: '文件' });
    const knowledge = rail.getByRole('link', { name: '知识' });
    const browser = within(screen.getByRole('region', { name: '文件' }));
    const templates = within(categories).getByRole('link', { name: '模板' });
    expect(templates.getAttribute('href')).toBe('/files?section=templates');
    expect(templates.querySelector('[data-icon="templates"]')?.hasAttribute('data-active')).toBe(
      false
    );
    expect(
      within(categories)
        .getAllByRole('link')
        .map((item) => item.textContent)
    ).toEqual(['产物', '模板']);
    fireEvent.change(browser.getByLabelText('文件草稿'), { target: { value: '文件草稿内容' } });
    fireEvent.click(knowledge);
    const knowledgeCategories = within(await screen.findByRole('navigation', { name: '知识分类' }));
    expect(knowledgeCategories.getAllByRole('link').map((item) => item.textContent)).toEqual([
      '知识库',
      '记忆',
      '收藏夹',
      '共享资料',
      '已接入资料'
    ]);
    fireEvent.click(knowledgeCategories.getByRole('link', { name: '共享资料' }));
    await waitFor(() => expect(router.state.location.search).toBe('?section=tenant'));
    expect(knowledge.getAttribute('aria-current')).toBe('page');
    expect(files.getAttribute('aria-current')).toBeNull();
    fireEvent.click(files);
    await waitFor(() => expect(router.state.location.search).toBe('?id=first'));
    expect((browser.getByLabelText('文件草稿') as HTMLInputElement).value).toBe('文件草稿内容');
    expect(within(categories).queryByText('资料空间')).toBeNull();
    expect(within(categories).queryByRole('searchbox')).toBeNull();
    expect(within(categories).queryByRole('button', { name: '创建' })).toBeNull();
    expect(within(categories).queryByRole('link', { name: '全部' })).toBeNull();
    fireEvent.click(templates);
    await waitFor(() => expect(router.state.location.search).toBe('?section=templates'));
    expect(
      within(categories).getByRole('link', { name: '模板' }).getAttribute('aria-current')
    ).toBe('page');
    expect(templates.querySelector('[data-icon="templates"]')?.hasAttribute('data-active')).toBe(
      true
    );
    expect(browser.getByLabelText('文件地址').textContent).toBe('/files?section=templates');
    expect((browser.getByLabelText('文件草稿') as HTMLInputElement).value).toBe('文件草稿内容');
    fireEvent.click(knowledge);
    await waitFor(() => expect(router.state.location.search).toBe('?section=tenant'));
    expect(
      knowledgeCategories.getByRole('link', { name: '共享资料' }).getAttribute('aria-current')
    ).toBe('page');
  });

  it('keeps the marketplace in one surface and supports browser back', async () => {
    const router = setup('/market/plugins');
    const input = await screen.findByLabelText('商店草稿');
    fireEvent.change(input, { target: { value: '筛选条件' } });
    await act(async () => {
      await router.navigate('/market/skills');
    });
    expect(screen.getByLabelText('商店草稿')).toBe(input);
    await act(async () => {
      await router.navigate(-1);
    });
    expect(screen.getByLabelText('商店地址').textContent).toBe('/market/plugins');
    expect((input as HTMLInputElement).value).toBe('筛选条件');
  });

  it('keeps the materials navigation and heading available during module and document loading', async () => {
    let finishRead!: () => void;
    function Documents() {
      const [ready, setReady] = useState(false);
      finishRead = () => setReady(true);
      return (
        <>
          <input aria-label="搜索文档" />
          {ready ? <p>样例文档</p> : <ContentState busy title="正在读取文档" />}
        </>
      );
    }
    let finishModule!: (module: { default: typeof Documents }) => void;
    const pending = new Promise<{ default: typeof Documents }>((resolve) => {
      finishModule = resolve;
    });
    const LazyDocuments = lazy(() => pending);
    setup('/files', [
      { path: '/files', element: <Editor name="文件" /> },
      {
        path: '/knowledge',
        element: (
          <ResourcesCenter>
            <LazyDocuments />
          </ResourcesCenter>
        )
      }
    ]);
    const rail = screen.getByRole('navigation', { name: '主导航' });
    fireEvent.click(within(rail).getByRole('link', { name: '知识' }));
    const nav = await screen.findByRole('navigation', { name: '知识分类' });
    expect(await screen.findByText('正在读取资料…')).toBeTruthy();
    const heading = screen.getByRole('heading', { name: '知识库' });

    await act(async () => finishModule({ default: Documents }));
    expect(screen.getByText('正在读取文档')).toBeTruthy();
    expect(screen.getByRole('textbox', { name: '搜索文档' })).toBeTruthy();
    expect(screen.getByRole('heading', { name: '知识库' })).toBe(heading);
    expect(screen.getByRole('navigation', { name: '知识分类' })).toBe(nav);

    act(finishRead);
    expect(screen.getByText('样例文档')).toBeTruthy();
  });

  it('keeps the settings menu mounted during lazy category loading, repeat clicks and back navigation', async () => {
    let finishLoading!: (module: { default: () => React.JSX.Element }) => void;
    const delayedPage = new Promise<{ default: () => React.JSX.Element }>((resolve) => {
      finishLoading = resolve;
    });
    const loadPage = vi.fn(() => delayedPage);
    const LazyPage = lazy(loadPage);
    const routes: RouteObject[] = [
      {
        element: (
          <SettingsCenter>
            <Outlet />
          </SettingsCenter>
        ),
        children: [
          { path: '/settings', element: <Editor name="常规" /> },
          { path: '/notifications', element: <LazyPage /> },
          { path: '/profile', element: <Editor name="账号" /> }
        ]
      }
    ];
    const router = setup('/settings', routes);
    const nav = screen.getByRole('navigation', { name: '设置分类' });
    nav.scrollTop = 140;
    const search = screen.getByRole('searchbox', { name: '搜索设置' });
    fireEvent.change(search, { target: { value: '通知' } });
    fireEvent.click(within(nav).getByRole('link', { name: '通知' }));
    await waitFor(() => expect(router.state.location.pathname).toBe('/notifications'));
    await waitFor(() => expect(loadPage).toHaveBeenCalledOnce());
    expect(screen.queryByText('正在打开…')).toBeNull();
    expect(screen.getByRole('navigation', { name: '设置分类' })).toBe(nav);
    expect(nav.scrollTop).toBe(140);
    expect((search as HTMLInputElement).value).toBe('通知');
    await act(async () => {
      finishLoading({ default: () => <Editor name="通知" /> });
    });
    const draft = await screen.findByLabelText('通知草稿');
    fireEvent.change(draft, { target: { value: '尚未保存的内容' } });
    const rail = screen.getByRole('navigation', { name: '主导航' });
    const toggle = within(rail).getByRole('button', { name: '收起会话侧栏' });
    const history = screen.getByRole('navigation', { name: '会话历史' });
    const location = router.state.location;
    expect(toggle.getAttribute('aria-controls')).toBe(history.id);
    fireEvent.click(toggle);
    expect(screen.queryByRole('navigation', { name: '会话历史' })).toBeNull();
    expect(within(rail).getByRole('button', { name: '展开会话侧栏' })).toBe(toggle);
    expect(router.state.location).toBe(location);
    expect(screen.getByLabelText('通知草稿')).toBe(draft);
    // The settings column stays put: its collapse belongs to a later phase
    // of the navigation rework.
    expect(screen.getByRole('navigation', { name: '设置分类' })).toBe(nav);
    fireEvent.click(toggle);
    expect(screen.getByRole('navigation', { name: '会话历史' })).toBe(history);
    expect(screen.getByRole('navigation', { name: '设置分类' })).toBe(nav);
    expect((search as HTMLInputElement).value).toBe('通知');
    fireEvent.click(within(nav).getByRole('link', { name: '通知' }));
    expect(await screen.findByLabelText('通知草稿')).toBe(draft);
    expect((draft as HTMLInputElement).value).toBe('尚未保存的内容');
    fireEvent.change(search, { target: { value: '' } });
    fireEvent.click(within(nav).getByRole('link', { name: '账号' }));
    await screen.findByLabelText('账号草稿');
    expect(screen.getByRole('navigation', { name: '设置分类' })).toBe(nav);
    await act(async () => {
      await router.navigate(-1);
    });
    await screen.findByLabelText('通知草稿');
    expect(screen.getByRole('navigation', { name: '设置分类' })).toBe(nav);
    expect(screen.queryByText('正在打开…')).toBeNull();
    expect(document.querySelectorAll('.settings-layout')).toHaveLength(1);
  });

  it('clears retained application state when the account changes', async () => {
    const router = setup('/files');
    fireEvent.change(await screen.findByLabelText('文件草稿'), {
      target: { value: '原账号私有内容' }
    });
    state.user = {
      id: 'other',
      accountId: 'other-account',
      tenantId: 'other-tenant',
      productSurface: 'application'
    };
    await act(async () => {
      await router.navigate('/settings');
    });
    await act(async () => {
      await router.navigate('/files');
    });
    expect(((await screen.findByLabelText('文件草稿')) as HTMLInputElement).value).toBe('');
  });

  it.each(['/?purpose=conversion', '/agent'])('preserves the legacy redirect %s', async (path) => {
    setup(path);
    expect(await screen.findByLabelText('会话地址')).toBeTruthy();
  });

  it('pushes the retained application aside and opens settings from compact navigation', async () => {
    state.appearance = { style: 'android', compact: true };
    setup('/files');
    fireEvent.click(screen.getByRole('button', { name: '展开导航' }));
    const sidebar = screen.getByRole('complementary', { name: '主导航' });
    expect(document.querySelector('.sess-main')?.hasAttribute('inert')).toBe(true);
    expect(screen.queryByRole('dialog')).toBeNull();
    fireEvent.click(within(sidebar).getByRole('button', { name: '应用菜单' }));
    fireEvent.click(await screen.findByRole('menuitem', { name: '设置' }));
    await screen.findByLabelText('设置草稿');
    expect(document.querySelector('.sess-main')?.hasAttribute('inert')).toBe(false);
  });

  it('assigns resources and historical management links to their authoritative applications', () => {
    expect(applicationForLocation({ pathname: '/highlights', search: '' }).id).toBe('knowledge');
    expect(applicationForLocation({ pathname: '/files/sources', search: '' }).id).toBe('knowledge');
    expect(applicationForLocation({ pathname: '/files', search: '?section=tenant' }).id).toBe(
      'knowledge'
    );
    expect(applicationForLocation({ pathname: '/files', search: '?section=templates' }).id).toBe(
      'files'
    );
    expect(
      applicationForLocation({ pathname: '/console', search: '?tid=acme' }, testRegistry).id
    ).toBe('tenant.overview');
    expect(
      applicationForLocation({ pathname: '/console/users', search: '?tid=acme' }, testRegistry).id
    ).toBe('tenant.organization');
    expect(
      applicationForLocation({ pathname: '/tenant/settings', search: '?section=appearance' }).id
    ).toBe(applicationForLocation({ pathname: '/settings', search: '' }).id);
  });
});
