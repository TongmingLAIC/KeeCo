import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect, it } from 'vitest';
import { SqliteDatabase } from '@keeco/storage';
import { SqliteRunStore } from '@keeco/agent-runtime';
import { newEntityId } from '@keeco/ids';
import { openSqliteProjects, openSqliteSessionStore } from '@keeco/plugins/sessions';
import {
  createAgendaService,
  createAgendaMeetingPort,
  type AgendaService,
  type AgendaStore
} from '@keeco/plugins/agenda';
import { ensureTestLocalOwner } from './helpers/local-owner.js';
import { openSqliteAgendaStore } from './helpers/local-stores.js';

const cleanup: (() => Promise<unknown>)[] = [];
afterEach(async () => {
  for (const close of cleanup.splice(0).reverse()) await close();
});
const initial = {
  title: 'Original local event',
  startsAt: '2026-11-03T02:00:00Z',
  endsAt: '2026-11-03T03:00:00Z'
};
async function world() {
  const root = await mkdtemp(join(tmpdir(), 'keeco-agenda-local-fences-'));
  cleanup.push(() => rm(root, { recursive: true, force: true }));
  const path = join(root, 'isolated.sqlite');
  let db = await SqliteDatabase.open(path);
  cleanup.push(() => db.close());
  const owner = await ensureTestLocalOwner(db);
  let time = '2026-11-02T02:00:00.000Z',
    allowed = true;
  let projectCheck: (() => Promise<void>) | undefined;
  let store: AgendaStore, service: AgendaService;
  const open = async () => {
    store = await openSqliteAgendaStore(db);
    await SqliteRunStore.open(db);
    const sessions = await openSqliteSessionStore(db);
    const projects = await openSqliteProjects(db);
    const port = createAgendaMeetingPort({
      ownerKind: 'local-owner',
      projects,
      sessions,
      actor: async (id) => (id === owner.ownerId ? owner : null),
      workspaceId: 'isolated-agenda'
    });
    service = createAgendaService({
      store,
      now: () => new Date(time),
      validateAccount: async (id) => {
        if (id !== owner.ownerId || !allowed)
          throw Object.assign(new Error('owner_revoked'), { statusCode: 403 });
      },
      meeting: {
        ...port,
        async assertProject(...args) {
          await projectCheck?.();
          await port.assertProject(...args);
        }
      }
    });
  };
  await open();
  cleanup.push(async () => service.dispose());
  return {
    owner: owner.ownerId,
    store: () => store,
    service: () => service,
    db: () => db,
    time: (value: string) => {
      time = value;
    },
    revoke: () => {
      allowed = false;
    },
    projectCheck: (value: typeof projectCheck) => {
      projectCheck = value;
    },
    async reopen() {
      service.dispose();
      await db.close();
      db = await SqliteDatabase.open(path);
      await open();
    }
  };
}

it('preserves the original create intent after a local edit or cancellation and database reopen', async () => {
  const w = await world(),
    created = await w.service().createPersonalEvent(w.owner, 'original-command', initial);
  const prepared = await w.service().prepareMeeting(w.owner, created.id);
  w.time('2026-11-02T02:00:01.000Z');
  const changed = await w.service().ingest(
    w.owner,
    created.sourceId,
    {
      externalId: created.externalId,
      title: 'Changed local event',
      startsAt: created.startsAt,
      endsAt: created.endsAt,
      status: 'cancelled',
      revisionAt: '2026-11-02T02:00:01Z'
    },
    'manual'
  );
  expect(changed.commandPayloadDigest).toBe(created.commandPayloadDigest);
  await w.reopen();
  const retry = await w.service().createPersonalEvent(w.owner, 'original-command', initial);
  expect(retry).toMatchObject({
    id: created.id,
    title: 'Changed local event',
    status: 'cancelled',
    meetingBinding: { sessionId: prepared.sessionId, state: 'ready' }
  });
  expect(await w.store().events(w.owner)).toHaveLength(1);
});

for (const change of ['source-disabled', 'owner-revoked', 'service-stopped'] as const)
  it(`refuses a local event write after waiting for its original project (${change})`, async () => {
    const w = await world();
    let checked = false;
    w.projectCheck(async () => {
      checked = true;
      w.projectCheck(undefined);
      if (change === 'source-disabled') {
        const source = (await w.store().sources(w.owner))[0]!;
        await w.store().saveSource(w.owner, { ...source, enabled: false });
      } else if (change === 'owner-revoked') w.revoke();
      else w.service().dispose();
    });
    await expect(
      w.service().createPersonalEvent(w.owner, 'interrupted-command', initial)
    ).rejects.toMatchObject(
      change === 'source-disabled'
        ? { statusCode: 409, code: 'agenda_write_conflict' }
        : change === 'owner-revoked'
          ? { statusCode: 403, message: 'owner_revoked' }
          : { statusCode: 503, message: '日程插件暂不可用。' }
    );
    expect(checked).toBe(true);
    expect(await w.store().events(w.owner)).toEqual([]);
  });

it('atomically refuses a stale full-event write instead of losing a separately saved personal state', async () => {
  const w = await world(),
    event = await w.service().createPersonalEvent(w.owner, 'original-command', initial);
  const source = (await w.store().sources(w.owner))[0]!;
  const concurrent = { ...event, dismissedUntil: '2026-11-02T02:30:00.000Z' };
  await w.store().saveEvent(w.owner, concurrent);
  await expect(
    w.store().saveEvent(w.owner, { ...event, title: 'Stale replacement' }, { source, event })
  ).rejects.toThrow();
  expect((await w.store().events(w.owner))[0]).toEqual(concurrent);
});

for (const kind of ['manual', 'invitation'] as const)
  it(`${kind}: rejects changed create intent and replays the original event after editing and reopening`, async () => {
    const w = await world();
    const source =
      kind === 'manual'
        ? await w.service().createSource(w.owner, { provider: 'feishu', label: 'Manual' })
        : undefined;
    const create = async (title = initial.title) =>
      kind === 'manual'
        ? w.service().createEvent(w.owner, source!.id, 'original-command', { ...initial, title })
        : (
            await w.service().saveInvitation(w.owner, 'original-command', {
              ...initial,
              title,
              provider: 'feishu',
              joinUrl: null
            })
          ).event;
    const original = await create();
    w.time('2026-11-02T02:00:01.000Z');
    expect(await create()).toEqual(original);
    await expect(create('Different create intent')).rejects.toMatchObject({
      statusCode: 409,
      code: 'agenda_command_conflict'
    });
    const changed = await w.service().ingest(
      w.owner,
      original.sourceId,
      {
        externalId: original.externalId,
        title: 'Subsequent edit',
        startsAt: original.startsAt,
        endsAt: original.endsAt,
        status: 'cancelled',
        revisionAt: '2026-11-02T02:00:01.000Z'
      },
      'manual'
    );
    await w.reopen();
    w.time('2026-11-02T02:00:02.000Z');
    expect(await create()).toEqual(changed);
    expect(await w.store().events(w.owner)).toEqual([changed]);
  });

for (const kind of ['manual', 'invitation'] as const)
  it(`${kind}: preserves legacy records without inventing their missing create digest`, async () => {
    const w = await world();
    const source = await w.service().createSource(w.owner, {
      provider: 'feishu',
      label: 'Legacy manual source'
    });
    const create = async (title = initial.title) =>
      kind === 'manual'
        ? w.service().createEvent(w.owner, source.id, 'legacy-command', { ...initial, title })
        : (
            await w.service().saveInvitation(w.owner, 'legacy-command', {
              ...initial,
              title,
              provider: 'feishu',
              joinUrl: null
            })
          ).event;
    const original = await create();
    expect(original.commandPayloadDigest).toBeTypeOf('string');
    const legacy = { ...original };
    delete legacy.commandPayloadDigest;
    await w.store().saveEvent(w.owner, legacy);
    await w.reopen();
    w.time('2026-11-02T02:00:01.000Z');
    expect(await create()).toEqual(legacy);
    await expect(create('Cannot replace legacy intent')).rejects.toMatchObject({
      code: 'agenda_command_conflict'
    });
    expect(await w.store().events(w.owner)).toEqual([legacy]);
  });

it('refuses an ambiguous invitation command shared by two historical sources', async () => {
  const w = await world();
  const draft = { ...initial, provider: 'feishu', joinUrl: null };
  const { event } = await w.service().saveInvitation(w.owner, 'shared-command', draft);
  const otherSource = await w.service().createSource(w.owner, {
    provider: 'feishu',
    label: 'Other historical source'
  });
  await w.store().saveEvent(w.owner, {
    ...event,
    id: newEntityId(),
    sourceId: otherSource.id
  });
  const before = await w.store().events(w.owner);
  await expect(w.service().saveInvitation(w.owner, 'shared-command', draft)).rejects.toMatchObject({
    code: 'agenda_command_conflict'
  });
  expect(await w.store().events(w.owner)).toEqual(before);
});

it('persists personal form details across edits, retries and SQLite reopen without changing identity', async () => {
  const w = await world();
  const input = {
    ...initial,
    text: 'First line\nSecond line',
    participants: ['Alice', '李敏'],
    reminderMinutesBefore: 15,
    location: { name: 'Room A' }
  };
  const created = await w.service().createPersonalEvent(w.owner, 'form-details', input);
  expect(created).toMatchObject({
    description: input.text,
    participants: input.participants,
    reminderMinutesBefore: 15
  });
  const mutation = {
    kind: 'update',
    commandKey: 'edit-details',
    expectedRevisionAt: created.revisionAt,
    changes: {
      description: 'Updated description',
      participants: ['王晨'],
      reminderMinutesBefore: null,
      location: null
    }
  };
  const result = await w.service().mutateEvent(w.owner, created.sourceId, created.id, mutation);
  expect(result).toMatchObject({
    synchronization: 'complete',
    event: {
      id: created.id,
      description: 'Updated description',
      participants: ['王晨'],
      reminderMinutesBefore: null
    }
  });
  if (result.synchronization !== 'complete') throw new Error('Expected a local write receipt');
  expect(result.event).not.toHaveProperty('location');
  await expect(
    w
      .service()
      .mutateEvent(w.owner, created.sourceId, created.id, { ...mutation, commandKey: 'stale-edit' })
  ).rejects.toMatchObject({ statusCode: 409 });
  await w.reopen();
  expect((await w.service().snapshot(w.owner)).events).toEqual([result.event]);
  expect(await w.service().createPersonalEvent(w.owner, 'form-details', input)).toEqual(
    result.event
  );
  expect(await w.service().mutateEvent(w.owner, created.sourceId, created.id, mutation)).toEqual(
    result
  );
  await expect(
    w
      .service()
      .createPersonalEvent(w.owner, 'form-details', { ...input, participants: ['Other person'] })
  ).rejects.toMatchObject({ statusCode: 409 });
  await expect(
    w.service().mutateEvent(newEntityId(), created.sourceId, created.id, {
      ...mutation,
      commandKey: 'foreign-owner'
    })
  ).rejects.toMatchObject({ statusCode: 403 });
});

it('honors the personal reminder lead time, disable setting and durable acknowledgements', async () => {
  const w = await world();
  const event = await w
    .service()
    .createPersonalEvent(w.owner, 'reminder-details', { ...initial, reminderMinutesBefore: 15 });
  w.time('2026-11-03T01:44:59.000Z');
  expect(await w.service().due(w.owner)).toEqual([]);
  w.time('2026-11-03T01:45:00.000Z');
  expect((await w.service().due(w.owner)).map((item) => item.id)).toEqual([event.id]);
  const batches: import('@keeco/contracts').AgendaReminderBatch[] = [];
  const send = async (batch: import('@keeco/contracts').AgendaReminderBatch) => {
    batches.push(batch);
    return {
      supported: true,
      shown: batch.reminders.map(({ eventId, revision }) => ({ eventId, revision })),
      failed: []
    };
  };
  await w.service().syncReminders(w.owner, send);
  expect(batches.at(-1)!.reminders[0]!.announce).toBe(true);
  const acknowledged = (await w.service().snapshot(w.owner)).events[0]!;
  const edited = await w.service().mutateEvent(w.owner, event.sourceId, event.id, {
    kind: 'update',
    commandKey: 'metadata-only',
    expectedRevisionAt: acknowledged.revisionAt,
    changes: { description: 'Changed notes', participants: ['Alice'], reminderMinutesBefore: 15 }
  });
  if (edited.synchronization !== 'complete') throw new Error('Expected a local write receipt');
  expect(edited.event.nativeReminderKey).toBe(acknowledged.nativeReminderKey);
  await w.reopen();
  await w.service().syncReminders(w.owner, send);
  expect(batches.at(-1)!.reminders[0]!.announce).toBe(false);
  await w.service().mutateEvent(w.owner, event.sourceId, event.id, {
    kind: 'update',
    commandKey: 'disable-reminder',
    expectedRevisionAt: edited.event.revisionAt,
    changes: { reminderMinutesBefore: null }
  });
  expect(await w.service().due(w.owner)).toEqual([]);
  await w.service().syncReminders(w.owner, send);
  expect(batches.at(-1)!.reminders).toEqual([]);
});

it('replays persisted create and reminder digests from before the optional form fields existed', async () => {
  const w = await world();
  const created = await w.service().createPersonalEvent(w.owner, 'legacy-form-command', initial);
  // These digests were persisted by the previous contract and reminder payload.
  const legacy = {
    ...created,
    commandPayloadDigest: 'abf25d44653ec98fefaee98ea5a61bfeed93e8020eb9e801f42e50fe5c408d14',
    nativeReminderKey: 'a5e7b4f72d328831cdec4a9d727a756e9517f2aa32ee3262559ee386d847524d'
  };
  await w.store().saveEvent(w.owner, legacy);
  expect(await w.service().createPersonalEvent(w.owner, 'legacy-form-command', initial)).toEqual(
    legacy
  );
  w.time('2026-11-03T01:55:00.000Z');
  let announced = true;
  await w.service().syncReminders(w.owner, async (batch) => {
    expect(batch.reminders).toHaveLength(1);
    announced = batch.reminders[0]!.announce;
    return { supported: true, shown: [], failed: [] };
  });
  expect(announced).toBe(false);
});

const weeklyRule = { frequency: 'weekly', until: '2026-11-30' } as const;
const november = { from: '2026-11-02', until: '2026-12-01' };
const monday = {
  title: 'Monday review',
  startsAt: '2026-11-02T10:00:00+08:00',
  endsAt: '2026-11-02T10:30:00+08:00',
  timeZone: 'Asia/Shanghai',
  repeat: weeklyRule
};

function recurringRows(w: Awaited<ReturnType<typeof world>>) {
  return w
    .service()
    .snapshot(w.owner, undefined, november)
    .then(({ events }) =>
      events
        .filter((entry) => entry.recurrence)
        .sort((a, b) => a.recurrence!.occurrenceDate.localeCompare(b.recurrence!.occurrenceDate))
    );
}
function localTime(date: string, hour: string) {
  return {
    kind: 'timed',
    startsAt: date + 'T' + hour + ':00:00+08:00',
    endsAt: date + 'T' + hour + ':30:00+08:00',
    timeZone: 'Asia/Shanghai'
  };
}

it('preserves weekly identities and independent time changes when the entire series is renamed', async () => {
  const w = await world();
  const first = await w.service().createPersonalEvent(w.owner, 'weekly-review', monday);
  expect(await w.service().createPersonalEvent(w.owner, 'weekly-review', monday)).toEqual(first);
  await expect(
    w.service().ingest(
      w.owner,
      first.sourceId,
      {
        externalId: first.externalId,
        title: 'Replacement',
        revisionAt: first.revisionAt
      },
      'manual'
    )
  ).rejects.toMatchObject({ statusCode: 409 });
  const [rows, same] = await Promise.all([recurringRows(w), recurringRows(w)]);
  expect(rows.map((e) => e.id)).toEqual(same.map((e) => e.id));
  expect(rows).toHaveLength(5);
  expect(rows.every((e) => /^.{14}7/.test(e.id) && !('series' in e))).toBe(true);
  async function update(index: number, scope: string, changes: object) {
    const event = (await recurringRows(w))[index]!;
    return w.service().mutateEvent(w.owner, event.sourceId, event.id, {
      kind: 'update',
      commandKey: 'edit-' + index,
      expectedRevisionAt: event.revisionAt,
      scope,
      changes
    });
  }
  await update(1, 'one', { time: localTime('2026-11-09', '11') });
  await update(2, 'following', { time: localTime('2026-11-16', '09') });
  w.time('2026-11-28T02:00:00.000Z');
  await update(0, 'series', { title: 'Weekly team review' });
  await w.reopen();
  const reloaded = await recurringRows(w);
  expect(reloaded.map((e) => e.id)).toEqual(rows.map((e) => e.id));
  expect(reloaded.map((e) => [e.title, e.startsAt])).toEqual([
    ['Weekly team review', '2026-11-02T02:00:00.000Z'],
    ['Weekly team review', '2026-11-09T03:00:00.000Z'],
    ['Weekly team review', '2026-11-16T01:00:00.000Z'],
    ['Weekly team review', '2026-11-23T01:00:00.000Z'],
    ['Weekly team review', '2026-11-30T01:00:00.000Z']
  ]);
});

it.each([
  ['one', ['scheduled', 'cancelled', 'scheduled', 'scheduled', 'scheduled']],
  ['following', ['scheduled', 'cancelled', 'cancelled', 'cancelled', 'cancelled']],
  ['series', ['cancelled', 'cancelled', 'cancelled', 'cancelled', 'cancelled']]
])('cancels only the requested %s range and does not regenerate it', async (scope, statuses) => {
  const w = await world();
  await w.service().createPersonalEvent(w.owner, 'weekly-cancel', monday);
  const rows = await recurringRows(w);
  const event = rows[1]!;
  const mutation = {
    kind: 'delete',
    commandKey: 'cancel',
    expectedRevisionAt: event.revisionAt,
    scope
  };
  const cancelled = await w.service().mutateEvent(w.owner, event.sourceId, event.id, mutation);
  await w.reopen();
  expect(await w.service().mutateEvent(w.owner, event.sourceId, event.id, mutation)).toEqual(
    cancelled
  );
  expect((await recurringRows(w)).map((e) => e.status)).toEqual(statuses);
  expect((await recurringRows(w)).map((e) => e.id)).toEqual(rows.map((e) => e.id));
});

it('requires confirmation to discard an inapplicable exception and preserves a matching cancellation', async () => {
  const w = await world();
  await w.service().createPersonalEvent(w.owner, 'daily-exceptions', {
    ...monday,
    repeat: { frequency: 'daily', until: '2026-11-16' }
  });
  const rows = await recurringRows(w);
  const mondayNext = rows[7]!;
  await w.service().mutateEvent(w.owner, mondayNext.sourceId, mondayNext.id, {
    kind: 'delete',
    commandKey: 'cancel-monday',
    expectedRevisionAt: mondayNext.revisionAt,
    scope: 'one'
  });
  const tuesday = (await recurringRows(w))[1]!;
  const time = localTime('2026-11-03', '11');
  await w.service().mutateEvent(w.owner, tuesday.sourceId, tuesday.id, {
    kind: 'update',
    commandKey: 'move-tuesday',
    expectedRevisionAt: tuesday.revisionAt,
    scope: 'one',
    changes: { time }
  });
  const [first] = await recurringRows(w);
  const mutation = {
    kind: 'update',
    commandKey: 'switch-cadence',
    expectedRevisionAt: first!.revisionAt,
    scope: 'series',
    changes: { repeat: weeklyRule }
  };
  await expect(
    w.service().mutateEvent(w.owner, first!.sourceId, first!.id, { ...mutation, scope: 'one' })
  ).rejects.toMatchObject({ statusCode: 400 });
  await expect(
    w.service().mutateEvent(w.owner, first!.sourceId, first!.id, mutation)
  ).rejects.toMatchObject({
    statusCode: 409,
    code: 'agenda_series_exception_loss',
    agendaExceptionCount: 1
  });
  expect((await recurringRows(w)).find((e) => e.id === tuesday.id)?.status).toBe('scheduled');
  await w
    .service()
    .mutateEvent(w.owner, first!.sourceId, first!.id, { ...mutation, confirmExceptionLoss: true });
  await w.reopen();
  const after = await recurringRows(w);
  expect(after.find((e) => e.id === tuesday.id)?.status).toBe('cancelled');
  expect(after.find((e) => e.id === mondayNext.id)?.status).toBe('cancelled');
  expect(
    after.filter((e) => e.status === 'scheduled').map((e) => e.recurrence!.occurrenceDate)
  ).toEqual(['2026-11-02', '2026-11-16', '2026-11-23', '2026-11-30']);
});

it('keeps weekly reminders independent after acknowledgement and skips cancelled slots', async () => {
  const w = await world();
  const first = await w.service().createPersonalEvent(w.owner, 'weekly-reminder', monday);
  const [, , third] = await recurringRows(w);
  await w.service().mutateEvent(w.owner, third!.sourceId, third!.id, {
    kind: 'delete',
    commandKey: 'cancel-third',
    expectedRevisionAt: third!.revisionAt,
    scope: 'one'
  });
  const send = async (batch: import('@keeco/contracts').AgendaReminderBatch) => {
    notices.push(batch.reminders.map(({ eventId, announce }) => ({ eventId, announce })));
    return { supported: true, shown: batch.reminders, failed: [] };
  };
  const notices: { eventId: string; announce: boolean }[][] = [];
  w.time('2026-11-02T01:55:00.000Z');
  await w.service().syncReminders(w.owner, send);
  await w.reopen();
  await w.service().syncReminders(w.owner, send);
  w.time('2026-11-09T01:55:00.000Z');
  const second = (await recurringRows(w))[1]!;
  await w.service().syncReminders(w.owner, send);
  w.time('2026-11-16T01:55:00.000Z');
  await w.service().syncReminders(w.owner, send);
  expect(notices).toEqual([
    [{ eventId: first.id, announce: true }],
    [{ eventId: first.id, announce: false }],
    [{ eventId: second.id, announce: true }],
    []
  ]);
});

it('advances monthly wall time from the original day through short months and DST', async () => {
  const w = await world();
  await w.service().createPersonalEvent(w.owner, 'monthly-review', {
    title: 'Month end review',
    startsAt: '2027-01-31T10:00:00-05:00',
    endsAt: '2027-01-31T10:30:00-05:00',
    timeZone: 'America/New_York',
    repeat: { frequency: 'monthly', until: '2027-04-29' }
  });
  const { events } = await w
    .service()
    .snapshot(w.owner, undefined, { from: '2027-01-01', until: '2027-05-02' });
  expect(events.map((e) => e.startsAt)).toEqual([
    '2027-01-31T15:00:00.000Z',
    '2027-02-28T15:00:00.000Z',
    '2027-03-31T14:00:00.000Z'
  ]);
});

it('does not recreate an unmaterialized suffix after cancelling an indefinitely repeating series', async () => {
  const w = await world();
  await w.service().createPersonalEvent(w.owner, 'infinite-series', {
    ...monday,
    repeat: { frequency: 'weekly', until: null }
  });
  const second = (await w.service().snapshot(w.owner)).events[1]!;
  await w.service().mutateEvent(w.owner, second.sourceId, second.id, {
    kind: 'delete',
    scope: 'following',
    commandKey: 'end-series',
    expectedRevisionAt: second.revisionAt
  });
  await w.reopen();
  const { events } = await w
    .service()
    .snapshot(w.owner, undefined, { from: '2027-01-01', until: '2027-02-01' });
  expect(
    events.filter((event) => event.status === 'scheduled').map((event) => event.startsAt)
  ).toEqual(['2026-11-02T02:00:00.000Z']);
});

it('can switch the cadence of just the selected suffix', async () => {
  const w = await world();
  await w.service().createPersonalEvent(w.owner, 'cadence-suffix', monday);
  const rows = await recurringRows(w);
  const second = rows[1]!;
  await w.service().mutateEvent(w.owner, second.sourceId, second.id, {
    kind: 'update',
    commandKey: 'cadence-daily',
    expectedRevisionAt: second.revisionAt,
    scope: 'following',
    changes: { repeat: { frequency: 'daily', until: '2026-11-11' } }
  });
  await w.reopen();
  const after = (await recurringRows(w)).filter((e) => e.status === 'scheduled');
  expect(after.map((e) => [e.recurrence!.occurrenceDate, e.recurrence!.rule?.frequency])).toEqual([
    ['2026-11-02', 'weekly'],
    ['2026-11-09', 'daily'],
    ['2026-11-10', 'daily'],
    ['2026-11-11', 'daily']
  ]);
  expect(after.slice(0, 2).map((e) => e.id)).toEqual(rows.slice(0, 2).map((e) => e.id));
});
