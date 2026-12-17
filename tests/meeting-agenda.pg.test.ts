import { expect, it } from 'vitest';
import { cloudCredentialWorld } from './helpers/cloud-credentials.js';
import { createMeetingStore } from '@keeco/plugins/meeting';
import { createAgendaStore } from '@keeco/plugins/agenda';
import { postgresEngine } from '@keeco/storage';

it('keeps online agenda, projects and shared meeting sessions in the authenticated account', async () => {
  const w = await cloudCredentialWorld();
  try {
    const register = (email: string) =>
      w.app.inject({
        method: 'POST',
        url: '/api/v1/auth/register',
        payload: { email, password: 'Isolated-meeting-agenda-123' }
      });
    const owner = await register('agenda-owner@example.test');
    const other = await register('agenda-other@example.test');
    expect(owner.statusCode).toBe(201);
    expect(other.statusCode).toBe(201);
    const headers = { cookie: w.cookieOf(owner), origin: 'http://localhost' };
    const get = (url: string) => w.app.inject({ url, headers });
    const command = (payload: object, cookie = headers.cookie) =>
      w.app.inject({
        method: 'POST',
        url: '/api/v1/meeting-agenda',
        headers: { ...headers, cookie },
        payload
      });
    expect((await w.app.inject('/api/v1/meeting-agenda/capability')).statusCode).toBe(401);
    const capability = await get('/api/v1/meeting-agenda/capability');
    expect(capability.statusCode, capability.body).toBe(200);
    const concurrent = await Promise.all(
      Array.from({ length: 24 }, () => get('/api/v1/meeting-agenda/capability'))
    );
    for (const response of concurrent) expect(response.statusCode, response.body).toBe(200);
    const legacyCatalog = await w.pool.query(
      "SELECT 1 FROM plugin_resource_source_items WHERE owner_id=$1 AND source_identity='keeco.native-descriptions'",
      [owner.json().accountId]
    );
    expect(legacyCatalog.rows).toEqual([]);
    expect(capability.json()).toMatchObject({
      available: true,
      meetingSession: true,
      nativeLaunch: false
    });
    expect((await get('/api/v1/meeting-agenda/project')).json()).toEqual({ projectId: null });
    const created = await command({
      action: 'create-personal-event',
      commandKey: 'agenda-request-1',
      event: {
        title: '产品稳定性讨论',
        text: '本次会议说明',
        participants: ['李敏'],
        reminderMinutesBefore: null
      }
    });
    expect(created.statusCode, created.body).toBe(200);
    const eventId = created.json().event.id;
    const [first, repeated] = await Promise.all([
      command({ action: 'prepare-meeting', eventId }),
      command({ action: 'prepare-meeting', eventId })
    ]);
    expect(first.statusCode, first.body).toBe(200);
    expect(repeated.statusCode, repeated.body).toBe(200);
    const sessionId = first.json().sessionId;
    expect(repeated.json().sessionId).toBe(sessionId);
    const linked = await get(`/api/v1/meeting-agenda/sessions/${sessionId}`);
    expect(linked.statusCode, linked.body).toBe(200);
    expect(linked.json()).toMatchObject({ event: { id: eventId }, nativeLaunch: false });
    expect((await get(`/api/v1/sessions/${sessionId}/meeting`)).json()).toEqual({ meeting: null });
    const foreign = await command({ action: 'prepare-meeting', eventId }, w.cookieOf(other));
    expect(foreign.statusCode, foreign.body).toBe(404);
    const hidden = await w.app.inject({
      url: `/api/v1/meeting-agenda/sessions/${sessionId}`,
      headers: { cookie: w.cookieOf(other) }
    });
    expect(hidden.json()).toEqual({ event: null, nativeLaunch: false });
    const saved = await createAgendaStore(postgresEngine(w.pool)).events(owner.json().accountId);
    expect(saved).toHaveLength(1);
    expect(saved[0]).toMatchObject({ id: eventId, meetingBinding: { sessionId, state: 'ready' } });
    const store = createAgendaStore(postgresEngine(w.pool));
    const accountId = owner.json().accountId;
    const sourceBefore = (await store.sources(accountId))[0]!;
    await expect(
      store.coordinate(accountId, async () => {
        await store.saveSource(accountId, { ...sourceBefore, label: '未提交修改' });
        throw new Error('rollback-check');
      })
    ).rejects.toThrow('rollback-check');
    expect((await store.sources(accountId))[0]?.label).toBe(sourceBefore.label);
    const move = {
      action: 'mutate-event',
      sourceId: saved[0]!.sourceId,
      eventId,
      mutation: {
        kind: 'update',
        commandKey: 'next-day',
        expectedRevisionAt: saved[0]!.revisionAt,
        changes: {
          description: '修改后的会议说明',
          participants: ['李敏', '王晨'],
          reminderMinutesBefore: 15,
          time: {
            kind: 'timed',
            startsAt: '2026-11-10T09:00:00Z',
            endsAt: '2026-11-10T10:00:00Z',
            timeZone: 'UTC'
          }
        }
      }
    };
    const moved = await command(move);
    expect(moved.statusCode, moved.body).toBe(200);
    expect(moved.json().event).toMatchObject({ id: eventId, startsAt: '2026-11-10T09:00:00.000Z' });
    expect((await store.events(accountId))[0]).toMatchObject({
      id: eventId,
      description: '修改后的会议说明',
      participants: ['李敏', '王晨'],
      reminderMinutesBefore: 15
    });
    expect((await command(move)).json().event.revisionAt).toBe(moved.json().event.revisionAt);
    expect(
      (await command({ ...move, mutation: { ...move.mutation, commandKey: 'stale-next-day' } }))
        .statusCode
    ).toBe(409);
    const stop = {
      ...move,
      mutation: {
        kind: 'delete',
        commandKey: 'withdraw',
        expectedRevisionAt: moved.json().event.revisionAt
      }
    };
    expect((await command(stop)).json().event.status).toBe('cancelled');
    const meetings = createMeetingStore(postgresEngine(w.pool), { failAbandonedAnalysis: true });
    const nestedReads = await Promise.all(
      Array.from({ length: 24 }, () =>
        meetings.coordinate(
          sessionId,
          async () => (await w.pool.query('SELECT 1 AS value')).rows[0].value
        )
      )
    );
    expect(nestedReads).toEqual(Array(24).fill(1));
  } finally {
    await w.close();
  }
}, 60_000);
