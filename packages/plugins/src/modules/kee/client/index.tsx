import { useInfiniteQuery, useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import {
  Activity as RetainedView,
  useCallback,
  useId,
  useState,
  type CSSProperties,
  type ReactNode
} from 'react';
import { Link, useSearchParams } from 'react-router-dom';
import type { SessionAttentionPage } from '@keeco/contracts';
import { PageHeader } from '@keeco/components/advanced';
import { GuestAccessEmpty } from '@keeco/components/advanced/auth/GuestAccess';
import { ContentState } from '@keeco/components/basic/ContentState';
import { StatusNotice } from '@keeco/components/basic/StatusNotice';
import { ViewTabs } from '@keeco/components/basic/ViewTabs';
import { apiGet, apiRequest } from '@keeco/shared/api/client';
import { useAuth } from '@keeco/shared/auth';
import { authSubjectId } from '@keeco/shared/auth/subject';
import { interfaceCopy as copy, useInterfaceLanguage } from '@keeco/shared/interfaceCopy';
import { useUserDefaultModel } from '@keeco/shared/hooks/useUserDefaultModel';
import { KeeActivity } from './KeeActivity';
import { KeeBadge, KeeLoadFailure } from './KeeCard';
import { DEFAULT_CONVERSATION_SHARE, KeeConversation } from './KeeConversation';
import { KeeFollowUp } from './KeeFollowUp';
import { KeeMemories, useKeeMemoryEntries } from './KeeMemories';
import { KeeOverview } from './KeeOverview';
import { KeeSettings } from './KeeSettings';
import {
  keeView,
  pendingCount,
  type Count,
  type KeeActivityPage,
  type KeeBinding,
  type KeeView,
  type QuietHours
} from './workspace';
import './KeePage.css';

export { keeView } from './workspace';

export type KeeSessionRenderer = (
  id: string,
  conversation: {
    greeting: string;
    onAdmissionBlocked: (blocked: boolean) => void;
    heading: ReactNode;
    scrollIntro?: ReactNode;
  }
) => ReactNode;

const bindingPath = '/api/v1/resident-agents/keeco.kee';

export default function KeePage({
  session,
  running,
  runningTasks
}: {
  session: KeeSessionRenderer;
  running: Count;
  runningTasks: ReactNode;
}) {
  useInterfaceLanguage();
  const model = useUserDefaultModel();
  const { user, status } = useAuth();
  const viewId = useId();
  const [search, setSearch] = useSearchParams();
  const [blockedHomeId, setBlockedHomeId] = useState<string | null>(null);
  const [conversationShare, setConversationShare] = useState(DEFAULT_CONVERSATION_SHARE);
  const view = keeView(search.get('view'));
  const scope = [user?.tenantId, authSubjectId(user)];
  const client = useQueryClient();
  const bindingKey = ['kee', ...scope];
  const authenticated = status === 'authenticated';
  const binding = useQuery({
    queryKey: bindingKey,
    queryFn: ({ signal }) => apiGet<KeeBinding>(bindingPath, { signal }),
    enabled: authenticated,
    refetchInterval: 30_000,
    retry: false
  });
  const changeStatus = useMutation({
    mutationFn: (next: KeeBinding['status']) =>
      apiRequest<KeeBinding>(bindingPath, { method: 'PATCH', body: { status: next } }),
    onSuccess: (next) => client.setQueryData(bindingKey, next)
  });
  const quietHours = useMutation({
    mutationFn: (next: QuietHours | null) =>
      apiRequest<KeeBinding>(bindingPath, { method: 'PATCH', body: { quietHours: next } }),
    onSuccess: (next) => client.setQueryData(bindingKey, next)
  });
  const homeSessionId = binding.data?.homeSessionId;
  const onAdmissionBlocked = useCallback(
    (blocked: boolean) => setBlockedHomeId(blocked ? (homeSessionId ?? null) : null),
    [homeSessionId]
  );
  const id = authenticated && !binding.isError ? binding.data?.installationId : undefined;
  const activity = useInfiniteQuery({
    queryKey: ['kee-activity', ...scope, id],
    queryFn: ({ signal, pageParam }) =>
      apiGet<KeeActivityPage>('/api/v1/agent-activity/' + encodeURIComponent(id!), {
        signal,
        query: pageParam ? { cursor: pageParam } : {}
      }),
    initialPageParam: null as string | null,
    getNextPageParam: (page) => page.nextCursor,
    enabled: !!id,
    refetchInterval: 15_000,
    retry: false
  });
  const waiting = useInfiniteQuery({
    queryKey: ['kee-attention', ...scope],
    queryFn: ({ signal, pageParam }) =>
      apiGet<SessionAttentionPage>('/api/v1/session-attention', {
        signal,
        query: pageParam ? { cursor: pageParam } : {}
      }),
    initialPageParam: null as string | null,
    getNextPageParam: (page) => page.nextCursor,
    enabled: !!id,
    refetchInterval: 30_000,
    retry: false
  });
  const memory = useKeeMemoryEntries(scope, !!id && (view === 'session' || view === 'memory'));

  if (status === 'unauthenticated')
    return <GuestAccessEmpty description={copy('登录后使用 Kee')} />;
  if (binding.isError)
    return <KeeLoadFailure title={copy('Kee 暂时无法加载')} retry={binding.refetch} />;
  if (!id || !binding.data) return <ContentState busy title={copy('正在打开 Kee')} />;

  const resident = binding.data;
  const activityPages = activity.isError ? undefined : activity.data?.pages;
  const runs = activityPages?.flatMap((page) => page.runs) ?? [];
  const firstActivity = activityPages?.[0];
  const waitingPages = waiting.isError ? undefined : waiting.data?.pages;
  const sessions =
    waitingPages &&
    Array.from(
      new Map(
        waitingPages.flatMap((page) =>
          page.sessions.map((row) => [row.detail.session.id, row] as const)
        )
      ).values()
    );
  const failures = waitingPages?.reduce((total, page) => total + page.failed, 0) ?? 0;
  const memoryEntries = memory.isError ? undefined : memory.data;
  const blocked =
    blockedHomeId === resident.homeSessionId ||
    resident.dailyLimited ||
    model.data?.available === false;
  const displayStatus =
    resident.status === 'paused'
      ? ({ label: '已暂停', tone: 'neutral' } as const)
      : runs.some(({ status: run }) => ['running', 'pending', 'canceling'].includes(run))
        ? ({ label: '工作中', tone: 'info' } as const)
        : sessions?.some(({ detail }) => detail.session.id === resident.homeSessionId)
          ? ({ label: '等待本人', tone: 'warning' } as const)
          : blocked
            ? ({ label: '受阻', tone: 'error' } as const)
            : ({ label: '就绪', tone: 'success' } as const);

  function open(nextView: KeeView) {
    setSearch((previous) => {
      const next = new URLSearchParams(previous);
      if (nextView === 'session') next.delete('view');
      else next.set('view', nextView);
      next.delete('pane');
      return next;
    });
  }

  const views = [
    {
      key: 'session',
      label: copy('主会话'),
      children: (
        <KeeConversation
          share={conversationShare}
          onResize={setConversationShare}
          renderSession={(heading, scrollIntro) =>
            session(resident.homeSessionId, {
              greeting: resident.greeting,
              onAdmissionBlocked,
              heading,
              scrollIntro
            })
          }
          overview={
            <KeeOverview
              resident={resident}
              running={running}
              waiting={{
                value: sessions?.reduce((total, row) => total + pendingCount(row), 0),
                partial: waiting.hasNextPage || failures > 0,
                failed: waiting.isError
              }}
              goals={{
                value: firstActivity?.goals.length,
                partial: firstActivity?.goals.length === 50,
                failed: activity.isError
              }}
              memory={{ value: memoryEntries?.length, failed: memory.isError }}
              waitingSessions={sessions ?? []}
              activity={firstActivity}
              memoryEntries={memoryEntries}
              activityFailed={activity.isError}
              retryActivity={activity.refetch}
            />
          }
        />
      )
    },
    {
      key: 'activity',
      label: copy('近况'),
      children: (
        <KeeActivity
          runs={runs}
          items={activityPages?.flatMap((page) => page.items) ?? []}
          homeSessionId={resident.homeSessionId}
          failed={activity.isError}
          loading={activity.isPending}
          refresh={activity.refetch}
          next={activity.hasNextPage ? () => activity.fetchNextPage() : undefined}
          loadingMore={activity.isFetchingNextPage}
        />
      )
    },
    {
      key: 'follow-up',
      label: copy('跟进中'),
      children: (
        <KeeFollowUp
          runningTasks={runningTasks}
          goals={firstActivity?.goals}
          sessions={sessions}
          goalsFailed={activity.isError}
          waitingFailed={waiting.isError}
          failedSessions={failures}
          retryGoals={activity.refetch}
          retryWaiting={waiting.refetch}
          loadMore={waiting.hasNextPage ? () => waiting.fetchNextPage() : undefined}
          loadingMore={waiting.isFetchingNextPage}
        />
      )
    },
    {
      key: 'memory',
      label: copy('记住的事'),
      children: <KeeMemories key={JSON.stringify(scope)} entries={memory} />
    },
    {
      key: 'settings',
      label: copy('设置'),
      children: (
        <KeeSettings
          resident={resident}
          modelLabel={model.label}
          ratings={firstActivity?.ratings}
          changeStatus={changeStatus.mutate}
          savingStatus={changeStatus.isPending}
          failedStatus={changeStatus.isError}
          saveQuietHours={quietHours.mutate}
          savingQuietHours={quietHours.isPending}
          failedQuietHours={quietHours.isError}
          refresh={binding.refetch}
        />
      )
    }
  ] as const;

  return (
    <div className="kee-page">
      <div
        className="kee-page-layout"
        data-view={view}
        style={{ '--kee-conversation-share': `${conversationShare}%` } as CSSProperties}
      >
        <div className="kee-page-heading">
          <PageHeader
            className="kee-header"
            title="Kee"
            navigation={
              <ViewTabs
                id={viewId}
                appearance="pills"
                label={copy('Kee 视图')}
                value={view}
                onChange={open}
                items={views}
              />
            }
            actions={
              (view !== 'session' || displayStatus.tone !== 'success') && (
                <KeeBadge tone={displayStatus.tone} live>
                  {copy(displayStatus.label)}
                </KeeBadge>
              )
            }
          />
          {model.data?.available === false && (
            <StatusNotice tone="warning" role="status">
              <Link to="/settings/models">{copy('配置模型后使用 Kee')}</Link>
            </StatusNotice>
          )}
          {resident.dailyLimited && (
            <StatusNotice tone="warning" role="status">
              {copy('今天的后台用量已达上限。')}
            </StatusNotice>
          )}
        </div>
        {views.map(({ key, children }) => (
          <RetainedView key={key} mode={view === key ? 'visible' : 'hidden'}>
            <div
              className="kee-view-panel"
              data-view={key}
              id={viewId + '-' + key}
              role="tabpanel"
              aria-labelledby={viewId + '-' + key + '-tab'}
              tabIndex={0}
            >
              {children}
            </div>
          </RetainedView>
        ))}
      </div>
    </div>
  );
}
