import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { MemoryRouter, useLocation } from 'react-router-dom';
import { afterEach, expect, it, vi } from 'vitest';
import { sessionNavigation } from '../plugins/sessionNavigation';
import { sessionPeers } from '../plugins/sessionPeers';
import { WorkspaceMobileNav } from './WorkspaceMobileNav';
import { availableWorkspaceNavEntries } from './workspaceNavEntries';
const state = vi.hoisted(() => ({
  activate: vi.fn(),
  detail: vi.fn(),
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

vi.mock('../session/sessionApi', async (original) => ({
  ...(await original<typeof import('../session/sessionApi')>()),
  getSessionDetail: state.detail
}));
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
    mobileDeviceHistory: (
      <sessionPeers.List
        Directory={sessionNavigation.DeviceDirectory}
        group={{
          deviceId: 'computer',
          pairingId: 'pc',
          label: '电脑',
          state: 'available',
          sessions: [
            {
              id: 'remote',
              title: '电脑上的会话',
              project: { id: 'p', name: '电脑项目' },
              grantId: 'read',
              actions: ['read']
            },
            {
              id: 'later',
              title: '稍后跟进',
              project: { id: 'p', name: '电脑项目' },
              grantId: 'write',
              pairingId: 'second',
              actions: ['read', 'input.submit'],
              liveRun: { status: 'waiting' }
            }
          ]
        }}
      />
    ),
    recentHistory: {
      sessions: [
        { id: 'first', title: '第一条会话', projectId: 'p' },
        { id: 'second', title: '第二条会话', projectId: 'p' }
      ],
      home: {
        catalog: {
          available: true,
          projects: [{ id: 'p', name: '工作项目', lifecycle: 'active', sessionCount: 2 }]
        },
        hasMore: true,
        loadMore: state.loadMore
      }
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
function show(path = '/files', returnTo?: string, tablet = false) {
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
        tablet={tablet}
        entries={availableWorkspaceNavEntries()}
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
it('keeps project and conversation switching distinct from the home shortcuts', () => {
  state.native = true;
  show();
  expect(screen.getByRole('link', { name: '主页' })).toBeTruthy();
  expect(screen.getByRole('link', { name: '设置' })).toBeTruthy();
  expect(screen.getByRole('button', { name: '工作项目' })).toBeTruthy();
  expect(screen.getByPlaceholderText('搜索项目或会话')).toBeTruthy();
  for (const name of ['文件', '知识', '能力中心', '自动化', '应用商店', '考拉', '授权']) {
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
it('returns to the actual homepage even when a conversation is retained', () => {
  show();
  fireEvent.click(screen.getByRole('link', { name: '主页' }));
  expect(screen.getByLabelText('地址').textContent).toBe('/');
  expect(state.activate).not.toHaveBeenCalled();
});

it('restores the retained session through the tablet host authority', () => {
  show('/files', undefined, true);
  fireEvent.click(screen.getByRole('link', { name: '主页' }));
  expect(state.activate).toHaveBeenCalledWith('session', '/');
});

it.each([
  ['/session/remote?device=computer', undefined],
  ['/session/remote', '/?homeDevice=computer']
])('returns from %s to the selected device through the sidebar home link', (path, returnTo) => {
  show(path, returnTo);
  fireEvent.click(screen.getByRole('link', { name: '主页' }));
  expect(screen.getByLabelText('地址').textContent).toBe('/?homeDevice=computer');
});

it('preserves a guarded draft when switching conversations', () => {
  state.guard.mockReturnValue(false);
  show('/session/current');
  fireEvent.click(screen.getByRole('link', { name: '第二条会话' }));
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
  show('/files', undefined, true);
  fireEvent.click(screen.getByRole('link', { name: '自动化' }));
  expect(state.activate).not.toHaveBeenCalled();
  expect(screen.getByLabelText('地址').textContent).toBe('/automations');
});

it('opens the capabilities overview even when a plugin surface is retained', () => {
  show('/files', undefined, true);
  fireEvent.click(screen.getByRole('link', { name: '能力中心' }));
  expect(state.activate).not.toHaveBeenCalled();
  expect(screen.getByLabelText('地址').textContent).toBe('/market');
});

it('starts a fresh conversation only when the draft guard permits it', () => {
  show('/session/current', undefined, true);
  const start = screen.getByRole('link', { name: '新会话' });
  state.guard.mockReturnValueOnce(false);
  fireEvent.click(start);
  expect(screen.getByLabelText('地址').textContent).toBe('/session/current');
  expect(state.toggle).not.toHaveBeenCalled();
  fireEvent.click(start);
  expect(state.toggle).not.toHaveBeenCalled();
  expect(screen.getByLabelText('地址').textContent).toBe('/');
  expect(screen.getByLabelText('地址').dataset.fresh).toBe('true');
  fireEvent.click(screen.getByRole('link', { name: '主页' }));
  expect(state.toggle).not.toHaveBeenCalled();
  expect(screen.getByLabelText('地址').textContent).toBe('/');
  expect(screen.getByLabelText('地址').dataset.fresh).toBeUndefined();
  expect(state.activate).not.toHaveBeenCalled();
});

it('loads additional history in the project tree and switches back to the last visited session', () => {
  show('/session/first');
  expect(screen.queryByText('切回')).toBeNull();
  fireEvent.click(screen.getByRole('button', { name: '更多会话' }));
  expect(state.loadMore).toHaveBeenCalledOnce();
  fireEvent.click(screen.getByRole('link', { name: '第二条会话' }));
  expect(screen.getByLabelText('地址').textContent).toBe('/session/second');
  const previous = screen.getByText('切回').closest('a')!;
  expect(previous.textContent).toContain('第一条会话');
  expect(previous.textContent).toContain('工作项目');
  fireEvent.click(previous);
  expect(screen.getByLabelText('地址').textContent).toBe('/session/first');
  expect(screen.getByText('切回').closest('a')?.textContent).toContain('第二条会话');
});

it.each(['open', 'tombstoned', 'revoked'])(
  'rechecks access to an older visit before allowing switch back (%s)',
  async (lifecycle) => {
    const id = '01900000-0000-7000-8000-000000000004';
    if (lifecycle === 'revoked') state.detail.mockRejectedValueOnce(new Error('revoked'));
    else
      state.detail.mockResolvedValueOnce({
        session: { id, title: '较早的会话', projectId: 'p', lifecycle }
      });
    show('/session/' + id);
    expect(state.detail).not.toHaveBeenCalled();
    await act(async () => {
      fireEvent.click(screen.getByRole('link', { name: '第二条会话' }));
    });
    expect(state.detail).toHaveBeenCalledWith(id, expect.any(AbortSignal));
    if (lifecycle === 'open') {
      const previous = screen.getByRole('link', { name: /较早的会话.*切回/ });
      fireEvent.click(previous);
      expect(screen.getByLabelText('地址').textContent).toBe('/session/' + id);
    } else expect(screen.queryByText('切回')).toBeNull();
  }
);

it('keeps projects and conversations available from the project directory', () => {
  show('/projects');
  expect(screen.getByRole('link', { name: /打开项目.*工作项目/ })).toBeTruthy();
  expect(screen.getByRole('link', { name: '第一条会话' })).toBeTruthy();
  expect(screen.queryByText('电脑项目')).toBeNull();
});

it.each(['open', 'tombstoned', 'revoked'])(
  'rechecks access to an older visit before allowing switch back (%s)',
  async (lifecycle) => {
    const id = '01900000-0000-7000-8000-000000000004';
    if (lifecycle === 'revoked') state.detail.mockRejectedValueOnce(new Error('revoked'));
    else
      state.detail.mockResolvedValueOnce({
        session: { id, title: '较早的会话', projectId: 'p', lifecycle }
      });
    show('/session/' + id);
    expect(state.detail).not.toHaveBeenCalled();
    await act(async () => {
      fireEvent.click(screen.getByRole('link', { name: '第二条会话' }));
    });
    expect(state.detail).toHaveBeenCalledWith(id, expect.any(AbortSignal));
    if (lifecycle === 'open') {
      const previous = screen.getByRole('link', { name: /较早的会话.*切回/ });
      fireEvent.click(previous);
      expect(screen.getByLabelText('地址').textContent).toBe('/session/' + id);
    } else expect(screen.queryByText('切回')).toBeNull();
  }
);

it('keeps projects and conversations available from the project directory', () => {
  show('/projects');
  expect(screen.getByRole('link', { name: /打开项目.*工作项目/ })).toBeTruthy();
  expect(screen.getByRole('link', { name: '第一条会话' })).toBeTruthy();
  expect(screen.queryByText('设备会话列表')).toBeNull();
});

it('changes device through the guarded home route without offering local actions remotely', () => {
  show('/session/current');
  state.guard.mockReturnValueOnce(false);
  fireEvent.click(screen.getByRole('button', { name: '本机' }));
  expect(screen.getByLabelText('地址').textContent).toBe('/session/current');
  fireEvent.click(screen.getByRole('button', { name: '本机' }));
  expect(screen.getByLabelText('地址').textContent).toBe('/?homeDevice=computer');
  expect(screen.queryByText('第二条会话')).toBeNull();
  expect(screen.getByRole('heading', { name: '项目与会话' })).toBeTruthy();
  expect(screen.getByRole('button', { name: '电脑项目' })).toBeTruthy();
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

it('searches and switches within the selected device without opening a local session or project', () => {
  show('/session/remote?device=computer&pairing=pc&grant=read', '/?homeDevice=another');
  const current = screen.getByRole('link', { name: /电脑上的会话.*只读/, current: 'page' });
  expect(current.getAttribute('href')).toBe(
    '/session/remote?device=computer&pairing=pc&grant=read'
  );
  expect(screen.queryByRole('link', { name: /打开项目/ })).toBeNull();
  const search = screen.getByPlaceholderText('搜索项目或会话');
  fireEvent.change(search, { target: { value: '工作项目' } });
  expect(screen.getByText('没有匹配结果')).toBeTruthy();
  fireEvent.change(search, { target: { value: '稍后' } });
  expect(screen.queryByText('电脑上的会话')).toBeNull();
  const later = screen.getByRole('link', { name: /稍后跟进.*等你确认/ });
  state.guard.mockReturnValueOnce(false);
  fireEvent.click(later);
  expect(screen.getByLabelText('地址').textContent).toBe(current.getAttribute('href'));
  fireEvent.click(later);
  expect(screen.getByLabelText('地址').textContent).toBe(
    '/session/later?device=computer&pairing=second&grant=write'
  );
  fireEvent.change(search, { target: { value: '' } });
  const previous = screen.getByRole('link', { name: /电脑上的会话.*切回/ });
  expect(previous.getAttribute('href')).toBe(current.getAttribute('href'));
  fireEvent.click(screen.getByRole('link', { name: '主页' }));
  expect(screen.getByLabelText('地址').textContent).toBe('/?homeDevice=computer');
  expect(state.activate).not.toHaveBeenCalled();
  expect(state.detail).not.toHaveBeenCalled();
  fireEvent.click(screen.getByRole('button', { name: 'computer' }));
  expect(screen.getByLabelText('地址').textContent).toBe('/');
  expect(screen.queryByText('电脑项目')).toBeNull();
  expect(screen.getByRole('button', { name: '工作项目' })).toBeTruthy();
});
