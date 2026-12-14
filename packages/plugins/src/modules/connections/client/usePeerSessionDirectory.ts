import { useEffect, useState } from 'react';
import { useInfiniteQuery, useQueries, useQuery, useQueryClient } from '@tanstack/react-query';
import type { PeerSessionDirectoryGroup } from '@keeco/contracts';
import { useAuth } from '@keeco/shared/auth';
import { authSubjectId } from '@keeco/shared/auth/subject';
import { apiCommand } from '@keeco/shared/api';
import { ApiError, apiProblemCode } from '@keeco/shared/api/errors';
import { adaptiveRefetchInterval } from '@keeco/shared/hooks/adaptiveRefetchInterval';
import { useHostFeature } from '@keeco/shared/host/useHostFeature';

export type RemoteSessionGroup = PeerSessionDirectoryGroup;
type Directory = { groups: RemoteSessionGroup[] };

const temporaryServiceCodes = new Set([
  'mobile_native_runtime_not_ready',
  'mobile_native_transport_failed',
  'peer_service_unavailable',
  'peer_sessions_unavailable',
  'peer_transport_unavailable',
  'peer_tls_connection_failed',
  'peer_relay_reconnecting'
]);
function temporaryDirectoryFailure(error: unknown) {
  if (!(error instanceof ApiError)) return false;
  const code = apiProblemCode(error);
  if (error.status === 503) return !code || temporaryServiceCodes.has(code);
  return [0, 408, 429, 502, 504].includes(error.status);
}
const retryDirectory = {
  retry: (attempt: number, error: unknown) => attempt < 2 && temporaryDirectoryFailure(error),
  retryDelay: (attempt: number) => (attempt === 0 ? 500 : 1000)
};
const directoryIndexRefetchInterval = adaptiveRefetchInterval<Directory>({
  activeMs: 15_000,
  maxMs: 60_000,
  backOffInitialError: true,
  shouldRetryError: temporaryDirectoryFailure
});
const selectedDeviceRefetchInterval = adaptiveRefetchInterval<Directory>({
  activeMs: 5_000,
  maxMs: 30_000,
  backOffInitialError: true,
  shouldRetryError: temporaryDirectoryFailure
});
const olderPagesRefetchInterval = adaptiveRefetchInterval<unknown>({
  activeMs: 15_000,
  maxMs: 60_000,
  backOffInitialError: true,
  shouldRetryError: temporaryDirectoryFailure
});
const backgroundDeviceRefetchInterval = adaptiveRefetchInterval<Directory>({
  activeMs: 15_000,
  maxMs: 120_000,
  backOffInitialError: true,
  shouldRetryError: temporaryDirectoryFailure
});

// Bound native bridge/network work while allowing independent devices to finish.
let activeReads = 0;
const waitingReads: Array<() => void> = [];
async function readDevice(body: object, signal: AbortSignal): Promise<Directory> {
  if (activeReads >= 3) {
    await new Promise<void>((resolve, reject) => {
      const start = () => {
        signal.removeEventListener('abort', cancel);
        resolve();
      };
      const cancel = () => {
        const index = waitingReads.indexOf(start);
        if (index >= 0) waitingReads.splice(index, 1);
        reject(signal.reason);
      };
      waitingReads.push(start);
      signal.addEventListener('abort', cancel, { once: true });
      if (signal.aborted) cancel();
    });
  } else activeReads++;
  try {
    signal.throwIfAborted();
    return await apiCommand<Directory>('/api/v1/connectors/devices/lan/sessions-list', body, {
      signal
    });
  } finally {
    const next = waitingReads.shift();
    if (next) next();
    else activeReads--;
  }
}

/** Enumerate local connection records first; each device refreshes independently. */
export function usePeerSessionDirectory(
  refresh = 0,
  selectedDeviceId?: string,
  selectedOnly = false
) {
  const { user, status } = useAuth();
  const client = useQueryClient();
  const supported = useHostFeature('lanSessions');
  const enabled =
    supported && status === 'authenticated' && (!selectedOnly || Boolean(selectedDeviceId));
  const identity = authSubjectId(user) ?? `${user?.tenantId}:${user?.id}`;
  const namespace = 'peer-session-navigation';
  const key = [namespace, identity];
  async function readFirstPage(queryKey: readonly unknown[], request: () => Promise<Directory>) {
    try {
      return await request();
    } catch (error) {
      // A later outage must never redisplay a directory whose authority was refused.
      if (error instanceof ApiError && [401, 403, 404, 410].includes(error.status))
        client.setQueryData<Directory>(queryKey, { groups: [] });
      throw error;
    }
  }
  const index = useQuery({
    queryKey: [...key, 'devices'],
    queryFn: ({ queryKey, signal }) =>
      readFirstPage(queryKey, () =>
        apiCommand<Directory>(
          '/api/v1/connectors/devices/lan/sessions-list',
          { devicesOnly: true },
          { signal }
        )
      ),
    staleTime: 15000,
    refetchInterval: directoryIndexRefetchInterval,
    ...retryDirectory,
    enabled
  });
  const directory =
    !index.isError || temporaryDirectoryFailure(index.error) ? index.data : undefined;
  const devices = (directory?.groups ?? []).filter(
    (device) => !selectedOnly || device.deviceId === selectedDeviceId
  );
  const reads = useQueries({
    queries: devices.map((device) => ({
      queryKey: [...key, 'device', device.deviceId, device.pairingId],
      queryFn: ({ queryKey, signal }: { queryKey: readonly unknown[]; signal: AbortSignal }) =>
        readFirstPage(queryKey, () => readDevice({ deviceId: device.deviceId }, signal)),
      staleTime: 15000,
      refetchInterval:
        device.deviceId === selectedDeviceId
          ? selectedDeviceRefetchInterval
          : backgroundDeviceRefetchInterval,
      ...retryDirectory,
      enabled
    }))
  });
  const selectedRead = reads[devices.findIndex((device) => device.deviceId === selectedDeviceId)];
  const firstPage = selectedRead?.isSuccess
    ? selectedRead.data.groups.find((group) => group.deviceId === selectedDeviceId)
    : undefined;
  const cursor = firstPage?.state === 'available' ? firstPage.nextCursor : undefined;
  const pageScope = JSON.stringify([identity, selectedDeviceId, firstPage?.pairingId, cursor]);
  const [expandedScope, setExpandedScope] = useState('');
  const older = useInfiniteQuery({
    queryKey: [...key, 'older', pageScope],
    initialPageParam: cursor,
    enabled: enabled && !!cursor && expandedScope === pageScope,
    queryFn: async ({ pageParam, signal }) => {
      const result = await readDevice({ deviceId: selectedDeviceId, cursor: pageParam }, signal);
      const group = result.groups.find((item) => item.deviceId === selectedDeviceId);
      if (group?.state !== 'available' || group.pairingId !== firstPage?.pairingId)
        throw new Error('peer_session_directory_changed');
      return group;
    },
    getNextPageParam: (group) => group.nextCursor,
    staleTime: 15000,
    refetchInterval: olderPagesRefetchInterval,
    ...retryDirectory
  });
  const loadOlder = () => {
    if (expandedScope !== pageScope) setExpandedScope(pageScope);
    else if (older.isError && !older.isFetchNextPageError) void older.refetch();
    else void older.fetchNextPage({ cancelRefetch: false });
  };
  const refetch = () => client.refetchQueries({ queryKey: key, type: 'active' });
  useEffect(() => {
    if (refresh && enabled)
      void client.refetchQueries({ queryKey: [namespace, identity], type: 'active' });
  }, [refresh, enabled, client, namespace, identity]);
  return {
    ...index,
    enabled,
    isFetching: index.isFetching || reads.some((read) => read.isFetching),
    refreshingDevices: new Set(
      devices.filter((_, i) => reads[i]?.isFetching).map((d) => d.deviceId)
    ),
    refetchDirectory: index.refetch,
    isDirectoryFetching: index.isFetching,
    loadOlder,
    hasOlder: Boolean(cursor && (older.hasNextPage || !older.data || older.isError)),
    loadingOlder: older.isFetching,
    olderFailed: older.isError,
    refetch,
    refreshDevice: (deviceId: string) =>
      reads[devices.findIndex((d) => d.deviceId === deviceId)]?.refetch(),
    data: directory
      ? {
          groups: devices.map((device, i): RemoteSessionGroup => {
            const read = reads[i]!;
            const group = read.data?.groups.find((item) => item.deviceId === device.deviceId);
            if (
              read.isError &&
              group?.state === 'available' &&
              group.sessions.length &&
              temporaryDirectoryFailure(read.error)
            )
              return { ...group, sessionsState: 'partial' };
            if (read.isError)
              return {
                ...device,
                state: 'unavailable',
                sessionsState: 'unavailable',
                sessions: []
              };
            if (!read.data) return { ...device, state: 'checking', sessions: [] };
            if (!group)
              return {
                ...device,
                state: 'blocked',
                sessionsState: 'unavailable',
                sessions: []
              };
            if (group !== firstPage || !cursor || older.isError || !older.data) return group;
            const sessions = new Map(group.sessions.map((session) => [session.id, session]));
            for (const page of older.data.pages)
              for (const session of page.sessions)
                if (!sessions.has(session.id)) sessions.set(session.id, session);
            return { ...group, sessions: [...sessions.values()] };
          })
        }
      : undefined
  };
}
