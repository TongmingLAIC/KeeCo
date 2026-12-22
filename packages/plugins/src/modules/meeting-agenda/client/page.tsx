import { useMobilePageChrome } from '@keeco/components/mobile/MobileShell';
import { useMobileForm } from '@keeco/shared/hooks/useMobileForm';
import { MobileTopBar } from '@keeco/components/mobile/MobileTopBar';
import { MobileAgendaList, useCalendarActions } from './mobile-agenda';
import { IconButton } from '@keeco/components/basic/Controls';
import { RefreshCw } from 'lucide-react';
import { ContentState } from '@keeco/components/basic/ContentState';
import { StatusNotice } from '@keeco/components/basic/StatusNotice';
import { interfaceCopy, useInterfaceLanguage } from '@keeco/shared/interfaceCopy';
import { ListItemButton } from '@keeco/components/basic/ListItemButton';
import { PersonalEventDialog } from './personal-event';
import { ManualEventDialog } from './manual-event';
import { ScheduleDetail } from './schedule-detail';
import type { AgendaRecordingRequest } from './recording-request';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  supportedAgendaProviders,
  todoWallTime,
  type AgendaEvent,
  type AgendaProvider,
  type AgendaSource,
  type AgendaSnapshot
} from '@keeco/contracts';
import type { AgendaCapabilities } from '@keeco/contracts';
import { Button, Dropdown, InlineTabs, Select } from '@keeco/components/basic';
import { BrandLogoAvatar } from '@keeco/components/basic/BrandLogoAvatar';
import { marketDetailOrigin } from '@keeco/components/advanced/market/MarketDetailBack';
import { capabilityHref } from '@keeco/shared/pluginUI/catalogLinks';
import { apiGet, apiCommand } from '@keeco/shared/api/client';
import { resolveCommunicationLogo } from '@keeco/shared/brandLogos';
import { CalendarConnectionDialog } from './calendar-connection';
import { CaldavConnectionDialog } from './caldav-connection';
import { TencentConnectionDialog } from './tencent-connection';
import { InvitationDialog } from './invitation';
import { agendaHasEnded as hasEnded } from './card';
import { groupAgendaOccurrences } from '../occurrences';
import { AgendaProviderLabel } from './provider-label';
import { AgendaSourceStatus } from './source-status';
import { AlertCircle, CalendarDays, ChevronLeft, ChevronRight } from 'lucide-react';
import { useLocation, useNavigate, useSearchParams } from 'react-router-dom';
import {
  addDays,
  agendaSourceName,
  agendaZoneCaption,
  clock,
  dayHeading,
  dateNumber,
  eventDateKey,
  validAgendaDay,
  monthDay,
  monthTitle,
  observedLabel,
  viewerZone,
  weekdayLabel,
  weekStart
} from './schedule-format';

const path = '/api/v1/meeting-agenda';
const message = (cause: unknown) =>
  cause instanceof Error && cause.message !== 'Request could not be completed'
    ? cause.message
    : interfaceCopy('日程操作失败，请重试。');

function sourceProblem(source: AgendaSource, installed = false) {
  if (!source.enabled) return 'off' as const;
  if (source.syncErrorKind === 'authorization') return 'authorization' as const;
  if (source.syncErrorKind || source.syncError || source.connection === 'error')
    return 'sync' as const;
  if (installed && !source.lastSyncedAt) return 'pending' as const;
  if (source.connection === 'disconnected') return 'authorization' as const;
  return 'ok' as const;
}

export default function AgendaPage({
  assertActive,
  onOpenSession,
  onRecord,
  embedded = false,
  tabParam = 'tab',
  focusEventId
}: {
  embedded?: boolean;
  tabParam?: 'tab' | 'agendaTab';
  focusEventId?: string;
  assertActive: () => void;
  onOpenSession?: (sessionId: string) => void;
  onRecord?: (sessionId: string, request: AgendaRecordingRequest) => void;
}) {
  useInterfaceLanguage();
  const navigate = useNavigate();
  const mobile = useMobileForm();
  const deviceActions = useCalendarActions(mobile);
  const location = useLocation();
  const routeState = location.state;
  const [params, setParams] = useSearchParams();
  const [snapshot, setSnapshot] = useState<AgendaSnapshot>();
  const [syncingSourceId, setSyncingSourceId] = useState<string>();
  const [capabilities, setCapabilities] = useState<AgendaCapabilities>();
  const [due, setDue] = useState<AgendaEvent[]>([]);
  const [error, setError] = useState('');
  const [readError, setReadError] = useState('');
  const [remindersUnavailable, setRemindersUnavailable] = useState(false);
  const [busy, setBusy] = useState(false);
  const [connectionForm, setConnectionForm] = useState<'feishu' | 'tencent-meeting'>();
  const [importForm, setImportForm] = useState(false);
  const [editing, setEditing] = useState<AgendaEvent>();
  const [dismissedFocus, setDismissedFocus] = useState<string>();
  const zone = viewerZone();
  const today = todoWallTime(new Date().toISOString(), zone.zone).slice(0, 10);
  const dayParam = params.get('day');
  const weekParam = params.get('week');
  const selected = validAgendaDay(dayParam)
    ? dayParam
    : validAgendaDay(weekParam)
      ? weekParam
      : today;
  const week = weekStart(selected);
  const span = params.get('span') === '1' ? 1 : 7;
  const rangeStart = span === 1 || mobile ? selected : week;
  const requestedCalendar = params.get('calendar');
  const calendarFilter = snapshot?.sources.some((source) => source.id === requestedCalendar)
    ? requestedCalendar!
    : 'all';
  const tab = params.get(tabParam) === 'sources' ? 'sources' : 'events';
  const manualForm = params.get('create') === '1';
  const requestedEvent =
    params.get('event') ||
    params.get('agendaEvent') ||
    (focusEventId && focusEventId !== dismissedFocus ? focusEventId : undefined);
  const rangeEnd = addDays(rangeStart, span);
  const visibleEvents = useMemo(() => {
    if (!snapshot) return [];
    return groupAgendaOccurrences(snapshot.events, snapshot.sources)
      .map((group) => ({
        ...group,
        event:
          calendarFilter === 'all'
            ? group.event
            : (group.members.find((member) => member.sourceId === calendarFilter) ?? group.event)
      }))
      .filter((group) => {
        if (
          calendarFilter !== 'all' &&
          !group.members.some((member) => member.sourceId === calendarFilter)
        )
          return false;
        if (
          group.event.status === 'cancelled' ||
          snapshot.sources.some((source) => source.id === group.event.sourceId && !source.enabled)
        )
          return false;
        const key = eventDateKey(group.event, zone.zone);
        if (!key) return true;
        const end =
          group.event.calendarDates?.end ??
          (group.event.endsAt && Date.parse(group.event.endsAt) > Date.parse(group.event.startsAt!)
            ? addDays(
                todoWallTime(
                  new Date(Date.parse(group.event.endsAt) - 1).toISOString(),
                  zone.zone
                ).slice(0, 10),
                1
              )
            : addDays(key, 1));
        return key < rangeEnd && end > rangeStart;
      })
      .sort(
        (a, b) =>
          (a.event.startsAt ?? '').localeCompare(b.event.startsAt ?? '') ||
          a.event.id.localeCompare(b.event.id)
      );
  }, [snapshot, calendarFilter, rangeStart, rangeEnd, zone.zone]);
  const groups = useMemo(() => {
    const map = new Map<string, typeof visibleEvents>();
    for (const group of visibleEvents) {
      const start = eventDateKey(group.event, zone.zone);
      const key = start && start < rangeStart ? rangeStart : (start ?? 'undated');
      map.set(key, [...(map.get(key) ?? []), group]);
    }
    return [...map.entries()];
  }, [visibleEvents, zone.zone, rangeStart]);
  const selectedEvent = snapshot?.events.find((event) => event.id === requestedEvent);
  const mounted = useRef(true);
  const pending = useRef(false);
  const scroller = useRef<HTMLDivElement>(null);
  const readSequence = useRef(0);
  const replaceParams = useCallback(
    (mutate: (next: URLSearchParams) => void) => {
      setParams(
        (previous) => {
          const next = new URLSearchParams(previous);
          mutate(next);
          return next;
        },
        { replace: true }
      );
    },
    [setParams]
  );
  const refresh = useCallback(async () => {
    assertActive();
    const sequence = ++readSequence.current;
    const [next, reminders, capability] = await Promise.all([
      apiGet<AgendaSnapshot>(path, { query: { from: rangeStart, until: rangeEnd } }),
      apiGet<{ events: AgendaEvent[] }>(`${path}/due`).catch((cause) => {
        if (!mobile) throw cause;
        return undefined;
      }),
      apiGet<AgendaCapabilities>(`${path}/capability`)
    ]);
    if (mounted.current && sequence === readSequence.current) {
      setReadError('');
      setSnapshot(next);
      setDue(reminders?.events ?? []);
      setRemindersUnavailable(!reminders);
      setCapabilities(capability);
    }
  }, [assertActive, rangeStart, rangeEnd, mobile]);
  useEffect(() => {
    mounted.current = true;
    let loading = false;
    let stopped = false;
    const load = async () => {
      if (loading || document.visibilityState === 'hidden') return;
      loading = true;
      try {
        await refresh();
      } catch (cause) {
        if (!stopped && mounted.current) setReadError(message(cause));
      } finally {
        loading = false;
      }
    };
    void load();
    const interval = window.setInterval(() => void load(), 30_000);
    document.addEventListener('visibilitychange', load);
    return () => {
      mounted.current = false;
      stopped = true;
      window.clearInterval(interval);
      document.removeEventListener('visibilitychange', load);
    };
  }, [refresh]);
  useEffect(() => {
    const node = scroller.current;
    if (!node) return;
    const saved = window.sessionStorage.getItem('keeco-agenda-scroll');
    if (saved) node.scrollTop = Number(saved);
    const onScroll = () =>
      window.sessionStorage.setItem('keeco-agenda-scroll', String(node.scrollTop));
    node.addEventListener('scroll', onScroll, { passive: true });
    return () => node.removeEventListener('scroll', onScroll);
  }, []);
  async function run(action: () => Promise<void>) {
    if (pending.current) return;
    pending.current = true;
    setBusy(true);
    setError('');
    try {
      assertActive();
      await action();
      if (mounted.current) await refresh();
    } catch (cause) {
      if (mounted.current) {
        try {
          await refresh();
        } catch {
          /* Keep the current list when refresh itself fails. */
        }
        if (mounted.current) setError(message(cause));
      }
    } finally {
      pending.current = false;
      if (mounted.current) setBusy(false);
    }
  }
  function openEvent(id: string) {
    setParams(
      (previous) => {
        const next = new URLSearchParams(previous);
        next.set('event', id);
        next.delete('agendaEvent');
        return next;
      },
      { state: { agendaList: true } }
    );
  }
  function closeEvent() {
    setEditing(undefined);
    if (focusEventId) setDismissedFocus(focusEventId);
    if (routeState?.agendaList) void navigate(-1);
    else
      replaceParams((next) => {
        next.delete('event');
        next.delete('agendaEvent');
      });
    window.setTimeout(() => {
      document.getElementById('agenda-event-' + (requestedEvent ?? ''))?.focus();
    }, 0);
  }
  const localSource = snapshot?.sources.find((source) => source.provider === 'keeco');
  const localName = agendaSourceName(localSource ?? { provider: 'keeco', label: 'KeeCo 日程' });
  const installedFeishu = (source: AgendaSource) =>
    !!capabilities?.installedCalendarSources &&
    source.provider === 'feishu' &&
    source.connection !== 'manual' &&
    !source.providerCalendar;
  const canSync = (source: AgendaSource) => !!source.providerCalendar || installedFeishu(source);
  const openPlugin = (provider: AgendaProvider) => {
    const plugin = provider === 'feishu' ? '@keeco/plugins/feishu' : '@keeco/plugins/agenda';
    void navigate(capabilityHref(new URLSearchParams(), { plugin }, '/market/plugins'), {
      state: marketDetailOrigin(location)
    });
  };
  const connect = (provider: 'feishu' | 'tencent-meeting') => {
    if (provider === 'feishu' && capabilities?.installedCalendarSources) openPlugin(provider);
    else setConnectionForm(provider);
  };
  const failed = (snapshot?.sources ?? []).filter((source) => {
    const problem = sourceProblem(source, installedFeishu(source));
    return problem === 'authorization' || problem === 'sync';
  });
  const retryable = failed.filter(
    (source) => canSync(source) && sourceProblem(source, installedFeishu(source)) === 'sync'
  );
  const days = Array.from({ length: 7 }, (_, index) => addDays(week, index));
  const sources = [...(snapshot?.sources ?? [])].sort(
    (a, b) =>
      Number(b.provider === 'keeco') - Number(a.provider === 'keeco') ||
      agendaSourceName(a).localeCompare(agendaSourceName(b), 'zh')
  );
  const shownSources =
    localSource || !capabilities?.manualCreate || !snapshot
      ? sources
      : [
          {
            id: 'local',
            provider: 'keeco' as const,
            label: interfaceCopy('我的日程'),
            enabled: true,
            connection: 'manual' as const,
            createdAt: ''
          },
          ...sources
        ];
  const top = {
    title: interfaceCopy(tab === 'events' ? '我的日程' : '日历来源'),
    back: {
      onBack: () => {
        if (tab === 'sources') replaceParams((next) => next.delete(tabParam));
        else if (window.history.state?.idx > 0) void navigate(-1);
        else void navigate('/');
      }
    },
    actions: (
      <IconButton
        label={interfaceCopy('刷新')}
        icon={<RefreshCw size={18} aria-hidden />}
        disabled={busy}
        onClick={() => void run(async () => {})}
      />
    )
  };
  const { hoisted, chrome } = useMobilePageChrome(top, mobile);
  return (
    <section
      className={`keeco-agenda${embedded ? ' keeco-agenda-embedded' : ''}`}
      data-mobile={mobile}
      aria-label={interfaceCopy('日程')}
    >
      {mobile ? (
        hoisted ? (
          chrome
        ) : (
          <MobileTopBar {...top} />
        )
      ) : (
        <header className="keeco-agenda-header">
          <Button
            type="text"
            aria-label={interfaceCopy('返回')}
            icon={<ChevronLeft size={20} aria-hidden />}
            onClick={() => {
              if (window.history.length > 1) navigate(-1);
              else void navigate('/session');
            }}
          />
          <h1>{interfaceCopy('日程')}</h1>
          <div className="keeco-agenda-header-actions">
            {tab === 'events' && (
              <Button
                variant="outlined"
                disabled={!capabilities?.textParsing}
                onClick={() => setImportForm(true)}
              >
                {interfaceCopy('文本生成日程')}
              </Button>
            )}
            <Button type="text" disabled={busy} onClick={() => void run(async () => {})}>
              {interfaceCopy('刷新')}
            </Button>
            {tab === 'events' && (
              <Button
                type="primary"
                disabled={!capabilities?.manualCreate || localSource?.enabled === false}
                onClick={() => replaceParams((next) => next.set('create', '1'))}
              >
                {interfaceCopy('新建日程')}
              </Button>
            )}
          </div>
        </header>
      )}
      <div className="keeco-agenda-body" ref={scroller}>
        {(error || readError) && (
          <StatusNotice as="p" tone="error" role="alert">
            {error || readError}
          </StatusNotice>
        )}
        {mobile && remindersUnavailable && !readError && (
          <StatusNotice as="p" role="status" tone="warning">
            {interfaceCopy('暂时无法读取日程提醒，请刷新重试。')}
          </StatusNotice>
        )}
        {mobile &&
          manualForm &&
          capabilities &&
          (!capabilities.manualCreate || localSource?.enabled === false) && (
            <StatusNotice as="div" role="status" tone="warning">
              {interfaceCopy('当前日历无法新增日程。')}
              <Button
                type="text"
                onClick={() =>
                  replaceParams((next) => {
                    next.delete('create');
                    next.set(tabParam, 'sources');
                  })
                }
              >
                {interfaceCopy('日历来源')}
              </Button>
            </StatusNotice>
          )}
        {!busy && !readError && requestedEvent && snapshot && !selectedEvent && (
          <StatusNotice as="p" tone="warning" role="alert">
            {interfaceCopy('日程已不可用。')}
          </StatusNotice>
        )}
        {mobile && tab === 'events' ? (
          <>
            {!snapshot && !readError && (
              <ContentState busy title={interfaceCopy('正在加载日程…')} />
            )}
            <MobileAgendaList
              day={selected}
              today={today}
              zone={zone.zone}
              groups={groups}
              onEvent={openEvent}
              onSources={() => replaceParams((next) => next.set(tabParam, 'sources'))}
              onDate={(date, days) =>
                replaceParams((next) => {
                  next.set('day', date);
                  next.set('span', String(days));
                  next.delete('week');
                  next.delete('event');
                  next.delete('agendaEvent');
                })
              }
              canRead={deviceActions.includes('calendar.list')}
              filter={calendarFilter}
              sources={sources}
              failed={!!failed.length}
              span={span}
              loading={!snapshot}
              onFilter={(source) =>
                replaceParams((next) => {
                  if (source === 'all') next.delete('calendar');
                  else next.set('calendar', source);
                })
              }
            />
            {capabilities?.textParsing && (
              <Button type="text" onClick={() => setImportForm(true)}>
                {interfaceCopy('文本生成日程')}
              </Button>
            )}
          </>
        ) : (
          <InlineTabs
            activeKey={tab}
            onChange={(next) =>
              replaceParams((query) => {
                query.set(tabParam, next);
              })
            }
            items={[
              {
                key: 'events',
                label: interfaceCopy('日程列表'),
                children: (
                  <div className="keeco-agenda-list">
                    <p className="keeco-agenda-month">{monthTitle(selected)}</p>
                    <div
                      className="keeco-agenda-week"
                      role="group"
                      aria-label={interfaceCopy('日期')}
                    >
                      <Button
                        type="text"
                        aria-label={interfaceCopy('前7天')}
                        icon={<ChevronLeft size={18} aria-hidden />}
                        onClick={() =>
                          replaceParams((next) => {
                            const start = addDays(week, -7);
                            next.set('week', start);
                            next.set('day', start);
                          })
                        }
                      />
                      <div className="keeco-agenda-days">
                        {days.map((day, index) => (
                          <div key={day} className="keeco-agenda-day">
                            <span>{weekdayLabel(day)}</span>
                            <Button
                              type={day === selected ? 'primary' : 'text'}
                              aria-pressed={day === selected}
                              aria-current={day === today ? 'date' : undefined}
                              aria-label={dayHeading(day, today)}
                              onClick={() =>
                                replaceParams((next) => {
                                  next.set('day', day);
                                  next.set('week', week);
                                })
                              }
                              onKeyDown={(keyEvent) => {
                                const target =
                                  keyEvent.key === 'ArrowRight'
                                    ? index + 1
                                    : keyEvent.key === 'ArrowLeft'
                                      ? index - 1
                                      : -1;
                                if (target >= 0 && target < 7) {
                                  keyEvent.preventDefault();
                                  (
                                    keyEvent.currentTarget.parentElement?.parentElement?.children[
                                      target
                                    ]?.querySelector('button') as HTMLButtonElement | null
                                  )?.focus();
                                }
                              }}
                            >
                              {dateNumber(day)}
                            </Button>
                          </div>
                        ))}
                      </div>
                      <Button
                        type="text"
                        aria-label={interfaceCopy('后7天')}
                        icon={<ChevronRight size={18} aria-hidden />}
                        onClick={() =>
                          replaceParams((next) => {
                            const start = addDays(week, 7);
                            next.set('week', start);
                            next.set('day', start);
                          })
                        }
                      />
                    </div>
                    <div className="keeco-agenda-range">
                      <strong>
                        {span === 1
                          ? monthDay(selected)
                          : `${monthDay(week)} — ${monthDay(addDays(week, 6))}`}
                      </strong>
                      <div className="keeco-agenda-filters">
                        <Select
                          aria-label={interfaceCopy('筛选日历')}
                          value={calendarFilter}
                          options={[
                            { value: 'all', label: interfaceCopy('全部日历') },
                            ...(snapshot?.sources ?? []).map((source) => ({
                              value: source.id,
                              label: agendaSourceName(source)
                            }))
                          ]}
                          onChange={(value) =>
                            replaceParams((next) => next.set('calendar', String(value)))
                          }
                        />
                        <Select
                          aria-label={interfaceCopy('时间范围')}
                          value={String(span)}
                          options={[
                            { value: '7', label: interfaceCopy('7天') },
                            { value: '1', label: interfaceCopy('1天') }
                          ]}
                          onChange={(value) =>
                            replaceParams((next) => next.set('span', String(value)))
                          }
                        />
                      </div>
                    </div>
                    <p className="keeco-agenda-zone">
                      {agendaZoneCaption(viewerZone(new Date(rangeStart + 'T12:00:00Z')))}
                    </p>
                    <div className="keeco-agenda-nav">
                      <Button
                        type="text"
                        onClick={() =>
                          replaceParams((next) => {
                            next.set('week', weekStart(today));
                            next.set('day', today);
                          })
                        }
                      >
                        {interfaceCopy('今天')}
                      </Button>
                    </div>
                    {!snapshot && !error && !readError && (
                      <ContentState busy title={interfaceCopy('正在读取日程…')} />
                    )}
                    {snapshot && groups.length === 0 && (
                      <StatusNotice as="p" tone="neutral">
                        {interfaceCopy('暂无日程')}
                      </StatusNotice>
                    )}
                    {groups.map(([day, events]) => (
                      <section
                        key={day}
                        id={'agenda-day-' + day}
                        aria-label={
                          day === 'undated' ? interfaceCopy('待定') : dayHeading(day, today)
                        }
                      >
                        <h2>
                          <CalendarDays className="keeco-list-glyph" size={20} aria-hidden />
                          {day === 'undated' ? interfaceCopy('待定') : dayHeading(day, today)}
                        </h2>
                        {events.map((group) => {
                          const event = group.event;
                          const source = snapshot?.sources.find(
                            (item) => item.id === event.sourceId
                          );
                          const providers = group.members
                            .map(
                              (member) =>
                                snapshot?.sources.find((item) => item.id === member.sourceId)
                                  ?.provider
                            )
                            .filter((provider): provider is AgendaProvider => !!provider);
                          const ended = hasEnded(event);
                          return (
                            <ListItemButton
                              id={'agenda-event-' + event.id}
                              key={event.id}
                              type="button"
                              className="keeco-agenda-event"
                              onClick={() => openEvent(event.id)}
                            >
                              <CalendarDays
                                className="keeco-list-glyph keeco-agenda-event-icon"
                                size={18}
                                aria-hidden
                              />
                              <span className="keeco-agenda-event-time">
                                {event.allDay || !event.startsAt ? (
                                  <span>
                                    {event.allDay ? interfaceCopy('全天') : interfaceCopy('待定')}
                                  </span>
                                ) : (
                                  <>
                                    <span>{clock(event.startsAt, zone.zone)}</span>
                                    {event.endsAt && <span>{clock(event.endsAt, zone.zone)}</span>}
                                  </>
                                )}
                              </span>
                              <span className="keeco-agenda-event-body">
                                <span className="keeco-agenda-event-title">{event.title}</span>
                                {event.calendarMissing && (
                                  // The agenda card and the schedule detail label
                                  // an event whose calendar was removed 暂不可用;
                                  // the list row must not read as if it were
                                  // still reachable.
                                  <span>{interfaceCopy('暂不可用')}</span>
                                )}
                                {ended && <span>{interfaceCopy('已结束')}</span>}
                                {event.location?.name && (
                                  <span className="keeco-agenda-event-meta">
                                    {event.location.name}
                                  </span>
                                )}
                                {event.participants?.length ? (
                                  // The home card and the schedule detail both
                                  // surface the participants; the list row must
                                  // not drop them.
                                  <span className="keeco-agenda-event-meta">
                                    {interfaceCopy('{{count}} 位参与人', {
                                      count: event.participants.length
                                    })}
                                  </span>
                                ) : null}
                                <span className="keeco-agenda-event-source">
                                  {group.members.length > 1 ? (
                                    <AgendaProviderLabel providers={providers} />
                                  ) : source ? (
                                    agendaSourceName(source)
                                  ) : (
                                    interfaceCopy('来源不可用')
                                  )}
                                </span>
                                {source &&
                                  (source.connection === 'disconnected' ||
                                    source.connection === 'error') && (
                                    <AgendaSourceStatus source={source} />
                                  )}
                              </span>
                              <ChevronRight
                                className="keeco-agenda-event-next"
                                size={16}
                                aria-hidden
                              />
                            </ListItemButton>
                          );
                        })}
                      </section>
                    ))}
                  </div>
                )
              },
              {
                key: 'sources',
                label: interfaceCopy('日程来源'),
                children: (
                  <div className="keeco-agenda-sources">
                    {!snapshot && !error && !readError && (
                      <ContentState busy title={interfaceCopy('正在读取日历来源…')} />
                    )}
                    {failed.length > 0 && (
                      <div className="keeco-agenda-warning" role="status">
                        <AlertCircle size={20} aria-hidden />
                        <div>
                          <p>
                            {failed.every(
                              (source) =>
                                installedFeishu(source) &&
                                source.lastSyncedAt &&
                                source.syncErrorKind === 'network'
                            )
                              ? interfaceCopy('飞书日历连接中断，当前显示上次同步的日程。')
                              : failed.every((source) => source.provider === 'feishu')
                                ? interfaceCopy('飞书日历暂时无法同步')
                                : interfaceCopy('{{v0}}暂时无法同步', {
                                    v0: failed.map((source) => agendaSourceName(source)).join('、')
                                  })}
                          </p>
                          <p>
                            {failed.some((source) => source.lastSyncedAt)
                              ? interfaceCopy('最近同步于 {{v0}}。', {
                                  v0: clock(
                                    failed.find((source) => source.lastSyncedAt)!.lastSyncedAt!,
                                    zone.zone
                                  )
                                })
                              : ''}
                            {(snapshot?.sources ?? []).some(
                              (source) =>
                                source.provider === 'keeco' && sourceProblem(source) === 'ok'
                            ) && interfaceCopy('本机日程可正常使用。')}
                          </p>
                        </div>
                        {retryable.length > 0 && (
                          <Button
                            type="primary"
                            disabled={busy}
                            onClick={() =>
                              void run(async () => {
                                const issues: string[] = [];
                                for (const source of retryable) {
                                  setSyncingSourceId(source.id);
                                  try {
                                    await apiCommand(path, {
                                      action: 'sync-calendar',
                                      sourceId: source.id
                                    });
                                  } catch (cause) {
                                    issues.push(agendaSourceName(source) + '：' + message(cause));
                                  } finally {
                                    setSyncingSourceId(undefined);
                                  }
                                }
                                if (issues.length) throw new Error(issues.join('；'));
                              })
                            }
                          >
                            {interfaceCopy('重试同步')}
                          </Button>
                        )}
                      </div>
                    )}
                    {shownSources.map((source) => {
                      const provider = source.provider;
                      const problem = sourceProblem(source, installedFeishu(source));
                      const real = snapshot?.sources.some((item) => item.id === source.id);
                      const subtitle =
                        syncingSourceId === source.id
                          ? interfaceCopy('正在同步')
                          : problem === 'off'
                            ? interfaceCopy('不在当前日程列表中显示')
                            : problem === 'authorization'
                              ? interfaceCopy('需要重新授权')
                              : problem === 'sync'
                                ? source.syncError || interfaceCopy('上次同步失败')
                                : source.provider === 'keeco'
                                  ? interfaceCopy('本机保存')
                                  : source.connection === 'manual'
                                    ? interfaceCopy('手动整理')
                                    : source.lastSyncedAt
                                      ? interfaceCopy('上次同步 {{v0}}', {
                                          v0: observedLabel(source.lastSyncedAt, zone.zone) ?? '—'
                                        })
                                      : interfaceCopy('尚未完成首次同步');
                      const status = interfaceCopy(
                        problem === 'off'
                          ? '已关闭'
                          : problem === 'ok'
                            ? '可用'
                            : problem === 'pending'
                              ? '未同步'
                              : '同步失败'
                      );
                      return (
                        <div className="keeco-agenda-source" key={source.id}>
                          <CalendarDays size={20} aria-hidden />
                          <div>
                            <p>{agendaSourceName(source)}</p>
                            <p>{subtitle}</p>
                          </div>
                          <p
                            className={
                              problem === 'authorization' || problem === 'sync'
                                ? 'is-failed'
                                : undefined
                            }
                          >
                            {status}
                          </p>
                          {problem === 'off' && real ? (
                            <Button
                              variant="outlined"
                              disabled={busy}
                              onClick={() =>
                                void run(async () => {
                                  await apiCommand(path, {
                                    action: 'set-enabled',
                                    sourceId: source.id,
                                    enabled: true
                                  });
                                })
                              }
                            >
                              {interfaceCopy('开启')}
                            </Button>
                          ) : problem === 'authorization' &&
                            (provider === 'feishu' || provider === 'tencent-meeting') ? (
                            <Button
                              variant="outlined"
                              disabled={busy}
                              onClick={() => connect(provider)}
                            >
                              {interfaceCopy('重新授权')}
                            </Button>
                          ) : (
                            <Dropdown
                              trigger={['click']}
                              menu={{
                                items: [
                                  ...(real && canSync(source)
                                    ? [
                                        {
                                          key: 'sync',
                                          label: interfaceCopy('同步'),
                                          disabled: busy
                                        }
                                      ]
                                    : []),
                                  ...(real &&
                                  capabilities?.externalSourcesAvailable !== false &&
                                  !installedFeishu(source)
                                    ? [
                                        {
                                          key: 'hide',
                                          label: interfaceCopy('不在列表中显示'),
                                          disabled: busy
                                        }
                                      ]
                                    : []),
                                  { key: 'store', label: interfaceCopy('插件目录') }
                                ],
                                onClick: ({ key }) => {
                                  if (key === 'store') {
                                    openPlugin(provider);
                                    return;
                                  }
                                  if (!real) return;
                                  void run(async () => {
                                    if (key === 'sync') {
                                      setSyncingSourceId(source.id);
                                      try {
                                        await apiCommand(path, {
                                          action: 'sync-calendar',
                                          sourceId: source.id
                                        });
                                      } finally {
                                        setSyncingSourceId(undefined);
                                      }
                                    }
                                    if (key === 'hide')
                                      await apiCommand(path, {
                                        action: 'set-enabled',
                                        sourceId: source.id,
                                        enabled: false
                                      });
                                  });
                                }
                              }}
                            >
                              <Button variant="outlined">{interfaceCopy('管理')}</Button>
                            </Dropdown>
                          )}
                        </div>
                      );
                    })}
                    {snapshot &&
                      supportedAgendaProviders.map((provider) =>
                        snapshot?.sources.some((source) => source.provider === provider) ? null : (
                          <div className="keeco-agenda-source" key={provider}>
                            <BrandLogoAvatar
                              className="meeting-agenda-provider-logo"
                              logo={resolveCommunicationLogo(provider)}
                              label={
                                provider === 'feishu'
                                  ? interfaceCopy('飞书日历')
                                  : interfaceCopy('腾讯会议')
                              }
                            />
                            <div>
                              <p>
                                {provider === 'feishu'
                                  ? interfaceCopy('飞书日历')
                                  : interfaceCopy('腾讯会议')}
                              </p>
                              <StatusNotice as="p" tone="warning">
                                {interfaceCopy('尚未连接')}
                              </StatusNotice>
                            </div>
                            <Button
                              variant="outlined"
                              disabled={
                                capabilities?.externalSourcesAvailable === false &&
                                !(provider === 'feishu' && capabilities.installedCalendarSources)
                              }
                              aria-label={
                                provider === 'feishu'
                                  ? interfaceCopy('添加飞书日历')
                                  : interfaceCopy('添加腾讯会议来源')
                              }
                              onClick={() => connect(provider)}
                            >
                              {interfaceCopy('添加')}
                            </Button>
                          </div>
                        )
                      )}
                    {capabilities?.externalSourcesAvailable === false &&
                      !capabilities.installedCalendarSources && (
                        <StatusNotice as="p" tone="warning" className="keeco-agenda-sources-note">
                          {interfaceCopy('外部应用授权尚未接通')}
                        </StatusNotice>
                      )}
                    {capabilities?.nativeReminders === 'failed' && (
                      <StatusNotice
                        as="p"
                        tone="warning"
                        role="status"
                        className="keeco-agenda-sources-note"
                      >
                        {interfaceCopy('系统提醒暂不可用，请检查客户端和通知权限。')}
                      </StatusNotice>
                    )}
                  </div>
                )
              }
            ]}
          />
        )}
      </div>
      {mobile && tab === 'events' && (
        <footer className="mobile-agenda-actions">
          <Button
            mobileAction="primary"
            type="primary"
            disabled={!capabilities?.manualCreate || localSource?.enabled === false}
            onClick={() => replaceParams((next) => next.set('create', '1'))}
          >
            {interfaceCopy('新增日程')}
          </Button>
        </footer>
      )}
      {connectionForm === 'tencent-meeting' &&
        (capabilities?.tencentMeetingCli ? (
          <TencentConnectionDialog
            onClose={() => setConnectionForm(undefined)}
            onConnected={refresh}
            assertActive={assertActive}
          />
        ) : (
          <CaldavConnectionDialog
            provider="tencent-meeting"
            open
            onClose={() => setConnectionForm(undefined)}
            onConnected={refresh}
            assertActive={assertActive}
          />
        ))}
      {connectionForm === 'feishu' && (
        <CalendarConnectionDialog
          provider="feishu"
          open
          onClose={() => setConnectionForm(undefined)}
          onConnected={refresh}
          assertActive={assertActive}
        />
      )}
      <ManualEventDialog
        key={mobile ? selected : 'manual'}
        day={mobile ? selected : undefined}
        nativeRemindersUnavailable={mobile && capabilities?.nativeReminders === 'unavailable'}
        open={manualForm && !!capabilities?.manualCreate && localSource?.enabled !== false}
        calendar={localName}
        canRepeat={capabilities?.personalRecurrence ?? false}
        onClose={() => replaceParams((next) => next.delete('create'))}
        onSaved={(eventId, startsAt) => {
          replaceParams((next) => {
            next.delete('create');
            next.delete('agendaEvent');
            if (eventId) next.set('event', eventId);
            if (startsAt) next.set('day', todoWallTime(startsAt, zone.zone).slice(0, 10));
            next.delete('calendar');
          });
          void run(async () => {});
        }}
        assertActive={assertActive}
      />
      <InvitationDialog
        open={importForm}
        onClose={() => setImportForm(false)}
        onSaved={() => {
          setImportForm(false);
          void run(async () => {});
        }}
        assertActive={assertActive}
      />
      {selectedEvent && (
        <ScheduleDetail
          key={selectedEvent.id}
          canAddToPhone={deviceActions.includes('calendar.create')}
          event={selectedEvent}
          source={snapshot?.sources.find((source) => source.id === selectedEvent.sourceId)}
          due={due.some((event) => event.id === selectedEvent.id)}
          busy={busy}
          canOpenSession={!!(capabilities?.meetingSession && onOpenSession)}
          sessionDisabled={
            !selectedEvent.meetingBinding &&
            (selectedEvent.calendarMissing ||
              selectedEvent.status === 'cancelled' ||
              hasEnded(selectedEvent) ||
              !snapshot?.sources.some(
                (source) =>
                  source.id === selectedEvent.sourceId &&
                  source.enabled &&
                  (!source.providerCalendar || source.connection === 'connected')
              ))
          }
          onClose={closeEvent}
          onEdit={() => setEditing(selectedEvent)}
          onOpenSession={() =>
            void run(async () => {
              const result =
                selectedEvent.meetingBinding?.state === 'ready'
                  ? { sessionId: selectedEvent.meetingBinding.sessionId }
                  : await apiCommand<{ sessionId: string }>(path, {
                      action: 'prepare-meeting',
                      eventId: selectedEvent.id
                    });
              if (mounted.current) {
                window.dispatchEvent(new Event('keeco-projects-changed'));
                onOpenSession?.(result.sessionId);
              }
            })
          }
          onChanged={refresh}
          meeting={
            selectedEvent.joinUrl
              ? {
                  disabled: !!(
                    busy ||
                    selectedEvent.calendarMissing ||
                    hasEnded(selectedEvent) ||
                    selectedEvent.status === 'cancelled' ||
                    !snapshot?.sources.some(
                      (source) =>
                        source.id === selectedEvent.sourceId &&
                        source.enabled &&
                        (!source.providerCalendar || source.connection === 'connected')
                    )
                  ),
                  nativeLaunch: capabilities?.nativeLaunch,
                  assertActive,
                  onRecord: capabilities?.meetingSession ? onRecord : undefined
                }
              : undefined
          }
        />
      )}
      {editing && editing.id === selectedEvent?.id && (
        <PersonalEventDialog
          key={`edit-${editing.id}`}
          event={editing}
          canRepeat={capabilities?.personalRecurrence ?? false}
          local={snapshot?.sources.some(
            (source) => source.id === editing.sourceId && source.provider === 'keeco'
          )}
          calendar={
            snapshot?.sources.find((source) => source.id === selectedEvent.sourceId)
              ? agendaSourceName(
                  snapshot.sources.find((source) => source.id === selectedEvent.sourceId)!
                )
              : interfaceCopy('来源不可用')
          }
          onClose={() => setEditing(undefined)}
          onSaved={(day) => {
            if (day && validAgendaDay(day)) replaceParams((next) => next.set('day', day));
            void run(async () => {});
          }}
        />
      )}
    </section>
  );
}
