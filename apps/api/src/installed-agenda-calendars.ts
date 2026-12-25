import { isDeepStrictEqual } from 'node:util';
import { z } from 'zod';
import { newEntityId } from '@keeco/ids';
import {
  systemCalendarEvent,
  agendaProviderLabels,
  supportedAgendaProviders,
  type AgendaSnapshot,
  type ApplicationInvocation
} from '@keeco/contracts';
import type {
  ExternalAgendaCalendars,
  AgendaSnapshotReader
} from '@keeco/plugins/composition/libraries/calendar/external-calendars';
import {
  agendaEventMutationSchema,
  agendaWriteUnconfirmed,
  type AgendaEventMutation
} from '@keeco/plugins/composition/libraries/calendar/mutations';
import { extractMeetingLinks } from '@keeco/plugins/composition/libraries/calendar/links';
import { agendaSyncFailure } from '@keeco/plugins/composition/libraries/calendar/sync-failure';
import type { ExternalAppData } from './external-app-data.js';

const sourceSchema = z.strictObject({
  sourceId: z.uuidv7(),
  revisionDigest: z.string().regex(/^sha256:[a-f0-9]{64}$/),
  provider: z.enum(supportedAgendaProviders),
  calendarId: z.string().min(1).max(1024),
  createdAt: z.iso.datetime(),
  data: z.strictObject({
    installationId: z.uuidv7(),
    tenantId: z.string().min(1),
    owner: z.strictObject({
      kind: z.enum(['local-owner', 'account', 'enterprise']),
      id: z.uuidv7()
    }),
    providerAppId: z.uuidv7(),
    externalAccountId: z.uuidv7()
  })
});
export type InstalledAgendaSource = z.infer<typeof sourceSchema>;
const rangeSchema = z
  .strictObject({ from: z.iso.datetime(), to: z.iso.datetime() })
  .refine(
    (value) =>
      Date.parse(value.to) > Date.parse(value.from) &&
      Date.parse(value.to) - Date.parse(value.from) <= 32 * 86400000
  );
const resultSchema = z.strictObject({
  label: z.string().min(1).max(100),
  events: z.array(systemCalendarEvent).max(5000),
  cancelledIds: z.array(z.string().min(1).max(1024)).max(5000),
  participants: z.array(z.string()).max(1000).optional()
});
const legacyCacheSchema = z.strictObject({
  version: z.literal(1),
  sourceId: z.uuidv7(),
  calendarId: z.string(),
  observedWithRevision: z.string().regex(/^sha256:[a-f0-9]{64}$/),
  label: z.string().min(1).max(100),
  observedAt: z.iso.datetime(),
  rows: z
    .array(z.strictObject({ id: z.uuidv7(), event: systemCalendarEvent, missing: z.boolean() }))
    .max(10000)
});
const cacheSchema = legacyCacheSchema
  .extend({
    version: z.literal(2),
    observedAt: z.iso.datetime().nullable(),
    syncFailure: z
      .strictObject({
        kind: z.enum(['authorization', 'network', 'client', 'provider']),
        at: z.iso.datetime()
      })
      .nullable()
  })
  .refine((cache) => cache.observedAt !== null || cache.rows.length === 0);
const storedCacheSchema = z.discriminatedUnion('version', [legacyCacheSchema, cacheSchema]);
const syncMessages = {
  authorization: '日历授权已失效，请在对应插件中检查授权。',
  network: '无法连接日历服务，请检查网络后重试。',
  client: '日历客户端不可用，请检查安装和系统权限后重试。',
  provider: '日历服务未返回有效日程，请稍后重试。'
} as const;
const personalOwnerSchema = z.strictObject({
  kind: z.enum(['local-owner', 'account']),
  id: z.uuidv7()
});
const stateSchema = z.strictObject({
  dismissedUntil: z.iso.datetime().nullable(),
  meetingBinding: z
    .strictObject({ sessionId: z.uuidv7(), state: z.enum(['reserved', 'ready']) })
    .optional(),
  launchRequestedAt: z.iso.datetime().optional(),
  nativeReminderKey: z
    .string()
    .regex(/^[a-f0-9]{64}$/)
    .optional()
});
const legacyPersonalSchema = z.strictObject({
  version: z.literal(1),
  sourceId: z.uuidv7(),
  owner: personalOwnerSchema,
  rows: z
    .array(
      z.strictObject({
        eventId: z.uuidv7(),
        externalId: z.string().min(1).max(1024),
        state: stateSchema
      })
    )
    .max(10000)
});
const personalRow = z.strictObject({
  eventId: z.uuidv7(),
  externalId: z.string().min(1).max(1024),
  state: stateSchema,
  // Absent only for older records whose original start was not captured.
  observedStartsAt: z.iso.datetime().nullable().optional()
});
const personalSchema = z.strictObject({
  version: z.literal(2),
  sourceId: z.uuidv7(),
  owner: personalOwnerSchema,
  rows: z.array(personalRow).max(10000)
});
const storedPersonalSchema = z.discriminatedUnion('version', [
  legacyPersonalSchema,
  personalSchema
]);
function effectivePersonalState(
  row: z.infer<typeof personalRow> | undefined,
  startsAt: string | null
) {
  const state = row?.state ?? { dismissedUntil: null };
  return row?.observedStartsAt !== undefined && row.observedStartsAt !== startsAt
    ? { ...state, dismissedUntil: null }
    : state;
}
type PersonalOwner = z.infer<typeof personalOwnerSchema>;
function personalOwner(invocation: ApplicationInvocation, ownerId: string): PersonalOwner | null {
  let principal = invocation.principal;
  if (principal.kind === 'agent-run') principal = principal.initiator;
  const owner =
    principal.kind === 'account'
      ? { kind: 'account', id: principal.accountId }
      : principal.kind === 'local-owner'
        ? { kind: 'local-owner', id: principal.ownerId }
        : principal.kind === 'device'
          ? {
              kind: principal.onBehalfOf.kind,
              id:
                principal.onBehalfOf.kind === 'account'
                  ? principal.onBehalfOf.accountId
                  : principal.onBehalfOf.ownerId
            }
          : null;
  if (!owner) return null;
  if (owner.id !== ownerId) throw failure('agenda_personal_owner_mismatch');
  return personalOwnerSchema.parse(owner);
}
type Cache = z.infer<typeof cacheSchema>;
type Container = Pick<ExternalAppData, 'read' | 'write'>;

export interface InstalledAgendaCalendarsOptions {
  /** Resolve original task pins, or current installed sources for a new human or
   * background request. Enumeration grants no permission; no client supplied pin. */
  sources(invocation: ApplicationInvocation, ownerId: string): Promise<InstalledAgendaSource[]>;
  /** Original read permission and installation/credential/resource predicates must
   * remain active until task returns. The provided container is bound to that
   * invocation and uses the same final commit authority for internal cache writes.
   * PG roots must reuse the original reader, never borrow another connection. */
  withSource<T>(
    invocation: ApplicationInvocation,
    ownerId: string,
    source: InstalledAgendaSource,
    task: (container: Container) => Promise<T>
  ): Promise<T>;
  /** Governed provider read with current authority at actual dispatch. All pages
   * must be complete; no partial results presented as a complete calendar. */
  read(
    invocation: ApplicationInvocation,
    source: InstalledAgendaSource,
    range: { from: string; to: string },
    /** Provider ID of the one event whose participants to include. */
    externalId?: string
  ): Promise<unknown>;
  /** Original Run/Call dispatch, not a direct HTTP writer. The root must bind the
   * actual installation, initiator, calendar/event write scope and D protocol writer.
   * Call beforeDispatch at the final gateway fence; effectStarted only after the
   * original ledger's effect boundary. Never refresh/retry an unknown write.
   * Returned IDs must name that same original execution, not new receipt entities.
   * replayed:true requires an original successful receipt for the identical
   * immutable intent (owner/source/pin/resource/command/changes); do not send or
   * mark another effect. Unknown receipts must reject, never replay the request. */
  write?(
    invocation: ApplicationInvocation,
    source: InstalledAgendaSource,
    request: Readonly<{
      eventId: string;
      commandKey: string;
      expectedRevisionAt: string;
      operation: 'update-event' | 'delete-event';
      input: Readonly<Record<string, unknown>>;
    }>,
    boundary: { beforeDispatch(): Promise<void>; effectStarted(): void }
  ): Promise<{ runId: string; callId: string; result: unknown; replayed?: true }>;
  /** Existing owner storage serialization; no network call runs in this scope. */
  coordinate<T>(key: string, task: () => Promise<T>): Promise<T>;
  now?: () => Date;
}

const failure = (code: string) =>
  Object.assign(new Error(code), {
    code,
    statusCode: 409,
    agendaPublicMessage: '日历来源已变更或暂不可用，请重新同步。'
  });
const keyOf = (source: InstalledAgendaSource) => `calendar:${source.sourceId}`;

function calendarWriteInput(calendarId: string, eventId: string, mutation: AgendaEventMutation) {
  if (mutation.kind === 'delete') return Object.freeze({ calendarId, eventId });
  const patch = mutation.changes;
  if (
    patch.description !== undefined ||
    patch.participants !== undefined ||
    patch.reminderMinutesBefore !== undefined ||
    patch.location === null
  )
    throw failure('agenda_write_fields_unsupported');
  const time = patch.time;
  const startTime =
    time?.kind === 'all-day'
      ? { date: time.startDate }
      : time
        ? { timestamp: String(Date.parse(time.startsAt) / 1000), timezone: time.timeZone }
        : undefined;
  const endTime =
    time?.kind === 'all-day'
      ? { date: time.endDate }
      : time
        ? { timestamp: String(Date.parse(time.endsAt) / 1000), timezone: time.timeZone }
        : undefined;
  // The protocol has second precision; refuse rounding a user's requested instant.
  if (
    time?.kind === 'timed' &&
    [time.startsAt, time.endsAt].some(
      (value) => /\.\d*[1-9]/.test(value) || Date.parse(value) % 1000 !== 0
    )
  )
    throw failure('agenda_write_time_precision');
  const changes = Object.freeze({
    ...(patch.title !== undefined ? { summary: patch.title } : {}),
    ...(patch.location ? { location: Object.freeze({ ...patch.location }) } : {}),
    ...(startTime && endTime
      ? { startTime: Object.freeze(startTime), endTime: Object.freeze(endTime) }
      : {})
  });
  return Object.freeze({ calendarId, eventId, changes });
}

/** Domain cache only: IDs and external references survive synchronization. Source
 * authority, installation lifecycle, encryption and invocation remain their owners'. */
export function createInstalledAgendaCalendars(
  options: InstalledAgendaCalendarsOptions
): ExternalAgendaCalendars {
  const now = () => (options.now?.() ?? new Date()).toISOString();
  const sources = async (invocation: ApplicationInvocation, ownerId: string) => {
    const rows = z
      .array(sourceSchema)
      .max(128)
      .parse(await options.sources(invocation, ownerId));
    if (
      new Set(rows.map((row) => row.sourceId)).size !== rows.length ||
      new Set(rows.map((row) => JSON.stringify([row.data.installationId, row.calendarId]))).size !==
        rows.length
    )
      throw failure('agenda_source_ambiguous');
    for (const row of rows) {
      Object.freeze(row.data.owner);
      Object.freeze(row.data);
      Object.freeze(row);
    }
    return rows;
  };
  const load = async (
    container: Container,
    source: InstalledAgendaSource
  ): Promise<Cache | null> => {
    const bytes = await container.read(source.data, '', keyOf(source));
    if (!bytes) return null;
    try {
      const cache = storedCacheSchema.parse(
        JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes))
      );
      if (
        cache.sourceId !== source.sourceId ||
        cache.calendarId !== source.calendarId ||
        new Set(cache.rows.map((row) => row.id)).size !== cache.rows.length ||
        new Set(cache.rows.map((row) => row.event.externalId)).size !== cache.rows.length
      )
        throw failure('agenda_cache_binding_changed');
      return cache.version === 1 ? { ...cache, version: 2, syncFailure: null } : cache;
    } finally {
      bytes.fill(0);
    }
  };
  const stateKey = (source: InstalledAgendaSource, owner: PersonalOwner) =>
    `calendar-state:${owner.kind}:${source.sourceId}`;
  const loadPersonal = async (
    container: Container,
    source: InstalledAgendaSource,
    owner: PersonalOwner
  ) => {
    const bytes = await container.read(source.data, owner.id, stateKey(source, owner));
    if (!bytes)
      return personalSchema.parse({ version: 2, sourceId: source.sourceId, owner, rows: [] });
    try {
      const stored = storedPersonalSchema.parse(
        JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes))
      );
      // Reading v1 never invents an observed start or rewrites its original ciphertext.
      const value = personalSchema.parse({ ...stored, version: 2 });
      if (
        value.sourceId !== source.sourceId ||
        value.owner.id !== owner.id ||
        value.owner.kind !== owner.kind ||
        new Set(value.rows.map((row) => row.eventId)).size !== value.rows.length
      )
        throw failure('agenda_personal_state_binding_changed');
      return value;
    } finally {
      bytes.fill(0);
    }
  };
  return {
    async writeEvent(invocation, ownerId, sourceId, eventId, rawMutation, validate, effectStarted) {
      const mutation = agendaEventMutationSchema.parse(rawMutation);
      if (!personalOwner(invocation, ownerId)) throw failure('agenda_personal_owner_required');
      if (!options.write)
        throw Object.assign(failure('agenda_write_unavailable'), { statusCode: 503 });
      const write = options.write;
      await validate();
      const source = (await sources(invocation, ownerId)).find((row) => row.sourceId === sourceId);
      if (!source || source.provider !== 'feishu') throw failure('agenda_write_source_unavailable');
      let attempted = false;
      let validationFailure: unknown;
      try {
        return await options.withSource(invocation, ownerId, source, async (container) => {
          const cache = await load(container, source);
          const row = cache?.rows.find((item) => item.id === eventId);
          if (!row) throw failure('agenda_write_event_unavailable');
          const observed = JSON.stringify(row);
          const input = calendarWriteInput(source.calendarId, row.event.externalId, mutation);
          let accepting = true,
            checked = false,
            checking = false;
          const verify = async () => {
            if (!accepting) throw failure('agenda_write_closed');
            await validate();
            await options.withSource(invocation, ownerId, source, async (current) => {
              const latest = (await load(current, source))?.rows.find(
                (item) => item.id === eventId
              );
              if (JSON.stringify(latest) !== observed)
                throw failure('agenda_write_observation_changed');
              await validate();
            });
            if (!accepting) throw failure('agenda_write_closed');
          };
          try {
            await verify();
            const receipt = await write(
              invocation,
              source,
              Object.freeze({
                eventId,
                commandKey: mutation.commandKey,
                expectedRevisionAt: mutation.expectedRevisionAt,
                operation: mutation.kind === 'update' ? 'update-event' : 'delete-event',
                input
              }),
              {
                async beforeDispatch() {
                  if (checking) throw failure('agenda_write_validation_busy');
                  checking = true;
                  checked = false;
                  try {
                    await verify();
                    if (row.missing || row.event.status === 'cancelled')
                      throw failure('agenda_write_event_unavailable');
                    if (row.event.revisionAt !== mutation.expectedRevisionAt)
                      throw failure('agenda_write_observation_changed');
                    checked = true;
                  } catch (error) {
                    validationFailure = error;
                    throw error;
                  } finally {
                    checking = false;
                  }
                },
                effectStarted() {
                  if (!accepting || checking || !checked || attempted)
                    throw failure('agenda_write_boundary_invalid');
                  attempted = true;
                  effectStarted();
                }
              }
            );
            if (receipt.replayed === true) {
              if (attempted) throw failure('agenda_write_replay_dispatched');
              // A trusted root may replay only its original, immutable successful
              // intent/receipt. No new send or writable-version check is needed.
              attempted = true;
              effectStarted();
            } else if (!attempted) throw failure('agenda_write_receipt_unbound');
            const ids = z
              .strictObject({ runId: z.uuidv7(), callId: z.string().min(1).max(200) })
              .parse({ runId: receipt.runId, callId: receipt.callId });
            const result = z
              .object({
                calendarId: z.literal(source.calendarId),
                eventId: z.literal(row.event.externalId),
                outcome: z.literal(mutation.kind === 'update' ? 'updated' : 'deleted')
              })
              .parse(receipt.result);
            await verify();
            // Provider result is a write receipt, not a fresh complete observation.
            // Leave encrypted calendar and personal Session metadata unchanged.
            return { ...ids, outcome: result.outcome };
          } finally {
            accepting = false;
          }
        });
      } catch (error) {
        if (
          attempted ||
          (error &&
            typeof error === 'object' &&
            'code' in error &&
            error.code === 'agenda_write_unconfirmed')
        )
          throw agendaWriteUnconfirmed();
        if (validationFailure) throw validationFailure;
        throw error;
      }
    },
    async updateState(
      invocation,
      ownerId,
      sourceId,
      eventId,
      rawExpected,
      rawChanges,
      validate = async () => {}
    ) {
      await validate();
      const owner = personalOwner(invocation, ownerId);
      if (!owner) throw failure('agenda_personal_owner_required');
      const expected = stateSchema.parse(rawExpected);
      const changes = stateSchema.partial().parse(rawChanges);
      const source = (await sources(invocation, ownerId)).find((row) => row.sourceId === sourceId);
      if (!source) throw failure('agenda_source_unavailable');
      await options.coordinate(
        JSON.stringify(['agenda-source', source.data.installationId, source.sourceId]),
        () =>
          options.withSource(invocation, ownerId, source, async (container) => {
            await validate();
            const cache = await load(container, source);
            const event = cache?.rows.find((row) => row.id === eventId);
            if (!event) throw failure('agenda_event_unavailable');
            const personal = await loadPersonal(container, source, owner);
            const old = personal.rows.find((row) => row.eventId === eventId);
            if (old && old.externalId !== event.event.externalId)
              throw failure('agenda_personal_state_binding_changed');
            if (
              JSON.stringify(effectivePersonalState(old, event.event.startsAt)) !==
              JSON.stringify(expected)
            )
              throw failure('agenda_personal_state_changed');
            const next = {
              eventId,
              externalId: event.event.externalId,
              observedStartsAt: event.event.startsAt,
              state: stateSchema.parse({ ...expected, ...changes })
            };
            personal.rows = [...personal.rows.filter((row) => row.eventId !== eventId), next].sort(
              (a, b) => a.eventId.localeCompare(b.eventId)
            );
            const bytes = new TextEncoder().encode(JSON.stringify(personalSchema.parse(personal)));
            try {
              await validate();
              await container.write(source.data, owner.id, stateKey(source, owner), bytes);
              await validate();
            } finally {
              bytes.fill(0);
            }
          })
      );
    },
    async withSnapshot(invocation, ownerId, consume) {
      const owner = personalOwner(invocation, ownerId);
      const selected = await sources(invocation, ownerId);
      const readCurrent: AgendaSnapshotReader = async (consume) => {
        const snapshot: AgendaSnapshot = { sources: [], events: [] };
        const observed: string[] = [];
        const observedPersonal: string[] = [];
        let consuming = false;
        const revalidate = async () => {
          const check = async (index: number): Promise<void> => {
            if (!consuming) throw failure('agenda_snapshot_closed');
            const source = selected[index];
            if (!source) return;
            await options.withSource(invocation, ownerId, source, async (container) => {
              if (JSON.stringify(await load(container, source)) !== observed[index])
                throw failure('agenda_selected_snapshot_changed');
              if (
                owner &&
                JSON.stringify(await loadPersonal(container, source, owner)) !==
                  observedPersonal[index]
              )
                throw failure('agenda_personal_state_changed');
              await check(index + 1);
            });
            if (!consuming) throw failure('agenda_snapshot_closed');
          };
          await check(0);
        };
        const consumeSnapshot = async () => {
          consuming = true;
          try {
            return await consume(snapshot, revalidate, async (next) => {
              if (!consuming) throw failure('agenda_snapshot_closed');
              const result = await readCurrent(next);
              if (!consuming) throw failure('agenda_snapshot_closed');
              return result;
            });
          } finally {
            consuming = false;
            observed.fill('');
            observedPersonal.fill('');
          }
        };
        // Nest original fences so revoking an earlier source while a later one is
        // read also rejects the eventual merged disclosure.
        const visit = (index: number): ReturnType<typeof consume> => {
          const source = selected[index];
          if (!source) return consumeSnapshot();
          return options.withSource(invocation, ownerId, source, async (container) => {
            const cache = await load(container, source);
            observed[index] = JSON.stringify(cache);
            const personal = owner ? await loadPersonal(container, source, owner) : null;
            observedPersonal[index] = JSON.stringify(personal);
            const states = new Map(personal?.rows.map((row) => [row.eventId, row]));
            snapshot.sources.push({
              id: source.sourceId,
              provider: source.provider,
              label: cache?.label ?? agendaProviderLabels[source.provider],
              enabled: true,
              connection: cache?.syncFailure
                ? 'error'
                : cache?.observedAt
                  ? 'connected'
                  : 'disconnected',
              createdAt: source.createdAt,
              ...(cache?.observedAt ? { lastSyncedAt: cache.observedAt } : {}),
              ...(cache?.syncFailure
                ? {
                    syncErrorKind: cache.syncFailure.kind,
                    syncError: syncMessages[cache.syncFailure.kind]
                  }
                : {})
            });
            if (!cache?.observedAt) return visit(index + 1);
            for (const row of cache.rows) {
              const saved = states.get(row.id);
              if (saved && saved.externalId !== row.event.externalId)
                throw failure('agenda_personal_state_binding_changed');
              const event = row.event,
                links = extractMeetingLinks(event.text);
              const personalState = effectivePersonalState(saved, event.startsAt);
              snapshot.events.push({
                id: row.id,
                sourceId: source.sourceId,
                externalId: event.externalId,
                title: event.title,
                startsAt: event.startsAt,
                endsAt: event.endsAt,
                joinUrl: links.length === 1 ? links[0]! : null,
                status: event.status,
                evidence: 'calendar',
                observedAt: cache.observedAt,
                revisionAt: event.revisionAt,
                dismissedUntil: personalState.dismissedUntil,
                ...(personalState.meetingBinding
                  ? { meetingBinding: personalState.meetingBinding }
                  : {}),
                ...(personalState.launchRequestedAt
                  ? { launchRequestedAt: personalState.launchRequestedAt }
                  : {}),
                ...(personalState.nativeReminderKey
                  ? { nativeReminderKey: personalState.nativeReminderKey }
                  : {}),
                allDay: event.allDay,
                calendarMissing: row.missing,
                ...(event.meetingCode ? { meetingCode: event.meetingCode } : {}),
                ...(event.calendarDates ? { calendarDates: event.calendarDates } : {}),
                ...(event.timeZone ? { timeZone: event.timeZone } : {}),
                ...(event.location
                  ? {
                      location: {
                        name: event.location.name,
                        ...(event.location.address ? { address: event.location.address } : {})
                      }
                    }
                  : {}),
                ...(event.recurring ? { recurring: event.recurring } : {})
              });
            }
            return visit(index + 1);
          });
        };
        return visit(0);
      };
      return readCurrent(consume);
    },
    async sync(invocation, ownerId, sourceId, rawRange, validate = async () => {}, eventId) {
      await validate();
      const range = rangeSchema.parse(rawRange);
      const source = (await sources(invocation, ownerId)).find((row) => row.sourceId === sourceId);
      if (!source) throw failure('agenda_source_unavailable');
      // Refuse stale/unauthorized requests before dispatch as well as at cache commit.
      const [previousSnapshot, externalId] = await options.withSource(
        invocation,
        ownerId,
        source,
        async (container) => {
          const cache = await load(container, source);
          return [
            JSON.stringify(cache),
            cache?.rows.find((row) => row.id === eventId)?.event.externalId
          ] as const;
        }
      );
      await validate();
      try {
        const result = resultSchema.parse(
          await options.read(invocation, source, range, externalId)
        );
        await validate();
        const seen = new Set([
          ...result.events.map((event) => event.externalId),
          ...result.cancelledIds
        ]);
        if (seen.size !== result.events.length + result.cancelledIds.length)
          throw failure('agenda_duplicate_remote_event');
        const observedAt = now();
        if (result.events.some((event) => Date.parse(event.revisionAt) > Date.parse(observedAt)))
          throw failure('agenda_future_revision');
        await options.coordinate(
          JSON.stringify(['agenda-source', source.data.installationId, source.sourceId]),
          () =>
            options.withSource(invocation, ownerId, source, async (container) => {
              await validate();
              const previous = await load(container, source);
              if (JSON.stringify(previous) !== previousSnapshot)
                throw failure('agenda_sync_snapshot_changed');
              const rows = new Map(previous?.rows.map((row) => [row.event.externalId, row]));
              for (const event of result.events) {
                const old = rows.get(event.externalId);
                if (old && Date.parse(event.revisionAt) < Date.parse(old.event.revisionAt))
                  throw failure('agenda_remote_revision_regressed');
                // A provider without versions reports when it was read. Only a change of
                // content is a new revision, or every refresh would refuse a pending edit.
                const same =
                  old &&
                  !old.missing &&
                  isDeepStrictEqual({ ...old.event, revisionAt: event.revisionAt }, event);
                rows.set(event.externalId, {
                  id: old?.id ?? newEntityId(),
                  event: same ? old.event : event,
                  missing: false
                });
              }
              const cancelled = new Set(result.cancelledIds);
              for (const [id, row] of rows) {
                if (cancelled.has(id))
                  rows.set(id, {
                    ...row,
                    event: { ...row.event, status: 'cancelled' },
                    missing: false
                  });
                else if (
                  !seen.has(id) &&
                  Date.parse(row.event.startsAt) >= Date.parse(range.from) &&
                  Date.parse(row.event.startsAt) < Date.parse(range.to)
                )
                  rows.set(id, { ...row, missing: true });
              }
              const cache = cacheSchema.parse({
                version: 2,
                sourceId,
                calendarId: source.calendarId,
                observedWithRevision: source.revisionDigest,
                label: result.label,
                observedAt,
                syncFailure: null,
                rows: [...rows.values()]
              });
              const bytes = new TextEncoder().encode(JSON.stringify(cache));
              try {
                await validate();
                await container.write(source.data, '', keyOf(source), bytes);
                await validate();
              } finally {
                bytes.fill(0);
              }
            })
        );
        const read = result.events.find((event) => event.externalId === externalId);
        return (
          read && {
            text: read.text,
            ...(result.participants ? { participants: result.participants } : {})
          }
        );
      } catch (error) {
        // Error state is subject to the original authority and snapshot fence too.
        // A failed older request cannot overwrite a newer successful refresh.
        try {
          await options.coordinate(
            JSON.stringify(['agenda-source', source.data.installationId, source.sourceId]),
            () =>
              options.withSource(invocation, ownerId, source, async (container) => {
                await validate();
                const previous = await load(container, source);
                if (JSON.stringify(previous) !== previousSnapshot)
                  throw failure('agenda_sync_snapshot_changed');
                const cache = cacheSchema.parse({
                  ...(previous ?? {
                    version: 2,
                    sourceId,
                    calendarId: source.calendarId,
                    observedWithRevision: source.revisionDigest,
                    label: agendaProviderLabels[source.provider],
                    observedAt: null,
                    rows: []
                  }),
                  // Never retain provider messages, including claimed public messages.
                  syncFailure: { kind: agendaSyncFailure(error).syncErrorKind, at: now() }
                });
                const bytes = new TextEncoder().encode(JSON.stringify(cache));
                try {
                  await validate();
                  await container.write(source.data, '', keyOf(source), bytes);
                  await validate();
                } finally {
                  bytes.fill(0);
                }
              })
          );
        } catch {
          // Revocation, shutdown, stale snapshots and storage failures must keep
          // their existing data intact; report the original synchronization error.
        }
        throw error;
      }
    }
  };
}
