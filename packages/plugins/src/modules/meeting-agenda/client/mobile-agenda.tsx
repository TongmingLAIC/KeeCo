import { useEffect, useRef, useState } from 'react';
import { CalendarDays, ChevronRight } from 'lucide-react';
import { type AgendaEvent, type AgendaSource, todoWallToInstant } from '@keeco/contracts';
import {
  mobileDeviceActions,
  type MobileDeviceAction,
  type MobileDeviceResult
} from '@keeco/contracts/mobile-device';
import {
  mobileDeviceCapabilities,
  performMobileDeviceAction
} from '@keeco/shared/api/mobileDevice';
import { Button, Input, ListItemButton, Select } from '@keeco/components/basic';
import { BottomSheet } from '@keeco/components/mobile/BottomSheet';
import { StatusNotice } from '@keeco/components/basic/StatusNotice';
import { SpectrumIcon } from '@keeco/shared/icons/SpectrumIcon';
import { interfaceCopy as copy } from '@keeco/shared/interfaceCopy';
import { interfaceLocale } from '@keeco/shared/interfaceLocale';
import {
  addDays,
  agendaSourceName,
  civilDate,
  clock,
  dayHeading,
  monthDay,
  validAgendaDay
} from './schedule-format';
import { agendaHasEnded } from './card';
import { AgendaSourceStatus } from './source-status';
import './mobile-agenda.css';

export function useCalendarActions(enabled: boolean) {
  const [actions, setActions] = useState<MobileDeviceAction[]>([]);
  useEffect(() => {
    if (!enabled) return;
    const controller = new AbortController();
    void mobileDeviceCapabilities(controller.signal)
      .then((next) => {
        if (!controller.signal.aborted) setActions(next);
      })
      .catch(() => {
        if (!controller.signal.aborted) setActions([]);
      });
    return () => controller.abort();
  }, [enabled]);
  return enabled ? actions : [];
}

function useCalendarRequest() {
  const request = useRef<AbortController | undefined>(undefined);
  const [pending, setPending] = useState(false);
  const [error, setError] = useState('');
  const [result, setResult] = useState<MobileDeviceResult>();
  useEffect(() => () => request.current?.abort(), []);
  async function run(action: 'calendar.list' | 'calendar.create', input: Record<string, unknown>) {
    if (request.current) return;
    const controller = new AbortController();
    request.current = controller;
    setError('');
    setResult(undefined);
    setPending(true);
    try {
      const response = await performMobileDeviceAction(action, input, controller.signal);
      if (!controller.signal.aborted) setResult(response);
    } catch (cause) {
      if (!controller.signal.aborted)
        setError(cause instanceof Error ? cause.message : copy('日程操作失败，请重试。'));
    } finally {
      if (!controller.signal.aborted) setPending(false);
      request.current = undefined;
    }
  }
  const feedback = error ? (
    <StatusNotice as="p" tone="error" role="alert">
      {error}
    </StatusNotice>
  ) : result?.status === 'cancelled' ? (
    <p role="status">{copy('已取消')}</p>
  ) : result?.status === 'opened' ? (
    <p role="status">{copy('已打开手机日历，请在系统日历中确认。')}</p>
  ) : null;
  return { run, result, feedback, pending };
}

export function AddToPhoneCalendar({ event, disabled }: { event: AgendaEvent; disabled: boolean }) {
  const { run, result, feedback, pending } = useCalendarRequest();
  const input = mobileDeviceActions['calendar.create'].safeParse({
    title: event.title,
    startAt: event.startsAt,
    endAt: event.endsAt,
    ...(event.location?.name ? { location: event.location.name } : {})
  });
  if (event.allDay || event.status === 'cancelled' || !input.success) return null;
  return (
    <>
      <Button
        disabled={disabled || result?.status === 'completed'}
        loading={pending}
        onClick={() => void run('calendar.create', input.data)}
      >
        {copy(result?.status === 'completed' ? '已添加到手机日历' : '添加到手机日历')}
      </Button>
      {feedback}
    </>
  );
}

function PhoneCalendar({ day, zone, onClose }: { day: string; zone: string; onClose: () => void }) {
  const { run, feedback, result, pending } = useCalendarRequest();
  const interval = mobileDeviceActions['calendar.list'].safeParse({
    startAt: todoWallToInstant(day + 'T00:00', zone),
    endAt: todoWallToInstant(addDays(day, 1) + 'T00:00', zone)
  });
  return (
    <BottomSheet
      open
      title={copy('手机日历')}
      onClose={onClose}
      footer={
        <Button
          type="primary"
          disabled={!interval.success}
          loading={pending}
          onClick={() => {
            if (interval.success) void run('calendar.list', interval.data);
          }}
        >
          {copy('读取当天日程')}
        </Button>
      }
    >
      <p>
        {day} · {zone}
      </p>
      <p>{copy('仅读取所选日期的系统日历，关闭后清除本次结果。')}</p>
      {feedback}
      {!interval.success && (
        <StatusNotice as="p" tone="error" role="alert">
          {copy('请选择有效的日期范围。')}
        </StatusNotice>
      )}
      {result?.status === 'completed' && (
        <div role="status" className="mobile-agenda-device-list">
          {result.events?.map((entry, index) => (
            <div key={index}>
              <time>
                {entry.allDay
                  ? copy('全天')
                  : clock(new Date(entry.startMs).toISOString(), zone) +
                    ' – ' +
                    clock(new Date(entry.endMs).toISOString(), zone)}
              </time>
              <strong>{entry.title}</strong>
              {entry.location && <span>{entry.location}</span>}
            </div>
          ))}
          {!result.events?.length && <p>{copy('当天暂无日程')}</p>}
          {result.truncated && <p>{copy('仅显示部分日程')}</p>}
        </div>
      )}
    </BottomSheet>
  );
}

export function MobileAgendaList({
  day,
  today,
  zone,
  groups,
  onEvent,
  onSources,
  onDate,
  canRead,
  filter,
  sources,
  failed,
  onFilter,
  span,
  loading
}: {
  day: string;
  today: string;
  zone: string;
  groups: [string, { event: AgendaEvent }[]][];
  onEvent: (id: string) => void;
  onSources: () => void;
  onDate: (date: string, span: 1 | 7) => void;
  canRead: boolean;
  filter: string;
  sources: AgendaSource[];
  failed: boolean;
  onFilter: (source: string) => void;
  span: 1 | 7;
  loading: boolean;
}) {
  const [sheet, setSheet] = useState<'date' | 'device'>();
  const [date, setDate] = useState(day);
  const [days, setDays] = useState(span);
  const openDate = () => {
    setDate(day);
    setDays(span);
    setSheet('date');
  };
  const weekday = new Intl.DateTimeFormat(interfaceLocale(), {
    weekday: 'short',
    timeZone: 'UTC'
  }).format(civilDate(day));
  return (
    <div className="mobile-agenda-list">
      <ListItemButton variant="row" className="mobile-agenda-picker" onClick={openDate}>
        <span className="mobile-agenda-day">
          <SpectrumIcon name="calendar" size={36} fitArtwork aria-hidden />
          {monthDay(day)} · {weekday}
        </span>
      </ListItemButton>
      {!loading && groups.length === 0 && <p>{copy('暂无日程')}</p>}
      {groups.map(([key, items]) =>
        items.map(({ event }) => {
          const source = sources.find((item) => item.id === event.sourceId);
          const prefix =
            key === day || key === 'undated'
              ? ''
              : key === addDays(today, 1)
                ? copy('明天')
                : monthDay(key);
          const label = event.allDay
            ? copy('全天')
            : event.startsAt
              ? // The desktop agenda row shows the start and end time; the phone
                // row must keep the end time too.
                event.endsAt
                ? `${clock(event.startsAt, zone)}–${clock(event.endsAt, zone)}`
                : clock(event.startsAt, zone)
              : copy('待定');
          return (
            <ListItemButton
              variant="row"
              className="mobile-agenda-row"
              key={event.id}
              id={'agenda-event-' + event.id}
              onClick={() => onEvent(event.id)}
            >
              <span className="mobile-agenda-item">
                <CalendarDays size={17} aria-hidden />
                <strong>{[prefix, label].filter(Boolean).join(' ')}</strong>
                <span>
                  {event.title}
                  {event.calendarMissing && (
                    // The agenda card and the schedule detail label an event
                    // whose calendar was removed 暂不可用; the mobile row must
                    // not read as if it were still reachable.
                    <small className="mobile-agenda-missing">{copy('暂不可用')}</small>
                  )}
                  {agendaHasEnded(event) && (
                    <small className="mobile-agenda-ended">{copy('已结束')}</small>
                  )}
                  {event.location?.name && (
                    <small className="mobile-agenda-location">{event.location.name}</small>
                  )}
                  {event.participants?.length ? (
                    // The home card and the schedule detail both surface the
                    // participants; the mobile row must not drop them.
                    <small className="mobile-agenda-participants">
                      {copy('{{count}} 位参与人', { count: event.participants.length })}
                    </small>
                  ) : null}
                  {source && (
                    <small className="mobile-agenda-source">{agendaSourceName(source)}</small>
                  )}
                  {source &&
                    (source.connection === 'disconnected' || source.connection === 'error') && (
                      <small className="mobile-agenda-source">
                        <AgendaSourceStatus source={source} />
                      </small>
                    )}
                </span>
                <ChevronRight size={15} aria-hidden />
              </span>
            </ListItemButton>
          );
        })
      )}
      <ListItemButton variant="row" className="mobile-agenda-row" onClick={onSources}>
        <span className="mobile-agenda-item">
          <CalendarDays size={17} aria-hidden />
          <strong>{copy('日历来源')}</strong>
          <span>{copy(failed ? '同步失败' : '同步状态')}</span>
          <ChevronRight size={15} aria-hidden />
        </span>
      </ListItemButton>
      <ListItemButton variant="row" className="mobile-agenda-row" onClick={openDate}>
        <span className="mobile-agenda-item">
          <CalendarDays size={17} aria-hidden />
          <strong>{copy('日期')}</strong>
          <span>{copy('查看月历')}</span>
          <ChevronRight size={15} aria-hidden />
        </span>
      </ListItemButton>
      {canRead && (
        <ListItemButton
          variant="row"
          className="mobile-agenda-row"
          onClick={() => setSheet('device')}
        >
          <span className="mobile-agenda-item">
            <CalendarDays size={17} aria-hidden />
            <strong>{copy('手机日历')}</strong>
            <span>{dayHeading(day, today)}</span>
            <ChevronRight size={15} aria-hidden />
          </span>
        </ListItemButton>
      )}
      {sheet === 'date' && (
        <BottomSheet
          open
          title={copy('日期')}
          onClose={() => setSheet(undefined)}
          footer={
            <Button
              type="primary"
              disabled={!validAgendaDay(date)}
              onClick={() => {
                onDate(date, days);
                setSheet(undefined);
              }}
            >
              {copy('确定')}
            </Button>
          }
        >
          <div className="mobile-agenda-date">
            <Input
              type="date"
              aria-label={copy('日期')}
              value={date}
              onChange={(event) => setDate(event.target.value)}
            />
            <Button onClick={() => setDate(today)}>{copy('今天')}</Button>
            <Select
              className="mobile-agenda-choice"
              aria-label={copy('日期范围')}
              value={days}
              onChange={setDays}
              options={[
                { label: copy('当天'), value: 1 },
                { label: copy('七天'), value: 7 }
              ]}
            />
            {sources.length > 1 && (
              <Select
                className="mobile-agenda-choice"
                aria-label={copy('日历来源')}
                value={filter}
                onChange={onFilter}
                options={[
                  { value: 'all', label: copy('全部日历') },
                  ...sources.map((source) => ({
                    value: source.id,
                    label: agendaSourceName(source)
                  }))
                ]}
              />
            )}
          </div>
        </BottomSheet>
      )}
      {sheet === 'device' && (
        <PhoneCalendar day={day} zone={zone} onClose={() => setSheet(undefined)} />
      )}
    </div>
  );
}
