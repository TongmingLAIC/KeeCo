import {
  applyAgendaChanges,
  defaultAgendaRange,
  expandAgendaSeries,
  publicAgendaEvent,
  type AgendaDateRange
} from './recurrence.js';
import { commandConflict, personalAgenda } from './personal.js';

import type { SystemCalendarEvent } from '@keeco/contracts';
import { createHash } from 'node:crypto';
import { AsyncLocalStorage } from 'node:async_hooks';
import type { AgendaReminderBatch, AgendaReminderReceipt } from '@keeco/contracts';
import { newEntityId } from '@keeco/ids';
import { executionValueDigest } from '@keeco/agent-runtime';
import {
  supportedAgendaProviders,
  isSupportedAgendaProvider,
  agendaProviderLabels,
  type AgendaEventChanges,
  type AgendaEvent,
  type AgendaEvidenceKind,
  type AgendaSnapshot,
  type AgendaSource
} from '@keeco/contracts';
import { z } from 'zod';

import { extractMeetingLinks, meetingJoinUrl } from './links.js';

import { dueAgendaOccurrences, groupAgendaOccurrences } from './occurrences.js';
import { discoverCalendars, calendarReferenceKey } from './discovery.js';
import type { AgendaCalendarReference, AgendaBatchConnection } from '@keeco/contracts';
import { agendaTextDraftSchema, agendaTextPrompt, parseAgendaTextOutput } from './text-parser.js';
import { agendaSyncFailure } from './sync-failure.js';
import type {
  AgendaRemoteDetail,
  AgendaPersonalState,
  AgendaSnapshotConsumer,
  AgendaSnapshotReader
} from './external-calendars.js';

import { agendaEventMutationSchema, agendaWriteUnconfirmed } from './mutations.js';
import {
  absoluteAgendaTime,
  agendaConflicts,
  agendaDuration,
  agendaReadBack,
  describeAgendaConflicts,
  type AgendaChangeRequest,
  type ObservedAgendaEvent,
  type PreparedAgendaChange
} from './preparation.js';

const instant = z.iso
  .datetime({ offset: true })
  .transform((value) => new Date(value).toISOString());
const observation = z
  .object({
    externalId: z.string().trim().min(1).max(1024),
    title: z.string().trim().min(1).max(500),
    text: z.string().max(20000).default(''),
    startsAt: instant.nullable().default(null),
    endsAt: instant.nullable().default(null),
    joinUrl: z.string().max(4096).nullable().default(null),
    status: z.enum(['scheduled', 'cancelled']).default('scheduled'),
    revisionAt: instant
  })
  .strict()
  .refine(
    (value) => !value.endsAt || (value.startsAt && value.endsAt > value.startsAt),
    '结束时间必须晚于开始时间'
  );
const newEventInput = z
  .object({
    title: z.string().trim().min(1).max(500),
    text: z.string().max(20000).default(''),
    startsAt: instant.nullable().default(null),
    endsAt: instant.nullable().default(null)
  })
  .strict();
const sourceInput = z
  .object({ provider: z.enum(supportedAgendaProviders), label: z.string().trim().min(1).max(100) })
  .strict();
const fail = (statusCode: number, message: string) =>
  Object.assign(new Error(message), { statusCode, agendaPublicMessage: message });
function assertOriginalCommand(event: AgendaEvent, digest: string, legacyMatches: () => boolean) {
  if (event.commandPayloadDigest ? event.commandPayloadDigest !== digest : !legacyMatches())
    throw commandConflict();
}
function parse<T>(schema: z.ZodType<T>, input: unknown): T {
  const parsed = schema.safeParse(input);
  if (!parsed.success) throw fail(400, '日程参数无效，请检查标题和带时区的起止时间。');
  return parsed.data;
}

import type { AgendaInvocation, AgendaServiceOptions } from '../../libraries/calendar/agenda.js';
export type { AgendaInvocation, AgendaServiceOptions } from '../../libraries/calendar/agenda.js';
import type { AgendaRoutePort } from '@keeco/contracts/agenda-routes';
import { dispatchConnectedAgenda } from './host/connected.js';

export function createAgendaService(options: AgendaServiceOptions) {
  // Request-local result classification only; the original admission/run ledger
  // remains the execution authority and owns any durable effect evidence.
  const invocations = new AsyncLocalStorage<{
    invocation: AgendaInvocation;
    meetingLaunchAttempted: boolean;
    agendaWriteAttempted: boolean;
    reminderFailureHandled: boolean;
  }>();
  const unconfirmedLaunch = () =>
    Object.assign(fail(503, '会议打开结果尚未确认，请先检查会议应用。'), {
      code: 'agenda_meeting_launch_unconfirmed'
    });
  const incarnation = newEntityId();
  let closed = false;
  const parsing = new Map<string, AbortController>();
  const now = () => (options.now?.() ?? new Date()).toISOString();
  const active = () => {
    if (closed) throw fail(503, '日程插件暂不可用。');
  };
  async function authorized<T>(accountId: string, action: () => Promise<T>) {
    active();
    await options.validateAccount(accountId);
    return options.store.coordinate(accountId, async () => {
      active();
      await options.validateAccount(accountId);
      active();
      const result = await action();
      active();
      await options.validateAccount(accountId);
      active();
      return result;
    });
  }
  async function projectFor(accountId: string, create = false) {
    const meeting = options.meeting;
    if (!meeting) throw fail(503, '日程项目服务暂不可用。');
    let projectId = await options.store.projectId(accountId);
    if (!projectId && create) {
      projectId = await meeting.ensureProject(accountId);
      active();
      await options.store.saveProjectId(accountId, projectId);
    }
    if (projectId) await meeting.assertProject(accountId, projectId);
    return projectId;
  }
  async function sourceFor(accountId: string, sourceId: string) {
    const source = (await options.store.sources(accountId)).find((item) => item.id === sourceId);
    if (!source) throw fail(404, '日程来源不存在。');
    if (source.provider !== 'keeco' && !isSupportedAgendaProvider(source.provider))
      throw fail(409, '该日程来源已停止支持。');
    return source;
  }
  async function eventFor(accountId: string, eventId: string) {
    const event = (await options.store.events(accountId)).find((item) => item.id === eventId);
    if (!event) throw fail(404, '日程不存在。');
    const source = await sourceFor(accountId, event.sourceId);
    if (source.providerCalendar) await assertProvider(accountId, source);
    return event;
  }
  function personalStateOf(event: AgendaEvent): AgendaPersonalState {
    return {
      dismissedUntil: event.dismissedUntil,
      ...(event.meetingBinding ? { meetingBinding: event.meetingBinding } : {}),
      ...(event.launchRequestedAt ? { launchRequestedAt: event.launchRequestedAt } : {}),
      ...(event.nativeReminderKey ? { nativeReminderKey: event.nativeReminderKey } : {})
    };
  }
  async function saveObservedEvent(
    accountId: string,
    event: AgendaEvent,
    source: AgendaSource,
    previous: AgendaEvent | null,
    revalidateConsumer?: () => Promise<void>
  ) {
    active();
    await options.validateAccount(accountId);
    if (source.providerCalendar) await assertProvider(accountId, source);
    active();
    await revalidateConsumer?.();
    active();
    await options.store.saveEvent(accountId, event, { source, event: previous });
  }
  async function savePersonalState(
    accountId: string,
    event: AgendaEvent,
    changes: Partial<AgendaPersonalState>,
    revalidateConsumer?: () => Promise<void>
  ) {
    const expected = personalStateOf(event);
    const local = (await options.store.sources(accountId)).some(
      (source) => source.id === event.sourceId
    );
    if (local) {
      const current = await eventFor(accountId, event.id);
      if (JSON.stringify(personalStateOf(current)) !== JSON.stringify(expected))
        throw fail(409, '日程个人状态已变化，请刷新后重试。');
      const source = await sourceFor(accountId, current.sourceId);
      await saveObservedEvent(
        accountId,
        { ...current, ...changes },
        source,
        current,
        revalidateConsumer
      );
      return;
    }
    const invocation = invocations.getStore()?.invocation;
    if (!options.externalCalendars || !invocation) throw fail(403, '日程调用缺少受信主体。');
    await options.externalCalendars.updateState(
      invocation,
      accountId,
      event.sourceId,
      event.id,
      expected,
      changes,
      async () => {
        active();
        await options.validateAccount(accountId);
        active();
        await revalidateConsumer?.();
        active();
      }
    );
  }
  async function joinable(accountId: string, eventId: string, requireLink = true) {
    const event = await eventFor(accountId, eventId);
    const source = await sourceFor(accountId, event.sourceId);
    if (source.providerCalendar) await assertProvider(accountId, source);
    return assertJoinable(event, source, requireLink);
  }
  function assertJoinable(event: AgendaEvent, source: AgendaSource, requireLink = true) {
    if (!source.enabled || !['manual', 'connected'].includes(source.connection))
      throw fail(409, '日程来源已停用或失去授权。');
    if (event.calendarMissing) throw fail(409, '日程已移出同步范围或被删除，请同步后重试。');
    if (event.status === 'cancelled' || (event.endsAt && event.endsAt <= now()))
      throw fail(409, '会议已取消或结束。');
    if (requireLink && (!event.joinUrl || !meetingJoinUrl(event.joinUrl)))
      throw fail(409, '日程没有可用会议链接。');
    return event;
  }
  async function ingest(
    accountId: string,
    sourceId: string,
    body: unknown,
    evidence: AgendaEvidenceKind
  ) {
    const input = parse(observation, body);
    const candidates = extractMeetingLinks(input.text);
    const joinUrl = input.joinUrl
      ? meetingJoinUrl(input.joinUrl)
      : candidates.length === 1
        ? candidates[0]!
        : null;
    if (input.joinUrl && !joinUrl) throw fail(400, '会议链接不是支持的 HTTPS 入会地址。');
    return authorized(accountId, () =>
      writeObservation(accountId, sourceId, input, evidence, joinUrl)
    );
  }
  async function writeObservation(
    accountId: string,
    sourceId: string,
    input: z.infer<typeof observation>,
    evidence: AgendaEvidenceKind,
    joinUrl: string | null,
    calendar?: SystemCalendarEvent,
    commandPayloadDigest?: string
  ) {
    const source = await sourceFor(accountId, sourceId);
    if (!source.enabled || (evidence !== 'manual' && source.connection !== 'connected'))
      throw fail(409, '日程来源已停用或尚未连接。');
    if (evidence === 'manual' && source.connection !== 'manual')
      throw fail(409, '自动同步来源不能写入手动记录。');
    if (input.revisionAt > now()) throw fail(400, '日程修订时间不能晚于当前时间。');
    const previous = (await options.store.events(accountId)).find(
      (item) => item.sourceId === sourceId && item.externalId === input.externalId
    );
    if (previous?.recurrence) throw fail(409, '重复日程需要选择修改范围。');
    if (!calendar && previous && input.revisionAt <= previous.revisionAt) return previous;
    if (options.meeting) await projectFor(accountId, true);
    const event: AgendaEvent = {
      ...((commandPayloadDigest ?? previous?.commandPayloadDigest)
        ? { commandPayloadDigest: commandPayloadDigest ?? previous!.commandPayloadDigest! }
        : {}),
      ...(previous?.nativeReminderKey && previous.status === input.status
        ? { nativeReminderKey: previous.nativeReminderKey }
        : {}),
      ...(previous?.meetingBinding ? { meetingBinding: previous.meetingBinding } : {}),
      ...(previous?.launchRequestedAt && previous.joinUrl === joinUrl
        ? { launchRequestedAt: previous.launchRequestedAt }
        : {}),
      ...(calendar
        ? {
            allDay: calendar.allDay,
            calendarMissing: false,
            ...(calendar.calendarDates ? { calendarDates: calendar.calendarDates } : {}),
            ...(calendar.recurring ? { recurring: calendar.recurring } : {})
          }
        : {}),
      id: previous?.id ?? newEntityId(),
      sourceId,
      externalId: input.externalId,
      title: input.title,
      startsAt: input.startsAt,
      endsAt: input.endsAt,
      joinUrl,
      ...(calendar?.meetingCode && /^\d{9,12}$/.test(calendar.meetingCode)
        ? { meetingCode: calendar.meetingCode }
        : {}),
      status: input.status,
      evidence,
      observedAt: now(),
      revisionAt: input.revisionAt,
      dismissedUntil:
        previous && previous.startsAt === input.startsAt ? previous.dismissedUntil : null
    };
    await saveObservedEvent(accountId, event, source, previous ?? null);
    return event;
  }
  const syncFlights = new Map<string, Promise<void>>();
  function providerFor(provider: string, calendarId?: string) {
    if (!isSupportedAgendaProvider(provider)) throw fail(400, '仅支持飞书会议和腾讯会议。');
    const service =
      provider === 'feishu'
        ? options.feishu
        : options.tencentCli && calendarId === options.tencentCli.calendarId
          ? options.tencentCli
          : options.tencentMeeting;
    if (!service) throw fail(503, '日历连接不可用');
    return service;
  }
  async function assertProvider(accountId: string, source: AgendaSource) {
    if (!source.providerCalendar) throw fail(503, '日历连接不可用');
    await providerFor(source.provider, source.providerCalendar.calendarId).assertConnection(
      accountId,
      source.providerCalendar.connectionId
    );
  }
  async function syncCalendar(accountId: string, sourceId: string): Promise<void> {
    if (
      options.externalCalendars &&
      !(await authorized(accountId, async () =>
        (await options.store.sources(accountId)).some((source) => source.id === sourceId)
      ))
    ) {
      const invocation = invocations.getStore()?.invocation;
      if (!invocation) throw fail(403, '日程调用缺少受信主体。');
      const from = new Date(Date.parse(now()) - 86400000).toISOString();
      const to = new Date(Date.parse(from) + 31 * 86400000).toISOString();
      // Installed source synchronization never shares another invocation's flight.
      await options.externalCalendars.sync(
        invocation,
        accountId,
        sourceId,
        { from, to },
        async () => {
          active();
          await options.validateAccount(accountId);
          active();
        }
      );
      await authorized(accountId, async () => {});
      return;
    }
    if (restrictedLocalSources()) throw fail(503, '此日历尚未接入已安装应用来源。');
    const key = `${accountId}:${sourceId}`;
    const existing = syncFlights.get(key);
    if (existing) return existing;
    const work = (async () => {
      const source = await authorized(accountId, async () => ({
        ...(await sourceFor(accountId, sourceId))
      }));
      if (!source.enabled || !source.providerCalendar) throw fail(409, '日历来源已停用');
      const from = new Date(Date.parse(now()) - 86400000).toISOString();
      const to = new Date(Date.parse(from) + 31 * 86400000).toISOString();
      try {
        const events: SystemCalendarEvent[] = [];
        const cancelledIds = new Set<string>();
        if (source.providerCalendar) {
          await assertProvider(accountId, source);
          const result = await providerFor(
            source.provider,
            source.providerCalendar.calendarId
          ).read(
            accountId,
            source.providerCalendar.connectionId,
            source.providerCalendar.calendarId,
            from,
            to
          );
          events.push(...result.events);
          for (const id of result.cancelledIds) {
            if (cancelledIds.has(id)) throw fail(502, '日历返回重复取消记录');
            cancelledIds.add(id);
          }
        }
        const seen = new Set<string>(cancelledIds);
        for (const event of events) {
          if (seen.has(event.externalId)) throw fail(502, '日历返回了重复的会议实例');
          seen.add(event.externalId);
        }
        if (source.providerCalendar) await assertProvider(accountId, source);
        await authorized(accountId, async () => {
          const current = await sourceFor(accountId, sourceId);
          if (!current.enabled || current.revision !== source.revision)
            throw fail(409, '日历来源已变更，请重新同步');
          // Mark connected only for this complete, authorized snapshot.
          current.connection = 'connected';
          await options.store.saveSource(accountId, current);
          for (const event of events) {
            const {
              allDay: _allDay,
              calendarDates: _calendarDates,
              meetingCode: _meetingCode,
              timeZone: _timeZone,
              location: _location,
              recurring: _recurring,
              ...value
            } = event;
            const input = parse(observation, value);
            const links = extractMeetingLinks(input.text);
            await writeObservation(
              accountId,
              sourceId,
              input,
              'calendar',
              links.length === 1 ? links[0]! : null,
              event
            );
          }
          // Absence does not prove cancellation: an event may have moved outside this window.
          for (const event of await options.store.events(accountId)) {
            if (event.sourceId === sourceId && cancelledIds.has(event.externalId)) {
              await saveObservedEvent(
                accountId,
                {
                  ...event,
                  status: 'cancelled',
                  calendarMissing: false,
                  revisionAt: now(),
                  observedAt: now()
                },
                current,
                event
              );
              continue;
            }
            if (
              event.sourceId === sourceId &&
              event.startsAt &&
              event.startsAt >= from &&
              event.startsAt < to &&
              !seen.has(event.externalId)
            )
              await saveObservedEvent(
                accountId,
                { ...event, calendarMissing: true },
                current,
                event
              );
          }
          current.lastSyncedAt = now();
          delete current.syncError;
          delete current.syncErrorKind;
          await options.store.saveSource(accountId, current);
        });
      } catch (cause) {
        await authorized(accountId, async () => {
          const current = await sourceFor(accountId, sourceId);
          if (current.revision !== source.revision || !current.enabled) return;
          current.connection = 'error';
          Object.assign(current, agendaSyncFailure(cause));
          await options.store.saveSource(accountId, current);
        }).catch(() => {});
        throw cause;
      }
    })().finally(() => syncFlights.delete(key));
    syncFlights.set(key, work);
    return work;
  }
  async function connectProviderCalendar(
    accountId: string,
    provider: string,
    connectionId: string,
    calendarId: string
  ) {
    if (!isSupportedAgendaProvider(provider)) throw fail(400, '仅支持飞书会议和腾讯会议。');
    await authorized(accountId, async () => {});
    const remote = providerFor(provider, calendarId);
    const result = await remote.calendars(accountId, connectionId);
    const calendar = result.calendars.find((item) => item.id === calendarId);
    if (!calendar) throw fail(403, '日历不可用，请重新选择');
    return authorized(accountId, async () => {
      await remote.assertConnection(accountId, connectionId);
      const old = (await options.store.sources(accountId)).find(
        (item) =>
          item.provider === provider &&
          item.providerCalendar?.connectionId === connectionId &&
          item.providerCalendar.calendarId === calendarId
      );
      const source: AgendaSource = {
        ...old,
        id: old?.id ?? newEntityId(),
        provider,
        label: calendar.title.slice(0, 100) || '日历',
        createdAt: old?.createdAt ?? now(),
        enabled: true,
        connection: 'disconnected',
        providerCalendar: { connectionId, calendarId },
        revision: (old?.revision ?? 0) + 1
      };
      await options.store.saveSource(accountId, source);
      return source;
    });
  }
  let reminderStatus: 'unavailable' | 'ready' | 'failed' = 'unavailable';
  // Explicit installed sources have their own original invocation and resource
  // guards. Enabling that port must not admit the legacy local provider cache.
  const restrictedLocalSources = () =>
    options.manualLocalOnly &&
    (!!options.externalCalendars || invocations.getStore()?.invocation.kind === 'agent');
  async function snapshotSources(accountId: string) {
    const sources = (await options.store.sources(accountId))
      .filter((source) => source.provider === 'keeco' || isSupportedAgendaProvider(source.provider))
      .filter((source) => !restrictedLocalSources() || source.provider === 'keeco')
      .map((source) => ({ ...source }));
    for (const source of sources)
      if (source.providerCalendar) {
        try {
          await assertProvider(accountId, source);
          if (source.syncErrorKind === 'authorization') {
            delete source.syncError;
            delete source.syncErrorKind;
          }
        } catch {
          source.connection = 'disconnected';
          source.label = agendaProviderLabels[source.provider];
          source.syncError = '日历授权已失效，请重新连接';
          source.syncErrorKind = 'authorization';
        }
      }
    return sources;
  }
  async function localSnapshot(accountId: string, range: AgendaDateRange): Promise<AgendaSnapshot> {
    const events = await expandAgendaSeries(
      options.store,
      accountId,
      await options.store.sources(accountId),
      range
    );
    // Provider authority is checked after the awaited cache read, including
    // disabled sources. Retain the stored cache for an authorized reconnection.
    const sources = await snapshotSources(accountId);
    const readable = new Set(
      sources
        .filter((source) => !source.providerCalendar || source.syncErrorKind !== 'authorization')
        .map((source) => source.id)
    );
    return {
      sources,
      events: events
        .filter((event) => readable.has(event.sourceId))
        .map(publicAgendaEvent)
        .sort(
          (a, b) =>
            (a.startsAt ?? a.observedAt).localeCompare(b.startsAt ?? b.observedAt) ||
            a.id.localeCompare(b.id)
        )
    };
  }
  async function withSnapshot<T>(
    accountId: string,
    consume: AgendaSnapshotConsumer<T>,
    localRange = defaultAgendaRange(now())
  ): Promise<T> {
    // Refresh inside the existing account coordinate: reacquiring it would
    // deadlock, while selecting sources again could switch installation pins.
    async function readLocal<R>(
      next: AgendaSnapshotConsumer<R>,
      external?: AgendaSnapshot,
      revalidateExternal?: () => Promise<void>,
      readExternal?: AgendaSnapshotReader
    ): Promise<R> {
      active();
      await options.validateAccount(accountId);
      const own = await localSnapshot(accountId, localRange);
      const observed = JSON.stringify(own);
      let consuming = true;
      const checkActive = () => {
        active();
        if (!consuming) throw fail(409, '日程读取已结束。');
      };
      const revalidate = async () => {
        checkActive();
        await options.validateAccount(accountId);
        if (JSON.stringify(await localSnapshot(accountId, localRange)) !== observed)
          throw fail(409, '日程已变化，请刷新后重试。');
        await revalidateExternal?.();
        checkActive();
      };
      const readCurrent: AgendaSnapshotReader = async (consumer) => {
        checkActive();
        const result = readExternal
          ? await readExternal((snapshot, validate, reader) =>
              readLocal(consumer, snapshot, validate, reader)
            )
          : await readLocal(consumer);
        checkActive();
        return result;
      };
      try {
        const sources = [...own.sources, ...(external?.sources ?? [])];
        const events = [...own.events, ...(external?.events ?? [])];
        if (
          new Set(sources.map((source) => source.id)).size !== sources.length ||
          new Set(events.map((event) => event.id)).size !== events.length
        )
          throw fail(409, '日历来源标识冲突，请检查来源配置。');
        const result = await next(
          {
            sources,
            events: events.sort((a, b) =>
              (a.startsAt ?? a.observedAt).localeCompare(b.startsAt ?? b.observedAt)
            )
          },
          revalidate,
          readCurrent
        );
        checkActive();
        await options.validateAccount(accountId);
        checkActive();
        return result;
      } finally {
        consuming = false;
      }
    }
    const local = (
      external?: AgendaSnapshot,
      validate?: () => Promise<void>,
      reader?: AgendaSnapshotReader
    ) => authorized(accountId, () => readLocal(consume, external, validate, reader));
    const invocation = invocations.getStore()?.invocation;
    if (!options.externalCalendars) return local();
    if (!invocation) throw fail(403, '日程调用缺少受信主体。');
    await authorized(accountId, async () => {});
    const result = await options.externalCalendars.withSnapshot(invocation, accountId, local);
    active();
    return result;
  }
  function selectedEvent(snapshot: AgendaSnapshot, eventId: string, requireLink = false) {
    const event = snapshot.events.find((item) => item.id === eventId);
    if (!event) throw fail(404, '日程不存在。');
    const source = snapshot.sources.find((item) => item.id === event.sourceId);
    if (!source) throw fail(409, '日程来源不存在。');
    return assertJoinable(event, source, requireLink);
  }
  function boundEvent(snapshot: AgendaSnapshot, eventId: string, sessionId: string, ready = false) {
    const event = selectedEvent(snapshot, eventId);
    if (
      event.meetingBinding?.sessionId !== sessionId ||
      (ready && event.meetingBinding.state !== 'ready')
    )
      throw fail(409, '会议会话关联已变化，请重新打开日程。');
    return event;
  }
  async function withJoinableEvent<T>(
    accountId: string,
    eventId: string,
    consume: (event: AgendaEvent) => Promise<T>
  ): Promise<T> {
    if (!options.externalCalendars)
      return authorized(accountId, async () => consume(await joinable(accountId, eventId)));
    return withSnapshot(accountId, async (snapshot, revalidate) => {
      const event = snapshot.events.find((item) => item.id === eventId);
      if (!event) throw fail(404, '日程不存在。');
      const source = snapshot.sources.find((item) => item.id === event.sourceId);
      if (!source) throw fail(409, '日程来源不存在。');
      await revalidate();
      return consume(assertJoinable(event, source));
    });
  }
  /** Only the host prepares and verifies: it reads for its owner, not with the rights of a task. */
  function hostInvocation() {
    const invocation = invocations.getStore()?.invocation;
    if (invocation?.kind !== 'background') throw fail(403, '日程核对仅对已授权的本机宿主开放。');
    return invocation;
  }
  type Span = { startsAt: string | null; endsAt: string | null };
  function windowOf(spans: readonly Span[]) {
    const times = spans.flatMap(({ startsAt, endsAt }) =>
      [startsAt, endsAt].flatMap((value) => (value ? [Date.parse(value)] : []))
    );
    if (!times.length) times.push(Date.parse(now()));
    // A day on each side also finds an event that someone else moved a little.
    return { from: Math.min(...times) - 86400000, until: Math.max(...times) + 86400000 };
  }
  async function refreshCalendar(
    invocation: AgendaInvocation,
    accountId: string,
    sourceId: string,
    spans: readonly Span[],
    eventId?: string
  ) {
    const pages: { from: number; until: number }[] = [];
    const whole = windowOf(spans);
    const windows =
      whole.until - whole.from <= 31 * 86400000 ? [whole] : spans.map((span) => windowOf([span]));
    for (const { from, until } of windows)
      for (let start = from; start < until; start += 31 * 86400000)
        pages.push({ from: start, until: Math.min(until, start + 31 * 86400000) });
    let detail: AgendaRemoteDetail | undefined;
    for (const page of pages) {
      const read = () =>
        options.externalCalendars!.sync(
          invocation,
          accountId,
          sourceId,
          { from: new Date(page.from).toISOString(), to: new Date(page.until).toISOString() },
          () => authorized(accountId, async () => {}),
          eventId
        );
      detail =
        (await read().catch((error: unknown) => {
          // The periodic refresh stored a newer result first, so read on top of it.
          if ((error as { code?: unknown })?.code === 'agenda_sync_snapshot_changed') return read();
          throw error;
        })) ?? detail;
    }
    return detail;
  }
  /** Read one event again at its origin, and the calendars around a new time when one is given. */
  async function observe(
    invocation: AgendaInvocation,
    accountId: string,
    cached: AgendaEvent,
    moved?: Span,
    checkOthers = false
  ) {
    const spans: Span[] = [cached, ...(moved ? [moved] : [])];
    const unchecked: string[] = [];
    let detail: AgendaRemoteDetail | undefined;
    if (options.externalCalendars) {
      const sources = await options.externalCalendars.withSnapshot(
        invocation,
        accountId,
        async (snapshot) => snapshot.sources.filter((source) => source.enabled)
      );
      for (const source of sources) {
        const own = source.id === cached.sourceId;
        if (!own && !checkOthers) continue;
        try {
          const read = await refreshCalendar(
            invocation,
            accountId,
            source.id,
            own ? spans : [moved!],
            own ? cached.id : undefined
          );
          if (own) detail = read;
        } catch (error) {
          active();
          if (own)
            throw Object.assign(fail(503, `没能从${source.label}重新读取这场日程，请稍后重试。`), {
              cause: error
            });
          unchecked.push(source.label);
        }
      }
    }
    const { from, until } = windowOf(spans);
    const snapshot = await withSnapshot(accountId, async (value) => value, {
      from: new Date(from).toISOString().slice(0, 10),
      until: new Date(until).toISOString().slice(0, 10)
    });
    const event = snapshot.events.find((item) => item.id === cached.id);
    const source = snapshot.sources.find((item) => item.id === cached.sourceId);
    if (!event || !source) throw fail(404, '日程不存在或不可访问，请重新读取。');
    for (const item of snapshot.sources)
      if (
        item.enabled &&
        !['manual', 'connected'].includes(item.connection) &&
        !unchecked.includes(item.label)
      )
        unchecked.push(item.label);
    const observed: ObservedAgendaEvent = {
      event,
      calendar: source.label,
      external: source.provider !== 'keeco',
      ...detail
    };
    return { observed, snapshot, source, unchecked };
  }
  async function cachedEvent(accountId: string, sourceId: string, eventId: string) {
    const event = await withSnapshot(accountId, async (snapshot) =>
      snapshot.events.find((item) => item.id === eventId && item.sourceId === sourceId)
    );
    if (!event) throw fail(404, '日程不存在或不可访问，请重新读取。');
    return event;
  }
  /** External calendars take only a title, a time and a place. */
  const personalOnly = (changes: AgendaEventChanges) =>
    changes.repeat !== undefined ||
    changes.description !== undefined ||
    changes.participants !== undefined ||
    changes.reminderMinutesBefore !== undefined ||
    changes.location === null;
  const dueFromSnapshot = (snapshot: AgendaSnapshot) =>
    dueAgendaOccurrences(snapshot, Date.parse(now()));
  const implementation = {
    async probe() {
      active();
      if (!options.store.health || !options.meeting) throw fail(503, '日程宿主尚未就绪。');
      await options.store.health();
      active();
      return { version: '0.1.0', abi: 'keeco-agenda-local-v1', incarnation };
    },
    feishu: options.feishu,
    'tencent-meeting': options.tencentMeeting,
    tencentCli: options.tencentCli,
    capabilities: () => ({
      manualCreate: true,
      ...(options.store.saveSeriesEvents ? { personalRecurrence: true } : {}),
      externalSourcesAvailable: !options.manualLocalOnly,
      installedCalendarSources: !!options.manualLocalOnly && !!options.externalCalendars,
      meetingSession: !options.manualLocalOnly && !!options.meeting,
      nativeLaunch: !options.manualLocalOnly && !!options.meeting?.openExternal,
      feishuCalendar: !!options.feishu,
      tencentMeetingCalendar: !!options.tencentMeeting,
      tencentMeetingCli: !!options.tencentCli,
      textParsing: !!options.parseText,
      nativeReminders: reminderStatus
    }),
    async discoverCalendars(accountId: string) {
      const sources = await authorized(accountId, () => options.store.sources(accountId));
      return discoverCalendars({
        accountId,
        sources,
        validate: () => authorized(accountId, async () => {}),
        providers: {
          feishu: options.feishu,
          'tencent-meeting': options.tencentCli
            ? {
                status: async (id) => {
                  const cli = await options.tencentCli!.status(id);
                  const calendar = await options.tencentMeeting?.status(id);
                  return { connections: [...cli.connections, ...(calendar?.connections ?? [])] };
                },
                calendars: async (id, connectionId) => {
                  const cli = await options.tencentCli!.status(id);
                  if (cli.connections.some((connection) => connection.id === connectionId))
                    return options.tencentCli!.calendars(id, connectionId);
                  if (!options.tencentMeeting) throw fail(409, '腾讯会议连接不存在。');
                  return options.tencentMeeting.calendars(id, connectionId);
                }
              }
            : options.tencentMeeting
        }
      });
    },
    async connectCalendars(
      accountId: string,
      references: AgendaCalendarReference[]
    ): Promise<AgendaBatchConnection> {
      if (!references.length || references.length > 32) throw fail(400, '每次请选择 1–32 本日历');
      const unique = new Map(
        references.map((reference) => [calendarReferenceKey(reference), reference])
      );
      const results: AgendaBatchConnection['results'] = [];
      for (const reference of unique.values()) {
        // Stop on account/plugin revocation; provider failures alone may be partial.
        await authorized(accountId, async () => {});
        try {
          const source =
            reference.provider === 'system-calendar'
              ? (() => {
                  throw fail(410, '系统日历接入已移除。');
                })()
              : await connectProviderCalendar(
                  accountId,
                  reference.provider,
                  reference.connectionId,
                  reference.calendarId
                );
          results.push({ reference, sourceId: source.id });
          // Existing sync flights serialize per source; persisted sources are also
          // picked up by the Cordis timer after restart or a failed first read.
          void syncCalendar(accountId, source.id).catch(() => {});
        } catch {
          results.push({ reference, error: '连接失败，请重新发现或授权' });
        }
      }
      await authorized(accountId, async () => {});
      return { results };
    },
    syncCalendar,
    connectProviderCalendar,
    connectFeishuCalendar: (accountId: string, connectionId: string, calendarId: string) =>
      connectProviderCalendar(accountId, 'feishu', connectionId, calendarId),
    async syncCalendars(accountId: string) {
      const sources = await authorized(accountId, () => options.store.sources(accountId));
      const invocation = invocations.getStore()?.invocation;
      const syncOne = (id: string) =>
        invocation ? facade(invocation).syncCalendar(accountId, id) : syncCalendar(accountId, id);
      if (!restrictedLocalSources()) {
        for (const source of sources) {
          if (
            isSupportedAgendaProvider(source.provider) &&
            source.enabled &&
            source.providerCalendar
          )
            await syncOne(source.id).catch(() => {});
        }
      }
      if (options.externalCalendars) {
        if (!invocation) throw fail(403, '日程调用缺少受信主体。');
        const installed = await options.externalCalendars.withSnapshot(
          invocation,
          accountId,
          async (snapshot) =>
            snapshot.sources.filter((source) => source.enabled).map((source) => source.id)
        );
        // Close the observed cache read before a sync writes its next version.
        // Each sync re-enters the original invocation's installed source guard.
        for (const id of installed) {
          if (sources.some((source) => source.id === id))
            throw fail(409, '日历来源标识冲突，请检查来源配置。');
          await syncOne(id);
        }
      }
    },
    async project(accountId: string, create = false) {
      return authorized(accountId, async () => ({
        projectId: await projectFor(accountId, create)
      }));
    },
    async available(accountId: string) {
      return authorized(accountId, async () => true);
    },
    async personalEventPair(accountId: string, ids: readonly [string, string]) {
      return authorized(accountId, async () => {
        if (
          !options.store.personalEventPair ||
          invocations.getStore()?.invocation.kind !== 'background'
        )
          throw fail(403, '日程观察仅对已授权的本机宿主开放。');
        return options.store.personalEventPair(accountId, ids);
      });
    },
    async snapshot(
      accountId: string,
      range?: { from: string; until: string; cursor?: string },
      localRange?: AgendaDateRange
    ): Promise<AgendaSnapshot> {
      if (range && options.externalCalendars) {
        const invocation = invocations.getStore()?.invocation;
        const from = Date.parse(range.from),
          until = Date.parse(range.until);
        if (
          !invocation ||
          invocation.kind !== 'agent' ||
          invocation.context.capabilityId !== 'agenda.events.read' ||
          invocation.context.argumentsDigest !== executionValueDigest(range) ||
          !Number.isFinite(from) ||
          !Number.isFinite(until) ||
          until <= from ||
          until - from > 366 * 86400000
        )
          throw fail(403, '日程查询缺少有效的原始调用或时间范围。');
        const selected = await options.externalCalendars.withSnapshot(
          invocation,
          accountId,
          async (snapshot) =>
            snapshot.sources.filter((source) => source.enabled).map((source) => source.id)
        );
        // The original Run pin selects sources. Query the requested range in
        // provider-sized pages; never borrow the background actor or its flight.
        for (const sourceId of selected) {
          for (let start = from; start < until; start += 31 * 86400000) {
            await options.externalCalendars.sync(
              invocation,
              accountId,
              sourceId,
              {
                from: new Date(start).toISOString(),
                to: new Date(Math.min(until, start + 31 * 86400000)).toISOString()
              },
              () => authorized(accountId, async () => {})
            );
          }
        }
      }
      if (
        range &&
        !localRange &&
        Date.parse(range.until) > Date.parse(range.from) &&
        Date.parse(range.until) - Date.parse(range.from) <= 366 * 86400000
      ) {
        localRange = { from: range.from.slice(0, 10), until: range.until.slice(0, 10) };
      }
      return withSnapshot(accountId, async (snapshot) => snapshot, localRange);
    },
    async createSource(
      accountId: string,
      body: unknown,
      connection: AgendaSource['connection'] = 'manual'
    ) {
      const input = parse(sourceInput, body);
      return authorized(accountId, async () => {
        const source: AgendaSource = {
          ...input,
          id: newEntityId(),
          enabled: true,
          connection,
          createdAt: now()
        };
        await options.store.saveSource(accountId, source);
        return source;
      });
    },
    async setEnabled(accountId: string, sourceId: string, enabled: boolean) {
      return authorized(accountId, async () => {
        const source = await sourceFor(accountId, sourceId);
        source.enabled = parse(z.boolean(), enabled);
        source.revision = (source.revision ?? 0) + 1;
        await options.store.saveSource(accountId, source);
        return source;
      });
    },
    ingest,
    async parseInvitation(accountId: string, body: unknown) {
      const input = parse(
        z.strictObject({
          text: z.string().trim().min(1).max(20000),
          timeZone: z.string().min(1).max(100)
        }),
        body
      );
      try {
        new Intl.DateTimeFormat('en', { timeZone: input.timeZone });
      } catch {
        throw fail(400, '时区无效，请重新打开日程。');
      }
      await authorized(accountId, async () => {});
      if (!options.parseText) throw fail(503, '日程解析暂不可用，请检查默认会话模型。');
      if (parsing.has(accountId)) throw fail(409, '正在解析，请稍候。');
      const controller = new AbortController();
      parsing.set(accountId, controller);
      const timer = setTimeout(() => controller.abort(), 90000);
      try {
        const revalidate = async () => {
          active();
          await options.validateAccount(accountId);
        };
        const output = await options.parseText(
          accountId,
          agendaTextPrompt(input.text, now(), input.timeZone),
          newEntityId(),
          controller.signal,
          revalidate
        );
        await revalidate();
        if (controller.signal.aborted) throw fail(408, '解析超时，请重试。');
        try {
          return { draft: parseAgendaTextOutput(output, input.text) };
        } catch {
          throw fail(422, '未能解析为有效日程，请补充会议主题、时间或邀请链接后重试。');
        }
      } finally {
        clearTimeout(timer);
        parsing.delete(accountId);
      }
    },
    async saveInvitation(accountId: string, commandKey: string, body: unknown) {
      const draft = parse(agendaTextDraftSchema, body);
      if (!draft.provider || !draft.title) throw fail(400, '请填写会议主题并选择会议平台。');
      const provider = draft.provider;
      const key = parse(z.string().trim().min(1).max(200), commandKey);
      const joinUrl = draft.joinUrl ? meetingJoinUrl(draft.joinUrl) : null;
      if (draft.joinUrl && !joinUrl) throw fail(400, '请填写飞书会议或腾讯会议的 HTTPS 入会链接。');
      if (
        joinUrl &&
        (new URL(joinUrl).hostname === 'meeting.tencent.com') !== (provider === 'tencent-meeting')
      )
        throw fail(400, '会议平台与入会链接不一致。');
      const digest = createHash('sha256')
        .update(JSON.stringify({ kind: 'save-invitation', draft: { ...draft, joinUrl } }))
        .digest('hex');
      return authorized(accountId, async () => {
        const matches = (await options.store.events(accountId)).filter(
          (event) => event.externalId === `invitation:${key}`
        );
        // This command has no selected source. Ambiguous historical keys cannot
        // choose one source's event or silently replace either original intent.
        if (matches.length > 1) throw commandConflict();
        const previous = matches[0];
        if (previous) {
          const source = await sourceFor(accountId, previous.sourceId);
          if (source.provider !== provider) throw commandConflict();
          if (!source.enabled || source.connection !== 'manual')
            throw fail(409, '日程来源已停用或尚未连接。');
          assertOriginalCommand(
            previous,
            digest,
            () =>
              previous.title === draft.title &&
              previous.startsAt === draft.startsAt &&
              previous.endsAt === draft.endsAt &&
              previous.joinUrl === joinUrl
          );
          return { event: previous };
        }
        let source = (await options.store.sources(accountId)).find(
          (item) => item.provider === provider && item.enabled && item.connection === 'manual'
        );
        if (!source) {
          source = {
            id: newEntityId(),
            provider,
            label: agendaProviderLabels[provider],
            enabled: true,
            connection: 'manual',
            createdAt: now()
          };
          await options.store.saveSource(accountId, source);
        }
        const event = await writeObservation(
          accountId,
          source.id,
          {
            externalId: `invitation:${key}`,
            title: draft.title,
            startsAt: draft.startsAt,
            endsAt: draft.endsAt,
            text: '',
            joinUrl,
            status: 'scheduled',
            revisionAt: now()
          },
          'manual',
          joinUrl,
          undefined,
          digest
        );
        return { event };
      });
    },
    /** Personal KeeCo entry, not a claim that a provider calendar or attendee was notified. */
    async createPersonalEvent(accountId: string, commandKey: string, body: unknown) {
      return authorized(accountId, () =>
        personalAgenda(options.store, now).create(accountId, commandKey, body, async () => {
          if (options.meeting) await projectFor(accountId, true);
          active();
          await options.validateAccount(accountId);
          active();
        })
      );
    },
    async createEvent(accountId: string, sourceId: string, commandKey: string, body: unknown) {
      const input = parse(newEventInput, body);
      const key = parse(z.string().trim().min(1).max(200), commandKey);
      // This is an idempotency reference, not a client-assigned entity identity.
      const value = parse(observation, {
        ...input,
        externalId: `invitation:${key}`,
        revisionAt: now()
      });
      const links = extractMeetingLinks(input.text);
      const joinUrl = links.length === 1 ? links[0]! : null;
      const digest = createHash('sha256')
        .update(JSON.stringify({ kind: 'create-event', sourceId, input }))
        .digest('hex');
      return authorized(accountId, async () => {
        const source = await sourceFor(accountId, sourceId);
        if (!source.enabled || source.connection !== 'manual')
          throw fail(409, '日程来源已停用或尚未连接。');
        const previous = (await options.store.events(accountId)).find(
          (event) => event.sourceId === sourceId && event.externalId === value.externalId
        );
        if (previous) {
          assertOriginalCommand(
            previous,
            digest,
            () =>
              previous.title === input.title &&
              previous.startsAt === input.startsAt &&
              previous.endsAt === input.endsAt &&
              previous.joinUrl === joinUrl &&
              input.text === ''
          );
          return previous;
        }
        return writeObservation(accountId, sourceId, value, 'manual', joinUrl, undefined, digest);
      });
    },
    async observeEvent(accountId: string, sourceId: string, eventId: string) {
      const invocation = hostInvocation();
      const cached = await cachedEvent(accountId, sourceId, eventId);
      return (await observe(invocation, accountId, cached)).observed;
    },
    /**
     * Turns a requested change into the exact one to confirm, or refuses it. The
     * same request gives the same result until the event or its surroundings change.
     */
    async prepareEvent(
      accountId: string,
      request: AgendaChangeRequest | PreparedAgendaChange,
      /** Whether the task may read the calendar, and so may be told what is in the way. */
      readable: boolean
    ): Promise<{ change: PreparedAgendaChange; observed: ObservedAgendaEvent }> {
      const invocation = hostInvocation();
      const { sourceId, eventId, expectedRevisionAt, scope, onConflict } = request;
      const cached = await cachedEvent(accountId, sourceId, eventId);
      const { time: requested, ...others } = request.changes ?? {};
      const time =
        requested &&
        absoluteAgendaTime(cached, requested, Intl.DateTimeFormat().resolvedOptions().timeZone);
      const changes = request.changes && { ...others, ...(time ? { time } : {}) };
      const moved = time?.kind === 'timed' ? time : undefined;
      const checks =
        moved !== undefined &&
        (Date.parse(moved.startsAt) !== Date.parse(cached.startsAt ?? '') ||
          Date.parse(moved.endsAt) !== Date.parse(cached.endsAt ?? ''));
      const { observed, snapshot, source, unchecked } = await observe(
        invocation,
        accountId,
        cached,
        moved,
        checks
      );
      const { event } = observed;
      if (
        event.revisionAt !== expectedRevisionAt ||
        event.status === 'cancelled' ||
        event.calendarMissing
      ) {
        const { title, startsAt, endsAt, status, revisionAt } = event;
        const current = event.calendarMissing
          ? '它已不在原来的时间附近。'
          : `当前内容：${JSON.stringify({ title, startsAt, endsAt, status, revisionAt })}`;
        throw fail(409, `日程已被改动，没有写入。${readable ? current : '请重新读取。'}`);
      }
      if (event.recurrence) throw fail(403, '重复系列操作需要在日程表单中确认。');
      if (event.recurring && scope !== 'one')
        throw fail(
          409,
          '这是重复日程中的一场，没有写入。用户确认只改这一场后，加上 scope: "one" 重新提交。要改整个系列，请在原日历中操作。'
        );
      if (observed.external && source.provider !== 'feishu')
        throw fail(409, `${source.label}的日程暂时不能在这里修改。`);
      if (observed.external && changes && personalOnly(changes))
        throw fail(400, '这些字段仅支持编辑本机日程。');
      const duration = agendaDuration(event);
      const preserved =
        time &&
        duration &&
        !!event.allDay === (time.kind === 'all-day') &&
        agendaDuration(applyAgendaChanges(event, changes!)) === duration;
      // A rechecked, authorized call already carries the exact start and end.
      if (
        time &&
        !preserved &&
        !('prepared' in request && request.prepared) &&
        !('changeDuration' in request && request.changeDuration)
      )
        throw fail(
          409,
          '新时段会改变原时长，未写入。仅改期时省略 endsAt 或 endMinutes，系统会保留时长。仅当用户明确要求更改时长或全天类型时才设置 changeDuration。'
        );
      const conflicts = checks ? agendaConflicts(snapshot, eventId, changes!) : [];
      const missed = checks ? unchecked : [];
      if (onConflict !== 'continue') {
        const accept = '用户接受后，以 onConflict: "continue" 重新提交。';
        if (conflicts.length)
          throw fail(
            409,
            `新时段与${describeAgendaConflicts(conflicts, readable)}重叠，没有写入。请让用户决定换时间还是接受重叠。${accept}`
          );
        if (missed.length)
          throw fail(
            503,
            `没能读取${missed.join('、')}，无法确认新时段是否空闲，没有写入。请稍后重试，或告知用户后由其决定。${accept}`
          );
      }
      const participants = observed.participants ?? event.participants;
      return {
        change: {
          sourceId,
          eventId,
          expectedRevisionAt,
          ...(scope ? { scope } : {}),
          ...(changes ? { changes } : {}),
          ...(onConflict ? { onConflict } : {}),
          prepared: {
            calendar: observed.calendar,
            external: observed.external,
            title: event.title,
            startsAt: event.startsAt,
            endsAt: event.endsAt,
            ...(preserved && (!('prepared' in request) || request.prepared?.preserveDurationMs)
              ? { preserveDurationMs: duration }
              : {}),
            ...(event.allDay ? { allDay: true } : {}),
            ...(event.location ? { location: event.location.name } : {}),
            ...(participants?.length ? { participants } : {}),
            ...(conflicts.length
              ? {
                  conflicts: readable
                    ? conflicts
                    : conflicts.map((item) => ({ ...item, title: '日程' }))
                }
              : {}),
            ...(missed.length ? { unchecked: missed } : {})
          }
        },
        observed
      };
    },
    /** Reads a finished write back from where it was made. */
    async readBackEvent(
      accountId: string,
      before: ObservedAgendaEvent,
      changes: PreparedAgendaChange['changes']
    ) {
      const invocation = hostInvocation();
      const moved = changes?.time && applyAgendaChanges(before.event, changes);
      for (let attempt = 1; ; attempt++) {
        const { observed } = await observe(invocation, accountId, before.event, moved);
        const { settled, readBack } = agendaReadBack(before, observed, changes);
        if (settled || !before.external || attempt === 3) return { observed, readBack };
        // A provider can serve the previous state for a moment after it accepted a write.
        await new Promise((resolve) => setTimeout(resolve, attempt * 1000));
      }
    },
    async mutateEvent(
      accountId: string,
      sourceId: string,
      eventId: string,
      body: unknown,
      /** The rest of a prepared call, which its authorization covers as well. */
      confirmed: Pick<PreparedAgendaChange, 'scope' | 'onConflict' | 'prepared'> = {}
    ) {
      const parsed = agendaEventMutationSchema.safeParse(body);
      if (!parsed.success) throw fail(400, '日程修改参数无效。');
      const request = invocations.getStore();
      if (request?.invocation.kind === 'agent') {
        const invocation = request.invocation;
        if (
          parsed.data.scope ||
          (parsed.data.kind === 'update' &&
            (parsed.data.changes.repeat !== undefined || parsed.data.confirmExceptionLoss))
        )
          throw fail(403, '重复系列操作需要在日程表单中确认。');
        const capability = `agenda.events.${parsed.data.kind}`;
        const original = {
          sourceId,
          eventId,
          expectedRevisionAt: parsed.data.expectedRevisionAt,
          ...(parsed.data.kind === 'update' ? { changes: parsed.data.changes } : {}),
          ...confirmed
        };
        if (
          invocation.context.capabilityId !== capability ||
          invocation.context.argumentsDigest !== executionValueDigest(original) ||
          !invocation.context.callId?.startsWith('tool:') ||
          parsed.data.commandKey !==
            `${invocation.principal.runId}:${invocation.context.callId.slice(5)}`
        )
          throw fail(403, '日程修改缺少有效的原始调用。');
      }
      const local = await authorized(accountId, async () =>
        (await options.store.sources(accountId)).some(
          (source) => source.id === sourceId && source.provider === 'keeco'
        )
      );
      if (local)
        return authorized(accountId, async () => {
          const changes = parsed.data.kind === 'update' ? parsed.data.changes : undefined;
          if (confirmed.prepared && changes?.time?.kind === 'timed') {
            // Local entries can only change under this lock, so this check and the write are one step.
            const { from, until } = windowOf([changes.time]);
            const known = new Set(confirmed.prepared.conflicts?.map((item) => item.eventId));
            const unmoved =
              Date.parse(changes.time.startsAt) === Date.parse(confirmed.prepared.startsAt ?? '') &&
              Date.parse(changes.time.endsAt) === Date.parse(confirmed.prepared.endsAt ?? '');
            const found = agendaConflicts(
              await localSnapshot(accountId, {
                from: new Date(from).toISOString().slice(0, 10),
                until: new Date(until).toISOString().slice(0, 10)
              }),
              eventId,
              changes
            );
            if (!unmoved && found.some((item) => !known.has(item.eventId)))
              throw fail(409, '新时段刚刚有了其他日程，没有写入。请重新提交。');
          }
          return {
            event: await personalAgenda(options.store, now).mutate(
              accountId,
              sourceId,
              eventId,
              parsed.data
            ),
            synchronization: 'complete' as const
          };
        });
      if (
        parsed.data.scope ||
        (parsed.data.kind === 'update' &&
          (parsed.data.confirmExceptionLoss || personalOnly(parsed.data.changes)))
      )
        throw fail(400, '这些字段仅支持编辑本机日程。');
      if (!request || !options.externalCalendars) throw fail(503, '当前来源暂不支持修改日程。');
      // The external lane owns its source fences. Do not hold the account's
      // local storage coordinate during an external network operation.
      await authorized(accountId, async () => {
        if ((await options.store.sources(accountId)).some((source) => source.id === sourceId))
          throw fail(503, '当前来源暂不支持修改日程。');
      });
      const receipt = await options.externalCalendars.writeEvent(
        request.invocation,
        accountId,
        sourceId,
        eventId,
        parsed.data,
        async () => {
          active();
          await options.validateAccount(accountId);
          active();
        },
        () => {
          request.agendaWriteAttempted = true;
        }
      );
      active();
      return { sourceId, eventId, receipt, synchronization: 'required' as const };
    },
    async dismiss(accountId: string, eventId: string, until: unknown) {
      const dismissedUntil = parse(instant, until);
      return withSnapshot(accountId, async ({ sources, events }, revalidate) => {
        if (dismissedUntil <= now()) throw fail(400, '提醒时间必须晚于当前时间。');
        const event = events.find((item) => item.id === eventId);
        if (!event) throw fail(404, '日程不存在。');
        const group = groupAgendaOccurrences(events, sources).find((item) =>
          item.members.some((member) => member.id === event.id)
        );
        if (!group) throw fail(409, '日程来源已失去授权。');
        await revalidate();
        for (const member of group.members) {
          await savePersonalState(accountId, member, { dismissedUntil });
        }
        return { ...event, dismissedUntil };
      });
    },
    async join(accountId: string, eventId: string) {
      return withJoinableEvent(accountId, eventId, async (event) => {
        // This is a validated handoff, not evidence that the external application joined or recorded.
        return { event };
      });
    },
    async openMeeting(accountId: string, eventId: string) {
      let attempted = false;
      try {
        return await withJoinableEvent(accountId, eventId, async (event) => {
          active();
          if (!options.meeting?.openExternal) return { event, launch: null };
          attempted = true;
          const request = invocations.getStore();
          if (request) request.meetingLaunchAttempted = true;
          const launch = (await options.meeting.openExternal(
            event.joinUrl!,
            event.meetingCode
          )) ?? {
            requested: true as const,
            target: 'external' as const
          };
          return { event, launch };
        });
      } catch (error) {
        if (!attempted) throw error;
        // A host handoff cannot be rolled back by a later source/account failure.
        // Do not disclose the event or imply that an unconfirmed request is safe to replay.
        throw unconfirmedLaunch();
      }
    },
    async prepareMeeting(accountId: string, eventId: string) {
      return withSnapshot(accountId, async (snapshot, revalidate, readCurrent) => {
        const meeting = options.meeting;
        if (!meeting) throw fail(503, '会议会话服务暂不可用。');
        const requested = selectedEvent(snapshot, eventId);
        const group = groupAgendaOccurrences(snapshot.events, snapshot.sources).find((item) =>
          item.members.some((member) => member.id === requested.id)
        );
        if (!group) throw fail(409, '日程来源已失去授权。');
        const event = selectedEvent(snapshot, group.event.id);
        const binding = event.meetingBinding ?? {
          sessionId: newEntityId(),
          state: 'reserved' as const
        };
        await revalidate();
        if (!event.meetingBinding)
          await savePersonalState(accountId, event, { meetingBinding: binding });
        return readCurrent(async (current, validate, refresh) => {
          const selected = boundEvent(current, event.id, binding.sessionId);
          const projectId = (await projectFor(accountId, true))!;
          await validate();
          if (selected.meetingBinding!.state === 'reserved') {
            await meeting.ensureSession(accountId, {
              id: binding.sessionId,
              title: selected.title,
              projectId
            });
            await validate();
            await savePersonalState(accountId, selected, {
              meetingBinding: { sessionId: binding.sessionId, state: 'ready' }
            });
          } else {
            await meeting.assertSession(accountId, binding.sessionId, projectId);
            await validate();
          }
          return refresh(async (latest, check) => {
            const ready = boundEvent(latest, event.id, binding.sessionId, true);
            if ((await projectFor(accountId)) !== projectId)
              throw fail(409, '日程项目关联已变化，请重新打开日程。');
            await meeting.assertSession(accountId, binding.sessionId, projectId);
            await check();
            return { event: ready, sessionId: binding.sessionId };
          });
        });
      });
    },
    async sessionMeeting(accountId: string, sessionId: string) {
      return withSnapshot(accountId, async (snapshot, revalidate) => {
        const event = snapshot.events.find(
          (item) =>
            item.meetingBinding?.sessionId === sessionId && item.meetingBinding.state === 'ready'
        );
        if (!event) return { event: null, nativeLaunch: false };
        if (!options.meeting) throw fail(503, '此宿主暂不支持日程会议。');
        const projectId = await projectFor(accountId);
        if (!projectId) throw fail(409, '日程项目关联不存在。');
        await options.meeting.assertSession(accountId, sessionId, projectId);
        await revalidate();
        return { event, nativeLaunch: !!options.meeting.openExternal };
      });
    },
    async launchMeeting(accountId: string, eventId: string, sessionId: string) {
      let attempted = false;
      try {
        return await withSnapshot(accountId, async (snapshot, revalidate, readCurrent) => {
          const meeting = options.meeting;
          if (!meeting?.openExternal) throw fail(503, '当前桌面宿主不支持打开会议，请更新客户端。');
          const event = boundEvent(snapshot, eventId, sessionId, true);
          selectedEvent(snapshot, eventId, true);
          const projectId = await projectFor(accountId);
          if (!projectId) throw fail(409, '日程项目关联不存在。');
          await meeting.assertSession(accountId, sessionId, projectId);
          await revalidate();
          if (
            !event.launchRequestedAt ||
            Date.parse(now()) - Date.parse(event.launchRequestedAt) >= 5000
          ) {
            attempted = true;
            const request = invocations.getStore();
            if (request) request.meetingLaunchAttempted = true;
            await meeting.openExternal(event.joinUrl!, event.meetingCode);
            await revalidate();
            await savePersonalState(accountId, event, { launchRequestedAt: now() });
            return readCurrent(async (latest, check) => {
              const current = boundEvent(latest, eventId, sessionId, true);
              await check();
              return { event: current, launch: 'requested' as const };
            });
          }
          return { event, launch: 'requested' as const };
        });
      } catch (error) {
        if (attempted) throw unconfirmedLaunch();
        throw error;
      }
    },
    async due(accountId: string) {
      return withSnapshot(accountId, async (snapshot) =>
        dueFromSnapshot(snapshot).map((group) => group.event)
      );
    },
    async syncReminders(
      accountId: string,
      send: (batch: AgendaReminderBatch) => Promise<AgendaReminderReceipt>,
      /** Trusted pump lifetime; additive to original owner/source/write authority. */
      revalidateConsumer?: () => Promise<void>
    ) {
      try {
        await withSnapshot(accountId, async (snapshot, revalidate) => {
          // A restored or archived project is resolved by the native project authority.
          // An installed calendar does not need to create a project to send a reminder.
          if (await options.store.projectId(accountId)) await projectFor(accountId);
          const entries = dueFromSnapshot(snapshot).map(({ event, members }) => ({
            event,
            members,
            revision: createHash('sha256')
              .update(
                JSON.stringify([
                  event.title,
                  event.startsAt,
                  event.endsAt,
                  event.joinUrl,
                  event.dismissedUntil,
                  event.startsAt ? null : event.observedAt,
                  ...(event.reminderMinutesBefore === undefined
                    ? []
                    : [event.reminderMinutesBefore])
                ])
              )
              .digest('hex')
          }));
          // Undelivered reminders come first so a large batch can make progress over heartbeats.
          const acknowledged = (entry: (typeof entries)[number]) =>
            entry.members.some((member) => member.nativeReminderKey === entry.revision);
          entries.sort((a, b) => Number(acknowledged(a)) - Number(acknowledged(b)));
          const selected = entries.slice(0, 32);
          await revalidate();
          const receipt = await send({
            accountId,
            reminders: selected.map((entry) => ({
              eventId: entry.event.id,
              revision: entry.revision,
              title: entry.event.title,
              startsAt: entry.event.startsAt,
              announce: !acknowledged(entry)
            }))
          });
          await revalidate();
          await revalidateConsumer?.();
          for (const entry of selected) {
            const { event, revision, members } = entry;
            if (
              receipt.supported &&
              !receipt.failed.some(
                (item) => item.eventId === event.id && item.revision === revision
              ) &&
              (acknowledged(entry) ||
                receipt.shown.some(
                  (item) => item.eventId === event.id && item.revision === revision
                ))
            ) {
              for (const member of members)
                if (member.nativeReminderKey !== revision) {
                  await savePersonalState(
                    accountId,
                    member,
                    { nativeReminderKey: revision },
                    revalidateConsumer
                  );
                }
            }
          }
          reminderStatus = !receipt.supported
            ? 'unavailable'
            : receipt.failed.length
              ? 'failed'
              : 'ready';
        });
      } catch (error) {
        reminderStatus = 'failed';
        const request = invocations.getStore();
        if (request) request.reminderFailureHandled = true;
        await send({ accountId: null, reminders: [] }).catch(() => {});
        throw error;
      }
    },
    dispose() {
      closed = true;
      for (const controller of parsing.values()) controller.abort();
    }
  };
  const facade = (invocation?: AgendaInvocation): typeof implementation =>
    new Proxy(implementation, {
      get(target, property, receiver) {
        const value = Reflect.get(target, property, receiver);
        if (
          typeof value !== 'function' ||
          ['probe', 'dispose', 'capabilities', 'forInvocation', 'routes'].includes(String(property))
        )
          return value;
        return (...args: unknown[]) => {
          if (!options.admission && !options.externalCalendars)
            return Reflect.apply(value, target, args);
          if (!invocation) throw fail(403, '日程调用缺少受信主体。');
          const request = {
            invocation,
            meetingLaunchAttempted: false,
            agendaWriteAttempted: false,
            reminderFailureHandled: false
          };
          const action = () =>
            invocations.run(request, async () => {
              const result = await Reflect.apply(value, target, args);
              return result;
            });
          return (async () => {
            try {
              const result = options.admission
                ? await options.admission(invocation, String(property), args, action)
                : await action();
              // Include awaited admission finalizers in the host lifetime boundary.
              active();
              return result;
            } catch (error) {
              if (property === 'mutateEvent' && request.agendaWriteAttempted)
                throw agendaWriteUnconfirmed();
              if (property === 'syncReminders' && !request.reminderFailureHandled) {
                reminderStatus = 'failed';
                const send = args[1];
                if (typeof send === 'function') {
                  try {
                    await Reflect.apply(send, undefined, [{ accountId: null, reminders: [] }]);
                  } catch {
                    /* The original failure remains authoritative; the pump retries cleanup. */
                  }
                }
              }
              if (
                ['openMeeting', 'launchMeeting'].includes(String(property)) &&
                request.meetingLaunchAttempted
              )
                throw unconfirmedLaunch();
              throw error;
            }
          })();
        };
      }
    });
  return Object.assign(facade(), {
    forInvocation: (invocation: AgendaInvocation) => facade(invocation),
    routes(accountId: string, invocation?: AgendaInvocation): Required<AgendaRoutePort> {
      const current = facade(invocation);
      return {
        snapshot: (range) => current.snapshot(accountId, undefined, range),
        async capabilities() {
          await current.available(accountId);
          return current.capabilities();
        },
        due: () => current.due(accountId),
        mutateEvent: (sourceId, eventId, mutation) =>
          current.mutateEvent(accountId, sourceId, eventId, mutation),
        createPersonalEvent: (commandKey, event) =>
          current.createPersonalEvent(accountId, commandKey, event),
        dismiss: (eventId, until) => current.dismiss(accountId, eventId, until),
        connected: (input) => dispatchConnectedAgenda(current, accountId, input)
      };
    }
  });
}
export type AgendaService = ReturnType<typeof createAgendaService>;
