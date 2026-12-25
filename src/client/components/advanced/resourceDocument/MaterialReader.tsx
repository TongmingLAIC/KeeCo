import type { ReactNode } from 'react';
import { useQuery } from '@tanstack/react-query';
import { useAuth } from '@keeco/shared/auth';
import { authSubjectId } from '@keeco/shared/auth/subject';
import { interfaceCopy } from '@keeco/shared/interfaceCopy';
import { isOutageError, useServiceUnavailable } from '@keeco/shared/api/serviceAvailability';
import { Button } from '@keeco/components/basic/Controls';
import { ContentState } from '@keeco/components/basic/ContentState';
import { StatusNotice } from '@keeco/components/basic/StatusNotice';

export function MaterialReader<T>({
  id,
  read,
  children,
  onBack
}: {
  id: string;
  read: (signal: AbortSignal) => Promise<T>;
  children: (data: T) => ReactNode;
  onBack: () => void;
}) {
  const { user } = useAuth();
  const query = useQuery({
    queryKey: ['material-reading', authSubjectId(user), user?.tenantId, id],
    retry: false,
    gcTime: 0,
    refetchOnMount: 'always',
    queryFn: ({ signal }) => read(signal)
  });
  const interrupted = useServiceUnavailable() && isOutageError(query.error);
  if (query.isSuccess) return children(query.data);
  return (
    <>
      <Button onClick={onBack}>{interfaceCopy('返回列表')}</Button>
      {query.isPending || interrupted ? (
        <ContentState busy title={interfaceCopy('正在读取资料…')} />
      ) : (
        <StatusNotice as="p" tone="error" role="alert">
          {query.error.message}{' '}
          <Button onClick={() => void query.refetch()}>{interfaceCopy('重新检查')}</Button>
        </StatusNotice>
      )}
    </>
  );
}
