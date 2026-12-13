import { useQuery } from '@tanstack/react-query';
import { useAuth } from '../auth';
import { authSubjectId } from '../auth/subject';
import { useHostFeature } from '../host/useHostFeature';
import { apiGet } from './client';
import { protocolAgentSummarySchema } from '@keeco/contracts';

export const protocolAgentsPath = '/api/v1/protocol-agents';
export function useProtocolAgents(enabled: boolean, refetchInterval?: number) {
  const { user } = useAuth();
  const supported = useHostFeature('externalAgents');
  const key = ['protocol-agents', authSubjectId(user), user?.tenantId] as const;
  const query = useQuery({
    queryKey: key,
    enabled: enabled && !!user && supported,
    retry: false,
    ...(refetchInterval ? { refetchInterval } : {}),
    queryFn: async ({ signal }) =>
      protocolAgentSummarySchema.array().parse(await apiGet(protocolAgentsPath, { signal }))
  });
  return { key, query, supported };
}
