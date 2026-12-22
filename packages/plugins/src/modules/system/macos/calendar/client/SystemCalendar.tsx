import { useCallback, useEffect, useRef, useState } from 'react';
import { Link, useLocation } from 'react-router-dom';
import dayjs from 'dayjs';
import {
  systemCalendarRequest,
  type SystemCalendarEvent,
  type SystemCalendarReply,
  type SystemCalendarRequest
} from '@keeco/contracts';
import {
  Button,
  ContentState,
  DateTimePicker,
  Form,
  FormActions,
  FormFull,
  FormSection,
  Modal,
  Select,
  StatusNotice
} from '@keeco/components/basic';
import { marketDetailOrigin } from '@keeco/components/advanced/market/MarketDetailBack';
import { ApiError } from '@keeco/shared/api/errors';
import { dateFormat } from '@keeco/shared/dateTime';
import { interfaceCopy as copy, useInterfaceLanguage } from '@keeco/shared/interfaceCopy';
import { marketPluginsPath } from '@keeco/shared/menu/marketRoutes';
import type { SurfaceProps } from '@keeco/shared/pluginUI/index';
import { systemCalendarApi } from './systemCalendarApi';
import './SystemCalendar.css';

const statuses = {
  'not-determined': '尚未授权系统日历。KeeCo 仅读取你选择的日历和日期范围内的日程。',
  denied: '系统日历访问已被拒绝，请在系统设置中允许后重新检查。',
  restricted: '系统限制了日历访问。',
  unavailable: '当前设备无法访问系统日历。'
};

export default function SystemCalendar({ installationId }: SurfaceProps) {
  useInterfaceLanguage();
  return installationId ? (
    <CalendarLaunch key={installationId} installationId={installationId} />
  ) : null;
}

function CalendarLaunch({ installationId }: { installationId: string }) {
  const [open, setOpen] = useState(false);
  return (
    <>
      <Button type="primary" aria-haspopup="dialog" onClick={() => setOpen(true)}>
        {copy('查看系统日历')}
      </Button>
      {open && <CalendarDialog installationId={installationId} close={() => setOpen(false)} />}
    </>
  );
}

function AgendaAccess() {
  const location = useLocation();
  return (
    <StatusNotice tone="error">
      {copy('请先启用日程插件并允许读取日程，再重新检查。')}{' '}
      <Link
        to={marketPluginsPath + '?plugin=' + encodeURIComponent('@keeco/plugins/agenda')}
        state={marketDetailOrigin(location)}
      >
        {copy('管理日程插件')}
      </Link>
    </StatusNotice>
  );
}

function CalendarDialog({ installationId, close }: { installationId: string; close(): void }) {
  const [snapshot, setSnapshot] = useState<SystemCalendarReply>();
  const [pending, setPending] = useState<SystemCalendarRequest['action']>();
  const [error, setError] = useState<'agenda' | 'calendar'>();
  const current = useRef<
    { controller: AbortController; action: SystemCalendarRequest['action'] } | undefined
  >(undefined);
  const [calendarId, setCalendarId] = useState<string>();
  const [from, setFrom] = useState(() => dayjs().format(dateFormat));
  const [to, setTo] = useState(from);
  const [validFrom, setValidFrom] = useState(true);
  const [validTo, setValidTo] = useState(true);
  const input = systemCalendarRequest.safeParse({
    action: 'read',
    calendarId,
    from: validFrom && from && dayjs(from).startOf('day').toISOString(),
    to: validTo && to && dayjs(to).add(1, 'day').startOf('day').toISOString()
  });
  const clearEvents = () => setSnapshot((value) => value && { ...value, events: undefined });

  const run = useCallback(
    async (request: SystemCalendarRequest) => {
      current.current?.controller.abort();
      const controller = new AbortController();
      const { signal } = controller;
      current.current = { controller, action: request.action };
      setPending(request.action);
      setError(undefined);
      if (request.action === 'read') clearEvents();
      else setSnapshot(undefined);
      try {
        const call = (body: SystemCalendarRequest) =>
          systemCalendarApi.systemCalendar(installationId, body, signal);
        let result = await call(request);
        if (signal.aborted) return;
        if (result.permission === 'granted' && request.action !== 'read') {
          result = await call({ action: 'list' });
          if (signal.aborted) return;
        }
        if (result.permission !== 'granted') {
          setSnapshot({ permission: result.permission });
        } else if (request.action === 'read') {
          if (!result.events) throw new Error('system_calendar_snapshot_invalid');
          setSnapshot((value) => value && { ...value, events: result.events });
        } else {
          const { calendars } = result;
          if (!calendars) throw new Error('system_calendar_snapshot_invalid');
          setCalendarId((id) =>
            calendars.some((entry) => entry.id === id) ? id : calendars[0]?.id
          );
          setSnapshot({ permission: result.permission, calendars });
        }
      } catch (cause) {
        if (signal.aborted) return;
        setSnapshot(undefined);
        setError(cause instanceof ApiError && cause.status === 403 ? 'agenda' : 'calendar');
      } finally {
        if (!signal.aborted) {
          current.current = undefined;
          setPending(undefined);
        }
      }
    },
    [installationId]
  );

  useEffect(() => {
    // macOS may temporarily take focus while presenting its own permission prompt.
    const hide = () => {
      if (current.current?.action === 'authorize') return;
      current.current?.controller.abort();
      current.current = undefined;
      setPending(undefined);
      setSnapshot(undefined);
    };
    const check = () => {
      if (current.current?.action !== 'authorize') void run({ action: 'status' });
    };
    const visibility = () => (document.hidden ? hide() : check());
    check();
    window.addEventListener('blur', hide);
    window.addEventListener('focus', check);
    document.addEventListener('visibilitychange', visibility);
    return () => {
      current.current?.controller.abort();
      window.removeEventListener('blur', hide);
      window.removeEventListener('focus', check);
      document.removeEventListener('visibilitychange', visibility);
    };
  }, [run]);

  const calendars = snapshot?.calendars;
  return (
    <Modal title={copy('系统日历')} open overlaySize="form" footer={null} onCancel={close}>
      {error === 'agenda' && <AgendaAccess />}
      {error === 'calendar' && (
        <StatusNotice tone="error">
          {copy('无法读取系统日历，请检查插件和系统权限后重试。')}
        </StatusNotice>
      )}
      {pending && pending !== 'read' && (
        <ContentState layout="section" busy title={copy('正在读取授权状态…')} />
      )}
      {snapshot && snapshot.permission !== 'granted' && (
        <StatusNotice role="status">{copy(statuses[snapshot.permission])}</StatusNotice>
      )}
      {calendars &&
        (calendars.length ? (
          <Form layout="vertical" disabled={!!pending}>
            <FormSection description={copy('仅读取所选日期的系统日历，关闭后清除本次结果。')}>
              <FormFull>
                <Form.Item label={copy('日历')}>
                  <Select
                    aria-label={copy('日历')}
                    value={calendarId}
                    options={calendars.map(({ id, title, account }) => ({
                      value: id,
                      label: [title || copy('未命名日历'), account].filter(Boolean).join(' · ')
                    }))}
                    onChange={(id) => {
                      clearEvents();
                      setCalendarId(id);
                    }}
                  />
                </Form.Item>
              </FormFull>
              <Form.Item label={copy('开始日期')}>
                <DateTimePicker
                  aria-label={copy('开始日期')}
                  dateOnly
                  value={from}
                  onValidityChange={(valid) => {
                    if (!valid) clearEvents();
                    setValidFrom(valid);
                  }}
                  onChange={(day) => {
                    clearEvents();
                    setFrom(day);
                  }}
                />
              </Form.Item>
              <Form.Item label={copy('结束日期')}>
                <DateTimePicker
                  aria-label={copy('结束日期')}
                  dateOnly
                  value={to}
                  onValidityChange={(valid) => {
                    if (!valid) clearEvents();
                    setValidTo(valid);
                  }}
                  onChange={(day) => {
                    clearEvents();
                    setTo(day);
                  }}
                />
              </Form.Item>
            </FormSection>
            {!input.success && validFrom && validTo && (
              <StatusNotice tone="error">
                {copy('请选择有效的日期范围，每次最多读取 32 天。')}
              </StatusNotice>
            )}
          </Form>
        ) : (
          <StatusNotice role="status">{copy('没有可用的日历。')}</StatusNotice>
        ))}
      <FormActions>
        <Button disabled={!!pending} onClick={() => void run({ action: 'status' })}>
          {copy('重新检查')}
        </Button>
        {snapshot?.permission === 'not-determined' && (
          <Button
            type="primary"
            disabled={!!pending}
            onClick={() => void run({ action: 'authorize' })}
          >
            {copy('允许访问')}
          </Button>
        )}
        {!!calendars?.length && (
          <Button
            type="primary"
            disabled={!!pending || !input.success}
            loading={pending === 'read'}
            onClick={() => {
              if (input.success) void run(input.data);
            }}
          >
            {copy('读取日程')}
          </Button>
        )}
      </FormActions>
      {snapshot?.events && <Events entries={snapshot.events} />}
    </Modal>
  );
}

function allDayRange(event: SystemCalendarEvent) {
  const start = event.calendarDates?.start ?? dayjs(event.startsAt).format(dateFormat);
  const end = event.calendarDates
    ? dayjs(event.calendarDates.end).subtract(1, 'day')
    : dayjs(event.endsAt).subtract(1, 'millisecond');
  const last = end.format(dateFormat);
  return `${start}${last > start ? ' — ' + last : ''} · ${copy('全天')}`;
}

function Events({ entries }: { entries: SystemCalendarEvent[] }) {
  const language = useInterfaceLanguage();
  const format = new Intl.DateTimeFormat(language, { dateStyle: 'medium', timeStyle: 'short' });
  if (!entries.length) return <StatusNotice role="status">{copy('暂无日程')}</StatusNotice>;
  return (
    <ul aria-label={copy('已读取日程')} className="system-calendar-events">
      {entries.map((event) => {
        const start = new Date(event.startsAt);
        const end = new Date(event.endsAt);
        const range = event.allDay ? allDayRange(event) : format.formatRange(start, end);
        return (
          <li key={event.externalId}>
            <strong>{event.title}</strong>
            <div>
              {range}
              {event.status === 'cancelled' && ' · ' + copy('已取消')}
            </div>
            {event.text.trim() && <p>{event.text.trim()}</p>}
          </li>
        );
      })}
    </ul>
  );
}
