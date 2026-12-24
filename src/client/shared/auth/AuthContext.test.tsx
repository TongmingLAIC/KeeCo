import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import {
  act,
  cleanup,
  fireEvent,
  render,
  renderHook,
  screen,
  waitFor
} from '@testing-library/react';
import { useState } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { authApi } from '../api/endpoints';
import { apiResponse } from '../api/client';
import { ApiError } from '../api/errors';
import { setClientApp } from '../api/clientApp';
import {
  clearSessionHint,
  getSessionFlag,
  getSessionGeneration,
  markSessionAbsent,
  markSessionPresent
} from '../api/session';
import { queryKeys } from '../hooks/queryKeys';
import { createReadCache } from '../hooks/querySupport';
import { AuthProvider } from '@keeco/components/advanced/auth/AuthProvider';
import { useAuth } from './useCurrentUser';

function AuthStateProbe() {
  const { status, user } = useAuth();
  return <output>{`${status}:${user?.email ?? 'none'}`}</output>;
}

function LogoutProbe() {
  const { logout } = useAuth();
  return (
    <button type="button" onClick={() => logout()}>
      logout
    </button>
  );
}

function ActivationProbe() {
  const { activateLogin } = useAuth();
  const [result, setResult] = useState('idle');

  return (
    <>
      <button
        type="button"
        onClick={() => {
          void activateLogin('app', 'tenant-1').then(
            (value) => setResult(`resolved:${value.activeSurface ?? 'none'}`),
            (error: unknown) =>
              setResult(`rejected:${error instanceof Error ? error.message : 'unknown'}`)
          );
        }}
      >
        activate
      </button>
      <output>{result}</output>
    </>
  );
}

function authUserResponse() {
  return {
    id: 'user-1',
    tenantId: 'tenant-1',
    email: 'admin@example.com',
    displayName: 'Admin',
    status: 'active' as const,
    roles: ['tenant_admin' as const]
  };
}

async function activeSession() {
  const client = new QueryClient({ queryCache: createReadCache() });
  const me = vi.spyOn(authApi, 'meCenter').mockResolvedValue(authUserResponse());
  const { result } = renderHook(useAuth, {
    wrapper: ({ children }) => (
      <QueryClientProvider client={client}>
        <AuthProvider>{children}</AuthProvider>
      </QueryClientProvider>
    )
  });
  await waitFor(() => expect(result.current.status).toBe('authenticated'));
  return { client, me, result };
}

beforeEach(() => {
  setClientApp('app');
  // A real jsdom socket can close after activation and probe the new cookie.
  vi.stubGlobal('WebSocket', undefined);
  vi.spyOn(authApi, 'getAuthMode').mockResolvedValue({ mode: 'managed' });
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  markSessionAbsent();
  clearSessionHint();
  setClientApp('admin');
});

describe('AuthProvider', () => {
  it('keeps a password login alive while the previous device session is being rejected', async () => {
    const { client, me, result } = await activeSession();
    const fetch = vi
      .fn()
      .mockImplementation(() => Promise.resolve(new Response('', { status: 401 })));
    vi.stubGlobal('fetch', fetch);
    let finish!: () => void;
    vi.spyOn(authApi, 'login').mockReturnValue(
      new Promise((resolve) => {
        finish = () => resolve({ activeSurface: 'app' });
      })
    );
    vi.spyOn(authApi, 'activate').mockResolvedValue({ activeSurface: 'app' });
    const login = result.current.login('next@example.com', 'test');
    expect((await apiResponse('/api/v1/account/devices')).status).toBe(401);
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(getSessionFlag()).toBe(true);
    finish();
    await expect(login).resolves.toMatchObject({ activeSurface: 'app' });
    me.mockResolvedValue({ ...authUserResponse(), id: 'user-2', email: 'next@example.com' });
    await act(async () => {
      await result.current.activateLogin('app', 'tenant-1');
    });
    await waitFor(() => expect(result.current.user?.email).toBe('next@example.com'));
    client.clear();
  });

  it.each([true, false])(
    'rechecks the previous session after a rejected login (valid: %s)',
    async (valid) => {
      const { client, me, result } = await activeSession();
      vi.spyOn(authApi, 'login').mockRejectedValue(new ApiError(401, 'invalid credentials'));
      if (!valid) me.mockRejectedValue(new ApiError(401, 'expired'));
      await act(async () => {
        await expect(result.current.login('next@example.com', 'wrong')).rejects.toMatchObject({
          status: 401
        });
      });
      await waitFor(() => expect(me).toHaveBeenCalledTimes(2));
      await waitFor(() => expect(getSessionFlag()).toBe(valid));
      expect(result.current.status).toBe(valid ? 'authenticated' : 'unauthenticated');
      client.clear();
    }
  );

  it.each(['refresh', 'background'])(
    'retires old reads and private data after an unannounced account switch by %s',
    async (mode) => {
      const { client, me, result } = await activeSession();
      const generation = getSessionGeneration();
      client.setQueryData(['private'], 'old data');
      me.mockResolvedValue({
        ...authUserResponse(),
        accountId: 'new-account',
        email: 'other@example.com'
      });
      await act(async () => {
        if (mode === 'refresh') await result.current.refreshUser();
        else await client.invalidateQueries({ queryKey: queryKeys.auth.me });
      });
      await waitFor(() => expect(result.current.user?.email).toBe('other@example.com'));
      expect(client.getQueryData(['private'])).toBeUndefined();
      expect(getSessionGeneration()).toBeGreaterThan(generation);
      client.clear();
    }
  );

  it('replaces an active identity and clears account data on sibling activation', async () => {
    const first = authUserResponse();
    const second = { ...first, id: 'user-2', email: 'second@example.com' };
    const me = vi.spyOn(authApi, 'meCenter').mockResolvedValueOnce(first).mockResolvedValue(second);
    const client = new QueryClient();
    client.setQueryData(['private'], 'first account');
    const peer = new BroadcastChannel('keeco-session-presence');
    try {
      render(
        <QueryClientProvider client={client}>
          <AuthProvider>
            <AuthStateProbe />
          </AuthProvider>
        </QueryClientProvider>
      );
      await screen.findByText('authenticated:admin@example.com');
      peer.postMessage(true);
      await screen.findByText('authenticated:second@example.com');
      expect(me).toHaveBeenCalledTimes(2);
      expect(client.getQueryData(['private'])).toBeUndefined();
      client.setQueryData(['private'], 'second account');
      me.mockRejectedValueOnce(new ApiError(503, 'temporarily unavailable'));
      peer.postMessage('expired');
      await waitFor(() => expect(me).toHaveBeenCalledTimes(3));
      await screen.findByText('authenticated:second@example.com');
      expect(client.getQueryData(['private'])).toBe('second account');
      peer.postMessage(false);
      await screen.findByText('unauthenticated:none');
      expect(getSessionFlag()).toBe(false);
      peer.postMessage(true);
      await screen.findByText('authenticated:second@example.com');
      expect(me).toHaveBeenCalledTimes(4);
    } finally {
      peer.close();
      client.clear();
    }
  });

  it('keeps the active identity when a bootstrap prerequisite returns 401', async () => {
    vi.spyOn(authApi, 'meCenter').mockResolvedValue(authUserResponse());
    const client = new QueryClient({ queryCache: createReadCache() });
    render(
      <QueryClientProvider client={client}>
        <AuthProvider>
          <AuthStateProbe />
        </AuthProvider>
      </QueryClientProvider>
    );
    await screen.findByText('authenticated:admin@example.com');
    vi.mocked(authApi.getAuthMode).mockRejectedValue(new ApiError(401, 'mode unavailable'));
    await act(async () => {
      await client.refetchQueries({ queryKey: queryKeys.auth.me });
    });
    await waitFor(() => expect(client.getQueryState(queryKeys.auth.me)?.status).toBe('error'));
    expect(client.getQueryData(queryKeys.auth.me)).toEqual(authUserResponse());
    expect(getSessionFlag()).toBe(true);
    expect(screen.getByText('authenticated:admin@example.com')).toBeTruthy();
    client.clear();
  });

  it.each([
    new ApiError(401, 'missing scope', { code: 'tenant_context_required' }),
    new ApiError(408, 'timeout'),
    new ApiError(429, 'busy')
  ])('retains a signed-in identity on a nonterminal /me failure ($status)', async (error) => {
    const { client, me, result } = await activeSession();
    me.mockRejectedValue(error);
    await act(async () => {
      await client.refetchQueries({ queryKey: queryKeys.auth.me });
    });
    expect(client.getQueryData(queryKeys.auth.me)).toEqual(authUserResponse());
    expect(result.current.status).toBe('authenticated');
    expect(getSessionFlag()).toBe(true);
    client.clear();
  });

  it.each([
    new ApiError(401, 'session expired'),
    new ApiError(403, 'account inactive', { code: 'account_unavailable' })
  ])('clears the account and private data when /me refuses it ($status)', async (error) => {
    const { client, me, result } = await activeSession();
    client.setQueryData(queryKeys.auth.selfProfile, { id: 'old' });
    me.mockRejectedValue(error);
    await act(async () => {
      await client.refetchQueries({ queryKey: queryKeys.auth.me });
    });
    await waitFor(() => expect(result.current.status).toBe('unauthenticated'));
    expect(getSessionFlag()).toBe(false);
    expect(client.getQueryData(queryKeys.auth.me)).toBeNull();
    expect(client.getQueryData(queryKeys.auth.selfProfile)).toBeUndefined();
    client.clear();
  });

  it('only exempts the exact account identity key from automatic 4xx eviction', async () => {
    const client = new QueryClient({ queryCache: createReadCache() });
    for (const key of [queryKeys.auth.me, queryKeys.auth.selfProfile]) {
      client.setQueryData([...key], authUserResponse());
      await expect(
        client.fetchQuery({
          queryKey: key,
          queryFn: async () => {
            throw new ApiError(403, 'denied');
          }
        })
      ).rejects.toMatchObject({ status: 403 });
    }
    expect(client.getQueryData(queryKeys.auth.me)).toEqual(authUserResponse());
    expect(client.getQueryData(queryKeys.auth.selfProfile)).toBeUndefined();
    client.clear();
  });

  it('ignores activation completed after an explicit logout', async () => {
    let resolve!: (result: { activeSurface: 'app' }) => void;
    vi.spyOn(authApi, 'activate').mockImplementation(
      () =>
        new Promise((done) => {
          resolve = done;
        })
    );
    vi.spyOn(authApi, 'logout').mockResolvedValue(undefined);
    const me = vi.spyOn(authApi, 'meCenter').mockResolvedValue(authUserResponse());
    const client = new QueryClient();
    render(
      <QueryClientProvider client={client}>
        <AuthProvider>
          <AuthStateProbe />
          <ActivationProbe />
          <LogoutProbe />
        </AuthProvider>
      </QueryClientProvider>
    );
    await screen.findByText('authenticated:admin@example.com');
    fireEvent.click(screen.getByRole('button', { name: 'activate' }));
    await waitFor(() => expect(authApi.activate).toHaveBeenCalledOnce());
    fireEvent.click(screen.getByRole('button', { name: 'logout' }));
    await act(async () => resolve({ activeSurface: 'app' }));
    expect(getSessionFlag()).toBe(false);
    expect(me).toHaveBeenCalledOnce();
    expect(screen.getByText('unauthenticated:none')).toBeTruthy();
    client.clear();
  });

  it('does not publish an old login if the user signs out during identity confirmation', async () => {
    let confirm!: (me: ReturnType<typeof authUserResponse>) => void;
    vi.spyOn(authApi, 'activate').mockResolvedValue({ activeSurface: 'app' });
    vi.spyOn(authApi, 'logout').mockResolvedValue(undefined);
    const me = vi
      .spyOn(authApi, 'meCenter')
      .mockResolvedValueOnce(authUserResponse())
      .mockReturnValueOnce(
        new Promise((resolve) => {
          confirm = resolve;
        })
      );
    const client = new QueryClient();
    render(
      <QueryClientProvider client={client}>
        <AuthProvider>
          <AuthStateProbe />
          <ActivationProbe />
          <LogoutProbe />
        </AuthProvider>
      </QueryClientProvider>
    );
    await screen.findByText('authenticated:admin@example.com');
    fireEvent.click(screen.getByRole('button', { name: 'activate' }));
    await waitFor(() => expect(me).toHaveBeenCalledTimes(2));
    fireEvent.click(screen.getByRole('button', { name: 'logout' }));
    await act(async () => confirm(authUserResponse()));
    expect(getSessionFlag()).toBe(false);
    expect(screen.getByText('unauthenticated:none')).toBeTruthy();
    expect(screen.queryByText('resolved:app')).toBeNull();
    client.clear();
  });

  it('recovers initial identity after a 503 without prompting for another password', async () => {
    const me = vi
      .spyOn(authApi, 'meCenter')
      .mockRejectedValueOnce(new ApiError(503, 'Service unavailable'))
      .mockResolvedValue(authUserResponse());
    const login = vi.spyOn(authApi, 'login');
    const client = new QueryClient();
    render(
      <QueryClientProvider client={client}>
        <AuthProvider>
          <AuthStateProbe />
        </AuthProvider>
      </QueryClientProvider>
    );
    await waitFor(() => expect(me).toHaveBeenCalledOnce());
    expect(screen.queryByText('unauthenticated:none')).toBeNull();
    expect(screen.queryByText('loading:none')).not.toBeNull();
    await waitFor(
      () => expect(screen.queryByText('authenticated:admin@example.com')).not.toBeNull(),
      { timeout: 4500 }
    );
    expect(login).not.toHaveBeenCalled();
    client.clear();
  });

  it('recovers when the native bridge rejects before its first readiness report', async () => {
    vi.stubGlobal('__keecoNativeBridge', { request: vi.fn() });
    vi.useFakeTimers();
    const mode = vi
      .mocked(authApi.getAuthMode)
      .mockRejectedValueOnce(
        new ApiError(503, 'Transport failed', { error: { code: 'mobile_native_transport_failed' } })
      )
      .mockResolvedValue({ mode: 'local-host' });
    const owner = {
      kind: 'local-owner' as const,
      ownerId: 'owner',
      deviceId: 'phone',
      deviceName: 'KeeCo',
      accountLinks: []
    };
    vi.spyOn(authApi, 'localHost').mockResolvedValue(owner);
    vi.spyOn(authApi, 'meCenter').mockResolvedValue({
      ...owner,
      scope: { userId: 'user', tenantId: 'tenant' },
      productSurface: 'application',
      roles: [],
      managementAvailable: false,
      unavailableFeatures: []
    });
    const client = new QueryClient();
    try {
      render(
        <QueryClientProvider client={client}>
          <AuthProvider>
            <AuthStateProbe />
          </AuthProvider>
        </QueryClientProvider>
      );
      await act(() => vi.advanceTimersByTimeAsync(25));
      expect(screen.queryByRole('alert')).toBeNull();
      await act(() => vi.advanceTimersByTimeAsync(3000));
      expect(screen.getByText('authenticated:')).toBeTruthy();
      expect(mode).toHaveBeenCalledTimes(2);
    } finally {
      client.clear();
      vi.useRealTimers();
    }
  });

  it('offers a retry after a native bootstrap failure and then opens the application', async () => {
    vi.useFakeTimers();
    vi.stubGlobal('__keecoNativeBridge', { request: vi.fn() });
    const mode = vi.mocked(authApi.getAuthMode).mockResolvedValue({ mode: 'local-host' });
    const bootstrap = vi
      .spyOn(authApi, 'localHost')
      .mockRejectedValue(
        new ApiError(503, 'Transport failed', { error: { code: 'mobile_native_transport_failed' } })
      );
    const owner = {
      kind: 'local-owner' as const,
      ownerId: 'owner',
      deviceId: 'phone',
      deviceName: 'KeeCo',
      accountLinks: []
    };
    vi.spyOn(authApi, 'meCenter').mockResolvedValue({
      ...owner,
      scope: { userId: 'user', tenantId: 'tenant' },
      productSurface: 'application',
      roles: [],
      managementAvailable: false,
      unavailableFeatures: []
    });
    const client = new QueryClient();
    try {
      render(
        <QueryClientProvider client={client}>
          <AuthProvider>
            <AuthStateProbe />
          </AuthProvider>
        </QueryClientProvider>
      );
      await act(() => vi.advanceTimersByTimeAsync(3100));
      expect(screen.getByRole('status', { name: '加载中' })).toBeTruthy();
      await act(() => vi.advanceTimersByTimeAsync(3100));
      expect(screen.getByRole('alert').textContent).toContain('本机服务启动失败');
      expect(mode).toHaveBeenCalledTimes(3);
      bootstrap.mockResolvedValue(owner);
      fireEvent.click(screen.getByRole('button', { name: '重试' }));
      await act(() => vi.advanceTimersByTimeAsync(100));
      expect(screen.getByText('authenticated:')).toBeTruthy();
    } finally {
      client.clear();
      vi.useRealTimers();
    }
  });

  it('stops the loading screen when the native host never becomes ready', async () => {
    vi.useFakeTimers();
    vi.stubGlobal('__keecoNativeBridge', { request: vi.fn() });
    const mode = vi
      .mocked(authApi.getAuthMode)
      .mockRejectedValue(
        new ApiError(503, 'Starting', { error: { code: 'mobile_native_runtime_not_ready' } })
      );
    const client = new QueryClient();
    try {
      render(
        <QueryClientProvider client={client}>
          <AuthProvider>
            <AuthStateProbe />
          </AuthProvider>
        </QueryClientProvider>
      );
      await act(() => vi.advanceTimersByTimeAsync(500));
      expect(mode).toHaveBeenCalledTimes(2);
      await act(() => vi.advanceTimersByTimeAsync(29_400));
      expect(screen.getByRole('status', { name: '加载中' })).toBeTruthy();
      expect(screen.queryByText(/none/)).toBeNull();
      await act(() => vi.advanceTimersByTimeAsync(200));
      expect(screen.getByRole('button', { name: '重试' })).toBeTruthy();
      const attempts = mode.mock.calls.length;
      await act(() => vi.advanceTimersByTimeAsync(9000));
      expect(mode).toHaveBeenCalledTimes(attempts);
    } finally {
      client.clear();
      vi.useRealTimers();
    }
  });

  it('ignores a bootstrap 401 that arrives after login has confirmed the new account', async () => {
    let rejectStartup!: (reason: Error) => void;
    const startup = new Promise<never>((_, reject) => {
      rejectStartup = reject;
    });
    const me = vi
      .spyOn(authApi, 'meCenter')
      .mockReturnValueOnce(startup)
      .mockResolvedValue(authUserResponse());
    vi.spyOn(authApi, 'activate').mockResolvedValue({ activeSurface: 'app', tenantId: 'tenant-1' });
    const client = new QueryClient();
    render(
      <QueryClientProvider client={client}>
        <AuthProvider>
          <AuthStateProbe />
          <ActivationProbe />
        </AuthProvider>
      </QueryClientProvider>
    );
    await waitFor(() => expect(me).toHaveBeenCalledOnce());
    fireEvent.click(screen.getByRole('button', { name: 'activate' }));
    await screen.findByText('authenticated:admin@example.com');
    await act(async () => {
      rejectStartup(new ApiError(401, 'old session'));
      await new Promise((resolve) => setTimeout(resolve, 10));
    });
    expect(client.getQueryData(queryKeys.auth.me)).toEqual(authUserResponse());
    expect(screen.getByText('authenticated:admin@example.com')).toBeTruthy();
    client.clear();
  });

  it.each([0, 408, 429, 500, 502, 503, 504])(
    'retains the current user across a temporary %i failure, but honors later revocation',
    async (status) => {
      markSessionPresent();
      const me = vi.spyOn(authApi, 'meCenter').mockResolvedValue(authUserResponse());
      const client = new QueryClient();
      render(
        <QueryClientProvider client={client}>
          <AuthProvider>
            <AuthStateProbe />
          </AuthProvider>
        </QueryClientProvider>
      );
      await waitFor(() =>
        expect(screen.queryByText('authenticated:admin@example.com')).not.toBeNull()
      );
      me.mockRejectedValue(new ApiError(status, 'Temporary failure'));
      await act(async () => {
        await client.refetchQueries({ queryKey: queryKeys.auth.me });
      });
      expect(screen.queryByText('authenticated:admin@example.com')).not.toBeNull();
      expect(client.getQueryData(queryKeys.auth.me)).toEqual(authUserResponse());
      me.mockRejectedValue(new ApiError(401, 'Session revoked'));
      await act(async () => {
        await client.refetchQueries({ queryKey: queryKeys.auth.me });
      });
      await waitFor(() => expect(screen.queryByText('unauthenticated:none')).not.toBeNull());
      client.clear();
    }
  );
  it('bootstraps default only for the server-declared local deployment mode', async () => {
    vi.mocked(authApi.getAuthMode).mockResolvedValue({ mode: 'local-default' });
    const bootstrap = vi
      .spyOn(authApi, 'localDefault')
      .mockResolvedValue({ accountId: '019f5aa0-1234-7000-8000-123456789abc' });
    vi.spyOn(authApi, 'meCenter').mockResolvedValue(authUserResponse());
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    render(
      <QueryClientProvider client={client}>
        <AuthProvider>
          <AuthStateProbe />
        </AuthProvider>
      </QueryClientProvider>
    );
    await waitFor(() =>
      expect(screen.queryByText('authenticated:admin@example.com')).not.toBeNull()
    );
    expect(bootstrap).toHaveBeenCalledOnce();
  });

  it.each(['web', 'desktop'])(
    'bootstraps the same local owner in %s without account presence',
    async (surface) => {
      if (surface === 'desktop')
        vi.stubGlobal('keecoHost', { version: 1, getStatus: vi.fn(), onStatus: vi.fn() });
      vi.mocked(authApi.getAuthMode).mockResolvedValue({ mode: 'local-host' });
      const view = {
        kind: 'local-owner' as const,
        ownerId: 'owner-from-host',
        deviceId: 'device-from-host',
        deviceName: '我的电脑',
        managementAvailable: true,
        roles: ['system_admin' as const],
        accountLinks: []
      };
      const bootstrap = vi.spyOn(authApi, 'localHost').mockResolvedValue(view);
      const legacyBootstrap = vi.spyOn(authApi, 'localDefault');
      const preset = {
        defaultEnterpriseOrigin: 'https://enterprise.example.test',
        defaultEnterpriseName: '示例企业'
      };
      vi.spyOn(authApi, 'meCenter').mockResolvedValue({
        ...view,
        ...preset,
        scope: { tenantId: 'local-scope', userId: 'internal-user' },
        productSurface: 'application',
        unavailableFeatures: []
      });
      const socket = vi.fn();
      vi.stubGlobal('WebSocket', socket);
      function Identity() {
        return <output aria-label="主体">{JSON.stringify(useAuth().user)}</output>;
      }
      const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
      render(
        <QueryClientProvider client={client}>
          <AuthProvider>
            <Identity />
          </AuthProvider>
        </QueryClientProvider>
      );
      await waitFor(() =>
        expect(screen.getByLabelText('主体').textContent).toContain('local-owner')
      );
      const user = JSON.parse(screen.getByLabelText('主体').textContent!);
      expect(user).toMatchObject({
        ...preset,
        kind: 'local-owner',
        ownerId: view.ownerId,
        id: 'internal-user',
        roles: ['system_admin'],
        managementAvailable: true
      });
      expect(user).not.toHaveProperty('accountId');
      expect(user.name).toBe('');
      expect(user.email).toBe('');
      expect(bootstrap).toHaveBeenCalledOnce();
      expect(legacyBootstrap).not.toHaveBeenCalled();
      expect(socket).not.toHaveBeenCalled();
      client.clear();
    }
  );

  it('does not fall back to default when managed authentication is unavailable', async () => {
    const bootstrap = vi.spyOn(authApi, 'localDefault');
    const localHost = vi.spyOn(authApi, 'localHost');
    vi.spyOn(authApi, 'meCenter').mockRejectedValue(new Error('Authentication unavailable'));
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    render(
      <QueryClientProvider client={client}>
        <AuthProvider>
          <AuthStateProbe />
        </AuthProvider>
      </QueryClientProvider>
    );
    await waitFor(() => expect(screen.queryByText('unauthenticated:none')).not.toBeNull());
    expect(bootstrap).not.toHaveBeenCalled();
    expect(localHost).not.toHaveBeenCalled();
  });
  it('becomes unauthenticated when an authenticated API request expires the session', async () => {
    markSessionPresent();
    vi.spyOn(authApi, 'meCenter').mockResolvedValue(authUserResponse());
    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } }
    });

    render(
      <QueryClientProvider client={queryClient}>
        <AuthProvider>
          <AuthStateProbe />
        </AuthProvider>
      </QueryClientProvider>
    );

    await waitFor(() =>
      expect(screen.queryByText('authenticated:admin@example.com')).not.toBeNull()
    );

    act(() => markSessionAbsent());

    await waitFor(() => expect(screen.queryByText('unauthenticated:none')).not.toBeNull());
  });

  it('drops user-scoped cached query data when logging out', async () => {
    markSessionPresent();
    vi.spyOn(authApi, 'meCenter').mockResolvedValue(authUserResponse());
    vi.spyOn(authApi, 'logout').mockResolvedValue(undefined);
    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } }
    });
    const seededRuns = { data: [{ id: 'run-1' }] };
    queryClient.setQueryData(queryKeys.collaborationRuns.list(20, ''), seededRuns);

    render(
      <QueryClientProvider client={queryClient}>
        <AuthProvider>
          <AuthStateProbe />
          <LogoutProbe />
        </AuthProvider>
      </QueryClientProvider>
    );

    await waitFor(() =>
      expect(screen.queryByText('authenticated:admin@example.com')).not.toBeNull()
    );
    expect(queryClient.getQueryData(queryKeys.collaborationRuns.list(20, ''))).toBe(seededRuns);

    fireEvent.click(screen.getByRole('button', { name: 'logout' }));

    await waitFor(() => expect(screen.queryByText('unauthenticated:none')).not.toBeNull());
    expect(queryClient.getQueryData(queryKeys.collaborationRuns.list(20, ''))).toBeUndefined();
  });

  it('recovers a valid surface session when the one-time activation was already consumed', async () => {
    vi.spyOn(authApi, 'meCenter').mockResolvedValue(authUserResponse());
    const activate = vi
      .spyOn(authApi, 'activate')
      .mockRejectedValue(new ApiError(401, 'Login activation is missing or expired.'));
    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } }
    });

    render(
      <QueryClientProvider client={queryClient}>
        <AuthProvider>
          <ActivationProbe />
        </AuthProvider>
      </QueryClientProvider>
    );

    fireEvent.click(screen.getByRole('button', { name: 'activate' }));

    await waitFor(() => expect(screen.queryByText('resolved:app')).not.toBeNull());
    expect(activate).toHaveBeenCalledTimes(1);
    expect(authApi.meCenter).toHaveBeenCalled();
  });

  it.each([0, 503])(
    'does not repeat one-time activation when session confirmation fails with %i',
    async (status) => {
      vi.spyOn(authApi, 'meCenter').mockRejectedValue(new ApiError(status, 'Temporary failure'));
      const activate = vi.spyOn(authApi, 'activate').mockResolvedValue({
        activeSurface: 'app',
        tenantId: 'tenant-1'
      });
      const queryClient = new QueryClient({
        defaultOptions: { queries: { retry: false } }
      });

      render(
        <QueryClientProvider client={queryClient}>
          <AuthProvider>
            <ActivationProbe />
          </AuthProvider>
        </QueryClientProvider>
      );

      fireEvent.click(screen.getByRole('button', { name: 'activate' }));

      await waitFor(() => expect(screen.queryByText('resolved:app')).not.toBeNull());
      expect(activate).toHaveBeenCalledTimes(1);
    }
  );

  it('does not fall back when the canonical session identity route is unavailable', async () => {
    vi.spyOn(authApi, 'activate').mockResolvedValue({
      activeSurface: 'app',
      tenantId: 'tenant-1'
    });
    vi.stubGlobal(
      'fetch',
      vi.fn().mockImplementation((url: string) => {
        if (String(url).includes('/me')) {
          return new Response(JSON.stringify({ error: 'not found', path: '/api/center/v1/me' }), {
            status: 404
          });
        }
        return new Response(JSON.stringify(authUserResponse()), { status: 200 });
      })
    );
    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } }
    });

    render(
      <QueryClientProvider client={queryClient}>
        <AuthProvider>
          <ActivationProbe />
        </AuthProvider>
      </QueryClientProvider>
    );

    fireEvent.click(screen.getByRole('button', { name: 'activate' }));

    await waitFor(() => expect(screen.queryByText('rejected:not found')).not.toBeNull());
    expect(
      vi.mocked(fetch).mock.calls.every(([url]) => String(url).includes('/api/center/v1/me'))
    ).toBe(true);
  });

  it('does not recover an already consumed activation into a different tenant session', async () => {
    vi.spyOn(authApi, 'meCenter').mockResolvedValue({
      ...authUserResponse(),
      tenantId: 'tenant-2'
    });
    vi.spyOn(authApi, 'activate').mockRejectedValue(
      new ApiError(401, 'Login activation is missing or expired.')
    );
    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } }
    });

    render(
      <QueryClientProvider client={queryClient}>
        <AuthProvider>
          <ActivationProbe />
        </AuthProvider>
      </QueryClientProvider>
    );

    fireEvent.click(screen.getByRole('button', { name: 'activate' }));

    await waitFor(() =>
      expect(screen.queryByText('rejected:Login activation is missing or expired.')).not.toBeNull()
    );
  });
});
