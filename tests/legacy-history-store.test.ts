import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { SqliteDatabase, sqliteEngine } from '@keeco/storage';
import { MatterHistoryReader, MatterHistoryStore } from '@keeco/legacy-history';

let root: string;
let db: SqliteDatabase;
let reader: MatterHistoryReader;
const actor = { tenantId: 'tenant-a', userId: 'user-a' };
const at = '2026-01-01T00:00:00.000Z';

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'keeco-legacy-history-'));
  db = await SqliteDatabase.open(join(root, 'isolated.sqlite'));
  for (const sql of [
    `CREATE TABLE matters(id TEXT, tenant_id TEXT, kind TEXT, title TEXT, description TEXT,
      fact_revision INTEGER, accountable_owner_type TEXT, accountable_owner_id TEXT,
      business_object_refs TEXT, policy_refs TEXT, closure_policy_ref TEXT, state TEXT,
      created_at TEXT, updated_at TEXT, row_version INTEGER, priority TEXT, external INTEGER,
      tags TEXT, due_at TEXT, stages TEXT, stage_key TEXT)`,
    `CREATE TABLE matter_members(tenant_id TEXT, matter_id TEXT, principal_type TEXT,
      principal_id TEXT, role TEXT, status TEXT, joined_at TEXT)`,
    `CREATE TABLE matter_events(tenant_id TEXT, matter_id TEXT, event_id TEXT, event_type TEXT,
      sequence INTEGER, actor_type TEXT, actor_id TEXT, payload TEXT, created_at TEXT)`,
    `CREATE TABLE identity_users(tenant_id TEXT, id TEXT, display_name TEXT)`,
    'CREATE TABLE matter_message_assignments(tenant_id TEXT, matter_id TEXT, superseded_at TEXT)',
    `CREATE TABLE matter_facts(tenant_id TEXT, matter_id TEXT, kind TEXT, validity TEXT)`
  ])
    await db.query(sql);
  for (const [id, title, member] of [
    ['matter-a', '合同 100%', true],
    ['matter-b', 'Other', true],
    ['matter-c', 'Hidden', false]
  ] as const) {
    await db.query(
      `INSERT INTO matters VALUES(?,?,'general',?,'',1,'human','user-a','[]','[]','default',
        'active',?,?,1,'high',1,'["t"]',NULL,'[]','')`,
      [id, actor.tenantId, title, at, at]
    );
    await db.query(`INSERT INTO matter_members VALUES(?,?,'human',?,'owner','active',?)`, [
      actor.tenantId,
      id,
      member ? actor.userId : 'user-b',
      at
    ]);
  }
  await db.query(`INSERT INTO identity_users VALUES('tenant-a','user-a','Alice')`);
  const event = (sequence: number, type: string, payload: unknown) =>
    db.query(`INSERT INTO matter_events VALUES('tenant-a','matter-a',?,?,?,'human','user-a',?,?)`, [
      `event-${sequence}`,
      type,
      sequence,
      JSON.stringify(payload),
      at
    ]);
  await event(1, 'matter.evidence_received', {
    summary: 's',
    applications: [
      { matterId: 'matter-b', reasons: [{ fromMatter: 'matter-a', toMatter: 'matter-b' }] },
      { matterId: 'matter-b', reasons: [{ fromMatter: 'matter-c', toMatter: 'matter-b' }] },
      { matterId: 'matter-c' },
      { matterId: 'matter-b' }
    ]
  });
  await event(2, 'fact_recorded', { sourceMatterId: 'matter-c', summary: 'hidden' });
  await event(3, 'fact_recorded', { sourceMatterId: 'matter-b', summary: '最新' });
  reader = new MatterHistoryReader(new MatterHistoryStore(sqliteEngine(db)));
});

afterEach(async () => {
  await db?.close();
  await rm(root, { recursive: true, force: true });
});

it('removes every reference to a matter the reader is not an active member of', async () => {
  const events = await reader.events(actor, 'matter-a', 0, 10);
  expect(events.map((event) => JSON.parse(event.payload))).toEqual([
    {
      summary: 's',
      applications: [
        { matterId: 'matter-b', reasons: [{ fromMatter: 'matter-a', toMatter: 'matter-b' }] },
        { matterId: 'matter-b' }
      ]
    },
    { summary: 'hidden' },
    { sourceMatterId: 'matter-b', summary: '最新' }
  ]);
  await expect(reader.events(actor, 'matter-c', 0, 10)).rejects.toMatchObject({
    code: 'resource_not_found'
  });
});

it('lists and searches only member matters with their aggregates', async () => {
  const page = await reader.query(actor, {
    limit: 1,
    relationship: 'owned',
    state: '',
    keyword: '',
    cursor: ''
  });
  expect(page.items.map((item) => item.matter.id)).toEqual(['matter-b']);
  const next = await reader.query(actor, {
    limit: 1,
    relationship: 'owned',
    state: '',
    keyword: '',
    cursor: page.nextCursor
  });
  expect(next.items.map((item) => item.matter.id)).toEqual(['matter-a']);
  expect(next.items[0]).toMatchObject({
    workspace: { priority: 'high', external: true, tags: ['t'] },
    aggregates: {
      memberCount: 1,
      members: [{ id: 'user-a', displayName: 'Alice', role: 'owner' }],
      latestProgress: { type: 'fact_recorded', actorName: 'Alice', summary: '最新' }
    }
  });
  const literal = await reader.query(actor, {
    limit: 10,
    relationship: 'all',
    state: 'active',
    keyword: '100%',
    cursor: ''
  });
  expect(literal.items.map((item) => item.matter.id)).toEqual(['matter-a']);
  expect(
    (
      await reader.query(actor, {
        limit: 10,
        relationship: 'all',
        state: '',
        keyword: '1_0',
        cursor: ''
      })
    ).items
  ).toEqual([]);
  expect(await reader.stats(actor)).toEqual({
    needsAction: 0,
    inProgress: 2,
    waiting: 0,
    completedRecent: 0
  });
});
