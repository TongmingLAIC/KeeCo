import { useInfiniteQuery, useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import {
  Activity as RetainedView,
  useId,
  useLayoutEffect,
  useRef,
  useState,
  type ReactNode
} from 'react';
import type { SessionAttentionPage } from '@keeco/contracts';
import { useMobileForm } from '@keeco/shared/hooks/useMobileForm';
import { ContentState } from '@keeco/components/basic/ContentState';
import { ViewTabs } from '@keeco/components/basic/ViewTabs';
import { ListItemButton } from '@keeco/components/basic';
import { apiGet, apiRequest } from '@keeco/shared/api/client';
import { useAuth } from '@keeco/shared/auth';
import { authSubjectId } from '@keeco/shared/auth/subject';
import { interfaceCopy as copy, useInterfaceLanguage } from '@keeco/shared/interfaceCopy';
import { useUserDefaultModel } from '@keeco/shared/hooks/useUserDefaultModel';
import { keeBotLogoUrl } from '@keeco/shared/assets/logos';
import './KeePage.css';
import { KeeActivity } from './KeeActivity';
import { KeeLoadFailure } from './KeeCard';
import { KeeFollowUp } from './KeeFollowUp';
import { KeeItems, useOwnerItemChange, useOwnerItems } from './KeeItems';
import { KeeMemories, useKeeMemoryEntries } from './KeeMemories';
import { KeeSettings } from './KeeSettings';
import { KeeToday } from './KeeToday';
import {
  pendingCount,
  readStoredPanelView,
  writeStoredPanelView,
  type Count,
  type KeeActivityPage,
  type KeeBinding,
  type KeePanelView,
  type QuietHours
} from './workspace';

const bindingPath = '/api/v1/resident-agents/keeco.kee';

export function useKeeBinding(scope: unknown[], bindingKey: unknown[], enabled: boolean) {
  return useQuery({
    queryKey: bindingKey,
    queryFn: ({ signal }) => apiGet<KeeBinding>(bindingPath, { signal }),
    enabled,
    refetchInterval: 30_000,
    retry: false
  });
}

export function useKeeActivity(scope: unknown[], id: string | undefined) {
  return useInfiniteQuery({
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
}

export function useKeeWaiting(scope: unknown[], id: string | undefined) {
  return useInfiniteQuery({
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
}

/** Shared data layer of the auxiliary views: binding, activity, attention, memories, items. */
export function useKeePanelData(enabled = true, memoryEnabled = false) {
  useInterfaceLanguage();
  const { user, status } = useAuth();
  const client = useQueryClient();
  const scope = [user?.tenantId, authSubjectId(user)];
  const bindingKey = ['kee', ...scope];
  const authenticated = status === 'authenticated';
  const binding = useKeeBinding(scope, bindingKey, authenticated && enabled);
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
  const id = authenticated && !binding.isError ? binding.data?.installationId : undefined;
  const activity = useKeeActivity(scope, enabled ? id : undefined);
  const waiting = useKeeWaiting(scope, enabled ? id : undefined);
  const memory = useKeeMemoryEntries(scope, !!id && enabled && memoryEnabled);
  const liveItems = useOwnerItems(scope, 'candidate,open,waiting', !!id && enabled);
  const changeItem = useOwnerItemChange(scope);
  return {
    scope,
    authenticated,
    binding,
    changeStatus,
    quietHours,
    id,
    activity,
    waiting,
    memory,
    liveItems,
    changeItem
  };
}

/**
 * The auxiliary views (总览 / 事项 / 近况 / 跟进中 / 记住的事 / 设置) — the only
 * carrier of the KeeBot panel's auxiliary views, mounted beside the resident
 * main session on /kee and inside the session window's KeeBot main tab. The
 * last visited sub-tab persists (Kee panel scope) and defaults to 总览.
 */
export function KeePanel({
  running,
  runningTasks,
  view,
  onViewChange,
  defaultView,
  embedded = false,
  onOpenConversation
}: {
  running: Count;
  runningTasks?: ReactNode;
  /** Controlled sub-tab; absent falls back to the persisted panel scope. */
  view?: KeePanelView;
  onViewChange?: (view: KeePanelView) => void;
  defaultView?: KeePanelView;
  /** Inside the main tab the items list keeps its state panel-local. */
  embedded?: boolean;
  /** Opens the resident conversation in the host's session surface. */
  onOpenConversation?: () => void;
}) {
  const mobile = useMobileForm();
  const model = useUserDefaultModel();
  const viewId = useId();
  const [storedView, setStoredView] = useState<KeePanelView>(
    () => defaultView ?? readStoredPanelView()
  );
  const activeView = view ?? storedView;
  const previousView = useRef(activeView);
  useLayoutEffect(() => {
    if (activeView === previousView.current) return;
    previousView.current = activeView;
    if (!mobile) document.getElementById(viewId + '-' + activeView)?.focus({ preventScroll: true });
  }, [activeView, viewId, mobile]);
  const data = useKeePanelData(true, activeView === 'memory');

  function open(next: KeePanelView) {
    setStoredView(next);
    writeStoredPanelView(next);
    onViewChange?.(next);
  }

  if (!data.authenticated) return null;
  if (data.binding.isError)
    return <KeeLoadFailure title={copy('KeeBot 暂时无法加载')} retry={data.binding.refetch} />;
  if (!data.id || !data.binding.data) return <ContentState busy title={copy('正在打开 KeeBot')} />;

  const resident = data.binding.data;
  const activityPages = data.activity.isError ? undefined : data.activity.data?.pages;
  const runs = activityPages?.flatMap((page) => page.runs) ?? [];
  const firstActivity = activityPages?.[0];
  const waitingPages = data.waiting.isError ? undefined : data.waiting.data?.pages;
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

  const views: { key: KeePanelView; label: string; children: ReactNode }[] = [
    {
      key: 'overview',
      label: copy('总览'),
      children: (
        <KeeToday
          resident={resident}
          running={running}
          waiting={{
            value: sessions?.reduce((total, row) => total + pendingCount(row), 0),
            partial: data.waiting.hasNextPage || failures > 0,
            failed: data.waiting.isError
          }}
          waitingSessions={sessions ?? []}
          activity={firstActivity}
          activityFailed={data.activity.isError}
          refreshActivity={data.activity.refetch}
          items={data.liveItems.data?.items ?? []}
          changeItem={data.changeItem}
          onOpenView={onViewChange}
          onOpenConversation={onOpenConversation}
        />
      )
    },
    {
      key: 'items',
      label: copy('事项'),
      children: <KeeItems scope={data.scope} local={embedded} />
    },
    {
      key: 'activity',
      label: copy('近况'),
      children: (
        <KeeActivity
          runs={runs}
          items={activityPages?.flatMap((page) => page.items) ?? []}
          homeSessionId={resident.homeSessionId}
          failed={data.activity.isError}
          loading={data.activity.isPending}
          refresh={data.activity.refetch}
          next={data.activity.hasNextPage ? () => data.activity.fetchNextPage() : undefined}
          loadingMore={data.activity.isFetchingNextPage}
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
          goalsFailed={data.activity.isError}
          waitingFailed={data.waiting.isError}
          failedSessions={failures}
          retryGoals={data.activity.refetch}
          retryWaiting={data.waiting.refetch}
          loadMore={data.waiting.hasNextPage ? () => data.waiting.fetchNextPage() : undefined}
          loadingMore={data.waiting.isFetchingNextPage}
        />
      )
    },
    {
      key: 'memory',
      label: copy('记住的事'),
      children: <KeeMemories key={JSON.stringify(data.scope)} entries={data.memory} />
    },
    {
      key: 'settings',
      label: copy('设置'),
      children: (
        <KeeSettings
          resident={resident}
          modelLabel={model.label}
          ratings={firstActivity?.ratings}
          changeStatus={data.changeStatus.mutate}
          savingStatus={data.changeStatus.isPending}
          failedStatus={data.changeStatus.isError}
          saveQuietHours={data.quietHours.mutate}
          savingQuietHours={data.quietHours.isPending}
          failedQuietHours={data.quietHours.isError}
          refresh={data.binding.refetch}
          onOpenView={onViewChange}
        />
      )
    }
  ];

  return (
    <div className="kee-panel">
      {/* The main tab's strip only shows a small label, so the embedded
          panel carries the name; the /kee page already has its own heading. */}
      {embedded && (
        <div className="kee-panel-identity">
          <img src={keeBotLogoUrl} alt="" aria-hidden />
          <span>KeeBot</span>
          <span
            className="kee-panel-state"
            role="status"
            data-paused={resident.status === 'paused' || undefined}
            title={copy(resident.status === 'paused' ? '已暂停' : '常驻中')}
            aria-label={copy(resident.status === 'paused' ? '已暂停' : '常驻中')}
          />
          {onOpenConversation && (
            <ListItemButton
              variant="row"
              className="kee-panel-open-conversation"
              onClick={onOpenConversation}
            >
              {copy('打开对话')}
            </ListItemButton>
          )}
        </div>
      )}
      <ViewTabs
        id={viewId}
        appearance="pills"
        activation={mobile ? 'automatic' : 'manual'}
        label={copy('KeeBot 视图')}
        value={activeView}
        onChange={open}
        items={views.map(({ key, label }) => ({ key, label }))}
      />
      {views.map(({ key, children }) => (
        <RetainedView key={key} mode={activeView === key ? 'visible' : 'hidden'}>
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
  );
}
