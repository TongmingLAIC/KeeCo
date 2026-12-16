import { mkdtemp, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import Fastify from 'fastify';
import { expect, it } from 'vitest';
import { MEMORY_DOCUMENT_BODY_LIMIT } from '@keeco/contracts';
import { newEntityId } from '@keeco/ids';
import { SqliteDatabase } from '@keeco/storage';
import type { ScopedMemoryActor } from '@keeco/execution-plane';
import { registerCoreMemoryRoutes } from '../apps/api/src/core-memory.js';
import { ensureTestLocalOwner } from './helpers/local-owner.js';
import { openSqliteCoreMemory } from './helpers/local-stores.js';

it('accepts a memory document of the schema limit under the host default body limit and refuses a larger body', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'keeco-memory-body-limit-'));
  const db = await SqliteDatabase.open(join(directory, 'isolated.sqlite'));
  const owner = await ensureTestLocalOwner(db);
  const scope = { kind: 'personal' as const, id: owner.ownerId };
  const memory = await openSqliteCoreMemory(db, async (source: ScopedMemoryActor) =>
    'user' in source && source.user.id === owner.userId
      ? [{ ...scope, label: '个人记忆', writable: true }]
      : []
  );
  // The host default is a form's size; the route names its own.
  const app = Fastify({ bodyLimit: 65536 });
  app.addHook('onRequest', async (request) => {
    Object.defineProperty(request, 'sessionPrincipal', {
      value: { user: { id: owner.userId, tenantId: owner.tenantId } }
    });
  });
  const save = (text: string) =>
    app.inject({
      method: 'POST',
      url: '/api/v1/memory/document',
      headers: { 'content-type': 'application/json' },
      payload: { commandId: newEntityId(), scope, memory: { text }, enabled: true }
    });
  try {
    registerCoreMemoryRoutes(app, memory);
    const large = await save('a'.repeat(300_000));
    expect(large.statusCode, large.body.slice(0, 200)).toBe(200);
    // The schema's largest text: a control character takes six bytes once escaped.
    const escaped = await save('\u0001'.repeat(1_000_000));
    expect(escaped.statusCode, escaped.body.slice(0, 200)).toBe(200);
    const oversized = await save('a'.repeat(MEMORY_DOCUMENT_BODY_LIMIT));
    expect(oversized.statusCode).toBe(413);
  } finally {
    await app.close();
    await db.close();
    await rm(directory, { recursive: true, force: true });
  }
});
