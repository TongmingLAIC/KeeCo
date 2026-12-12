import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect, it } from 'vitest';
import { newEntityId } from '@keeco/ids';
import { ownerItemTables } from '@keeco/execution-plane';
import { SqliteDatabase, sqliteEngine } from '@keeco/storage';
import { openLocalOwnerItems } from '../apps/api/src/local-owner-items.js';

const cleanup: (() => Promise<unknown>)[] = [];
afterEach(async () => {
  for (const close of cleanup.splice(0).reverse()) await close();
});

async function open() {
  const directory = await mkdtemp(join(tmpdir(), 'keeco-owner-items-'));
  cleanup.push(() => rm(directory, { recursive: true, force: true }));
  const db = await SqliteDatabase.open(join(directory, 'owner.sqlite'));
  cleanup.push(() => db.close());
  let now = new Date('2026-12-09T08:00:00.000Z');
  const items = await openLocalOwnerItems(db, () => now);
  return {
    db,
    items,
    at: (value: string) => {
      now = new Date(value);
    }
  };
}

const owner = { tenantId: newEntityId(), ownerId: newEntityId() };
const run = { kind: 'unattended' as const, runId: newEntityId() };
const fields = { kind: 'commitment', title: '周五前给财务回数字', nextActor: 'owner' };
const proposal = { ...fields, evidence: [{ kind: 'session_item', id: newEntityId() }] };

it.each([
  { ignored: null, checksum: '6f9df7cdb79bb28e18e24718b9190e049e921b9bba250eb25b100145c39a62dd' },
  { ignored: 3, checksum: '412db618cd9631dabb98efe01f74d7977a6ce40a28938cb0ac158c14ef371d9e' }
])('upgrades and reopens owner items with a v1 ignore count of $ignored', async (legacy) => {
  const directory = await mkdtemp(join(tmpdir(), 'keeco-owner-items-v1-'));
  cleanup.push(() => rm(directory, { recursive: true, force: true }));
  const path = join(directory, 'owner.sqlite');
  let db = await SqliteDatabase.open(path);
  cleanup.push(() => db.close());
  const engine = sqliteEngine(db);
  await db.migrate(
    'owner-items',
    1,
    ownerItemTables.flatMap((table) =>
      engine.createTable(table).map((sql) => ({
        sql: (legacy.ignored === null
          ? sql.replace(', ignored INTEGER NOT NULL', '')
          : sql
        ).replace(', reminded_at TEXT, remind_reason TEXT', '')
      }))
    )
  );
  const id = newEntityId();
  await db.query(
    `INSERT INTO owner_items(id,tenant_id,owner_id,kind,title,state,next_actor,trust,created_by,
      dedupe_key,revision,created_at,updated_at${legacy.ignored === null ? '' : ',ignored'})
      VALUES (?,?,?,'commitment','周报','open','owner','owner','owner','old',1,
        '2026-12-09','2026-12-09'${legacy.ignored === null ? '' : ',3'})`,
    [id, owner.tenantId, owner.ownerId]
  );
  const migrations = () =>
    db.query(
      'SELECT version,checksum FROM keeco_domain_migrations WHERE domain=? ORDER BY version',
      ['owner-items']
    );
  expect((await migrations()).rows).toEqual([{ version: 1, checksum: legacy.checksum }]);
  let items = await openLocalOwnerItems(db);
  expect(await items.get(owner, id)).toMatchObject({ title: '周报', ignored: legacy.ignored ?? 0 });
  const after = await migrations();
  expect(after.rows).toMatchObject([
    { version: 1, checksum: legacy.checksum },
    { version: 2 },
    { version: 3 }
  ]);
  await db.close();
  db = await SqliteDatabase.open(path);
  items = await openLocalOwnerItems(db);
  expect(await items.get(owner, id)).toMatchObject({ title: '周报', ignored: legacy.ignored ?? 0 });
  expect((await migrations()).rows).toEqual(after.rows);
});

it('refuses an unknown owner-items migration checksum', async () => {
  const { db } = await open();
  await db.query(
    "UPDATE keeco_domain_migrations SET checksum='unknown' WHERE domain='owner-items' AND version=1"
  );
  await expect(openLocalOwnerItems(db)).rejects.toMatchObject({
    code: 'sqlite_migration_checksum_mismatch'
  });
});

it('keeps another account out of an item', async () => {
  const { items } = await open();
  const item = await items.create(owner, { ...fields, commandKey: 'a' });
  expect(item).toMatchObject({ state: 'open', trust: 'owner', createdBy: 'owner', revision: 1 });
  expect(await items.create(owner, { ...fields, commandKey: 'a' })).toEqual(item);
  const stranger = { tenantId: owner.tenantId, ownerId: newEntityId() };
  expect(await items.get(stranger, item.id)).toBeNull();
  expect((await items.list(stranger)).items).toEqual([]);
  await expect(
    items.update(stranger, item.id, { expectedRevision: 1, state: 'done' }, { kind: 'owner' })
  ).rejects.toMatchObject({ code: 'owner_item_not_found' });
});

it('keeps a proposal a candidate until the owner confirms it', async () => {
  const { items, at } = await open();
  const origin = { actor: run, trust: 'member' as const, createdBy: 'triage' as const };
  const { item, created } = await items.propose(owner, proposal, origin);
  expect(created).toBe(true);
  expect(item).toMatchObject({ state: 'candidate', trust: 'member', createdBy: 'triage' });
  expect(await items.propose(owner, proposal, origin)).toMatchObject({
    created: false,
    item: { id: item.id }
  });
  expect(await items.due(owner)).toEqual([]);

  await expect(
    items.update(owner, item.id, { expectedRevision: 1, state: 'open' }, run)
  ).rejects.toMatchObject({ code: 'owner_item_change_requires_owner' });
  await expect(
    items.update(owner, item.id, { expectedRevision: 1, title: '改标题' }, run)
  ).rejects.toMatchObject({ code: 'owner_item_change_requires_owner' });

  const confirmed = await items.update(
    owner,
    item.id,
    { expectedRevision: 1, state: 'open', dueAt: '2026-12-09T20:00:00.000Z' },
    { kind: 'owner' }
  );
  expect(confirmed).toMatchObject({ state: 'open', revision: 2 });
  expect((await items.due(owner)).map(({ id }) => id)).toEqual([item.id]);
  await expect(
    items.update(owner, item.id, { expectedRevision: 1, state: 'done' }, { kind: 'owner' })
  ).rejects.toMatchObject({ code: 'owner_item_revision_conflict' });

  await expect(
    items.respond(owner, item.id, {
      expectedRevision: 2,
      response: 'later',
      until: '2026-12-09T07:00:00.000Z'
    })
  ).rejects.toMatchObject({ code: 'owner_item_invalid' });
  const later = await items.respond(owner, item.id, {
    expectedRevision: 2,
    response: 'later',
    until: '2026-12-09T12:00:00.000Z'
  });
  expect(later).toMatchObject({ revision: 3, reviewAt: '2026-12-09T12:00:00.000Z' });
  expect(await items.due(owner)).toEqual([]);
  at('2026-12-09T12:00:00.000Z');
  expect((await items.due(owner)).map(({ id }) => id)).toEqual([item.id]);
  const ignored = await items.respond(owner, item.id, { expectedRevision: 3, response: 'ignore' });
  expect(ignored.reviewAt).toBe('2026-12-10T12:00:00.000Z');
  expect(await items.due(owner)).toEqual([]);

  const waiting = await items.update(
    owner,
    item.id,
    { expectedRevision: 4, nextActor: 'other', reviewAt: '2026-12-12T01:00:00.000Z' },
    run
  );
  expect(waiting).toMatchObject({ state: 'waiting', nextActor: 'other', revision: 5 });
  const done = await items.update(
    owner,
    item.id,
    { expectedRevision: 5, state: 'done' },
    { kind: 'owner' }
  );
  expect(done.closedAt).not.toBeNull();
  await expect(
    items.update(owner, item.id, { expectedRevision: 6, title: '改标题' }, { kind: 'owner' })
  ).rejects.toMatchObject({ code: 'owner_item_closed' });
  expect((await items.get(owner, item.id))!.events.map(({ kind, actor }) => [kind, actor])).toEqual(
    [
      ['closed', 'owner'],
      ['updated', 'keebot'],
      ['responded', 'owner'],
      ['responded', 'owner'],
      ['confirmed', 'owner'],
      ['proposed', 'keebot']
    ]
  );

  const second = await items.propose(owner, { ...proposal, title: '另一件事' }, origin);
  const dismissed = await items.update(
    owner,
    second.item.id,
    { expectedRevision: 1, state: 'dismissed' },
    { kind: 'owner' }
  );
  expect(dismissed.state).toBe('dismissed');
  expect(await items.propose(owner, { ...proposal, title: '另一件事' }, origin)).toMatchObject({
    created: false,
    item: { state: 'dismissed' }
  });

  const third = await items.propose(owner, { ...proposal, title: '没人确认的事' }, origin);
  at('2026-12-18T08:00:00.000Z');
  expect((await items.list(owner)).items).toEqual([]);
  expect(await items.get(owner, third.item.id)).toMatchObject({
    state: 'expired',
    events: [{ kind: 'expired', actor: 'host' }, { kind: 'proposed' }]
  });
});

it('stops asking after three ignored reminders until the owner acts on the item', async () => {
  const { items, at } = await open();
  const owner = { tenantId: 't', ownerId: 'o' };
  let item = await items.create(owner, {
    commandKey: 'quiet',
    kind: 'follow_up',
    title: '跟进合同',
    nextActor: 'owner',
    reviewAt: '2026-12-09T09:00:00.000Z'
  });
  for (const day of ['09', '10', '11']) {
    at(`2026-12-${day}T09:00:00.000Z`);
    expect((await items.due(owner)).map(({ id }) => id)).toEqual([item.id]);
    item = await items.respond(owner, item.id, {
      expectedRevision: item.revision,
      response: 'ignore'
    });
  }
  const run = { kind: 'unattended' as const, runId: '0193e2a0-0000-7000-8000-000000000001' };
  const reminded = await items.remind(
    owner,
    item.id,
    { expectedRevision: item.revision, reason: '合同周五到期' },
    run
  );
  expect(reminded).toMatchObject({ remindReason: '合同周五到期', ignored: 3 });
  await expect(
    items.remind(owner, item.id, { expectedRevision: item.revision, reason: '再提一次' }, run)
  ).rejects.toMatchObject({ code: 'owner_item_revision_conflict' });
  item = reminded;
  at('2026-12-20T09:00:00.000Z');
  expect(item.ignored).toBe(3);
  expect(await items.due(owner)).toEqual([]);
  item = await items.update(
    owner,
    item.id,
    { expectedRevision: item.revision, reviewAt: '2026-12-20T08:00:00.000Z' },
    { kind: 'unattended', runId: '0193e2a0-0000-7000-8000-000000000001' }
  );
  expect(await items.due(owner)).toEqual([]);
  item = await items.update(
    owner,
    item.id,
    { expectedRevision: item.revision, reviewAt: '2026-12-20T08:00:00.000Z' },
    { kind: 'owner' }
  );
  expect(item.ignored).toBe(0);
  expect((await items.due(owner)).map(({ id }) => id)).toEqual([item.id]);
});
