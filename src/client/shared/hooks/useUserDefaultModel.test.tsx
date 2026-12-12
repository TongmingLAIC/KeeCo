import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, renderHook, waitFor } from '@testing-library/react';
import { beforeEach, expect, it, vi } from 'vitest';
import type { ReactNode } from 'react';
import { useUserDefaultModel } from './useUserDefaultModel';
import { apiQuery, apiUpdate } from '../api/client';
const identity = vi.hoisted(() => ({
  kind: 'account' as 'account' | 'local-owner',
  accountId: 'account-one' as string | undefined,
  ownerId: undefined as string | undefined
}));
vi.mock('@keeco/shared/auth', () => ({
  useAuth: () => ({ user: { ...identity }, status: 'authenticated' })
}));
vi.mock('../api/client', () => ({ apiQuery: vi.fn(), apiUpdate: vi.fn() }));
beforeEach(() => {
  vi.resetAllMocks();
  identity.kind = 'account';
  identity.accountId = 'account-one';
  identity.ownerId = undefined;
});
function setup() {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false }, mutations: { retry: false } }
  });
  const wrapper = ({ children }: { children: ReactNode }) => (
    <QueryClientProvider client={client}>{children}</QueryClientProvider>
  );
  return { client, wrapper };
}
const selected = {
  defaultModelId: 'model-one',
  effectiveModelId: 'model-one',
  displayName: 'One',
  available: true
};
it('reads defaults only when a local model control becomes available', async () => {
  const { wrapper } = setup();
  vi.mocked(apiQuery).mockResolvedValue(selected);
  const hook = renderHook(({ enabled }) => useUserDefaultModel({ enabled }), {
    wrapper,
    initialProps: { enabled: false }
  });
  expect(hook.result.current.fetchStatus).toBe('idle');
  expect(apiQuery).not.toHaveBeenCalled();
  hook.rerender({ enabled: true });
  await waitFor(() => expect(hook.result.current.data?.available).toBe(true));
  expect(apiQuery).toHaveBeenCalledOnce();
});
it.each(['account', 'local-owner'] as const)(
  'shares %s defaults between settings and composers and retains the saved value on failure',
  async (kind) => {
    identity.kind = kind;
    if (kind === 'local-owner') {
      identity.ownerId = 'local-owner-one';
      identity.accountId = undefined;
    }
    vi.mocked(apiQuery).mockResolvedValue(selected);
    const { wrapper } = setup();
    const settings = renderHook(useUserDefaultModel, { wrapper });
    const composer = renderHook(useUserDefaultModel, { wrapper });
    await waitFor(() => expect(composer.result.current.label).toBe('One · 默认'));
    const updated = {
      ...selected,
      defaultModelId: 'model-two',
      effectiveModelId: 'model-two',
      displayName: 'Two'
    };
    vi.mocked(apiUpdate).mockImplementation(async () => {
      vi.mocked(apiQuery).mockResolvedValue(updated);
      return updated;
    });
    await act(() => settings.result.current.save.mutateAsync('model-two'));
    await waitFor(() => expect(composer.result.current.label).toBe('Two · 默认'));
    vi.mocked(apiUpdate).mockRejectedValue(new Error('offline'));
    await act(async () => {
      await settings.result.current.save.mutateAsync('bad').catch(() => {});
    });
    await waitFor(() => expect(composer.result.current.data?.defaultModelId).toBe('model-two'));
    await waitFor(() => expect(settings.result.current.save.isError).toBe(true));
  }
);
it('does not expose the previous account default while the next account loads', async () => {
  vi.mocked(apiQuery)
    .mockResolvedValueOnce(selected)
    .mockImplementation(() => new Promise(() => {}));
  const { wrapper } = setup();
  const hook = renderHook(useUserDefaultModel, { wrapper });
  await waitFor(() => expect(hook.result.current.data).toEqual(selected));
  identity.accountId = 'account-two';
  hook.rerender();
  expect(hook.result.current.data).toBeUndefined();
  expect(hook.result.current.label).not.toContain('One');
});

it('keeps cloud defaults separate from an equal local owner reference', async () => {
  identity.kind = 'local-owner';
  identity.ownerId = 'same-reference';
  identity.accountId = undefined;
  vi.mocked(apiQuery)
    .mockResolvedValueOnce(selected)
    .mockImplementation(() => new Promise(() => {}));
  const { wrapper } = setup();
  const hook = renderHook(useUserDefaultModel, { wrapper });
  await waitFor(() => expect(hook.result.current.data).toEqual(selected));
  identity.kind = 'account';
  identity.ownerId = undefined;
  identity.accountId = 'same-reference';
  hook.rerender();
  expect(hook.result.current.data).toBeUndefined();
});

it('keeps a failed read visible when recovery opens and retries only on request', async () => {
  vi.mocked(apiQuery).mockRejectedValue(new Error('offline'));
  const { wrapper } = setup();
  const composer = renderHook(() => useUserDefaultModel(), { wrapper });
  await waitFor(() => expect(composer.result.current.isError).toBe(true));
  const recovery = renderHook(
    () => useUserDefaultModel({ refetchOnMount: false, retryOnMount: false }),
    { wrapper }
  );
  expect(recovery.result.current.isError).toBe(true);
  expect(apiQuery).toHaveBeenCalledTimes(1);
  vi.mocked(apiQuery).mockResolvedValue(selected);
  await act(async () => {
    await recovery.result.current.refetch();
  });
  await waitFor(() => expect(recovery.result.current.data?.available).toBe(true));
  await waitFor(() => expect(composer.result.current.data?.available).toBe(true));
});
