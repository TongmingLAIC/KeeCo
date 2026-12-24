import { verifyWhiteboardListing } from './helpers/whiteboard-listing.js';
import { ensureTestLocalOwner } from './helpers/local-owner.js';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Context } from '@keeco/cordis';
import { SqliteDatabase } from '@keeco/storage/local';
import { newEntityId } from '@keeco/ids';
import { afterEach, expect, it } from 'vitest';
import Fastify from 'fastify';
import { createWhiteboardPlugin } from '@keeco/plugins/whiteboard';
import { objectBody, boardSvg, objectSvg, type BoardActor } from '@keeco/plugins/whiteboard';
import { drawingHistory } from '../packages/plugins/src/modules/whiteboard/client/history.js';
import { mountWhiteboards } from '../packages/plugins/src/modules/whiteboard/host/routes.js';
import { openSqliteWhiteboardStore } from './helpers/local-stores.js';

const cleanup: (() => Promise<unknown>)[] = [];
afterEach(async () => {
  for (const fn of cleanup.splice(0).reverse()) await fn();
});
const body = (text = '需求') =>
  objectBody.parse({ kind: 'rect', x: 10, y: 20, width: 160, height: 80, text });
async function world() {
  const rootDir = await mkdtemp(join(tmpdir(), 'keeco-whiteboard-'));
  cleanup.push(() => rm(rootDir, { recursive: true, force: true }));
  const db = await SqliteDatabase.open(join(rootDir, 'isolated.sqlite'));
  cleanup.push(() => db.close());
  const { ownerId } = await ensureTestLocalOwner(db);
  const root = new Context();
  const plugin = root.plugin(createWhiteboardPlugin(await openSqliteWhiteboardStore(db)));
  await plugin;
  cleanup.push(() => plugin.dispose());
  const actor: BoardActor = { ownerId, source: 'human' };
  const service = root.whiteboard;
  const board = await service.create(actor, '方案白板');
  const add = async (text = '需求', key = 'add') =>
    service.command(actor, board.id, {
      action: 'apply',
      batch: { key, creates: [{ ref: 'a', body: body(text) }] }
    });
  return { db, root, plugin, actor, service, board, add };
}
it('assigns UUID v7 to all objects and resolves temporary graph references atomically', async () => {
  const w = await world();
  const b = await w.service.command(w.actor, w.board.id, {
    action: 'apply',
    batch: {
      key: 'graph',
      creates: [
        { ref: 'a', body: body() },
        { ref: 'b', body: { ...body('设计'), x: 300 } },
        { ref: 'edge', body: { ...body(''), kind: 'arrow', from: 'a', to: 'b' } }
      ]
    }
  });
  for (const o of b.objects)
    expect(o.id).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
  expect(b.objects[2]?.from).toBe(b.objects[0]?.id);
  await expect(
    w.service.command(w.actor, b.id, {
      action: 'apply',
      batch: { key: 'delete', deletes: [{ id: b.objects[0]!.id, version: 2 }] }
    })
  ).rejects.toMatchObject({ statusCode: 409 });
  expect((await w.service.read(w.actor, b.id)).objects).toHaveLength(3);
});
it('merges independent concurrent changes and refuses stale writes without losing either author', async () => {
  const w = await world();
  const first = await w.add();
  await Promise.all([
    w.add('第二张便签', 'second'),
    w.service.command(w.actor, first.id, {
      action: 'apply',
      batch: {
        key: 'edit',
        updates: [{ id: first.objects[0]!.id, version: 2, body: body('人修改了') }]
      }
    })
  ]);
  const b = await w.service.read(w.actor, first.id);
  expect(b.objects.map((o) => o.text).sort()).toEqual(['人修改了', '第二张便签']);
  await expect(
    w.service.command(w.actor, first.id, {
      action: 'apply',
      batch: {
        key: 'stale',
        updates: [{ id: first.objects[0]!.id, version: 2, body: body('旧答案') }]
      }
    })
  ).rejects.toMatchObject({ statusCode: 409 });
});
it('deduplicates uncertain retries and rejects reuse of a key with different contents', async () => {
  const w = await world();
  const first = await w.add();
  const again = await w.add();
  expect(again.version).toBe(first.version);
  expect(again.objects).toHaveLength(1);
  await expect(w.add('不同内容')).rejects.toMatchObject({ statusCode: 409 });
});
it('reverts one agent group, keeps independent human changes, and refuses to erase edited nodes', async () => {
  const w = await world();
  let b = await w.add();
  b = await w.service.command(w.actor, b.id, {
    action: 'scope',
    version: b.version,
    sessionId: newEntityId(),
    ids: [b.objects[0]!.id]
  });
  const s = b.scopes[0]!;
  const agent: BoardActor = { ...w.actor, source: 'agent', scopeId: s.id, sessionId: s.sessionId };
  b = await w.service.command(agent, b.id, {
    action: 'apply',
    batch: { key: 'agent', creates: [{ ref: 'diagram', body: body('AI节点') }] }
  });
  const op = b.operations.at(-1)!;
  await w.add('后来手写', 'human');
  b = await w.service.command(w.actor, b.id, { action: 'revert', operationId: op.id, key: 'undo' });
  expect(b.objects.map((o) => o.text)).toEqual(['需求', '后来手写']);
  const redone = await w.service.command(w.actor, b.id, {
    action: 'revert',
    operationId: b.operations.at(-1)!.id,
    key: 'redo'
  });
  const restored = redone.objects.find((o) => o.text === 'AI节点')!;
  await w.service.command(w.actor, b.id, {
    action: 'apply',
    batch: {
      key: 'change-ai',
      updates: [{ id: restored.id, version: restored.version, body: body('人改了AI节点') }]
    }
  });
  await expect(
    w.service.command(w.actor, b.id, {
      action: 'revert',
      operationId: redone.operations.at(-1)!.id,
      key: 'unsafe'
    })
  ).rejects.toMatchObject({ statusCode: 409 });
});
it('enforces owner, explicit scope, source freshness and plugin disposal', async () => {
  const w = await world();
  let b = await w.add();
  await expect(w.service.read({ ...w.actor, ownerId: newEntityId() }, b.id)).rejects.toMatchObject({
    statusCode: 404
  });
  await expect(w.service.read({ ...w.actor, source: 'agent' }, b.id)).rejects.toMatchObject({
    statusCode: 403
  });
  b = await w.service.command(w.actor, b.id, {
    action: 'scope',
    version: b.version,
    sessionId: newEntityId(),
    ids: [b.objects[0]!.id]
  });
  const s = b.scopes[0]!;
  const agent: BoardActor = { ...w.actor, source: 'agent', scopeId: s.id, sessionId: s.sessionId };
  const next = await w.add('私有内容', 'private');
  const hidden = next.objects.at(-1)!;
  expect((await w.service.read(agent, b.id)).objects).toHaveLength(1);
  await expect(
    w.service.command(agent, b.id, {
      action: 'apply',
      batch: {
        key: 'escape',
        updates: [{ id: hidden.id, version: hidden.version, body: body('越界') }]
      }
    })
  ).rejects.toMatchObject({ statusCode: 403 });
  await w.service.command(w.actor, b.id, {
    action: 'apply',
    batch: {
      key: 'source-change',
      updates: [{ id: b.objects[0]!.id, version: b.objects[0]!.version, body: body('已变更') }]
    }
  });
  await expect(
    w.service.command(agent, b.id, {
      action: 'apply',
      batch: { key: 'stale-generation', creates: [{ ref: 'a', body: body() }] }
    })
  ).rejects.toMatchObject({ statusCode: 409 });
  await w.plugin.dispose();
  await expect(w.service.read(w.actor, b.id)).rejects.toMatchObject({ statusCode: 503 });
  const remount = w.root.plugin(createWhiteboardPlugin(await openSqliteWhiteboardStore(w.db)));
  await remount;
  cleanup.push(() => remount.dispose());
  expect((await w.root.whiteboard.read(w.actor, b.id)).objects).toHaveLength(2);
});
it('recovers after re-inspecting a human edit and can reference but never modify locked sources', async () => {
  const w = await world();
  let b = await w.add();
  const id = b.objects[0]!.id;
  b = await w.service.command(w.actor, b.id, {
    action: 'scope',
    version: b.version,
    sessionId: newEntityId(),
    ids: [id]
  });
  const scope = b.scopes[0]!;
  const agent: BoardActor = {
    ...w.actor,
    source: 'agent',
    sessionId: scope.sessionId,
    scopeId: scope.id
  };
  b = await w.service.command(w.actor, b.id, {
    action: 'apply',
    batch: {
      key: 'human-lock-edit',
      updates: [{ id, version: b.objects[0]!.version, body: { ...body('最新需求'), locked: true } }]
    }
  });
  await expect(
    w.service.command(agent, b.id, {
      action: 'apply',
      batch: { key: 'stale', creates: [{ ref: 'a', body: body('旧推导') }] }
    })
  ).rejects.toMatchObject({ statusCode: 409 });
  const inspected = await w.service.read(agent, b.id);
  const reads = inspected.objects.map(({ id, version }) => ({ id, version }));
  b = await w.service.command(agent, b.id, {
    action: 'apply',
    batch: { key: 'fresh', reads, creates: [{ ref: 'a', body: body('按最新需求绘图') }] }
  });
  expect(b.objects.map((o) => o.text)).toEqual(['最新需求', '按最新需求绘图']);
  await expect(
    w.service.command(agent, b.id, {
      action: 'apply',
      batch: { key: 'unlock', reads, updates: [{ ...reads[0]!, body: body('解除锁定') }] }
    })
  ).rejects.toMatchObject({ statusCode: 403 });
  b = await w.service.command(w.actor, b.id, {
    action: 'apply',
    batch: { key: 'human-next', updates: [{ ...reads[0]!, body: body('再次修改') }] }
  });
  await expect(
    w.service.command(agent, b.id, {
      action: 'apply',
      batch: { key: 'racing', reads, creates: [{ ref: 'a', body: body('过期推导') }] }
    })
  ).rejects.toMatchObject({ statusCode: 409 });
});
it('keeps illustrated notes independent and freezes their diagram source', async () => {
  const w = await world();
  let b = await w.add('<script>中文</script>');
  const ids = b.objects.map((o) => o.id);
  b = await w.service.command(w.actor, b.id, {
    action: 'note',
    version: b.version,
    ids,
    title: '图文笔记',
    key: 'note'
  });
  const note = b.notes[0]!;
  expect(note.svg).toContain('&lt;script&gt;');
  expect(note.svg).not.toContain('<script>');
  await w.service.command(w.actor, b.id, {
    action: 'editNote',
    noteId: note.id,
    version: 1,
    markdown: '# 人编辑的笔记\n\n![图示](whiteboard.svg)'
  });
  await w.add('新内容', 'new');
  b = await w.service.read(w.actor, b.id);
  expect(b.notes[0]!.markdown).toContain('人编辑的笔记');
  expect(b.notes[0]!.svg).toBe(note.svg);
  expect(b.notes[0]!.sourceVersion).toBe(2);
  expect(boardSvg(b.objects)).toContain('新内容');
});
it('requires authenticated same-origin HTTP writes and checks session sharing', async () => {
  const w = await world();
  const app = Fastify();
  cleanup.push(() => app.close());
  mountWhiteboards(
    app,
    () => w.service,
    (r) => (r.headers['x-test-actor'] === 'owner' ? w.actor.ownerId : undefined),
    async () => {
      throw Object.assign(new Error('no session access'), { statusCode: 403 });
    }
  );
  const auth = { 'x-test-actor': 'owner', origin: 'http://localhost:80' };
  expect((await app.inject({ method: 'GET', url: '/api/v1/whiteboards' })).statusCode).toBe(401);
  expect(
    (await app.inject({ method: 'GET', url: '/api/v1/whiteboards/capabilities' })).statusCode
  ).toBe(401);
  expect(
    (
      await app.inject({ method: 'GET', url: '/api/v1/whiteboards/capabilities', headers: auth })
    ).json()
  ).toEqual({ available: true });
  expect(
    (
      await app.inject({
        method: 'POST',
        url: '/api/v1/whiteboards',
        headers: { 'x-test-actor': 'owner' },
        payload: { title: 'bad' }
      })
    ).statusCode
  ).toBe(403);
  expect(
    (
      await app.inject({
        method: 'POST',
        url: '/api/v1/whiteboards',
        headers: auth,
        payload: { title: '正常白板' }
      })
    ).statusCode
  ).toBe(200);
  const b = await w.add();
  expect(
    (
      await app.inject({
        method: 'POST',
        url: `/api/v1/whiteboards/${b.id}`,
        headers: auth,
        payload: {
          action: 'scope',
          version: b.version,
          sessionId: newEntityId(),
          ids: [b.objects[0]!.id]
        }
      })
    ).statusCode
  ).toBe(403);
});

it('restores a portable graph as a new resource with new authoritative IDs', async () => {
  const w = await world();
  const oldA = newEntityId(),
    oldB = newEntityId(),
    oldEdge = newEntityId();
  const imported = await w.service.create(w.actor, '恢复白板', [
    { ...body('A'), id: oldA, version: 1 },
    { ...body('B'), id: oldB, version: 1 },
    { ...body(''), kind: 'arrow', from: oldA, to: oldB, id: oldEdge, version: 1 }
  ]);
  expect(imported.objects.every((o) => ![oldA, oldB, oldEdge].includes(o.id))).toBe(true);
  expect(imported.objects[2]!.from).toBe(imported.objects[0]!.id);
  expect(imported.objects[2]!.to).toBe(imported.objects[1]!.id);
  expect((await w.service.read(w.actor, w.board.id)).objects).toHaveLength(0);
  await expect(
    w.service.create(w.actor, '坏备份', [
      { ...body(''), kind: 'arrow', from: oldA, id: oldEdge, version: 1 }
    ])
  ).rejects.toMatchObject({ statusCode: 400 });
});

it('keeps an expired or revoked task from committing and scopes blank canvases explicitly', async () => {
  const w = await world();
  const b = await w.service.command(w.actor, w.board.id, {
    action: 'scope',
    version: 1,
    sessionId: newEntityId(),
    ids: []
  });
  const s = b.scopes[0]!;
  const controller = new AbortController();
  controller.abort();
  await expect(
    w.service.command(
      {
        ...w.actor,
        source: 'agent',
        scopeId: s.id,
        sessionId: s.sessionId,
        signal: controller.signal
      },
      b.id,
      { action: 'apply', batch: { key: 'cancelled', creates: [{ ref: 'a', body: body() }] } }
    )
  ).rejects.toBeDefined();
  expect((await w.service.read(w.actor, b.id)).objects).toHaveLength(0);
  await expect(
    w.service.command(w.actor, b.id, {
      action: 'scope',
      version: 1,
      sessionId: s.sessionId,
      ids: []
    })
  ).rejects.toMatchObject({ statusCode: 409 });
});

it('replays undo and redo against persisted compensations and clears redo after a new drawing', async () => {
  const w = await world();
  let board = await w.add('A', 'a');
  board = await w.add('B', 'b');
  const revert = async (operationId: string | undefined, key: string) => {
    expect(operationId).toBeTruthy();
    return w.service.command(w.actor, board.id, { action: 'revert', operationId, key });
  };
  board = await revert(drawingHistory(board.operations).undo, 'undo-b');
  expect(board.objects.map((o) => o.text)).toEqual(['A']);
  board = await revert(drawingHistory(board.operations).undo, 'undo-a');
  expect(board.objects).toEqual([]);
  board = await revert(drawingHistory(board.operations).redo, 'redo-a');
  board = await revert(drawingHistory(board.operations).redo, 'redo-b');
  expect(board.objects.map((o) => o.text).sort()).toEqual(['A', 'B']);
  board = await revert(drawingHistory(board.operations).undo, 'undo-b-again');
  board = await w.add('C', 'c');
  expect(drawingHistory(board.operations).redo).toBeUndefined();
  expect(board.objects.map((o) => o.text)).toEqual(['A', 'C']);
});

it('undoes and redoes consecutive edits to one object without bypassing independent changes', async () => {
  const w = await world();
  let board = await w.add();
  const original = board.objects[0]!;
  const update = async (key: string, text: string) => {
    const { id, version, ...body } = board.objects[0]!;
    return w.service.command(w.actor, board.id, {
      action: 'apply',
      batch: { key, updates: [{ id, version, body: { ...body, text } }] }
    });
  };
  board = await update('edit', '修改后');
  const revert = async (operationId: string | undefined, key: string) =>
    w.service.command(w.actor, board.id, { action: 'revert', operationId, key });
  board = await revert(drawingHistory(board.operations).undo, 'undo-edit');
  expect(board.objects[0]!.text).toBe(original.text);
  board = await revert(drawingHistory(board.operations).undo, 'undo-create');
  expect(board.objects).toEqual([]);
  board = await revert(drawingHistory(board.operations).redo, 'redo-create');
  board = await revert(drawingHistory(board.operations).redo, 'redo-edit');
  expect(board.objects[0]!.text).toBe('修改后');
  const staleUndo = drawingHistory(board.operations).undo;
  board = await update('independent-edit', '修改后');
  await expect(revert(staleUndo, 'stale')).rejects.toMatchObject({ statusCode: 409 });
});

it('persists pressure-aware strokes and keeps legacy paths unchanged in shared SVG exports', async () => {
  const { service, actor, board } = await world();
  const stroke = objectBody.parse({
    kind: 'stroke',
    x: 5,
    y: 8,
    width: 80,
    height: 40,
    brush: 'pen',
    lineWidth: 8,
    points: [
      [0, 0, 0.1],
      [20, 30, 0.8],
      [50, 10, 0.4],
      [80, 40, 0.1]
    ]
  });
  const next = await service.command(actor, board.id, {
    action: 'apply',
    batch: {
      key: 'pressure-stroke',
      creates: [{ ref: 'stroke', body: stroke }]
    }
  });
  const saved = next.objects[0]!;
  expect(saved.brush).toBe('pen');
  expect(saved.points).toEqual(stroke.points);
  const svg = objectSvg(saved, next.objects);
  expect(svg).toContain('Q');
  expect(svg).not.toMatch(/NaN|Infinity/);
  expect(svg).not.toBe(objectSvg({ ...saved, brush: 'mouse' }, next.objects));
  expect(objectSvg({ ...saved, brush: undefined }, next.objects)).toContain('M5 8 L25 38');
  expect(objectSvg({ ...saved, points: [[0, 0, 0.5]] }, [])).toContain('Z');
});

it('persists native drawing profiles through reload and renders them without rewriting legacy strokes', async () => {
  const { service, actor, board } = await world();
  const stroke = objectBody.parse({
    kind: 'stroke',
    x: 10,
    y: 20,
    width: 80,
    height: 40,
    brush: 'mouse',
    brushEngine: 'excalidraw',
    lineWidth: 4,
    points: [
      [0, 0, 0.5],
      [20, 30, 0.5],
      [50, 10, 0.5],
      [80, 40, 0.5]
    ]
  });
  const next = await service.command(actor, board.id, {
    action: 'apply',
    batch: {
      key: 'native-stroke',
      creates: [{ ref: 'stroke', body: stroke }]
    }
  });
  const loaded = await service.read(actor, board.id);
  expect(loaded.objects).toEqual(next.objects);
  expect(loaded.objects[0]).toMatchObject({ brushEngine: 'excalidraw', points: stroke.points });
  const svg = objectSvg(loaded.objects[0]!, loaded.objects);
  expect(svg).not.toMatch(/NaN|Infinity/);
  expect(svg).not.toBe(
    objectSvg({ ...loaded.objects[0]!, brushEngine: undefined }, loaded.objects)
  );
  expect(objectSvg({ ...loaded.objects[0]!, points: [[0, 0, 0.5]] }, [])).toContain('Z');
});

it('finds all boards and active session scopes beyond the old 200-row boundary', async () => {
  const w = await world();
  const store = await openSqliteWhiteboardStore(w.db);
  // world() has one original board; keep it outside this owner's list.
  await w.db.query('DELETE FROM whiteboards WHERE id=?', [w.board.id]);
  await verifyWhiteboardListing(w.service, store, w.actor, { ...w.actor, ownerId: newEntityId() });
});

it('serves bounded pages through the original authenticated route and rejects malformed cursors', async () => {
  const w = await world();
  await w.service.create(w.actor, 'Second');
  await w.service.create(w.actor, 'Third');
  const app = Fastify();
  cleanup.push(() => app.close());
  mountWhiteboards(
    app,
    () => w.service,
    (request) => (request.headers.authorization ? w.actor.ownerId : undefined),
    async () => {}
  );
  expect((await app.inject('/api/v1/whiteboards/page')).statusCode).toBe(401);
  const get = (url: string) => app.inject({ url, headers: { authorization: 'isolated-owner' } });
  const first = await get('/api/v1/whiteboards/page?limit=2');
  expect(first.statusCode).toBe(200);
  expect(first.json().items).toHaveLength(2);
  const cursor = first.json().nextCursor;
  await w.service.create(w.actor, 'New after first page');
  const second = await get(`/api/v1/whiteboards/page?limit=2&cursor=${encodeURIComponent(cursor)}`);
  expect(second.statusCode).toBe(200);
  expect(second.json().items.map((row: { id: string }) => row.id)).toEqual([w.board.id]);
  expect(second.json().nextCursor).toBeNull();
  for (const query of ['limit=0', 'limit=201', 'limit=1.5', 'cursor=invalid', 'cursor=']) {
    expect((await get(`/api/v1/whiteboards/page?${query}`)).statusCode).toBe(400);
  }
});
