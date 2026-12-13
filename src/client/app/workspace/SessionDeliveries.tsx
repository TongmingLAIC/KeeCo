import { ContentState } from '@keeco/components/basic/ContentState';
import { StatusNotice } from '@keeco/components/basic/StatusNotice';
import { useState } from 'react';
import { useInfiniteQuery, useQuery } from '@tanstack/react-query';
import type { SessionResourceLink } from '@keeco/contracts';
import { Button } from '@keeco/components/basic';
import { useAuth } from '@keeco/shared/auth';
import { authSubjectId } from '@keeco/shared/auth/subject';
import { useHostFeature } from '@keeco/shared/host/useHostFeature';
import { apiGet } from '@keeco/shared/api/client';
import { interfaceCopy } from '@keeco/shared/interfaceCopy';
import { ArtifactPreview } from '../session/ArtifactPreview';
import {
  describeSessionResource,
  listSessions,
  type SessionResourceDescription
} from '../session/sessionApi';
import { MaterialDetailHeader } from './MaterialsCatalog';
import { compareRevisions, sessionFileKey } from './materialFiles';

export type Result = Pick<
  SessionResourceLink,
  'resourceId' | 'versionRef' | 'sessionId' | 'linkedAt'
> & {
  id: string;
  source: string;
  name: string;
  description?: SessionResourceDescription;
};

export async function resultPage(cursor: string | undefined, signal: AbortSignal) {
  const page = await listSessions({ limit: 8, cursor });
  const groups = await Promise.allSettled(
    page.sessions.map(async (session) => {
      const { links } = await apiGet<{ links: SessionResourceLink[] }>(
        '/api/v1/sessions/' + encodeURIComponent(session.id) + '/resource-links',
        { query: { relation: 'artifact_delivery', activeOnly: 'true' }, signal }
      );
      const byFile = new Map<string, SessionResourceLink[]>();
      for (const link of links) {
        const key = sessionFileKey(link.resourceId);
        const versions = byFile.get(key);
        if (versions) versions.push(link);
        else byFile.set(key, [link]);
      }
      const rows: Result[] = [];
      for (const [id, versions] of byFile) {
        versions.sort((a, b) => compareRevisions(a, b) || b.linkedAt.localeCompare(a.linkedAt));
        let link = versions[0]!;
        let description: SessionResourceDescription | undefined;
        const tried = new Set<string>();
        for (const candidate of versions) {
          const reference = JSON.stringify([candidate.resourceId, candidate.versionRef]);
          if (tried.has(reference)) continue;
          tried.add(reference);
          signal.throwIfAborted();
          try {
            description = await describeSessionResource(
              session.id,
              candidate.resourceId,
              candidate.versionRef
            );
            link = candidate;
            break;
          } catch (error) {
            if (!(
              error &&
              typeof error === 'object' &&
              'status' in error &&
              [403, 404].includes(Number(error.status))
            ))
              throw error;
          }
        }
        rows.push({
          ...link,
          id,
          source: session.title,
          name: description?.name || interfaceCopy(description ? '未命名成果' : '不可读取的成果'),
          description
        });
      }
      return rows;
    })
  );
  signal.throwIfAborted();
  const results = groups.flatMap((group) => (group.status === 'fulfilled' ? group.value : []));
  return {
    results,
    partial: groups.some((group) => group.status === 'rejected'),
    nextCursor: page.nextCursor
  };
}

export function resultListing(result: Result) {
  return {
    ...result,
    date: result.linkedAt,
    access: result.description ? undefined : ('unavailable' as const)
  };
}

export function ResultPreview({ row, onBack }: { row: Result; onBack: () => void }) {
  const [attempt, setAttempt] = useState(0);
  const { user } = useAuth();
  const result = useQuery({
    queryKey: [
      'result-preview',
      authSubjectId(user),
      user?.tenantId,
      row.sessionId,
      row.resourceId,
      row.versionRef
    ],
    queryFn: () => describeSessionResource(row.sessionId, row.resourceId, row.versionRef),
    staleTime: 0,
    gcTime: 0,
    retry: false,
    refetchOnMount: 'always'
  });
  const failed = !result.isFetching && (result.error || !result.data);
  return (
    <>
      <MaterialDetailHeader
        title={result.data?.name || row.name}
        backLabel={interfaceCopy('返回产物')}
        onBack={onBack}
        meta={row.source}
        actions={
          result.data && (
            <Button
              onClick={() => {
                setAttempt((n) => n + 1);
                void result.refetch();
              }}
            >
              {interfaceCopy('重新加载预览')}
            </Button>
          )
        }
      />
      {result.isPending ? (
        <ContentState busy title={interfaceCopy('正在读取文件…')} />
      ) : failed ? (
        <StatusNotice as="p" tone="error" role="alert">
          {result.error?.message || interfaceCopy('无法读取会话产物')}{' '}
          <Button onClick={() => void result.refetch()}>{interfaceCopy('重新检查')}</Button>
        </StatusNotice>
      ) : (
        result.data && (
          <ArtifactPreview
            key={attempt}
            sessionId={row.sessionId}
            resourceId={row.resourceId}
            versionRef={row.versionRef}
            description={result.data}
            mode="preview"
            onClose={onBack}
          />
        )
      )}
    </>
  );
}

export function useSessionDeliveries(enabled: boolean) {
  const { user } = useAuth();
  const supported = useHostFeature('sessionResourceDeliveries');
  return useInfiniteQuery({
    queryKey: ['material-deliveries', authSubjectId(user), user?.tenantId],
    enabled: enabled && supported,
    initialPageParam: undefined as string | undefined,
    queryFn: ({ pageParam, signal }) => resultPage(pageParam, signal),
    getNextPageParam: (page) => page.nextCursor,
    retry: false
  });
}
