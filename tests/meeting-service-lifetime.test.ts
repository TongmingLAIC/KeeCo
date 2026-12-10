import { mkdtemp, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { afterEach, expect, it } from 'vitest';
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

it.each(['get', 'catalog', 'overview', 'notices', 'context'] as const)(
  'withholds meeting %s when disposed during the original application finalizer',
  async (operation) => {
    const root = await mkdtemp(join(tmpdir(), 'keeco-meeting-lifetime-'));
    cleanup.push(() => rm(root, { recursive: true, force: true }));
    const db = await SqliteDatabase.open(join(root, 'owner.sqlite'));
    cleanup.push(() => db.close());
    const actor = await ensureTestLocalOwner(db);
    await SqliteRunStore.open(db);
    const sessions = await openSqliteSessionStore(db);
    const session = await sessions.createSession({
      sessionId: newEntityId(),
      tenantId: actor.tenantId,
      workspaceId: 'isolated-meeting-lifetime',
      ownerType: 'human',
      ownerId: actor.userId,
      title: 'Retained meeting',
      now: new Date()
    });
    const store = await createSqliteMeetingStore(db);
    let release!: () => void;
    let enter!: () => void;
    const ready = new Promise<void>((resolve) => {
      enter = resolve;
    });
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    let defer = false;
    const open = () =>
      createMeetingService({
        store,
        sessions,
        verifyAudio: async () => {},
        application: async (_actor, _permission, action) => {
          const result = await action();
          if (defer && result !== undefined) {
            enter();
            await gate;
          }
          return result;
        }
      });
    const service = await open();
    cleanup.push(() => service.dispose());
    await service.command(actor, session.id, { action: 'start' });
    // Supplied transcript evidence tests persistence and lifetime, not ASR/model behavior.
    await service.command(actor, session.id, {
      action: 'append',
      position: 1,
      elapsedMs: 1,
      text: 'Retained private transcript'
    });
    await service.command(actor, session.id, { action: 'state', status: 'ended', durationMs: 1 });
    const before = await store.read(session.id);
    const read = async (current: Awaited<ReturnType<typeof open>>) => {
      if (operation === 'catalog') return current.catalog(actor);
      if (operation === 'overview') return current.overview(actor);
      return current[operation](actor, session.id);
    };
    const original = await read(service);
    defer = true;
    const outcome = read(service).then(
      (value) => ({ value }),
      (error: unknown) => ({ error })
    );
    try {
      await ready;
      await service.dispose();
      release();
      expect(await outcome).toMatchObject({ error: { statusCode: 503 } });
      expect(await store.read(session.id)).toEqual(before);
      defer = false;
      const reopened = await open();
      try {
        expect(await read(reopened)).toEqual(original);
      } finally {
        await reopened.dispose();
      }
    } finally {
      release();
      await outcome;
    }
  },
  15000
);
