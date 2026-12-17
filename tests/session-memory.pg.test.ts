import Fastify from 'fastify';
import { randomBytes } from 'node:crypto';
import { existsSync } from 'node:fs';
import { afterEach, describe, expect, it } from 'vitest';
import { loadConfig } from '@keeco/config';
import { createPool, postgresEngine } from '@keeco/storage';
import { pgSessionStore } from '@keeco/session';
import { registerSessionMemoryRoutes } from '../apps/api/src/session-memory.js';
import {
  dropTestSchema,
  migrateTestSchema,
  testDatabaseConfigPath
} from './helpers/bounded-test-database.js';
const TENANT = 'session-note-tenant',
  WORKSPACE = 'default',
  OWNER = 'note-owner';
const cleanup: (() => Promise<unknown>)[] = [];
afterEach(async () => {
  for (const close of cleanup.splice(0).reverse()) await close();
});
const suite = existsSync(testDatabaseConfigPath) ? describe : describe.skip;
suite('task-owned Session notes', () => {
  it('keeps Session notes separate and denies readers without current history access', async () => {
    const config = await loadConfig(testDatabaseConfigPath);
    if (!config.database) throw new Error('Test database required');
    const schema = `session_notes_${randomBytes(8).toString('hex')}`;
    const pool = createPool({ ...config.database, schema }, () => {});
    cleanup.push(async () => {
      await dropTestSchema(pool, schema);
      await pool.end();
    });
    await migrateTestSchema(pool, schema);
    const h = { pool, store: pgSessionStore(pool) };
    const session = await h.store.createSession({
      sessionId: 'session-notes',
      ownerType: 'human',
      now: new Date(),
      tenantId: TENANT,
      workspaceId: WORKSPACE,
      ownerId: OWNER,
      title: 'Notes'
    });
    const app = Fastify();
    let userId = OWNER;
    app.addHook('onRequest', async (request) => {
      request.sessionPrincipal = { user: { id: userId, tenantId: TENANT } } as never;
    });
    registerSessionMemoryRoutes(app, postgresEngine(h.pool, { detached: true }));
    try {
      const url = `/api/v1/sessions/${session.id}/memory`;
      const saved = await app.inject({
        method: 'POST',
        url,
        payload: { text: 'Session notes', expectedRevision: 1 }
      });
      expect(saved.statusCode, saved.body).toBe(200);
      expect((await app.inject({ url })).json().text).toBe('Session notes');
      expect(
        (await app.inject({ method: 'POST', url, payload: { text: 'stale', expectedRevision: 1 } }))
          .statusCode
      ).toBe(409);
      expect(
        (
          await app.inject({
            method: 'POST',
            url,
            payload: { text: 'revised', expectedRevision: 2 }
          })
        ).json()
      ).toMatchObject({ revision: 3 });
      await h.store.addMembership({
        tenantId: TENANT,
        sessionId: session.id,
        principalType: 'human',
        principalId: 'viewer',
        role: 'viewer',
        historyGrant: false,
        historyFromInputSeq: 2,
        now: new Date()
      });
      userId = 'viewer';
      expect((await app.inject({ url })).statusCode).toBe(404);
      await h.store.removeMembership(
        { tenantId: TENANT },
        session.id,
        'human',
        'viewer',
        new Date()
      );
      expect((await app.inject({ url })).statusCode).toBe(404);
      expect(
        (
          await h.pool.query(
            "SELECT source_event_id FROM session_events WHERE session_id=$1 AND type='session.memory.updated' ORDER BY seq",
            [session.id]
          )
        ).rows
      ).toEqual([
        { source_event_id: `memory:${session.id}:revision:2` },
        { source_event_id: `memory:${session.id}:revision:3` }
      ]);
    } finally {
      await app.close();
    }
  });
});
