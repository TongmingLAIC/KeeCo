import { ensureTestLocalOwner } from './helpers/local-owner.js';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import Fastify from 'fastify';
import { afterEach, expect, it, vi } from 'vitest';
import { SqliteDatabase } from '@keeco/storage/local';
import { newEntityId } from '@keeco/ids';
import type { SessionStore } from '@keeco/plugins/sessions';
import { Context } from '@keeco/cordis';
import { createMeetingPlugin } from '@keeco/plugins/meeting';
import { registerPersonalTodoRoutes } from '../apps/api/src/personal-todos.js';
import { sessionMeetings } from '../apps/api/src/session-meetings.js';
import { createSqliteMeetingStore } from './helpers/local-stores.js';
import { openLocalTodos } from './helpers/local-todos.js';

const closes: (() => Promise<unknown>)[] = [];
afterEach(async () => {
  for (const close of closes.splice(0).reverse()) await close();
});
async function world(withTodos = false) {
  const root = await mkdtemp(join(tmpdir(), 'keeco-meeting-test-'));
  closes.push(() => rm(root, { recursive: true, force: true }));
  const db = await SqliteDatabase.open(join(root, 'isolated.sqlite'));
  closes.push(() => db.close());
  const actor = { ...(await ensureTestLocalOwner(db)) };
  const sessionId = newEntityId();
  let role = 'owner';
  let lifecycle = 'open';
  const audio = new Set<string>();
  let taskState: 'active' | 'finished' | 'failed' = 'active';
  const taskInputId = newEntityId();
  const tasks = {
    prepare: vi.fn(async () => newEntityId()),
    prepareResearch: vi.fn(async () => newEntityId()),
    research: vi.fn(async () => newEntityId()),
    submit: vi.fn(async () => taskInputId),
    status: vi.fn(async () => ({ state: taskState }))
  };
  let service: import('@keeco/plugins/meeting').MeetingService;
  const sessions = {
    getSession: async (_scope: unknown, id: string) =>
      id === sessionId ? { id, lifecycle } : null,
    listMemberships: async () =>
      role ? [{ principalType: 'human', principalId: actor.userId, role, status: 'active' }] : []
  } as unknown as SessionStore;
  let app = Fastify();
  let unload = async () => {};
  const boot = async () => {
    app = Fastify();
    app.addHook('preHandler', async (request) => {
      request.localActor = actor;
    });
    const root = new Context();
    root.provide('sqliteDatabase', db);
    root.provide('personalLocalSessions', { store: sessions });
    const plugin = root.plugin(
      createMeetingPlugin({
        organizeBatchMs: 0,
        store: await createSqliteMeetingStore(db),
        sessions,
        tasks,
        verifyAudio: async (_actor, id) => {
          if (!audio.has(id)) throw new Error('not owned');
        }
      })
    );
    await plugin;
    service = root.meeting;
    unload = () => plugin.dispose();
    app.addHook('onClose', async () => {
      await plugin.dispose();
    });
    const owner = sessionMeetings({ principal: () => actor }, () => root.meeting);
    owner.mount(app);
    if (withTodos) {
      const { service, invocation, close } = await openLocalTodos(db, actor);
      app.addHook('onClose', close);
      registerPersonalTodoRoutes(app, {
        service,
        invocation: () => invocation,
        subjectId: () => actor.ownerId,
        withMeetingAction: owner.withAction
      });
    }
    return owner;
  };
  let owner = await boot();
  closes.push(() => app.close());
  const path = `/api/v1/sessions/${sessionId}/meeting`;
  return {
    actor,
    todos: (payload?: object, suffix = '') =>
      app.inject({
        method: payload ? 'POST' : 'GET',
        url: '/api/v1/personal-todos' + suffix,
        ...(payload ? { payload } : {})
      }),
    allowAudio: (id: string) => audio.add(id),
    sessionId,
    unload: () => unload(),
    available: () => service.available,
    calls: async () => (await db.query('SELECT * FROM session_meeting_calls', [])).rows,
    tasks,
    recover: () => service.recoverResearch(),
    overview: () => app.inject({ url: '/api/v1/meeting-research' }),
    researchStatus: (
      status: NonNullable<
        import('@keeco/plugins/meeting').MeetingServiceOptions['tasks']
      >['researchStatus']
    ) => {
      Object.assign(tasks, { researchStatus: status });
    },
    taskState: (state: typeof taskState) => {
      taskState = state;
    },
    update: (
      input: import('@keeco/plugins/meeting').MeetingUpdate,
      callId = newEntityId(),
      runId = taskInputId
    ) =>
      service.update(actor, sessionId, input, {
        runId,
        callId,
        modelId: 'test-model'
      }),
    next: (after: number, signal = new AbortController().signal) =>
      service.next(actor, sessionId, after, signal, async () => {}),
    role: (value: string) => {
      role = value;
    },
    lifecycle: (value: string) => {
      lifecycle = value;
    },
    get: () => app.inject({ url: `${path}?history=1` }),
    poll: () => app.inject({ url: path }),
    post: (payload: object, origin = true) =>
      app.inject({
        method: 'POST',
        url: path,
        headers: origin ? { origin: 'http://localhost' } : {},
        payload
      }),
    context: () => owner.context(actor, sessionId),
    restart: async () => {
      await app.close();
      owner = await boot();
    }
  };
}
const digest = (text: string) =>
  JSON.stringify({
    notes: [{ text, sources: [1] }],
    overview: [],
    decisions: [],
    actions: [],
    questions: []
  });
it('rejects late state receipts from an earlier capture without changing the current recording', async () => {
  const w = await world();
  const first = (await w.post({ action: 'start' })).json().meeting;
  expect(
    (
      await w.post({
        action: 'state',
        captureId: first.captureId,
        status: 'paused',
        durationMs: 1000
      })
    ).statusCode
  ).toBe(200);
  const second = (await w.post({ action: 'start' })).json().meeting;
  expect(second.captureId).not.toBe(first.captureId);
  const late = await w.post({
    action: 'state',
    captureId: first.captureId,
    status: 'ended',
    durationMs: 1500
  });
  expect(late.statusCode).toBe(409);
  const current = (await w.get()).json().meeting;
  expect(current.captureId).toBe(second.captureId);
  expect(current.status).toBe('recording');
  expect(current.durationMs).toBe(1000);
});

it('retains immutable observed capture interruptions across restart and later recording', async () => {
  const w = await world();
  const started = (await w.post({ action: 'start' })).json().meeting;
  const interruption = { captureId: started.captureId, atMs: 2500, reason: 'speech' };
  const state = { action: 'state', status: 'interrupted', durationMs: 2500, interruption };
  expect(
    (await w.post({ ...state, interruption: { ...interruption, captureId: newEntityId() } }))
      .statusCode
  ).toBe(400);
  expect(
    (await w.post({ ...state, interruption: { ...interruption, atMs: 3000 } })).statusCode
  ).toBe(400);
  expect((await w.post(state)).statusCode).toBe(200);
  expect((await w.post(state)).statusCode).toBe(200);
  expect(
    (await w.post({ ...state, interruption: { ...interruption, reason: 'device' } })).statusCode
  ).toBe(409);
  await w.restart();
  expect((await w.get()).json().meeting.captureIssues).toEqual([interruption]);
  await w.post({ action: 'start' });
  await w.post({ action: 'append', position: 1, elapsedMs: 2600, text: '恢复后的原文' });
  expect((await w.get()).json().meeting.captureIssues).toEqual([interruption]);
  expect(JSON.stringify(await w.context())).toContain('captureIssues');
});
it('allocates capture identities and binds immutable recoverable audio segments idempotently', async () => {
  const w = await world();
  const captureId = (await w.post({ action: 'start' })).json().meeting.captureId;
  expect(captureId).toMatch(/^[\da-f-]{14}7[\da-f-]{21}$/);
  const id = newEntityId();
  w.allowAudio(id);
  const segment = { captureId, sequence: 0, startMs: 0, endMs: 1000, complete: false };
  expect(
    (await w.post({ action: 'audio', id, segment: { ...segment, captureId: newEntityId() } }))
      .statusCode
  ).toBe(409);
  const saved = await w.post({ action: 'audio', id, segment });
  expect(saved.statusCode).toBe(200);
  expect(saved.json().meeting.audioSegments).toEqual([{ ...segment, attachmentId: id }]);
  expect((await w.post({ action: 'audio', id, segment })).json().meeting.audioIds).toEqual([id]);
  expect(
    (await w.post({ action: 'audio', id, segment: { ...segment, complete: true } })).statusCode
  ).toBe(409);
  await w.restart();
  expect((await w.get()).json().meeting.audioSegments[0].complete).toBe(false);
  const next = (await w.post({ action: 'start' })).json().meeting.captureId;
  expect(next).not.toBe(captureId);
});
it('durably binds transcript to the same session, rejects conflicts and protects membership/origin', async () => {
  const w = await world();
  expect((await w.post({ action: 'start' }, false)).statusCode).toBe(403);
  const started = await w.post({ action: 'start' });
  expect(started.statusCode, started.body).toBe(200);
  expect(started.json().meeting.sessionId).toBe(w.sessionId);
  expect(started.json().meeting.id).toMatch(/^[\da-f-]{14}7[\da-f-]{21}$/);
  const source = { action: 'append', position: 1, elapsedMs: 1000, text: '确定先做隔离验收。' };
  expect((await w.post({ ...source, captureId: newEntityId() })).statusCode).toBe(409);
  expect((await w.post(source)).statusCode).toBe(200);
  expect((await w.get()).json().meeting.sources[0].captureId).toBe(
    started.json().meeting.captureId
  );
  expect((await w.post({ ...source, captureId: newEntityId() })).statusCode).toBe(409);
  expect((await w.post(source)).json().meeting.sources).toHaveLength(1);
  expect((await w.post({ ...source, text: '覆盖' })).statusCode).toBe(409);
  expect((await w.post({ ...source, position: 3 })).statusCode).toBe(409);
  expect((await w.context())[0]).toContain('确定先做隔离验收');
  await w.restart();
  expect((await w.get()).json().meeting).toMatchObject({
    status: 'interrupted',
    sources: [{ text: source.text }]
  });
  const ownerId = w.actor.ownerId;
  w.actor.ownerId = newEntityId();
  expect((await w.get()).statusCode).toBe(403);
  expect((await w.post({ action: 'start' })).statusCode).toBe(403);
  w.actor.ownerId = ownerId;
  w.role('viewer');
  expect((await w.post({ action: 'start' })).statusCode).toBe(403);
  w.role('');
  expect((await w.get()).statusCode).toBe(403);
  w.role('owner');
  w.lifecycle('tombstoned');
  expect((await w.get()).statusCode).toBe(404);
});
it('returns evidence beyond the durable digest checkpoint instead of waiting past unsaved speech', async () => {
  const w = await world();
  await w.post({ action: 'start' });
  await w.post({ action: 'append', position: 1, elapsedMs: 1000, text: '第一段原文' });
  const reread = await w.next(1, AbortSignal.timeout(1000));
  expect(reread).toMatchObject({ pendingUpdate: true, processedThrough: 0, readThrough: 1 });
  expect(reread.items).toHaveLength(1);
  expect((await w.get()).json().meeting).toMatchObject({ revision: 0, processedThrough: 0 });
  await w.update({ expectedRevision: 0, through: 1, digest: JSON.parse(digest('首段已保存')) });
  await w.post({ action: 'append', position: 2, elapsedMs: 2000, text: '尚未写入纪要的第二段' });
  const second = await w.next(2, AbortSignal.timeout(1000));
  expect(second).toMatchObject({ pendingUpdate: true, processedThrough: 1, readThrough: 2 });
  expect(second.items).toHaveLength(1);
  await expect(w.next(3)).rejects.toThrow('转写位置无效');
  await w.update({ expectedRevision: 1, through: 2, digest: JSON.parse(digest('两段已保存')) });
  const abort = new AbortController();
  let received = false;
  const waiting = w
    .next(2, abort.signal)
    .then(() => {
      received = true;
    })
    .catch((error) => error);
  await new Promise((resolve) => setTimeout(resolve, 30));
  expect(received).toBe(false);
  abort.abort(new Error('test wait complete'));
  expect(await waiting).toBeInstanceOf(Error);
  expect(await w.calls()).toEqual([]);
});

it('keeps one ordinary task across transcript batches and records source-linked snapshots', async () => {
  const w = await world();
  await w.post({ action: 'start' });
  await w.post({ action: 'append', position: 1, elapsedMs: 1000, text: '先验收' });
  await w.post({ action: 'analyze', modelId: 'test-model' });
  await w.post({ action: 'analyze', modelId: 'test-model' });
  expect(w.tasks.submit).toHaveBeenCalledTimes(1);
  expect((await w.next(0)).readThrough).toBe(1);
  await w.update({ expectedRevision: 0, through: 1, digest: JSON.parse(digest('先完成验收')) });
  const abort = new AbortController();
  let received = false;
  const waiting = w.next(1, abort.signal).then((value) => {
    received = true;
    return value;
  });
  await new Promise((resolve) => setTimeout(resolve, 30));
  expect(received).toBe(false);
  expect(w.tasks.submit).toHaveBeenCalledTimes(1);
  await w.post({ action: 'append', position: 2, elapsedMs: 2000, text: '停止尾句' });
  expect((await waiting).readThrough).toBe(2);
  await w.post({ action: 'state', status: 'ended', durationMs: 2100 });
  await w.update({
    expectedRevision: 1,
    final: true,
    through: 2,
    digest: JSON.parse(digest('先完成验收'))
  });
  w.taskState('finished');
  const record = (await w.get()).json().meeting;
  expect(record).toMatchObject({ processedThrough: 2, finalized: true, analysis: 'idle' });
  expect(record.revisions).toHaveLength(2);
  expect(record.revisions[0]).toMatchObject({ through: 1, final: false });
  expect(record.revisions[1]).toMatchObject({ through: 2, final: true });
  expect((await w.poll()).json().meeting.revisions).toBeUndefined();
  expect(await w.calls()).toHaveLength(0);
  await w.restart();
  expect((await w.get()).json().meeting.revisions).toEqual(record.revisions);
});

it('validates citations and revision conflicts and replays one committed tool write', async () => {
  const w = await world();
  await w.post({ action: 'start' });
  await w.post({ action: 'append', position: 1, elapsedMs: 1000, text: '原文必须保留' });
  const input = { expectedRevision: 0, through: 1, digest: JSON.parse(digest('正确引用')) };
  await expect(
    w.update({ ...input, digest: JSON.parse(digest('错误引用').replace('[1]', '[99]')) })
  ).rejects.toThrow('不存在');
  const callId = newEntityId();
  await w.update(input, callId);
  expect(await w.update(input, callId)).toMatchObject({ revision: 1 });
  await expect(w.update(input)).rejects.toMatchObject({ statusCode: 409 });
  expect((await w.get()).json().meeting.revisions).toHaveLength(1);
  await w.update({ ...input, expectedRevision: 1 }, callId, newEntityId());
  expect((await w.get()).json().meeting.revisions).toHaveLength(2);
  w.role('viewer');
  await expect(w.update({ ...input, expectedRevision: 1 })).rejects.toMatchObject({
    statusCode: 403
  });
});

it('preserves action changes atomically and records explicit corrections and withdrawals after restart', async () => {
  const w = await world();
  await w.post({ action: 'start' });
  await w.post({
    action: 'append',
    position: 1,
    elapsedMs: 1000,
    text: '小林检查播放器，周五交付。'
  });
  const original = {
    ...JSON.parse(digest('播放器验收')),
    actions: [{ text: '检查播放器', owner: '小林', due: '周五', sources: [1] }]
  };
  await w.update({ expectedRevision: 0, through: 1, digest: original });
  await w.post({ action: 'append', position: 2, elapsedMs: 2000, text: '交付改到下周一。' });
  const revised = {
    ...original,
    actions: [{ ...original.actions[0], due: '下周一', sources: [1, 2] }]
  };
  for (const replacement of [{ ...original, actions: [] }, revised])
    await expect(
      w.update({ expectedRevision: 1, through: 2, digest: replacement })
    ).rejects.toMatchObject({ statusCode: 400 });
  expect((await w.get()).json().meeting).toMatchObject({ revision: 1, digest: original });
  const changes = [{ previousIndex: 0, nextIndex: 0, reason: '明确更正期限', sources: [2] }];
  const update = { expectedRevision: 1, through: 2, digest: revised, actionChanges: changes };
  const callId = newEntityId();
  await w.update(update, callId);
  await w.update(update, callId);
  await expect(w.update(update)).rejects.toMatchObject({ statusCode: 409 });
  await w.post({
    action: 'append',
    position: 3,
    elapsedMs: 3000,
    text: '取消小林检查播放器的安排。'
  });
  const withdrawal = [
    { previousIndex: 0, nextIndex: null, reason: '后续发言明确取消安排', sources: [3] }
  ];
  await w.update({
    expectedRevision: 2,
    through: 3,
    digest: { ...revised, actions: [] },
    actionChanges: withdrawal
  });
  const stored = (await w.get()).json().meeting;
  expect(stored.revisions).toHaveLength(3);
  expect(stored.revisions[1].actionChanges).toEqual({ previousRevision: 1, items: changes });
  expect(stored.revisions[2].actionChanges).toEqual({ previousRevision: 2, items: withdrawal });
  await w.restart();
  expect((await w.get()).json().meeting.revisions).toEqual(stored.revisions);
  expect(await w.calls()).toHaveLength(0);
});

it('reuses the committed submission token after admission response loss and retries failed tasks explicitly', async () => {
  const w = await world();
  await w.post({ action: 'start' });
  await w.post({ action: 'append', position: 1, elapsedMs: 1000, text: '保留' });
  w.tasks.submit.mockRejectedValueOnce(new Error('response lost'));
  expect((await w.post({ action: 'analyze', modelId: 'test-model' })).statusCode).toBe(500);
  expect((await w.get()).json().meeting.analysis).toBe('failed');
  await w.post({ action: 'analyze', modelId: 'test-model', refresh: true });
  expect(w.tasks.prepare).toHaveBeenCalledTimes(1);
  expect(w.tasks.submit.mock.calls[0]).toEqual(w.tasks.submit.mock.calls[1]);
  w.taskState('failed');
  await w.post({ action: 'analyze', modelId: 'test-model' });
  expect(w.tasks.prepare).toHaveBeenCalledTimes(1);
  await w.post({ action: 'analyze', modelId: 'test-model', refresh: true });
  expect(w.tasks.prepare).toHaveBeenCalledTimes(2);
});

it('continues a naturally finished organizer only at a new transcript or end boundary', async () => {
  const w = await world();
  const started = (await w.post({ action: 'start' })).json().meeting;
  await w.post({ action: 'append', position: 1, elapsedMs: 1000, text: '第一段' });
  await w.post({ action: 'analyze', modelId: 'original-model' });
  const original = (await w.get()).json().meeting.task.submissionToken;
  w.taskState('finished');
  await w.get();
  await w.post({ action: 'append', position: 1, elapsedMs: 1000, text: '第一段' });
  expect(w.tasks.prepare).toHaveBeenCalledTimes(1);
  const next = { action: 'append', position: 2, elapsedMs: 1260000, text: '二十一分钟后仍在讨论' };
  const resumed = (await w.post(next)).json().meeting;
  expect(w.tasks.prepare).toHaveBeenCalledTimes(2);
  expect(w.tasks.submit).toHaveBeenCalledTimes(2);
  expect(resumed.task.submissionToken).not.toBe(original);
  expect(resumed.task.modelId).toBe('original-model');
  expect(resumed.captureId).toBe(started.captureId);
  expect(resumed.sources).toHaveLength(2);
  await w.post(next);
  await w.get();
  expect(w.tasks.prepare).toHaveBeenCalledTimes(2);
  await w.post({ action: 'state', status: 'ended', durationMs: 1261000 });
  expect(w.tasks.prepare).toHaveBeenCalledTimes(3);
  await w.post({ action: 'state', status: 'ended', durationMs: 1261000 });
  expect(w.tasks.prepare).toHaveBeenCalledTimes(3);
});

it('shows waiting rather than failure when a finished organizer has saved all current evidence', async () => {
  const w = await world();
  await w.post({ action: 'start' });
  await w.post({ action: 'append', position: 1, elapsedMs: 1000, text: '第一段' });
  await w.post({ action: 'analyze', modelId: 'original-model' });
  await w.update({ expectedRevision: 0, through: 1, digest: JSON.parse(digest('已整理')) });
  w.taskState('finished');
  expect((await w.get()).json().meeting).toMatchObject({
    analysis: 'idle',
    error: '',
    status: 'recording',
    finalized: false
  });
  w.taskState('failed');
  expect((await w.get()).json().meeting.analysis).toBe('failed');
});

it('retains new transcript when continuation preparation or submission is refused', async () => {
  const w = await world();
  await w.post({ action: 'start' });
  await w.post({ action: 'append', position: 1, elapsedMs: 1000, text: '第一段' });
  await w.post({ action: 'analyze', modelId: 'original-model' });
  w.taskState('finished');
  w.tasks.prepare.mockRejectedValueOnce(new Error('authorization refused'));
  expect(
    (await w.post({ action: 'append', position: 2, elapsedMs: 2000, text: '仍保存' })).statusCode
  ).toBe(200);
  expect((await w.get()).json().meeting.sources).toHaveLength(2);
  w.tasks.submit.mockRejectedValueOnce(new Error('admission refused'));
  expect(
    (await w.post({ action: 'append', position: 3, elapsedMs: 3000, text: '继续保留' })).statusCode
  ).toBe(200);
  expect((await w.get()).json().meeting.sources).toHaveLength(3);
});

it('never automatically restarts a failed or canceled organizer on new speech or meeting end', async () => {
  const w = await world();
  await w.post({ action: 'start' });
  await w.post({ action: 'append', position: 1, elapsedMs: 1000, text: '第一段' });
  await w.post({ action: 'analyze', modelId: 'original-model' });
  w.taskState('failed'); // The task port maps both failure and user cancellation here.
  await w.post({ action: 'append', position: 2, elapsedMs: 1260000, text: '持续保存原文' });
  await w.post({ action: 'state', status: 'ended', durationMs: 1261000 });
  expect(w.tasks.prepare).toHaveBeenCalledTimes(1);
  expect(w.tasks.submit).toHaveBeenCalledTimes(1);
  expect((await w.get()).json().meeting.sources).toHaveLength(2);
});

it('bounds large transcript pages and finalizes only through all saved sources', async () => {
  const w = await world();
  await w.post({ action: 'start' });
  for (let position = 1; position <= 4; position++)
    await w.post({
      action: 'append',
      position,
      elapsedMs: position * 1000,
      text: String(position).repeat(20000)
    });
  await w.post({ action: 'state', status: 'ended', durationMs: 5000 });
  expect((await w.next(0)).readThrough).toBe(1);
  await w.update({ expectedRevision: 0, through: 1, digest: JSON.parse(digest('首段')) });
  expect((await w.get()).json().meeting.finalized).toBe(false);
  await w.update({
    expectedRevision: 1,
    final: true,
    through: 4,
    digest: JSON.parse(digest('全部'))
  });
  expect((await w.get()).json().meeting.finalized).toBe(true);
  const reopen = await w.post({ action: 'analyze', modelId: 'test-model' });
  expect(reopen.json().meeting.finalized).toBe(true);
  expect(w.tasks.submit).not.toHaveBeenCalled();
});

it('cancels a pending transcript wait and rechecks access while waiting', async () => {
  const w = await world();
  await w.post({ action: 'start' });
  const abort = new AbortController();
  const waiting = w.next(0, abort.signal);
  abort.abort();
  await expect(waiting).rejects.toThrow();
  const revoked = w.next(0);
  w.role('');
  await expect(revoked).rejects.toMatchObject({ statusCode: 403 });
});

it('unloading stops waiting tools without deleting transcript or ordinary task history', async () => {
  const w = await world();
  await w.post({ action: 'start' });
  const waiting = w.next(0).catch((error) => error);
  expect(w.available()).toBe(true);
  await w.unload();
  expect(w.available()).toBe(false);
  expect(await waiting).toBeInstanceOf(Error);
  expect((await w.get()).statusCode).toBe(503);
  expect(await w.context()).toEqual([]);
  await w.restart();
  expect(w.available()).toBe(true);
  expect((await w.get()).json().meeting.status).toBe('interrupted');
});

const unresolved = {
  notes: [],
  overview: [],
  decisions: [],
  actions: [],
  questions: [{ text: '流失是价格还是上手复杂造成的？', sources: [1] }]
};

it('opts in per meeting and automatically submits exactly one research task for a final source revision', async () => {
  const w = await world();
  await w.post({ action: 'start' });
  await w.post({ action: 'append', position: 1, elapsedMs: 1000, text: '流失原因尚未确定。' });
  await w.post({ action: 'research', enabled: true });
  await w.update({ expectedRevision: 0, through: 1, digest: unresolved });
  expect(w.tasks.research).not.toHaveBeenCalled();
  await w.post({ action: 'state', status: 'ended', durationMs: 1000 });
  const final = { expectedRevision: 1, through: 1, final: true, digest: unresolved };
  await w.update(final, 'same-tool-call');
  await w.update(final, 'same-tool-call');
  expect(w.tasks.research).toHaveBeenCalledTimes(1);
  const persisted = (await w.get()).json().meeting;
  expect(persisted.research.task.inputId).toBeTruthy();
  expect(persisted.digest.decisions).toEqual([]);
  expect(persisted.research.task.basis).toMatchObject({ revision: 2, through: 1, epoch: 1 });
  await w.restart();
  await w.post({ action: 'research', enabled: true });
  expect(w.tasks.research).toHaveBeenCalledTimes(1);
  expect((await w.get()).json().meeting.research).toEqual(persisted.research);
});

it('retains the same submission token after an unknown response and preserves the final notes', async () => {
  const w = await world();
  await w.post({ action: 'start' });
  await w.post({ action: 'append', position: 1, elapsedMs: 1000, text: '价格假设需要查证。' });
  await w.post({ action: 'state', status: 'ended', durationMs: 1000 });
  await w.post({ action: 'research', enabled: true });
  w.tasks.research.mockRejectedValueOnce(new Error('lost response'));
  await w.update({ expectedRevision: 0, through: 1, final: true, digest: unresolved });
  const before = (await w.get()).json().meeting;
  expect(before.finalized).toBe(true);
  expect(before.research.error).toContain('重试');
  await w.restart();
  await w.post({ action: 'research', enabled: true });
  const after = (await w.get()).json().meeting;
  expect(after.research.task.submissionToken).toBe(before.research.task.submissionToken);
  expect(after.research.error).toBeUndefined();
  expect(w.tasks.prepareResearch).toHaveBeenCalledTimes(1);
  expect(w.tasks.research).toHaveBeenCalledTimes(2);
});

it('does not start research without opt-in or unresolved questions, and rejects an unauthorized opt-in', async () => {
  const w = await world();
  await w.post({ action: 'start' });
  await w.post({ action: 'append', position: 1, elapsedMs: 1000, text: '已有定论。' });
  await w.post({ action: 'state', status: 'ended', durationMs: 1000 });
  await w.update({ expectedRevision: 0, through: 1, final: true, digest: unresolved });
  expect(w.tasks.research).not.toHaveBeenCalled();
  await w.update({
    expectedRevision: 1,
    through: 1,
    final: true,
    digest: { ...unresolved, questions: [] }
  });
  await w.post({ action: 'research', enabled: true });
  expect(w.tasks.research).not.toHaveBeenCalled();
  w.role('viewer');
  expect((await w.post({ action: 'research', enabled: false })).statusCode).toBe(403);
});

it('keeps successful notes and saved consent when research admission preparation is unavailable', async () => {
  const w = await world();
  await w.post({ action: 'start' });
  await w.post({ action: 'append', position: 1, elapsedMs: 1, text: '待查证' });
  await w.post({ action: 'state', status: 'ended', durationMs: 1 });
  await w.post({ action: 'research', enabled: true });
  w.tasks.prepareResearch.mockRejectedValueOnce(new Error('admission unavailable'));
  await w.update({ expectedRevision: 0, through: 1, final: true, digest: unresolved });
  const before = (await w.get()).json().meeting;
  expect(before.finalized).toBe(true);
  expect(before.research.enabled).toBe(true);
  expect(before.research.error).toContain('重试');
  expect(before.research.task).toBeUndefined();
  await w.post({ action: 'research', enabled: true, modelId: 'test-model' });
  expect(w.tasks.research).toHaveBeenCalledTimes(1);
});

it('recovers consent and its model after a restart without opening the meeting, with private proof metadata', async () => {
  const w = await world();
  await w.post({ action: 'start' });
  await w.post({ action: 'append', position: 1, elapsedMs: 1, text: '价格假设待验证' });
  await w.post({ action: 'research', enabled: true, modelId: 'chosen-research-model' });
  await w.post({ action: 'state', status: 'ended', durationMs: 1 });
  w.tasks.prepareResearch.mockRejectedValueOnce(new Error('offline'));
  await w.update({ expectedRevision: 0, through: 1, final: true, digest: unresolved });
  expect((await w.poll()).body).not.toContain('_researchDelivery');
  await w.restart();
  await Promise.all([w.recover(), w.recover()]);
  expect(w.tasks.research).toHaveBeenCalledTimes(1);
  expect(w.tasks.research.mock.calls[0]).toEqual([
    w.actor,
    w.sessionId,
    expect.objectContaining({ modelId: 'chosen-research-model' })
  ]);
  await w.recover();
  expect(w.tasks.research).toHaveBeenCalledTimes(1);
  expect((await w.overview()).json().items).toEqual([
    expect.objectContaining({
      sessionId: w.sessionId,
      question: unresolved.questions[0]!.text,
      status: 'queued'
    })
  ]);
  w.role('');
  expect((await w.overview()).json().items).toEqual([]);
});

it('recovers ambiguous acceptance with the same token and fences disabled or unauthorized deliveries', async () => {
  const w = await world();
  await w.post({ action: 'start' });
  await w.post({ action: 'append', position: 1, elapsedMs: 1, text: '待查证' });
  await w.post({ action: 'research', enabled: true, modelId: 'model' });
  await w.post({ action: 'state', status: 'ended', durationMs: 1 });
  w.tasks.research.mockRejectedValueOnce(new Error('response lost'));
  await w.update({ expectedRevision: 0, through: 1, final: true, digest: unresolved });
  await w.restart();
  w.role('viewer');
  await w.recover();
  expect(w.tasks.research).toHaveBeenCalledTimes(1);
  w.role('owner');
  await w.post({ action: 'research', enabled: false });
  await w.recover();
  expect(w.tasks.research).toHaveBeenCalledTimes(1);
});

it('projects actual results and only replaces a failed paid run on explicit retry', async () => {
  const w = await world();
  await w.post({ action: 'start' });
  await w.post({ action: 'append', position: 1, elapsedMs: 1, text: '待查证' });
  await w.post({ action: 'research', enabled: true });
  await w.post({ action: 'state', status: 'ended', durationMs: 1 });
  await w.update({ expectedRevision: 0, through: 1, final: true, digest: unresolved });
  let state: 'running' | 'finished' | 'failed' = 'running';
  w.researchStatus(async () => ({ state, runId: 'run', inputId: 'input' }));
  expect((await w.poll()).json().meeting.research.status).toBe('running');
  state = 'finished';
  expect((await w.overview()).json().items[0].status).toBe('completed');
  state = 'failed';
  expect((await w.poll()).json().meeting.research.error).toContain('重试');
  await w.recover();
  expect(w.tasks.research).toHaveBeenCalledTimes(1);
  const old = (await w.poll()).json().meeting.research.task;
  await w.post({ action: 'research', enabled: true });
  const next = (await w.poll()).json().meeting.research.task;
  expect(next.submissionToken).not.toBe(old.submissionToken);
  expect(next.basis.epoch).toBe(old.basis.epoch + 1);
  expect(w.tasks.research).toHaveBeenCalledTimes(2);
  await w.post({ action: 'start' });
  expect((await w.poll()).json().meeting.research.status).toBe('stale');
});

it('confirms two distinct meeting actions, reschedules one across days, and rejects stale or unauthorized deliveries', async () => {
  const w = await world(true);
  const meeting = (await w.post({ action: 'start' })).json().meeting;
  await w.post({
    action: 'append',
    position: 1,
    elapsedMs: 1000,
    text: '周一要评审设计，也要交付预算。'
  });
  const base = { owner: '我', due: '周一', sources: [1] };
  const actions = [
    { ...base, text: '评审设计' },
    { ...base, text: '交付预算' }
  ];
  const snapshot = { ...JSON.parse(digest('两项交付')), actions };
  await w.update({ expectedRevision: 0, through: 1, digest: snapshot });
  expect((await w.todos()).json().todos).toHaveLength(0);
  const select = (revision: number, index: number) => ({
    fromMeeting: { meetingId: meeting.id, sessionId: w.sessionId, revision, index }
  });
  const [first, replay] = await Promise.all([w.todos(select(1, 0)), w.todos(select(1, 0))]);
  expect(first.statusCode, first.body).toBe(200);
  const a = first.json().todo;
  expect(replay.json().todo.id).toBe(a.id);
  expect(a.details).toMatchObject({
    people: [],
    due: null,
    links: [{ target: w.sessionId }]
  });
  expect(a.meetingAction).toMatchObject({
    meetingId: meeting.id,
    originRevision: 1,
    originIndex: 0
  });
  expect(
    (await w.todos({ title: a.title, commandKey: 'forged-origin', meetingAction: a.meetingAction }))
      .statusCode
  ).toBe(400);
  const b = (await w.todos(select(1, 1))).json().todo;
  expect(b.id).not.toBe(a.id);
  await w.restart();
  expect((await w.todos(select(1, 0))).json().todo.id).toBe(a.id);
  const schedule = (item: typeof a, day: string) =>
    w.todos(
      {
        title: item.title,
        completed: false,
        expectedRevision: item.revision,
        details: {
          ...item.details,
          start: { kind: 'instant', value: day + 'T09:00:00+08:00' },
          due: { kind: 'instant', value: day + 'T10:00:00+08:00' }
        }
      },
      '/' + item.id
    );
  const original = (await schedule(a, '2026-11-09')).json().todo;
  const other = (await schedule(b, '2026-11-09')).json().todo;
  const moved = (await schedule(original, '2026-11-10')).json().todo;
  expect(moved.id).toBe(a.id);
  expect((await schedule(original, '2026-11-11')).statusCode).toBe(409);
  const stopped = await w.todos(
    {
      title: moved.title,
      completed: false,
      expectedRevision: moved.revision,
      details: { ...moved.details, links: [], status: 'cancelled' }
    },
    '/' + a.id
  );
  expect(stopped.json().todo.details.status).toBe('cancelled');
  await w.update({
    expectedRevision: 1,
    through: 1,
    digest: { ...snapshot, actions: [...actions].reverse() }
  });
  expect((await w.todos(select(1, 0))).statusCode).toBe(409);
  expect((await w.get()).json().meeting.actionOrigins).toEqual([
    [{ revision: 1, index: 1 }],
    [{ revision: 1, index: 0 }]
  ]);
  expect((await w.todos(select(2, 1))).json().todo).toMatchObject({
    id: a.id,
    details: { status: 'cancelled' }
  });
  w.role('');
  expect((await w.todos(select(2, 0))).statusCode).toBe(403);
  const linked = (await w.todos(undefined, '/links/session/' + w.sessionId)).json().todos;
  expect(linked).toHaveLength(2);
  expect(linked.find((item: typeof b) => item.id === b.id)).toEqual(other);
});
