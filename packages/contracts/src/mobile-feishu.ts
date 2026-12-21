import { z } from 'zod';

export const mobileFeishuAccess = z.enum(['tasks', 'calendar', 'both', 'extra']);
export const mobileFeishuGroup = z.enum([
  'docs',
  'wiki',
  'drive',
  'sheets',
  'base',
  'meetings',
  'minutes',
  'contacts',
  'im',
  'mail',
  'approval',
  'okr',
  'attendance'
]);
export const mobileFeishuGroups = z
  .array(mobileFeishuGroup)
  .min(1)
  .max(mobileFeishuGroup.options.length)
  .refine((groups) => new Set(groups).size === groups.length);
const groups = mobileFeishuGroups.optional();
const id = z.uuidv7();
export const mobileFeishuRequest = z.discriminatedUnion('action', [
  z.strictObject({ action: z.literal('status') }),
  z
    .strictObject({ action: z.literal('connect'), access: mobileFeishuAccess, groups })
    .refine((x) => x.access !== 'extra' || x.groups !== undefined),
  z.strictObject({ action: z.enum(['poll', 'disconnect']), id }),
  z.strictObject({
    action: z.literal('tasks'),
    id,
    cursor: z.string().min(1).max(1024).optional()
  }),
  z.strictObject({
    action: z.literal('calendars'),
    id,
    offset: z.number().int().min(0).max(999).optional()
  }),
  z.strictObject({
    action: z.literal('events'),
    id,
    calendarId: z
      .string()
      .min(1)
      .max(1024)
      .refine((v) => v !== '.' && v !== '..'),
    from: z.iso.datetime(),
    to: z.iso.datetime()
  })
]);

const title = z.string().max(500);
const access = mobileFeishuAccess;
export const mobileFeishuResponse = z.discriminatedUnion('phase', [
  z.strictObject({ phase: z.literal('idle') }),
  z.strictObject({
    phase: z.literal('waiting'),
    id,
    access,
    groups,
    stage: z.enum(['application', 'consent']),
    userCode: z.string().regex(/^[a-zA-Z0-9_-]{1,128}$/),
    expiresAt: z.number(),
    retryInMs: z.number().int().nonnegative()
  }),
  z.strictObject({ phase: z.literal('connected'), id, access, groups, label: title }),
  z.strictObject({ phase: z.literal('expired'), id }),
  z.strictObject({ phase: z.literal('registered'), id }),
  z.strictObject({
    phase: z.literal('tasks'),
    id,
    items: z
      .array(z.strictObject({ title, guid: z.string().regex(/^[a-zA-Z0-9_-]{1,128}$/) }))
      .max(30),
    cursor: z.string().min(1).max(1024).optional()
  }),
  z.strictObject({
    phase: z.literal('calendars'),
    id,
    items: z
      .array(
        z.strictObject({
          title,
          calendarId: z.string().min(1).max(1024)
        })
      )
      .max(24),
    nextOffset: z.number().int().positive().max(999).optional()
  }),
  z.strictObject({
    phase: z.literal('events'),
    id,
    items: z
      .array(
        z.strictObject({
          title,
          eventId: z.string().min(1).max(1024).optional(),
          startsAt: z.iso.datetime(),
          endsAt: z.iso.datetime(),
          allDay: z.boolean()
        })
      )
      .max(100),
    more: z.boolean()
  }),
  z.strictObject({
    phase: z.literal('error'),
    reason: z.enum(['unavailable', 'changed', 'failed', 'denied', 'retry'])
  })
]);
export type MobileFeishuRequest = z.infer<typeof mobileFeishuRequest>;
export type MobileFeishuResponse = z.infer<typeof mobileFeishuResponse>;
