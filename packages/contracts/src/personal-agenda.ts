import { validPersonalTimeZone } from './personal-time-zone.js';
import { z } from 'zod';
export const agendaRepeatRuleSchema = z.strictObject({
  frequency: z.enum(['daily', 'weekly', 'monthly']),
  until: z.iso.date().nullable()
});
export type AgendaRepeatRule = z.infer<typeof agendaRepeatRuleSchema>;
export const agendaSeriesScopeSchema = z.enum(['one', 'following', 'series']);
export type AgendaSeriesScope = z.infer<typeof agendaSeriesScopeSchema>;

const instant = z.iso.datetime({ offset: true });
const timeZone = z.string().min(1).max(100).refine(validPersonalTimeZone);
export const timedAgendaChangeSchema = z
  .strictObject({ kind: z.literal('timed'), startsAt: instant, endsAt: instant, timeZone })
  .refine((value) => Date.parse(value.endsAt) > Date.parse(value.startsAt));
export const allDayAgendaChangeSchema = z
  .strictObject({ kind: z.literal('all-day'), startDate: z.iso.date(), endDate: z.iso.date() })
  .refine((value) => value.endDate > value.startDate);
const participants = z.array(z.string().trim().min(1).max(200)).max(100);
const reminderMinutesBefore = z.number().int().min(0).max(10080).nullable();
const time = z.discriminatedUnion('kind', [timedAgendaChangeSchema, allDayAgendaChangeSchema]);
export const agendaEventChangesSchema = z
  .strictObject({
    title: z.string().trim().min(1).max(500).optional(),
    time: time.optional(),
    location: z
      .strictObject({
        name: z.string().trim().min(1).max(512),
        address: z.string().trim().min(1).max(255).optional()
      })
      .nullable()
      .optional(),
    description: z.string().max(20000).optional(),
    participants: participants.optional(),
    reminderMinutesBefore: reminderMinutesBefore.optional(),
    repeat: agendaRepeatRuleSchema.nullable().optional()
  })
  .refine((value) => Object.values(value).some((field) => field !== undefined));

export type AgendaEventChanges = z.infer<typeof agendaEventChangesSchema>;

/** What the user confirms besides the new values. Only the host fills it in. */
export const preparedAgendaSchema = z.strictObject({
  calendar: z.string(),
  external: z.boolean(),
  title: z.string(),
  startsAt: z.string().nullable(),
  endsAt: z.string().nullable(),
  /** Retained from the original event for a move, checked again after the write. */
  preserveDurationMs: z.number().int().positive().optional(),
  allDay: z.boolean().optional(),
  location: z.string().optional(),
  participants: z.array(z.string()).optional(),
  /** Overlaps the user is asked to accept. */
  conflicts: z
    .array(
      z.strictObject({
        eventId: z.string(),
        title: z.string(),
        startsAt: z.string(),
        endsAt: z.string()
      })
    )
    .optional(),
  /** Calendars that could not be checked for overlaps. */
  unchecked: z.array(z.string()).optional()
});
export type PreparedAgenda = z.infer<typeof preparedAgendaSchema>;

/** A caller's observed version is a conflict precondition, never authority or a
 * claim of a remote atomic compare-and-swap. Correlation belongs to the original ledger. */
export const agendaEventMutationSchema = z.discriminatedUnion('kind', [
  z.strictObject({
    kind: z.literal('update'),
    commandKey: z.string().min(1).max(200),
    expectedRevisionAt: z.iso.datetime(),
    scope: agendaSeriesScopeSchema.optional(),
    confirmExceptionLoss: z.boolean().optional(),
    changes: agendaEventChangesSchema
  }),
  z.strictObject({
    kind: z.literal('delete'),
    commandKey: z.string().min(1).max(200),
    expectedRevisionAt: z.iso.datetime(),
    scope: agendaSeriesScopeSchema.optional()
  })
]);

export const personalAgendaInput = z
  .strictObject({
    title: z.string().trim().min(1).max(500),
    text: z.string().max(20000).default(''),
    startsAt: instant
      .transform((v) => new Date(v).toISOString())
      .nullable()
      .default(null),
    endsAt: instant
      .transform((v) => new Date(v).toISOString())
      .nullable()
      .default(null),
    timeZone: timeZone.optional(),
    location: z
      .strictObject({
        name: z.string().trim().min(1).max(512),
        address: z.string().trim().min(1).max(255).optional()
      })
      .optional(),
    participants: participants.optional(),
    reminderMinutesBefore: reminderMinutesBefore.optional(),
    repeat: agendaRepeatRuleSchema.optional()
  })
  .refine(
    (v) => !v.endsAt || Boolean(v.startsAt && v.endsAt > v.startsAt),
    '结束时间必须晚于开始时间'
  );
