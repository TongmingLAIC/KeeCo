import { useEffect } from 'react';
import { useQueries, useQuery, useQueryClient } from '@tanstack/react-query';
import type { PeerSessionDirectoryGroup } from '@keeco/contracts';
import { useAuth } from '@keeco/shared/auth';
import { authSubjectId } from '@keeco/shared/auth/subject';
import { apiCommand } from '@keeco/shared/api';
import { useHostFeature } from '@keeco/shared/host/useHostFeature';

export type RemoteSessionGroup = PeerSessionDirectoryGroup;
type Directory = { groups: RemoteSessionGroup[] };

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
export function usePeerSessionDirectory(refresh = 0, kee = false) {
  const { user, status } = useAuth();
  const client = useQueryClient();
  const supported = useHostFeature('lanSessions');
  const enabled = supported && status === 'authenticated';
  const identity = authSubjectId(user) ?? `${user?.tenantId}:${user?.id}`;
  const namespace = kee ? 'kee-remote-sessions' : 'peer-session-navigation';
  const key = [namespace, identity];
  const index = useQuery({
    queryKey: [...key, 'devices'],
    queryFn: ({ signal }) =>
      apiCommand<Directory>(
        '/api/v1/connectors/devices/lan/sessions-list',
        { devicesOnly: true, ...(kee ? { kee: true } : {}) },
        { signal }
      ),
    staleTime: 15000,
    refetchInterval: 15000,
    retry: false,
    enabled
  });
  const devices = index.data?.groups ?? [];
  const reads = useQueries({
    queries: devices.map((device) => ({
      queryKey: [...key, 'device', device.deviceId],
      queryFn: ({ signal }: { signal: AbortSignal }) =>
        readDevice({ deviceId: device.deviceId, ...(kee ? { kee: true } : {}) }, signal),
      staleTime: 15000,
      refetchInterval: 15000,
      retry: false,
      enabled
    }))
  });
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
    refetch,
    refreshDevice: (deviceId: string) =>
      reads[devices.findIndex((d) => d.deviceId === deviceId)]?.refetch(),
    data: index.data
      ? {
          groups: devices.map((device, i): RemoteSessionGroup => {
            const read = reads[i]!;
            if (read.isError)
              return {
                ...device,
                state: 'unavailable',
                sessionsState: 'unavailable',
                sessions: []
              };
            if (!read.data) return { ...device, state: 'checking', sessions: [] };
            return (
              read.data.groups.find((group) => group.deviceId === device.deviceId) ?? {
                ...device,
                state: 'blocked',
                sessionsState: 'unavailable',
                sessions: []
              }
            );
          })
        }
      : undefined
  };
}
