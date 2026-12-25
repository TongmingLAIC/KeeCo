import { z } from 'zod';
import {
  contactCard,
  contactChanges,
  contactQuery,
  mobileCalendarList,
  mobileCalendarRecord,
  mobileContactRecord,
  mobileDeviceReference,
  mobileReminderRecord
} from './mobile-device.js';

/** The calendar, reminders and contacts that the operating system keeps for the person. */
export const systemRecordDomains = ['calendar', 'reminders', 'contacts'] as const;
export type SystemRecordDomain = (typeof systemRecordDomains)[number];

const timestamp = z.iso.datetime({ offset: true });
const cursor = z.string().regex(/^[1-9]\d{0,14}$/);
const page = {
  limit: z.number().int().min(1).max(100).optional(),
  cursor: cursor.optional()
};
/**
 * A record as it was last read. The reference alone tells a person nothing when they approve a
 * change, and the name alone can be ambiguous, so the system changes a record only if both match.
 */
const named = z.strictObject({ ref: mobileDeviceReference, title: z.string().min(1).max(500) });
const repeat = z
  .strictObject({
    every: z.enum(['day', 'week', 'month', 'year']),
    interval: z.number().int().min(1).max(99).optional(),
    count: z.number().int().min(2).max(999).optional(),
    until: z.iso.date().optional()
  })
  .refine((value) => value.count === undefined || value.until === undefined, {
    message: 'Give count or until, not both.'
  });
const priority = z.enum(['none', 'low', 'medium', 'high']);

const timed = z.strictObject({
  title: z.string().trim().min(1).max(500),
  startAt: timestamp,
  endAt: timestamp,
  allDay: z.boolean().optional(),
  location: z.string().max(500).optional(),
  notes: z.string().max(2000).optional(),
  alertMinutesBefore: z
    .number()
    .int()
    .min(0)
    .max(28 * 1440)
    .optional()
});
const day = 86_400_000;
const spans = (value: { startAt: string; endAt: string }) => {
  const length = Date.parse(value.endAt) - Date.parse(value.startAt);
  return length > 0 && length <= 31 * day;
};
const midnight = /T00:00(?::00(?:\.0+)?)?(?:Z|[+-]\d{2}:\d{2})$/;
/** An all-day event names dates in the sender's own offset. Its last date is excluded. */
const validPeriod = (value: { startAt: string; endAt: string; allDay?: boolean | undefined }) =>
  spans(value) &&
  (!value.allDay ||
    (midnight.test(value.startAt) &&
      midnight.test(value.endAt) &&
      value.endAt.slice(0, 10) > value.startAt.slice(0, 10)));
const periodMessage = {
  message:
    'endAt must follow startAt within 31 days. An all-day event starts and ends at 00:00 and excludes its last date.'
};
const oneDue = (value: { dueAt?: unknown; dueOn?: unknown }) =>
  value.dueAt === undefined || value.dueOn === undefined;
const oneDueMessage = { message: 'Give dueAt for a time or dueOn for a whole day, not both.' };
const changes = (identity: string) => (value: Record<string, unknown>) =>
  Object.keys(value).some((key) => key !== identity && value[key] !== undefined);
const changesMessage = { message: 'Name at least one field to change.' };

export const systemRecordActions = {
  'calendars.list': z.strictObject(page),
  'events.list': z
    .strictObject({ startAt: timestamp, endAt: timestamp, calendar: named.optional(), ...page })
    .refine(spans, periodMessage),
  'events.create': timed
    .extend({ calendar: named.optional(), repeat: repeat.optional() })
    .refine(validPeriod, periodMessage),
  'events.update': z
    .strictObject({
      event: named,
      title: timed.shape.title.optional(),
      startAt: timestamp.optional(),
      endAt: timestamp.optional(),
      location: timed.shape.location,
      notes: timed.shape.notes
    })
    .refine(changes('event'), changesMessage)
    .refine(
      ({ startAt, endAt }) =>
        startAt === undefined && endAt === undefined
          ? true
          : !!startAt && !!endAt && spans({ startAt, endAt }),
      { message: 'Give startAt and endAt together, within 31 days.' }
    ),
  'events.delete': z.strictObject({ event: named }),
  /** Hands a filled-in event to the default calendar application, where the person saves it. */
  'events.open': timed.refine(validPeriod, periodMessage),
  'reminderLists.list': z.strictObject(page),
  'reminders.list': z.strictObject({
    completed: z.boolean().optional(),
    list: named.optional(),
    ...page
  }),
  'reminders.create': z
    .strictObject({
      title: z.string().trim().min(1).max(500),
      notes: z.string().max(2000).optional(),
      dueAt: timestamp.optional(),
      dueOn: z.iso.date().optional(),
      priority: priority.optional(),
      list: named.optional(),
      repeat: repeat.optional()
    })
    .refine(oneDue, oneDueMessage)
    .refine((value) => !value.repeat || !!(value.dueAt ?? value.dueOn), {
      message: 'A repeating reminder needs a due date.'
    }),
  'reminders.update': z
    .strictObject({
      reminder: named,
      title: z.string().trim().min(1).max(500).optional(),
      notes: z.string().max(2000).optional(),
      dueAt: timestamp.nullable().optional(),
      dueOn: z.iso.date().optional(),
      priority: priority.optional(),
      completed: z.boolean().optional()
    })
    .refine(changes('reminder'), changesMessage)
    .refine(oneDue, oneDueMessage),
  'reminders.delete': z.strictObject({ reminder: named }),
  'contacts.list': contactQuery.safeExtend(page),
  'contacts.create': contactCard,
  'contacts.update': z
    .strictObject({
      contact: named,
      ...contactChanges
    })
    .refine(changes('contact'), changesMessage),
  'contacts.delete': z.strictObject({ contact: named }),
  /** Hands a filled-in card to the default contacts application, where the person saves it. */
  'contacts.open': contactCard
} as const;
export type SystemRecordAction = keyof typeof systemRecordActions;
const actionId = z.enum(Object.keys(systemRecordActions) as [SystemRecordAction]);
/** What a desktop reports that this computer can do. */
export const systemRecordsOffer = z.array(actionId);
export type SystemRecordInput<Action extends SystemRecordAction> = z.input<
  (typeof systemRecordActions)[Action]
>;

export const systemCalendarEntry = mobileCalendarList.extend({ writable: z.boolean() });
export const systemEventRecord = mobileCalendarRecord.extend({ recurring: z.boolean() });
export const systemReminderList = systemCalendarEntry;
export const systemReminderRecord = mobileReminderRecord.extend({
  dueOn: z.iso.date().optional(),
  priority,
  recurring: z.boolean()
});
export const systemContactRecord = mobileContactRecord;

/** What each read returns a page of, and what each write returns once it is read back. */
const records = {
  'calendars.list': systemCalendarEntry,
  'events.list': systemEventRecord,
  'events.create': systemEventRecord,
  'events.update': systemEventRecord,
  'reminderLists.list': systemReminderList,
  'reminders.list': systemReminderRecord,
  'reminders.create': systemReminderRecord,
  'reminders.update': systemReminderRecord,
  'contacts.list': systemContactRecord,
  'contacts.create': systemContactRecord,
  'contacts.update': systemContactRecord
} as const;

/** A page for a read, the stored record for a write, and nothing for a deletion or a handover. */
export type SystemRecordResult<Action extends SystemRecordAction> = Action extends `${string}.list`
  ? {
      readonly records: z.infer<(typeof records)[Action & keyof typeof records]>[];
      readonly cursor?: string;
    }
  : Action extends keyof typeof records
    ? z.infer<(typeof records)[Action]>
    : void;

export const systemRecordAccess = z.enum([
  'granted',
  'not-determined',
  'denied',
  'restricted',
  'unavailable'
]);
export type SystemRecordAccess = z.infer<typeof systemRecordAccess>;
export const systemRecordRefusal = z.enum([
  /** The person has not granted KeeCo access, or the device's administrator forbids it. */
  'denied',
  'restricted',
  /** This computer does not offer the operation. */
  'unavailable',
  /** The record is gone, or is no longer the one that was named. */
  'changed',
  'read-only',
  'invalid',
  /** The system accepted the write, but reading it back did not confirm it. */
  'unverified'
]);
export type SystemRecordRefusal = z.infer<typeof systemRecordRefusal>;

const reply = z.discriminatedUnion('status', [
  z.strictObject({ status: z.literal('access'), access: systemRecordAccess }),
  z.strictObject({
    status: z.literal('records'),
    records: z.array(z.unknown()).max(100),
    cursor: cursor.optional()
  }),
  z.strictObject({ status: z.literal('written'), record: z.unknown().optional() }),
  z.strictObject({ status: z.literal('opened') }),
  z.strictObject({ status: z.literal('refused'), reason: systemRecordRefusal })
]);
export type SystemRecordsReply = z.infer<typeof reply>;

export const systemRecordsRequest = z.discriminatedUnion('kind', [
  z.strictObject({ kind: z.literal('access'), domain: z.enum(systemRecordDomains) }),
  /** Lets the system ask the person for access. Nothing else may show that prompt. */
  z.strictObject({ kind: z.literal('request'), domain: z.enum(systemRecordDomains) }),
  z.strictObject({
    kind: z.literal('run'),
    action: actionId,
    eventUid: z.uuidv7().optional(),
    input: z.record(z.string(), z.unknown())
  })
]);
export type SystemRecordsRequest = z.infer<typeof systemRecordsRequest>;
export type SystemRecordsPort = (request: SystemRecordsRequest) => Promise<SystemRecordsReply>;

/** Checks a request against the action it names. */
export function parseSystemRecordsRequest(value: unknown): SystemRecordsRequest {
  const request = systemRecordsRequest.parse(value);
  return request.kind === 'run'
    ? { ...request, input: systemRecordActions[request.action].parse(request.input) }
    : request;
}

/** Checks a reply against what the request may return, so that no other record shape passes. */
export function parseSystemRecordsReply(
  request: SystemRecordsRequest,
  value: unknown
): SystemRecordsReply {
  const result = reply.parse(value);
  if (result.status === 'refused') return result;
  const expected =
    request.kind !== 'run'
      ? 'access'
      : request.action.endsWith('.list')
        ? 'records'
        : request.action.endsWith('.open')
          ? 'opened'
          : 'written';
  if (result.status !== expected) throw new Error('system_records_reply_invalid');
  if (request.kind !== 'run' || !Object.hasOwn(records, request.action)) return result;
  const record = records[request.action as keyof typeof records];
  if (result.status === 'records')
    return { ...result, records: result.records.map((row) => record.parse(row)) };
  if (result.status === 'written') return { ...result, record: record.parse(result.record) };
  return result;
}

/** A write whose outcome is unknown must not be repeated blindly. */
export const isSystemRecordWrite = (action: SystemRecordAction): boolean =>
  !action.endsWith('.list');

export const systemRecordDomain = (action: SystemRecordAction): SystemRecordDomain =>
  action.startsWith('reminder')
    ? 'reminders'
    : action.startsWith('contacts')
      ? 'contacts'
      : 'calendar';
