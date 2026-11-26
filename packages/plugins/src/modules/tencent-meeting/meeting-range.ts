import { z } from 'zod';

export const meetingRange = z.strictObject({
  from: z.iso.datetime(),
  to: z.iso.datetime()
});
export const calendarRange = meetingRange.extend({ calendarId: z.string().min(1).max(1024) });
export function withinCalendarMonth({ from, to }: z.infer<typeof meetingRange>) {
  const span = Date.parse(to) - Date.parse(from);
  return span > 0 && span <= 31 * 86400000;
}
