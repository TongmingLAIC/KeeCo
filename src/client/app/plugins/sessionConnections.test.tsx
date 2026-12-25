import type { ReactNode } from 'react';
import { act, renderHook, waitFor } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { afterEach, expect, it, vi } from 'vitest';
import type { ConnectionInteractionView } from '@keeco/contracts';
import { ApiError, apiCommand, apiGet, apiRequest } from '@keeco/shared/api';
import { UISurfaceProvider } from '@keeco/shared/pluginUI/index';
import { connectionRemainingMs } from '@keeco/shared/pluginUI/connectionDeadline';
import { createApplicationUI } from './runtime';
import { createSessionApi } from '../session/sessionApi';
import { useConnectionRunId, useSessionConnectionRequests } from './sessionConnections';

const close: (() => void | Promise<void>)[] = [];
afterEach(async () => {
  for (const dispose of close.splice(0).reverse()) await dispose();
});
const request: ConnectionInteractionView = {
  id: 'request',
  runId: 'child',
  callId: 'tool:read',
  requestDigest: 'sha256:' + 'a'.repeat(64),
  revision: 1,
  status: 'pending',
  selection: null,
  ready: false,
  expiresAt: '2030-01-01T00:00:00Z',
  requirement: {
    providerId: 'github',
    providerTitle: 'GitHub',
    connectorId: 'github',
    operationId: 'read',
    operationTitle: '读取议题',
    operationVersion: '1.0.0',
    requestedScopes: [],
    reason: 'choose',
    candidates: [{ kind: 'local', connectionId: 'chosen', label: '个人连接' }]
  }
};
async function fixture() {
  const runtime = createApplicationUI({
    bindings: [
      { pluginKey: 'keeco.connections', version: '0.1.0', active: true, generation: 'isolated' }
    ]
  });
  await runtime.ready;
  close.push(() => runtime.dispose());
  const query = new QueryClient({ defaultOptions: { queries: { retry: false, gcTime: 0 } } });
  close.push(() => query.clear());
  const get = vi.fn().mockResolvedValue({ interactions: [request] });
  const command = vi.fn();
  const api = createSessionApi({
    apiGet: async (...args) => get(...args),
    apiCommand: async (...args) => command(...args),
    apiRequest: async () => {
      throw new Error('unexpected request');
    },
    apiResponse: async () => {
      throw new Error('unexpected response');
    }
  });
  const wrapper = ({ children }: { children: ReactNode }) => (
    <QueryClientProvider client={query}>
      <UISurfaceProvider value={runtime.registry}>{children}</UISurfaceProvider>
    </QueryClientProvider>
  );
  return { runtime, get, command, api, wrapper };
}
it('keeps watching a dispatched child after the parent finishes, until the child settles', () => {
  const hook = renderHook<string | undefined, { root?: string; state: string }>(
    ({ root, state }) =>
      useConnectionRunId(root, {
        child: {
          sessionId: 'session',
          itemId: 'child',
          throughCursor: '1',
          parentItemId: null,
          revision: 1,
          kind: 'call',
          audience: 'members',
          payload: {
            lastEventType: 'delegation.updated',
            delegationId: 'id',
            childRunId: 'child',
            delegationState: state
          }
        }
      }),
    { initialProps: { root: 'main', state: 'dispatched' } }
  );
  expect(hook.result.current).toBe('main');
  hook.rerender({ state: 'dispatched' });
  expect(hook.result.current).toBe('child');
  hook.rerender({ state: 'settled' });
  expect(hook.result.current).toBeUndefined();
  hook.unmount();
});
it('only watches for requests during a live run and stops after a refusal', async () => {
  const f = await fixture();
  vi.useFakeTimers();
  try {
    const hook = renderHook(
      ({ runId }: { runId?: string }) =>
        useSessionConnectionRequests({
          sessionId: 'session',
          scopeKey: 'owner',
          runId,
          enabled: true,
          api: f.api
        }),
      { wrapper: f.wrapper, initialProps: {} }
    );
    await act(() => vi.advanceTimersByTimeAsync(10000));
    expect(f.get).not.toHaveBeenCalled();
    f.get.mockRejectedValueOnce(new ApiError(401, 'unauthorized'));
    hook.rerender({ runId: 'main' });
    await act(() => vi.advanceTimersByTimeAsync(10000));
    expect(f.get).toHaveBeenCalledOnce();
    hook.rerender({ runId: 'next' });
    await act(() => vi.advanceTimersByTimeAsync(10));
    expect(f.get).toHaveBeenCalledTimes(2);
    hook.rerender({});
    await act(() => vi.advanceTimersByTimeAsync(10000));
    expect(hook.result.current?.requests).toEqual([]);
    expect(f.get).toHaveBeenCalledTimes(2);
    hook.unmount();
  } finally {
    vi.useRealTimers();
  }
});
it('reads all Session requests, retains them on transient failure and answers the original child', async () => {
  const f = await fixture();
  const { result, rerender } = renderHook(
    () =>
      useSessionConnectionRequests({
        runId: 'main',
        sessionId: 'session',
        scopeKey: 'owner',
        enabled: true,
        api: f.api
      }),
    { wrapper: f.wrapper }
  );
  await waitFor(() => expect(result.current?.requests).toHaveLength(1));
  const populatedRef = result.current?.requests;
  rerender();
  expect(result.current?.requests).toBe(populatedRef);
  expect(f.get).toHaveBeenCalledWith(
    '/api/v1/sessions/session/connection-requests',
    expect.objectContaining({ signal: expect.any(AbortSignal) })
  );
  f.get.mockRejectedValueOnce(new ApiError(503, '读取失败'));
  await act(async () => {
    await result.current!.refresh();
  });
  expect(result.current?.requests).toHaveLength(1);
  await waitFor(() => expect(result.current?.error).toBeTruthy());
  const response = {
    kind: 'selected' as const,
    selection: { kind: 'local' as const, connectionId: 'chosen' }
  };
  f.command.mockResolvedValue({
    ok: true,
    interaction: {
      ...request,
      status: 'selected',
      selection: response.selection,
      revision: 2,
      ready: true
    }
  });
  f.get.mockResolvedValue({ interactions: [] });
  await act(async () => {
    await result.current!.respond(request, response);
  });
  expect(f.command).toHaveBeenCalledWith('/api/v1/genui/runs/child/connection-requests/request', {
    requestDigest: request.requestDigest,
    expectedRevision: 1,
    response
  });
  await waitFor(() => expect(result.current?.requests).toEqual([]));
});
it('clears inaccessible requests and does not display late reads after switching Session or owner', async () => {
  const f = await fixture();
  const { result, rerender } = renderHook(
    ({ sessionId, scopeKey }) =>
      useSessionConnectionRequests({
        runId: 'main',
        sessionId,
        scopeKey,
        enabled: true,
        api: f.api
      }),
    {
      wrapper: f.wrapper,
      initialProps: { sessionId: 'first', scopeKey: 'owner' }
    }
  );
  await waitFor(() => expect(result.current?.requests).toHaveLength(1));
  f.get.mockRejectedValueOnce(new ApiError(403, '授权已撤销'));
  await act(async () => {
    await result.current!.refresh();
  });
  await waitFor(() => expect(result.current?.requests).toEqual([]));
  let resolve!: (value: { interactions: ConnectionInteractionView[] }) => void;
  f.get.mockImplementationOnce(
    () =>
      new Promise((done) => {
        resolve = done;
      })
  );
  let pending!: Promise<unknown>;
  act(() => {
    pending = result.current!.refresh();
  });
  f.get.mockResolvedValue({ interactions: [] });
  rerender({ sessionId: 'second', scopeKey: 'other-owner' });
  await act(async () => {
    resolve({ interactions: [request] });
    await pending;
  });
  expect(result.current?.requests).toEqual([]);
  await expect(result.current!.respond(request, { kind: 'dismissed' })).rejects.toThrow();
  expect(f.command).not.toHaveBeenCalled();
});
it('does not read or answer when the host connection UI owner is absent', async () => {
  const f = await fixture();
  await f.runtime.reconcile({ bindings: [] });
  const { result, rerender } = renderHook(
    () =>
      useSessionConnectionRequests({
        runId: 'main',
        sessionId: 'session',
        scopeKey: 'owner',
        enabled: true,
        api: f.api
      }),
    { wrapper: f.wrapper }
  );
  expect(result.current?.requests).toEqual([]);
  const emptyRef = result.current?.requests;
  rerender();
  expect(result.current?.requests).toBe(emptyRef);
  await expect(result.current!.respond(request, { kind: 'dismissed' })).rejects.toThrow();
  expect(f.get).not.toHaveBeenCalled();
  expect(f.command).not.toHaveBeenCalled();
});

it('drops expired connection requests at deadline even during transient poll errors and honors serverNow against skewed browser clock', async () => {
  vi.useFakeTimers();
  try {
    const baseTime = new Date('2026-11-26T10:00:00.000Z').getTime();
    vi.setSystemTime(baseTime);
    const f = await fixture();
    f.get.mockResolvedValue({
      interactions: [{ ...request, expiresAt: new Date(baseTime + 2500).toISOString() }],
      serverNow: new Date(baseTime).toISOString()
    });
    const { result } = renderHook(
      () =>
        useSessionConnectionRequests({
          runId: 'main',
          sessionId: 'session',
          scopeKey: 'owner',
          enabled: true,
          api: f.api
        }),
      { wrapper: f.wrapper }
    );
    await act(async () => {
      await vi.advanceTimersByTimeAsync(0);
    });
    expect(result.current?.requests).toHaveLength(1);

    // Subsequent poll fails with 503 at t=2000ms while request is still valid until t=2500ms.
    f.get.mockRejectedValue(new ApiError(503, '读取失败'));
    await act(async () => {
      await vi.advanceTimersByTimeAsync(2010);
    });
    expect(f.get).toHaveBeenCalledTimes(2);
    expect(result.current?.error).toBe('读取失败');
    expect(result.current?.requests).toHaveLength(1);

    // Expiry deadline arrives at t=2500ms during continued poll errors.
    await act(async () => {
      await vi.advanceTimersByTimeAsync(600);
    });
    expect(result.current?.requests).toEqual([]);

    // Skewed browser clock 10 minutes ahead of serverNow still preserves remaining server lifetime.
    vi.setSystemTime(baseTime + 10 * 60_000);
    f.get.mockResolvedValue({
      interactions: [
        { ...request, expiresAt: new Date(baseTime + 2500).toISOString() },
        { ...request, id: 'malformed', expiresAt: 'invalid' },
        { ...request, id: 'missing', expiresAt: '' }
      ],
      serverNow: new Date(baseTime).toISOString()
    });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(2010);
    });
    expect(result.current?.requests).toHaveLength(1);
    const current = result.current!.requests[0]!;
    const answer = result.current!.respond;
    expect(current.expiresAt).toBe(new Date(baseTime + 2500).toISOString());
    expect(connectionRemainingMs(current)).toBeGreaterThan(0);
    vi.setSystemTime(baseTime - 10 * 60_000);
    f.get.mockRejectedValue(new ApiError(503, '读取失败'));
    await act(() => vi.advanceTimersByTimeAsync(2600));
    expect(connectionRemainingMs(current)).toBe(0);
    await expect(answer(current, { kind: 'dismissed' })).rejects.toThrow();
    expect(f.command).not.toHaveBeenCalled();
    expect(result.current?.requests).toEqual([]);
  } finally {
    vi.useRealTimers();
  }
});

it('enforces the real 30s read deadline across body streaming, forwards aborts, and anchors server clock at header arrival', async () => {
  vi.useFakeTimers();
  try {
    const baseTime = new Date('2026-11-26T10:00:00.000Z').getTime();
    vi.setSystemTime(baseTime);

    // 1. Stalled body hits the 30s timer inside withRequestDeadline.
    let deadlineBodyStarted = false;
    const api = createSessionApi({
      apiGet,
      apiCommand,
      apiRequest,
      apiResponse: async (_path, opts) =>
        ({
          ok: true,
          status: 200,
          headers: new Headers(),
          text: () => {
            deadlineBodyStarted = true;
            return new Promise<string>((_resolve, reject) => {
              opts?.signal?.addEventListener('abort', () => reject(opts.signal?.reason), {
                once: true
              });
            });
          }
        }) as unknown as Response
    });
    const pendingDeadline = api.getSessionConnectionRequests('session-1');
    const caughtDeadline = pendingDeadline.catch((err) => err);
    await vi.waitFor(() => expect(deadlineBodyStarted).toBe(true));
    await vi.advanceTimersByTimeAsync(30_000);
    await expect(caughtDeadline).resolves.toMatchObject({
      status: 408,
      body: { code: 'request_timeout' }
    });

    // 2. Caller abort fires after text() starts reading.
    const controller = new AbortController();
    let abortBodyStarted = false;
    const stalledApi = createSessionApi({
      apiGet,
      apiCommand,
      apiRequest,
      apiResponse: async (_path, opts) =>
        ({
          ok: true,
          status: 200,
          headers: new Headers(),
          text: () => {
            abortBodyStarted = true;
            return new Promise<string>((_resolve, reject) => {
              opts?.signal?.addEventListener('abort', () => reject(opts.signal?.reason), {
                once: true
              });
            });
          }
        }) as unknown as Response
    });
    const pendingAbort = stalledApi.getSessionConnectionRequests('session-1', controller.signal);
    const caughtAbort = pendingAbort.catch((err) => err);
    await vi.waitFor(() => expect(abortBodyStarted).toBe(true));
    controller.abort(new DOMException('unmounted', 'AbortError'));
    await expect(caughtAbort).resolves.toMatchObject({ name: 'AbortError' });

    // 3. Slow body (5s) does not extend a request that only had 2s remaining at header arrival.
    const headerApi = createSessionApi({
      apiGet,
      apiCommand,
      apiRequest,
      apiResponse: async () =>
        ({
          ok: true,
          status: 200,
          headers: new Headers({ 'x-keeco-server-now': new Date(baseTime).toISOString() }),
          text: () =>
            new Promise<string>((resolve) => {
              setTimeout(() => {
                resolve(
                  JSON.stringify({
                    interactions: [
                      { ...request, expiresAt: new Date(baseTime + 2000).toISOString() }
                    ]
                  })
                );
              }, 5000);
            })
        }) as unknown as Response
    });
    const f = await fixture();
    const { result } = renderHook(
      () =>
        useSessionConnectionRequests({
          runId: 'main',
          sessionId: 'session',
          scopeKey: 'owner',
          enabled: true,
          api: headerApi
        }),
      { wrapper: f.wrapper }
    );
    await act(async () => {
      await vi.advanceTimersByTimeAsync(5000);
    });
    expect(result.current?.requests).toEqual([]);
  } finally {
    vi.useRealTimers();
  }
});
