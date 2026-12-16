import { act, cleanup, renderHook, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { useExternalAgents } from './useExternalAgents';

const host = vi.hoisted(() => ({ available: true, get: vi.fn() }));
vi.mock('@keeco/shared/host/useHostFeature', () => ({ useHostFeature: () => host.available }));
vi.mock('@keeco/shared/api', async (original) => ({
  ...(await original<typeof import('@keeco/shared/api')>()),
  apiGet: host.get
}));
beforeEach(() => {
  host.available = true;
  host.get.mockReset();
});
afterEach(cleanup);

it('does not scan or rescan an unavailable host facility', async () => {
  host.available = false;
  const { result } = renderHook(() => useExternalAgents());
  await act(() => result.current.refresh());
  expect(host.get).not.toHaveBeenCalled();
  expect(result.current).toMatchObject({ data: undefined, settled: true, loading: false });
});

it('discards a late scan after the host capability becomes unavailable', async () => {
  let finish!: (value: { agents: [] }) => void;
  host.get.mockReturnValue(
    new Promise((resolve) => {
      finish = resolve;
    })
  );
  const { result, rerender } = renderHook(() => useExternalAgents());
  await waitFor(() => expect(host.get).toHaveBeenCalledOnce());
  host.available = false;
  rerender();
  await act(async () => {
    finish({ agents: [] });
  });
  expect(result.current).toMatchObject({ data: undefined, settled: true, loading: false });
});

it('confines composer discovery to explicit demand and never rescans on focus', async () => {
  host.get.mockResolvedValue({ agents: [] });
  const { rerender, result } = renderHook(
    (enabled) => useExternalAgents(enabled, 'execution', false),
    { initialProps: false }
  );
  expect(host.get).not.toHaveBeenCalled();
  rerender(true);
  await waitFor(() => expect(result.current.settled).toBe(true));
  expect(host.get).toHaveBeenCalledOnce();
  await act(async () => {
    window.dispatchEvent(new Event('focus'));
  });
  rerender(false);
  await act(async () => {
    window.dispatchEvent(new Event('keeco:external-agents-changed'));
  });
  expect(host.get).toHaveBeenCalledOnce();
  expect(result.current.data).toBeUndefined();
});
