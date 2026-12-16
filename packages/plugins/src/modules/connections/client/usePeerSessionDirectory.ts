import { useEffect, useState } from 'react';
import { useInfiniteQuery, useQueries, useQuery, useQueryClient } from '@tanstack/react-query';
import type { PeerSessionDirectoryGroup } from '@keeco/contracts';
import { MOBILE_NATIVE_BRIDGE_DEFAULT_DEADLINE_MS } from '@keeco/contracts/mobile-native-bridge';
import { useAuth } from '@keeco/shared/auth';
import { authSubjectId } from '@keeco/shared/auth/subject';
import { apiCommand } from '@keeco/shared/api';
import { ApiError, apiProblemCode } from '@keeco/shared/api/errors';
import { withRequestDeadline } from '@keeco/shared/api/requestDeadline';
import { useHostFeature } from '@keeco/shared/host/useHostFeature';

export type RemoteSessionGroup = PeerSessionDirectoryGroup & { refreshFailed?: boolean };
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
function directoryTimeout(error: unknown) {
  return (
    (error instanceof DOMException && error.name === 'TimeoutError') ||
    (error instanceof ApiError && (error.status === 408 || error.status === 504))
  );
}
function authorityRefused(error: unknown) {
  return error instanceof ApiError && [401, 403, 404, 410].includes(error.status);
}
function temporaryDirectoryFailure(error: unknown) {
  if (directoryTimeout(error)) return true;
  if (!(error instanceof ApiError)) return false;
  const code = apiProblemCode(error);
  if (error.status === 503) return !code || temporaryServiceCodes.has(code);
  return [0, 429, 502].includes(error.status);
}
const retryDirectory = {
  // A LAN peer may be reachable while the web view reports no Internet connection.
  networkMode: 'always' as const,
  refetchOnWindowFocus: ({ state }: { state: { error: unknown } }) =>
    !authorityRefused(state.error),
  refetchOnReconnect: ({ state }: { state: { error: unknown } }) => !authorityRefused(state.error),
  retry: (attempt: number, error: unknown) =>
    attempt < 2 && !directoryTimeout(error) && temporaryDirectoryFailure(error),
  retryDelay: (attempt: number) => (attempt === 0 ? 500 : 1000)
};
const pollDirectory =
  (interval: number) =>
  ({ state }: { state: { error: unknown } }) =>
    directoryTimeout(state.error) || authorityRefused(state.error) ? false : interval;

// Bound native bridge/network work while allowing independent devices to finish.
let activeReads = 0;
const waitingReads: Array<() => void> = [];
function waitForDeviceRead(signal: AbortSignal) {
  return new Promise<void>((resolve, reject) => {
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
}

async function readDirectory(body: object, signal: AbortSignal): Promise<Directory> {
  let acquired = false;
  try {
    return await withRequestDeadline(
      signal,
      MOBILE_NATIVE_BRIDGE_DEFAULT_DEADLINE_MS,
      async (bounded) => {
        if (!('devicesOnly' in body)) {
          if (activeReads >= 3) await waitForDeviceRead(bounded);
          else activeReads++;
          acquired = true;
        }
        bounded.throwIfAborted();
        return apiCommand<Directory>('/api/v1/connectors/devices/lan/sessions-list', body, {
          signal: bounded
        });
      }
    );
  } finally {
    if (acquired) {
      const next = waitingReads.shift();
      if (next) next();
      else activeReads--;
    }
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
  const available = supported && status === 'authenticated';
  const enabled = available && (!selectedOnly || Boolean(selectedDeviceId));
  const identity = authSubjectId(user) ?? `${user?.tenantId}:${user?.id}`;
  const namespace = 'peer-session-navigation';
  const key = [namespace, identity];
  async function readFirstPage(queryKey: readonly unknown[], request: () => Promise<Directory>) {
    try {
      return await request();
    } catch (error) {
      // A later outage must never redisplay a directory whose authority was refused.
      if (authorityRefused(error)) client.setQueryData<Directory>(queryKey, { groups: [] });
      throw error;
    }
  }
  const index = useQuery({
    queryKey: [...key, 'devices'],
    queryFn: ({ queryKey, signal }) =>
      readFirstPage(queryKey, () => readDirectory({ devicesOnly: true }, signal)),
    staleTime: 15000,
    refetchInterval: pollDirectory(15000),
    ...retryDirectory,
    enabled
  });
  const directory =
    enabled && (!index.isError || temporaryDirectoryFailure(index.error)) ? index.data : undefined;
  const devices = (directory?.groups ?? []).filter(
    (device) => !selectedOnly || device.deviceId === selectedDeviceId
  );
  const reads = useQueries({
    queries: devices.map((device) => ({
      queryKey: [...key, 'device', device.deviceId, device.pairingId],
      queryFn: ({ queryKey, signal }: { queryKey: readonly unknown[]; signal: AbortSignal }) =>
        readFirstPage(queryKey, () => readDirectory({ deviceId: device.deviceId }, signal)),
      staleTime: 15000,
      refetchInterval: pollDirectory(device.deviceId === selectedDeviceId ? 5000 : 15000),
      ...retryDirectory,
      enabled
    }))
  });
  const selectedIndex = devices.findIndex((device) => device.deviceId === selectedDeviceId);
  const selectedRead = reads[selectedIndex];
  const firstPage = selectedRead?.isSuccess
    ? selectedRead.data.groups.find((group) => group.deviceId === selectedDeviceId)
    : undefined;
  const cursor =
    firstPage?.state === 'available' && firstPage.sessionsState !== 'unavailable'
      ? firstPage.nextCursor
      : undefined;
  const olderKey = [
    ...key,
    'older',
    selectedDeviceId,
    devices[selectedIndex]?.pairingId,
    firstPage?.pairingId,
    cursor
  ];
  // A cursor only describes ordering. Project moves and grant changes can leave it unchanged.
  const pageScope =
    cursor &&
    JSON.stringify([
      olderKey,
      firstPage?.sessionsState,
      firstPage?.projects,
      firstPage?.sessions.map(
        ({
          id,
          pairingId,
          grantId,
          actions,
          project,
          scheduledTaskId,
          scheduledTaskName,
          scheduledAt
        }) => [
          scheduledTaskId,
          scheduledTaskName,
          scheduledAt,
          id,
          pairingId,
          grantId,
          actions,
          project?.id,
          project?.name
        ]
      )
    ]);
  const [expandedScope, setExpandedScope] = useState<string>();
  const expanded = !!pageScope && expandedScope === pageScope;
  useEffect(() => {
    if (!expanded) setExpandedScope(undefined);
  }, [expanded]);
  const older = useInfiniteQuery({
    queryKey: expanded ? olderKey : [...key, 'collapsed'],
    initialPageParam: cursor,
    enabled: expanded,
    gcTime: 0,
    queryFn: async ({ pageParam, signal, queryKey }) => {
      try {
        const result = await readDirectory(
          { deviceId: selectedDeviceId, cursor: pageParam },
          signal
        );
        const group = result.groups.find((item) => item.deviceId === selectedDeviceId);
        if (
          group?.state !== 'available' ||
          group.sessionsState === 'unavailable' ||
          group.pairingId !== firstPage?.pairingId
        )
          throw new Error('peer_session_directory_changed');
        return group;
      } catch (error) {
        // A later timeout must not revive pages invalidated by a refused or changed grant.
        if (!signal.aborted && !temporaryDirectoryFailure(error))
          client.setQueryData(queryKey, { pages: [], pageParams: [] });
        throw error;
      }
    },
    getNextPageParam: (group, _pages, _previous, cursors) =>
      group.nextCursor && !cursors.includes(group.nextCursor) ? group.nextCursor : undefined,
    staleTime: 15000,
    refetchInterval: pollDirectory(15000),
    ...retryDirectory
  });
  const loadOlder = () => {
    if (!pageScope) return;
    if (!expanded) {
      client.removeQueries({ queryKey: olderKey, type: 'inactive', exact: true });
      setExpandedScope(pageScope);
    } else if (older.isError && !older.isFetchNextPageError) void older.refetch();
    else void older.fetchNextPage({ cancelRefetch: false });
  };
  const refetch = () => client.refetchQueries({ queryKey: key, type: 'active' });
  useEffect(() => {
    if (refresh && enabled)
      void client.refetchQueries({ queryKey: [namespace, identity], type: 'active' });
  }, [refresh, enabled, client, namespace, identity]);
  return {
    ...index,
    available,
    enabled,
    isFetching: index.isFetching || reads.some((read) => read.isFetching),
    refreshingDevices: new Set(
      devices.filter((_, i) => reads[i]?.isFetching).map((d) => d.deviceId)
    ),
    refetchDirectory: index.refetch,
    isDirectoryFetching: index.isFetching,
    loadOlder,
    hasOlder: Boolean(cursor && (!expanded || older.hasNextPage || !older.data || older.isError)),
    loadingOlder: older.isFetching,
    olderFailed: older.isError,
    refetch,
    refreshDevice: (deviceId: string) => {
      void client.resetQueries({ queryKey: [...key, 'older', deviceId] });
      return reads[devices.findIndex((d) => d.deviceId === deviceId)]?.refetch();
    },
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
              return {
                ...group,
                sessionsState: 'partial',
                canCreateSession: false,
                refreshFailed: true
              };
            if (read.isError)
              return {
                ...device,
                state: authorityRefused(read.error) ? 'blocked' : 'unavailable',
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
            if (group !== firstPage || !expanded || !older.data) return group;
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
