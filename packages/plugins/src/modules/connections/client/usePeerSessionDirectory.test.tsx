import { onlineManager, QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { MOBILE_NATIVE_BRIDGE_DEFAULT_DEADLINE_MS as deadline } from '@keeco/contracts/mobile-native-bridge';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { ApiError } from '@keeco/shared/api/errors';
import { AuthContext, type AuthContextValue } from '@keeco/shared/auth/AuthContext';
import { usePeerSessionDirectory, type RemoteSessionGroup } from './usePeerSessionDirectory';

const apiCommandMock = vi.hoisted(() => vi.fn());
vi.mock('@keeco/shared/api', () => ({ apiCommand: apiCommandMock }));
afterEach(() => {
  cleanup();
  qc.clear();
  vi.useRealTimers();
  onlineManager.setOnline(true);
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
  const query = usePeerSessionDirectory(refresh, selectedDeviceId);
  return (
    <>
      <output>{query.isPending ? 'pending' : query.isError ? 'failed' : 'ready'}</output>
      <button onClick={() => void query.refetchDirectory()}>refresh directory</button>
      {query.data?.groups.map((device) => (
        <div
          key={device.deviceId}
          data-stale={device.refreshFailed}
          data-create={device.canCreateSession}
        >
          <output>{`${device.deviceId}:${device.state}:${device.sessionsState ?? '-'}:${device.sessions.map((s) => s.title).join(',')}`}</output>
          <button onClick={() => void query.refreshDevice(device.deviceId)}>
            refresh {device.deviceId}
          </button>
        </div>
      ))}
      {query.hasOlder && (
        <button onClick={query.loadOlder} data-failed={query.olderFailed}>
          More conversations
        </button>
      )}
    </>
  );
}

let qc: QueryClient;
beforeEach(() => {
  qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  apiCommandMock.mockReset();
});
function mount(refresh: number, selectedDeviceId?: string) {
  return render(<Probe refresh={refresh} selectedDeviceId={selectedDeviceId} />, {
    wrapper: ({ children }) => (
      <QueryClientProvider client={qc}>
        <AuthContext.Provider value={authValue}>{children}</AuthContext.Provider>
      </QueryClientProvider>
    )
  });
}

function reply(devices: RemoteSessionGroup[]) {
  return { groups: devices };
}
it.each([401, 403, 404, 410])(
  'stops polling refused device access (%s) until manual refresh',
  async (status) => {
    vi.useFakeTimers();
    apiCommandMock.mockRejectedValue(new ApiError(status, 'refused', {}));
    mount(0);
    await act(() => vi.advanceTimersByTimeAsync(46_000));
    expect(apiCommandMock).toHaveBeenCalledTimes(1);
    apiCommandMock.mockResolvedValue(reply([]));
    fireEvent.click(screen.getByRole('button', { name: 'refresh directory' }));
    await act(() => vi.advanceTimersByTimeAsync(25));
    expect(apiCommandMock).toHaveBeenCalledTimes(2);
    expect(screen.getByText('ready')).toBeTruthy();
  }
);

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

it('requires a fresh expansion after switching devices even when the cursor is unchanged', async () => {
  let older = 'old';
  apiCommandMock.mockImplementation(async (_path, body) => {
    if (body.devicesOnly) return reply([group('a'), group('b')]);
    if (body.cursor) return reply([{ ...available('a'), sessions: available(older).sessions }]);
    return reply([{ ...available(body.deviceId), nextCursor: 'same' }]);
  });
  const view = mount(0, 'a');
  fireEvent.click(await screen.findByText('More conversations'));
  await screen.findByText(/a conversation,old conversation/);
  older = 'new';
  view.rerender(<Probe selectedDeviceId="b" />);
  view.rerender(<Probe selectedDeviceId="a" />);
  expect(screen.queryByText(/old conversation/)).toBeNull();
  expect(apiCommandMock.mock.calls.filter(([, body]) => body.cursor)).toHaveLength(1);
  fireEvent.click(screen.getByText('More conversations'));
  await screen.findByText(/a conversation,new conversation/);
});

it('discards earlier pages and a late append when the project changes at the same cursor', async () => {
  let project = { id: 'original', name: 'Original' };
  let finish!: () => void;
  apiCommandMock.mockImplementation(async (_path, body) => {
    if (body.devicesOnly) return reply([group('a')]);
    const first = available('a');
    first.sessions[0]!.project = project;
    if (!body.cursor) return reply([{ ...first, nextCursor: 'same' }]);
    if (body.cursor === 'next')
      await new Promise<void>((resolve) => {
        finish = resolve;
      });
    return reply([{ ...first, sessions: available(body.cursor).sessions, nextCursor: 'next' }]);
  });
  mount(0, 'a');
  const more = await screen.findByText('More conversations');
  fireEvent.click(more);
  await screen.findByText(/a conversation,same conversation/);
  fireEvent.click(more);
  await waitFor(() => expect(finish).toBeTypeOf('function'));
  project = { id: 'moved', name: 'Moved' };
  await act(async () => {
    await qc.refetchQueries({ predicate: (query) => query.queryKey[2] === 'device' });
  });
  await screen.findByText('a:available:ready:a conversation');
  await act(async () => finish());
  expect(screen.getByText('a:available:ready:a conversation')).toBeTruthy();
  expect(screen.getByText('More conversations')).toBeTruthy();
});

it('refreshes expanded sessions across consumers and stops at a repeated cursor', async () => {
  let older = 'old';
  apiCommandMock.mockImplementation(async (_path, body) => {
    if (body.devicesOnly) return reply([group('a')]);
    const page = available('a');
    if (body.cursor) page.sessions = available(older).sessions;
    return reply([{ ...page, nextCursor: 'same' }]);
  });
  mount(0, 'a');
  fireEvent.click(await screen.findByText('More conversations'));
  await screen.findByText(/a conversation,old conversation/);
  mount(0);
  older = 'new';
  fireEvent.click(screen.getAllByText('refresh a')[1]!);
  await screen.findByText(/a conversation,new conversation/);
  expect(screen.queryByText(/old conversation/)).toBeNull();
  expect(screen.queryByText('More conversations')).toBeNull();
  expect(apiCommandMock.mock.calls.filter(([, body]) => body.cursor)).toHaveLength(2);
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

async function advance(ms: number) {
  await act(async () => {
    await vi.advanceTimersByTimeAsync(ms);
  });
}

it('bounds an offline directory read and permits an explicit retry without Internet access', async () => {
  vi.useFakeTimers();
  onlineManager.setOnline(false);
  apiCommandMock.mockImplementationOnce(() => new Promise(() => {})).mockResolvedValue(reply([]));
  mount(0);
  expect(apiCommandMock).toHaveBeenCalledTimes(1);
  await advance(deadline * 3);
  expect(screen.getByText('failed')).toBeTruthy();
  expect(apiCommandMock.mock.calls[0]![2].signal.aborted).toBe(true);
  expect(apiCommandMock).toHaveBeenCalledTimes(1);
  fireEvent.click(screen.getByRole('button', { name: 'refresh directory' }));
  await advance(5);
  expect(screen.getByText('ready')).toBeTruthy();
  expect(apiCommandMock).toHaveBeenCalledTimes(2);
});

it('includes the device queue in the deadline and releases slots when a transport ignores abort', async () => {
  vi.useFakeTimers();
  let release!: () => void;
  const calls: string[] = [];
  let recovered = false;
  apiCommandMock.mockImplementation((_path, body) => {
    if (body.devicesOnly) return Promise.resolve(reply(['a', 'b', 'c', 'd'].map(group)));
    calls.push(body.deviceId);
    if (recovered) return Promise.resolve(reply([available(body.deviceId)]));
    return new Promise((resolve) => {
      if (body.deviceId === 'b') release = () => resolve(reply([available('b')]));
    });
  });
  mount(0, 'd');
  await advance(5);
  expect(calls).toEqual(['a', 'b', 'c']);
  await advance(deadline / 2);
  release();
  await advance(5);
  expect(calls).toEqual(['a', 'b', 'c', 'd']);
  await advance(deadline / 2 + 10);
  expect(screen.getByText('d:unavailable:unavailable:')).toBeTruthy();
  await advance(deadline);
  expect(calls.filter((id) => id === 'd')).toHaveLength(1);
  recovered = true;
  fireEvent.click(screen.getByRole('button', { name: 'refresh d' }));
  await advance(5);
  expect(screen.getByText('d:available:ready:d conversation')).toBeTruthy();
});

it('keeps older page retries explicit without discarding the authorized first page', async () => {
  vi.useFakeTimers();
  const first = { ...available('a'), nextCursor: 'after-a' };
  let pageReads = 0;
  apiCommandMock.mockImplementation((_path, body) => {
    if (body.devicesOnly) return Promise.resolve(reply([group('a')]));
    if (!body.cursor) return Promise.resolve(reply([first]));
    if (++pageReads === 1) return Promise.reject(new ApiError(504, 'timeout'));
    return Promise.resolve(reply([{ ...available('a'), sessions: available('old').sessions }]));
  });
  mount(0, 'a');
  await advance(5);
  await advance(5);
  fireEvent.click(screen.getByRole('button', { name: 'More conversations' }));
  await advance(deadline * 2);
  expect(pageReads).toBe(1);
  expect(screen.getByText('a:available:ready:a conversation')).toBeTruthy();
  fireEvent.click(screen.getByRole('button', { name: 'More conversations' }));
  await advance(5);
  expect(screen.getByText('a:available:ready:a conversation,old conversation')).toBeTruthy();
});

it('retains earlier pages on an append timeout but drops them after an access refusal', async () => {
  const first = { ...available('a'), nextCursor: 'page-2' };
  const second = { ...available('a'), sessions: available('old').sessions, nextCursor: 'page-3' };
  let status = 504;
  apiCommandMock.mockImplementation((_path, body) => {
    if (body.devicesOnly) return Promise.resolve(reply([group('a')]));
    if (!body.cursor) return Promise.resolve(reply([first]));
    if (body.cursor === 'page-2') return Promise.resolve(reply([second]));
    return Promise.reject(new ApiError(status, 'read failed'));
  });
  mount(0, 'a');
  const more = await screen.findByRole('button', { name: 'More conversations' });
  fireEvent.click(more);
  const both = 'a:available:ready:a conversation,old conversation';
  await screen.findByText(both);
  fireEvent.click(more);
  await waitFor(() => expect(more.dataset.failed).toBe('true'));
  expect(screen.getByText(both)).toBeTruthy();
  status = 403;
  fireEvent.click(more);
  await waitFor(() => expect(screen.queryByText(both)).toBeNull());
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
    Promise.resolve(
      reply(body.devicesOnly ? [group('a')] : [{ ...available('a'), canCreateSession: true }])
    )
  );
  mount(0);
  await screen.findByText('a:available:ready:a conversation');
  apiCommandMock.mockClear();
  apiCommandMock.mockRejectedValue(
    new ApiError(503, 'offline', { code: 'peer_service_unavailable' })
  );
  fireEvent.click(screen.getByRole('button', { name: 'refresh a' }));
  const retained = await screen.findByText(
    'a:available:partial:a conversation',
    {},
    { timeout: 3000 }
  );
  expect(retained.parentElement?.dataset).toMatchObject({ stale: 'true', create: 'false' });
  expect(apiCommandMock).toHaveBeenCalledTimes(3);
  apiCommandMock.mockClear();
  apiCommandMock.mockRejectedValue(new ApiError(403, 'revoked', { code: 'peer_not_authorized' }));
  fireEvent.click(screen.getByRole('button', { name: 'refresh a' }));
  await screen.findByText('a:blocked:unavailable:');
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
