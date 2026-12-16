import { z } from 'zod';
import { newEntityId } from '@keeco/ids';
import { sha256Hex } from '@keeco/contracts/sha256';
import type { AgendaEvent } from '@keeco/contracts';
import type { AgendaStore } from './store.js';
import { agendaWriteConflict } from './store.js';
import { agendaEventMutationSchema } from './mutations.js';
import { personalAgendaInput } from '@keeco/contracts';
import {
  applyAgendaChanges,
  defaultAgendaRange,
  expandAgendaSeries,
  mutateAgendaSeries,
  publicAgendaEvent,
  retainAgendaReminder,
  startAgendaSeries,
  type AgendaDateRange,
  type AgendaRow
} from './recurrence.js';
import { dueAgendaOccurrences } from './occurrences.js';
export { personalAgendaInput } from '@keeco/contracts';
export { agendaEventMutationSchema } from './mutations.js';
const fail = (statusCode: number, message: string) =>
  Object.assign(new Error(message), { statusCode, agendaPublicMessage: message });
export const commandConflict = () =>
  Object.assign(fail(409, '原请求已创建日程，当前修改尚未保存。'), {
    code: 'agenda_command_conflict'
  });
/** Personal calendar writes share the original source/event store and compare-and-swap authority. Caller supplies admission and coordination. */
export function personalAgenda(store: AgendaStore, now = () => new Date().toISOString()) {
  return {
    async create(
      owner: string,
      commandKey: string,
      body: unknown,
      beforeCommit?: () => Promise<void>
    ): Promise<AgendaEvent> {
      const parsed = personalAgendaInput.safeParse(body);
      if (!parsed.success) throw fail(400, '日程参数无效，请检查名称和起止时间。');
      const input = parsed.data,
        key = z.string().trim().min(1).max(200).parse(commandKey);
      let source = (await store.sources(owner)).find((s) => s.provider === 'keeco');
      if (!source) {
        source = {
          id: newEntityId(),
          provider: 'keeco',
          label: 'KeeCo 日程',
          enabled: true,
          connection: 'manual',
          createdAt: now()
        };
        await store.saveSource(owner, source);
      }
      if (!source.enabled || source.connection !== 'manual') throw fail(409, 'KeeCo 日程已停用。');
      const externalId = 'task:' + key,
        digest = sha256Hex(JSON.stringify(input));
      const previous = (await store.events(owner)).find(
        (e) => e.sourceId === source.id && e.externalId === externalId
      );
      if (previous) {
        if (
          previous.commandPayloadDigest
            ? previous.commandPayloadDigest !== digest
            : previous.title !== input.title ||
              previous.startsAt !== input.startsAt ||
              previous.endsAt !== input.endsAt ||
              input.text !== '' ||
              input.repeat !== undefined ||
              input.participants !== undefined ||
              input.reminderMinutesBefore !== undefined ||
              (input.timeZone ?? null) !== (previous.timeZone ?? null) ||
              (input.location?.name ?? null) !== (previous.location?.name ?? null) ||
              (input.location?.address ?? null) !== (previous.location?.address ?? null)
        )
          throw commandConflict();
        return publicAgendaEvent(previous);
      }
      let event: AgendaRow = {
        id: newEntityId(),
        sourceId: source.id,
        externalId,
        title: input.title,
        startsAt: input.startsAt,
        endsAt: input.endsAt,
        ...(input.timeZone ? { timeZone: input.timeZone } : {}),
        ...(input.location
          ? {
              location: {
                name: input.location.name,
                ...(input.location.address ? { address: input.location.address } : {})
              }
            }
          : {}),
        ...(input.text ? { description: input.text } : {}),
        ...(input.participants !== undefined ? { participants: input.participants } : {}),
        ...(input.reminderMinutesBefore !== undefined
          ? { reminderMinutesBefore: input.reminderMinutesBefore }
          : {}),
        joinUrl: null,
        status: 'scheduled',
        evidence: 'manual',
        observedAt: now(),
        revisionAt: now(),
        dismissedUntil: null,
        commandPayloadDigest: digest
      };
      if (input.repeat) {
        if (!store.saveSeriesEvents) throw fail(400, '当前宿主不支持本机重复日程。');
        event = startAgendaSeries(event, input.repeat);
      }
      await beforeCommit?.();
      await store.saveEvent(owner, event, { source, event: null });
      return publicAgendaEvent(event);
    },
    async mutate(
      owner: string,
      sourceId: string,
      eventId: string,
      body: unknown
    ): Promise<AgendaEvent> {
      const input = agendaEventMutationSchema.parse(body),
        source = (await store.sources(owner)).find((s) => s.id === sourceId);
      const rows = await store.events(owner);
      const event = rows.find((e) => e.id === eventId && e.sourceId === sourceId);
      if (!source || !event) throw fail(404, '日程不存在或不可访问。');
      if (source.provider !== 'keeco' || source.connection !== 'manual' || !source.enabled)
        throw fail(403, '当前来源不允许此操作。');
      const digest = sha256Hex(JSON.stringify(input));
      if (event.personalMutation?.commandKey === input.commandKey) {
        if (event.personalMutation.digest !== digest) throw agendaWriteConflict();
        return publicAgendaEvent(event);
      }
      const revisionAt = new Date(
        Math.max(Date.parse(now()), Date.parse(event.revisionAt) + 1)
      ).toISOString();
      if (event.recurrence)
        return mutateAgendaSeries(store, owner, source, rows, event, input, revisionAt, digest);
      if (input.scope || (input.kind === 'update' && input.confirmExceptionLoss))
        throw fail(400, '此日程不属于重复系列。');
      if (event.revisionAt !== input.expectedRevisionAt || event.status === 'cancelled')
        throw agendaWriteConflict();
      let updated: AgendaRow = {
        ...event,
        revisionAt,
        personalMutation: { commandKey: input.commandKey, digest }
      };
      if (input.kind === 'delete') updated.status = 'cancelled';
      else {
        updated = applyAgendaChanges(updated, input.changes);
        if (input.changes.repeat) {
          if (!store.saveSeriesEvents) throw fail(400, '当前宿主不支持本机重复日程。');
          updated = startAgendaSeries(updated, input.changes.repeat);
        }
      }
      retainAgendaReminder(event, updated);
      await store.saveEvent(owner, updated, { source, event });
      return publicAgendaEvent(updated);
    },
    async dismiss(owner: string, eventId: string, until: string) {
      if (!Number.isFinite(Date.parse(until)) || Date.parse(until) <= Date.parse(now()))
        throw fail(400, '提醒时间必须晚于当前时间。');
      const event = (await store.events(owner)).find((e) => e.id === eventId),
        source =
          event &&
          (await store.sources(owner)).find(
            (s) =>
              s.id === event.sourceId &&
              s.provider === 'keeco' &&
              s.enabled &&
              s.connection === 'manual'
          );
      if (!event || !source) throw fail(404, '日程不存在或不可访问。');
      const next = { ...event, dismissedUntil: new Date(until).toISOString() };
      await store.saveEvent(owner, next, { source, event });
      return publicAgendaEvent(next);
    },
    async snapshot(owner: string, range: AgendaDateRange = defaultAgendaRange(now())) {
      const sources = await store.sources(owner);
      const enabled = new Set(
        sources
          .filter((s) => s.enabled && s.connection === 'manual' && s.provider === 'keeco')
          .map((s) => s.id)
      );
      return {
        sources: sources.filter((s) => enabled.has(s.id)),
        events: (await expandAgendaSeries(store, owner, sources, range))
          .filter((e) => enabled.has(e.sourceId))
          .map(publicAgendaEvent)
      };
    },
    async due(owner: string) {
      return dueAgendaOccurrences(await this.snapshot(owner), Date.parse(now())).map(
        (group) => group.event
      );
    }
  };
}
