import type {
  MonitorAgentProfile,
  MonitorPerformance,
  MonitorPhase,
  MonitorTimeline
} from '@keeco/contracts';
import { useInfiniteQuery, useQueryClient, type InfiniteData } from '@tanstack/react-query';
import { canRetainQueryData } from '@keeco/components/basic/QueryState';
import { readConversationRun } from '@keeco/shared/api/conversationRun';
import { apiQuery } from '@keeco/shared/api/client';
import { ApiError } from '@keeco/shared/api/errors';
import { finished } from './monitorFormat';

export type MonitorDays = 1 | 7 | 30;
const endpoint = '/api/v1/agent-activity/monitor';

function useMonitorPages<T extends MonitorPerformance | MonitorTimeline>(
  queryKey: readonly string[],
  path: string,
  live: boolean,
  params: { days?: MonitorDays },
  enabled = true,
  onUnavailable?: (signal: AbortSignal) => Promise<T | undefined>
) {
  const client = useQueryClient();
  const query = useInfiniteQuery<
    T,
    ApiError,
    InfiniteData<T>,
    readonly string[],
    string | undefined
  >({
    queryKey,
    enabled,
    initialPageParam: undefined,
    queryFn: async ({ signal, pageParam }) => {
      try {
        return await apiQuery<T>(path, {
          query: pageParam ? { ...params, cursor: pageParam } : params,
          signal,
          inheritTenantScope: false,
          cache: 'no-store'
        });
      } catch (error) {
        const previous = client.getQueryData<InfiniteData<T>>(queryKey)?.pages[0];
        if (
          error instanceof ApiError &&
          error.status === 404 &&
          !pageParam &&
          onUnavailable &&
          (!previous || 'conversationOnly' in previous)
        ) {
          const limited = await onUnavailable(signal);
          if (limited) return limited;
        }
        throw error;
      }
    },
    getNextPageParam: (last, _pages, _previous, seen) =>
      last.nextCursor && !seen.includes(last.nextCursor) ? last.nextCursor : undefined,
    gcTime: 0,
    retry: false,
    refetchOnWindowFocus: false,
    refetchOnReconnect: false,
    // Replaying a historical cursor chain on every tick is costly and moves the sample.
    refetchInterval: ({ state }) => {
      if (!live || state.error || state.data?.pages.length !== 1) return false;
      const page = state.data.pages[0];
      return 'conversationOnly' in page || ('run' in page && page.run && finished(page.run.status))
        ? false
        : 15_000;
    }
  });
  const tailError =
    query.isFetchNextPageError && query.error.status !== 503 && canRetainQueryData(query.error);
  return {
    pages: query.data?.pages,
    error: tailError ? null : query.error,
    pending: query.isPending,
    refreshing: query.isFetching && !query.isFetchingNextPage,
    refresh: () => query.refetch(),
    latest: () => client.resetQueries({ queryKey, exact: true }),
    more: {
      available: query.hasNextPage,
      failed: tailError,
      busy: query.isFetchingNextPage,
      load: async () => {
        await query.fetchNextPage({ cancelRefetch: false });
      }
    }
  };
}

export function useMonitorPerformance(
  scopeKey: string,
  days: MonitorDays,
  live: boolean,
  enabled = true
) {
  return useMonitorPages<MonitorPerformance>(
    ['monitor-performance', scopeKey, String(days)],
    endpoint,
    live,
    { days },
    enabled
  );
}

type TimelinePage = MonitorTimeline & {
  conversationOnly?: boolean;
  conversationAgent?: MonitorAgentProfile;
};
const conversationPhases = new Map<string, MonitorPhase>([
  ['user_message', 'input'],
  ['assistant', 'output'],
  ['model', 'model'],
  ['tool', 'tool'],
  ['approval', 'approval'],
  ['run', 'run']
]);

export function useMonitorTimeline(
  scopeKey: string,
  runId: string,
  live: boolean,
  sessionId?: string,
  itemId?: string | null
) {
  return useMonitorPages<TimelinePage>(
    ['monitor-timeline', scopeKey, runId, sessionId ?? ''],
    endpoint + '/' + encodeURIComponent(runId) + '/timeline',
    live,
    {},
    true,
    sessionId && itemId && /^[\w-]{1,128}$/.test(sessionId) && itemId.length <= 400
      ? async (signal) => {
          const conversation = await readConversationRun(sessionId, runId, itemId, signal);
          if (!conversation) return;
          const { events, agentProfile } = conversation;
          return {
            conversationOnly: true,
            ...(agentProfile && { conversationAgent: agentProfile }),
            runId,
            sessionId,
            usageVisible: false,
            createdAt: events[0].occurredAt,
            steps: events.map((event) => ({
              id: event.eventId,
              event,
              runId,
              startedAt: event.occurredAt,
              phase: conversationPhases.get(event.process.kind) ?? 'session',
              reply: event.process.kind === 'assistant',
              status: event.process.status
            }))
          };
        }
      : undefined
  );
}
