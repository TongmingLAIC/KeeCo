import { ensureTestLocalOwner } from './helpers/local-owner.js';
import { mkdtemp, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import Fastify from 'fastify';
import { expect, it } from 'vitest';
import { newEntityId } from '@keeco/ids';
import { SqliteDatabase } from '@keeco/storage';
import type { ScopedMemoryActor } from '@keeco/execution-plane';
import { registerCoreMemoryRoutes } from '../apps/api/src/core-memory.js';
import { openSqliteCoreMemory } from './helpers/local-stores.js';

it('serves a bounded revision index and one authorized version without weakening erasure or authentication', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'keeco-memory-history-routes-'));
  const db = await SqliteDatabase.open(join(directory, 'isolated.sqlite'));
  const owner = await ensureTestLocalOwner(db);
  const userId = owner.userId;
  const tenantId = owner.tenantId;
  const otherId = newEntityId();
  const scope = { kind: 'personal' as const, id: owner.ownerId };
  const actor = { user: { id: userId, tenantId } };
  const memory = await openSqliteCoreMemory(db, async (source: ScopedMemoryActor) =>
    'user' in source && source.user.id === userId
      ? [{ ...scope, label: '个人记忆', writable: true }]
      : []
  );
  const app = Fastify();
  app.addHook('onRequest', async (request) => {
    const identity =
      request.headers.authorization === 'Bearer fixture-owner'
        ? userId
        : request.headers.authorization === 'Bearer fixture-other'
          ? otherId
          : null;
    if (identity)
      Object.defineProperty(request, 'sessionPrincipal', {
        value: { user: { id: identity, tenantId } }
      });
  });
  try {
    for (const text of ['第一版原文', '第二版原文', '第三版原文']) {
      await memory.saveDocument(actor, {
        scope,
        commandId: newEntityId(),
        memory: { text },
        enabled: true,
        private: true
      });
    }
    registerCoreMemoryRoutes(app, memory);
    const write = (path: string, text: string) =>
      app.inject({
        method: 'POST',
        url: `/api/v1/memory/${path}`,
        headers: { authorization: 'Bearer fixture-owner' },
        payload: { scope, commandId: newEntityId(), memory: { text } }
      });
    expect((await write('document', '忆'.repeat(1_000_001))).statusCode).toBe(400);
    expect((await write('document', 'x'.repeat(4_100_000))).statusCode).toBe(413);
    expect((await write('records/forget', 'x'.repeat(1_048_576))).statusCode).toBe(413);
    const base = `/api/v1/memory/document/history`;
    const query = `kind=personal&id=${scope.id}`;
    const read = (suffix: string, identity = 'fixture-owner') =>
      app.inject({
        url: `${base}${suffix}`,
        headers: { authorization: `Bearer ${identity}` }
      });
    expect((await app.inject(`${base}/index?${query}`)).statusCode).toBe(401);
    const first = await read(`/index?${query}&limit=2`);
    expect(first.statusCode).toBe(200);
    expect(first.headers['cache-control']).toBe('private, no-store');
    expect(first.json().items.map((row: { revision: number }) => row.revision)).toEqual([3, 2]);
    expect(first.body).not.toContain('原文');
    expect(first.json().nextBeforeRevision).toBe(2);
    const high = await read(`/index?${query}&limit=2&beforeRevision=${Number.MAX_SAFE_INTEGER}`);
    expect(high.json()).toEqual(first.json());
    const older = await read(`/index?${query}&beforeRevision=2&limit=2`);
    expect(older.json()).toMatchObject({ items: [{ revision: 1 }], nextBeforeRevision: null });
    expect((await read(`/index?${query}&limit=bad`)).statusCode).toBe(400);
    expect((await read(`/index?${query}&accountId=${userId}`)).statusCode).toBe(400);
    expect((await read(`/version?${query}&revision=2`)).json().version.memory.text).toBe(
      '第二版原文'
    );
    expect((await read(`/version?${query}&revision=99`)).statusCode).toBe(404);
    expect((await read(`/version?${query}&revision=${Number.MAX_SAFE_INTEGER}`)).statusCode).toBe(
      404
    );
    expect((await read(`/version?${query}&revision=2`, 'fixture-other')).statusCode).toBe(403);
    expect((await read(`/index?${query}`, 'fixture-other')).statusCode).toBe(403);
    await memory.forget(actor, { scope, commandId: newEntityId() });
    const forgotten = await read(`/version?${query}&revision=2`);
    expect(forgotten.json()).toMatchObject({ version: { erased: true, memory: { text: '' } } });
    expect(forgotten.body).not.toContain('第二版原文');
  } finally {
    await app.close();
    memory.close();
    await memory.drain();
    await db.close();
    await rm(directory, { recursive: true, force: true });
  }
});
