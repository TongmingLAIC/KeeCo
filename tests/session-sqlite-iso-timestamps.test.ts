import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';
import { SqliteDatabase } from '@keeco/storage';
import { openSqliteSessionStore } from '@keeco/session';

const roots: string[] = [];
afterEach(async () => {
  vi.restoreAllMocks();
  for (const root of roots.splice(0)) await rm(root, { recursive: true, force: true });
});

const ms = Date.parse('2026-11-01T08:00:00.123Z');
const iso = (offset: number) => new Date(ms + offset).toISOString();
const TIMESTAMPS: Record<string, string[]> = {
  sessions: ['created_at', 'updated_at'],
  session_aliases: ['created_at'],
  session_memberships: ['created_at', 'updated_at'],
  session_drafts: ['consumed_at', 'created_at', 'expires_at'],
  session_submissions: ['created_at'],
  session_controls: ['created_at', 'settled_at'],
  session_inputs: ['created_at', 'updated_at'],
  session_events: ['occurred_at'],
  session_items: ['updated_at'],
  session_projection_offsets: ['updated_at'],
  session_goals: ['next_wake', 'created_at', 'updated_at'],
  session_questions: ['answered_at', 'answer_recovery_after', 'created_at'],
  session_delegations: ['created_at', 'updated_at'],
  session_delegation_resources: ['released_at']
};
const tables = Object.keys(TIMESTAMPS);

/** Indexes and triggers on the Session tables, by name. */
const dependents = async (db: SqliteDatabase) =>
  (
    await db.query(
      `SELECT type,name,tbl_name,sql FROM sqlite_master WHERE type IN ('index','trigger')
        AND tbl_name IN (${tables.map(() => '?').join(',')}) ORDER BY name`,
      tables
    )
  ).rows;

// Version 13 adds the fork-source index; every older dependent survives the rebuild.
const upgraded = (before: Record<string, unknown>[]) =>
  [
    ...before,
    {
      type: 'index',
      name: 'sessions_fork_source_idx',
      tbl_name: 'sessions',
      sql: 'CREATE INDEX sessions_fork_source_idx ON sessions(tenant_id, fork_source_session_id)'
    },
    {
      type: 'index',
      name: 'session_inputs_advance_idx',
      tbl_name: 'session_inputs',
      sql: 'CREATE INDEX session_inputs_advance_idx ON session_inputs(session_id,tenant_id,status,queue_position,claim)'
    },
    {
      type: 'index',
      name: 'session_workspace_file_receipt_idx',
      tbl_name: 'session_items',
      sql: 'CREATE INDEX session_workspace_file_receipt_idx ON session_items(tenant_id,session_id,through_seq) WHERE workspace_file_receipt'
    }
  ].sort((a, b) => String(a['name']).localeCompare(String(b['name'])));

async function openReleased() {
  const root = await mkdtemp(join(tmpdir(), 'keeco-session-iso-'));
  roots.push(root);
  const path = join(root, 'owner.db');
  const db = await SqliteDatabase.open(path);
  const migrate = db.migrate.bind(db);
  const released = vi
    .spyOn(db, 'migrate')
    .mockImplementation(async (domain, version, statements, options) => {
      if (domain === 'sessions' && version > 10) return;
      await migrate(domain, version, statements, options);
    });
  await openSqliteSessionStore(db);
  released.mockRestore();
  // Another domain's column, index, trigger and cascading child on these tables.
  await db.migrate('session-iso-neighbour', 1, [
    { sql: 'ALTER TABLE session_drafts ADD COLUMN peer_binding TEXT' },
    {
      sql: "CREATE INDEX neighbour_open_idx ON sessions(tenant_id,updated_at) WHERE lifecycle='open'"
    },
    {
      sql: `CREATE TRIGGER neighbour_guard BEFORE UPDATE OF lifecycle ON sessions
        WHEN NEW.title='guarded' BEGIN SELECT RAISE(ABORT,'neighbour_guard'); END`
    },
    {
      sql: 'CREATE TABLE neighbour_children(session_id TEXT PRIMARY KEY REFERENCES sessions(id) ON DELETE CASCADE)'
    }
  ]);
  await db.transaction([
    ...[0, 2, 1].map((order) => ({
      sql: `INSERT INTO sessions(id,tenant_id,workspace_id,owner_id,title,created_at,updated_at)
        VALUES(?,'t1','w1','u1',?,?,?)`,
      params: [`s${order}`, order === 2 ? 'guarded' : `s${order}`, ms, ms + order * 1000]
    })),
    { sql: "INSERT INTO neighbour_children VALUES('s1')" },
    {
      sql: `INSERT INTO session_memberships(id,session_id,tenant_id,principal_type,principal_id,role,created_at,updated_at)
        VALUES('m1','s1','t1','human','u1','owner',?,?)`,
      params: [ms, ms + 5]
    },
    {
      sql: `INSERT INTO session_drafts(id,tenant_id,actor_id,submission_token,consumed_at,created_at,expires_at,peer_binding)
        VALUES('d1','t1','u1','token',NULL,?,?,'{"pairingId":"p1"}')`,
      params: [ms, ms + 60_000]
    },
    {
      sql: `INSERT INTO session_events(session_id,seq,event_id,source_kind,source_id,source_event_id,actor_type,actor_id,type,payload,occurred_at)
        VALUES('s1',0,'e1','session','s1','e1','human','u1','session.created','{}',?)`,
      params: [ms + 7]
    },
    {
      sql: `INSERT INTO session_inputs(id,session_id,tenant_id,input_seq,actor_type,actor_id,authority_ceiling,kind,content,status,created_at,updated_at)
        VALUES('i1','s1','t1',1,'service','delegation','{"onBehalfOf":{"userId":"u1"}}','queue','{"questionId":"q1","text":"é"}','queued',?,?)`,
      params: [ms, ms]
    },
    {
      sql: `INSERT INTO session_goals(id,session_id,tenant_id,objective,next_wake,created_at,updated_at)
        VALUES('g1','s1','t1','goal',NULL,?,?),('g2','s1','t1','goal',?,?,?)`,
      params: [ms, ms, ms + 3_600_000, ms, ms]
    },
    {
      sql: `INSERT INTO session_delegation_resources(tenant_id,session_id,resource_key,delegation_id,released_at)
        VALUES('t1','s1','held','dl1',NULL),('t1','s1','released','dl2',?)`,
      params: [ms + 9]
    }
  ]);
  return { db, path };
}

it('rebuilds legacy epoch-millisecond Session rows as ISO text and keeps their schema', async () => {
  const released = await openReleased();
  let db = released.db;
  const before = await dependents(db);
  const order = async () =>
    (await db.query("SELECT id FROM sessions WHERE tenant_id='t1' ORDER BY updated_at DESC")).rows;
  expect(await order()).toEqual([{ id: 's2' }, { id: 's1' }, { id: 's0' }]);

  const store = await openSqliteSessionStore(db);

  const version = async () =>
    (await db.query("SELECT version FROM keeco_schema_versions WHERE domain='sessions'")).rows;
  expect(await version()).toEqual([{ version: 17 }]);
  for (const [table, columns] of Object.entries(TIMESTAMPS)) {
    const declared = (
      await db.query(
        'SELECT name,type FROM pragma_table_info(?) WHERE name IN (SELECT value FROM json_each(?))',
        [table, JSON.stringify(columns)]
      )
    ).rows;
    expect(declared).toEqual(columns.map(() => expect.objectContaining({ type: 'TEXT' })));
    for (const column of columns)
      expect(
        (
          await db.query(
            `SELECT count(*) AS n FROM ${table} WHERE ${column} IS NOT NULL AND (typeof(${column})<>'text' OR ${column} NOT LIKE '____-__-__T__:__:__.___Z')`
          )
        ).rows
      ).toEqual([{ n: 0 }]);
  }
  expect((await db.query("SELECT created_at,updated_at FROM sessions WHERE id='s2'")).rows).toEqual(
    [{ created_at: iso(0), updated_at: iso(2000) }]
  );
  expect(await order()).toEqual([{ id: 's2' }, { id: 's1' }, { id: 's0' }]);
  expect(
    (await db.query('SELECT consumed_at,expires_at,peer_binding FROM session_drafts')).rows
  ).toEqual([{ consumed_at: null, expires_at: iso(60_000), peer_binding: '{"pairingId":"p1"}' }]);
  expect((await db.query('SELECT occurred_at,delegation_id FROM session_events')).rows).toEqual([
    { occurred_at: iso(7), delegation_id: null }
  ]);
  const admissionColumns = async () =>
    (
      await db.query(
        'SELECT id,created_at,quota_owner,answer_question_id,content_bytes FROM session_inputs'
      )
    ).rows;
  expect(await admissionColumns()).toEqual([
    {
      id: 'i1',
      created_at: iso(0),
      quota_owner: 'u1',
      answer_question_id: 'q1',
      content_bytes: Buffer.byteLength('{"questionId":"q1","text":"é"}')
    }
  ]);
  expect((await db.query('SELECT id,next_wake FROM session_goals ORDER BY id')).rows).toEqual([
    { id: 'g1', next_wake: null },
    { id: 'g2', next_wake: iso(3_600_000) }
  ]);
  expect(
    (await db.query('SELECT resource_key,released_at FROM session_delegation_resources ORDER BY 1'))
      .rows
  ).toEqual([
    { resource_key: 'held', released_at: null },
    { resource_key: 'released', released_at: iso(9) }
  ]);
  expect(await store.getSession({ tenantId: 't1' }, 's1')).toMatchObject({
    createdAt: new Date(ms),
    updatedAt: new Date(ms + 1000)
  });

  expect(await dependents(db)).toEqual(upgraded(before));
  expect((await db.query('SELECT session_id FROM neighbour_children')).rows).toEqual([
    { session_id: 's1' }
  ]);
  expect((await db.query('PRAGMA foreign_key_check')).rows).toEqual([]);
  await expect(
    db.query("UPDATE sessions SET lifecycle='archived' WHERE id='s2'")
  ).rejects.toThrow();
  await db.query("DELETE FROM sessions WHERE id='s1'");
  expect((await db.query('SELECT session_id FROM neighbour_children')).rows).toEqual([]);

  for (let reopen = 0; reopen < 2; reopen++) {
    await db.close();
    db = await SqliteDatabase.open(released.path);
    const applied = vi.spyOn(db, 'migrate');
    await openSqliteSessionStore(db);
    expect(await version()).toEqual([{ version: 17 }]);
    expect(await admissionColumns()).toEqual([expect.objectContaining({ content_bytes: 31 })]);
    expect(await dependents(db)).toEqual(upgraded(before));
    expect(
      (
        await db.query(
          "SELECT count(*) AS n FROM keeco_domain_migrations WHERE domain='sessions' AND version>10"
        )
      ).rows
    ).toEqual([{ n: 7 }]);
    expect(applied.mock.calls.some(([domain, step]) => domain === 'sessions' && step === 11)).toBe(
      false
    );
  }
  await db.close();
});

it('creates a fresh database with ISO text timestamps', async () => {
  const root = await mkdtemp(join(tmpdir(), 'keeco-session-iso-fresh-'));
  roots.push(root);
  const db = await SqliteDatabase.open(join(root, 'owner.db'));
  const store = await openSqliteSessionStore(db);
  const created = await store.createSession({
    sessionId: 'fresh',
    tenantId: 't1',
    workspaceId: 'w1',
    ownerType: 'human',
    ownerId: 'u1',
    title: 'fresh',
    now: new Date(ms)
  });
  expect(created.createdAt).toEqual(new Date(ms));
  const [row] = (await db.query("SELECT created_at,updated_at FROM sessions WHERE id='fresh'"))
    .rows;
  // updated_at comes from the storage clock, created_at from the caller.
  expect(row).toEqual({ created_at: iso(0), updated_at: created.updatedAt.toISOString() });
  await db.close();
});
