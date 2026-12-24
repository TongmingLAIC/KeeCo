import { ContentState } from '@keeco/components/basic/ContentState';
import { GuestAccessEmpty } from '@keeco/components/advanced/auth/GuestAccess';
import { LoadFailure } from '@keeco/components/basic/LoadFailure';
import { StatusNotice } from '@keeco/components/basic/StatusNotice';
import { Link, useSearchParams } from 'react-router-dom';
import { useQuery } from '@tanstack/react-query';
import {
  dateKey,
  type DashboardScope,
  type DashboardSection
} from '@keeco/shared/pluginUI/homeDashboard';
import { interfaceCopy } from '@keeco/shared/interfaceCopy';
import { interfaceLocale } from '@keeco/shared/interfaceLocale';
import { Button } from '@keeco/components/basic';
import { apiGet, ApiError } from '@keeco/shared/api';
import {
  type AgendaCapabilities,
  type AgendaProvider,
  type AgendaSnapshot,
  type MeetingCatalog
} from '@keeco/contracts';
import { HomeCalendar, eventOnDate, validHomeDate, weekDates, weekStart } from './HomeCalendar';
import { MeetingAgendaCard, AgendaSourceStatus } from './index';
import { groupAgendaOccurrences } from '../occurrences';

import './HomeAgenda.css';

export const useAgendaOverview: DashboardSection['useOverview'] = ({
  identity,
  enabled,
  today
}) => {
  const [params, setParams] = useSearchParams();
  const selectedDate = validHomeDate(params.get('homeDay'));
  const start = validHomeDate(params.get('homeStart')) ?? weekStart(selectedDate ?? today);
  const days = weekDates(start);
  const prefix = ['home-dashboard', identity];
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
  const sources = agenda.data?.sources.filter((source) => source.enabled) ?? [];
  const sourceIssues = sources.filter(
    (source) =>
      source.connection === 'error' || source.connection === 'disconnected' || source.syncError
  );
  const hasAgenda = sources.length > 0 || eligible.length > 0;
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
    <ul className="home-list home-planner-rows">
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
  return (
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
            agenda.isError && (
              <LoadFailure
                title={interfaceCopy('日程读取失败')}
                onRetry={agenda.refetch}
                isFetching={agenda.isFetching}
              />
            )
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
};
export function AgendaSummary({ identity, enabled }: DashboardScope) {
  const [params, setParams] = useSearchParams();
  const calendar = useQuery({
    queryKey: ['home-dashboard', identity, 'agenda'],
    queryFn: ({ signal }) => apiGet<AgendaSnapshot>('/api/v1/meeting-agenda', { signal }),
    enabled,
    retry: false
  });
  const today = dateKey(new Date()),
    day = validHomeDate(params.get('homeDay')) ?? today,
    start = validHomeDate(params.get('homeStart')) ?? weekStart(day);
  const sources = new Map(calendar.data?.sources.map((source) => [source.id, source]));
  const occurrences = calendar.data
    ? groupAgendaOccurrences(calendar.data.events, calendar.data.sources).filter(
        ({ event }) =>
          event.status === 'scheduled' &&
          !event.calendarMissing &&
          sources.get(event.sourceId)?.enabled
      )
    : [];
  const events = occurrences.map(({ event }) => event);
  const dayOccurrences = occurrences.filter(({ event }) => eventOnDate(event, day));
  return (
    <section className="home-planner" aria-label="日程安排">
      <header className="home-section-header">
        <h2>{day === today ? '今天的安排' : day}</h2>
        <Link to="/session/agenda">全部日程</Link>
        <Link to="/session/agenda?create=1">新增日程</Link>
      </header>
      <HomeCalendar
        events={events}
        start={start}
        today={today}
        selected={day}
        onSelect={(value) =>
          setParams((old) => {
            const next = new URLSearchParams(old);
            if (value) next.set('homeDay', value);
            else next.delete('homeDay');
            return next;
          })
        }
        onStart={(value) =>
          setParams((old) => {
            const next = new URLSearchParams(old);
            next.set('homeStart', value);
            next.set('homeDay', value);
            return next;
          })
        }
      />
      {enabled && calendar.isPending && <ContentState busy title={'正在读取日程…'} />}
      {calendar.isError && (
        <StatusNotice as="p" tone="error" role="alert">
          日程读取失败<Button onClick={() => void calendar.refetch()}>重试</Button>
        </StatusNotice>
      )}
      {calendar.isSuccess && !dayOccurrences.length && (
        <StatusNotice as="p" tone="neutral">
          暂无日程
        </StatusNotice>
      )}
      {dayOccurrences.map(({ event, members }) => (
        <MeetingAgendaCard
          key={event.id}
          event={event}
          providers={members.map((member) => sources.get(member.sourceId)!.provider)}
          source={sources.get(event.sourceId)}
          layout="row"
          title={<Link to={'/session/agenda?event=' + event.id}>{event.title}</Link>}
        />
      ))}
    </section>
  );
}
