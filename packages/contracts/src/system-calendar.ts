import { z } from 'zod';

const reference = z.string().min(1).max(1024);
const instant = z.iso.datetime();
export const systemCalendarRequest = z.discriminatedUnion('action', [
  z.object({ action: z.literal('status') }).strict(),
  z.object({ action: z.literal('authorize') }).strict(),
  z.object({ action: z.literal('list') }).strict(),
  z
    .object({
      action: z.literal('read'),
      calendarId: reference,
      from: instant,
      to: instant,
      cursor: z
        .string()
        .regex(/^[a-f0-9]{48}$/)
        .optional()
    })
    .strict()
    .refine(
      (v) =>
        Date.parse(v.to) > Date.parse(v.from) &&
        Date.parse(v.to) - Date.parse(v.from) <= 32 * 86400000
    )
]);
export const systemCalendarEvent = z
  .object({
    externalId: reference,
    title: z.string().min(1).max(500),
    text: z.string().max(4000),
    meetingCode: z
      .string()
      .regex(/^\d{9,12}$/)
      .optional(),
    startsAt: instant,
    endsAt: instant,
    revisionAt: instant,
    status: z.enum(['scheduled', 'cancelled']),
    allDay: z.boolean(),
    calendarDates: z
      .object({ start: z.iso.date(), end: z.iso.date() })
      .refine((value) => value.end > value.start)
      .optional(),
    timeZone: z.string().min(1).max(100).optional(),
    location: z
      .strictObject({ name: z.string().max(512), address: z.string().max(255).optional() })
      .optional(),
    /** One occurrence of a series that its provider keeps. */
    recurring: z.literal(true).optional()
  })
  .strict()
  .refine((v) => v.endsAt > v.startsAt);
export const systemCalendarReply = z
  .object({
    permission: z.enum(['unavailable', 'not-determined', 'denied', 'restricted', 'granted']),
    calendars: z
      .array(
        z
          .object({ id: reference, title: z.string().max(500), account: z.string().max(500) })
          .strict()
      )
      .max(128)
      .optional(),
    events: z.array(systemCalendarEvent).max(5000).optional(),
    cursor: z
      .string()
      .regex(/^[a-f0-9]{48}$/)
      .optional()
  })
  .strict();
export type SystemCalendarRequest = z.infer<typeof systemCalendarRequest>;
export type SystemCalendarReply = z.infer<typeof systemCalendarReply>;
export type SystemCalendarEvent = z.infer<typeof systemCalendarEvent>;
export type SystemCalendarPort = (request: SystemCalendarRequest) => Promise<SystemCalendarReply>;
