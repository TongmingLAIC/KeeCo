import { ContentState } from '@keeco/components/basic/ContentState';
import { GuestAccessEmpty } from '@keeco/components/advanced/auth/GuestAccess';
import { LoadFailure } from '@keeco/components/basic/LoadFailure';
import { StatusNotice } from '@keeco/components/basic/StatusNotice';
import { authSubjectId } from '@keeco/shared/auth/subject';
import { pollWhileVisible } from '@keeco/shared/hooks/pollWhileVisible';
import { interfaceCopy, useInterfaceLanguage } from '@keeco/shared/interfaceCopy';
import { useEffect, useRef, useState, type ReactNode } from 'react';
import { Link, useSearchParams } from 'react-router-dom';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import {
  type AgendaCapabilities,
  type AgendaProvider,
  type AgendaSnapshot,
  type MeetingCatalog
} from '@keeco/contracts';
import { Button, Drawer } from '@keeco/components/basic';
import { apiGet, ApiError } from '@keeco/shared/api';
import { formatFullDateTime } from '@keeco/shared/format';
import { useAuth } from '@keeco/shared/auth';
import { Plus, ChevronRight } from 'lucide-react';
import { interfaceLocale } from '@keeco/shared/interfaceLocale';
import { useHomeDisplayMode } from '../../shared/systemAppearance/homeDisplayMode';
import { HomeRunningAgents, HomeRunningAgentScope } from './HomeRunningAgents';
import { useSessionAttention } from './useSessionAttention';
import { useHomeRefresh } from './useHomeRefresh';
import { useRunningAgents } from './useRunningAgents';
import { HomeAttentionCard } from './HomeAttentionCard';
import { HomeTodos, useHomeTodos } from '@keeco/plugins/todos/client/HomeTodos';
import {
  HomeCalendar,
  eventOnDate,
  dateKey,
  validHomeDate,
  weekDates,
  weekStart
} from './HomeCalendar';
import { MeetingAgendaCard, AgendaSourceStatus } from '@keeco/plugins/agenda/client';
import { groupAgendaOccurrences } from '@keeco/plugins/agenda/occurrences';

export function HomeOverview({
  composer,
  compact = false,
  active = true
}: {
  composer?: ReactNode;
  compact?: boolean;
  active?: boolean;
}) {
  useInterfaceLanguage();
  const { user, status } = useAuth();
  const identity = `${authSubjectId(user)}:${user?.tenantId}:${user?.id}`;
  const [mode] = useHomeDisplayMode(authSubjectId(user));
  const [params] = useSearchParams();
  const todoPage = params.get('homeView') === 'todos';
  return (
    <section
      className={`workspace-home home-display-${mode}${compact ? ' workspace-home-compact' : ''}`}
      aria-label={interfaceCopy('首页')}
    >
      <div className="workspace-home-content">
        <div className={todoPage ? 'keeco-todo-page-container' : 'home-dashboard-grid'}>
          <HomeDashboard
            key={identity}
            identity={identity}
            compact={compact}
            enabled={status === 'authenticated' && active}
          />
        </div>
        {composer && (
          <div
            className="workspace-home-composer"
            hidden={todoPage}
            inert={todoPage}
            aria-hidden={todoPage || undefined}
          >
            {composer}
          </div>
        )}
      </div>
    </section>
  );
}
function HomeDashboard({
  identity,
  enabled,
  compact
}: {
  identity: string;
  enabled: boolean;
  compact: boolean;
}) {
  useInterfaceLanguage();
  const client = useQueryClient();
  const [adding, setAdding] = useState(false);
  const [recordsOpen, setRecordsOpen] = useState(false);

  const recordsTrigger = useRef<HTMLButtonElement>(null);
  const createTrigger = useRef<HTMLButtonElement>(null);
  const todosTrigger = useRef<HTMLButtonElement>(null);
  const [params, setParams] = useSearchParams();
  const todosOpen = params.get('homeView') === 'todos';
  const setTodosOpen = (open: boolean) =>
    setParams(
      (previous) => {
        const next = new URLSearchParams(previous);
        if (open) next.set('homeView', 'todos');
        else {
          next.delete('homeView');
          next.delete('todoId');
        }
        return next;
      },
      { replace: !open }
    );
  const [now, setNow] = useState(() => new Date());
  const today = dateKey(now);
  const selectedDate = validHomeDate(params.get('homeDay'));
  const start = validHomeDate(params.get('homeStart')) ?? weekStart(selectedDate ?? today);
  const days = weekDates(start);
  const prefix = ['home-dashboard', identity];
  useHomeRefresh(identity, enabled);
  const agenda = useQuery({
    queryKey: [...prefix, 'agenda', start],
    queryFn: ({ signal }) =>
      apiGet<AgendaSnapshot>('/api/v1/meeting-agenda', {
        signal,
        query: { from: start, until: dateKey(weekDates(start, 8)[7]!) }
      }),
    enabled,
    retry: false,
    refetchOnWindowFocus: false,
    refetchOnReconnect: false,
    staleTime: 30_000
  });
  const agendaCapability = useQuery({
    queryKey: [...prefix, 'agenda-capability'],
    queryFn: ({ signal }) =>
      apiGet<AgendaCapabilities>('/api/v1/meeting-agenda/capability', { signal }),
    enabled,
    retry: false,
    staleTime: 30_000
  });
  const pending = useSessionAttention(identity, enabled);
  const running = useRunningAgents(identity, enabled);
  const manual = useHomeTodos(identity, enabled);
  useEffect(() => {
    if (enabled) return pollWhileVisible(() => setNow(new Date()), 60_000, true);
  }, [enabled]);
  const change = (values: Record<string, string | undefined>) =>
    setParams(
      (previous) => {
        const next = new URLSearchParams(previous);
        for (const [key, value] of Object.entries(values)) {
          if (value === undefined) next.delete(key);
          else next.set(key, value);
        }
        return next;
      },
      { replace: true }
    );
  const groups = agenda.data ? groupAgendaOccurrences(agenda.data.events, agenda.data.sources) : [];
  const eligible = groups.filter(
    ({ event }) =>
      event.status === 'scheduled' &&
      !event.calendarMissing &&
      agenda.data?.sources.some((source) => source.id === event.sourceId && source.enabled)
  );
  const tomorrowDate = new Date(`${today}T12:00:00`);
  tomorrowDate.setDate(tomorrowDate.getDate() + 1);
  const tomorrow = dateKey(tomorrowDate);
  const weekIncludesToday = days.some((day) => dateKey(day) === today);
  const showWeek = params.get('homeSpan') === 'week' && !selectedDate;
  const focusDays = selectedDate
    ? [selectedDate]
    : showWeek || !weekIncludesToday
      ? days.map((day) => dateKey(day))
      : [today, tomorrow];
  const inRange = eligible.filter(
    ({ event }) =>
      (!event.startsAt && !event.calendarDates) || focusDays.some((day) => eventOnDate(event, day))
  );
  const visibleEvents = inRange;
  const dated = focusDays
    .map((day) => ({
      day,
      groups: visibleEvents
        .filter((group) => {
          const matching = focusDays.filter((candidate) => eventOnDate(group.event, candidate));
          return matching.length > 0 && day === matching[0];
        })
        .sort((a, b) => (a.event.startsAt ?? '').localeCompare(b.event.startsAt ?? ''))
    }))
    .filter((group) => group.groups.length);
  const undatedEvents = visibleEvents.filter(
    ({ event }) => !event.startsAt && !event.calendarDates
  );
  const meetingSessionIds = [
    ...new Set(
      visibleEvents.flatMap(({ event }) =>
        event.meetingBinding?.state === 'ready' ? [event.meetingBinding.sessionId] : []
      )
    )
  ].sort();
  const meetingRecords = useQuery({
    queryKey: [...prefix, 'meeting-records', meetingSessionIds.join(',')],
    queryFn: ({ signal }) => apiGet<MeetingCatalog>('/api/v1/meetings', { signal }),
    enabled: enabled && meetingSessionIds.length > 0,
    retry: false,
    staleTime: 30_000,
    refetchOnWindowFocus: false,
    refetchOnReconnect: false
  });
  const organizedSessions = new Set(
    (meetingRecords.data?.items ?? [])
      .filter((item) => item.status === '已整理')
      .map((item) => item.sessionId)
  );
  const accessDenied =
    !enabled ||
    (pending.error instanceof ApiError && [401, 403, 404].includes(pending.error.status));
  const pendingRows = accessDenied ? [] : (pending.data?.pages.flatMap((page) => page.todos) ?? []);
  const todos =
    manual.data?.pages
      .flatMap((page) => page.todos)
      .filter((todo) => !todo.completed && todo.details?.status !== 'cancelled') ?? [];
  const activeAgents = running.data?.agents ?? [];
  const incomplete = pending.data?.pages.some((page) => page.failed);
  const partialTodos = manual.hasNextPage || pending.hasNextPage || incomplete;
  const todosLoaded = manual.data && pending.data;
  const refreshAttention = async () => {
    await Promise.all(
      ['pending', 'agenda', 'running'].map((source) =>
        client.invalidateQueries({ queryKey: [...prefix, source] })
      )
    );
  };
  const taskCount = activeAgents.reduce((total, agent) => total + agent.taskCount, 0);
  const sources = agenda.data?.sources.filter((source) => source.enabled) ?? [];
  const sourceIssues = sources.filter(
    (source) =>
      source.connection === 'error' || source.connection === 'disconnected' || source.syncError
  );
  const hasAgenda = sources.length > 0 || eligible.length > 0;
  const closeAdding = () => {
    setAdding(false);
    requestAnimationFrame(() => createTrigger.current?.focus());
  };
  const error = (
    query: { isError: boolean; isFetching: boolean; refetch: () => unknown },
    text: string
  ) =>
    query.isError && (
      <LoadFailure
        title={interfaceCopy(text)}
        onRetry={query.refetch}
        isFetching={query.isFetching}
      />
    );
  const eventCard = ({ event, members }: (typeof groups)[number]) => {
    const sessionId =
      event.meetingBinding?.state === 'ready' ? event.meetingBinding.sessionId : undefined;
    return (
      <MeetingAgendaCard
        event={event}
        layout="home"
        source={agenda.data?.sources.find((source) => source.id === event.sourceId)}
        providers={members
          .map(
            (member) =>
              agenda.data?.sources.find((source) => source.id === member.sourceId)?.provider
          )
          .filter((provider): provider is AgendaProvider => !!provider)}
        nativeLaunch={agendaCapability.data?.nativeLaunch}
        meetingSession={agendaCapability.data?.meetingSession}
        busy={agendaCapability.isPending}
        title={
          <Link to={`/session/agenda?event=${encodeURIComponent(event.id)}`}>{event.title}</Link>
        }
      >
        {sessionId && organizedSessions.has(sessionId) && (
          <Link to={`/session/${encodeURIComponent(sessionId)}?meeting=1&agenda=1`}>
            {interfaceCopy('会议纪要')}
          </Link>
        )}
        {sessionId && (
          <Link to={`/session/${encodeURIComponent(sessionId)}`}>{interfaceCopy('会议会话')}</Link>
        )}
      </MeetingAgendaCard>
    );
  };
  const timeline = (items: typeof groups) => (
    <ul className="home-planner-rows">
      {items.map((item) => (
        <li key={item.event.id}>{eventCard(item)}</li>
      ))}
    </ul>
  );
  const singleDay = focusDays.length === 1 ? focusDays[0] : undefined;
  const singleDate = singleDay ? new Date(`${singleDay}T12:00:00`) : undefined;
  const scheduleTitle =
    showWeek || !weekIncludesToday
      ? interfaceCopy('接下来')
      : !singleDate || singleDay === today
        ? interfaceCopy('今天的安排')
        : `${singleDate.toLocaleDateString(interfaceLocale(), { month: 'long', day: 'numeric' })} ${singleDate.toLocaleDateString(interfaceLocale(), { weekday: 'long' })}`;
  const schedule = (
    <div className="home-main-column">
      <div className="workspace-home-scroll">
        <section className="home-planner" aria-labelledby="home-schedule-heading">
          <header className="home-section-header home-calendar-header">
            <h2 id="home-schedule-heading">{scheduleTitle}</h2>
            <div className="home-section-actions">
              <Link className="home-calendar-manage" to="/session/agenda">
                {interfaceCopy('全部日程')}
              </Link>
            </div>
          </header>
          {enabled && !agenda.isError && (
            <HomeCalendar
              events={eligible.map((group) => group.event)}
              start={start}
              today={today}
              selected={selectedDate}
              onSelect={(day) => change({ homeDay: day, homeSpan: undefined })}
              onStart={(day) => change({ homeStart: day, homeDay: undefined, homeSpan: undefined })}
            />
          )}
          {agenda.error instanceof ApiError && agenda.error.status === 409 ? (
            <p className="home-section-status">
              <Link to="/market/plugins?plugin=%40keeco%2Fplugins%2Fagenda">
                {interfaceCopy('查看日程状态')}
              </Link>
            </p>
          ) : (
            error(agenda, '日程读取失败')
          )}
          {!!sourceIssues.length && (
            <StatusNotice as="div" tone="error" className="home-source-issues" role="alert">
              {sourceIssues.map((source) => (
                <div key={source.id}>
                  <strong>{source.label}</strong>
                  <AgendaSourceStatus source={source} />
                </div>
              ))}
              <Link to="/session/agenda?tab=sources">{interfaceCopy('处理日历来源')}</Link>
            </StatusNotice>
          )}
          {agenda.isPending && enabled && (
            <ContentState
              busy
              title={interfaceCopy('正在读取日程…')}
              className="home-section-status"
            />
          )}
          {!enabled && (
            <GuestAccessEmpty variant="rail" description={interfaceCopy('登录后查看日程')} />
          )}
          {dated.map((group) => (
            <section className="home-day-group" aria-label={group.day} key={group.day}>
              {focusDays.length > 1 && (
                <p className="home-day-heading">
                  {group.day === today
                    ? interfaceCopy('今天')
                    : group.day === tomorrow
                      ? interfaceCopy('明天')
                      : new Date(group.day + 'T12:00:00').toLocaleDateString(interfaceLocale(), {
                          month: 'long',
                          day: 'numeric'
                        })}
                  <span>
                    {' · '}
                    {new Date(group.day + 'T12:00:00').toLocaleDateString(
                      interfaceLocale(),
                      group.day === today || group.day === tomorrow
                        ? { month: 'long', day: 'numeric' }
                        : { weekday: 'short' }
                    )}
                  </span>
                </p>
              )}
              {timeline(group.groups)}
            </section>
          ))}
          {!!undatedEvents.length && (
            <section className="home-day-group" aria-label={interfaceCopy('待安排')}>
              <p className="home-day-heading">{interfaceCopy('待安排')}</p>
              {timeline(undatedEvents)}
            </section>
          )}
          {agenda.data && !agenda.isError && !sourceIssues.length && !visibleEvents.length && (
            <div className="home-empty home-agenda-empty">
              <StatusNotice as="p" tone={!hasAgenda ? 'neutral' : 'info'}>
                {interfaceCopy(
                  !hasAgenda
                    ? '暂无日程'
                    : focusDays.length === 1
                      ? '当天没有日程'
                      : focusDays.length > 2
                        ? '这7天没有日程'
                        : '这两天没有日程'
                )}
              </StatusNotice>
              {!hasAgenda && <Link to="/session/agenda">{interfaceCopy('新建日程')}</Link>}
              {hasAgenda && focusDays.length < 7 && (
                <Button onClick={() => change({ homeDay: undefined, homeSpan: 'week' })}>
                  {interfaceCopy('查看这7天')}
                </Button>
              )}
            </div>
          )}
        </section>
      </div>
    </div>
  );
  const attention = (
    <section className="home-attention" aria-labelledby="home-attention-heading">
      <header className="home-section-header home-attention-header">
        <h2 id="home-attention-heading">{interfaceCopy('等你处理')}</h2>
        <Button ref={todosTrigger} onClick={() => setTodosOpen(true)} disabled={!enabled}>
          {interfaceCopy('全部待办')}
        </Button>
      </header>
      <div className="home-add-todo">
        <Button
          ref={createTrigger}
          disabled={!enabled}
          icon={<Plus size={16} aria-hidden />}
          onClick={() => setAdding(true)}
        >
          {interfaceCopy('新增待办')}
        </Button>
      </div>
      <div className="home-attention-scroll">
        <HomeTodos
          identity={identity}
          enabled={enabled}
          adding={adding}
          onClose={closeAdding}
          showCompleted={false}
        />
        {pending.isPending && enabled && (
          <ContentState
            busy
            title={interfaceCopy('正在读取待处理事项…')}
            className="home-section-status"
          />
        )}
        {error(pending, '待处理事项加载失败')}
        {!accessDenied && incomplete && !pending.isError && (
          <LoadFailure
            title={interfaceCopy('部分待处理事项未能加载')}
            onRetry={pending.refetch}
            isFetching={pending.isFetching}
          />
        )}
        {!!pendingRows.length && (
          <ul className="home-list home-pending-list">
            {pendingRows.map((todo, index) => (
              <li
                className={index === 0 ? 'home-attention-featured' : undefined}
                key={todo.sessionId + ':' + todo.itemId}
              >
                <HomeAttentionCard todo={todo} onChanged={refreshAttention} preview />
              </li>
            ))}
          </ul>
        )}
        {pending.hasNextPage && (
          <Button disabled={pending.isFetching} onClick={() => void pending.fetchNextPage()}>
            {interfaceCopy('加载更多')}
          </Button>
        )}
        {todosLoaded &&
          !manual.isError &&
          !pending.isError &&
          !todos.length &&
          !pendingRows.length &&
          !partialTodos &&
          !adding && (
            <div className="home-empty home-attention-empty">
              <p>{interfaceCopy('暂时没有需要你处理的事项')}</p>
            </div>
          )}
      </div>
      {(!!activeAgents.length || running.isError) && (
        <section className="home-running-preview" aria-label={interfaceCopy('运行任务')}>
          <h2>{interfaceCopy('正在运行')}</h2>
          <div className="home-execution-status">
            {error(running, '执行状态读取失败')}
            {!running.isError && (
              <span>{interfaceCopy('{{count}} 项任务正在运行', { count: taskCount })}</span>
            )}
            {running.data && (
              <time dateTime={running.data.observedAt}>
                {interfaceCopy('更新于 {{time}}', {
                  time: formatFullDateTime(running.data.observedAt)
                })}
              </time>
            )}
            <Button
              ref={recordsTrigger}
              color="primary"
              onClick={() => setRecordsOpen(true)}
              aria-haspopup="dialog"
              aria-expanded={recordsOpen}
            >
              {interfaceCopy('查看任务')}
              <ChevronRight size={15} aria-hidden />
            </Button>
          </div>
          {!!activeAgents.length && (
            <HomeRunningAgents agents={activeAgents} inline maxSessions={3} />
          )}
        </section>
      )}
    </section>
  );
  if (todosOpen)
    return (
      <section
        className="keeco-todo-page"
        aria-label={interfaceCopy('全部待办')}
        onKeyDown={(event) => {
          if (
            event.key === 'Escape' &&
            !event.defaultPrevented &&
            !event.nativeEvent.isComposing &&
            event.target instanceof Element &&
            event.currentTarget.contains(event.target) &&
            !event.target.closest('[aria-haspopup], [aria-expanded="true"], input, textarea')
          ) {
            event.stopPropagation();
            setTodosOpen(false);
            requestAnimationFrame(() => todosTrigger.current?.focus());
          }
        }}
      >
        <HomeTodos
          identity={identity}
          enabled={enabled}
          adding={false}
          onClose={() => {}}
          onBack={() => {
            setTodosOpen(false);
            requestAnimationFrame(() => todosTrigger.current?.focus());
          }}
        />
        {error(pending, '待处理事项加载失败')}
        {!!pendingRows.length && (
          <ul className="home-list home-pending-list">
            {pendingRows.map((todo) => (
              <li key={todo.sessionId + ':' + todo.itemId}>
                <HomeAttentionCard todo={todo} onChanged={refreshAttention} />
              </li>
            ))}
          </ul>
        )}
        {!accessDenied && incomplete && !pending.isError && (
          <LoadFailure
            title={interfaceCopy('部分待处理事项未能加载')}
            onRetry={pending.refetch}
            isFetching={pending.isFetching}
          />
        )}

        {pending.hasNextPage && (
          <Button disabled={pending.isFetching} onClick={() => void pending.fetchNextPage()}>
            {interfaceCopy('加载更多')}
          </Button>
        )}
        {manual.isSuccess &&
          pending.isSuccess &&
          !partialTodos &&
          !pendingRows.length &&
          !manual.data.pages.some((page) => page.todos.length) && (
            <StatusNotice as="p" tone="neutral">
              {interfaceCopy('暂无待办')}
            </StatusNotice>
          )}
      </section>
    );
  return (
    <>
      <header className="home-focus-bar">
        <h1>{interfaceCopy('首页')}</h1>
        <time dateTime={today}>
          {now.toLocaleDateString(interfaceLocale(), { month: 'long', day: 'numeric' })}
          {' · '}
          {now.toLocaleDateString(interfaceLocale(), { weekday: 'short' })}
        </time>
      </header>
      <div className="home-dashboard-columns">
        {compact ? (
          <>
            {attention}
            {schedule}
          </>
        ) : (
          <>
            {schedule}
            {attention}
          </>
        )}
      </div>
      <Drawer
        title={interfaceCopy('运行中')}
        open={recordsOpen}
        overlaySize="standard"
        onClose={() => setRecordsOpen(false)}
        afterOpenChange={(open) => {
          if (!open) recordsTrigger.current?.focus();
        }}
      >
        <HomeRunningAgentScope originalApps={running.data?.originalApps ?? []} />
        {running.data && (
          <time className="home-running-observed" dateTime={running.data.observedAt}>
            {interfaceCopy('更新于 {{time}}', {
              time: formatFullDateTime(running.data.observedAt)
            })}
          </time>
        )}
        {error(running, '执行状态读取失败')}
        {!running.isError && <HomeRunningAgents agents={activeAgents} inline />}
      </Drawer>
    </>
  );
}
