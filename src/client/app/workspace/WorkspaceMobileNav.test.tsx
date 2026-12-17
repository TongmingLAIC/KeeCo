import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { MemoryRouter, useLocation } from 'react-router-dom';
import { afterEach, expect, it, vi } from 'vitest';
import { WorkspaceMobileNav } from './WorkspaceMobileNav';
import { workspaceNavEntries } from './workspaceNavEntries';
const state = vi.hoisted(() => ({
  activate: vi.fn(),
  toggle: vi.fn(),
  guard: vi.fn(() => true),
  login: vi.fn(),
  loadMore: vi.fn(),
  native: false,
  user: null as { productSurface: 'web' | 'application'; deviceName?: string } | null,
  status: 'authenticated'
}));
vi.mock('../../shared/api/mobileNativeTransport', () => ({
  hasMobileNativeCarrier: () => state.native
}));
vi.mock('@keeco/shared/auth', () => ({
  useAuth: () => ({ status: state.status, user: state.user })
}));
vi.mock('@keeco/shared/auth/authChallengeContext', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@keeco/shared/auth/authChallengeContext')>();
  return { ...actual, useAuthChallenge: () => ({ requestLogin: state.login }) };
});

vi.mock('./WorkspaceAccountMenu', () => ({
  WorkspaceAccountMenu: () => <button>应用菜单</button>
}));
vi.mock('../desktop/MobileHomeDevices', () => ({
  MobileHomeDevices: ({
    selected,
    localLabel,
    onSelect
  }: {
    selected: string;
    localLabel?: string;
    onSelect: (id: string) => void;
  }) => (
    <button onClick={() => onSelect(selected ? '' : 'computer')}>
      {selected || localLabel || '本机'}
    </button>
  )
}));
vi.mock('../session/SessionLayoutContext', () => ({
  useSharedSessionLayout: () => ({
    historyOpen: true,
    toggleHistory: state.toggle,
    beforeNavigate: state.guard,
    mobileSidebarHistory: { recent: '最近会话摘要', all: '完整会话列表' },
    recentHistory: {
      home: { catalog: { available: true }, hasMore: true, loadMore: state.loadMore }
    }
  })
}));
function Location() {
  const location = useLocation();
  return (
    <output aria-label="地址" data-fresh={location.state?.newConversation}>
      {location.pathname + location.search}
    </output>
  );
}
function show(path = '/files', returnTo?: string) {
  const location = new URL(path, 'https://keeco.invalid');
  return render(
    <MemoryRouter
      initialEntries={[
        {
          pathname: location.pathname,
          search: location.search,
          state: { sessionReturnTo: returnTo }
        }
      ]}
    >
      <WorkspaceMobileNav
        entries={workspaceNavEntries.filter(({ key }) => key !== 'kee' || !state.native)}
        surfaces={[
          {
            id: 'market',
            location: {
              pathname: '/market/plugins',
              search: '?keyword=retained',
              hash: '',
              state: null,
              key: 'market'
            }
          },
          {
            id: 'session',
            location: {
              pathname: '/session/retained',
              search: '',
              hash: '',
              state: null,
              key: 'retained'
            }
          }
        ]}
        activateApplication={state.activate}
      />
      <Location />
    </MemoryRouter>
  );
}
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.clearAllMocks();
  state.guard.mockReturnValue(true);
  state.status = 'authenticated';
  state.native = false;
  state.user = null;
});
it.each(['web', 'application'] as const)(
  'keeps the full application menu reachable in narrow %s navigation',
  (productSurface) => {
    state.user = { productSurface };
    show();
    expect(screen.getByRole('button', { name: '应用菜单' })).toBeTruthy();
    expect(screen.queryByRole('link', { name: '设置' })).toBeNull();
  }
);
it('keeps native navigation aligned with the shared application groups', () => {
  state.native = true;
  show();
  expect(screen.getByRole('link', { name: '主页' })).toBeTruthy();
  expect(screen.getByRole('link', { name: '设置' })).toBeTruthy();
  for (const name of ['文件', '知识', '能力中心', '自动化']) {
    expect(screen.getAllByRole('link', { name })).toHaveLength(1);
  }
  for (const name of ['应用商店', '考拉', '授权']) {
    expect(screen.queryByRole('link', { name })).toBeNull();
  }
});
it('keeps native settings in the footer and conversation actions in shared history', () => {
  state.native = true;
  state.user = { productSurface: 'application', deviceName: '测试手机' };
  show();
  expect(screen.getByRole('button', { name: '本机' })).toBeTruthy();
  expect(screen.getByRole('link', { name: '设置' })).toBeTruthy();
  expect(document.querySelector('a[href="/session/companion"]')).toBeNull();
  expect(screen.queryByRole('dialog')).toBeNull();
  expect(screen.queryByText('模型')).toBeNull();
  fireEvent.click(screen.getByRole('button', { name: '收起导航' }));
  expect(state.toggle).toHaveBeenCalledOnce();
});
it('restores the retained session through the existing host authority', () => {
  show();
  fireEvent.click(screen.getByRole('link', { name: '主页' }));
  expect(state.activate).toHaveBeenCalledWith('session', '/');
});

it.each([
  ['/session/remote?device=computer', undefined],
  ['/session/remote', '/?homeDevice=computer']
])('returns from %s to the selected device through the sidebar brand', (path, returnTo) => {
  show(path, returnTo);
  fireEvent.click(screen.getByRole('link', { name: '返回首页' }));
  expect(screen.getByLabelText('地址').textContent).toBe('/?homeDevice=computer');
});

it('preserves a guarded draft when the sidebar brand is used', () => {
  state.guard.mockReturnValue(false);
  show('/session/current');
  fireEvent.click(screen.getByRole('link', { name: '返回首页' }));
  expect(screen.getByLabelText('地址').textContent).toBe('/session/current');
});
it('honors a refused draft guard', () => {
  state.guard.mockReturnValue(false);
  show();
  fireEvent.click(screen.getByRole('link', { name: '主页' }));
  expect(state.activate).not.toHaveBeenCalled();
  expect(screen.getByLabelText('地址').textContent).toBe('/files');
});
it('opens the requested destination when no matching surface is retained', () => {
  show();
  fireEvent.click(screen.getByRole('link', { name: '自动化' }));
  expect(state.activate).not.toHaveBeenCalled();
  expect(screen.getByLabelText('地址').textContent).toBe('/automations');
});

it('opens the capabilities overview even when a plugin surface is retained', () => {
  show();
  fireEvent.click(screen.getByRole('link', { name: '能力中心' }));
  expect(state.activate).not.toHaveBeenCalled();
  expect(screen.getByLabelText('地址').textContent).toBe('/market');
});

it('starts a fresh conversation only when the draft guard permits it', () => {
  show('/session/current');
  const start = screen.getByRole('link', { name: '新会话' });
  state.guard.mockReturnValueOnce(false);
  fireEvent.click(start);
  expect(screen.getByLabelText('地址').textContent).toBe('/session/current');
  expect(state.toggle).not.toHaveBeenCalled();
  fireEvent.click(start);
  expect(state.toggle).toHaveBeenCalledOnce();
  expect(screen.getByLabelText('地址').textContent).toBe('/');
  expect(screen.getByLabelText('地址').dataset.fresh).toBe('true');
  fireEvent.click(screen.getByRole('link', { name: '主页' }));
  expect(state.toggle).toHaveBeenCalledTimes(2);
  expect(screen.getByLabelText('地址').textContent).toBe('/');
  expect(screen.getByLabelText('地址').dataset.fresh).toBeUndefined();
  expect(state.activate).not.toHaveBeenCalled();
});

it('loads older sessions inside the drawer and hands search to the workspace', () => {
  let reveal!: () => void;
  let root: Element | Document | null | undefined;
  vi.stubGlobal(
    'IntersectionObserver',
    class {
      constructor(callback: IntersectionObserverCallback, options?: IntersectionObserverInit) {
        root = options?.root;
        reveal = () =>
          callback(
            [{ isIntersecting: true } as IntersectionObserverEntry],
            this as unknown as IntersectionObserver
          );
      }
      observe() {}
      disconnect() {}
    }
  );
  show('/');
  expect(screen.getByText('最近会话摘要')).toBeTruthy();
  expect(screen.queryByRole('button', { name: '最近使用' })).toBeNull();
  expect(screen.queryByText('完整会话列表')).toBeNull();
  expect(root).toBe(document.querySelector('.mobile-menu-scroll'));
  expect(state.loadMore).not.toHaveBeenCalled();
  reveal();
  reveal();
  expect(state.loadMore).toHaveBeenCalledOnce();
  const search = vi.fn();
  window.addEventListener('keeco:open-search', search, { once: true });
  fireEvent.click(screen.getByRole('button', { name: '搜索' }));
  expect(search).toHaveBeenCalledOnce();
  expect(state.toggle).toHaveBeenCalledOnce();
});

it('keeps the project directory behind explicit project navigation', () => {
  show('/session?navigation=projects');
  expect(screen.getByText('完整会话列表')).toBeTruthy();
  expect(screen.queryByText('最近会话摘要')).toBeNull();
  expect(screen.queryByRole('button', { name: '更多会话' })).toBeNull();
});

it('changes device through the guarded home route without offering local actions remotely', () => {
  show('/session/current');
  state.guard.mockReturnValueOnce(false);
  fireEvent.click(screen.getByRole('button', { name: '本机' }));
  expect(screen.getByLabelText('地址').textContent).toBe('/session/current');
  fireEvent.click(screen.getByRole('button', { name: '本机' }));
  expect(screen.getByLabelText('地址').textContent).toBe('/?homeDevice=computer');
  expect(screen.queryByText('最近会话摘要')).toBeNull();
  expect(screen.queryByRole('link', { name: '新会话' })).toBeNull();
  expect(screen.queryByRole('button', { name: '新建项目' })).toBeNull();
  fireEvent.click(screen.getByRole('button', { name: 'computer' }));
  expect(screen.getByLabelText('地址').textContent).toBe('/');
});
it('opens native settings directly and gives guests the real login action', () => {
  state.native = true;
  show();
  fireEvent.click(screen.getByRole('link', { name: '设置' }));
  expect(screen.getByLabelText('地址').textContent).toBe('/settings');
  cleanup();
  state.status = 'anonymous';
  show();
  fireEvent.click(screen.getByRole('button', { name: '登录' }));
  expect(state.login).toHaveBeenCalledWith('manual');
});

it('keeps projects, search and home on the selected device even with a retained local session', () => {
  show('/session/current?device=computer', '/?homeDevice=another');
  const projects = screen.getByRole('link', { name: '项目' });
  expect(projects.getAttribute('href')).toBe('/?homeDevice=computer&homeView=projects');
  fireEvent.click(projects);
  expect(screen.getByLabelText('地址').textContent).toBe('/?homeDevice=computer&homeView=projects');
  expect(projects.getAttribute('aria-current')).toBe('page');
  const search = screen.getByRole('button', { name: '搜索' });
  state.guard.mockReturnValueOnce(false);
  fireEvent.click(search);
  expect(projects.getAttribute('aria-current')).toBe('page');
  fireEvent.click(search);
  expect(screen.getByLabelText('地址').textContent).toBe('/?homeDevice=computer&homeView=search');
  fireEvent.click(screen.getByRole('link', { name: '主页' }));
  expect(screen.getByLabelText('地址').textContent).toBe('/?homeDevice=computer');
  expect(state.activate).not.toHaveBeenCalled();
  fireEvent.click(projects);
  fireEvent.click(screen.getByRole('button', { name: 'computer' }));
  expect(screen.getByLabelText('地址').textContent).toBe('/');
});
