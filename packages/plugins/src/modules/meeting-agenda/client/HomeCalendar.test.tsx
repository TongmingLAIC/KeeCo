import { expect, it } from 'vitest';
import { eventOnDate } from './HomeCalendar';
import type { AgendaEvent } from '@keeco/contracts';
it('marks each occupied day, with exclusive all-day end and no timezone shift', () => {
  const allDay = { calendarDates: { start: '2026-10-24', end: '2026-10-26' } } as AgendaEvent;
  expect(eventOnDate(allDay, '2026-10-23')).toBe(false);
  expect(eventOnDate(allDay, '2026-10-24')).toBe(true);
  expect(eventOnDate(allDay, '2026-10-25')).toBe(true);
  expect(eventOnDate(allDay, '2026-10-26')).toBe(false);
  const overnight = {
    startsAt: '2026-10-24T23:00:00',
    endsAt: '2026-10-25T01:00:00'
  } as AgendaEvent;
  expect(eventOnDate(overnight, '2026-10-24')).toBe(true);
  expect(eventOnDate(overnight, '2026-10-25')).toBe(true);
  expect(eventOnDate(overnight, '2026-10-26')).toBe(false);
});
