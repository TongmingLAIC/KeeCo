import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { apiBaseUrl, apiQuery, apiRequest, apiResponse } from './client';
import { getClientApp, setClientApp } from './clientApp';
import { authApi } from './endpoints';
import {
  beginManagementCredentialSelection,
  MANAGEMENT_SESSION_EXPIRED,
  setManagementCredentialActive
} from './credentialAudience';
import { ApiError } from './errors';
import {
  clearSessionHint,
  getSessionFlag,
  markSessionAbsent,
  markSessionPresent,
  onAuthChallenge
} from './session';
import { setActiveTenantScope } from './tenantScope';

const fetchMock = vi.fn();

function pendingResponse() {
  let resolve!: (response: Response) => void;
  const promise = new Promise<Response>((settle) => {
    resolve = settle;
  });
  return { promise, resolve };
}

describe('apiBaseUrl', () => {
  it('defaults to empty (same-origin) when env unset', () => {
    vi.stubEnv('VITE_API_BASE_URL', '');
    expect(apiBaseUrl()).toBe('');
  });

  it('ignores retired environment overrides', () => {
    vi.stubEnv('VITE_API_BASE_URL', 'http://localhost:8080/');
    expect(apiBaseUrl()).toBe('');
  });
});

describe('apiRequest', () => {
  beforeEach(() => {
    vi.stubGlobal('fetch', fetchMock);
    markSessionPresent();
    setClientApp('admin');
  });
  afterEach(() => {
    vi.useRealTimers();
    fetchMock.mockReset();
    markSessionAbsent();
    clearSessionHint();
    setActiveTenantScope(null);
    setClientApp('admin');
    vi.unstubAllEnvs();
  });

  it('checks the signed-in account independently of the selected management tenant', async () => {
    setActiveTenantScope('enterprise-a');
    fetchMock.mockResolvedValueOnce(new Response('{}'));
    await authApi.me({ tolerate401: true });
    expect(fetchMock.mock.calls[0][0]).toBe('/api/center/v1/me');
  });

  it('queues login after revocation without clearing a shared cookie when Web Locks are unavailable', async () => {
    const pending = pendingResponse();
    fetchMock.mockReturnValueOnce(pending.promise).mockResolvedValueOnce(new Response('{}'));
    const logout = authApi.logout();
    const login = authApi.login({ email: 'next@example.com', password: 'test', rememberMe: false });
    await new Promise((done) => setTimeout(done, 0));
    const beforeLogout = fetchMock.mock.calls.map(([path]) => path);
    pending.resolve(new Response('{}'));
    await Promise.all([logout, login]);
    expect(beforeLogout).toEqual(['/api/center/v1/auth/logout']);
    expect(new Headers(fetchMock.mock.calls[0][1].headers).get('X-KeeCo-Logout')).toBe(
      'revoke-only'
    );
    expect(new Headers(fetchMock.mock.calls[1][1].headers).has('X-KeeCo-Logout')).toBe(false);
    expect(fetchMock.mock.calls.map(([path]) => path)).toEqual([
      '/api/center/v1/auth/logout',
      '/api/v1/auth/login'
    ]);
  });

  it.each(['DELETE', 'POST'] as const)(
    'orders management issuance after an earlier %s cookie response',
    async (method) => {
      const endpoint = '/api/v1/auth/management-session';
      const pending = pendingResponse();
      fetchMock.mockReturnValueOnce(pending.promise).mockResolvedValueOnce(new Response('{}'));
      const first = apiResponse(endpoint, { method });
      const second = apiResponse(endpoint, { method: 'POST', body: { tenantId: 'next' } });
      await new Promise((done) => setTimeout(done, 0));
      const before = fetchMock.mock.calls.length;
      pending.resolve(new Response('{}'));
      await Promise.all([first, second]);
      expect(before).toBe(1);
      expect(fetchMock.mock.calls.map(([, init]) => init.method)).toEqual([method, 'POST']);
    }
  );

  it('drops queued management issuance on an account change', async () => {
    const endpoint = '/api/v1/auth/management-session';
    const pending = pendingResponse();
    fetchMock.mockReturnValueOnce(pending.promise);
    const leaving = apiResponse(endpoint, { method: 'DELETE' });
    const entering = apiResponse(endpoint, { method: 'POST', body: { tenantId: 'other' } });
    await vi.waitFor(() => expect(fetchMock).toHaveBeenCalledOnce());
    markSessionPresent();
    pending.resolve(new Response('{}'));
    await leaving;
    await expect(entering).rejects.toMatchObject({ name: 'AbortError' });
    expect(fetchMock).toHaveBeenCalledOnce();
  });

  it('releases a stalled logout and uses the same browser lock for credential changes', async () => {
    vi.useFakeTimers();
    const request = vi.fn((_key: string, action: () => Promise<Response>) => action());
    vi.stubGlobal('navigator', { locks: { request } });
    fetchMock
      .mockImplementationOnce(() => new Promise(() => {}))
      .mockResolvedValueOnce(new Response('{}'));
    try {
      const failed = expect(authApi.logout()).rejects.toMatchObject({ status: 0 });
      await vi.advanceTimersByTimeAsync(15_000);
      await failed;
      expect(fetchMock.mock.calls[0][1].signal.aborted).toBe(true);
      expect(new Headers(fetchMock.mock.calls[0][1].headers).has('X-KeeCo-Logout')).toBe(false);
      await authApi.feishuCallback({ authCode: 'test' });
      expect(request.mock.calls.map(([key]) => key)).toEqual([
        'keeco-session-cookie',
        'keeco-session-cookie'
      ]);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('does not treat a missing tenant during confirmation as a lost account', async () => {
    fetchMock
      .mockResolvedValueOnce(new Response('', { status: 401 }))
      .mockResolvedValueOnce(new Response('{"error":"tenant context required"}', { status: 401 }));
    expect((await apiResponse('/api/v1/projects')).status).toBe(401);
    expect(getSessionFlag()).toBe(true);
  });

  it('does not replay a local write after switching identities during recovery', async () => {
    const pending = pendingResponse();
    fetchMock
      .mockResolvedValueOnce(
        new Response('', { status: 401, headers: { 'x-keeco-local-session': 'required' } })
      )
      .mockReturnValueOnce(pending.promise)
      .mockResolvedValueOnce(new Response('{}'));
    const request = apiResponse('/api/v1/projects', { method: 'POST', body: {} });
    await vi.waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(2));
    markSessionPresent();
    pending.resolve(new Response('{}'));
    expect((await request).status).toBe(401);
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(getSessionFlag()).toBe(true);
  });

  it('bounds a stalled read, aborts its transport and allows a fresh retry', async () => {
    vi.useFakeTimers();
    fetchMock.mockImplementationOnce(() => new Promise(() => {}));
    const request = apiQuery('/api/v1/projects');
    const rejected = expect(request).rejects.toMatchObject({
      status: 408,
      body: { code: 'request_timeout' }
    });
    await vi.advanceTimersByTimeAsync(30_000);
    await rejected;
    expect(fetchMock.mock.calls[0][1].signal.aborted).toBe(true);
    fetchMock.mockResolvedValueOnce(new Response('{"projects":[]}'));
    expect(await apiQuery('/api/v1/projects')).toEqual({ projects: [] });
    expect(vi.getTimerCount()).toBe(0);
  });

  it('bounds response-body parsing as well as waiting for headers', async () => {
    vi.useFakeTimers();
    fetchMock.mockResolvedValueOnce(new Response(new ReadableStream({ start() {} })));
    const rejected = expect(apiQuery('/api/v1/projects')).rejects.toMatchObject({ status: 408 });
    await vi.advanceTimersByTimeAsync(30_000);
    await rejected;
    expect(fetchMock.mock.calls[0][1].signal.aborted).toBe(true);
  });

  it('lets a caller cancel immediately even when the transport does not settle', async () => {
    vi.useFakeTimers();
    fetchMock.mockImplementationOnce(() => new Promise(() => {}));
    const controller = new AbortController();
    const rejected = expect(
      apiQuery('/api/v1/projects', { signal: controller.signal })
    ).rejects.toMatchObject({ name: 'AbortError' });
    controller.abort();
    await rejected;
    expect(vi.getTimerCount()).toBe(0);
  });

  it('does not apply the read deadline to commands or open streams', async () => {
    vi.useFakeTimers();
    const pending = pendingResponse();
    fetchMock.mockReturnValueOnce(pending.promise);
    const command = apiRequest('/api/v1/command', { method: 'POST', body: {} });
    await vi.advanceTimersByTimeAsync(60_000);
    expect(fetchMock.mock.calls[0][1].signal).toBeUndefined();
    expect(fetchMock).toHaveBeenCalledOnce();
    pending.resolve(new Response('{}'));
    await command;
    fetchMock.mockResolvedValueOnce(new Response(new ReadableStream({ start() {} })));
    const stream = await apiResponse('/api/v1/events');
    await vi.advanceTimersByTimeAsync(60_000);
    expect(stream.body?.locked).toBe(false);
    expect(vi.getTimerCount()).toBe(0);
    await stream.body?.cancel();
  });

  it('releases a stalled shared local renewal so subsequent requests can recover', async () => {
    vi.useFakeTimers();
    const denied = () =>
      new Response('', { status: 401, headers: { 'x-keeco-local-session': 'required' } });
    fetchMock.mockResolvedValueOnce(denied()).mockImplementationOnce(() => new Promise(() => {}));
    const rejected = expect(apiQuery('/api/v1/projects')).rejects.toMatchObject({ status: 0 });
    await vi.advanceTimersByTimeAsync(15_000);
    await rejected;
    fetchMock
      .mockResolvedValueOnce(denied())
      .mockResolvedValueOnce(new Response('{}'))
      .mockResolvedValueOnce(new Response('{"projects":[]}'));
    expect(await apiQuery('/api/v1/projects')).toEqual({ projects: [] });
    expect(
      fetchMock.mock.calls.filter(([url]) => url === '/api/v1/auth/local-default')
    ).toHaveLength(2);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('restores a local session and replays only a command refused before its handler', async () => {
    const reasons: string[] = [];
    const stop = onAuthChallenge((reason) => reasons.push(reason));
    fetchMock
      .mockResolvedValueOnce(
        new Response('', { status: 401, headers: { 'x-keeco-local-session': 'required' } })
      )
      .mockResolvedValueOnce(new Response('{"accountId":"same-account"}'))
      .mockResolvedValueOnce(new Response('{"accepted":true}'));
    expect(
      await apiRequest('/api/v1/session-inputs', {
        method: 'POST',
        body: { text: 'Continue' },
        headers: { 'Idempotency-Key': 'same-request' }
      })
    ).toEqual({ accepted: true });
    expect(fetchMock.mock.calls.map((call) => call[0])).toEqual([
      '/api/v1/session-inputs',
      '/api/v1/auth/local-default',
      '/api/v1/session-inputs'
    ]);
    expect(fetchMock.mock.calls[2]?.[1]).toEqual(fetchMock.mock.calls[0]?.[1]);
    expect(reasons).toEqual([]);
    expect(getSessionFlag()).toBe(true);
    stop();
  });

  it('does not loop when local renewal is refused or the retried request is still unauthorized', async () => {
    const denied = () =>
      new Response('', { status: 401, headers: { 'x-keeco-local-session': 'required' } });
    fetchMock
      .mockResolvedValueOnce(denied())
      .mockResolvedValueOnce(new Response('', { status: 401 }));
    await expect(
      apiRequest('/api/v1/session-inputs', { method: 'POST', body: {} })
    ).rejects.toMatchObject({ status: 401 });
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(getSessionFlag()).toBe(false);
    markSessionPresent();
    fetchMock.mockReset();
    fetchMock
      .mockResolvedValueOnce(denied())
      .mockResolvedValueOnce(new Response('{}'))
      .mockResolvedValueOnce(denied());
    await expect(
      apiRequest('/api/v1/session-inputs', { method: 'POST', body: {} })
    ).rejects.toMatchObject({ status: 401 });
    expect(fetchMock).toHaveBeenCalledTimes(3);
    expect(getSessionFlag()).toBe(false);
  });

  it('shares local renewal across concurrent requests', async () => {
    const pending = pendingResponse();
    let count = 0;
    fetchMock.mockImplementation(async (url: string) => {
      if (url === '/api/v1/auth/local-default') return pending.promise;
      if (++count <= 2)
        return new Response('', { status: 401, headers: { 'x-keeco-local-session': 'required' } });
      return new Response('{}');
    });
    const first = apiRequest('/api/v1/one'),
      second = apiRequest('/api/v1/two');
    await vi.waitFor(() =>
      expect(
        fetchMock.mock.calls.filter((call) => call[0] === '/api/v1/auth/local-default')
      ).toHaveLength(1)
    );
    pending.resolve(new Response('{}'));
    await Promise.all([first, second]);
    expect(fetchMock).toHaveBeenCalledTimes(5);
  });

  it('verifies a resource denial returned after successful local recovery', async () => {
    fetchMock
      .mockResolvedValueOnce(
        new Response('', { status: 401, headers: { 'x-keeco-local-session': 'required' } })
      )
      .mockResolvedValueOnce(new Response('{}'))
      .mockResolvedValueOnce(new Response('{"error":"access denied"}', { status: 401 }))
      .mockResolvedValueOnce(new Response('{}'));
    await expect(apiQuery('/api/v1/projects')).rejects.toMatchObject({
      status: 401,
      message: 'access denied'
    });
    expect(fetchMock.mock.calls.map(([url]) => url)).toEqual([
      '/api/v1/projects',
      '/api/v1/auth/local-default',
      '/api/v1/projects',
      '/api/center/v1/me'
    ]);
    expect(getSessionFlag()).toBe(true);
  });

  it('recovers semantic reads without changing credentials, but never replays commands', async () => {
    vi.useFakeTimers();
    fetchMock
      .mockResolvedValueOnce(new Response('', { status: 503 }))
      .mockResolvedValueOnce(new Response('{"data":[]}', { status: 200 }));
    const read = apiQuery('/api/self/v1/models');
    await vi.runAllTimersAsync();
    expect(await read).toEqual({ data: [] });
    expect(fetchMock).toHaveBeenCalledTimes(2);
    fetchMock.mockResolvedValueOnce(new Response('', { status: 503 }));
    await expect(
      apiRequest('/api/v1/auth/login', { method: 'POST', body: { email: 'test@example.com' } })
    ).rejects.toMatchObject({ status: 503 });
    expect(fetchMock).toHaveBeenCalledTimes(3);
  });

  it.each(['/console/agent', '/tenant/agent'])(
    'binds agent creation to the managed enterprise at %s',
    async (pathname) => {
      const previous = window.location.href;
      window.history.replaceState(null, '', pathname);
      setActiveTenantScope('enterprise-a');
      setManagementCredentialActive(true);
      try {
        fetchMock.mockResolvedValueOnce(new Response('{}'));
        await apiRequest('/api/v1/agents', { method: 'POST', body: { name: 'agent' } });
        const [url, init] = fetchMock.mock.calls[0];
        expect(new URL(url, window.location.origin).searchParams.get('enterpriseId')).toBe(
          'enterprise-a'
        );
        expect(new Headers(init.headers).get('X-KeeCo-Credential-Audience')).toBe('management');
        expect(new Headers(init.headers).get('X-KeeCo-Management-Scope')).toBe(
          'tenant/enterprise-a'
        );
      } finally {
        setManagementCredentialActive(false);
        window.history.replaceState(null, '', previous);
      }
    }
  );

  it('sends credentials + JSON body, returns parsed JSON (session via cookie, no bearer)', async () => {
    setActiveTenantScope('7Qx4mN9pL2aZ');
    fetchMock.mockResolvedValueOnce(new Response(JSON.stringify({ id: '1' }), { status: 200 }));

    const result = await apiRequest<{ id: string }>('/api/v1/me', {
      body: { x: 1 }
    });

    expect(result).toEqual({ id: '1' });
    const [url, init] = fetchMock.mock.calls[0];
    const transportUrl = new URL(String(url), 'http://localhost');
    expect(transportUrl.pathname).toBe('/api/v1/me');
    expect(transportUrl.searchParams.get('tenantId')).toBe('7Qx4mN9pL2aZ');
    // Session token is in an HttpOnly cookie, never a bearer header on the
    // control-plane client.
    expect((init.headers as Record<string, string>).Authorization).toBeUndefined();
    expect(init.headers['X-TLAIC-Client-App']).toBe('admin');
    expect(init.headers['Content-Type']).toBe('application/json');
    expect(init.body).toBe(JSON.stringify({ x: 1 }));
    expect(init.method).toBe('POST');
    expect(init.credentials).toBe('include');
    expect(init.cache).toBe('no-store');
  });

  it('allows callers to override the default no-store cache policy', async () => {
    fetchMock.mockResolvedValueOnce(new Response('{}', { status: 200 }));

    await apiQuery('/api/public/v1/branding', { cache: 'reload' });

    const init = fetchMock.mock.calls[0][1] as RequestInit;
    expect(init.cache).toBe('reload');
  });

  it('declares the employee client app so sessions stay isolated', async () => {
    setClientApp('app');
    fetchMock.mockResolvedValueOnce(new Response('{}', { status: 200 }));
    await apiQuery('/api/center/v1/me');
    const init = fetchMock.mock.calls[0][1] as RequestInit;
    expect((init.headers as Record<string, string>)['X-TLAIC-Client-App']).toBe('app');
  });

  it('declares the platform client app independently from tenant admin', async () => {
    setClientApp('platform');
    fetchMock.mockResolvedValueOnce(new Response('{}', { status: 200 }));

    await apiQuery('/api/center/v1/me');

    const init = fetchMock.mock.calls[0][1] as RequestInit;
    expect((init.headers as Record<string, string>)['X-TLAIC-Client-App']).toBe('platform');
  });

  it('can probe the admin session once without changing the active employee app', async () => {
    setClientApp('app');
    fetchMock.mockResolvedValueOnce(new Response('{}', { status: 200 }));

    await apiQuery('/api/center/v1/me', { clientApp: 'admin' });

    const init = fetchMock.mock.calls[0][1] as RequestInit;
    expect((init.headers as Record<string, string>)['X-TLAIC-Client-App']).toBe('admin');
    expect(getClientApp()).toBe('app');
  });

  it('appends query params, skipping null/undefined', async () => {
    fetchMock.mockResolvedValueOnce(new Response('null', { status: 200 }));
    await apiRequest('/api/v1/auth/login', {
      query: { month: '2026-06', drop: undefined, keep: 0 }
    });
    const url = fetchMock.mock.calls[0][0] as string;
    expect(url).toContain('month=2026-06');
    expect(url).toContain('keep=0');
    expect(url).not.toContain('drop');
  });

  it('moves path identifiers into named query parameters', async () => {
    setActiveTenantScope('7Qx4mN9pL2aZ');
    fetchMock.mockResolvedValueOnce(new Response('{}', { status: 200 }));
    await apiQuery('/api/v1/models/routes', { query: { id: 'model-1' } });
    const url = new URL(String(fetchMock.mock.calls[0][0]), 'http://localhost');
    expect(url.pathname).toBe('/api/v1/models/routes');
    expect(url.searchParams.get('id')).toBe('model-1');
  });

  it('sends active tenant scope for tenant API requests', async () => {
    setActiveTenantScope('7Qx4mN9pL2aZ');
    fetchMock.mockResolvedValueOnce(new Response('{}', { status: 200 }));
    await apiQuery('/api/v1/models');
    const url = new URL(String(fetchMock.mock.calls[0][0]), 'http://localhost');
    expect(url.pathname).toBe('/api/v1/models');
    expect(url.searchParams.get('tenantId')).toBe('7Qx4mN9pL2aZ');
  });

  it('accepts a direct session rejection without probing again', async () => {
    fetchMock.mockResolvedValueOnce(
      new Response(JSON.stringify({ error: 'invalid credentials' }), { status: 401 })
    );
    await expect(apiQuery('/api/center/v1/me')).rejects.toMatchObject({
      name: 'ApiError',
      status: 401,
      code: 'unauthorized',
      message: 'invalid credentials'
    });
    expect(fetchMock).toHaveBeenCalledOnce();
    expect(getSessionFlag()).toBe(false);
  });

  it('returns the original command failure without signing out or replaying it when /me succeeds', async () => {
    setActiveTenantScope('tenant-a');
    setManagementCredentialActive(true);
    const challenge = vi.fn();
    const stop = onAuthChallenge(challenge);
    try {
      fetchMock
        .mockResolvedValueOnce(new Response('{"error":"provider refused"}', { status: 401 }))
        .mockResolvedValueOnce(new Response('{"accountId":"current"}'));
      await expect(
        apiRequest('/api/v1/model-providers/discover-models', { body: {} })
      ).rejects.toMatchObject({ status: 401, message: 'provider refused' });
      expect(fetchMock).toHaveBeenCalledTimes(2);
      const [url, probe] = fetchMock.mock.calls[1];
      expect(url).toBe('/api/center/v1/me');
      expect(probe).toMatchObject({ method: 'GET', credentials: 'include', cache: 'no-store' });
      expect(probe.headers['X-KeeCo-Credential-Audience']).toBe('use');
      expect(probe.body).toBeUndefined();
      expect(challenge).not.toHaveBeenCalled();
      expect(getSessionFlag()).toBe(true);
    } finally {
      setManagementCredentialActive(false);
      stop();
    }
  });

  it.each([403, 503, 'offline'] as const)(
    'keeps the session when /me returns %s',
    async (failure) => {
      fetchMock.mockResolvedValueOnce(new Response('{"error":"access denied"}', { status: 401 }));
      if (failure === 'offline') fetchMock.mockRejectedValueOnce(new TypeError('offline'));
      else fetchMock.mockResolvedValueOnce(Response.json({}, { status: failure }));
      await expect(apiQuery('/api/v1/projects')).rejects.toMatchObject({
        status: 401,
        message: 'access denied'
      });
      expect(fetchMock).toHaveBeenCalledTimes(2);
      expect(getSessionFlag()).toBe(true);
    }
  );

  it('bounds a stalled session check without replacing the original denial', async () => {
    vi.useFakeTimers();
    fetchMock
      .mockResolvedValueOnce(new Response('', { status: 401 }))
      .mockImplementationOnce(() => new Promise(() => {}));
    const request = expect(apiQuery('/api/v1/sessions')).rejects.toMatchObject({ status: 401 });
    await vi.advanceTimersByTimeAsync(5_000);
    await request;
    expect(fetchMock.mock.calls[1][1].signal.aborted).toBe(true);
    expect(getSessionFlag()).toBe(true);
  });

  it('shares confirmation across concurrent denials and challenges once', async () => {
    const challenge = vi.fn();
    const stop = onAuthChallenge(challenge);
    try {
      const probe = pendingResponse();
      fetchMock.mockImplementation(async (url) =>
        url === '/api/center/v1/me' ? probe.promise : new Response('', { status: 401 })
      );
      const requests = Promise.all([
        apiResponse('/api/v1/projects'),
        apiResponse('/api/v1/sessions')
      ]);
      await vi.waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(3));
      expect(getSessionFlag()).toBe(true);
      probe.resolve(new Response('', { status: 401 }));
      expect((await requests).map((res) => res.status)).toEqual([401, 401]);
      expect(getSessionFlag()).toBe(false);
      expect(challenge).toHaveBeenCalledExactlyOnceWith('expired');
    } finally {
      stop();
    }
  });

  it('ignores a denial from a request made before another login', async () => {
    const pending = pendingResponse();
    fetchMock.mockReturnValueOnce(pending.promise);
    const request = apiResponse('/api/v1/projects');
    markSessionPresent();
    pending.resolve(new Response('', { status: 401 }));
    expect((await request).status).toBe(401);
    expect(fetchMock).toHaveBeenCalledOnce();
    expect(getSessionFlag()).toBe(true);
  });

  it('does not prompt for login when a session check finishes after logout', async () => {
    const challenge = vi.fn();
    const stop = onAuthChallenge(challenge);
    try {
      const probe = pendingResponse();
      fetchMock
        .mockResolvedValueOnce(new Response('', { status: 401 }))
        .mockReturnValueOnce(probe.promise);
      const request = apiResponse('/api/v1/projects');
      await vi.waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(2));
      markSessionAbsent();
      probe.resolve(new Response('', { status: 401 }));
      expect((await request).status).toBe(401);
      expect(challenge).not.toHaveBeenCalled();
    } finally {
      stop();
    }
  });

  it('never shares an in-flight session check with a new login', async () => {
    const probe = pendingResponse();
    fetchMock
      .mockResolvedValueOnce(new Response('', { status: 401 }))
      .mockReturnValueOnce(probe.promise)
      .mockResolvedValueOnce(new Response('', { status: 401 }))
      .mockResolvedValueOnce(new Response('{}'));
    const previous = apiResponse('/api/v1/sessions');
    await vi.waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(2));
    markSessionAbsent();
    markSessionPresent();
    expect((await apiResponse('/api/v1/projects')).status).toBe(401);
    probe.resolve(new Response('', { status: 401 }));
    expect((await previous).status).toBe(401);
    expect(fetchMock).toHaveBeenCalledTimes(4);
    expect(getSessionFlag()).toBe(true);
  });

  it('preserves a workspace login when personal memory requires an independent account', async () => {
    const reasons: string[] = [];
    const stop = onAuthChallenge((reason) => reasons.push(reason));
    try {
      fetchMock.mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            error: { code: 'independent_account_required', message: '此功能需要独立个人账号' }
          }),
          { status: 403 }
        )
      );
      await expect(apiQuery('/api/v1/account/memory')).rejects.toMatchObject({ status: 403 });
      expect(getSessionFlag()).toBe(true);
      expect(reasons).toEqual([]);
    } finally {
      stop();
    }
  });

  it('preserves the original stream error body when /me confirms expiry', async () => {
    fetchMock.mockResolvedValueOnce(
      new Response(JSON.stringify({ error: 'authentication required' }), { status: 401 })
    );

    fetchMock.mockResolvedValueOnce(new Response('{"error":"expired"}', { status: 401 }));
    const response = await apiResponse('/api/v1/sessions/one/events', {
      headers: { Accept: 'text/event-stream' }
    });

    expect(response.status).toBe(401);
    expect(getSessionFlag()).toBe(false);
    await expect(response.json()).resolves.toEqual({ error: 'authentication required' });
  });

  it('keeps session on tenant context 401 so center sessions survive tenant-scope mistakes', async () => {
    setActiveTenantScope('7Qx4mN9pL2aZ');
    fetchMock.mockResolvedValueOnce(
      new Response(JSON.stringify({ error: 'tenant context required' }), { status: 401 })
    );
    await expect(apiQuery('/api/v1/models')).rejects.toBeInstanceOf(ApiError);
    expect(getSessionFlag()).toBe(true);
  });

  it.each([true, false])(
    'confirms resource denials during bootstrap with hint %s',
    async (hint) => {
      markSessionAbsent();
      if (!hint) clearSessionHint();
      const challenge = vi.fn();
      const stop = onAuthChallenge(challenge);
      try {
        fetchMock
          .mockResolvedValueOnce(new Response('', { status: 401 }))
          .mockResolvedValueOnce(new Response('{}'));
        expect((await apiResponse('/api/v1/sessions')).status).toBe(401);
        expect(fetchMock.mock.calls[1][0]).toBe('/api/center/v1/me');
        expect(challenge).not.toHaveBeenCalled();
      } finally {
        stop();
      }
    }
  );

  it('challenges with expired when a hinted session is confirmed absent', async () => {
    const reasons: string[] = [];
    const stop = onAuthChallenge((reason) => reasons.push(reason));
    fetchMock.mockResolvedValueOnce(
      new Response(JSON.stringify({ error: 'expired' }), { status: 401 })
    );

    markSessionAbsent();
    fetchMock.mockResolvedValueOnce(new Response('', { status: 401 }));
    await expect(apiQuery('/api/v1/sessions')).rejects.toMatchObject({ status: 401 });
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(reasons).toEqual(['expired']);
    expect(getSessionFlag()).toBe(false);
    stop();
  });

  it('challenges with missing when a 401 arrives without a session hint', async () => {
    markSessionAbsent();
    clearSessionHint();
    const reasons: string[] = [];
    const stop = onAuthChallenge((reason) => reasons.push(reason));
    fetchMock.mockResolvedValueOnce(
      new Response(JSON.stringify({ error: 'authentication required' }), { status: 401 })
    );

    fetchMock.mockResolvedValueOnce(new Response('', { status: 401 }));
    await expect(apiQuery('/api/v1/sessions')).rejects.toMatchObject({ status: 401 });
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(reasons).toEqual(['missing']);
    stop();
  });

  it('does not challenge a failed unauthenticated login request', async () => {
    const reasons: string[] = [];
    const stop = onAuthChallenge((reason) => reasons.push(reason));
    fetchMock.mockResolvedValueOnce(
      new Response(JSON.stringify({ error: 'invalid credentials' }), { status: 401 })
    );

    await expect(apiRequest('/api/v1/auth/login', { unauthenticated: true })).rejects.toMatchObject(
      { status: 401 }
    );
    expect(reasons).toEqual([]);
    stop();
  });

  it('keeps the session when tolerate401 is set', async () => {
    fetchMock.mockResolvedValueOnce(
      new Response(JSON.stringify({ error: 'expired' }), { status: 401 })
    );
    await expect(apiQuery('/api/center/v1/me', { tolerate401: true })).rejects.toBeInstanceOf(
      ApiError
    );
    expect(getSessionFlag()).toBe(true);
  });

  it('uses a safe public message for an unstructured server error', async () => {
    fetchMock.mockResolvedValueOnce(new Response('', { status: 500, statusText: 'boom' }));
    await expect(apiRequest('/api/v1/auth/login')).rejects.toMatchObject({
      status: 500,
      code: 'server_error',
      message: '服务暂时异常，请稍后重试'
    });
  });

  it('localizes unstructured 4xx responses instead of exposing English status text', async () => {
    for (const [status, statusText, expected] of [
      [400, 'Bad Request', '请求失败 (400)'],
      [401, 'Unauthorized', '请先登录后再继续操作。'],
      [403, 'Forbidden', '没有执行此操作的权限。'],
      [404, 'Not Found', '请求的内容不存在，请刷新后重试。'],
      [409, 'Conflict', '请求与当前状态冲突，请刷新后重试。'],
      [429, 'Too Many Requests', '操作过于频繁，请稍后再试。']
    ] as const) {
      fetchMock.mockResolvedValueOnce(new Response('', { status, statusText }));
      let error: unknown;
      try {
        await apiRequest('/api/v1/auth/login', { unauthenticated: true });
      } catch (cause) {
        error = cause;
      }
      expect(error).toBeInstanceOf(ApiError);
      expect((error as ApiError).message).toBe(expected);
      expect((error as ApiError).message).not.toContain(statusText);
    }
  });

  it('does not expose a reverse-proxy HTML error page as user-visible copy', async () => {
    const html = '<html><head><title>502 Bad Gateway</title></head><body>nginx</body></html>';
    fetchMock.mockResolvedValueOnce(
      new Response(html, {
        status: 502,
        statusText: 'Bad Gateway',
        headers: { 'Content-Type': 'text/html' }
      })
    );

    await expect(apiRequest('/api/v1/auth/login', { unauthenticated: true })).rejects.toMatchObject(
      {
        status: 502,
        code: 'server_error',
        message: '服务暂时不可用，请稍后重试',
        body: html
      }
    );
  });

  it('does not expose a structured internal error as user-visible copy', async () => {
    const body = {
      code: 'internal_error',
      error: 'An internal error occurred. [internal_error]',
      request_id: 'request-1'
    };
    fetchMock.mockResolvedValueOnce(
      new Response(JSON.stringify(body), {
        status: 500,
        headers: { 'Content-Type': 'application/json' }
      })
    );

    await expect(apiRequest('/api/v1/plugin-resources/items')).rejects.toMatchObject({
      status: 500,
      code: 'server_error',
      message: '服务暂时异常，请稍后重试',
      body
    });
  });

  it('keeps a structured backend error message for server failures', async () => {
    fetchMock.mockResolvedValueOnce(
      new Response(JSON.stringify({ error: '登录服务正在启动' }), { status: 503 })
    );

    await expect(apiRequest('/api/v1/auth/login', { unauthenticated: true })).rejects.toMatchObject(
      {
        status: 503,
        message: '登录服务正在启动'
      }
    );
  });

  it('converts a network failure into ApiError(code=network)', async () => {
    fetchMock.mockRejectedValueOnce(new TypeError('Failed to fetch'));
    await expect(apiRequest('/api/v1/auth/login')).rejects.toMatchObject({
      code: 'network'
    });
  });

  it('omits Authorization when unauthenticated (login)', async () => {
    fetchMock.mockResolvedValueOnce(new Response('{}', { status: 200 }));
    await apiRequest('/api/v1/auth/login', { unauthenticated: true });
    const init = fetchMock.mock.calls[0][1] as RequestInit;
    expect((init.headers as Record<string, string>).Authorization).toBeUndefined();
  });
});

describe('apiQuery', () => {
  beforeEach(() => {
    vi.stubGlobal('fetch', fetchMock);
    setClientApp('app');
  });
  afterEach(() => {
    fetchMock.mockReset();
    markSessionAbsent();
    clearSessionHint();
    setClientApp('admin');
    vi.unstubAllEnvs();
  });

  it.each([401, 404, 405])('does not retry a failed GET when the status is %s', async (status) => {
    fetchMock.mockResolvedValueOnce(
      new Response(JSON.stringify({ error: 'query failed' }), { status })
    );

    await expect(
      apiQuery('/api/self/v1/collaboration-runs', {
        query: { limit: 20 },
        tolerate401: true
      })
    ).rejects.toMatchObject({ status });

    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(String(fetchMock.mock.calls[0][0])).toContain(
      '/api/self/v1/collaboration-runs?limit=20'
    );
    expect((fetchMock.mock.calls[0][1] as RequestInit).method).toBe('GET');
  });
});

describe('management credential transport', () => {
  afterEach(() => {
    setManagementCredentialActive(false);
    vi.unstubAllGlobals();
  });
  it.each(['account', 'grant'])(
    'ignores an old management denial after changing %s',
    async (change) => {
      const pending = pendingResponse();
      vi.stubGlobal('fetch', vi.fn().mockReturnValue(pending.promise));
      beginManagementCredentialSelection('one');
      const listener = vi.fn();
      window.addEventListener(MANAGEMENT_SESSION_EXPIRED, listener);
      try {
        const request = apiResponse('/api/v1/users');
        if (change === 'account') markSessionPresent();
        else beginManagementCredentialSelection('two');
        pending.resolve(
          new Response('{"error":{"code":"management_session_required"}}', { status: 403 })
        );
        expect((await request).status).toBe(403);
        expect(listener).not.toHaveBeenCalled();
      } finally {
        window.removeEventListener(MANAGEMENT_SESSION_EXPIRED, listener);
        markSessionAbsent();
        clearSessionHint();
      }
    }
  );
  it('reports a rejected management credential without replaying the write', async () => {
    setManagementCredentialActive(true);
    const listener = vi.fn();
    window.addEventListener(MANAGEMENT_SESSION_EXPIRED, listener);
    const transport = vi.fn().mockResolvedValue(
      new Response(JSON.stringify({ error: { code: 'management_session_required' } }), {
        status: 403
      })
    );
    vi.stubGlobal('fetch', transport);
    try {
      await expect(apiRequest('/api/v1/users', { method: 'POST', body: {} })).rejects.toMatchObject(
        { status: 403 }
      );
      expect(transport).toHaveBeenCalledTimes(1);
      expect(listener).toHaveBeenCalledTimes(1);
    } finally {
      window.removeEventListener(MANAGEMENT_SESSION_EXPIRED, listener);
    }
  });
  it('keeps personal model configuration on use credentials with management open', async () => {
    setManagementCredentialActive(true);
    const transport = vi.fn().mockResolvedValue(new Response('{}'));
    vi.stubGlobal('fetch', transport);
    await apiRequest('/api/v1/model-providers', { query: { scope: 'own' }, body: {} });
    expect(transport.mock.calls[0][1].headers['X-KeeCo-Credential-Audience']).toBe('use');
  });
});
