import { newEntityId } from '@keeco/ids';
import {
  todoWallTime,
  todoWallToInstant,
  type AgendaEvent,
  type AgendaEventChanges,
  type AgendaRepeatRule,
  type AgendaSource
} from '@keeco/contracts';
import type { AgendaEventMutation } from './mutations.js';
import { agendaWriteConflict, type AgendaStore, type AgendaSeriesWrite } from './store.js';

import type { Template, Segment, Series, AgendaRow } from '../../libraries/calendar/store.js';
export type { AgendaRow } from '../../libraries/calendar/store.js';
export type AgendaDateRange = { from: string; until: string };
const dayMs = 86_400_000;
const dayNumber = (date: string) => Date.parse(date + 'T00:00:00Z') / dayMs;
const dayAt = (day: number) => new Date(day * dayMs).toISOString().slice(0, 10);
const shiftDay = (date: string, count: number) => dayAt(dayNumber(date) + count);
const wall = (t: Template) => todoWallTime(t.startsAt, t.timeZone);
const anchor = (segment: Segment) => wall(segment.template).slice(0, 10);

function fail(statusCode: number, message: string, code = 'agenda_request_failed') {
  return Object.assign(new Error(message), { statusCode, code, agendaPublicMessage: message });
}

export function publicAgendaEvent(row: AgendaRow): AgendaEvent {
  const { series: _series, seriesSlot: _slot, ...event } = row;
  return event;
}

export function applyAgendaChanges(event: AgendaEvent, changes: AgendaEventChanges) {
  const updated = { ...event };
  if (changes.title !== undefined) updated.title = changes.title;
  if (changes.location) {
    const { name, address } = changes.location;
    updated.location = { name, ...(address ? { address } : {}) };
  }
  if (changes.location === null) delete updated.location;
  if (changes.description !== undefined) updated.description = changes.description;
  if (changes.participants !== undefined) updated.participants = changes.participants;
  if (changes.reminderMinutesBefore !== undefined)
    updated.reminderMinutesBefore = changes.reminderMinutesBefore;
  const time = changes.time;
  if (time?.kind === 'timed') {
    updated.startsAt = new Date(time.startsAt).toISOString();
    updated.endsAt = new Date(time.endsAt).toISOString();
    updated.timeZone = time.timeZone;
    updated.allDay = false;
    delete updated.calendarDates;
  }
  if (time?.kind === 'all-day') {
    updated.startsAt = time.startDate + 'T00:00:00.000Z';
    updated.endsAt = time.endDate + 'T00:00:00.000Z';
    updated.calendarDates = { start: time.startDate, end: time.endDate };
    updated.allDay = true;
  }
  return updated;
}

export function retainAgendaReminder(previous: AgendaEvent, next: AgendaEvent) {
  if (
    next.status !== previous.status ||
    next.title !== previous.title ||
    next.startsAt !== previous.startsAt ||
    next.endsAt !== previous.endsAt ||
    next.allDay !== previous.allDay ||
    next.reminderMinutesBefore !== previous.reminderMinutesBefore
  )
    delete next.nativeReminderKey;
}

function templateOf(event: AgendaEvent): Template {
  const { title, location, description, participants, reminderMinutesBefore, startsAt, endsAt } =
    event;
  if (event.allDay || !startsAt || !endsAt || Date.parse(endsAt) <= Date.parse(startsAt))
    throw fail(400, '重复日程需要有效的开始和结束时间。');
  if (Date.parse(endsAt) - Date.parse(startsAt) > 31 * dayMs)
    throw fail(400, '重复日程的单场时长不能超过 31 天。');
  return {
    title,
    startsAt,
    endsAt,
    timeZone: event.timeZone ?? 'UTC',
    ...(location ? { location } : {}),
    ...(description !== undefined ? { description } : {}),
    ...(participants !== undefined ? { participants } : {}),
    ...(reminderMinutesBefore !== undefined ? { reminderMinutesBefore } : {})
  };
}

function validateSegment(segment: Segment) {
  if (segment.rule?.until && segment.rule.until < anchor(segment))
    throw fail(400, '重复结束日期不能早于该段的第一场。');
  return segment;
}

export function startAgendaSeries(event: AgendaRow, rule: AgendaRepeatRule): AgendaRow {
  const template = templateOf(event);
  const date = wall(template).slice(0, 10);
  const segment = validateSegment({
    id: event.id,
    template,
    rule,
    monthDay: Number(date.slice(8))
  });
  return {
    ...event,
    recurrence: { seriesId: event.id, occurrenceDate: date, rule },
    seriesSlot: { segmentId: segment.id },
    series: { segments: [segment], revisionAt: event.revisionAt }
  };
}

function hasSlot(segment: Segment, date: string, first = anchor(segment)): boolean {
  if (date < first || (segment.before && date >= segment.before)) return false;
  if (date === first) return true;
  const rule = segment.rule;
  if (!rule || (rule.until && date > rule.until)) return false;
  if (rule.frequency === 'daily') return true;
  if (rule.frequency === 'weekly') return (dayNumber(date) - dayNumber(first)) % 7 === 0;
  const monthEnd = new Date(date + 'T00:00:00Z');
  monthEnd.setUTCMonth(monthEnd.getUTCMonth() + 1, 0);
  return Number(date.slice(8)) === Math.min(segment.monthDay, monthEnd.getUTCDate());
}

function timedSlot(segment: Segment, date: string, first = anchor(segment)) {
  const template = segment.template;
  if (date === first) return template;
  const local = date + wall(template).slice(10);
  // Match personal to-dos: advance a missing DST time by an hour.
  const startsAt =
    todoWallToInstant(local, template.timeZone) ??
    todoWallToInstant(
      new Date(Date.parse(local + 'Z') + 3_600_000).toISOString().slice(0, 19),
      template.timeZone
    );
  if (!startsAt) return null;
  const duration = Date.parse(template.endsAt) - Date.parse(template.startsAt);
  return { ...template, startsAt, endsAt: new Date(Date.parse(startsAt) + duration).toISOString() };
}

function project(
  row: AgendaRow,
  rootId: string,
  segment: Segment,
  date: string,
  revisionAt: string
): AgendaRow | null {
  const entry = timedSlot(segment, date);
  if (!entry) return null;
  const slot = row.seriesSlot;
  const old = publicAgendaEvent(row);
  delete old.location;
  delete old.description;
  delete old.participants;
  delete old.reminderMinutesBefore;
  const next: AgendaRow = applyAgendaChanges(
    {
      ...old,
      ...entry,
      allDay: false,
      status: slot?.cancelled ? 'cancelled' : 'scheduled',
      revisionAt
    },
    slot?.overrides ?? {}
  );
  next.recurrence = { seriesId: rootId, occurrenceDate: date, rule: segment.rule };
  next.seriesSlot = { ...slot, segmentId: segment.id };
  delete next.seriesSlot.detached;
  retainAgendaReminder(row, next);
  if (next.startsAt !== row.startsAt || next.status === 'cancelled') next.dismissedUntil = null;
  return next;
}

function newSlot(root: AgendaRow, segment: Segment, date: string) {
  const id = newEntityId();
  return project(
    {
      id,
      sourceId: root.sourceId,
      externalId: 'occurrence:' + id,
      title: root.title,
      evidence: 'manual',
      observedAt: root.observedAt,
      revisionAt: root.series!.revisionAt,
      status: 'scheduled',
      startsAt: null,
      endsAt: null,
      joinUrl: null,
      dismissedUntil: null
    },
    root.id,
    segment,
    date,
    root.series!.revisionAt
  );
}

export async function expandAgendaSeries(
  store: AgendaStore,
  owner: string,
  sources: readonly AgendaSource[],
  range: AgendaDateRange
): Promise<AgendaRow[]> {
  const rows = await store.events(owner);
  if (!store.saveSeriesEvents) return rows;
  const activeSources = new Map(
    sources
      .filter((s) => s.enabled && s.provider === 'keeco' && s.connection === 'manual')
      .map((s) => [s.id, s])
  );
  const existing = new Set(
    rows.flatMap((row) =>
      row.recurrence && row.seriesSlot && !row.seriesSlot.detached
        ? [row.seriesSlot.segmentId + ':' + row.recurrence.occurrenceDate]
        : []
    )
  );
  for (const root of rows.filter((row) => row.series)) {
    const source = activeSources.get(root.sourceId);
    if (!source) continue;
    const writes: AgendaSeriesWrite[] = [];
    for (const segment of root.series!.segments) {
      const first = anchor(segment);
      const days = Math.ceil(
        (Date.parse(segment.template.endsAt) - Date.parse(segment.template.startsAt)) / dayMs
      );
      const from = Math.max(dayNumber(first), dayNumber(range.from) - days - 1);
      const to = Math.min(
        dayNumber(range.until) + 1,
        segment.before ? dayNumber(segment.before) : Infinity,
        segment.rule?.until ? dayNumber(segment.rule.until) + 1 : Infinity,
        segment.rule ? Infinity : dayNumber(first) + 1
      );
      for (let day = from; day < to; day++) {
        const date = dayAt(day);
        if (!hasSlot(segment, date, first) || existing.has(segment.id + ':' + date)) continue;
        const event = newSlot(root, segment, date);
        if (event) writes.push({ event, previous: null });
      }
    }
    if (writes.length) {
      // Fence expansion against a concurrent series edit as well as other expansions.
      const updatedRoot = {
        ...root,
        series: { ...root.series!, materialized: (root.series!.materialized ?? 0) + writes.length }
      };
      await store.saveSeriesEvents(owner, source, [
        { event: updatedRoot, previous: root },
        ...writes
      ]);
      rows[rows.indexOf(root)] = updatedRoot;
      for (const write of writes) rows.push(write.event);
    }
  }
  return rows;
}

function templateWithChanges(segment: Segment, changes: AgendaEventChanges): Template {
  // The template carries no individual state. Overrides are applied to each resulting slot.
  const event = segment.template as AgendaEvent;
  return templateOf(applyAgendaChanges(event, changes));
}

function movedTemplate(segment: Segment, time: Template, dayDelta: number): Template {
  const target = shiftDay(anchor(segment), dayDelta);
  const moved = timedSlot({ ...segment, template: time }, target);
  if (!moved) throw fail(400, '该日期在所选时区没有有效的开始时间。');
  return {
    ...segment.template,
    startsAt: moved.startsAt,
    endsAt: moved.endsAt,
    timeZone: time.timeZone
  };
}

export async function mutateAgendaSeries(
  store: AgendaStore,
  owner: string,
  source: AgendaSource,
  rows: AgendaRow[],
  selected: AgendaRow,
  input: AgendaEventMutation,
  revisionAt: string,
  digest: string
): Promise<AgendaEvent> {
  if (!store.saveSeriesEvents || !selected.recurrence || !selected.seriesSlot)
    throw agendaWriteConflict();
  const root = rows.find((row) => row.id === selected.recurrence!.seriesId);
  if (!root?.series) throw agendaWriteConflict();
  const series = root.series;
  if (series.lastMutation?.commandKey === input.commandKey) {
    if (series.lastMutation.digest !== digest || series.lastMutation.eventId !== selected.id)
      throw agendaWriteConflict();
    return publicAgendaEvent(selected);
  }
  if (selected.revisionAt !== input.expectedRevisionAt || selected.status === 'cancelled')
    throw agendaWriteConflict();
  if (!input.scope) throw fail(400, '请选择要修改的日程范围。');

  const sourceIndex = series.segments.findIndex(
    (item) => item.id === selected.seriesSlot!.segmentId
  );
  const active = series.segments[sourceIndex];
  const date = selected.recurrence.occurrenceDate;
  if (!active || selected.seriesSlot.detached || !hasSlot(active, date))
    throw agendaWriteConflict();
  const { repeat, time, ...metadata } = input.kind === 'update' ? input.changes : {};
  if (input.scope === 'one' && repeat !== undefined)
    throw fail(400, '仅修改这一次时不能改变重复规则。');
  const revised = (segment: Segment) => ({
    ...segment,
    template: templateWithChanges(segment, metadata)
  });
  let segments = series.segments;
  let replacement: Segment | undefined;
  let dateDelta = 0;
  let mapShiftedDates = false;

  if (input.scope === 'following') {
    const prefix = segments.slice(0, sourceIndex);
    if (date > anchor(active)) prefix.push({ ...active, before: date });
    if (input.kind === 'delete') segments = prefix;
    else if (time || repeat !== undefined) {
      const slot = timedSlot(active, date)!;
      const base = revised({ ...active, template: slot });
      const template = time ? templateWithChanges(base, { time }) : base.template;
      dateDelta = dayNumber(wall(template).slice(0, 10)) - dayNumber(date);
      mapShiftedDates = repeat === undefined;
      replacement = validateSegment({
        id: newEntityId(),
        template,
        rule: repeat === undefined ? active.rule : repeat,
        monthDay:
          dateDelta || (repeat && repeat.frequency !== active.rule?.frequency)
            ? Number(wall(template).slice(8, 10))
            : active.monthDay,
        ...(repeat === undefined && active.before
          ? { before: shiftDay(active.before, dateDelta) }
          : {})
      });
      const tail =
        time && repeat === undefined
          ? segments.slice(sourceIndex + 1).map((segment) =>
              validateSegment({
                ...revised(segment),
                template: templateWithChanges(
                  { ...segment, template: movedTemplate(segment, template, dateDelta) },
                  metadata
                ),
                ...(segment.before ? { before: shiftDay(segment.before, dateDelta) } : {}),
                monthDay: dateDelta
                  ? Number(shiftDay(anchor(segment), dateDelta).slice(8, 10))
                  : segment.monthDay
              })
            )
          : [];
      segments = [...prefix, replacement, ...tail];
    } else {
      const slot = timedSlot(active, date)!;
      replacement = revised({ ...active, id: newEntityId(), template: slot });
      segments = [...prefix, replacement, ...segments.slice(sourceIndex + 1).map(revised)];
    }
  }
  if (input.scope === 'series') {
    if (input.kind === 'delete') segments = [];
    else {
      const timed = time ? templateWithChanges(active, { time }) : undefined;
      dateDelta = timed ? dayNumber(wall(timed).slice(0, 10)) - dayNumber(date) : 0;
      mapShiftedDates = repeat === undefined;
      const moved = (segment: Segment) => {
        const next = revised(segment);
        if (timed) {
          next.template = movedTemplate(next, timed, dateDelta);
          if (dateDelta) {
            next.monthDay = Number(wall(next.template).slice(8, 10));
            if (next.before) next.before = shiftDay(next.before, dateDelta);
          }
        }
        return next;
      };
      if (repeat && segments.every((segment) => segment.rule?.frequency === repeat.frequency)) {
        mapShiftedDates = true;
        const until = repeat.until;
        const next = segments.map(moved);
        validateSegment({ ...next[0]!, rule: repeat });
        segments = next
          .filter((segment) => !until || anchor(segment) <= until)
          .map((segment) => ({ ...segment, rule: repeat }));
      } else if (repeat !== undefined) {
        const first = moved(segments[0]!);
        delete first.before;
        replacement = validateSegment({ ...first, rule: repeat });
        segments = [replacement];
      } else segments = segments.map((segment) => validateSegment(moved(segment)));
    }
  }

  const nextSeries: Series = {
    ...series,
    segments,
    revisionAt,
    lastMutation: { commandKey: input.commandKey, digest, eventId: selected.id }
  };
  const writes: AgendaSeriesWrite[] = [];
  let lost = 0;
  const used = new Set<string>();
  const members = rows.filter(
    (row) => row.recurrence?.seriesId === root.id && !row.seriesSlot?.detached
  );
  // The selected occurrence keeps its identity when it becomes the first slot of a new suffix.
  members.sort((a, b) => Number(b.id === selected.id) - Number(a.id === selected.id));
  for (const row of members) {
    const slot = row.seriesSlot!;
    const oldDate = row.recurrence!.occurrenceDate;
    const index = series.segments.findIndex((item) => item.id === slot.segmentId);
    const inSuffix = index > sourceIndex || (index === sourceIndex && oldDate >= date);
    const shifted = mapShiftedDates && (input.scope === 'series' || inSuffix);
    const newDate =
      input.scope === 'following' && replacement && row.id === selected.id
        ? anchor(replacement)
        : shiftDay(oldDate, shifted ? dateDelta : 0);
    const target =
      segments.find((item) => item.id === slot.segmentId && hasSlot(item, newDate)) ??
      (input.scope === 'series' || (input.scope === 'following' && inSuffix)
        ? replacement && hasSlot(replacement, newDate)
          ? replacement
          : undefined
        : undefined);
    const key = target && target.id + ':' + newDate;
    const once = input.scope === 'one' && row.id === selected.id;
    let rowWithOverride: AgendaRow = once
      ? {
          ...row,
          seriesSlot: {
            ...slot,
            ...(input.kind === 'delete'
              ? { cancelled: true }
              : { overrides: { ...slot.overrides, ...metadata, ...(time ? { time } : {}) } })
          }
        }
      : row;
    if (input.scope === 'following' && row.id === selected.id && time && slot.overrides?.time) {
      const { time: _overridden, ...remaining } = slot.overrides;
      const adjusted = { ...slot };
      if (Object.keys(remaining).length) adjusted.overrides = remaining;
      else delete adjusted.overrides;
      rowWithOverride = { ...row, seriesSlot: adjusted };
    }
    let event =
      target && key && !used.has(key)
        ? project(rowWithOverride, root.id, target, newDate, revisionAt)
        : null;
    if (event && key) used.add(key);
    if (!event) {
      if (slot.cancelled || slot.overrides) lost++;
      event = {
        ...row,
        status: 'cancelled',
        revisionAt,
        dismissedUntil: null,
        seriesSlot: { ...slot, detached: true }
      };
      delete event.nativeReminderKey;
    }
    if (row.id === root.id) event.series = nextSeries;
    writes.push({ event, previous: row });
  }
  if (lost && input.kind === 'update' && !input.confirmExceptionLoss)
    throw Object.assign(
      fail(409, '新规则会影响单次调整或取消，请确认后保存。', 'agenda_series_exception_loss'),
      { agendaExceptionCount: lost }
    );
  if (!writes.some(({ event }) => event.id === root.id))
    writes.push({ event: { ...root, series: nextSeries }, previous: root });
  await store.saveSeriesEvents(owner, source, writes);
  return publicAgendaEvent(writes.find(({ event }) => event.id === selected.id)!.event);
}

export function defaultAgendaRange(now: string): AgendaDateRange {
  const day = now.slice(0, 10);
  return { from: shiftDay(day, -7), until: shiftDay(day, 15) };
}
