import { App, ConfigProvider } from 'antd';
import { act, cleanup, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { MemoryRouter, useLocation } from 'react-router-dom';
import { setupI18n } from '@keeco/shared/i18n';
import { requestAuthChallenge } from '@keeco/shared/api/session';
import { AuthChallengeProvider } from '@keeco/components/advanced/auth/AuthChallenge';
import { useAuthChallenge } from '@keeco/shared/auth/authChallengeContext';

const authMock = vi.hoisted(() => ({
  user: null as { id: string; name: string } | null,
  status: 'unauthenticated' as 'loading' | 'authenticated' | 'unauthenticated'
}));

vi.mock('@keeco/shared/auth/useCurrentUser', () => ({
  useAuth: () => ({
    user: authMock.user,
    status: authMock.status,
    login: vi.fn(),
    activateLogin: vi.fn(),
    completeExternalLogin: vi.fn(),
    refreshUser: vi.fn(),
    logout: vi.fn()
  })
}));

vi.mock('@keeco/components/advanced/auth/LoginDialog', () => ({
  LoginDialog: ({ open }: { open: boolean }) =>
    open ? (
      <div role="dialog" aria-label="登录">
        登录框
      </div>
    ) : null
}));

function ChallengeProbe() {
  const { requestLogin } = useAuthChallenge();
  const location = useLocation();
  return (
    <>
      <output data-testid="challenge-search">{location.search || '(none)'}</output>
      <button type="button" onClick={() => requestLogin('manual')}>
        打开登录
      </button>
    </>
  );
}

function challengeTree(path = '/') {
  return (
    <MemoryRouter initialEntries={[path]}>
      <ConfigProvider theme={{ token: { motion: false } }}>
        <App>
          <AuthChallengeProvider>
            <ChallengeProbe />
          </AuthChallengeProvider>
        </App>
      </ConfigProvider>
    </MemoryRouter>
  );
}

function renderChallenge(path = '/') {
  return render(challengeTree(path));
}

describe('AuthChallengeProvider', () => {
  beforeEach(() => {
    setupI18n('zh-CN');
    authMock.user = null;
    authMock.status = 'unauthenticated';
    window.sessionStorage.clear();
  });

  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
  });

  it('opens the login dialog immediately when no session hint exists', async () => {
    renderChallenge();

    act(() => requestAuthChallenge('missing'));

    expect(await screen.findByRole('dialog', { name: '登录' })).toBeTruthy();
    expect(screen.queryByText('登录已过期')).toBeNull();
  });

  it('shows expiry copy before opening the login dialog', async () => {
    renderChallenge();

    act(() => requestAuthChallenge('expired'));

    expect(await screen.findByRole('dialog', { name: '登录已过期' })).toBeTruthy();
    expect(screen.queryByRole('dialog', { name: '登录' })).toBeNull();

    await act(async () => {
      screen.getByRole('button', { name: '重新登录' }).click();
    });

    expect(await screen.findByRole('dialog', { name: '登录' })).toBeTruthy();
  });

  it('retires an open expiry warning when a sibling restores the login', async () => {
    const view = renderChallenge();
    act(() => requestAuthChallenge('expired'));
    await screen.findByRole('dialog', { name: '登录已过期' });
    authMock.status = 'authenticated';
    authMock.user = { id: 'new', name: 'New user' };
    view.rerender(challengeTree());
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    expect(screen.queryByText('登录框')).toBeNull();
  });

  it('does not stack the login dialog on an expiry prompt from a later missing challenge', async () => {
    renderChallenge();

    act(() => requestAuthChallenge('expired'));
    expect(await screen.findByRole('dialog', { name: '登录已过期' })).toBeTruthy();

    act(() => requestAuthChallenge('missing'));

    expect(screen.getByRole('dialog', { name: '登录已过期' })).toBeTruthy();
    expect(screen.queryByRole('dialog', { name: '登录' })).toBeNull();
  });

  it('does not show expiry copy when the login dialog is already open', async () => {
    renderChallenge();

    act(() => requestAuthChallenge('missing'));
    expect(await screen.findByRole('dialog', { name: '登录' })).toBeTruthy();

    act(() => requestAuthChallenge('expired'));

    expect(screen.getByRole('dialog', { name: '登录' })).toBeTruthy();
    expect(screen.queryByText('登录已过期')).toBeNull();
  });

  it('opens the login dialog from a login intent query', async () => {
    renderChallenge('/?login=1');

    expect(await screen.findByRole('dialog', { name: '登录' })).toBeTruthy();
    await waitFor(() => expect(screen.getByTestId('challenge-search').textContent).toBe('(none)'));
  });

  it('waits for the session and consumes a stale sign-in intent without reopening it', async () => {
    authMock.status = 'loading';
    const url = '/files?folder=abc&login=1';
    const view = renderChallenge(url);
    expect(screen.queryByRole('dialog')).toBeNull();
    authMock.status = 'authenticated';
    authMock.user = { id: 'current', name: 'Current user' };
    view.rerender(challengeTree(url));
    await waitFor(() =>
      expect(screen.getByTestId('challenge-search').textContent).toBe('?folder=abc')
    );
    expect(screen.queryByRole('dialog')).toBeNull();
  });
});
