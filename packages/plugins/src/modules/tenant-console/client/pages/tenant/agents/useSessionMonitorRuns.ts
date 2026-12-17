import { useInfiniteQuery } from '@tanstack/react-query';
import { apiGet } from '@keeco/shared/api';

export interface SessionMonitorRun {
  id: string;
  sessionId: string;
  title: string;
  status: string;
  createdAt: string;
  updatedAt: string;
  runtimeRevisionId: string | null;
  failureCode: string | null;
  awaitsAnswer: boolean;
  awaitsApproval: boolean;
  ownerName?: string | null;
  ownerEmail?: string | null;
  sessionRound?: number | null;
}

type Cursor = { before: string; beforeId: string };

export function useSessionMonitorRuns(tid: string, poll = true) {
  const result = useInfiniteQuery({
    queryKey: ['enterprise-session-runs', tid],
    queryFn: ({ pageParam, signal }) =>
      apiGet<{ items: SessionMonitorRun[]; next: Cursor | null }>(
        '/api/v1/observability/sessions/run-history',
        { query: { tenantId: tid, ...pageParam }, signal }
      ),
    initialPageParam: undefined as Cursor | undefined,
    getNextPageParam: (page) => page.next ?? undefined,
    retry: false,
    gcTime: 0,
    refetchInterval: (query) =>
      !poll || query.state.error || (query.state.data?.pages.length ?? 0) > 1 ? false : 5000
  });
  return { ...result, items: result.data?.pages.flatMap((p) => p.items) ?? [] };
}
