import { mkdtemp, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { SqliteDatabase } from '@keeco/storage';
import {
  openSqliteSyncStateStore,
  type SqlSyncStateStore,
  type SyncPrincipal,
  type SyncResourceKind,
  type SyncScope
} from '@keeco/session';

/**
 * Account-claim checkpoint enumeration (A05 §4.3(c), A01 contract note).
 *
 * The claim producer must not trust a client-reported checkpoint list: an
 * under-reported list leaves the omitted cursors bound to the superseded
 * identity. `listCursors` is the server face — one principal, bounded,
 * deterministically ordered, and physically unable to reach another
 * principal's rows. Source only; executed by A05 in the isolated gate.
 */

let dir: string;
let db: SqliteDatabase;
let state: SqlSyncStateStore;

const alice: SyncPrincipal = { type: 'user', id: 'alice' };
const bob: SyncPrincipal = { type: 'user', id: 'bob' };

const scopeOf = (
  principal: SyncPrincipal,
  resourceKind: SyncResourceKind,
  resourceId: string
): SyncScope => ({ tenantId: 't1', principal, resourceKind, resourceId });

const commit = async (
  principal: SyncPrincipal,
  resourceKind: SyncResourceKind,
  resourceId: string,
  checkpointId: string,
  now: Date
): Promise<void> => {
  const outcome = await state.commitCursor(
    scopeOf(principal, resourceKind, resourceId),
    checkpointId,
    null,
    `cursor:${principal.id}:${resourceKind}:${resourceId}:${checkpointId}`,
    now
  );
  expect(outcome).toBe('committed');
};

beforeAll(async () => {
  dir = await mkdtemp(join(tmpdir(), 'keeco-sync-cursors-'));
  db = await SqliteDatabase.open(join(dir, 'cursors.db'));
  state = await openSqliteSyncStateStore(db);

  await commit(alice, 'session', 's-2', 'cp-a', new Date('2026-10-18T00:00:01.000Z'));
  await commit(alice, 'session', 's-1', 'cp-b', new Date('2026-10-18T00:00:02.000Z'));
  await commit(alice, 'document', 'd-1', 'cp-a', new Date('2026-10-18T00:00:03.000Z'));
  // The other principal's rows exist, are newer, and must still never appear.
  await commit(bob, 'session', 's-1', 'cp-b', new Date('2026-10-18T00:00:04.000Z'));
  await commit(bob, 'artifact', 'a-1', 'cp-a', new Date('2026-10-18T00:00:05.000Z'));
});

afterAll(async () => {
  await db.close();
  await rm(dir, { recursive: true, force: true });
});

describe('SyncStateStore.listCursors', () => {
  it("lists exactly one principal's cursors in a deterministic order", async () => {
    const cursors = await state.listCursors('t1', alice, 10);
    expect(
      cursors.map((entry) => [entry.resourceKind, entry.resourceId, entry.checkpointId])
    ).toEqual([
      ['document', 'd-1', 'cp-a'],
      ['session', 's-1', 'cp-b'],
      ['session', 's-2', 'cp-a']
    ]);
    expect(cursors.map((entry) => entry.updatedAt)).toEqual([
      '2026-10-18T00:00:03.000Z',
      '2026-10-18T00:00:02.000Z',
      '2026-10-18T00:00:01.000Z'
    ]);
  });

  it("never reaches another principal's or tenant's rows", async () => {
    const bobCursors = await state.listCursors('t1', bob, 10);
    expect(bobCursors.map((entry) => [entry.resourceKind, entry.resourceId])).toEqual([
      ['artifact', 'a-1'],
      ['session', 's-1']
    ]);
    expect(await state.listCursors('t1', { type: 'device', id: 'alice' }, 10)).toEqual([]);
    expect(await state.listCursors('t2', alice, 10)).toEqual([]);
  });

  it("is bounded — a truncated page is the caller's overflow signal", async () => {
    const page = await state.listCursors('t1', alice, 2);
    expect(page).toHaveLength(2);
    expect(page.map((entry) => entry.resourceKind)).toEqual(['document', 'session']);
    // A non-positive bound still asks a question the store can answer.
    expect(await state.listCursors('t1', alice, 0)).toHaveLength(1);
  });

  it('drops a cursor from the enumeration exactly when it is deleted', async () => {
    await commit(alice, 'memory', 'm-1', 'cp-a', new Date('2026-10-18T00:00:06.000Z'));
    expect((await state.listCursors('t1', alice, 10)).map((entry) => entry.resourceKind)).toContain(
      'memory'
    );
    expect(await state.deleteCursor(scopeOf(alice, 'memory', 'm-1'), 'cp-a')).toBe(true);
    expect(
      (await state.listCursors('t1', alice, 10)).map((entry) => entry.resourceKind)
    ).not.toContain('memory');
  });
});
