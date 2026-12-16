import { authSubjectId } from '@keeco/shared/auth/subject';
import { useCallback, useState, type ReactNode } from 'react';
import { useQuery } from '@tanstack/react-query';
import type { SessionCommandDefinition } from '@keeco/contracts';
import { apiGet } from '@keeco/shared/api';
import { queryKeys } from '../../shared/hooks/queryKeys';
import { useAuth } from '@keeco/shared/auth';
import { ComposerCommandCatalog } from '@keeco/components/advanced/ComposerCommandCatalog';

export default function SessionCommandCatalog({ children }: { children: ReactNode }) {
  const { user, status } = useAuth();
  const [consumers, setConsumers] = useState(0);
  const request = useCallback(() => {
    setConsumers((count) => count + 1);
    return () => setConsumers((count) => count - 1);
  }, []);
  const query = useQuery({
    queryKey: [
      ...queryKeys.sessionPluginCatalog.current,
      'commands',
      authSubjectId(user) ?? user?.id
    ],
    queryFn: ({ signal }) =>
      apiGet<{ commands: SessionCommandDefinition[]; reservedCommands: string[] }>(
        '/api/v1/session-commands/standard',
        {
          signal
        }
      ),
    enabled:
      consumers > 0 &&
      status === 'authenticated' &&
      Boolean(user) &&
      !user?.unavailableFeatures?.includes('sessionPluginCommands'),
    staleTime: 30_000,
    refetchOnWindowFocus: true,
    retry: false
  });
  return (
    <ComposerCommandCatalog
      request={request}
      commands={status === 'authenticated' && !query.isError ? (query.data?.commands ?? []) : []}
      reservedCommands={query.data?.reservedCommands ?? []}
    >
      {children}
    </ComposerCommandCatalog>
  );
}
