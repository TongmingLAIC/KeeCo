import { mkdtemp, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { afterEach, expect, it, vi } from 'vitest';
import { SqliteDatabase } from '@keeco/storage';
import { SqliteRunStore } from '@keeco/agent-runtime';
import { openSqliteSessionStore } from '@keeco/session';
import { newEntityId } from '@keeco/ids';
import { ensureTestLocalOwner } from './helpers/local-owner.js';
import { createSqliteMeetingStore } from '../packages/plugins/src/modules/meeting/sqlite.js';
import { createMeetingService } from '../packages/plugins/src/modules/meeting/service.js';

const cleanup: (() => Promise<unknown>)[] = [];
afterEach(async () => {
  for (const close of cleanup.splice(0).reverse()) await close();
});

async function recordingMeeting(reply: string, refuseOrganize = () => false) {
  const root = await mkdtemp(join(tmpdir(), 'keeco-meeting-whisper-'));
  cleanup.push(() => rm(root, { recursive: true, force: true }));
  const db = await SqliteDatabase.open(join(root, 'owner.sqlite'));
  cleanup.push(() => db.close());
  const actor = await ensureTestLocalOwner(db);
  await SqliteRunStore.open(db);
  const sessions = await openSqliteSessionStore(db);
  const session = await sessions.createSession({
    sessionId: newEntityId(),
    tenantId: actor.tenantId,
    workspaceId: 'isolated-meeting-whisper',
    ownerType: 'human',
    ownerId: actor.userId,
    title: 'Live meeting',
    now: new Date()
  });
  const store = await createSqliteMeetingStore(db);
  const prompts: string[] = [];
  const models: string[] = [];
  const service = await createMeetingService({
    store,
    sessions,
    verifyAudio: async () => {},
    application: async (_actor, permission, action) => {
      if (permission === 'meeting.organize' && refuseOrganize())
        throw Object.assign(new Error('refused'), { statusCode: 403 });
      return action();
    },
    // A supplied reply tests the round's bookkeeping and authorization, not model quality.
    whisper: async (_actor, request) => {
      await request.revalidate();
      models.push(request.modelId);
      prompts.push(request.prompt);
      return { text: reply, tokens: 900 };
    },
    tasks: {
      prepare: async () => newEntityId(),
      submit: async () => newEntityId(),
      status: async () => ({ state: 'active' })
    }
  });
  cleanup.push(() => service.dispose());
  const say = (position: number, text: string) =>
    service.command(actor, session.id, { action: 'append', position, elapsedMs: position, text });
  await service.command(actor, session.id, { action: 'start' });
  await say(1, '交付日期定在周五。');
  await service.command(actor, session.id, { action: 'analyze', modelId: 'model-under-test' });
  return { service, store, session, say, prompts, models, actor };
}

it('answers new speech beside the transcript and drops remarks about speech it was not shown as new', async () => {
  const { store, session, say, prompts } = await recordingMeeting(
    JSON.stringify({
      whispers: [
        { kind: 'conflict', text: '刚才说周五，现在说下周一。', sources: [2] },
        { kind: 'term', text: '引用了不存在的发言。', sources: [9] }
      ]
    })
  );
  await say(2, '那就下周一交付。');
  await vi.waitFor(async () =>
    expect((await store.read(session.id))?.meeting.whisperThrough).toBe(2)
  );
  const meeting = (await store.read(session.id))!.meeting;
  expect(meeting.whispers).toMatchObject([
    { kind: 'conflict', text: '刚才说周五，现在说下周一。', sources: [2] }
  ]);
  expect(prompts[0]).toContain('[1] 交付日期定在周五。');
  expect(meeting.whisperUsage).toEqual({ rounds: 1, tokens: 900 });
});

it('spends no model call on speech with nothing to answer, or when remarks are turned off', async () => {
  const { service, store, session, say, prompts, actor } =
    await recordingMeeting('{"whispers":[]}');
  await say(2, '好的好的，没问题。');
  await service.command(actor, session.id, {
    action: 'live',
    live: { scene: 'meeting', level: 'off' }
  });
  await say(3, '那就下周一交付？');
  await service.command(actor, session.id, { action: 'state', status: 'paused', durationMs: 3 });
  await service.dispose();
  expect(prompts).toEqual([]);
  expect((await store.read(session.id))!.meeting.whisperThrough).toBeUndefined();
});

it('sends nothing to the model once organizing is no longer authorized', async () => {
  let refused = false;
  const { service, store, session, say, prompts, actor } = await recordingMeeting(
    '{"whispers":[]}',
    () => refused
  );
  refused = true;
  await say(2, '那就下周一交付。');
  await service.command(actor, session.id, { action: 'state', status: 'paused', durationMs: 2 });
  await service.dispose();
  const meeting = (await store.read(session.id))!.meeting;
  expect(prompts).toEqual([]);
  expect(meeting.whispers).toBeUndefined();
  expect(meeting.sources).toHaveLength(2);
});

it('interprets every sentence with the model chosen for remarks', async () => {
  const { service, store, session, say, models, actor } = await recordingMeeting(
    JSON.stringify({ whispers: [{ kind: 'translation', text: 'Sure, no problem.', sources: [2] }] })
  );
  await service.command(actor, session.id, {
    action: 'live',
    live: { scene: 'interpret', level: 'balanced', modelId: 'fast-model' }
  });
  await say(2, '好的好的，没问题。');
  await vi.waitFor(async () =>
    expect((await store.read(session.id))?.meeting.whispers).toMatchObject([
      { kind: 'translation', text: 'Sure, no problem.', sources: [2] }
    ])
  );
  expect(models).toEqual(['fast-model']);
});

it('answers the person from the record, keeps the moment they flagged and stops a kind they muted', async () => {
  const { service, store, session, say, prompts, actor } = await recordingMeeting(
    JSON.stringify({ whispers: [{ kind: 'conflict', text: '日期前后不一致。', sources: [2] }] })
  );
  await service.command(actor, session.id, {
    action: 'live',
    live: { scene: 'meeting', level: 'balanced', muted: ['conflict'] }
  });
  await say(2, '那就下周一交付。');
  await service.command(actor, session.id, { action: 'mark', elapsedMs: 2 });
  await vi.waitFor(async () =>
    expect((await store.read(session.id))?.meeting.whisperThrough).toBe(2)
  );
  await service.command(actor, session.id, { action: 'ask', question: '到底哪天交付？' });
  const meeting = (await store.read(session.id))!.meeting;
  expect(meeting.whispers ?? []).toEqual([]);
  expect(meeting.marks).toMatchObject([{ position: 2, elapsedMs: 2 }]);
  expect(meeting.answers).toMatchObject([{ question: '到底哪天交付？', through: 2 }]);
  expect(meeting.whisperUsage).toEqual({ rounds: 2, tokens: 1800 });
  expect(prompts.at(-1)).toContain('使用者的问题：到底哪天交付？');
  expect(prompts.at(-1)).toContain('那就下周一交付。');
});
