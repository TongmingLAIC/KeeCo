import { act, renderHook } from '@testing-library/react';
import { QueryClient } from '@tanstack/react-query';
import { expect, it, vi } from 'vitest';
import type { PeerConnectionsStatus } from '@keeco/contracts';
import { usePeerRecovery } from './usePeerRecovery';

const request = vi.hoisted(() => vi.fn());
vi.mock('@keeco/shared/api/client', () => ({ apiRequest: request }));

it('resumes an interrupted route on reconnect, checks for revocation in the foreground and stops polling after stop', async () => {
  vi.useFakeTimers();
  const client = new QueryClient();
  const refresh = vi.fn(async () => {});
  const pair = {
    id: 'phone',
    peerDeviceId: 'pc',
    label: 'PC',
    fingerprint: 'pin',
    endpoint: null,
    grants: [],
    direction: 'outgoing',
    state: 'paired',
    acknowledged: true,
    revocationPending: false
  } as const;
  const status: PeerConnectionsStatus = {
    available: true,
    clientOnly: true,
    device: null,
    settings: null,
    listener: 'off',
    error: null,
    endpoint: null,
    pairs: [{ ...pair, grants: [], networkServiceId: 'relay', networkNegotiating: true }]
  };
  request
    .mockRejectedValueOnce(new Error('offline'))
    .mockResolvedValueOnce({ state: 'paired' })
    .mockResolvedValueOnce({ state: 'revoked' });
  const view = renderHook((data: PeerConnectionsStatus) => usePeerRecovery(client, data, refresh), {
    initialProps: status
  });
  try {
    await act(() => vi.advanceTimersByTimeAsync(2000));
    expect(request).toHaveBeenCalledTimes(1);
    await act(async () => {
      window.dispatchEvent(new Event('online'));
      await vi.advanceTimersByTimeAsync(0);
    });
    expect(request).toHaveBeenLastCalledWith('/api/v1/connectors/devices/lan/sync', {
      method: 'POST',
      body: { pairingId: 'phone' }
    });
    expect(refresh).toHaveBeenCalledTimes(1);
    view.rerender({
      ...status,
      pairs: [{ ...pair, grants: [], networkServiceId: 'relay', networkMutualAutoRenew: true }]
    });
    await act(() => vi.advanceTimersByTimeAsync(3000));
    await act(async () => {
      document.dispatchEvent(new Event('visibilitychange'));
      await vi.advanceTimersByTimeAsync(0);
    });
    expect(refresh).toHaveBeenCalledTimes(2);
    view.rerender({ ...status, pairs: [{ ...pair, grants: [], networkStopped: true }] });
    await act(() => vi.advanceTimersByTimeAsync(70_000));
    expect(request).toHaveBeenCalledTimes(3);
  } finally {
    view.unmount();
    client.clear();
    vi.useRealTimers();
  }
});
