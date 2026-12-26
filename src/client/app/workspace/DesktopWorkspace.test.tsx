import { RouteReturnProvider } from '@keeco/shared/hooks/useRouteReturn';
import { UISurfaceProvider, type UISurfaceRegistry } from '@keeco/shared/pluginUI';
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
import { useSharedSessionLayout, type SessionLayoutContext } from '../session/SessionLayoutContext';
import { applicationForLocation } from './applications';
import { tenantMenu } from './menu/test/fixtures';
import { useDesktopWindow } from '@keeco/components/advanced/DesktopWindowContext';
import { LoadFailure } from '@keeco/components/basic/LoadFailure';
import { HomeSessionOpeningContext } from '../session/HomeSessionOpening';
import { desktopHomeRoute } from '../session/preloadSessionRoute';
import { CapabilitiesWorkspace } from './CapabilitiesWorkspace';
import { ResourcesCenter } from './ResourcesCenter';

vi.mock('../settings/MobileSettings', () => ({
  useMobileSettingDetails: () => ({}),
  mobileSettingsIcon: () => null,
  MobileSettingsDevice: () => null
}));
vi.mock('@keeco/shared/auth/useManagementScopes', () => ({
  useManagementScopes: () => ({
    offers: [],
    scopes: [{ tenantId: 'acme', roles: ['tenant_admin'], menu: tenantMenu }]
  })
}));
vi.mock('../../shared/hooks/useAccountConnection', () => ({
  useAccountConnection: () => ({ data: { mode: 'local' } })
}));
vi.mock('../plugins/sessionPeers', () => ({
  sessionPeers: { Navigation: () => null },
  peerDirectory: {},
  usePeerSessionDirectory: () => ({ available: true, data: { groups: [] } })
}));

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
function setup(
  initial = '/',
  settingsRoutes?: RouteObject[],
  registry: UISurfaceRegistry | null = null
) {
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
    [
      {
        element: (
          <RouteReturnProvider>
            <DesktopWorkspace routes={routes} />
          </RouteReturnProvider>
        ),
        children: routes
      }
    ],
    { initialEntries: [initial] }
  );
  render(
    <QueryClientProvider client={queryClient}>
      <ComponentsApp>
        <UISurfaceProvider value={registry}>
          <RouterProvider router={router} />
        </UISurfaceProvider>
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

it('offers an available desktop download in the main navigation utilities', async () => {
  const state = { phase: 'available', version: '1.2.0', currentVersion: '1.1.0', percent: 0 };
  const downloadUpdate = vi.fn(async () => ({ ...state, phase: 'downloading' }));
  vi.stubGlobal('keecoHost', {
    version: 1,
    getStatus: vi.fn(async () => null),
    onStatus: () => () => {},
    getUpdate: async () => state,
    onUpdate: () => () => {},
    downloadUpdate
  });
  try {
    setup();
    const rail = within(await screen.findByRole('navigation', { name: '主导航' }));
    fireEvent.click(await rail.findByRole('button', { name: '下载更新' }));
    expect(downloadUpdate).toHaveBeenCalledOnce();
    expect(await rail.findByRole('button', { name: '下载中 0%' })).toBeTruthy();
  } finally {
    vi.unstubAllGlobals();
  }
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
  // The session column is hosted inside the workspace sidebar now; its loading
  // state resolves independently of the home draft.
  const history = within(rail);
  expect(history.getByText('读取中…').closest('[role="status"]')).toBeTruthy();
  fireEvent.change(draft, { target: { value: '等待时输入' } });
  await act(async () => finishHistory());
  expect(screen.getByLabelText('首页草稿')).toBe(draft);
  expect(draft.value).toBe('等待时输入');
  expect(screen.getByRole('navigation', { name: '主导航' })).toBe(rail);
  expect(screen.getByRole('link', { name: '已有会话' })).toBeTruthy();
});

it('retires the projects rail entry into the session surface without a dock panel', async () => {
  setup();
  const rail = await screen.findByRole('navigation', { name: '主导航' });
  const entries = rail.querySelectorAll(
    '.workspace-rail-primary > a, .workspace-rail-primary > button'
  );
  expect(
    Array.from(entries).map((entry) => entry.getAttribute('aria-label') ?? entry.textContent)
  ).toEqual(['KeeBot', '资料', '能力市场', '自动化任务']);
  expect(within(rail).queryByRole('link', { name: '项目' })).toBeNull();
  expect(
    applicationForLocation({ pathname: '/projects', search: '?project=a&tab=memory' }).id
  ).toBe('session');
  // The dock tool panel is retired: main tabs live in the session window's strip.
  expect(screen.queryByRole('button', { name: '展开工具面板' })).toBeNull();
  expect(screen.queryByRole('complementary', { name: '工具面板' })).toBeNull();
  expect(screen.getByLabelText('首页内容')).toBeTruthy();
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
    expect(shell?.querySelector('.workspace-sidebar')).toBe(
      screen.getByRole('navigation', { name: '主导航' })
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

  it('opens the market tab of the dock panel from the rail without leaving the surface', async () => {
    const router = setup();
    const rail = screen.getByRole('navigation', { name: '主导航' });
    expect(
      Array.from(
        rail.querySelectorAll('.workspace-rail-primary > a, .workspace-rail-primary > button')
      ).map((link) => link.getAttribute('aria-label') ?? link.textContent)
    ).toEqual([
      ...workspaceNavEntries.filter(({ key }) => key !== 'home').map(({ title }) => title)
    ]);
    // The brand lockup is the home entry; it carries the active state instead.
    const home = within(rail).getByRole('link', { name: '返回主页' });
    expect(home.getAttribute('aria-current')).toBe('page');
    const capability = within(rail).getByRole('button', { name: '能力市场' });
    fireEvent.click(capability);
    // The market main tab lives in the session window's strip; from the home
    // surface the session page comes forward to carry it.
    await waitFor(() => expect(router.state.location.pathname).toBe('/session'));
    expect(screen.queryByRole('button', { name: '展开工具面板' })).toBeNull();
    expect(screen.queryByRole('menu', { name: '能力分类' })).toBeNull();
    for (const name of ['记忆', '智能体中心', '系统设置', '授权'])
      expect(within(rail).queryByRole('link', { name })).toBeNull();
    // Search and the application menu live in the session top bar now; the
    // rail footer keeps only the device switcher.
    expect(rail.querySelector('.session-device-trigger')).toBeTruthy();
    expect(within(rail).queryByRole('button', { name: '搜索全部内容' })).toBeNull();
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
    const rail = screen.getByRole('navigation', { name: '主导航' });
    await screen.findByRole('navigation', { name: '能力分类' });
    const toggle = within(rail).getByRole('button', { name: '收起导航' });
    const draft = (await screen.findByLabelText('商店草稿')) as HTMLInputElement;
    fireEvent.change(draft, { target: { value: '正在编辑' } });
    const location = router.state.location;

    expect(toggle.getAttribute('aria-expanded')).toBe('true');
    fireEvent.click(toggle);
    expect(
      within(rail).getByRole('button', { name: '展开导航' }).getAttribute('aria-expanded')
    ).toBe('false');
    // The absorbed session column folds away with the sidebar.
    expect(screen.queryByRole('button', { name: '最近会话' })).toBeNull();
    // The capability catalog column stays put: its collapse belongs to a
    // later phase of the navigation rework.
    expect(screen.getByRole('navigation', { name: '能力分类' })).toBeTruthy();
    expect(router.state.location).toBe(location);
    expect(draft.value).toBe('正在编辑');

    fireEvent.click(within(rail).getByRole('button', { name: '展开导航' }));
    expect(await screen.findByRole('button', { name: '最近会话' })).toBeTruthy();
    expect((screen.getByLabelText('商店草稿') as HTMLInputElement).value).toBe('正在编辑');
    fireEvent.click(within(rail).getByRole('button', { name: '能力市场' }));
    // The market main tab lives in the session window; the session surface
    // comes forward and replaces the retired market route's surface (both
    // share the session window identity).
    await waitFor(() => expect(router.state.location.pathname).toBe('/session'));
    expect(screen.queryByRole('navigation', { name: '能力分类' })).toBeNull();
    fireEvent.click(within(rail).getByRole('button', { name: '收起导航' }));
    fireEvent.click(within(rail).getByRole('button', { name: '展开导航' }));
    expect(screen.getByRole('button', { name: '最近会话' })).toBeTruthy();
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

  it('shows the unified empty state when there are no projects or conversations', async () => {
    state.emptyHistory = true;
    setup();
    await screen.findByText('暂无会话', undefined, { timeout: 5000 });
    // Empty catalog: the home sidebar renders no projects partition at all;
    // creation lives on the session surface's sidebar and the mobile quick action.
    expect(screen.queryByRole('button', { name: '新建项目' })).toBeNull();
    expect(screen.queryByRole('button', { name: '项目' })).toBeNull();
    expect(screen.queryByRole('button', { name: '最近会话' })).toBeNull();
    // The new-session entry stays only at the top of the sidebar.
    expect(screen.getByRole('link', { name: '新会话' })).toBeTruthy();
    expect(screen.queryByRole('link', { name: '开始新会话' })).toBeNull();
    expect(screen.queryByText('将相关会话与资料整理到项目中。')).toBeNull();
  });

  it('persists the collapsed rail across remounts', async () => {
    setup();
    const rail = await screen.findByRole('navigation', { name: '主导航' });
    fireEvent.click(within(rail).getByRole('button', { name: '收起导航' }));
    expect(localStorage.getItem('keeco.workspace-sidebar.expanded')).toBe('false');
    cleanup();
    setup();
    const remounted = await screen.findByRole('navigation', { name: '主导航' });
    expect(within(remounted).getByRole('button', { name: '展开导航' })).toBeTruthy();
    expect(within(remounted).queryByRole('button', { name: '收起导航' })).toBeNull();
    fireEvent.click(within(remounted).getByRole('button', { name: '展开导航' }));
    expect(localStorage.getItem('keeco.workspace-sidebar.expanded')).toBe('true');
  });

  it('keeps search and the application menu reachable on the collapsed rail', async () => {
    setup();
    const rail = await screen.findByRole('navigation', { name: '主导航' });
    fireEvent.click(within(rail).getByRole('button', { name: '收起导航' }));
    expect(within(rail).getByRole('button', { name: '展开导航' })).toBeTruthy();
    expect(within(rail).getByRole('link', { name: '新会话' }).getAttribute('href')).toBe('/');
    fireEvent.click(within(rail).getByRole('button', { name: '搜索全部内容' }));
    expect(await screen.findByRole('dialog', { name: '搜索工作空间' })).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: '关闭搜索' }));
    expect(within(rail).getByRole('button', { name: '应用菜单' })).toBeTruthy();
    fireEvent.click(within(rail).getByRole('button', { name: '展开导航' }));
    expect(within(rail).getAllByRole('link', { name: '新会话' })).toHaveLength(1);
    expect(within(rail).getByRole('link', { name: '新会话' }).textContent).toContain('新会话');
  });

  it('starts a new conversation from the collapsed rail', async () => {
    const router = setup('/session/one');
    await screen.findByLabelText('会话草稿');
    const rail = screen.getByRole('navigation', { name: '主导航' });
    fireEvent.click(within(rail).getByRole('button', { name: '收起导航' }));
    fireEvent.click(within(rail).getByRole('link', { name: '新会话' }));
    await screen.findByLabelText('首页草稿');
    expect(router.state.location.pathname).toBe('/');
    expect(router.state.location.state).toEqual({ newConversation: true });
  });

  it('opens the project directory for the mobile project entry', async () => {
    state.appearance = { style: 'android', compact: true };
    const router = setup();
    expect(screen.queryByRole('complementary', { name: '主导航' })).toBeNull();
    await act(async () => {
      await router.navigate('/session?navigation=projects');
    });
    const sidebar = await screen.findByRole('complementary', { name: '主导航' });
    expect(sidebar.getAttribute('aria-hidden')).toBe('false');
    expect(await within(sidebar).findByRole('heading', { name: '项目与会话' })).toBeTruthy();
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
    const toggle = within(rail).getByRole('button', { name: '收起导航' });
    expect(toggle.getAttribute('aria-expanded')).toBe('true');
    // The absorbed session column offers the new-session entry against home.
    const newSession = within(rail).getByRole('link', { name: '新会话' });
    expect(newSession.getAttribute('href')).toBe('/');
    fireEvent.keyDown(document, { key: 'k', ctrlKey: true });
    expect(await screen.findByRole('dialog', { name: '搜索工作空间' })).toBeTruthy();
    expect(screen.getAllByRole('dialog')).toHaveLength(1);
    fireEvent.click(screen.getByRole('button', { name: '关闭搜索' }));
    fireEvent.click(screen.getByRole('button', { name: '搜索全部内容' }));
    expect(await screen.findByRole('dialog', { name: '搜索工作空间' })).toBeTruthy();
    expect(screen.getAllByRole('dialog')).toHaveLength(1);
    fireEvent.click(screen.getByRole('button', { name: '关闭搜索' }));
    expect(within(rail).queryByRole('button', { name: '搜索会话' })).toBeNull();
    window.dispatchEvent(new Event('keeco:open-search'));
    expect(await screen.findByRole('dialog', { name: '搜索工作空间' })).toBeTruthy();
    expect(screen.getAllByRole('dialog')).toHaveLength(1);
  });

  it('switches the entire right area and restores home navigation state on return', async () => {
    setup();
    const rail = screen.getByRole('navigation', { name: '主导航' });
    fireEvent.click(await within(rail).findByRole('button', { name: '最近会话' }));
    // The 资料 entry retired into the session window's materials main tab: the
    // rail entry is a button that brings the session surface forward.
    fireEvent.click(within(rail).getByRole('button', { name: applicationCatalog.files.name }));
    await waitFor(() => expect(screen.getByLabelText('会话草稿')).toBeTruthy());
    expect(screen.queryByRole('navigation', { name: '资料分类' })).toBeNull();
    for (const name of ['自动化任务']) {
      fireEvent.click(within(rail).getByRole('link', { name }));
      await waitFor(() =>
        expect(within(rail).getByRole('link', { name }).getAttribute('aria-current')).toBe('page')
      );
      // The absorbed session column persists behind every application window.
      expect(screen.getByRole('button', { name: '最近会话' })).toBeTruthy();
      expect(
        within(rail).getByRole('button', { name: '收起导航' }).getAttribute('aria-expanded')
      ).toBe('true');
    }
    fireEvent.click(within(rail).getByRole('link', { name: '返回主页' }));
    await screen.findByLabelText('首页草稿');
    fireEvent.click(within(rail).getByRole('link', { name: '新会话' }));
    await screen.findByLabelText('首页草稿');
    expect(within(rail).getByRole('link', { name: '返回主页' }).getAttribute('aria-current')).toBe(
      'page'
    );
  });

  it('opens 资料 as a session-window main tab without mounting a second sidebar', async () => {
    const router = setup('/session/one');
    const draft = await screen.findByLabelText('会话草稿');
    fireEvent.change(draft, { target: { value: '会话草稿内容' } });
    const rail = screen.getByRole('navigation', { name: '主导航' });
    fireEvent.click(within(rail).getByRole('button', { name: applicationCatalog.files.name }));
    // The session window stays put; no materials sidebar appears anywhere.
    await waitFor(() =>
      expect(within(rail).getByRole('button', { name: applicationCatalog.files.name })).toBeTruthy()
    );
    expect(router.state.location.pathname).toBe('/session/one');
    expect(screen.queryByRole('navigation', { name: '资料分类' })).toBeNull();
    expect(screen.getByLabelText('会话草稿')).toBe(draft);
    fireEvent.click(within(rail).getByRole('button', { name: '收起导航' }));
    expect(screen.queryByRole('button', { name: '最近会话' })).toBeNull();
    fireEvent.click(within(rail).getByRole('button', { name: '展开导航' }));
    expect(await screen.findByRole('button', { name: '最近会话' })).toBeTruthy();
    fireEvent.click(within(rail).getByRole('link', { name: '返回主页' }));
    expect(await screen.findByLabelText('首页草稿')).toBeTruthy();
    expect(within(rail).getByRole('button', { name: '收起导航' })).toBeTruthy();
  });

  it('closes pushed navigation when switching applications from the device menu', async () => {
    state.appearance = { style: 'android', compact: true };
    const router = setup('/session/one');
    fireEvent.click(screen.getByRole('button', { name: '展开导航' }));
    const sidebar = screen.getByRole('complementary', { name: '主导航' });
    expect(screen.getByRole('navigation', { name: '会话历史' })).toBeTruthy();
    expect(screen.queryByRole('dialog')).toBeNull();
    // The 资料 entry opens the session window's materials main tab directly
    // instead of the retired /files surface's redirect hop.
    fireEvent.click(within(sidebar).getByRole('link', { name: '资料' }));
    await waitFor(() => expect(router.state.location.search).toBe('?materials=self'));
    expect(screen.queryByRole('navigation', { name: '资料分类' })).toBeNull();
    expect(document.querySelector('.sess-main')?.hasAttribute('inert')).toBe(false);
  });

  it('reuses one history sidebar across home and nested session routes', async () => {
    const router = setup();
    const rail = screen.getByRole('navigation', { name: '主导航' });
    expect(screen.getByText('统一首页')).toBeTruthy();
    fireEvent.click(await within(rail).findByRole('button', { name: '最近会话' }));
    await act(async () => {
      await router.navigate('/session/one');
    });
    await screen.findByLabelText('会话草稿');
    // One sidebar hosts home and session routes; no second history column.
    expect(screen.getAllByRole('navigation', { name: '主导航' })).toHaveLength(1);
    expect(screen.getByRole('navigation', { name: '主导航' })).toBe(rail);
    expect(screen.queryByRole('navigation', { name: '会话历史' })).toBeNull();
    expect(screen.getByRole('button', { name: '最近会话' })).toBeTruthy();
    expect(document.querySelector('.desktop-application-window')).toBeNull();
    expect(screen.queryByRole('navigation', { name: '桌面应用栏' })).toBeNull();
    expect(await screen.findByText('会话工具栏')).toBeTruthy();
    fireEvent.click(screen.getByText('切换已有历史栏'));
    expect(screen.getByRole('button', { name: '最近会话' })).toBeTruthy();
    fireEvent.click(within(rail).getByRole('button', { name: '收起导航' }));
    expect(screen.queryByRole('button', { name: '最近会话' })).toBeNull();
    fireEvent.click(within(rail).getByRole('button', { name: '展开导航' }));
    expect(screen.getByRole('button', { name: '最近会话' })).toBeTruthy();
  });

  it('toggles history independently of Home and preserves the conversation draft', async () => {
    const router = setup('/session/one?view=current#draft');
    const input = (await screen.findByLabelText('会话草稿')) as HTMLInputElement;
    fireEvent.change(input, { target: { value: '未发送的会话草稿' } });
    const location = router.state.location;
    const rail = screen.getByRole('navigation', { name: '主导航' });
    for (let index = 0; index < 3; index++) {
      // Collapse and expand swap distinct controls; re-query each pass so the
      // detached toggle from the previous pass is never reused.
      const toggle = within(rail).getByRole('button', { name: '收起导航' });
      expect(toggle.getAttribute('aria-expanded')).toBe('true');
      fireEvent.click(toggle);
      expect(screen.queryByRole('button', { name: '最近会话' })).toBeNull();
      const expand = within(rail).getByRole('button', { name: '展开导航' });
      expect(expand.getAttribute('aria-expanded')).toBe('false');
      expect(router.state.location).toBe(location);
      expect(input.value).toBe('未发送的会话草稿');
      fireEvent.click(expand);
      expect(screen.getByRole('button', { name: '最近会话' })).toBeTruthy();
      expect(router.state.location).toBe(location);
      expect(screen.getByLabelText('会话草稿')).toBe(input);
      expect(input.value).toBe('未发送的会话草稿');
    }
    fireEvent.click(within(rail).getByRole('link', { name: '返回主页' }));
    await screen.findByLabelText('首页草稿');
    expect(router.state.location.pathname).toBe('/');
    // History stays collapsible on the home surface too.
    fireEvent.click(within(rail).getByRole('button', { name: '收起导航' }));
    expect(
      within(rail).getByRole('button', { name: '展开导航' }).getAttribute('aria-expanded')
    ).toBe('false');
    expect(screen.queryByRole('button', { name: '最近会话' })).toBeNull();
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

  it('returns from projects to the phone homepage even after opening a conversation', async () => {
    state.appearance = { style: 'ios', compact: true };
    await desktopHomeRoute.preload();
    const router = setup('/?homeView=grouped');
    await screen.findByRole('textbox', { name: '首页草稿' });
    await act(async () => {
      await router.navigate('/session/one');
    });
    await screen.findByLabelText('会话草稿');
    await act(async () => {
      await router.navigate('/projects');
    });
    await screen.findByRole('textbox', { name: '项目草稿' });
    fireEvent.click(screen.getByRole('button', { name: '展开导航' }));
    const sidebar = within(screen.getByRole('complementary', { name: '主导航' }));
    fireEvent.click(sidebar.getByRole('link', { name: '主页' }));
    await screen.findByRole('textbox', { name: '首页草稿' });
    expect(router.state.location.pathname + router.state.location.search).toBe('/');
    expect(screen.queryByRole('complementary', { name: '主导航' })).toBeNull();
  });

  it('restores retained drafts through the phone session list and back navigation', async () => {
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
    // The settings surface replaces the drawer trigger; closing it hands back
    // to the retained files surface where the navigation drawer lives again.
    fireEvent.click(screen.getByRole('button', { name: '关闭设置' }));
    await screen.findByLabelText('文件草稿');
    fireEvent.click(within(open()).getByRole('link', { name: '资料' }));
    await waitFor(() => expect(router.state.location.search).toBe('?id=first'));
    expect((screen.getByLabelText('文件草稿') as HTMLInputElement).value).toBe('文件里的草稿');
    fireEvent.click(await within(open()).findByRole('link', { name: '已有会话' }));
    await waitFor(() => expect(router.state.location.pathname).toBe('/session/one'));
    expect((screen.getByLabelText('会话草稿') as HTMLInputElement).value).toBe('会话里的草稿');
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

  it('retires the rail 资料 entry into the session surface and drops the second sidebar', async () => {
    const router = setup('/files?id=first');
    await screen.findByLabelText('文件草稿');
    // The retired surface no longer mounts the materials navigation beside it.
    expect(screen.queryByRole('navigation', { name: '资料分类' })).toBeNull();
    fireEvent.change(screen.getByLabelText('文件草稿'), { target: { value: '文件草稿内容' } });
    await act(async () => {
      await router.navigate('/settings');
    });
    // The rail 资料 entry is a button that brings the session surface forward;
    // the materials content lives in the session window's tab strip.
    fireEvent.click(
      within(screen.getByRole('navigation', { name: '主导航' })).getByRole('button', {
        name: applicationCatalog.files.name
      })
    );
    await waitFor(() => expect(router.state.location.pathname).toBe('/session'));
    expect(screen.getByLabelText('会话草稿')).toBeTruthy();
    expect(screen.queryByRole('navigation', { name: '资料分类' })).toBeNull();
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

  it('lands a unified-workspace knowledge deep link on the session surface', async () => {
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
    const router = setup('/knowledge', [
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
    // The knowledge surface retired into the session window's materials main
    // tab, so the unified workspace redirects the legacy shell away from
    // /knowledge; hosts without the main-tab host keep the standalone shell.
    await waitFor(() => expect(router.state.location.pathname).toBe('/session'));
    expect(router.state.location.search).toBe('?materials=knowledge');
    expect(screen.queryByRole('navigation', { name: '资料分类' })).toBeNull();
    void finishModule;
    void finishRead;
  });

  const compactSettingsRoutes: RouteObject[] = [
    { path: '/', element: <Editor name="主页" /> },
    { path: '/session/:id', element: <Editor name="会话" /> },
    { path: '/files', element: <Editor name="文件" /> },
    {
      element: (
        <SettingsCenter>
          <Outlet />
        </SettingsCenter>
      ),
      children: [
        { path: '/settings', element: <Editor name="常规" /> },
        { path: '/settings/capabilities/plugins', element: <Editor name="插件" /> }
      ]
    }
  ];

  it('leaves the current settings entry untouched when the draft guard rejects back or close', async () => {
    state.appearance = { style: 'android', compact: true };
    const guard = vi.fn(() => false);
    function GuardedPanel() {
      const register = useSharedSessionLayout()?.setDraftNavigationGuard;
      useEffect(() => {
        register?.(guard);
        return () => register?.(undefined);
      }, [register]);
      return <p>未保存</p>;
    }
    const router = setup('/files', [
      ...compactSettingsRoutes,
      {
        path: '/settings/models',
        element: (
          <SettingsCenter>
            <GuardedPanel />
          </SettingsCenter>
        )
      }
    ]);
    await act(() => router.navigate('/settings'));
    fireEvent.click(await screen.findByRole('link', { name: '模型' }));
    await screen.findByText('未保存');
    const original = router.state.location;
    fireEvent.click(screen.getByRole('button', { name: '返回设置' }));
    fireEvent.click(screen.getByRole('button', { name: '关闭设置' }));
    expect(guard).toHaveBeenCalledTimes(2);
    expect(router.state.location).toEqual(original);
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
    const toggle = within(rail).getByRole('button', { name: '收起导航' });
    const location = router.state.location;
    fireEvent.click(toggle);
    expect(screen.queryByRole('button', { name: '最近会话' })).toBeNull();
    expect(
      within(rail).getByRole('button', { name: '展开导航' }).getAttribute('aria-expanded')
    ).toBe('false');
    expect(router.state.location).toBe(location);
    expect(screen.getByLabelText('通知草稿')).toBe(draft);
    // The settings column stays put: its collapse belongs to a later phase
    // of the navigation rework.
    expect(screen.getByRole('navigation', { name: '设置分类' })).toBe(nav);
    fireEvent.click(within(rail).getByRole('button', { name: '展开导航' }));
    expect(screen.getByRole('button', { name: '最近会话' })).toBeTruthy();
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
    expect(applicationForLocation({ pathname: '/highlights', search: '' }).id).toBe(
      applicationForLocation({ pathname: '/files', search: '' }).id
    );
    expect(
      applicationForLocation({ pathname: '/tenant/settings', search: '?section=appearance' }).id
    ).toBe(applicationForLocation({ pathname: '/settings', search: '' }).id);
  });
});
