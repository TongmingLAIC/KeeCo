import { mkdtemp, rm, copyFile, readdir } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { it, expect } from 'vitest';
import { Context } from '@keeco/cordis';
import { SqliteDatabase } from '@keeco/storage';
import { SqlSessionPersistence, exclusiveFileSessionPersistence } from '@keeco/plugin-platform';
import { newEntityId } from '@keeco/ids';
import { Session, SessionId, SessionAlreadyOwnedError } from '@keeco/harness/runtime/session';
import { HarnessBootstrap } from '@keeco/execution-plane';
import { sha256BytesHex } from '@keeco/contracts/sha256';
import { RUNTIME_SESSION_SCHEMA } from '../packages/plugin-platform/src/runtime-session-schema.js';
it('persists canonical history and minimal checkpoints; CAS rollback, backup restore and owner restart remain exact', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'keeco-lite-session-'));
  let db = await SqliteDatabase.open(join(dir, 'authority.db'));
  let ctx = new Context();
  try {
    let backend = new SqlSessionPersistence(ctx, exclusiveFileSessionPersistence(db));
    await backend.initialize();
    const session = Session.create(SessionId(newEntityId()));
    const handle = await backend.create(session.header);
    await expect(backend.open(session.id, 'write')).rejects.toBeInstanceOf(
      SessionAlreadyOwnedError
    );
    for (let i = 0; i < 300; i++) {
      session.append('turn/start', { turn: i + 1 });
      session.append('turn/end', { turn: i + 1, reason: { kind: 'completed' } });
    }
    await handle.append(session.snapshotEvents());
    const data = session.checkpoint();
    await handle.writeCheckpoint!({ seq: session.seq, data });
    await handle.append([session.eventAt(0 as never)!]);
    await expect(
      handle.append([
        { ...session.eventAt(0 as never)!, time: session.eventAt(0 as never)!.time + 1 }
      ])
    ).rejects.toThrow('session_append_replay_conflict');
    expect((await backend.stat(session.id))?.eventCount).toBe(600);
    await expect(
      db.transaction([
        {
          sql: 'UPDATE agent_session_logs SET event_count=900 WHERE runtime_session_id=?',
          params: [session.id]
        },
        {
          sql: 'SELECT runtime_session_id FROM agent_session_logs WHERE runtime_session_id=?',
          params: ['absent'],
          expectRows: 1
        }
      ])
    ).rejects.toThrow('sqlite_compare_and_swap_failed');
    expect((await backend.stat(session.id))?.eventCount).toBe(600);
    await db.backup(join(dir, 'backup.db'));
    await expect(db.backup(join(dir, 'backup.db'))).rejects.toThrow();
    await handle.close();
    await ctx.fiber.dispose();
    await db.close();
    ctx = new Context();
    // Restore into a fresh authority path; never overwrite an open database.
    await copyFile(join(dir, 'backup.db'), join(dir, 'restored.db'));
    db = await SqliteDatabase.open(join(dir, 'restored.db'));
    backend = new SqlSessionPersistence(ctx, exclusiveFileSessionPersistence(db));
    await backend.initialize();
    const resumed = await backend.open(session.id, 'write'); // stale copied fence is retired by the exclusive file owner
    const checkpoint = await resumed.readCheckpoint!();
    expect(Buffer.from(checkpoint!.data)).toEqual(Buffer.from(data));
    const live = Session.fromCheckpoint(
      session.id,
      checkpoint!.data,
      resumed.header,
      resumed.inheritedEventCount
    );
    expect(live.workingEvents()).toHaveLength(2);
    expect(live.seq).toBe(600);
    live.setArchiveReader(async (offset, limit) => (await resumed.read(offset, limit)).events);
    expect(await live.readHistory()).toEqual(session.snapshotEvents());
    await resumed.append([live.append('turn/start', { turn: 301 })]);
    await resumed.close();
    expect((await backend.stat(session.id))?.eventCount).toBe(601);
    expect((await readdir(dir)).some((name) => name.includes('.migration-'))).toBe(true);
    expect((await db.query('PRAGMA integrity_check')).rows[0]?.['integrity_check']).toBe('ok');
  } finally {
    await ctx.fiber.dispose();
    await db.close();
    await rm(dir, { recursive: true, force: true });
  }
});
it('moves the stored logs of an earlier release to the shared tables and reopens', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'keeco-lite-legacy-'));
  const session = Session.create(SessionId(newEntityId()));
  session.append('turn/start', { turn: 1 });
  session.append('turn/end', { turn: 1, reason: { kind: 'completed' } });
  const data = session.checkpoint();
  try {
    let db = await SqliteDatabase.open(join(dir, 'authority.db'));
    await db.migrate('runtime-sessions', 1, [{ sql: RUNTIME_SESSION_SCHEMA, script: true }]);
    await db.transaction([
      {
        sql: `INSERT INTO runtime_sessions
                (id, header, inherited, event_count, materialized, writer,
                 checkpoint_seq, checkpoint_data, checkpoint_digest)
              VALUES (?, ?, 0, 2, 1, 'stale', 2, ?, ?)`,
        params: [session.id, JSON.stringify(session.header), data, sha256BytesHex(data)]
      },
      ...session.snapshotEvents().map((event) => ({
        sql: 'INSERT INTO runtime_session_events (session_id, seq, event) VALUES (?, ?, ?)',
        params: [session.id, event.seq, JSON.stringify(event)]
      })),
      {
        sql: "INSERT INTO runtime_sessions (id, header, inherited) VALUES ('never-flushed', '{}', 0)"
      }
    ]);
    for (const _open of ['migrated', 'reopened']) {
      const ctx = new Context();
      try {
        const backend = new SqlSessionPersistence(ctx, exclusiveFileSessionPersistence(db));
        await backend.initialize();
        expect(await backend.stat(session.id)).toMatchObject({ eventCount: 2 });
        expect(await backend.list()).toHaveLength(1);
        const handle = await backend.open(session.id, 'write');
        expect((await handle.read()).events).toEqual(session.snapshotEvents());
        expect(Buffer.from((await handle.readCheckpoint!())!.data)).toEqual(Buffer.from(data));
        await handle.close();
        expect(
          (
            await db.query(
              `SELECT runtime_session_id, tenant_id, run_id, publication_id, writer_fence,
                      inherited_event_count, event_count, revision, materialized
                 FROM agent_session_logs`
            )
          ).rows
        ).toEqual([
          {
            runtime_session_id: session.id,
            tenant_id: '',
            run_id: '',
            publication_id: '',
            writer_fence: null,
            inherited_event_count: 0,
            event_count: 2,
            revision: 0,
            materialized: 1
          }
        ]);
        expect(
          (
            await db.query(
              "SELECT name FROM sqlite_master WHERE name IN ('runtime_sessions', 'runtime_session_events')"
            )
          ).rows
        ).toEqual([]);
      } finally {
        await ctx.fiber.dispose();
        await db.close();
      }
      db = await SqliteDatabase.open(join(dir, 'authority.db'));
    }
    await db.close();
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

it('rejects modified migration text and newer schemas before changing business tables', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'keeco-lite-schema-'));
  const db = await SqliteDatabase.open(join(dir, 'db'));
  try {
    await db.migrate('contract', 1, [{ sql: 'CREATE TABLE sample(id TEXT PRIMARY KEY)' }]);
    await db.query('INSERT INTO sample VALUES(?)', ['kept']);
    await expect(db.migrate('contract', 1, [{ sql: 'DROP TABLE sample' }])).rejects.toThrow(
      'checksum'
    );
    await db.migrate('contract', 2, [{ sql: 'ALTER TABLE sample ADD COLUMN value TEXT' }]);
    await expect(
      db.migrate('contract', 1, [{ sql: 'CREATE TABLE sample(id TEXT PRIMARY KEY)' }])
    ).rejects.toThrow('newer');
    expect((await db.query('SELECT id FROM sample')).rows).toEqual([{ id: 'kept' }]);
  } finally {
    await db.close();
    await rm(dir, { recursive: true, force: true });
  }
});

it('mounts the SQLite port in the real AgentFactory and flushes disposal before resume', async () => {
  const { createSessionPersistencePlugin } = await import('@keeco/plugin-platform');
  const { fixtureResolver } = await import('./fixtures/dsh-run-path/helpers.js');
  const { createUserMessage } = await import('@keeco/harness/runtime/types');
  const dir = await mkdtemp(join(tmpdir(), 'keeco-lite-factory-'));
  const db = await SqliteDatabase.open(join(dir, 'db'));
  const bootstrap = new HarnessBootstrap({ role: 'api', ownerId: 'sqlite-isolated' });
  try {
    const generation = await bootstrap.mount({
      role: 'api',
      ownerId: 'sqlite-isolated',
      publicationId: 'sqlite-isolated',
      entries: [{ id: 'sqlite', name: 'sqlite' }],
      moduleResolver: fixtureResolver(
        new Map([['sqlite', createSessionPersistencePlugin(exclusiveFileSessionPersistence(db))]])
      )
    });
    const ctx = generation.internalContext();
    const agents = ctx.agents;
    const id = SessionId(newEntityId());
    const handle = await agents.create({
      sessionId: id,
      agentOptions: { provider: 'fixture', model: 'fixture' }
    });
    handle.agent.session.append(
      'user/message',
      createUserMessage({
        content: [{ type: 'text', text: 'durable lite' }],
        source: { kind: 'user' }
      }),
      { surfaceOp: 'append' }
    );
    await ctx.sessions.flush(handle.agent.session);
    await handle.dispose();
    const resumed = await agents.resume({
      resumeSessionId: id,
      agentOptions: { provider: 'fixture', model: 'fixture' }
    });
    expect(JSON.stringify(resumed.agent.session.deriveMessages())).toContain('durable lite');
    await resumed.dispose();
  } finally {
    await bootstrap.close();
    await db.close();
    await rm(dir, { recursive: true, force: true });
  }
});

it('composes the desktop-lite storage slice with one file owner and releases it on profile disposal', async () => {
  const { createDesktopLiteStoragePlugin } = await import('@keeco/plugins');
  const dir = await mkdtemp(join(tmpdir(), 'keeco-lite-profile-'));
  const filename = join(dir, 'authority.db');
  const ctx = new Context();
  try {
    await ctx.plugin(createDesktopLiteStoragePlugin(filename));
    const live = Session.create(SessionId(newEntityId()));
    const handle = await ctx.sessionPersistence.create(live.header);
    live.append('turn/start', { turn: 1 });
    await handle.append(live.snapshotEvents());
    await expect(SqliteDatabase.open(filename)).rejects.toThrow();
    await ctx.fiber.dispose();
    const reopened = await SqliteDatabase.open(filename);
    try {
      expect(
        (
          await reopened.query(
            'SELECT event_count,writer_fence FROM agent_session_logs WHERE runtime_session_id=?',
            [live.id]
          )
        ).rows
      ).toEqual([{ event_count: 1, writer_fence: null }]);
    } finally {
      await reopened.close();
    }
  } finally {
    await ctx.fiber.dispose();
    await rm(dir, { recursive: true, force: true });
  }
});
