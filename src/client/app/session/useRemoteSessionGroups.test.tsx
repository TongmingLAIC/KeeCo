import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { ApiError } from '../../shared/api/errors';
import { AuthContext, type AuthContextValue } from '../../shared/auth/AuthContext';
import { useRemoteSessionGroups, type RemoteSessionGroup } from './useRemoteSessionGroups';

const apiCommandMock = vi.hoisted(() => vi.fn());
vi.mock('../../shared/api', () => ({ apiCommand: apiCommandMock }));
afterEach(() => {
  cleanup();
  qc.clear();
});

const authValue: AuthContextValue = {
  user: {
    id: 'user-1',
    accountId: 'account-1',
    name: 'User',
    email: 'user@example.com',
    roles: []
  },
  status: 'authenticated',
  login: vi.fn(),
  activateLogin: vi.fn(),
  completeExternalLogin: vi.fn(),
  refreshUser: vi.fn(),
  logout: vi.fn()
};

function group(label: string): RemoteSessionGroup {
  return { deviceId: label, pairingId: 'pair-1', label, state: 'available', sessions: [] };
}

function Probe({
  refresh = 0,
  selectedDeviceId
}: {
  refresh?: number;
  selectedDeviceId?: string | undefined;
}) {
  const query = useRemoteSessionGroups(refresh, selectedDeviceId);
  return (
    <>
      <output>{query.isPending ? 'pending' : query.isError ? 'failed' : 'ready'}</output>
      {query.data?.groups.map((device) => (
        <div key={device.deviceId}>
          <output>{`${device.deviceId}:${device.state}:${device.sessionsState ?? '-'}:${device.sessions.map((s) => s.title).join(',')}`}</output>
          <button onClick={() => void query.refreshDevice(device.deviceId)}>
            refresh {device.deviceId}
          </button>
        </div>
      ))}
      {query.hasOlder && <button onClick={query.loadOlder}>More conversations</button>}
    </>
  );
}

let qc: QueryClient;
beforeEach(() => {
  qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  apiCommandMock.mockReset();
});
function mount(refresh: number, selectedDeviceId?: string) {
  return render(
    <QueryClientProvider client={qc}>
      <AuthContext.Provider value={authValue}>
        <Probe refresh={refresh} selectedDeviceId={selectedDeviceId} />
      </AuthContext.Provider>
    </QueryClientProvider>
  );
}

function reply(devices: RemoteSessionGroup[]) {
  return { groups: devices };
}
function available(id: string): RemoteSessionGroup {
  return {
    ...group(id),
    sessionsState: 'ready',
    sessions: [
      {
        id: id + '-session',
        title: id + ' conversation',
        grantId: id + '-grant',
        actions: ['read']
      }
    ]
  };
}

it('shows a responsive device while another device is still waiting, then isolates its failure', async () => {
  let fail!: (error: Error) => void;
  apiCommandMock.mockImplementation((_path, body) => {
    if (body.devicesOnly) return Promise.resolve(reply([group('a'), group('b')]));
    if (body.deviceId === 'a')
      return new Promise((_resolve, reject) => {
        fail = reject;
      });
    return Promise.resolve(reply([available('b')]));
  });
  mount(0);
  expect(await screen.findByText('b:available:ready:b conversation')).toBeTruthy();
  expect(screen.getByText('a:checking:-:')).toBeTruthy();
  await act(async () => {
    fail(new Error('unreachable'));
  });
  expect(await screen.findByText('a:unavailable:unavailable:')).toBeTruthy();
  expect(screen.getByText('b:available:ready:b conversation')).toBeTruthy();
  expect(apiCommandMock).toHaveBeenCalledTimes(3);
});

it('refreshes only the requested device and keeps its content until the result arrives', async () => {
  apiCommandMock.mockImplementation((_path, body) =>
    Promise.resolve(reply(body.devicesOnly ? [group('a'), group('b')] : [available(body.deviceId)]))
  );
  mount(0);
  await screen.findByText('a:available:ready:a conversation');
  await screen.findByText('b:available:ready:b conversation');
  apiCommandMock.mockClear();
  let finish!: (value: { groups: RemoteSessionGroup[] }) => void;
  apiCommandMock.mockImplementation(
    () =>
      new Promise((resolve) => {
        finish = resolve;
      })
  );
  fireEvent.click(screen.getByRole('button', { name: 'refresh a' }));
  expect(screen.getByText('a:available:ready:a conversation')).toBeTruthy();
  expect(apiCommandMock).toHaveBeenCalledTimes(1);
  expect(apiCommandMock.mock.calls[0]?.[1]).toEqual({ deviceId: 'a' });
  await act(async () => {
    finish(reply([{ ...group('a'), sessionsState: 'not-shared' }]));
  });
  expect(await screen.findByText('a:available:not-shared:')).toBeTruthy();
  expect(screen.getByText('b:available:ready:b conversation')).toBeTruthy();
});

it('does not resurrect a removed device from a late directory result', async () => {
  let finish!: (value: { groups: RemoteSessionGroup[] }) => void;
  let devices = [group('a'), group('b')];
  apiCommandMock.mockImplementation((_path, body) => {
    if (body.devicesOnly) return Promise.resolve(reply(devices));
    if (body.deviceId === 'a')
      return new Promise((resolve) => {
        finish = resolve;
      });
    return Promise.resolve(reply([available('b')]));
  });
  mount(0);
  await screen.findByText('b:available:ready:b conversation');
  devices = [group('b')];
  await act(async () => {
    await qc.refetchQueries({ predicate: (query) => query.queryKey[2] === 'devices' });
  });
  await waitFor(() => expect(screen.queryByText('a:checking:-:')).toBeNull());
  await act(async () => {
    finish(reply([available('a')]));
  });
  expect(screen.queryByText('a:available:ready:a conversation')).toBeNull();
});

it('loads an older cursor for the selected device and deduplicates its sessions', async () => {
  const first = { ...available('a'), nextCursor: 'after-a' };
  const duplicate = first.sessions[0]!;
  apiCommandMock.mockImplementation((_path, body) => {
    if (body.devicesOnly) return Promise.resolve(reply([group('a'), group('b')]));
    if (!body.cursor)
      return Promise.resolve(reply([body.deviceId === 'a' ? first : available('b')]));
    return Promise.resolve(
      reply([
        {
          ...available('a'),
          sessions: [duplicate, { ...duplicate, id: 'older', title: 'Earlier conversation' }]
        }
      ])
    );
  });
  mount(0, 'a');
  await screen.findByText('a:available:ready:a conversation');
  expect(apiCommandMock.mock.calls.some(([, body]) => body.cursor)).toBe(false);
  fireEvent.click(screen.getByRole('button', { name: 'More conversations' }));
  await screen.findByText('a:available:ready:a conversation,Earlier conversation');
  expect(apiCommandMock.mock.calls.find(([, body]) => body.cursor)?.[1]).toEqual({
    deviceId: 'a',
    cursor: 'after-a'
  });
  expect(screen.getByText('b:available:ready:b conversation')).toBeTruthy();
});

it('bounds concurrent device reads and cancels waiting work on unmount', async () => {
  const ids = ['a', 'b', 'c', 'd', 'e'];
  const finish = new Map<string, () => void>();
  apiCommandMock.mockImplementation((_path, body) => {
    if (body.devicesOnly) return Promise.resolve(reply(ids.map(group)));
    return new Promise((resolve) => {
      finish.set(body.deviceId, () => resolve(reply([available(body.deviceId)])));
    });
  });
  const view = mount(0);
  await waitFor(() => expect(finish.size).toBe(3));
  await act(async () => {
    finish.get('b')!();
  });
  await waitFor(() => expect(finish.has('d')).toBe(true));
  expect(screen.getByText('b:available:ready:b conversation')).toBeTruthy();
  view.unmount();
  await act(async () => {
    for (const resolve of finish.values()) resolve();
  });
  expect(finish.has('e')).toBe(false);
});

it('recovers a cold index and a device read after the native service becomes ready', async () => {
  const unavailable = new ApiError(503, 'Not ready', { code: 'mobile_native_runtime_not_ready' });
  apiCommandMock
    .mockRejectedValueOnce(unavailable)
    .mockResolvedValueOnce(reply([group('a')]))
    .mockRejectedValueOnce(unavailable)
    .mockResolvedValueOnce(reply([available('a')]));
  mount(0);
  await screen.findByText('a:available:ready:a conversation', {}, { timeout: 3000 });
  expect(apiCommandMock.mock.calls.map(([, body]) => body)).toEqual([
    { devicesOnly: true },
    { devicesOnly: true },
    { deviceId: 'a' },
    { deviceId: 'a' }
  ]);
});
it('keeps the last transiently failed refresh visible while revocation and cancellation fail immediately', async () => {
  apiCommandMock.mockImplementation((_path, body) =>
    Promise.resolve(reply(body.devicesOnly ? [group('a')] : [available('a')]))
  );
  mount(0);
  await screen.findByText('a:available:ready:a conversation');
  apiCommandMock.mockClear();
  apiCommandMock.mockRejectedValue(
    new ApiError(503, 'offline', { code: 'peer_service_unavailable' })
  );
  fireEvent.click(screen.getByRole('button', { name: 'refresh a' }));
  await screen.findByText('a:available:partial:a conversation', {}, { timeout: 3000 });
  expect(apiCommandMock).toHaveBeenCalledTimes(3);
  apiCommandMock.mockClear();
  apiCommandMock.mockRejectedValue(new ApiError(403, 'revoked', { code: 'peer_not_authorized' }));
  fireEvent.click(screen.getByRole('button', { name: 'refresh a' }));
  await screen.findByText('a:unavailable:unavailable:');
  expect(apiCommandMock).toHaveBeenCalledTimes(1);
  apiCommandMock.mockClear();
  apiCommandMock.mockRejectedValue(new DOMException('cancelled', 'AbortError'));
  await act(async () => {
    await qc.refetchQueries({ predicate: (q) => q.queryKey[2] === 'devices' });
  });
  expect(apiCommandMock).toHaveBeenCalledTimes(1);
  expect(await screen.findByText('failed')).toBeTruthy();
  expect(screen.queryByText(/a conversation/)).toBeNull();
});
