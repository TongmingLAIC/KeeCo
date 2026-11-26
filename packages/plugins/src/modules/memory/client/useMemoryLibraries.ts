import { useQuery } from '@tanstack/react-query';
import { apiGet } from '@keeco/shared/api/client';
import { useAuth } from '@keeco/shared/auth';
import { authSubjectId } from '@keeco/shared/auth/subject';
import { linkeeMemConnection, type MemoryLibraryRegistration } from '../public';

export function useMemoryLibraries(enabled = true) {
  const { user } = useAuth();
  const owner = authSubjectId(user);
  const queryKey = ['custom-mcp-connectors', linkeeMemConnection.serverName, user?.tenantId, owner];
  const libraries = useQuery({
    queryKey,
    queryFn: ({ signal }) =>
      apiGet<{ connections: MemoryLibraryRegistration[]; hostedStarting?: boolean }>(
        '/api/v1/standard-plugins/mcp-registrations',
        { signal, query: { integration: linkeeMemConnection.serverName } }
      ),
    enabled: enabled && !!owner,
    staleTime: 0,
    refetchInterval: (q) =>
      q.state.status !== 'error' &&
      (q.state.data?.hostedStarting ||
        q.state.data?.connections?.some((row) => ['activating', 'releasing'].includes(row.status)))
        ? 2000
        : false,
    refetchOnWindowFocus: 'always',
    retry: false
  });
  return { libraries, queryKey };
}
