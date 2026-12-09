import { existsSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { randomBytes } from 'node:crypto';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { configSchema, loadConfig } from '@keeco/config';
import { createPool } from '@keeco/storage';
import { newEntityId } from '@keeco/ids';
import { pgProjects, SqlProjects, openSqliteProjects } from '@keeco/session';
import type { ProjectSessionPage } from '@keeco/contracts';
import { startPersonalLocal } from './helpers/warm-personal-local.js';
import { buildApp } from '../apps/api/src/app.js';
import {
  boundedTestDatabase,
  dropTestSchema,
  migrateTestSchema
} from './helpers/bounded-test-database.js';

for (const driver of ['sqlite', 'postgres'] as const) {
  const test = driver === 'postgres' && !existsSync('.local/test-database.yaml') ? it.skip : it;
  test(`${driver}: batches authorized project groups, pages beyond 200, and rechecks access`, async () => {
    const root = await mkdtemp(join(tmpdir(), 'keeco-project-pages-'));
    const cleanup: (() => Promise<void>)[] = [() => rm(root, { recursive: true, force: true })];
    let app: FastifyInstance;
    let headers: Record<string, string>;
    let actor: { tenantId: string; userId: string };
    let projects: Pick<SqlProjects, 'sessionPages'>;
    let otherUserId = newEntityId();
    let query: (sql: string, values: (string | number)[]) => Promise<unknown>;
    try {
      if (driver === 'sqlite') {
        const key = randomBytes(32);
        const host = await startPersonalLocal(
          configSchema.parse({
            personal: { dataRoot: join(root, 'data') },
            artifacts: { directory: join(root, 'attachments') },
            identity: {
              mode: 'local-default',
              localOrigin: 'http://127.0.0.1',
              cookieName: 'isolated_project_pages'
            },
            logging: { level: 'silent' }
          }),
          {
            admissionRuns: true,
            hostKey: {
              id: 'project-pages',
              state: async () => 'available',
              current: async () => ({ keyId: 'project-pages', key }),
              historical: async () => null,
              close: async () => {}
            }
          }
        );
        cleanup.push(() => host.close());
        app = host.app;
        const login = await host.owners.bootstrap({
          ip: '127.0.0.1',
          userAgent: 'project-pages'
        });
        headers = {
          host: '127.0.0.1',
          origin: 'http://127.0.0.1',
          cookie: `isolated_project_pages=${login.token}`
        };
        actor = { tenantId: login.owner.tenantId, userId: login.owner.userId };
        const db = host.runtime.context.sqliteDatabase;
        projects = await openSqliteProjects(db);
        query = (sql, values) => db.query(sql.replace(/\$\d+/g, '?'), values);
      } else {
        const config = await loadConfig('.local/test-database.yaml');
        if (!config.database) throw new Error('Independent test database required');
        const schema = `project_pages_${randomBytes(8).toString('hex')}`;
        const database = boundedTestDatabase(config.database, schema);
        const pool = createPool(database, () => {});
        cleanup.push(async () => {
          try {
            await dropTestSchema(pool, schema);
          } finally {
            await pool.end();
          }
        });
        await migrateTestSchema(pool, schema);
        const host = await buildApp(
          configSchema.parse({
            database,
            artifacts: { directory: join(root, 'attachments') },
            secrets: { masterKey: randomBytes(32).toString('base64') },
            identity: { cookieName: 'isolated_project_pages' },
            logging: { level: 'silent' }
          })
        );
        app = host.app;
        cleanup.push(() => host.app.close());
        const registered = await app.inject({
          method: 'POST',
          url: '/api/v1/auth/register',
          payload: {
            email: 'project-pages@example.test',
            password: 'Isolated-Project-Pages-Password-123'
          }
        });
        expect(registered.statusCode, registered.body).toBe(201);
        const cookies = registered.headers['set-cookie'];
        headers = { cookie: (Array.isArray(cookies) ? cookies[0]! : cookies!).split(';')[0]! };
        const other = await app.inject({
          method: 'POST',
          url: '/api/v1/auth/register',
          payload: {
            email: 'project-pages-other@example.test',
            password: 'Isolated-Project-Pages-Password-123'
          }
        });
        expect(other.statusCode, other.body).toBe(201);
        otherUserId = (
          await pool.query<{ id: string }>(
            "SELECT id FROM identity_users WHERE email='project-pages-other@example.test'"
          )
        ).rows[0]!.id;
        projects = pgProjects(pool);
        query = (sql, values) => pool.query(sql, values);
        const me = await app.inject({ url: '/api/v1/me', headers });
        expect(me.statusCode, me.body).toBe(200);
        actor = { tenantId: me.json().tenantId, userId: me.json().id };
      }
      const post = (url: string, payload: object) =>
        app.inject({ method: 'POST', url, headers, payload });
      const ids: string[] = [];
      for (let index = 0; index < 3; index++) {
        const created = await post('/api/v1/projects', {
          name: `Project ${index}`,
          description: '',
          commandKey: `project-pages-${index}`
        });
        expect(created.statusCode, created.body).toBe(200);
        ids.push(created.json().project.id);
      }
      const sessionIds: string[] = [];
      for (let index = 0; index < 207; index++) {
        const created = await post('/api/v1/sessions', {
          title: `Session ${index}`,
          commandKey: `project-pages-session-${index}`,
          projectId: ids[index % 2]
        });
        expect(created.statusCode, created.body).toBe(201);
        sessionIds.push(created.json().sessionId);
      }
      // Stable timestamp ties exercise cursor identity; no model/run is fabricated.
      await query('UPDATE sessions SET updated_at=$1 WHERE tenant_id=$2', [
        driver === 'sqlite' ? '2026-10-29T01:00:00.000Z' : '2026-10-29T01:00:00.123456Z',
        actor.tenantId
      ]);
      if (driver === 'postgres')
        await query('UPDATE sessions SET updated_at=$1 WHERE id=$2', [
          '2026-10-29T01:00:00.654321Z',
          sessionIds[0]!
        ]);
      await query(
        "UPDATE session_memberships SET status='removed' WHERE session_id=$1 AND principal_id=$2",
        [sessionIds[1]!, actor.userId]
      );
      await query("UPDATE sessions SET lifecycle='tombstoned' WHERE id=$1", [sessionIds[2]!]);
      const missing = newEntityId();
      const requests = [
        { projectIds: ids.slice(0, 2) },
        { projectIds: [missing] },
        { projectIds: [ids[2]!] },
        { projectIds: [ids[0]!, missing] }
      ];
      const batch = await post('/api/v1/projects/session-pages', { queries: requests });
      expect(batch.statusCode, batch.body).toBe(200);
      const pages = batch.json().pages as ProjectSessionPage[];
      expect(pages[1]).toEqual(pages[3]);
      expect(pages[1]?.ok).toBe(false);
      expect(pages[2]).toEqual({ ok: true, sessions: [] });
      expect(pages[0]?.ok).toBe(true);
      if (!pages[0]?.ok) throw new Error('Authorized group missing');
      expect(pages[0].sessions).toHaveLength(50);
      if (driver === 'postgres')
        expect(pages[0].nextCursor?.updatedAt).toBe('2026-10-29T01:00:00.123456Z');
      let current = pages[0];
      const all = [...current.sessions];
      while (current.nextCursor) {
        const response = await post('/api/v1/projects/session-pages', {
          queries: [{ projectIds: ids.slice(0, 2), before: current.nextCursor }]
        });
        expect(response.statusCode, response.body).toBe(200);
        current = response.json().pages[0];
        all.push(...current.sessions);
      }
      expect(all).toHaveLength(205);
      expect(new Set(all.map((row) => row.id)).size).toBe(205);
      expect(new Set(all.map((row) => row.projectId))).toEqual(new Set(ids.slice(0, 2)));
      expect(all.some((row) => row.id === sessionIds[1] || row.id === sessionIds[2])).toBe(false);
      expect(all[0]?.id).toBe(
        driver === 'postgres' ? sessionIds[0] : [...sessionIds].sort().reverse()[0]
      );
      await query('UPDATE projects SET owner_user_id=$1 WHERE id=$2', [otherUserId, ids[0]!]);
      const revoked = await projects.sessionPages(actor, [{ projectIds: ids.slice(0, 2) }]);
      expect(revoked[0]?.ok).toBe(false);
      await expect(
        projects.sessionPages({ ...actor, userId: newEntityId() }, [{ projectIds: [ids[1]!] }])
      ).rejects.toThrow();
      for (const queries of [
        [],
        [{ projectIds: [ids[1], ids[1]] }],
        Array.from({ length: 33 }, () => ({ projectIds: [ids[1]] })),
        [{ projectIds: [ids[1]], before: { updatedAt: 'invalid', id: missing } }]
      ])
        expect((await post('/api/v1/projects/session-pages', { queries })).statusCode).toBe(400);
      expect(
        (
          await app.inject({
            method: 'POST',
            url: '/api/v1/projects/session-pages',
            headers: driver === 'sqlite' ? { host: '127.0.0.1', origin: 'http://127.0.0.1' } : {},
            payload: { queries: [{ projectIds: [ids[1]] }] }
          })
        ).statusCode
      ).toBe(401);
    } finally {
      for (const close of cleanup.reverse()) await close();
    }
  }, 120_000);
}
