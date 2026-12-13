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
  native: false,
  user: null as { productSurface: 'web' | 'application' } | null,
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
vi.mock('../session/SessionLayout', () => ({
  useSharedSessionLayout: () => ({ toggleHistory: state.toggle, beforeNavigate: state.guard })
}));
function Location() {
  const location = useLocation();
  return <output aria-label="地址">{location.pathname + location.search}</output>;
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
  for (const name of ['文件', '知识', '能力', '自动化']) {
    expect(screen.getAllByRole('link', { name })).toHaveLength(1);
  }
  for (const name of ['应用商店', '考拉', '授权']) {
    expect(screen.queryByRole('link', { name })).toBeNull();
  }
});
it('keeps native settings in the footer and conversation actions in shared history', () => {
  state.native = true;
  show();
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

it('restores the matching plugin surface through the host', () => {
  show();
  fireEvent.click(screen.getByRole('link', { name: '能力' }));
  expect(state.activate).toHaveBeenCalledWith('market', '/market/plugins');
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
