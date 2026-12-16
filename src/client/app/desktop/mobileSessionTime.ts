import { formatDateTime } from '@keeco/shared/dateTime';
import { interfaceCopy } from '@keeco/shared/interfaceCopy';
import { interfaceLocale } from '@keeco/shared/interfaceLocale';

export function mobileSessionTime(value: string, { groupedByDate = false } = {}) {
  const date = new Date(value);
  if (!Number.isFinite(date.getTime())) return '';
  const now = new Date();
  if (date.toDateString() === now.toDateString()) return formatDateTime(value).slice(11, 16);
  const start = new Date(now.getFullYear(), now.getMonth(), now.getDate() - 1);
  if (date.toDateString() === start.toDateString())
    return groupedByDate ? formatDateTime(value).slice(11, 16) : interfaceCopy('昨天');
  start.setDate(start.getDate() - 5);
  if (date >= start && date < now)
    return date.toLocaleDateString(interfaceLocale(), { weekday: 'short' });
  return formatDateTime(value).slice(date.getFullYear() === now.getFullYear() ? 5 : 0, 10);
}
