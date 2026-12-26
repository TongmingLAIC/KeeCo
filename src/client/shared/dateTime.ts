export const dateFormat = 'YYYY-MM-DD';
export const dateTimeFormat = 'YYYY-MM-DD HH:mm:ss';
export const wallTimeFormat = 'YYYY-MM-DD[T]HH:mm:ss';

import { interfaceCopy } from './interfaceCopy';

/** Numeric local display, independent of browser locale punctuation and hour cycle. */
export function formatDateTime(
  value: string | null | undefined,
  timeZone = Intl.DateTimeFormat().resolvedOptions().timeZone
): string {
  if (!value) return '未设置';
  const instant = new Date(value);
  if (!Number.isFinite(instant.getTime())) return '时间无效';
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    hourCycle: 'h23'
  }).formatToParts(instant);
  const get = (type: string) => parts.find((part) => part.type === type)!.value;
  return `${get('year')}-${get('month')}-${get('day')} ${get('hour')}:${get('minute')}:${get('second')}`;
}

/**
 * Relative age for list rows: minutes, then hours, then days, then the local
 * date, then the date with the year. Boundaries floor at the unit, so 59
 * minutes reads “59 分钟前” and 60 minutes reads “1 小时前”.
 */
export function relativeTimeLabel(value: string, now: Date = new Date()): string {
  const instant = new Date(value);
  if (!Number.isFinite(instant.getTime())) return '时间无效';
  const elapsed = Math.max(0, now.getTime() - instant.getTime());
  const minute = 60_000;
  const hour = 60 * minute;
  const day = 24 * hour;
  if (elapsed < hour)
    return interfaceCopy('{{count}} 分钟前', { count: Math.max(1, Math.floor(elapsed / minute)) });
  if (elapsed < day)
    return interfaceCopy('{{count}} 小时前', { count: Math.floor(elapsed / hour) });
  if (elapsed < 7 * day)
    return interfaceCopy('{{count}} 天前', { count: Math.floor(elapsed / day) });
  const year = instant.getFullYear();
  const month = instant.getMonth() + 1;
  const date = instant.getDate();
  if (elapsed < 365 * day) return `${month}月${date}日`;
  return `${year}-${month}-${date}`;
}
