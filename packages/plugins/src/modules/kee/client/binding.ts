import { useQuery } from '@tanstack/react-query';
import { apiGet } from '@keeco/shared/api/client';
import type { KeeBinding } from './workspace';

export const bindingPath = '/api/v1/resident-agents/keeco.kee';

export function useKeeBinding(scope: unknown[], bindingKey: unknown[], enabled: boolean) {
  return useQuery({
    queryKey: bindingKey,
    queryFn: ({ signal }) => apiGet<KeeBinding>(bindingPath, { signal }),
    enabled,
    refetchInterval: 30_000,
    retry: false
  });
}
