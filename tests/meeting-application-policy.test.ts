import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect, it } from 'vitest';
import { SqliteDatabase } from '@keeco/storage/local';
import { newEntityId } from '@keeco/ids';
import type { SessionStore } from '@keeco/session/portable';
import { ensureTestLocalOwner } from './helpers/local-owner.js';
import { createMeetingService } from '../packages/plugins/src/modules/meeting/service.js';
import { createSqliteMeetingStore } from './helpers/local-stores.js';

const cleanups: (() => Promise<unknown>)[] = [];
afterEach(async () => {
  for (const close of cleanups.splice(0).reverse()) await close();
});
async function world(withTasks = false) {
  const directory = await mkdtemp(join(tmpdir(), 'keeco-meeting-policy-'));
  cleanups.push(() => rm(directory, { recursive: true, force: true }));
  const db = await SqliteDatabase.open(join(directory, 'isolated.sqlite'));
  cleanups.push(() => db.close());
  const actor = await ensureTestLocalOwner(db),
    sessionId = newEntityId();
  let member = true;
  const sessions = {
    getSession: async () => ({ id: sessionId, lifecycle: 'open' }),
    listMemberships: async () =>
      member
        ? [{ principalType: 'human', principalId: actor.userId, role: 'owner', status: 'active' }]
        : []
  } as unknown as SessionStore;
  const store = await createSqliteMeetingStore(db);
  const denied = new Set<string>();
  const assert = (permission: string) => {
    if (denied.has(permission))
      throw Object.assign(new Error(`denied:${permission}`), { statusCode: 403 });
  };
  let submissions = 0;
  const service = await createMeetingService({
    ...(withTasks
      ? {
          tasks: {
            prepare: async () => newEntityId(),
            submit: async () => {
              submissions++;
              return newEntityId();
            },
            status: async () => ({ state: 'finished' as const })
          }
        }
      : {}),
    sessions,
    store,
    verifyAudio: async () => {},
    application: async (_actor, permission, action) => {
      assert(permission);
      const result = await action();
      assert(permission);
      return result;
    }
  });
  cleanups.push(() => service.dispose());
  return {
    actor,
    sessionId,
    service,
    store,
    denied,
    submissions: () => submissions,
    revokeMember: () => {
      member = false;
    }
  };
}
it('refuses app-wide catalog and overview instead of returning an empty directory', async () => {
  const w = await world();
  w.denied.add('meeting.read');
  await expect(w.service.catalog(w.actor)).rejects.toThrow('denied:meeting.read');
  await expect(w.service.overview(w.actor)).rejects.toThrow('denied:meeting.read');
});
it('separates capture publication from reading and model organization', async () => {
  const w = await world();
  w.denied.add('meeting.capture');
  await expect(w.service.command(w.actor, w.sessionId, { action: 'start' })).rejects.toThrow(
    'denied:meeting.capture'
  );
  expect(await w.store.read(w.sessionId)).toBeNull();
  w.denied.delete('meeting.capture');
  await w.service.command(w.actor, w.sessionId, { action: 'start' });
  await w.service.command(w.actor, w.sessionId, {
    action: 'append',
    position: 1,
    elapsedMs: 10,
    text: '真实保存的转写'
  });
  w.denied.add('meeting.organize');
  await expect(
    w.service.command(w.actor, w.sessionId, { action: 'analyze', modelId: 'unconfigured' })
  ).rejects.toThrow('denied:meeting.organize');
  expect((await w.service.get(w.actor, w.sessionId)).meeting?.sources[0]?.text).toBe(
    '真实保存的转写'
  );
});
it('rechecks current read policy and Session membership after an awaited source read', async () => {
  const w = await world();
  await w.service.command(w.actor, w.sessionId, { action: 'start' });
  await w.service.command(w.actor, w.sessionId, {
    action: 'append',
    position: 1,
    elapsedMs: 10,
    text: '不可泄漏'
  });
  const read = w.store.read.bind(w.store);
  w.store.read = async (...args) => {
    const value = await read(...args);
    w.revokeMember();
    return value;
  };
  await expect(w.service.context(w.actor, w.sessionId)).rejects.toThrow('不允许');
});
it('keeps plain Session context independent when it contains no meeting material', async () => {
  const w = await world();
  w.denied.add('meeting.read');
  await expect(w.service.context(w.actor, w.sessionId)).resolves.toEqual([]);
});
it('revalidates native execution after awaited reads before writing a digest receipt', async () => {
  const w = await world();
  await w.service.command(w.actor, w.sessionId, { action: 'start' });
  await w.service.command(w.actor, w.sessionId, {
    action: 'append',
    position: 1,
    elapsedMs: 10,
    text: '已确认范围'
  });
  let stopped = false;
  const prior = w.store.revisionForCall.bind(w.store);
  w.store.revisionForCall = async (...args) => {
    const result = await prior(...args);
    stopped = true;
    return result;
  };
  await expect(
    w.service.update(
      w.actor,
      w.sessionId,
      {
        expectedRevision: 0,
        through: 1,
        digest: {
          notes: [],
          overview: [],
          decisions: [],
          requirements: [],
          issues: [],
          risks: [],
          actions: [],
          questions: [],
          currentDiscussion: []
        }
      },
      {
        runId: newEntityId(),
        callId: 'original-call',
        modelId: 'not-called',
        revalidate: async () => {
          if (stopped) throw new Error('original-run-stopped');
        }
      }
    )
  ).rejects.toThrow('original-run-stopped');
  expect((await w.store.read(w.sessionId))?.meeting.revision).toBe(0);
});
it('checks cancellation again after the awaited next evidence page', async () => {
  const w = await world();
  await w.service.command(w.actor, w.sessionId, { action: 'start' });
  await w.service.command(w.actor, w.sessionId, {
    action: 'append',
    position: 1,
    elapsedMs: 10,
    text: '不应返回'
  });
  const controller = new AbortController();
  let reads = 0;
  const read = w.store.read.bind(w.store);
  w.store.read = async (...args) => {
    const result = await read(...args);
    if (++reads === 2) controller.abort(new Error('original-call-cancelled'));
    return result;
  };
  await expect(
    w.service.next(w.actor, w.sessionId, 0, controller.signal, async () => {})
  ).rejects.toThrow('original-call-cancelled');
});

it('retains captured speech without new Session admission after organize permission is revoked', async () => {
  const w = await world(true);
  await w.service.command(w.actor, w.sessionId, { action: 'start' });
  await w.service.command(w.actor, w.sessionId, {
    action: 'append',
    position: 1,
    elapsedMs: 1,
    text: '第一段'
  });
  await w.service.command(w.actor, w.sessionId, { action: 'analyze', modelId: 'not-called' });
  expect(w.submissions()).toBe(1);
  w.denied.add('meeting.organize');
  await w.service.command(w.actor, w.sessionId, {
    action: 'append',
    position: 2,
    elapsedMs: 2,
    text: '第二段保留'
  });
  expect(w.submissions()).toBe(1);
  expect((await w.store.read(w.sessionId))?.meeting.sources).toHaveLength(2);
});
it('runs the original store save revalidation after parts reads and before transactional effects', async () => {
  const w = await world();
  await w.service.command(w.actor, w.sessionId, { action: 'start' });
  const original = (await w.store.read(w.sessionId))!;
  const changed = { ...original.meeting, durationMs: 999 };
  await expect(
    w.store.save(original.subjectId, changed, undefined, async () => {
      throw new Error('commit-revoked');
    })
  ).rejects.toThrow('commit-revoked');
  expect((await w.store.read(w.sessionId))?.meeting.durationMs).toBe(0);
});

it('keeps denied research snapshots and tokens while continuing other deliveries and retrying the same token', async () => {
  const w = await world();
  const deniedSessions = new Set<string>();
  let appAllowed = true;
  let offline = true;
  let membershipFailure = false;
  const submitted: Array<{ sessionId: string; token: string }> = [];
  const service = await createMeetingService({
    store: w.store,
    sessions: {
      getSession: async (_scope: unknown, id: string) => ({ id, lifecycle: 'open' }),
      listMemberships: async (_scope: unknown, id: string) => {
        if (membershipFailure) throw new Error('membership-storage-corrupt');
        return [
          {
            principalType: 'human',
            principalId: w.actor.userId,
            role: deniedSessions.has(id) ? 'viewer' : 'owner',
            status: 'active'
          }
        ];
      }
    } as unknown as SessionStore,
    verifyAudio: async () => {},
    application: async (_actor, _permission, action) => {
      if (!appAllowed) throw Object.assign(new Error('app-denied'), { statusCode: 403 });
      return action();
    },
    tasks: {
      prepare: async () => newEntityId(),
      submit: async () => newEntityId(),
      status: async () => ({ state: 'finished' }),
      prepareResearch: async () => newEntityId(),
      research: async (_actor, sessionId, task) => {
        submitted.push({ sessionId, token: task.submissionToken });
        if (offline) throw new Error('admission-offline');
        return newEntityId();
      }
    }
  });
  cleanups.push(() => service.dispose());
  const first = newEntityId(),
    second = newEntityId();
  for (const sessionId of [first, second]) {
    await service.command(w.actor, sessionId, { action: 'start' });
    await service.command(w.actor, sessionId, {
      action: 'append',
      position: 1,
      elapsedMs: 1,
      text: '待核对的问题'
    });
    await service.command(w.actor, sessionId, {
      action: 'research',
      enabled: true,
      modelId: 'protocol-only'
    });
    await service.command(w.actor, sessionId, { action: 'state', status: 'ended', durationMs: 1 });
    await service.update(
      w.actor,
      sessionId,
      {
        expectedRevision: 0,
        through: 1,
        final: true,
        digest: {
          notes: [],
          overview: [],
          decisions: [],
          actions: [],
          questions: [{ text: '仍待核对', sources: [1] }]
        }
      },
      { runId: newEntityId(), callId: 'protocol-update', modelId: 'protocol-only' }
    );
  }
  const before = (await w.store.read(first))!.meeting;
  const token = before.research!.task!.submissionToken;
  const due = async () => {
    for (const id of [first, second]) {
      const delivery = await w.store.delivery(id);
      if (delivery)
        await w.store.saveDelivery(id, { ...delivery, nextAttemptAt: '2000-01-01T00:00:00.000Z' });
    }
  };
  const initialAttempts = (await w.store.delivery(first))!.attempts;
  appAllowed = false;
  await due();
  await expect(service.recoverResearch()).resolves.toBe(0);
  expect((await w.store.read(first))!.meeting).toEqual(before);
  expect((await w.store.delivery(first))!.attempts).toBe(initialAttempts + 1);
  expect(submitted).toHaveLength(2);
  appAllowed = true;
  offline = false;
  deniedSessions.add(first);
  await due();
  await expect(service.recoverResearch()).resolves.toBe(1);
  expect((await w.store.read(first))!.meeting).toEqual(before);
  expect(submitted.filter((row) => row.sessionId === first)).toHaveLength(1);
  expect((await w.store.read(second))!.meeting.research!.task!.inputId).toBeTruthy();
  deniedSessions.delete(first);
  await due();
  await service.recoverResearch();
  expect(submitted.filter((row) => row.sessionId === first).map((row) => row.token)).toEqual([
    token,
    token
  ]);
  expect((await w.store.read(first))!.meeting.research!.task!.inputId).toBeTruthy();
  // Unrelated storage failures remain observable; denial handling is not a blanket catch.
  const delivery = { actor: w.actor, attempts: 0, nextAttemptAt: '2000-01-01T00:00:00.000Z' };
  await w.store.save(w.actor.ownerId, before, delivery);
  membershipFailure = true;
  await expect(service.recoverResearch()).rejects.toThrow('membership-storage-corrupt');
});
