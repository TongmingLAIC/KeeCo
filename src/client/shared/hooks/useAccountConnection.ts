import { useQuery } from '@tanstack/react-query';
import { apiRequest } from '../api/client';

export const accountConnectionQueryKey = ['account-connection'];
export interface AccountConnectionView {
  mode: 'local' | 'cloud';
  instanceId?: string;
  connections: {
    id: string;
    accountId: string;
    deviceId: string | null;
    name?: string;
    baseUrl: string;
    instanceId?: string;
    state: string;
    availability: string;
    enterprises?: { id: string; name: string }[];
  }[];
}
export function useAccountConnection({ enabled = true }: { enabled?: boolean } = {}) {
  return useQuery({
    queryKey: accountConnectionQueryKey,
    enabled,
    queryFn: () => apiRequest<AccountConnectionView>('/api/v1/account/connection'),
    retry: false,
    refetchInterval: ({ state }) =>
      !state.error && state.data?.connections.length ? 15_000 : false,
    refetchOnWindowFocus: ({ state }) => !state.error,
    refetchOnReconnect: ({ state }) => !state.error
  });
}
