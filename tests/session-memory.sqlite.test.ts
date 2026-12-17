import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect, it } from 'vitest';
import { newEntityId } from '@keeco/ids';
import { SqliteDatabase, schemaMismatches, sqliteEngine } from '@keeco/storage';
import { applySessionMemorySchema } from '@keeco/local-schema';
import { openSqliteSessionStore } from '@keeco/session';
import { SqlSessionMemoryStore, sessionMemoryTable } from '../apps/api/src/session-memory.js';

const cleanup: (() => Promise<unknown>)[] = [];
afterEach(async () => {
  for (const close of cleanup.splice(0).reverse()) await close();
});

const owner = { tenantId: 'tenant-a', userId: 'note-owner' };

it('keeps legacy session memory across the upgrade and reopens', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'keeco-session-memory-'));
  cleanup.push(() => rm(directory, { recursive: true, force: true }));
  const path = join(directory, 'owner.sqlite');
  const legacy = newEntityId();
  const fresh = newEntityId();
  const db = await SqliteDatabase.open(path);
  try {
    const sessions = await openSqliteSessionStore(db);
    for (const sessionId of [legacy, fresh])
      await sessions.createSession({
        sessionId,
        tenantId: owner.tenantId,
        workspaceId: 'isolated',
        ownerType: 'human',
        ownerId: owner.userId,
        title: 'Notes',
        now: new Date()
      });
    await db.migrate('session-memory', 1, [
      {
        sql: 'CREATE TABLE session_memory(session_id TEXT PRIMARY KEY REFERENCES sessions(id),tenant_id TEXT NOT NULL,memory TEXT NOT NULL)'
      }
    ]);
    await db.query('INSERT INTO session_memory VALUES(?,?,?)', [
      legacy,
      owner.tenantId,
      JSON.stringify({ text: 'legacy notes', revision: 3, updatedAt: '2026-11-01T00:00:00.000Z' })
    ]);
  } finally {
    await db.close();
  }

  for (const round of [1, 2]) {
    const reopened = await SqliteDatabase.open(path);
    try {
      await applySessionMemorySchema(reopened);
      const store = new SqlSessionMemoryStore(sqliteEngine(reopened));
      expect(await schemaMismatches(sqliteEngine(reopened), sessionMemoryTable)).toEqual([]);
      if (round === 1) {
        expect(await store.read(owner, legacy)).toEqual({
          text: 'legacy notes',
          revision: 3,
          updatedAt: '2026-11-01T00:00:00.000Z'
        });
        expect(await store.read(owner, fresh)).toEqual({ text: '', revision: 1 });
        expect(await store.write(owner, legacy, { text: 'stale', expectedRevision: 1 })).toBeNull();
        expect(
          await store.write(owner, legacy, { text: 'updated notes', expectedRevision: 3 })
        ).toMatchObject({ text: 'updated notes', revision: 4 });
        expect(
          await store.write(owner, fresh, { text: 'first notes', expectedRevision: 1 })
        ).toMatchObject({ revision: 2 });
        const outsider = { tenantId: owner.tenantId, userId: 'outsider' };
        expect(await store.read(outsider, legacy)).toBeNull();
        expect(await store.write(outsider, legacy, { text: 'x', expectedRevision: 4 })).toBeNull();
        expect(await store.read({ tenantId: 'tenant-b', userId: owner.userId }, legacy)).toBeNull();
      } else {
        expect(await store.read(owner, legacy)).toMatchObject({
          text: 'updated notes',
          revision: 4
        });
        expect(await store.read(owner, fresh)).toMatchObject({ text: 'first notes', revision: 2 });
        const events = await reopened.query(
          `SELECT session_id,source_event_id FROM session_events
           WHERE type='session.memory.updated' ORDER BY session_id`
        );
        expect(events.rows).toEqual(
          [
            { session_id: legacy, source_event_id: `memory:${legacy}:revision:4` },
            { session_id: fresh, source_event_id: `memory:${fresh}:revision:2` }
          ].sort((a, b) => a.session_id.localeCompare(b.session_id))
        );
      }
    } finally {
      await reopened.close();
    }
  }
});
