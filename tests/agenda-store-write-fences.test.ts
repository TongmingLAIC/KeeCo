import { randomBytes } from 'node:crypto';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { afterEach, expect, it } from 'vitest';
import { loadConfig } from '@keeco/config';
import { newEntityId } from '@keeco/ids';
import { createPool, pgTransaction, postgresEngine, SqliteDatabase } from '@keeco/storage';
import { createAgendaStore } from '@keeco/plugins/agenda';
import type { AgendaEvent, AgendaSource } from '@keeco/contracts';
import { ensureTestLocalOwner } from './helpers/local-owner.js';
import { boundedTestDatabase, dropTestSchema } from './helpers/bounded-test-database.js';
import { openSqliteAgendaStore } from './helpers/local-stores.js';

const cleanup: (() => Promise<unknown>)[] = [];
afterEach(async () => {
  for (const close of cleanup.splice(0).reverse()) await close();
});
async function sqliteWorld() {
  const root = await mkdtemp(join(tmpdir(), 'keeco-agenda-store-fences-'));
  cleanup.push(() => rm(root, { recursive: true, force: true }));
  const db = await SqliteDatabase.open(join(root, 'isolated.sqlite'));
  cleanup.push(() => db.close());
  const owner = (await ensureTestLocalOwner(db)).ownerId;
  return {
    owner,
    store: await openSqliteAgendaStore(db),
    reopen: async () => openSqliteAgendaStore(db),
    remove: (id: string) => db.query('DELETE FROM meeting_agenda_events WHERE id=?', [id])
  };
}
async function pgWorld() {
  const config = await loadConfig('.local/test-database.yaml');
  if (!config.database) throw new Error('isolated PG required');
  const schema = 'agenda_fence_' + randomBytes(6).toString('hex');
  const settings = boundedTestDatabase({ ...config.database, maxConnections: 2 }, schema);
  const pool = createPool(settings, () => {}),
    peer = createPool(settings, () => {});
  cleanup.push(async () => {
    await peer.end();
    try {
      await dropTestSchema(pool, schema);
    } finally {
      await pool.end();
    }
  });
  await pool.query(`CREATE SCHEMA "${schema}"`);
  // Original migration and minimal parent FK tables; this fixture tests the
  // agenda store, not account authentication or the online Web composition.
  await pool.query(
    'CREATE TABLE identity_accounts(id text PRIMARY KEY); CREATE TABLE projects(id text PRIMARY KEY)'
  );
  await pool.query(await readFile('migrations/0323_meeting_agenda.sql', 'utf8'));
  await pool.query(await readFile('migrations/0470_meeting_agenda_owner_column.sql', 'utf8'));
  const owner = newEntityId();
  await pool.query('INSERT INTO identity_accounts(id) VALUES($1)', [owner]);
  return {
    owner,
    pool,
    peer,
    store: createAgendaStore(postgresEngine(pool)),
    reopen: async () => createAgendaStore(postgresEngine(peer)),
    remove: (id: string) => pool.query('DELETE FROM meeting_agenda_events WHERE id=$1', [id])
  };
}
const source = (): AgendaSource => ({
  id: newEntityId(),
  provider: 'keeco',
  label: 'Local',
  enabled: true,
  connection: 'manual',
  createdAt: '2026-11-02T02:00:00.000Z'
});
const event = (value: AgendaSource): AgendaEvent => ({
  id: newEntityId(),
  sourceId: value.id,
  externalId: 'command:original',
  title: 'Original',
  startsAt: null,
  endsAt: null,
  joinUrl: null,
  status: 'scheduled',
  evidence: 'manual',
  observedAt: value.createdAt,
  revisionAt: value.createdAt,
  dismissedUntil: null
});

for (const [kind, world] of [
  ['sqlite', sqliteWorld],
  ['pg', pgWorld]
] as const) {
  it(`${kind}: keeps guarded writes on the original source and event, including a reopened store`, async () => {
    const w = await world(),
      s = source(),
      e = event(s);
    await w.store.saveSource(w.owner, s);
    await w.store.saveEvent(w.owner, e, { source: s, event: null });
    const changed = { ...e, title: 'Updated' };
    await w.store.saveEvent(w.owner, changed, { source: s, event: e });
    expect((await (await w.reopen()).events(w.owner))[0]).toEqual(changed);
    await expect(
      w.store.saveEvent(w.owner, { ...e, title: 'Stale' }, { source: s, event: e })
    ).rejects.toMatchObject({ code: 'agenda_write_conflict' });
    await expect(w.store.saveEvent(w.owner, e, { source: s, event: null })).rejects.toMatchObject({
      code: 'agenda_write_conflict'
    });
    expect(await w.store.events(w.owner)).toEqual([changed]);
  });
  it(`${kind}: refuses changed sources, removed events and conflicting immutable references`, async () => {
    const w = await world(),
      s = source(),
      e = event(s);
    await w.store.saveSource(w.owner, s);
    await w.store.saveEvent(w.owner, e);
    await w.store.saveSource(w.owner, { ...s, enabled: false });
    await expect(
      w.store.saveEvent(w.owner, { ...e, title: 'Stale' }, { source: s, event: e })
    ).rejects.toMatchObject({ code: 'agenda_write_conflict' });
    await w.store.saveSource(w.owner, s);
    await w.remove(e.id);
    await expect(w.store.saveEvent(w.owner, e, { source: s, event: e })).rejects.toMatchObject({
      code: 'agenda_write_conflict'
    });
    expect(await w.store.events(w.owner)).toEqual([]);
    await w.store.saveEvent(w.owner, e);
    await expect(
      w.store.saveEvent(w.owner, { ...e, externalId: 'different' })
    ).rejects.toMatchObject({ code: 'agenda_write_conflict' });
    await expect(w.store.saveEvent(newEntityId(), e)).rejects.toMatchObject({
      code: 'agenda_write_conflict'
    });
    await expect(w.store.saveSource(newEntityId(), s)).rejects.toMatchObject({
      code: 'agenda_write_conflict'
    });
    expect(await w.store.events(w.owner)).toEqual([e]);
  });
}

it('pg: rolls back earlier writes in the original transaction even when its caller catches a stale event conflict', async () => {
  const w = await pgWorld(),
    s = source(),
    e = event(s);
  await w.store.saveSource(w.owner, s);
  await w.store.saveEvent(w.owner, e);
  const concurrent = { ...e, title: 'Concurrent update' };
  await w.store.saveEvent(w.owner, concurrent);
  await expect(
    pgTransaction(w.pool, async () => {
      const changedSource = { ...s, label: 'Must roll back' };
      await w.store.saveSource(w.owner, changedSource);
      await expect(
        w.store.saveEvent(
          w.owner,
          { ...e, title: 'Stale replacement' },
          { source: changedSource, event: e }
        )
      ).rejects.toMatchObject({ code: 'agenda_write_conflict' });
    })
  ).rejects.toMatchObject({ code: 'engine_expectation_failed' });
  expect(await w.store.sources(w.owner)).toEqual([s]);
  expect(await w.store.events(w.owner)).toEqual([concurrent]);
});

it('pg: waits for the original source row and rejects its committed revocation on the same transaction reader', async () => {
  const w = await pgWorld(),
    s = source(),
    e = event(s);
  await w.store.saveSource(w.owner, s);
  const peer = await w.peer.connect();
  let result: Promise<{ error: unknown }> | undefined;
  try {
    await peer.query('BEGIN');
    const blocker = (await peer.query('SELECT pg_backend_pid() AS id')).rows[0].id as number;
    await peer.query('UPDATE meeting_agenda_sources SET body=$2::jsonb WHERE id=$1', [
      s.id,
      JSON.stringify({ ...s, enabled: false })
    ]);
    let reader = 0;
    const pending = pgTransaction(w.pool, async (client) => {
      reader = (await client.query('SELECT pg_backend_pid() AS id')).rows[0].id as number;
      await w.store.saveEvent(w.owner, e, { source: s, event: null });
    });
    // Drain both outcomes immediately, including when the blocking assertion
    // fails. The assertion below must still distinguish a successful write.
    result = pending.then(
      () => ({ error: null }),
      (error: unknown) => ({ error })
    );
    await expect
      .poll(async () =>
        reader ? (await peer.query('SELECT pg_blocking_pids($1) AS ids', [reader])).rows[0].ids : []
      )
      .toContain(blocker);
    await peer.query('COMMIT');
    expect((await result).error).toMatchObject({ code: 'agenda_write_conflict' });
    expect(await w.store.events(w.owner)).toEqual([]);
  } finally {
    await peer.query('ROLLBACK').catch(() => {});
    peer.release();
    await result;
  }
});
