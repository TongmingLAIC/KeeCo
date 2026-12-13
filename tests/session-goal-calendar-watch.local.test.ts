import { randomBytes } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it, vi } from 'vitest';
import { SessionGoalContinuation } from '@keeco/session';
import { configSchema } from '@keeco/config';
import { newEntityId } from '@keeco/ids';
import { startPersonalLocal } from './helpers/warm-personal-local.js';
import { setHostPluginEnabled, hostPluginBinding } from './helpers/host-plugin.js';

it('recovers a delegated calendar watch on the desktop host and fences duplicate and stopped observations', async () => {
  const root = await mkdtemp(join(tmpdir(), 'keeco-goal-watch-')),
    key = randomBytes(32);
  const config = configSchema.parse({
    identity: {
      mode: 'local-default',
      localOrigin: 'http://127.0.0.1',
      cookieName: 'isolated_goal_watch'
    },
    personal: { dataRoot: join(root, 'data') },
    artifacts: { directory: join(root, 'attachments') },
    logging: { level: 'silent' }
  });
  const options = {
    hostProfile: 'desktop' as const,
    admissionRuns: true,
    userTerminalHome: join(root, 'home'),
    hostKey: {
      id: 'isolated',
      state: async () => 'available' as const,
      current: async () => ({ keyId: 'isolated', key }),
      historical: async () => null,
      close: async () => {}
    }
  };
  let host = await startPersonalLocal(config, options);
  const wakes = vi.spyOn(SessionGoalContinuation.prototype, 'wakeOne');
  try {
    const boot = await host.owners.bootstrap({ ip: '127.0.0.1', userAgent: 'isolated' });
    const headers = {
      host: '127.0.0.1',
      origin: 'http://127.0.0.1',
      cookie: `isolated_goal_watch=${boot.token}`
    };
    const get = (url: string) => host.app.inject({ url, headers });
    const post = (url: string, payload: object) =>
      host.app.inject({ method: 'POST', url, headers, payload });
    const ok = async (response: ReturnType<typeof post>) => {
      const r = await response;
      expect(r.statusCode, r.body).toBeGreaterThanOrEqual(200);
      expect(r.statusCode, r.body).toBeLessThan(300);
      return r.json();
    };
    const owner = boot.owner;
    const sessionId = newEntityId();
    const store = () => host.runtime.context.personalLocalSessions.store;
    await store().createSession({
      tenantId: owner.tenantId,
      workspaceId: 'personal',
      sessionId,
      ownerType: 'human',
      ownerId: owner.userId,
      title: '隔离会议',
      now: new Date()
    });
    const meeting = '/api/v1/sessions/' + sessionId + '/meeting';
    await expect.poll(async () => (await get('/api/v1/meetings')).statusCode).toBe(200);
    await ok(post(meeting, { action: 'start' }));
    await ok(post(meeting, { action: 'append', position: 1, elapsedMs: 12, text: '确认两项待办' }));
    // The watch starts with a saved meeting digest. No model output is under test here.
    await host.runtime.context.meeting.update(
      { tenantId: owner.tenantId, userId: owner.userId, ownerId: owner.ownerId },
      sessionId,
      {
        expectedRevision: 0,
        through: 1,
        digest: {
          overview: [],
          notes: [],
          decisions: [],
          questions: [],
          actions: ['核对设计', '核对预算'].map((text) => ({
            text,
            owner: '待确认',
            due: '待确认',
            sources: [1]
          }))
        }
      },
      { runId: newEntityId(), callId: newEntityId(), modelId: 'stored-digest-fixture' }
    );
    const meetingId = (await ok(get(meeting))).meeting.id;
    const agenda = '/api/v1/meeting-agenda';
    const time = (hour: number) => '2026-12-01T' + String(hour).padStart(2, '0') + ':00:00+08:00';
    const bindings = [];
    const events = [];
    for (const [index, hour] of [9, 12].entries()) {
      const { todo } = await ok(
        post('/api/v1/personal-todos', {
          fromMeeting: { sessionId, meetingId, revision: 1, index }
        })
      );
      const { event } = await ok(
        post(agenda, {
          action: 'create-personal-event',
          commandKey: 'calendar-watch-' + index,
          event: { title: todo.title, startsAt: time(hour), endsAt: time(hour + 2) }
        })
      );
      await ok(
        post('/api/v1/personal-todos/' + todo.id, {
          title: todo.title,
          completed: false,
          expectedRevision: todo.revision,
          details: {
            ...todo.details,
            links: [{ kind: 'calendar', target: event.id, label: event.title }]
          }
        })
      );
      events.push(event);
      bindings.push({ todoId: todo.id, eventId: event.id });
    }
    const path = '/api/v1/sessions/' + sessionId + '/goals';
    const sessionAgenda = agenda + '/sessions/' + sessionId;
    expect(await ok(get(sessionAgenda))).toMatchObject({ event: null });
    expect((await ok(get(path))).calendarWatchAvailable).toBe(true);
    const draft = await ok(post('/api/v1/session-drafts', {}));
    const { goal } = await ok(
      post(path, {
        creationToken: draft.submissionToken,
        objective: '跟进两项会议待办的时间冲突',
        calendarWatch: bindings,
        nextWake: new Date().toISOString(),
        quota: { maxWakes: 2, maxElapsedMs: 120000 },
        continuationPolicy: { intervalMs: 1000 }
      })
    );
    const read = async () =>
      (await ok(get(path))).goals.find((item: { id: string }) => item.id === goal.id);
    await expect
      .poll(async () => (await read()).revision, { timeout: 15000 })
      .toBeGreaterThan(goal.revision);
    expect((await read()).status).toBe('active');
    await host.close();
    host = await startPersonalLocal(config, options);
    await expect.poll(async () => (await get(agenda)).statusCode, { timeout: 10000 }).toBe(200);
    const changed = await ok(
      post(agenda, {
        action: 'mutate-event',
        sourceId: events[1].sourceId,
        eventId: events[1].id,
        mutation: {
          kind: 'update',
          commandKey: 'confirmed-time-change',
          expectedRevisionAt: events[1].revisionAt,
          changes: {
            time: { kind: 'timed', startsAt: time(10), endsAt: time(12), timeZone: 'Asia/Shanghai' }
          }
        }
      })
    );
    await expect
      .poll(async () => (await read()).attention?.reason, { timeout: 15000 })
      .toBe('calendar_conflict');
    const conflict = await read();
    const choice = {
      expectedRevision: conflict.revision,
      eventId: events[1].id,
      time: { kind: 'timed', startsAt: time(15), endsAt: time(16), timeZone: 'Asia/Shanghai' }
    };
    for (const invalid of [
      { ...choice, eventId: newEntityId() },
      { ...choice, expectedRevision: conflict.revision - 1 },
      { ...choice, time: { ...choice.time, startsAt: time(9), endsAt: time(10) } }
    ]) {
      expect((await post(path + '/' + goal.id + '/calendar-decision', invalid)).statusCode).toBe(
        409
      );
    }
    expect((await read()).revision).toBe(conflict.revision);
    const control = async (status: string) =>
      ok(
        post(path + '/' + goal.id + '/control', {
          status,
          expectedRevision: (await read()).revision
        })
      );
    await control('active');
    const resumed = await read();
    await expect
      .poll(async () => (await read()).revision, { timeout: 15000 })
      .toBeGreaterThan(resumed.revision);
    expect((await read()).status).toBe('active');
    const storePermissions = await hostPluginBinding(host, 'agenda');
    await setHostPluginEnabled(host, storePermissions.installationId, false);
    expect((await get(sessionAgenda)).statusCode).toBe(503);
    await expect
      .poll(async () => (await read()).attention?.reason, { timeout: 15000 })
      .toBe('calendar_watch_unavailable');
    const previousWake = wakes.mock.calls.findLastIndex((call) => call[2].id === goal.id);
    const scheduler = wakes.mock.contexts[previousWake];
    if (!(scheduler instanceof SessionGoalContinuation)) throw new Error('goal scheduler missing');
    const trigger = wakes.mock.calls[previousWake]!;
    await setHostPluginEnabled(host, storePermissions.installationId, true);
    await control('stopped');
    expect((await scheduler.wakeOne(...trigger)).outcome).toBe('conflict');
    await host.close();
    host = await startPersonalLocal(config, options);
    expect((await read()).status).toBe('stopped');
    const audit = (
      await store().listEvents({ tenantId: owner.tenantId }, sessionId, { limit: 200 })
    ).events;
    expect(
      audit.filter(
        (e) =>
          e.type === 'goal.updated' &&
          (e.payload as { attention?: { reason: string } }).attention?.reason ===
            'calendar_conflict'
      )
    ).toHaveLength(1);
    expect(audit.filter((e) => e.type === 'goal.woken')).toHaveLength(0);
    expect(
      (await ok(get(agenda))).events.map((e: { revisionAt: string }) => e.revisionAt).sort()
    ).toEqual([events[0].revisionAt, changed.event.revisionAt].sort());
    expect(
      (await host.runtime.context.sqliteDatabase.query('SELECT id FROM agent_runs')).rows
    ).toHaveLength(0);
    await store().addMembership({
      tenantId: owner.tenantId,
      sessionId,
      principalType: 'human',
      principalId: newEntityId(),
      role: 'viewer',
      historyGrant: true,
      now: new Date()
    });
    expect((await ok(get(path))).calendarWatchAvailable).toBeUndefined();
    const sharedDraft = await ok(post('/api/v1/session-drafts', {}));
    expect(
      (
        await post(path, {
          creationToken: sharedDraft.submissionToken,
          objective: '跟进日程',
          calendarWatch: bindings,
          nextWake: new Date().toISOString(),
          quota: { maxWakes: 1, maxElapsedMs: 120000 },
          continuationPolicy: { intervalMs: 1000 }
        })
      ).statusCode
    ).toBe(403);
  } finally {
    wakes.mockRestore();
    await host.close();
    await rm(root, { recursive: true, force: true });
  }
}, 90000);
