import { z } from 'zod';
import {
  agendaEventChangesSchema,
  allDayAgendaChangeSchema,
  preparedAgendaSchema,
  timedAgendaChangeSchema,
  todoWallTime,
  todoWallToInstant,
  type AgendaEvent,
  type AgendaEventChanges,
  type AgendaSnapshot,
  type PreparedAgenda,
  type ReadBack
} from '@keeco/contracts';
import { applyAgendaChanges } from './recurrence.js';
import { groupAgendaOccurrences, linkedAgendaOverlaps } from './occurrences.js';

const dayMinutes = 1440;
const minutes = z
  .number()
  .int()
  .min(-366 * dayMinutes)
  .max(366 * dayMinutes);
const shift = z.strictObject({
  kind: z.literal('shift'),
  startMinutes: minutes.describe('Minutes to move the start; negative is earlier.'),
  endMinutes: minutes.optional().describe('Minutes to move the end. Omit to keep the duration.')
});
const timed = z.strictObject({
  ...timedAgendaChangeSchema.shape,
  endsAt: timedAgendaChangeSchema.shape.endsAt.optional().describe('Omit to preserve duration.'),
  timeZone: timedAgendaChangeSchema.shape.timeZone.optional()
});
// A series is edited in the calendar form, where its scope is chosen.
const { time: _time, repeat: _repeat, ...fields } = agendaEventChangesSchema.shape;
const changesWith = <T extends z.ZodType>(time: T) =>
  z
    .strictObject({ ...fields, time: time.optional() })
    .refine((value) => Object.values(value).some((field) => field !== undefined));

const target = z.strictObject({
  sourceId: z.uuidv7(),
  eventId: z.uuidv7(),
  expectedRevisionAt: z.iso.datetime(),
  scope: z
    .literal('one')
    .optional()
    .describe('Set only after the user agreed to change just this occurrence of a series.')
});
const update = target.extend({
  onConflict: z
    .enum(['stop', 'continue'])
    .optional()
    .describe('What to do when the new time overlaps another event. Defaults to stop.')
});
export const agendaChangeRequests = {
  update: update.extend({
    changeDuration: z
      .boolean()
      .optional()
      .describe(
        'Only true when the user explicitly changes duration or switches between timed and all-day.'
      ),
    changes: changesWith(z.discriminatedUnion('kind', [timed, allDayAgendaChangeSchema, shift]))
  }),
  delete: target
};

export const preparedAgendaChanges = {
  update: update.extend({
    changes: changesWith(
      z.discriminatedUnion('kind', [timedAgendaChangeSchema, allDayAgendaChangeSchema])
    ),
    prepared: preparedAgendaSchema.optional()
  }),
  delete: target.extend({ prepared: preparedAgendaSchema.optional() })
};

export type AgendaChangeRequest = z.infer<typeof target> & {
  changeDuration?: boolean | undefined;
  changes?: z.infer<(typeof agendaChangeRequests)['update']>['changes'] | undefined;
  onConflict?: 'stop' | 'continue' | undefined;
};
export type PreparedAgendaChange = z.infer<typeof target> & {
  changes?: Omit<AgendaEventChanges, 'repeat'> | undefined;
  onConflict?: 'stop' | 'continue' | undefined;
  prepared?: PreparedAgenda | undefined;
};

/** One event with everything its calendar shows about it. */
export interface ObservedAgendaEvent {
  event: AgendaEvent;
  calendar: string;
  external: boolean;
  participants?: string[];
  text?: string;
}

const refuse = (statusCode: number, message: string) =>
  Object.assign(new Error(message), { statusCode, agendaPublicMessage: message });
const movedDay = (date: string, by: number) =>
  new Date(Date.parse(`${date}T00:00:00Z`) + by * 60_000).toISOString().slice(0, 10);

/** Whole days keep the wall clock, also across a daylight-saving change. */
function movedInstant(instant: string, by: number, zone: string) {
  const [date, clock] = todoWallTime(instant, zone).split('T');
  return (
    (by % dayMinutes === 0 && todoWallToInstant(`${movedDay(date!, by)}T${clock}`, zone)) ||
    new Date(Date.parse(instant) + by * 60_000).toISOString()
  );
}

export function agendaDuration(event: Pick<AgendaEvent, 'startsAt' | 'endsAt'>) {
  const duration = Date.parse(event.endsAt ?? '') - Date.parse(event.startsAt ?? '');
  return duration > 0 ? duration : undefined;
}

export function absoluteAgendaTime(
  event: AgendaEvent,
  time: NonNullable<NonNullable<AgendaChangeRequest['changes']>['time']>,
  fallbackZone: string
): NonNullable<AgendaEventChanges['time']> {
  if (time.kind === 'all-day') return time;
  if (time.kind === 'timed') {
    const duration = agendaDuration(event);
    const endsAt =
      time.endsAt ??
      (!event.allDay && duration
        ? new Date(Date.parse(time.startsAt) + duration).toISOString()
        : undefined);
    if (!endsAt) throw refuse(409, '无法沿用原时长，请给出新的起止时间。');
    if (Date.parse(endsAt) <= Date.parse(time.startsAt))
      throw refuse(400, '结束时间必须晚于开始时间。');
    return { ...time, endsAt, timeZone: time.timeZone ?? event.timeZone ?? fallbackZone };
  }
  const { startMinutes, endMinutes = startMinutes } = time;
  if (!event.startsAt || !event.endsAt)
    throw refuse(409, '此日程没有完整的起止时间，请给出新的起止时间。');
  if (event.allDay) {
    if (startMinutes % dayMinutes || endMinutes % dayMinutes)
      throw refuse(400, '全天日程只能按整天移动。');
    const dates = event.calendarDates ?? {
      start: event.startsAt.slice(0, 10),
      end: event.endsAt.slice(0, 10)
    };
    const moved = {
      kind: 'all-day' as const,
      startDate: movedDay(dates.start, startMinutes),
      endDate: movedDay(dates.end, endMinutes)
    };
    if (moved.endDate <= moved.startDate) throw refuse(400, '结束时间必须晚于开始时间。');
    return moved;
  }
  const timeZone = event.timeZone ?? fallbackZone;
  const startsAt = movedInstant(event.startsAt, startMinutes, timeZone);
  const duration = agendaDuration(event);
  const moved = {
    kind: 'timed' as const,
    startsAt,
    // Across a daylight-saving boundary only the new start follows the wall clock.
    endsAt:
      startMinutes === endMinutes && duration
        ? new Date(Date.parse(startsAt) + duration).toISOString()
        : movedInstant(event.endsAt, endMinutes, timeZone),
    timeZone
  };
  if (Date.parse(moved.endsAt) <= Date.parse(moved.startsAt))
    throw refuse(400, '结束时间必须晚于开始时间。');
  return moved;
}

/** Events the moved one would overlap. Copies of the same meeting in other calendars do not count. */
export function agendaConflicts(
  snapshot: AgendaSnapshot,
  eventId: string,
  changes: Omit<AgendaEventChanges, 'repeat'>
) {
  const copies = new Set(
    groupAgendaOccurrences(snapshot.events, snapshot.sources)
      .find((group) => group.members.some((member) => member.id === eventId))
      ?.members.map((member) => member.id)
  );
  const events = snapshot.events.flatMap((event) =>
    event.id === eventId
      ? [applyAgendaChanges(event, changes)]
      : copies.has(event.id)
        ? []
        : [event]
  );
  return linkedAgendaOverlaps({ ...snapshot, events }, [eventId]).overlaps.map((event) => ({
    eventId: event.id,
    title: event.title,
    startsAt: event.startsAt!,
    endsAt: event.endsAt!
  }));
}

export const describeAgendaConflicts = (
  conflicts: NonNullable<PreparedAgenda['conflicts']>,
  readable: boolean
) =>
  readable
    ? conflicts.map((item) => `「${item.title}」${item.startsAt} 至 ${item.endsAt}`).join('；')
    : `${conflicts.length} 场日程`;

const compared = ({ event, participants, text }: ObservedAgendaEvent) => ({
  title: event.title,
  startsAt: event.startsAt && Date.parse(event.startsAt),
  endsAt: event.endsAt && Date.parse(event.endsAt),
  allDay: event.allDay === true,
  timeZone: event.timeZone,
  location: [event.location?.name, event.location?.address],
  description: text ?? event.description,
  participants: participants ?? event.participants,
  reminderMinutesBefore: event.reminderMinutesBefore,
  joinUrl: event.joinUrl,
  meetingCode: event.meetingCode,
  status: event.calendarMissing ? 'missing' : event.status
});

/** Compare what a write left behind with what it should have. */
export function agendaReadBack(
  before: ObservedAgendaEvent,
  after: ObservedAgendaEvent,
  changes: Omit<AgendaEventChanges, 'repeat'> | undefined
): { settled: boolean; readBack: ReadBack } {
  if (!changes) {
    const gone = after.event.status === 'cancelled' || after.event.calendarMissing === true;
    return { settled: gone, readBack: { unexpected: gone ? [] : ['event.status'] } };
  }
  const expected = compared({ ...before, event: applyAgendaChanges(before.event, changes) });
  const actual = compared(after);
  const skipped = new Set<string>([
    ...(changes.time ? ['timeZone'] : []),
    // A provider's text includes the location.
    ...(changes.location !== undefined && after.external ? ['description'] : [])
  ]);
  const differing = (Object.keys(expected) as (keyof typeof expected)[]).filter(
    (key) => !skipped.has(key) && JSON.stringify(expected[key]) !== JSON.stringify(actual[key])
  );
  // The host compares requested values itself, except that a removed one has nothing to compare.
  const requested = new Set<string>([
    ...Object.keys(changes).filter((key) => key !== 'location' || changes.location),
    ...(changes.time ? ['startsAt', 'endsAt'] : [])
  ]);
  return {
    settled: !differing.length,
    readBack: {
      unexpected: differing.filter((key) => !requested.has(key)).map((key) => `event.${key}`)
    }
  };
}
