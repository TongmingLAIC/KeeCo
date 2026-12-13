import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { fetchReadWithRecovery } from './readRecovery';

const fetchMock = vi.fn();
beforeEach(() => {
  vi.useFakeTimers();
  vi.stubGlobal('fetch', fetchMock);
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  fetchMock.mockReset();
});

describe('read recovery during service restart', () => {
  it.each([
    '/api/v1/sessions',
    '/api/self/v1/agent-center/agents',
    '/api/self/v1/models',
    '/api/self/v1/models/default'
  ])('recovers %s through connection loss and startup responses', async (path) => {
    fetchMock
      .mockRejectedValueOnce(new TypeError('Failed to fetch'))
      .mockResolvedValueOnce(new Response('', { status: 502 }))
      .mockResolvedValueOnce(new Response('', { status: 503 }))
      .mockResolvedValueOnce(new Response('{"loaded":true}'));
    const read = fetchReadWithRecovery(path, { method: 'GET', credentials: 'include' });
    await vi.runAllTimersAsync();
    expect(await (await read).json()).toEqual({ loaded: true });
    expect(fetchMock).toHaveBeenCalledTimes(4);
    expect(
      fetchMock.mock.calls.every(
        ([url, options]) => url === path && options.credentials === 'include'
      )
    ).toBe(true);
  });

  it.each([401, 403, 404, 429])('does not retry or hide a %i response', async (status) => {
    fetchMock.mockResolvedValueOnce(new Response('{"error":"denied"}', { status }));
    expect((await fetchReadWithRecovery('/read', { method: 'GET' })).status).toBe(status);
    expect(fetchMock).toHaveBeenCalledOnce();
    expect(vi.getTimerCount()).toBe(0);
  });

  it('stops as soon as a recovering request sees a revoked session', async () => {
    fetchMock
      .mockResolvedValueOnce(new Response('', { status: 503 }))
      .mockResolvedValueOnce(new Response('', { status: 401 }));
    const read = fetchReadWithRecovery('/read', { method: 'GET' });
    await vi.runAllTimersAsync();
    expect((await read).status).toBe(401);
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it('returns the final server failure intact after the bounded recovery window', async () => {
    fetchMock.mockImplementation(
      async () => new Response('{"error":"still unavailable"}', { status: 503 })
    );
    const read = fetchReadWithRecovery('/read', { method: 'GET' });
    await vi.runAllTimersAsync();
    const response = await read;
    expect(response.status).toBe(503);
    expect(await response.json()).toEqual({ error: 'still unavailable' });
    expect(fetchMock).toHaveBeenCalledTimes(10);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('cancels a waiting retry on navigation or query cancellation', async () => {
    const controller = new AbortController();
    fetchMock.mockResolvedValueOnce(new Response('', { status: 503 }));
    const read = fetchReadWithRecovery('/read', { method: 'GET', signal: controller.signal });
    const rejected = expect(read).rejects.toMatchObject({ name: 'AbortError' });
    await vi.advanceTimersByTimeAsync(100);
    controller.abort();
    await rejected;
    await vi.runAllTimersAsync();
    expect(fetchMock).toHaveBeenCalledOnce();
  });

  it.each(['POST', 'PATCH', 'DELETE'])(
    'never replays %s commands even if enabled by mistake',
    async (method) => {
      fetchMock.mockResolvedValueOnce(new Response('', { status: 503 }));
      expect((await fetchReadWithRecovery('/command', { method, body: '{}' })).status).toBe(503);
      expect(fetchMock).toHaveBeenCalledOnce();
    }
  );
});

it.each([
  'project_unavailable',
  'project_workspace_unavailable',
  'community_model_hub_unavailable'
])('returns %s immediately with its original body', async (code) => {
  const body = { error: { code, message: '项目执行环境尚未配置。' } };
  fetchMock.mockResolvedValueOnce(
    new Response(JSON.stringify(body), {
      status: 503,
      headers: { 'content-type': 'application/json; charset=utf-8' }
    })
  );
  const response = await fetchReadWithRecovery('/api/v1/projects/p/workspace', { method: 'GET' });
  expect(response.status).toBe(503);
  expect(await response.json()).toEqual(body);
  expect(fetchMock).toHaveBeenCalledOnce();
  expect(vi.getTimerCount()).toBe(0);
});

it('preserves a flat project problem from a problem JSON response', async () => {
  const body = { code: 'project_unavailable', title: 'Choose a workspace' };
  fetchMock.mockResolvedValueOnce(
    new Response(JSON.stringify(body), {
      status: 503,
      headers: { 'content-type': 'Application/Problem+JSON; charset=utf-8' }
    })
  );
  const response = await fetchReadWithRecovery('/read', { method: 'GET' });
  expect(await response.json()).toEqual(body);
  expect(fetchMock).toHaveBeenCalledOnce();
});
