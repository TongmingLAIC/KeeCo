import { ensureTestLocalOwner } from './helpers/local-owner.js';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import Fastify from 'fastify';
import { afterEach, expect, it, vi } from 'vitest';
import { Context } from '@keeco/cordis';
import { executionValueDigest } from '@keeco/agent-runtime';
import type { AgendaEvent, ReadBack, ResultCoverage } from '@keeco/contracts';
import { newEntityId } from '@keeco/ids';
import { SqliteDatabase } from '@keeco/storage/local';
import {
  startAgendaReminderPump,
  type AgendaMeetingPort,
  extractMeetingLinks,
  meetingJoinUrl
} from '@keeco/plugins/agenda';
import { agendaTools, createMeetingAgendaPlugin } from '@keeco/plugins/agenda';
import { expectDeclared } from './helpers/declared-output.js';
import { readObservation } from '../packages/execution-plane/src/harness/tools.js';
import { mountMeetingAgenda } from '../apps/api/src/meeting-agenda.js';
import {
  groupAgendaOccurrences,
  linkedAgendaOverlaps
} from '../packages/plugins/src/modules/meeting-agenda/occurrences.js';
import type { PreparedAgendaChange } from '../packages/plugins/src/modules/meeting-agenda/preparation.js';
import { openSqliteAgendaStore } from './helpers/local-stores.js';

const cleanup: (() => Promise<unknown>)[] = [];
afterEach(async () => {
  for (const close of cleanup.splice(0).reverse()) await close();
});
async function world(meeting?: AgendaMeetingPort, admitted = false) {
  const dir = await mkdtemp(join(tmpdir(), 'keeco-agenda-'));
  cleanup.push(() => rm(dir, { recursive: true, force: true }));
  const db = await SqliteDatabase.open(join(dir, 'test.sqlite'));
  cleanup.push(() => db.close());
  const owner = (await ensureTestLocalOwner(db)).ownerId;
  const accounts = [owner, newEntityId()];
  let time = '2026-10-22T04:00:00.000Z';
  const ctx = new Context();
  const fiber = ctx.plugin(
    createMeetingAgendaPlugin({
      store: await openSqliteAgendaStore(db),
      validateAccount: async (id) => {
        if (!accounts.includes(id)) throw Object.assign(new Error('denied'), { statusCode: 403 });
      },
      ...(meeting ? { meeting } : {}),
      ...(admitted ? { admission: (_invocation, _operation, _args, action) => action() } : {}),
      now: () => new Date(time)
    })
  );
  await fiber;
  cleanup.push(() => fiber.dispose());
  const service = ctx.meetingAgenda;
  const host = { kind: 'background', principal: { kind: 'local-owner', ownerId: owner } } as never;
  const source = await (admitted ? service.forInvocation(host) : service).createSource(owner, {
    provider: 'feishu',
    label: '我的日历'
  });
  let current: string | undefined = owner;
  const app = Fastify();
  mountMeetingAgenda(
    app,
    () => ctx.meetingAgenda,
    () => current
  );
  cleanup.push(() => app.close());
  return {
    owner,
    other: accounts[1]!,
    service,
    host,
    source,
    db,
    time: (value: string) => {
      time = value;
    },
    actor: (value: string | undefined) => {
      current = value;
    },
    app,
    unload: () => fiber.dispose(),
    post: (body: unknown, origin = 'http://localhost') =>
      app.inject({
        method: 'POST',
        url: '/api/v1/meeting-agenda',
        headers: { origin },
        payload: body as object
      })
  };
}
const observation = (change: object = {}) => ({
  externalId: 'external-instance/2026-10-22',
  title: '项目例会',
  startsAt: '2026-10-22T12:03:00+08:00',
  endsAt: '2026-10-22T13:00:00+08:00',
  text: '加入 https://vc.feishu.cn/j/abc',
  revisionAt: '2026-10-22T03:59:00Z',
  ...change
});

it('returns an empty agenda link for ordinary sessions without hiding account or linked-session denial', async () => {
  let denied = false;
  const w = await world({
    ensureProject: async () => newEntityId(),
    assertProject: async () => {},
    ensureSession: async () => {},
    assertSession: async () => {
      if (denied) throw Object.assign(new Error('session denied'), { statusCode: 403 });
    }
  });
  const absent = await w.app.inject({ url: `/api/v1/meeting-agenda/sessions/${newEntityId()}` });
  expect(absent.statusCode).toBe(200);
  expect(absent.json()).toEqual({ event: null, nativeLaunch: false });
  const event = await w.service.ingest(w.owner, w.source.id, observation(), 'manual');
  const linked = await w.service.prepareMeeting(w.owner, event.id);
  denied = true;
  await expect(w.service.sessionMeeting(w.owner, linked.sessionId)).rejects.toMatchObject({
    statusCode: 403
  });
  w.actor(newEntityId());
  expect(
    (await w.app.inject({ url: `/api/v1/meeting-agenda/sessions/${newEntityId()}` })).statusCode
  ).toBe(403);
});

it('opens an owned agenda directly through the host without creating a meeting session and rechecks revocation', async () => {
  const meeting: AgendaMeetingPort = {
    ensureProject: async () => newEntityId(),
    assertProject: async () => {},
    ensureSession: vi.fn(async () => {}),
    assertSession: async () => {},
    openExternal: vi.fn(async () => ({ requested: true as const, target: 'client' as const }))
  };
  const w = await world(meeting);
  const event = await w.service.ingest(w.owner, w.source.id, observation(), 'manual');
  const result = await w.post({ action: 'open-meeting', eventId: event.id });
  expect(result.statusCode).toBe(200);
  expect(result.json().launch).toEqual({ requested: true, target: 'client' });
  expect(meeting.ensureSession).not.toHaveBeenCalled();
  expect((await w.service.snapshot(w.owner)).events[0]!.meetingBinding).toBeUndefined();
  expect(
    (await w.post({ action: 'open-meeting', eventId: event.id, url: 'file:///tmp/unsafe' }))
      .statusCode
  ).toBe(400);
  await expect(w.service.openMeeting(w.other, event.id)).rejects.toMatchObject({ statusCode: 404 });
  await w.service.setEnabled(w.owner, w.source.id, false);
  await expect(w.service.openMeeting(w.owner, event.id)).rejects.toMatchObject({ statusCode: 409 });
  expect(meeting.openExternal).toHaveBeenCalledOnce();
});

it('routes exact cross-source observations to one shared meeting without merging their identities or cancellations', async () => {
  const projectId = newEntityId();
  const meeting: AgendaMeetingPort = {
    ensureProject: async () => projectId,
    assertProject: async () => {},
    ensureSession: vi.fn(async () => {}),
    assertSession: async () => {}
  };
  const w = await world(meeting);
  const second = await w.service.createSource(w.owner, {
    provider: 'tencent-meeting',
    label: '腾讯会议'
  });
  const first = await w.service.ingest(w.owner, w.source.id, observation(), 'manual');
  const peer = await w.service.ingest(w.owner, second.id, observation(), 'manual');
  const results = await Promise.all(
    [first, peer, peer].map((event) => w.service.prepareMeeting(w.owner, event.id))
  );
  expect(new Set(results.map((result) => result.sessionId)).size).toBe(1);
  expect(meeting.ensureSession).toHaveBeenCalledOnce();
  const snapshot = await w.service.snapshot(w.owner);
  expect(snapshot.events).toHaveLength(2);
  expect(snapshot.events.filter((event) => event.meetingBinding)).toHaveLength(1);
  expect((await w.service.sessionMeeting(w.owner, results[0]!.sessionId)).event?.id).toBe(first.id);
  await w.service.ingest(
    w.owner,
    w.source.id,
    observation({ status: 'cancelled', revisionAt: '2026-10-22T04:00:00Z' }),
    'manual'
  );
  expect(
    (await w.service.snapshot(w.owner)).events.find((event) => event.id === peer.id)?.status
  ).toBe('scheduled');
  await expect(w.service.prepareMeeting(w.owner, first.id)).rejects.toThrow('取消');
  const independent = await w.service.prepareMeeting(w.owner, peer.id);
  expect(independent.sessionId).not.toBe(results[0]!.sessionId);
  expect((await w.service.sessionMeeting(w.owner, results[0]!.sessionId)).event?.status).toBe(
    'cancelled'
  );
  expect((await w.service.snapshot(w.other)).events).toEqual([]);
});

it('deduplicates reminder receipts and snoozes across matching sources, including a newly discovered copy', async () => {
  const w = await world({
    ensureProject: async () => newEntityId(),
    assertProject: async () => {},
    ensureSession: async () => {},
    assertSession: async () => {}
  });
  const first = await w.service.ingest(w.owner, w.source.id, observation(), 'manual');
  const sync = vi.fn(async (batch: import('@keeco/contracts').AgendaReminderBatch) => ({
    supported: true,
    shown: batch.reminders
      .filter((item) => item.announce)
      .map(({ eventId, revision }) => ({ eventId, revision })),
    failed: []
  }));
  await w.service.syncReminders(w.owner, sync);
  const second = await w.service.createSource(w.owner, {
    provider: 'tencent-meeting',
    label: '同步日历'
  });
  const peer = await w.service.ingest(w.owner, second.id, observation(), 'manual');
  expect(await w.service.due(w.owner)).toHaveLength(1);
  await w.service.syncReminders(w.owner, sync);
  expect(sync.mock.calls.at(-1)![0].reminders).toMatchObject([
    { eventId: first.id, announce: false }
  ]);
  const events = (await w.service.snapshot(w.owner)).events;
  expect(events[1]!.nativeReminderKey).toBe(events[0]!.nativeReminderKey);
  await w.service.setEnabled(w.owner, w.source.id, false);
  await w.service.syncReminders(w.owner, sync);
  expect(sync.mock.calls.at(-1)![0].reminders).toMatchObject([
    { eventId: peer.id, announce: false }
  ]);
  await w.service.setEnabled(w.owner, w.source.id, true);
  await w.service.dismiss(w.owner, peer.id, '2026-10-22T04:10:00Z');
  expect(
    (await w.service.snapshot(w.owner)).events.every(
      (event) => event.dismissedUntil === '2026-10-22T04:10:00.000Z'
    )
  ).toBe(true);
  const third = await w.service.createSource(w.owner, { provider: 'feishu', label: '晚到的日历' });
  await w.service.ingest(w.owner, third.id, observation(), 'manual');
  expect(await w.service.due(w.owner)).toEqual([]);
  w.time('2026-10-22T04:10:01Z');
  await w.service.syncReminders(w.owner, sync);
  expect(sync.mock.calls.at(-1)![0].reminders).toHaveLength(1);
  expect(sync.mock.calls.at(-1)![0].reminders[0]!.announce).toBe(true);
});

it('keeps conflicting occurrences, unavailable sources and distinct existing histories visible', async () => {
  const w = await world();
  const second = await w.service.createSource(w.owner, {
    provider: 'tencent-meeting',
    label: '腾讯会议'
  });
  const first = await w.service.ingest(w.owner, w.source.id, observation(), 'manual');
  const peer = { ...first, id: newEntityId(), sourceId: second.id };
  const sources = [w.source, second];
  expect(groupAgendaOccurrences([first, peer], sources)).toHaveLength(1);
  for (const change of [
    { startsAt: null },
    { endsAt: null },
    { allDay: true },
    { title: '另一场会议' },
    { startsAt: '2026-10-23T04:03:00Z', endsAt: '2026-10-23T05:00:00Z' },
    { endsAt: '2026-10-22T05:01:00Z' },
    { joinUrl: first.joinUrl + '?password=different' },
    { calendarMissing: true },
    { status: 'cancelled' as const },
    { sourceId: first.sourceId }
  ])
    expect(groupAgendaOccurrences([first, { ...peer, ...change }], sources)).toHaveLength(2);
  expect(
    groupAgendaOccurrences([first, peer], [w.source, { ...second, connection: 'error' }])
  ).toHaveLength(2);
  expect(
    groupAgendaOccurrences(
      [
        { ...first, meetingBinding: { sessionId: newEntityId(), state: 'ready' } },
        { ...peer, meetingBinding: { sessionId: newEntityId(), state: 'ready' } }
      ],
      sources
    )
  ).toHaveLength(2);
});

it('extracts meeting links without allowing arbitrary sites, schemes, credentials or deceptive hosts', () => {
  expect(
    extractMeetingLinks(
      '会议：https://meeting.tencent.com/s/Abc）。再次 https://meeting.tencent.com/s/Abc'
    )
  ).toEqual(['https://meeting.tencent.com/s/Abc']);
  expect(meetingJoinUrl('https://teams.microsoft.com/meet/1234567890123?p=isolated')).toBeNull();
  for (const link of [
    'javascript:alert(1)',
    'file:///etc/passwd',
    'https://localhost/s/Abc',
    'https://meeting.tencent.com.evil.test/s/abc',
    'https://meeting.tencent.com@evil.test/s/abc',
    'https://x@meeting.tencent.com/s/abc',
    'http://meet.google.com/abc-defg-hij',
    'https://meeting.tencent.com:8443/s/abc',
    'https://meeting.tencent.com/account',
    'https://teams.microsoft.com/meet/123/extra',
    'https://teams.microsoft.com/meet/not-a-meeting',
    'https://teams.microsoft.com.evil.test/meet/123',
    'https://vc.feishu.cn/j/abc#evil'
  ])
    expect(meetingJoinUrl(link)).toBeNull();
});
it('allocates UUID v7 once for concurrent replay and keeps different occurrences distinct', async () => {
  const w = await world();
  const events = await Promise.all(
    Array.from({ length: 8 }, () => w.service.ingest(w.owner, w.source.id, observation(), 'manual'))
  );
  expect(new Set(events.map((event) => event.id)).size).toBe(1);
  expect(events[0]!.id).toMatch(
    /^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/
  );
  const next = await w.service.ingest(
    w.owner,
    w.source.id,
    observation({
      externalId: 'next-instance',
      startsAt: '2026-10-23T04:03:00Z',
      endsAt: '2026-10-23T05:00:00Z'
    }),
    'manual'
  );
  expect(next.id).not.toBe(events[0]!.id);
  expect((await w.service.due(w.owner)).map((event) => event.id)).toEqual([events[0]!.id]);
  const reopened = await openSqliteAgendaStore(w.db);
  expect((await reopened.events(w.owner)).length).toBe(2);
});
it('preserves newer cancellations against stale notifications and replays', async () => {
  const w = await world();
  const original = await w.service.ingest(w.owner, w.source.id, observation(), 'manual');
  await w.service.ingest(
    w.owner,
    w.source.id,
    observation({ status: 'cancelled', revisionAt: '2026-10-22T04:00:00Z' }),
    'manual'
  );
  expect((await w.service.ingest(w.owner, w.source.id, observation(), 'manual')).status).toBe(
    'cancelled'
  );
  expect(await w.service.due(w.owner)).toEqual([]);
  await expect(w.service.join(w.owner, original.id)).rejects.toMatchObject({ statusCode: 409 });
});
it('reminders honor snooze, reschedule, account isolation and immediate source disable', async () => {
  const w = await world();
  const original = await w.service.ingest(w.owner, w.source.id, observation(), 'manual');
  await w.service.dismiss(w.owner, original.id, '2026-10-22T04:10:00Z');
  expect(await w.service.due(w.owner)).toEqual([]);
  expect((await w.service.snapshot(w.other)).events).toEqual([]);
  await expect(w.service.join(w.other, original.id)).rejects.toMatchObject({ statusCode: 404 });
  await expect(
    w.service.ingest(w.other, w.source.id, observation(), 'manual')
  ).rejects.toMatchObject({ statusCode: 404 });
  await w.service.ingest(
    w.owner,
    w.source.id,
    observation({ startsAt: '2026-10-22T04:04:00Z', revisionAt: '2026-10-22T04:00:00Z' }),
    'manual'
  );
  expect((await w.service.due(w.owner)).length).toBe(1);
  await w.service.setEnabled(w.owner, w.source.id, false);
  expect(await w.service.due(w.owner)).toEqual([]);
  await expect(w.service.join(w.owner, original.id)).rejects.toMatchObject({ statusCode: 409 });
  await expect(
    w.service.ingest(w.owner, w.source.id, observation(), 'manual')
  ).rejects.toMatchObject({ statusCode: 409 });
});
it('does not invent unknown meeting times or silently select among competing links', async () => {
  const w = await world();
  const event = await w.service.ingest(
    w.owner,
    w.source.id,
    observation({
      startsAt: null,
      endsAt: null,
      text: 'https://meeting.tencent.com/s/one https://meeting.tencent.com/s/two'
    }),
    'manual'
  );
  expect(event.startsAt).toBeNull();
  expect(event.joinUrl).toBeNull();
  expect(await w.service.due(w.owner)).toEqual([]);
  await expect(
    w.service.ingest(
      w.owner,
      w.source.id,
      observation({ startsAt: '2026-10-22T12:03:00' }),
      'manual'
    )
  ).rejects.toMatchObject({ statusCode: 400 });
  await expect(
    w.service.ingest(w.owner, w.source.id, observation({ joinUrl: 'https://evil.test' }), 'manual')
  ).rejects.toMatchObject({ statusCode: 400 });
});
it('requires connected native evidence, expires untimed notifications and refuses forged HTTP authority', async () => {
  const w = await world();
  await expect(
    w.service.ingest(w.owner, w.source.id, observation(), 'notification')
  ).rejects.toMatchObject({ statusCode: 409 });
  const source = await w.service.createSource(
    w.owner,
    { provider: 'feishu', label: '通知采集器' },
    'connected'
  );
  await w.service.ingest(
    w.owner,
    source.id,
    observation({ startsAt: null, endsAt: null }),
    'notification'
  );
  expect((await w.service.due(w.owner)).length).toBe(1);
  w.time('2026-10-22T04:06:00Z');
  expect(await w.service.due(w.owner)).toEqual([]);
  const forged = await w.post({ action: 'import', sourceId: source.id, event: observation() });
  expect(forged.statusCode).toBe(409);
  expect(
    (
      await w.post({
        action: 'import',
        sourceId: w.source.id,
        event: observation(),
        evidence: 'notification'
      })
    ).statusCode
  ).toBe(400);
  expect(
    (
      await w.post(
        { action: 'set-enabled', sourceId: w.source.id, enabled: false },
        'https://evil.test'
      )
    ).statusCode
  ).toBe(403);
  w.actor(undefined);
  expect((await w.app.inject('/api/v1/meeting-agenda')).statusCode).toBe(401);
});
it('serves through the live Cordis binding and rejects old bindings after unload', async () => {
  const w = await world();
  const created = await w.post({ action: 'import', sourceId: w.source.id, event: observation() });
  expect(created.statusCode).toBe(200);
  expect(
    (await w.post({ action: 'join', eventId: created.json().event.id })).json().event.joinUrl
  ).toBe('https://vc.feishu.cn/j/abc');
  await w.unload();
  expect((await w.app.inject('/api/v1/meeting-agenda')).statusCode).toBe(503);
  await expect(w.service.snapshot(w.owner)).rejects.toMatchObject({ statusCode: 503 });
});

it('reserves the session before native creation and resumes without replacing its identity', async () => {
  const projectId = newEntityId();
  const meeting: AgendaMeetingPort = {
    ensureProject: vi.fn(async () => projectId),
    assertProject: vi.fn(async () => {}),
    ensureSession: vi
      .fn()
      .mockRejectedValueOnce(new Error('interrupted'))
      .mockResolvedValue(undefined),
    assertSession: vi.fn(async () => {}),
    openExternal: vi.fn(async () => {})
  };
  const w = await world(meeting);
  const event = await w.service.ingest(w.owner, w.source.id, observation(), 'manual');
  await expect(w.service.prepareMeeting(w.owner, event.id)).rejects.toThrow('interrupted');
  const reserved = (await w.service.snapshot(w.owner)).events[0]!.meetingBinding!;
  expect(reserved.state).toBe('reserved');
  const result = await w.service.prepareMeeting(w.owner, event.id);
  expect(result.sessionId).toBe(reserved.sessionId);
  expect(result.event.meetingBinding!.state).toBe('ready');
  expect(meeting.ensureSession).toHaveBeenNthCalledWith(2, w.owner, {
    id: reserved.sessionId,
    title: event.title,
    projectId
  });
  await expect(w.service.prepareMeeting(w.other, event.id)).rejects.toMatchObject({
    statusCode: 404
  });
  vi.mocked(meeting.openExternal!).mockRejectedValueOnce(new Error('host unavailable'));
  await expect(w.service.launchMeeting(w.owner, event.id, result.sessionId)).rejects.toMatchObject({
    statusCode: 503,
    code: 'agenda_meeting_launch_unconfirmed'
  });
  expect((await w.service.snapshot(w.owner)).events[0]!.launchRequestedAt).toBeUndefined();
  await w.service.launchMeeting(w.owner, event.id, result.sessionId);
  await w.service.setEnabled(w.owner, w.source.id, false);
  await expect(w.service.launchMeeting(w.owner, event.id, result.sessionId)).rejects.toMatchObject({
    statusCode: 409
  });
  expect(meeting.openExternal).toHaveBeenCalledTimes(2);
});

it('creates a native meeting session for an offline event without inventing a join link', async () => {
  const meeting: AgendaMeetingPort = {
    ensureProject: async () => newEntityId(),
    assertProject: async () => {},
    ensureSession: vi.fn(async () => {}),
    assertSession: async () => {},
    openExternal: vi.fn(async () => {})
  };
  const w = await world(meeting);
  const event = await w.service.ingest(w.owner, w.source.id, observation({ text: '' }), 'manual');
  const result = await w.service.prepareMeeting(w.owner, event.id);
  expect(result.event.joinUrl).toBeNull();
  expect(meeting.ensureSession).toHaveBeenCalledOnce();
  await expect(w.service.launchMeeting(w.owner, event.id, result.sessionId)).rejects.toMatchObject({
    statusCode: 409
  });
  expect(meeting.openExternal).not.toHaveBeenCalled();
});

it('creates invitations without a user-supplied entity or external ID and deduplicates retries', async () => {
  const w = await world();
  const request = {
    action: 'create-event',
    sourceId: w.source.id,
    commandKey: 'request-1',
    event: { title: '线下讨论' }
  };
  const responses = await Promise.all([w.post(request), w.post(request)]);
  for (const response of responses) expect(response.statusCode).toBe(200);
  expect(responses[0]!.json().event.id).toBe(responses[1]!.json().event.id);
  expect(responses[0]!.json().event.id).not.toBe(request.commandKey);
  expect(
    (await w.post({ ...request, event: { ...request.event, id: newEntityId() } })).statusCode
  ).toBe(400);
  expect(
    (await w.post({ ...request, event: { ...request.event, externalId: 'forged-provider-event' } }))
      .statusCode
  ).toBe(400);
});

it('persists only matching native display receipts and rearms changed or snoozed schedules', async () => {
  const projectId = newEntityId();
  const w = await world({
    ensureProject: async () => projectId,
    assertProject: async () => {},
    ensureSession: async () => {},
    assertSession: async () => {}
  });
  const event = await w.service.ingest(w.owner, w.source.id, observation(), 'manual');
  const sync = vi.fn(async (input: import('@keeco/contracts').AgendaReminderBatch) => ({
    supported: true,
    shown: input.reminders.map((item) => ({ eventId: item.eventId, revision: item.revision })),
    failed: []
  }));
  await w.service.syncReminders(w.owner, sync);
  expect(sync.mock.calls[0]![0].reminders[0]!.announce).toBe(true);
  const key = (await w.service.snapshot(w.owner)).events[0]!.nativeReminderKey;
  expect(key).toMatch(/^[a-f0-9]{64}$/);
  expect((await (await openSqliteAgendaStore(w.db)).events(w.owner))[0]!.nativeReminderKey).toBe(
    key
  );
  await w.service.syncReminders(w.owner, sync);
  expect(sync.mock.calls[1]![0].reminders[0]!.announce).toBe(false);
  await w.service.ingest(
    w.owner,
    w.source.id,
    observation({ startsAt: '2026-10-22T04:04:00Z', revisionAt: '2026-10-22T04:00:00Z' }),
    'manual'
  );
  await w.service.syncReminders(w.owner, sync);
  expect(sync.mock.calls[2]![0].reminders[0]!.announce).toBe(true);
  await w.service.dismiss(w.owner, event.id, '2026-10-22T04:01:00Z');
  await w.service.syncReminders(w.owner, sync);
  expect(sync.mock.calls[3]![0].reminders).toEqual([]);
  w.time('2026-10-22T04:02:00Z');
  await w.service.syncReminders(w.owner, sync);
  expect(sync.mock.calls[4]![0].reminders[0]!.announce).toBe(true);
  await w.service.setEnabled(w.owner, w.source.id, false);
  await w.service.syncReminders(w.owner, sync);
  expect(sync.mock.calls[5]![0].reminders).toEqual([]);
});
it('does not treat OS failure or unrelated receipts as delivered reminders', async () => {
  const w = await world({
    ensureProject: async () => newEntityId(),
    assertProject: async () => {},
    ensureSession: async () => {},
    assertSession: async () => {}
  });
  await w.service.ingest(w.owner, w.source.id, observation(), 'manual');
  await w.service.syncReminders(w.owner, async (input) => ({
    supported: true,
    shown: [{ eventId: newEntityId(), revision: input.reminders[0]!.revision }],
    failed: input.reminders.map((item) => ({ eventId: item.eventId, revision: item.revision }))
  }));
  expect((await w.service.snapshot(w.owner)).events[0]!.nativeReminderKey).toBeUndefined();
  expect(w.service.capabilities().nativeReminders).toBe('failed');
  await w.service.syncReminders(w.owner, async (input) => ({
    supported: false,
    shown: input.reminders.map((item) => ({ eventId: item.eventId, revision: item.revision })),
    failed: []
  }));
  expect((await w.service.snapshot(w.owner)).events[0]!.nativeReminderKey).toBeUndefined();
});
it('serializes reminder ticks and drains a pending send before clearing notifications on unload', async () => {
  const w = await world({
    ensureProject: async () => newEntityId(),
    assertProject: async () => {},
    ensureSession: async () => {},
    assertSession: async () => {}
  });
  await w.service.ingest(w.owner, w.source.id, observation(), 'manual');
  let release: () => void = () => {};
  const sending = new Promise<void>((resolve) => {
    release = resolve;
  });
  const batches: import('@keeco/contracts').AgendaReminderBatch[] = [];
  const pump = startAgendaReminderPump(w.service, {
    account: async () => w.owner,
    sync: async (batch) => {
      batches.push(batch);
      if (batch.reminders.length) await sending;
      return { supported: true, shown: [], failed: [] };
    }
  });
  cleanup.push(() => pump.dispose());
  const tick = pump.tick();
  expect(pump.tick()).toBe(tick);
  await vi.waitFor(() => expect(batches).toHaveLength(1));
  const stopping = pump.dispose();
  release();
  await stopping;
  expect(batches.at(-1)).toEqual({ accountId: null, reminders: [] });
  const count = batches.length;
  await pump.tick();
  expect(batches).toHaveLength(count);
});

it('honors an explicit snooze after the initial reminder window without reviving ended events', async () => {
  const w = await world();
  const event = await w.service.ingest(
    w.owner,
    w.source.id,
    observation({ startsAt: '2026-10-22T03:50:00Z' }),
    'manual'
  );
  await w.service.dismiss(w.owner, event.id, '2026-10-22T04:10:00Z');
  w.time('2026-10-22T04:10:00Z');
  expect((await w.service.due(w.owner)).map((item) => item.id)).toEqual([event.id]);
  w.time('2026-10-22T05:01:00Z');
  expect(await w.service.due(w.owner)).toEqual([]);
});

it('creates an owned KeeCo event without connecting an external calendar and deduplicates tool retries', async () => {
  const w = await world();
  const input = {
    title: 'AOS 中层会议',
    startsAt: '2026-10-29T10:00:00+08:00',
    endsAt: '2026-10-29T11:00:00+08:00'
  };
  const event = await w.service.createPersonalEvent(w.owner, 'run:call', input);
  expect((await w.service.createPersonalEvent(w.owner, 'run:call', input)).id).toBe(event.id);
  const snapshot = await w.service.snapshot(w.owner);
  expect(snapshot.events.filter((item) => item.id === event.id)).toHaveLength(1);
  expect(snapshot.sources.find((source) => source.id === event.sourceId)).toMatchObject({
    provider: 'keeco',
    connection: 'manual'
  });
  expect((await w.service.snapshot(w.other)).events).toEqual([]);
  await w.service.setEnabled(w.owner, event.sourceId, false);
  await expect(w.service.createPersonalEvent(w.owner, 'another-call', input)).rejects.toThrow(
    '停用'
  );
  await expect(w.service.createPersonalEvent(newEntityId(), 'denied-call', input)).rejects.toThrow(
    'denied'
  );
});

/** The calendar tools over a real service, with the host's admission reduced to the owner check. */
async function agendaTasks() {
  const w = await world(undefined, true);
  const tools = agendaTools(
    () => w.service,
    async (_run, capabilityId, input, callId) => ({
      ownerId: w.owner,
      invocation: {
        kind: 'agent',
        principal: { kind: 'agent-run', runId: 'run' } as never,
        context: {
          capabilityId,
          argumentsDigest: executionValueDigest(input),
          callId: `tool:${callId}`
        },
        withCommitGuard: (action) => action()
      }
    }),
    async () => ({
      ownerId: w.owner,
      invocation: w.host,
      readable: true
    })
  );
  const run = {
    id: 'run',
    workspaceId: 'personal',
    input: {
      principal: { tenantId: 'tenant', subject: { kind: 'user', id: w.owner } },
      sessionContext: { sessionId: 'session', sourceInputSeq: 1 }
    }
  } as never;
  let calls = 0;
  const signal = new AbortController().signal;
  const toolOf = (id: string) => tools.find((entry) => entry.id === id)!;
  const prepare = async (id: string, input: Record<string, unknown>) => {
    const { prepare, schema } = toolOf(id);
    return prepare!.schema.parse(
      await prepare!.run(schema.parse(input), run, 'call', signal)
    ) as PreparedAgendaChange;
  };
  const submit = async (id: string, input: Record<string, unknown>) => {
    const result = await toolOf(id).run(input, run, signal, {
      callId: `call-${++calls}`
    } as never);
    expectDeclared(toolOf(id), result);
    return result as {
      event: AgendaEvent;
      events: AgendaEvent[];
      coverage: ResultCoverage;
      nextCursor?: string;
      readBack: ReadBack;
    };
  };
  return {
    ...w,
    toolOf,
    prepare,
    submit,
    call: async (id: string, input: Record<string, unknown>) =>
      submit(id, toolOf(id).prepare ? await prepare(id, input) : input),
    snapshot: () => w.service.forInvocation(w.host).snapshot(w.owner)
  };
}
const targetOf = (event: AgendaEvent) => ({
  sourceId: event.sourceId,
  eventId: event.id,
  expectedRevisionAt: event.revisionAt
});
const at = (hour: number) => new Date(Date.UTC(2026, 9, 23, hour)).toISOString();

it('recognizes an unchanged calendar after sync but notices source failures', async () => {
  const { call, toolOf } = await agendaTasks();
  const tool = toolOf('agenda.events.read');
  const range = { from: at(8), until: at(12) };
  const page = await call(tool.id, range);
  const { observation } = readObservation(tool.id, tool.readResult?.observation);
  const key = (lastSyncedAt: string, syncError?: string) =>
    observation!(range, { ...page, sources: [{ id: 'source', lastSyncedAt, syncError }] });
  expect(key(at(9))).toBe(key(at(10)));
  expect(key(at(9))).not.toBe(key(at(10), 'unavailable'));
});

it('returns every event once across pages and declares what each calendar operation returns', async () => {
  const { call } = await agendaTasks();
  const ids: string[] = [];
  for (let index = 0; index < 61; index++) {
    // Pairs share a start time, so the page boundary falls between equal times.
    const startsAt = new Date(Date.UTC(2026, 9, 1 + Math.floor(index / 2), 2)).toISOString();
    const endsAt = new Date(Date.parse(startsAt) + 3_600_000).toISOString();
    ids.push(
      (await call('agenda.events.create', { title: `会议 ${index}`, startsAt, endsAt })).event.id
    );
  }
  const range = { from: '2026-10-01T00:00:00+08:00', until: '2026-12-01T00:00:00+08:00' };
  const first = await call('agenda.events.read', range);
  expect(first.coverage).toEqual({ total: 61, returned: 50 });
  const second = await call('agenda.events.read', { ...range, cursor: first.nextCursor });
  expect(second.coverage).toEqual({ total: 61, returned: 11 });
  expect(second).not.toHaveProperty('nextCursor');
  const listed = [...first.events, ...second.events];
  expect(listed.map((event) => event.id).sort()).toEqual([...ids].sort());
  expect(listed.map((event) => event.startsAt)).toEqual(
    listed.map((event) => event.startsAt).sort()
  );

  const updated = await call('agenda.events.update', {
    ...targetOf(listed[0]!),
    changes: { title: '改期会议' }
  });
  expect(updated).toMatchObject({ event: { title: '改期会议' }, readBack: { unexpected: [] } });
  const deleted = await call('agenda.events.delete', targetOf(updated.event));
  expect(deleted).toMatchObject({ event: { status: 'cancelled' }, readBack: { unexpected: [] } });
});

it('keeps duration from the source for an absolute move and requires explicit resizing', async () => {
  const w = await agendaTasks();
  const { event } = await w.call('agenda.events.create', {
    title: '交付复盘',
    startsAt: at(1),
    endsAt: '2026-10-23T01:15:00Z'
  });
  const id = 'agenda.events.update';
  const request = {
    ...targetOf(event),
    changes: { time: { kind: 'timed', startsAt: at(3), endsAt: '2026-10-23T03:30:00Z' } }
  };
  await expect(w.prepare(id, request)).rejects.toThrow('时长');
  const resize = await w.prepare(id, { ...request, changeDuration: true });
  expect(resize.prepared).not.toHaveProperty('preserveDurationMs');
  const move = await w.prepare(id, {
    ...targetOf(event),
    changes: { time: { kind: 'timed', startsAt: at(3) } }
  });
  expect(move.prepared?.preserveDurationMs).toBe(900_000);
  expect(w.toolOf(id).schema.safeParse(move).success).toBe(false);
  expect(await w.submit(id, move)).toMatchObject({
    event: { startsAt: at(3), endsAt: '2026-10-23T03:15:00.000Z', durationMs: 900_000 },
    readBack: { unexpected: [] }
  });
});

it('moves an event by an amount and writes exactly what was confirmed, unless the new time is taken', async () => {
  const w = await agendaTasks();
  const create = async (title: string, start: number, end: number) =>
    (await w.call('agenda.events.create', { title, startsAt: at(start), endsAt: at(end) })).event;
  const review = await create('项目会', 1, 2);
  const later = {
    ...targetOf(review),
    changes: { time: { kind: 'shift', startMinutes: 60 } }
  };
  const confirmed = await w.prepare('agenda.events.update', later);
  expect(confirmed).toMatchObject({
    changes: { time: { kind: 'timed', startsAt: at(2), endsAt: at(3) } },
    prepared: { title: '项目会', startsAt: at(1), endsAt: at(2), external: false }
  });

  const taken = await create('一对一', 2, 3);
  const titles = async () =>
    (await w.snapshot()).events.map(({ title, startsAt }) => [title, startsAt]);
  const before = await titles();
  await expect(w.prepare('agenda.events.update', later)).rejects.toThrow('一对一');
  // The overlap appeared while the owner was still deciding.
  await expect(w.submit('agenda.events.update', confirmed)).rejects.toThrow('没有写入');
  expect(await titles()).toEqual(before);

  const accepted = await w.prepare('agenda.events.update', { ...later, onConflict: 'continue' });
  expect(accepted.prepared!.conflicts).toEqual([
    { eventId: taken.id, title: '一对一', startsAt: at(2), endsAt: at(3) }
  ]);
  const moved = await w.submit('agenda.events.update', accepted);
  expect(moved).toMatchObject({
    event: { startsAt: at(2), endsAt: at(3), title: '项目会' },
    readBack: { unexpected: [] }
  });
  await expect(w.submit('agenda.events.update', accepted)).rejects.toThrow('已被改动');
});

it('does not create a source when the requested calendar time range is invalid', async () => {
  const w = await world();
  await expect(
    w.service.createPersonalEvent(w.owner, 'bad', {
      title: '时间无效',
      startsAt: '2026-10-29T11:00:00Z',
      endsAt: '2026-10-29T10:00:00Z'
    })
  ).rejects.toThrow();
  expect(
    (await w.service.snapshot(w.owner)).sources.some((source) => source.provider === 'keeco')
  ).toBe(false);
});

it('compares confirmed linked time slots across days without counting adjacent, withdrawn or duplicate observations', async () => {
  const w = await world();
  const original = await w.service.ingest(w.owner, w.source.id, observation(), 'manual');
  const overlap = await w.service.ingest(
    w.owner,
    w.source.id,
    observation({
      externalId: 'budget',
      title: '预算交付',
      startsAt: '2026-10-22T12:30:00+08:00',
      endsAt: '2026-10-22T13:30:00+08:00'
    }),
    'manual'
  );
  await w.service.ingest(
    w.owner,
    w.source.id,
    observation({
      externalId: 'adjacent',
      startsAt: '2026-10-22T13:00:00+08:00',
      endsAt: '2026-10-22T14:00:00+08:00'
    }),
    'manual'
  );
  const second = await w.service.createSource(w.owner, {
    provider: 'tencent-meeting',
    label: '第二日历'
  });
  const copy = await w.service.ingest(w.owner, second.id, observation(), 'manual');
  const check = async () => linkedAgendaOverlaps(await w.service.snapshot(w.owner), [original.id]);
  expect((await check()).overlaps.map((event) => event.id)).toEqual([overlap.id]);
  w.time('2026-10-22T05:01:00Z');
  await w.service.ingest(
    w.owner,
    w.source.id,
    observation({
      externalId: 'budget',
      title: '预算交付',
      revisionAt: '2026-10-22T05:00:00Z',
      startsAt: '2026-10-23T12:30:00+08:00',
      endsAt: '2026-10-23T13:30:00+08:00'
    }),
    'manual'
  );
  expect((await check()).overlaps).toEqual([]);
  await w.service.setEnabled(w.owner, w.source.id, false);
  const snapshot = await w.service.snapshot(w.owner);
  expect(linkedAgendaOverlaps(snapshot, [original.id]).matchedIds).toEqual([]);
  expect(linkedAgendaOverlaps(snapshot, [copy.id]).overlaps).toEqual([]);
});
