import { useQuery } from '@tanstack/react-query';
import type { RunningAgentsSnapshot } from '@keeco/contracts';
import { apiGet } from '@keeco/shared/api';

export function useRunningAgents(identity: string, enabled: boolean) {
  return useQuery({
    queryKey: ['home-dashboard', identity, 'running'],
    queryFn: ({ signal }) => apiGet<RunningAgentsSnapshot>('/api/v1/running-agents', { signal }),
    enabled,
    retry: false,
    staleTime: 4_000,
    refetchOnWindowFocus: false,
    refetchOnReconnect: false
  });
}
