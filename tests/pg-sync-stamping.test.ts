import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { SqliteDatabase, sqliteEngine, type StorageEngine } from '@keeco/storage';
import { SqlSessionStore, migrateSqliteSessions } from '@keeco/session';

/**
 * S16 stamping rule: the column that orders the sync stream is stamped by the
 * clock that supplies the read bound. `sessions.updated_at` therefore comes
 * from the storage engine's transaction clock (`now()` on PostgreSQL), never
 * from an application-supplied Date that can skew against it.
 */

const STORAGE_NOW = '2031-01-01T00:00:00.000Z';
const CALLER_NOW = new Date('2020-01-01T00:00:00Z');
const scope = { tenantId: 't1' };
const cleanup: (() => Promise<unknown>)[] = [];
afterEach(async () => {
  for (const step of cleanup.splice(0).reverse()) await step();
});

/** The engine with its transaction clock pinned, so the stamp's source is observable. */
function pinnedClock(engine: StorageEngine): StorageEngine {
  return Object.assign(Object.create(engine) as StorageEngine, {
    transact: <T>(work: Parameters<StorageEngine['transact']>[0]) =>
      engine.transact((tx) =>
        work(Object.assign(Object.create(tx) as typeof tx, { now: async () => STORAGE_NOW }))
      ) as Promise<T>
  });
}

async function storeWithSession() {
  const root = await mkdtemp(join(tmpdir(), 'keeco-session-stamping-'));
  const db = await SqliteDatabase.open(join(root, 'owner.db'));
  cleanup.push(
    () => rm(root, { recursive: true, force: true }),
    () => db.close()
  );
  await migrateSqliteSessions(db);
  const store = new SqlSessionStore(pinnedClock(sqliteEngine(db)));
  await new SqlSessionStore(sqliteEngine(db)).createSession({
    sessionId: 's1',
    tenantId: 't1',
    workspaceId: 'w1',
    ownerType: 'human',
    ownerId: 'u1',
    title: 'T',
    now: CALLER_NOW
  });
  return store;
}

describe('SqlSessionStore stamps sessions.updated_at from the storage clock', () => {
  it('on rename', async () => {
    const store = await storeWithSession();
    const outcome = await store.renameSession(scope, 's1', 'Renamed', 0, CALLER_NOW, 'requested');
    expect(outcome).toMatchObject({
      outcome: 'renamed',
      session: { updatedAt: new Date(STORAGE_NOW) }
    });
  });

  it('on a lifecycle change', async () => {
    const store = await storeWithSession();
    const outcome = await store.setLifecycle(scope, 's1', 'archived', 0, CALLER_NOW);
    expect(outcome).toMatchObject({
      outcome: 'updated',
      session: { updatedAt: new Date(STORAGE_NOW) }
    });
  });

  it('on a stop-epoch bump', async () => {
    const store = await storeWithSession();
    const outcome = await store.bumpStopEpoch(scope, 's1', 0, CALLER_NOW, true);
    expect(outcome).toMatchObject({
      outcome: 'bumped',
      session: { updatedAt: new Date(STORAGE_NOW), dispatchPaused: true }
    });
  });
});
