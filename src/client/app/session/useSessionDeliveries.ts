import { useQuery, useQueryClient } from '@tanstack/react-query';
import { useSessionApi } from './SessionAccess';
import { isTransientSessionReadError } from './sessionReadRecovery';

export const sessionDeliveriesKey = (scope: string, id: string | undefined) =>
  ['session-file-reader', scope, id] as const;

export function useSessionDeliveries(
  scope: string,
  id: string | undefined,
  enabled: boolean,
  poll = false
) {
  const api = useSessionApi();
  const client = useQueryClient();
  return useQuery({
    queryKey: sessionDeliveriesKey(scope, id),
    enabled: enabled && !!id,
    queryFn: async ({ signal, queryKey }) => {
      try {
        return await api.listSessionDeliveries(id!, signal);
      } catch (error) {
        // A later outage must not restore links invalidated by a definitive denial.
        if (!signal.aborted && !isTransientSessionReadError(error))
          client.setQueryData(queryKey, { links: [] });
        throw error;
      }
    },
    staleTime: 5_000,
    refetchInterval: enabled && poll ? 30_000 : false,
    gcTime: 0,
    retry: (attempt, error) => attempt < 2 && isTransientSessionReadError(error),
    retryDelay: (attempt) => 1_000 * 2 ** attempt
  });
}
