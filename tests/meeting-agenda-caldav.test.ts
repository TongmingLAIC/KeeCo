import { ensureTestLocalOwner } from './helpers/local-owner.js';
import { afterEach, expect, it } from 'vitest';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { newEntityId } from '@keeco/ids';
import { SqliteDatabase } from '@keeco/storage/local';
import { SecretsBox, generateMasterKey } from '@keeco/secrets';
import { ConnectionsService } from '@keeco/connections';
import {
  createCaldavApi,
  createCaldavAuth,
  createCaldavConnector,
  caldavProviders,
  type CaldavProvider
} from '@keeco/plugins/tencent-meeting';
import { createAgendaService } from '@keeco/plugins/agenda';
import { parseCaldavEvents } from '../packages/plugins/src/modules/tencent-meeting/caldav-events.js';
import { caldavFixture } from './fixtures/agenda-caldav.js';
import { openSqliteAgendaStore, openSqliteCredentialStore } from './helpers/local-stores.js';

const clean: (() => Promise<unknown>)[] = [];
afterEach(async () => {
  for (const action of clean.splice(0).reverse()) await action();
});
async function world(provider: CaldavProvider = 'tencent-meeting') {
  const directory = await mkdtemp(join(tmpdir(), 'keeco-caldav-'));
  clean.push(() => rm(directory, { recursive: true, force: true }));
  const db = await SqliteDatabase.open(join(directory, 'calendar.sqlite'));
  clean.push(() => db.close());
  const store = await openSqliteCredentialStore(
    db,
    new SecretsBox({ masterKey: generateMasterKey() })
  );
  const actor = await ensureTestLocalOwner(db);
  let current = actor.ownerId;
  const fixture = caldavFixture(
    caldavProviders[provider].origin,
    `${caldavProviders[provider].label}例会`
  );
  const api = createCaldavApi(provider, fixture.fetcher);
  const connections = new ConnectionsService({
    store,
    adapters: [createCaldavConnector(provider, api, () => new Date('2026-10-22T04:00:00Z'))],
    resolveOwnerId: async () => current
  });
  clean.push(async () => connections.close());
  const auth = createCaldavAuth(
    { store, connections, actor: async () => ({ ...actor, ownerId: current }) },
    provider
  );
  const agendaStore = await openSqliteAgendaStore(db);
  const agenda = createAgendaService({
    store: agendaStore,
    tencentMeeting: auth,
    now: () => new Date('2026-10-22T04:00:00Z'),
    validateAccount: async (id) => {
      if (id !== current) throw new Error('changed');
    }
  });
  const connect = () =>
    auth.connect(actor.ownerId, { username: 'calendar-user', password: fixture.state.password });
  async function sync() {
    const { connectionId } = await connect();
    const source = await agenda.connectProviderCalendar(
      actor.ownerId,
      provider,
      connectionId,
      fixture.calendarId
    );
    await agenda.syncCalendar(actor.ownerId, source.id);
    return { connectionId, source };
  }
  return {
    ...fixture,
    actor,
    auth,
    api,
    store,
    db,
    connect,
    sync,
    agenda,
    agendaStore,
    connections,
    changeAccount: () => {
      current = newEntityId();
    }
  };
}
it.each(['tencent-meeting'] as const)(
  'connects %s with encrypted credentials and stable recurring instances in the existing agenda',
  async (provider) => {
    const w = await world(provider),
      { source, connectionId } = await w.sync();
    const snapshot = await w.agenda.snapshot(w.actor.ownerId);
    expect(snapshot.events).toHaveLength(3);
    expect(snapshot.events.filter((event) => !event.allDay)).toHaveLength(2);
    expect(new Set(snapshot.events.map((event) => event.id)).size).toBe(3);
    expect(snapshot.events.find((event) => event.allDay)?.calendarDates).toEqual({
      start: '2026-10-23',
      end: '2026-10-24'
    });
    expect(snapshot.events.find((event) => !event.allDay)?.joinUrl).toBe(
      'https://meeting.tencent.com/s/isolatedCalDAV'
    );
    const initial = snapshot.events.find((event) => !event.allDay)!;
    const sessionId = newEntityId();
    await w.agendaStore.saveEvent(w.actor.ownerId, {
      ...initial,
      meetingBinding: { sessionId, state: 'ready' }
    });
    w.state.moved = true;
    await w.agenda.syncCalendar(w.actor.ownerId, source.id);
    const moved = (await w.agenda.snapshot(w.actor.ownerId)).events.find(
      (event) => event.id === initial.id
    )!;
    expect(moved.startsAt).not.toBe(initial.startsAt);
    expect(moved.meetingBinding?.sessionId).toBe(sessionId);
    w.state.cancelled = true;
    await w.agenda.syncCalendar(w.actor.ownerId, source.id);
    const cancelled = (await w.agenda.snapshot(w.actor.ownerId)).events.find(
      (event) => event.id === initial.id
    )!;
    expect(cancelled.status).toBe('cancelled');
    expect(cancelled.meetingBinding?.sessionId).toBe(sessionId);
    expect(await w.agenda.due(w.actor.ownerId)).toEqual([]);
    expect(JSON.stringify(await w.auth.status(w.actor.ownerId))).not.toContain(w.state.password);
    const rows = await w.db.query('SELECT * FROM credential_records', []);
    expect(JSON.stringify(rows)).not.toContain(w.state.password);
    expect(w.state.calls.every((call) => ['PROPFIND', 'REPORT'].includes(call.method))).toBe(true);
    expect((await w.auth.status(w.actor.ownerId)).connections[0]?.id).toBe(connectionId);
  }
);
it('renews the same verified principal in place, serializes retries and rejects a different principal', async () => {
  const w = await world();
  const results = await Promise.all([w.connect(), w.connect()]);
  expect(results[0]).toEqual(results[1]);
  expect((await w.auth.status(w.actor.ownerId)).connections).toHaveLength(1);
  w.state.password = 'replacement-calendar-password';
  expect(await w.connect()).toEqual(results[0]);
  w.state.principal = '/principals/another/';
  await expect(w.connect()).rejects.toThrow();
  expect((await w.auth.status(w.actor.ownerId)).connections[0]?.id).toBe(results[0]!.connectionId);
});
it.each(['report', 'partial', 'duplicate', 'unexpanded'])(
  'preserves the old snapshot when %s fails',
  async (failure) => {
    const w = await world(),
      { source } = await w.sync();
    const before = (await w.agenda.snapshot(w.actor.ownerId)).events;
    w.state.failure = failure;
    await expect(w.agenda.syncCalendar(w.actor.ownerId, source.id)).rejects.toThrow();
    expect((await w.agenda.snapshot(w.actor.ownerId)).events).toEqual(before);
  }
);
it.each(['redirect', 'dtd', 'namespace'])(
  'rejects %s before installing a connection and never exposes upstream content',
  async (failure) => {
    const w = await world();
    w.state.failure = failure;
    await expect(w.connect()).rejects.toThrow('腾讯会议日历读取失败');
    expect(w.state.calls).toHaveLength(1);
    expect((await w.auth.status(w.actor.ownerId)).connections).toEqual([]);
  }
);
it('marks a proven password rejection expired, preserves transient failures and stops revoked or cross-account reads', async () => {
  const w = await world(),
    { connectionId, source } = await w.sync();
  w.state.failure = 'transient';
  await expect(w.auth.calendars(w.actor.ownerId, connectionId)).rejects.toThrow();
  expect((await w.auth.status(w.actor.ownerId)).connections[0]?.status).toBe('active');
  w.state.failure = 'unauthorized';
  await expect(w.auth.calendars(w.actor.ownerId, connectionId)).rejects.toThrow();
  expect((await w.auth.status(w.actor.ownerId)).connections[0]?.status).toBe('expired');
  expect(await w.agenda.due(w.actor.ownerId)).toEqual([]);
  w.state.failure = '';
  expect((await w.connect()).connectionId).toBe(connectionId);
  await w.agenda.syncCalendar(w.actor.ownerId, source.id);
  await w.auth.disconnect(w.actor.ownerId, connectionId);
  const count = w.state.calls.length;
  await expect(w.auth.calendars(w.actor.ownerId, connectionId)).rejects.toThrow();
  expect(w.state.calls).toHaveLength(count);
  w.changeAccount();
  await expect(w.auth.status(w.actor.ownerId)).rejects.toThrow();
});
it('does not infer cancellation from a missing CalDAV resource and restores the same entity', async () => {
  const w = await world(),
    { source } = await w.sync();
  const before = (await w.agenda.snapshot(w.actor.ownerId)).events;
  w.state.failure = 'empty';
  await w.agenda.syncCalendar(w.actor.ownerId, source.id);
  expect(
    (await w.agenda.snapshot(w.actor.ownerId)).events.every(
      (event) => event.calendarMissing && event.status === 'scheduled'
    )
  ).toBe(true);
  w.state.failure = '';
  await w.agenda.syncCalendar(w.actor.ownerId, source.id);
  expect((await w.agenda.snapshot(w.actor.ownerId)).events.map((event) => event.id).sort()).toEqual(
    before.map((event) => event.id).sort()
  );
});
it('rejects arbitrary calendar URLs before sending credentials', async () => {
  const w = await world(),
    { connectionId } = await w.connect();
  const before = w.state.calls.length;
  await expect(
    w.auth.read(
      w.actor.ownerId,
      connectionId,
      'https://evil.invalid/calendar/',
      '2026-10-22T00:00:00Z',
      '2026-10-23T00:00:00Z'
    )
  ).rejects.toThrow();
  expect(w.state.calls).toHaveLength(before);
});

it('revalidates access before following discovery redirects or making another provider request', async () => {
  const w = await world();
  await expect(
    w.api.calendars(
      { username: 'calendar-user', password: w.state.password },
      undefined,
      undefined,
      async () => {
        if (w.state.calls.length) throw new Error('authority revoked');
      }
    )
  ).rejects.toThrow();
  expect(w.state.calls.map((call) => call.path)).toEqual(['/.well-known/caldav']);
});
it('rejects floating times and residual recurrence rules instead of inventing meeting times', () => {
  const source = (extra: string) =>
    `BEGIN:VCALENDAR\r\nVERSION:2.0\r\nBEGIN:VEVENT\r\nUID:uid\r\n${extra}\r\nEND:VEVENT\r\nEND:VCALENDAR\r\n`;
  expect(() =>
    parseCaldavEvents(
      [source('DTSTART:20261022T120000\r\nDTEND:20261022T130000')],
      '2026-10-22T00:00:00Z'
    )
  ).toThrow('明确时区');
  expect(() =>
    parseCaldavEvents(
      [source('RRULE:FREQ=DAILY\r\nDTSTART:20261022T120000Z\r\nDURATION:PT1H')],
      '2026-10-22T00:00:00Z'
    )
  ).toThrow('展开');
});

it('enforces case-insensitive BEGIN/END nesting bounds and rejects malformed DURATION on all-day events', () => {
  const nestedLowercase = [
    'begin:vcalendar',
    'version:2.0',
    'begin:vevent',
    'uid:nested-uid',
    'dtstart:20261022T120000Z',
    'dtend:20261022T130000Z',
    ...Array.from({ length: 8 }, (_, i) => `begin:x-level-${i}`),
    ...Array.from({ length: 8 }, (_, i) => `end:x-level-${7 - i}`),
    'end:vevent',
    'end:vcalendar'
  ].join('\r\n');
  expect(() => parseCaldavEvents([nestedLowercase], '2026-10-22T00:00:00Z')).toThrow(
    '日历内容无效'
  );

  const invalidAllDayDuration = [
    'BEGIN:VCALENDAR',
    'VERSION:2.0',
    'BEGIN:VEVENT',
    'UID:bad-dur',
    'DTSTART;VALUE=DATE:20261022',
    'DURATION;VALUE=TEXT:not-a-duration',
    'END:VEVENT',
    'END:VCALENDAR'
  ].join('\r\n');
  expect(() => parseCaldavEvents([invalidAllDayDuration], '2026-10-22T00:00:00Z')).toThrow(
    '日程缺少有效结束时间'
  );

  const conflictingEmptyDuration = [
    'BEGIN:VCALENDAR',
    'VERSION:2.0',
    'BEGIN:VEVENT',
    'UID:conflict-dur',
    'DTSTART:20261022T120000Z',
    'DTEND:20261022T130000Z',
    'DURATION:',
    'END:VEVENT',
    'END:VCALENDAR'
  ].join('\r\n');
  expect(() => parseCaldavEvents([conflictingEmptyDuration], '2026-10-22T00:00:00Z')).toThrow(
    '日程结束时间冲突'
  );
});
