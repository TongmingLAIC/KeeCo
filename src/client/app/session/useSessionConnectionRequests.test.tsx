import type { ReactNode } from 'react';
import { act, renderHook, waitFor } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { afterEach, expect, it, vi } from 'vitest';
import type { ConnectionInteractionView } from '@keeco/contracts';
import { ApiError } from '@keeco/shared/api';
import { UISurfaceProvider } from '@keeco/shared/pluginUI/index';
import { createApplicationUI } from '../plugins/runtime';
import { createSessionApi } from './sessionApi';
import { useSessionConnectionRequests } from './useSessionConnectionRequests';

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
it('reads all Session requests, retains them on transient failure and answers the original child', async () => {
  const f = await fixture();
  const { result, rerender } = renderHook(
    () =>
      useSessionConnectionRequests({
        sessionId: 'session',
        scopeKey: 'owner',
        enabled: true,
        api: f.api
      }),
    { wrapper: f.wrapper }
  );
  await waitFor(() => expect(result.current.requests).toHaveLength(1));
  const populatedRef = result.current.requests;
  rerender();
  expect(result.current.requests).toBe(populatedRef);
  expect(f.get).toHaveBeenCalledWith(
    '/api/v1/sessions/session/connection-requests',
    expect.objectContaining({ signal: expect.any(AbortSignal) })
  );
  f.get.mockRejectedValueOnce(new ApiError(503, '读取失败'));
  await act(async () => {
    await result.current.refresh();
  });
  expect(result.current.requests).toHaveLength(1);
  await waitFor(() => expect(result.current.error).toBeTruthy());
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
    await result.current.respond(request, response);
  });
  expect(f.command).toHaveBeenCalledWith('/api/v1/genui/runs/child/connection-requests/request', {
    requestDigest: request.requestDigest,
    expectedRevision: 1,
    response
  });
  await waitFor(() => expect(result.current.requests).toEqual([]));
});
it('clears inaccessible requests and does not display late reads after switching Session or owner', async () => {
  const f = await fixture();
  const { result, rerender } = renderHook(
    ({ sessionId, scopeKey }) =>
      useSessionConnectionRequests({ sessionId, scopeKey, enabled: true, api: f.api }),
    {
      wrapper: f.wrapper,
      initialProps: { sessionId: 'first', scopeKey: 'owner' }
    }
  );
  await waitFor(() => expect(result.current.requests).toHaveLength(1));
  f.get.mockRejectedValueOnce(new ApiError(403, '授权已撤销'));
  await act(async () => {
    await result.current.refresh();
  });
  await waitFor(() => expect(result.current.requests).toEqual([]));
  let resolve!: (value: { interactions: ConnectionInteractionView[] }) => void;
  f.get.mockImplementationOnce(
    () =>
      new Promise((done) => {
        resolve = done;
      })
  );
  let pending!: Promise<unknown>;
  act(() => {
    pending = result.current.refresh();
  });
  f.get.mockResolvedValue({ interactions: [] });
  rerender({ sessionId: 'second', scopeKey: 'other-owner' });
  await act(async () => {
    resolve({ interactions: [request] });
    await pending;
  });
  expect(result.current.requests).toEqual([]);
  await expect(result.current.respond(request, { kind: 'dismissed' })).rejects.toThrow();
  expect(f.command).not.toHaveBeenCalled();
});
it('does not read or answer when the host connection UI owner is absent', async () => {
  const f = await fixture();
  await f.runtime.reconcile({ bindings: [] });
  const { result, rerender } = renderHook(
    () =>
      useSessionConnectionRequests({
        sessionId: 'session',
        scopeKey: 'owner',
        enabled: true,
        api: f.api
      }),
    { wrapper: f.wrapper }
  );
  expect(result.current.requests).toEqual([]);
  const emptyRef = result.current.requests;
  rerender();
  expect(result.current.requests).toBe(emptyRef);
  await expect(result.current.respond(request, { kind: 'dismissed' })).rejects.toThrow();
  expect(f.get).not.toHaveBeenCalled();
  expect(f.command).not.toHaveBeenCalled();
});
