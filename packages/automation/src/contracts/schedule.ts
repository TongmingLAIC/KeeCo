import { z } from 'zod';

export const scheduleSchema = z
  .strictObject({
    kind: z.enum(['daily', 'weekly', 'monthly', 'once', 'change']),
    source: z.string().min(1).max(256).optional(),
    resource: z.string().min(1).max(1024).optional(),
    coalesceMs: z.number().int().min(0).max(600_000).optional(),
    initialCursor: z.string().min(1).max(1024).optional(),
    time: z
      .string()
      .regex(/^(?:[01]\d|2[0-3]):[0-5]\d$/)
      .optional(),
    weekdays: z.array(z.number().int().min(0).max(6)).min(1).max(7).optional(),
    dayOfMonth: z.number().int().min(1).max(31).optional(),
    runAt: z.iso.datetime({ offset: true }).optional(),
    timezone: z.string().trim().min(1).max(128).default('UTC')
  })
  .superRefine((value, ctx) => {
    try {
      new Intl.DateTimeFormat('en-US', { timeZone: value.timezone }).format();
    } catch {
      ctx.addIssue({ code: 'custom', path: ['timezone'], message: 'Unknown IANA timezone' });
    }
    if (value.kind === 'change') {
      if (!value.source || !value.resource)
        ctx.addIssue({ code: 'custom', message: 'Change source and resource required' });
      return;
    }
    const required = value.kind === 'once' ? 'runAt' : 'time';
    if (!value[required]) ctx.addIssue({ code: 'custom', path: [required], message: 'Required' });
    if (value.kind === 'weekly' && !value.weekdays)
      ctx.addIssue({ code: 'custom', path: ['weekdays'], message: 'Required' });
    if (value.kind === 'monthly' && !value.dayOfMonth)
      ctx.addIssue({ code: 'custom', path: ['dayOfMonth'], message: 'Required' });
  });
export type Schedule = z.infer<typeof scheduleSchema>;

/** A pending one-shot keeps its absolute instant even if the editor opens after it is due. */
export function canScheduleOnce(runAt: string | undefined, now: number, pending?: string | null) {
  if (!runAt) return false;
  const instant = Date.parse(runAt);
  return instant > now || (!!pending && instant === Date.parse(pending));
}

type CalendarSchedule =
  | { kind: 'daily'; time: string }
  | { kind: 'weekly'; time: string; weekdays: number[] }
  | { kind: 'monthly'; time: string; dayOfMonth: number };
type NormalizedSchedule = { timezone: string } & (
  | CalendarSchedule
  | { kind: 'once'; runAt: string }
  | {
      kind: 'change';
      source: string;
      resource: string;
      initialCursor?: string;
      coalesceMs?: number;
    }
);

export function normalizeSchedule(input: unknown): NormalizedSchedule {
  const value = scheduleSchema.parse(input);
  const { kind, timezone } = value;
  // The wire schema accepts historical surplus fields. Each domain variant
  // keeps just the fields for its kind, which the schema already required.
  switch (kind) {
    case 'change':
      return {
        kind,
        timezone,
        source: value.source!,
        resource: value.resource!,
        ...(value.coalesceMs ? { coalesceMs: value.coalesceMs } : {}),
        ...(value.initialCursor ? { initialCursor: value.initialCursor } : {})
      };
    case 'once':
      return { kind, timezone, runAt: new Date(value.runAt!).toISOString() };
    case 'weekly':
      return { kind, timezone, time: value.time!, weekdays: [...new Set(value.weekdays!)].sort() };
    case 'monthly':
      return { kind, timezone, time: value.time!, dayOfMonth: value.dayOfMonth! };
    case 'daily':
      return { kind, timezone, time: value.time! };
  }
}

const HOUR = 3_600_000;
const DAY = 24 * HOUR;
function formatter(zone: string): Intl.DateTimeFormat {
  return new Intl.DateTimeFormat('en-CA', {
    timeZone: zone,
    calendar: 'iso8601',
    numberingSystem: 'latn',
    hourCycle: 'h23',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit'
  });
}
/** Represent calendar components as a UTC scalar solely for calendar arithmetic. */
function wallTime(format: Intl.DateTimeFormat, instant: number): number {
  const fields = Object.fromEntries(format.formatToParts(instant).map((p) => [p.type, p.value]));
  const date = new Date(0);
  date.setUTCFullYear(Number(fields['year']), Number(fields['month']) - 1, Number(fields['day']));
  date.setUTCHours(Number(fields['hour']), Number(fields['minute']), Number(fields['second']), 0);
  return date.getTime();
}

/** Fold: earlier occurrence only. Gap: advance by the timezone offset jump.
 * Sampling both sides also handles half-hour shifts and skipped calendar dates.
 */
function resolveWallTime(format: Intl.DateTimeFormat, wall: number): number {
  const offsets = new Set<number>();
  for (let hours = -48; hours <= 48; hours += 6) {
    const sample = wall + hours * HOUR;
    offsets.add(wallTime(format, sample) - sample);
  }
  const candidates = [...offsets].map((offset) => ({
    instant: wall - offset,
    local: wallTime(format, wall - offset)
  }));
  const exact = candidates.filter((c) => c.local === wall).sort((a, b) => a.instant - b.instant);
  if (exact[0]) return exact[0].instant;
  const shifted = candidates
    .filter((c) => c.local > wall)
    .sort((a, b) => a.local - b.local || a.instant - b.instant);
  if (!shifted[0]) throw new Error('Cannot resolve automation wall clock');
  return shifted[0].instant;
}

/** Strictly after the instant; the caller persists each occurrence before advancing.
 * Missed executions are caught up in bounded batches, never silently erased.
 */
export function nextOccurrence(input: unknown, after: Date): Date | null {
  const schedule = normalizeSchedule(input);
  if (!Number.isFinite(after.getTime())) throw new Error('Invalid schedule cursor');
  if (schedule.kind === 'change') return null;
  if (schedule.kind === 'once') {
    const due = new Date(schedule.runAt);
    return due > after ? due : null;
  }
  const format = formatter(schedule.timezone);
  const local = new Date(wallTime(format, after.getTime()));
  local.setUTCHours(0, 0, 0, 0);
  const hour = Number(schedule.time.slice(0, 2));
  const minute = Number(schedule.time.slice(3));
  for (let offset = 0; offset < 370; offset++) {
    const day = new Date(local.getTime() + offset * DAY);
    if (schedule.kind === 'weekly' && !schedule.weekdays.includes(day.getUTCDay())) continue;
    if (schedule.kind === 'monthly') {
      const end = new Date(day);
      end.setUTCMonth(end.getUTCMonth() + 1, 0);
      if (day.getUTCDate() !== Math.min(schedule.dayOfMonth, end.getUTCDate())) continue;
    }
    const instant = resolveWallTime(format, day.getTime() + hour * HOUR + minute * 60_000);
    if (instant > after.getTime()) return new Date(instant);
  }
  throw new Error('No automation occurrence within a year');
}
