import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect, it } from 'vitest';
import { SqliteDatabase } from '@keeco/storage/local';
import { ensureTestLocalOwner } from './helpers/local-owner.js';
import {
  WhiteboardService,
  type BoardActor
} from '../packages/plugins/src/modules/whiteboard/service.js';
import { openSqliteWhiteboardStore } from '../packages/plugins/src/modules/whiteboard/store.js';

const cleanup: (() => Promise<unknown>)[] = [];
afterEach(async () => {
  for (const close of cleanup.splice(0).reverse()) await close();
});
async function world() {
  const root = await mkdtemp(join(tmpdir(), 'keeco-board-policy-'));
  cleanup.push(() => rm(root, { recursive: true, force: true }));
  const db = await SqliteDatabase.open(join(root, 'isolated.sqlite'));
  cleanup.push(() => db.close());
  const owner = await ensureTestLocalOwner(db);
  const actor: BoardActor = { ownerId: owner.ownerId, source: 'human' };
  const store = await openSqliteWhiteboardStore(db);
  await db.query(
    'CREATE TABLE isolated_board_policy(permission TEXT PRIMARY KEY, enabled INTEGER NOT NULL)'
  );
  for (const permission of [
    'whiteboard.read',
    'whiteboard.create',
    'whiteboard.edit',
    'whiteboard.notes',
    'whiteboard.share',
    'whiteboard.export'
  ])
    await db.query('INSERT INTO isolated_board_policy VALUES(?,1)', [permission]);
  const service = new WhiteboardService(store, {
    application: async <T>(_actor: BoardActor, permission: string, action: () => Promise<T>) =>
      db.withCommitGuard(
        [
          {
            sql: 'SELECT 1 FROM isolated_board_policy WHERE permission=? AND enabled=1',
            params: [permission],
            expectRows: 1
          }
        ],
        async () => {
          await db.query('SELECT 1');
          const result = await action();
          await db.query('SELECT 1');
          return result;
        }
      )
  });
  cleanup.push(() => service.dispose());
  const deny = (permission: string) =>
    db.query('UPDATE isolated_board_policy SET enabled=0 WHERE permission=?', [permission]);
  return { db, actor, store, service, deny };
}
it('refuses list and creation under current application policy', async () => {
  const w = await world();
  await w.deny('whiteboard.read');
  await expect(w.service.list(w.actor)).rejects.toThrow();
  await w.deny('whiteboard.create');
  await expect(w.service.create(w.actor, 'Denied')).rejects.toThrow();
  expect(await w.store.list(w.actor.ownerId)).toEqual([]);
});
it('does not disclose a board when read permission changes during its awaited read', async () => {
  const w = await world();
  const board = await w.service.create(w.actor, 'Private');
  const read = w.store.read.bind(w.store);
  // Revoke through the store's awaited seam using a separate async context.
  let release!: () => void;
  let arrived!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  const reached = new Promise<void>((resolve) => {
    arrived = resolve;
  });
  w.store.read = async (id) => {
    const result = await read(id);
    arrived();
    await gate;
    return result;
  };
  const pending = w.service.read(w.actor, board.id);
  const result = expect(pending).rejects.toThrow();
  await reached;
  await w.deny('whiteboard.read');
  release();
  await result;
});
it('rechecks cancellation after the original awaited read before disclosure', async () => {
  const w = await world();
  const board = await w.service.create(w.actor, 'Private');
  const controller = new AbortController();
  const read = w.store.read.bind(w.store);
  w.store.read = async (id) => {
    const result = await read(id);
    controller.abort(new Error('Stopped'));
    return result;
  };
  await expect(w.service.read({ ...w.actor, signal: controller.signal }, board.id)).rejects.toThrow(
    'Stopped'
  );
});
it('requires export independently of read and rejects stale selected snapshots', async () => {
  const w = await world();
  const board = await w.service.create(w.actor, 'Export');
  expect(
    (
      await w.service.selection(
        w.actor,
        board.id,
        board.version,
        [],
        'whiteboard.export',
        async (value) => value
      )
    ).id
  ).toBe(board.id);
  await w.deny('whiteboard.export');
  await expect(
    w.service.selection(
      w.actor,
      board.id,
      board.version,
      [],
      'whiteboard.export',
      async (value) => value
    )
  ).rejects.toThrow();
  await expect(
    w.service.selection(
      w.actor,
      board.id,
      board.version + 1,
      [],
      'whiteboard.share',
      async (value) => value
    )
  ).rejects.toThrow();
});

it('refuses a late disposed service before disclosing its awaited board', async () => {
  const w = await world(),
    board = await w.service.create(w.actor, 'Private');
  const read = w.store.read.bind(w.store);
  w.store.read = async (id) => {
    const value = await read(id);
    w.service.dispose();
    return value;
  };
  await expect(w.service.read(w.actor, board.id)).rejects.toThrow();
});

it('does not disclose a page when permission is revoked during its awaited storage read', async () => {
  const w = await world();
  await w.service.create(w.actor, 'Private page');
  const list = w.store.list.bind(w.store);
  let release!: () => void;
  let arrived!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  const reached = new Promise<void>((resolve) => {
    arrived = resolve;
  });
  w.store.list = async (...args) => {
    const result = await list(...args);
    arrived();
    await gate;
    return result;
  };
  const pending = expect(w.service.listPage(w.actor, { limit: 1 })).rejects.toThrow();
  await reached;
  await w.deny('whiteboard.read');
  release();
  await pending;
});
