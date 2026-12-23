import { useInfiniteQuery, useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import {
  Activity as RetainedView,
  useCallback,
  useId,
  useLayoutEffect,
  useRef,
  useState,
  type CSSProperties,
  type ReactNode
} from 'react';
import { Link, useSearchParams } from 'react-router-dom';
import type { SessionAttentionPage } from '@keeco/contracts';
import { Button } from '@keeco/components/basic';
import { useMobileForm } from '@keeco/shared/hooks/useMobileForm';
import { keeBotLogoUrl } from '@keeco/shared/assets/logos';
import { PageHeader } from '@keeco/components/advanced';
import { GuestAccessEmpty } from '@keeco/components/advanced/auth/GuestAccess';
import { ContentState } from '@keeco/components/basic/ContentState';
import { StatusNotice } from '@keeco/components/basic/StatusNotice';
import { ViewTabs } from '@keeco/components/basic/ViewTabs';
import { apiGet, apiRequest } from '@keeco/shared/api/client';
import { useAuth } from '@keeco/shared/auth';
import { authSubjectId } from '@keeco/shared/auth/subject';
import { hostCapability } from '@keeco/shared/host/hostCapabilities';
import { interfaceCopy as copy, useInterfaceLanguage } from '@keeco/shared/interfaceCopy';
import { useUserDefaultModel } from '@keeco/shared/hooks/useUserDefaultModel';
import { KeeActivity } from './KeeActivity';
import { KeeBadge, KeeLoadFailure } from './KeeCard';
import { DEFAULT_CONVERSATION_SHARE, KeeConversation } from './KeeConversation';
import { KeeFollowUp } from './KeeFollowUp';
import { KeeItems, useOwnerItemChange, useOwnerItems } from './KeeItems';
import { KeeMemories, useKeeMemoryEntries } from './KeeMemories';
import { KeeSettings } from './KeeSettings';
import { KeeToday } from './KeeToday';
import { useFeishuWork } from './FeishuWork';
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

export type KeeSessionRenderer =
  import('@keeco/shared/pluginUI/embeddedSession').EmbeddedSessionRenderer;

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
  const mobile = useMobileForm();
  const model = useUserDefaultModel();
  const { user, status } = useAuth();
  const viewId = useId();
  const [search, setSearch] = useSearchParams();
  const [blockedHomeId, setBlockedHomeId] = useState<string | null>(null);
  const [conversationShare, setConversationShare] = useState(DEFAULT_CONVERSATION_SHARE);
  const view = keeView(search.get('view'));
  const previousView = useRef(view);
  useLayoutEffect(() => {
    if (view === previousView.current) return;
    previousView.current = view;
    if (!mobile) {
      const target = view === 'session' ? 'session-tab' : view;
      document.getElementById(viewId + '-' + target)?.focus({ preventScroll: true });
    }
  }, [view, viewId, mobile]);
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
  const memory = useKeeMemoryEntries(scope, !!id && view === 'memory');
  const liveItems = useOwnerItems(scope, 'candidate,open,waiting', !!id);
  const changeItem = useOwnerItemChange(scope);
  const feishu = useFeishuWork({
    scope,
    resident:
      id && hostCapability('localIdentity', user) && hostCapability('automationTasks', user)
        ? binding.data
        : undefined,
    view,
    defaultModel: model.data?.effectiveModelId
  });

  if (status === 'unauthenticated')
    return <GuestAccessEmpty description={copy('登录后使用 KeeBot')} />;
  if (binding.isError)
    return <KeeLoadFailure title={copy('KeeBot 暂时无法加载')} retry={binding.refetch} />;
  if (!id || !binding.data) return <ContentState busy title={copy('正在打开 KeeBot')} />;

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
  const blocked = blockedHomeId === resident.homeSessionId || model.data?.available === false;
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
      next.delete('items');
      next.delete('item');
      next.delete('finding');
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
              profile: { name: 'KeeBot', avatarUrl: keeBotLogoUrl },
              greeting: resident.greeting,
              onAdmissionBlocked,
              heading,
              scrollIntro
            })
          }
          overview={
            <KeeToday
              feishu={view === 'session' && feishu.panel}
              resident={resident}
              running={running}
              waiting={{
                value: sessions?.reduce((total, row) => total + pendingCount(row), 0),
                partial: waiting.hasNextPage || failures > 0,
                failed: waiting.isError
              }}
              waitingSessions={sessions ?? []}
              activity={firstActivity}
              activityFailed={activity.isError}
              refreshActivity={activity.refetch}
              items={
                liveItems.data?.items.filter((item) => !feishu.managedItemIds?.has(item.id)) ?? []
              }
              changeItem={changeItem}
            />
          }
        />
      )
    },
    {
      key: 'items',
      label: copy('事项'),
      children: <KeeItems scope={scope} />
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
          feishu={view === 'follow-up' && feishu.panel}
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
          feishu={view === 'settings' && feishu.panel}
          feishuEnabled={feishu.enabled}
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

  const detail = !mobile && view !== 'session';
  const title =
    view === 'settings'
      ? copy('KeeBot 设置')
      : 'KeeBot · ' + views.find(({ key }) => key === view)?.label;
  const returnToChat = () => open('session');

  return (
    <div className="kee-page keeco-toolbar-options">
      <div
        className="kee-page-layout"
        data-view={view}
        style={{ '--kee-conversation-share': `${conversationShare}%` } as CSSProperties}
      >
        <div className="kee-page-heading">
          <PageHeader
            className="kee-header"
            title={detail ? title : 'KeeBot'}
            back={detail ? { label: copy('返回主会话'), onBack: returnToChat } : undefined}
            navigation={
              !detail && (
                <ViewTabs
                  id={viewId}
                  appearance="pills"
                  activation={mobile ? 'automatic' : 'manual'}
                  label={copy('KeeBot 视图')}
                  value={view}
                  onChange={open}
                  items={views}
                />
              )
            }
            actions={
              displayStatus.tone !== 'success' && (
                <KeeBadge tone={displayStatus.tone} live>
                  {copy(displayStatus.label)}
                </KeeBadge>
              )
            }
          />
          {model.data?.available === false && (
            <StatusNotice tone="warning" role="status">
              <Link to="/settings/models">{copy('配置模型后使用 KeeBot')}</Link>
            </StatusNotice>
          )}
        </div>
        {views.map(({ key, children }) => (
          <RetainedView key={key} mode={view === key ? 'visible' : 'hidden'}>
            <div
              className="kee-view-panel"
              data-view={key}
              id={viewId + '-' + key}
              role={detail ? 'region' : 'tabpanel'}
              aria-label={detail ? title : undefined}
              aria-labelledby={detail ? undefined : viewId + '-' + key + '-tab'}
              tabIndex={0}
            >
              {children}
              {detail && key !== 'session' && (
                <div className="kee-return">
                  <Button type="primary" onClick={returnToChat}>
                    {copy('返回主会话')}
                  </Button>
                </div>
              )}
            </div>
          </RetainedView>
        ))}
      </div>
    </div>
  );
}
