import { interfaceCopy } from '@keeco/shared/interfaceCopy';
import { i18n } from '@keeco/shared/i18n';
import {
  todoWallToInstant,
  todoWallTime,
  type AgendaEvent,
  type AgendaProvider,
  type AgendaSource
} from '@keeco/contracts';

const providerName: Record<AgendaProvider, string> = {
  keeco: '本机',
  feishu: '飞书',
  'tencent-meeting': '腾讯会议',
  wecom: '企业微信',
  dingtalk: '钉钉',
  outlook: 'Outlook',
  google: 'Google 日历',
  'system-calendar': '系统日历'
};

const language = () => (i18n.language?.startsWith('en') ? 'en-US' : 'zh-CN');

export function agendaSourceName(source: Pick<AgendaSource, 'provider' | 'label'>): string {
  const originalPrefix = providerName[source.provider];
  const prefix = interfaceCopy(originalPrefix);
  const name =
    source.provider === 'keeco' && (source.label === 'KeeCo 日程' || source.label === '本机')
      ? interfaceCopy('我的日程')
      : source.label;
  if (name === originalPrefix) return prefix;
  if (name.startsWith(`${originalPrefix} · `)) return prefix + name.slice(originalPrefix.length);
  return `${prefix} · ${name}`;
}

export function agendaZone(zone: string, at = new Date()) {
  const wall = todoWallTime(at.toISOString(), zone);
  const minutes = Math.round((Date.parse(`${wall}Z`) - at.getTime()) / 60000);
  const sign = minutes < 0 ? '-' : '+';
  const abs = Math.abs(minutes);
  const offset = `UTC${sign}${String(Math.floor(abs / 60)).padStart(2, '0')}:${String(abs % 60).padStart(2, '0')}`;
  const title =
    zone === 'Asia/Shanghai' || zone === 'Asia/Chongqing' || zone === 'Asia/Harbin'
      ? '北京时间'
      : (new Intl.DateTimeFormat('zh-CN', { timeZone: zone, timeZoneName: 'longGeneric' })
          .formatToParts(at)
          .find((part) => part.type === 'timeZoneName')?.value ?? zone);
  return { zone, offset, label: `${title} · ${offset}` };
}

export function viewerZone(at = new Date()) {
  return agendaZone(Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC', at);
}

/** A displayed local zone follows DST; an explicitly entered UTC offset stays fixed. */
export function agendaDraftInstant(
  wall: string,
  value: string,
  local: ReturnType<typeof agendaZone>
) {
  if (value === local.label || value === local.zone) return todoWallToInstant(wall, local.zone);
  const match = /^(?:UTC)?([+-])(\d{2}):(\d{2})$/.exec(value.trim());
  if (
    !match ||
    !/^\d{4}-\d{2}-\d{2}T(?:[01]\d|2[0-3]):[0-5]\d(?::[0-5]\d(?:\.\d{1,3})?)?$/.test(wall) ||
    !validAgendaDay(wall.slice(0, 10))
  )
    return null;
  const hours = Number(match[2]);
  const minutes = Number(match[3]);
  if (hours > 14 || minutes > 59 || (hours === 14 && minutes !== 0)) return null;
  const instant = wall + match[1] + match[2] + ':' + match[3];
  return Number.isFinite(Date.parse(instant)) ? instant : null;
}

export function eventZone(event: AgendaEvent, fallback = viewerZone().zone) {
  const at = event.startsAt ? new Date(event.startsAt) : new Date();
  if (event.timeZone) {
    try {
      return agendaZone(event.timeZone, at);
    } catch {
      /* Stored zone names from older rows can be unreadable. */
    }
  }
  return agendaZone(fallback, at);
}

export function validAgendaDay(value: string | null): value is string {
  if (!value || !/^[1-9]\d{3}-\d{2}-\d{2}$/.test(value) || value.startsWith('9999')) return false;
  const date = civilDate(value);
  return Number.isFinite(date.getTime()) && date.toISOString().slice(0, 10) === value;
}

export function civilDate(key: string) {
  return new Date(`${key}T12:00:00Z`);
}

export function addDays(key: string, days: number) {
  const date = civilDate(key);
  date.setUTCDate(date.getUTCDate() + days);
  return date.toISOString().slice(0, 10);
}

export function weekStart(key: string) {
  return addDays(key, -((civilDate(key).getUTCDay() + 6) % 7));
}

export function monthDay(key: string) {
  return new Intl.DateTimeFormat(language(), {
    month: 'short',
    day: 'numeric',
    timeZone: 'UTC'
  }).format(civilDate(key));
}

export function monthTitle(key: string) {
  return new Intl.DateTimeFormat(language(), {
    year: 'numeric',
    month: 'long',
    timeZone: 'UTC'
  }).format(civilDate(key));
}

export function dayHeading(key: string, today: string) {
  const date = civilDate(key);
  const weekday = new Intl.DateTimeFormat(language(), { weekday: 'short', timeZone: 'UTC' }).format(
    date
  );
  if (key === today) return `${interfaceCopy('今天')} · ${monthDay(key)}`;
  if (key === addDays(today, 1)) return `${interfaceCopy('明天')} · ${monthDay(key)}`;
  return `${monthDay(key)} · ${weekday}`;
}

export function weekdayLabel(key: string) {
  return new Intl.DateTimeFormat(language(), { weekday: 'narrow', timeZone: 'UTC' }).format(
    civilDate(key)
  );
}

export function dateNumber(key: string) {
  return String(civilDate(key).getUTCDate());
}

type AgendaWhen = Pick<AgendaEvent, 'startsAt' | 'endsAt' | 'allDay' | 'calendarDates'>;
export function eventDateKey(event: AgendaWhen, zone: string) {
  if (event.calendarDates) return event.calendarDates.start;
  if (!event.startsAt) return null;
  return todoWallTime(event.startsAt, zone).slice(0, 10);
}

export function clock(iso: string, zone: string) {
  return todoWallTime(iso, zone).slice(11, 16);
}

export function observedLabel(iso: string | undefined, zone: string) {
  if (!iso || Number.isNaN(Date.parse(iso))) return null;
  const wall = todoWallTime(iso, zone);
  const [date, time] = wall.split('T');
  return `${monthDay(date!)} ${time!.slice(0, 5)}`;
}

export function detailWhen(event: AgendaWhen, zone: string) {
  const key = eventDateKey(event, zone);
  if (!key) return interfaceCopy('时间待确认');
  const weekday = new Intl.DateTimeFormat(language(), { weekday: 'short', timeZone: 'UTC' }).format(
    civilDate(key)
  );
  if (event.allDay || event.calendarDates) {
    const end = event.calendarDates && addDays(event.calendarDates.end, -1);
    return `${monthDay(key)} ${weekday}${end && end !== key ? ' — ' + monthDay(end) : ''} · ${interfaceCopy('全天')}`;
  }
  const start = event.startsAt ? clock(event.startsAt, zone) : '';
  const endDay = event.endsAt && todoWallTime(event.endsAt, zone).slice(0, 10);
  const end = event.endsAt
    ? (endDay && endDay !== key ? monthDay(endDay) + ' ' : '') + clock(event.endsAt, zone)
    : '';
  return `${monthDay(key)} ${weekday} · ${start}${end ? `—${end}` : ''}`;
}

export function reminderLabel(value: number | null | undefined) {
  if (value === null) return interfaceCopy('不提醒');
  const minutes = value ?? 5;
  if (minutes === 0) return interfaceCopy('日程开始时');
  if (minutes === 1440) return interfaceCopy('提前 1 天');
  return interfaceCopy('提前 {{count}} 分钟', { count: minutes });
}

/** Editable zone values stay stable while read-only captions follow the interface language. */
export function agendaZoneCaption(zone: ReturnType<typeof agendaZone>) {
  return language() === 'en-US' ? `${zone.zone} · ${zone.offset}` : zone.label;
}
