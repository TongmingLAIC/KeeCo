import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { randomBytes } from 'node:crypto';
import { tmpdir } from 'node:os';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { loadConfig, configSchema } from '@keeco/config';
import { createPool } from '@keeco/storage';
import { isEntityId } from '@keeco/ids';
import { pgProjects, PgSessionAdmission, pgSessionStore } from '@keeco/session';
import {
  boundedTestDatabase,
  dropTestSchema,
  migrateTestSchema
} from './helpers/bounded-test-database.js';
import { buildApp } from '../apps/api/src/app.js';

const describePg = existsSync('.local/test-database.yaml') ? describe : describe.skip;
describePg('personal Projects in the actual API and admission transaction', () => {
  it('isolates owners, replays creates and first sends, and preserves sessions across project lifecycle changes', async () => {
    const config = await loadConfig('.local/test-database.yaml');
    if (!config.database) throw Error('Dedicated test database required');
    const schema = 'projects_' + randomBytes(8).toString('hex');
    const directory = mkdtempSync(resolve(tmpdir(), 'keeco-projects-'));
    const database = boundedTestDatabase(config.database, schema);
    const pool = createPool(database, () => {});
    let api: Awaited<ReturnType<typeof buildApp>> | undefined;
    try {
      await migrateTestSchema(pool, schema);
      api = await buildApp(
        configSchema.parse({
          database,
          artifacts: { directory },
          identity: { cookieName: 'keeco_' + schema },
          secrets: { masterKey: randomBytes(32).toString('base64') },
          logging: { level: 'silent' }
        })
      );
      const app = api.app;
      async function register(email: string) {
        const response = await app.inject({
          method: 'POST',
          url: '/api/v1/auth/register',
          payload: { email, password: 'Isolated-project-password-123' }
        });
        expect(response.statusCode, response.body).toBe(201);
        const cookies = response.headers['set-cookie'];
        const cookie = (Array.isArray(cookies) ? cookies[0] : cookies)!.split(';')[0]!;
        expect(cookie.startsWith('keeco_' + schema + '=')).toBe(true);
        const {
          rows: [user]
        } = await pool.query<{ id: string; tenant_id: string }>(
          'SELECT id,tenant_id FROM identity_users WHERE email=$1',
          [email]
        );
        return { headers: { cookie }, actor: { tenantId: user!.tenant_id, userId: user!.id } };
      }
      const owner = await register('project-owner@example.test');
      const other = await register('project-other@example.test');
      const input = {
        name: '个人产品发布',
        description: '研究、方案和演示',
        appearance: { kind: 'icon', value: 'rocket', color: 'purple' },
        commandKey: 'create-once'
      };
      const create = () =>
        app.inject({
          method: 'POST',
          url: '/api/v1/projects',
          headers: owner.headers,
          payload: input
        });
      expect((await app.inject({ url: '/api/v1/projects' })).statusCode).toBe(401);
      const concurrent = await Promise.all([create(), create()]);
      for (const response of concurrent) expect(response.statusCode, response.body).toBe(200);
      const project = concurrent[0]!.json().project;
      expect(isEntityId(project.id)).toBe(true);
      expect(project.appearance).toEqual(input.appearance);
      expect(concurrent[1]!.json().project.id).toBe(project.id);
      expect((await pool.query('SELECT id FROM projects')).rowCount).toBe(1);
      const changedCreate = await app.inject({
        method: 'POST',
        url: '/api/v1/projects',
        headers: owner.headers,
        payload: { ...input, name: 'changed' }
      });
      expect(changedCreate.statusCode).toBe(409);
      expect(
        (
          await app.inject({
            method: 'POST',
            url: '/api/v1/projects',
            headers: owner.headers,
            payload: { ...input, appearance: { ...input.appearance, color: 'red' } }
          })
        ).statusCode
      ).toBe(409);
      expect(
        (
          await app.inject({
            method: 'POST',
            url: '/api/v1/projects',
            headers: owner.headers,
            payload: { ...input, id: project.id }
          })
        ).statusCode
      ).toBe(400);
      expect(
        (await app.inject({ url: '/api/v1/projects/' + project.id, headers: other.headers }))
          .statusCode
      ).toBe(403);
      expect(
        (await app.inject({ url: '/api/v1/projects', headers: other.headers })).json().projects
      ).toEqual([]);

      const projects = pgProjects(pool);
      const appearanceUpdate = {
        expectedRevision: project.revision,
        name: project.name,
        description: project.description,
        lifecycle: 'active' as const,
        appearance: { kind: 'emoji' as const, value: '🚀' as const, color: 'blue' as const }
      };
      await expect(
        projects.update(other.actor, project.id, appearanceUpdate)
      ).rejects.toMatchObject({ code: 'project_denied' });
      const marked = await projects.update(owner.actor, project.id, appearanceUpdate);
      expect((await pgProjects(pool).get(owner.actor, project.id)).appearance).toEqual(
        appearanceUpdate.appearance
      );
      const renamed = await projects.update(owner.actor, project.id, {
        expectedRevision: marked.revision,
        name: project.name,
        description: project.description,
        lifecycle: 'active'
      });
      expect(renamed.appearance).toEqual(appearanceUpdate.appearance);
      project.revision = renamed.revision;
      const link = {
        provider: 'github' as const,
        connectionId: project.id,
        externalId: 'verified-external-id',
        owner: 'owner',
        repo: 'source',
        branch: 'feature/中文'
      };
      await expect(
        projects.setRepository(other.actor, project.id, project.revision, link)
      ).rejects.toMatchObject({ code: 'project_denied' });
      const links = await Promise.allSettled([
        projects.setRepository(owner.actor, project.id, project.revision, link),
        projects.setRepository(owner.actor, project.id, project.revision, link)
      ]);
      expect(links.filter((result) => result.status === 'fulfilled')).toHaveLength(1);
      expect((await projects.get(owner.actor, project.id)).repository).toEqual(link);
      expect((await pgProjects(pool).get(owner.actor, project.id)).repository).toEqual(link);
      const linked = await projects.get(owner.actor, project.id);
      await projects.setRepository(owner.actor, project.id, linked.revision, null);
      expect((await projects.get(owner.actor, project.id)).repository).toBeUndefined();
      project.revision = (await projects.get(owner.actor, project.id)).revision;

      async function credential(headers = owner.headers) {
        const response = await app.inject({
          method: 'POST',
          url: '/api/v1/session-drafts',
          headers
        });
        expect(response.statusCode).toBe(201);
        return response.json().submissionToken as string;
      }
      // Context-only uses the same real contract/service/admission without requiring a model.
      const token = await credential();
      const body = {
        submissionToken: token,
        projectId: project.id,
        text: '项目背景',
        kind: 'context'
      };
      const foreign = await app.inject({
        method: 'POST',
        url: '/api/v1/session-inputs',
        headers: other.headers,
        payload: { ...body, submissionToken: await credential(other.headers) }
      });
      expect(foreign.statusCode, foreign.body).toBe(403);
      expect((await pool.query('SELECT id FROM sessions')).rowCount).toBe(0);
      const send = () =>
        app.inject({
          method: 'POST',
          url: '/api/v1/session-inputs',
          headers: owner.headers,
          payload: body
        });
      const sends = await Promise.all([send(), send()]);
      for (const response of sends) expect(response.statusCode, response.body).toBe(200);
      const sessionId = sends[0]!.json().sessionId;
      expect(sends[1]!.json().sessionId).toBe(sessionId);
      expect((await pool.query('SELECT * FROM project_sessions')).rows).toMatchObject([
        { session_id: sessionId, project_id: project.id }
      ]);
      expect((await pool.query('SELECT id FROM session_inputs')).rowCount).toBe(1);
      expect(
        (await app.inject({ url: '/api/v1/sessions/' + sessionId, headers: owner.headers })).json()
          .session.projectId
      ).toBe(project.id);
      expect(
        (
          await app.inject({
            url: '/api/v1/projects/' + project.id + '/sessions',
            headers: owner.headers
          })
        ).json().sessions
      ).toHaveLength(1);
      const divergent = await app.inject({
        method: 'POST',
        url: '/api/v1/session-inputs',
        headers: owner.headers,
        payload: { ...body, projectId: undefined }
      });
      expect(divergent.statusCode).toBe(409);

      async function update(revision: number, lifecycle = 'archived') {
        return app.inject({
          method: 'POST',
          url: '/api/v1/projects/' + project.id + '/update',
          headers: owner.headers,
          payload: {
            expectedRevision: revision,
            name: input.name,
            description: input.description,
            lifecycle
          }
        });
      }
      const archived = await update(project.revision);
      expect(archived.statusCode, archived.body).toBe(200);
      expect((await update(project.revision, 'active')).statusCode).toBe(409);
      const retryToken = await credential();
      const rejected = await app.inject({
        method: 'POST',
        url: '/api/v1/session-inputs',
        headers: owner.headers,
        payload: { ...body, submissionToken: retryToken }
      });
      expect(rejected.statusCode).toBe(403);
      const admission = new PgSessionAdmission(pool);
      expect(
        await admission.draftIsLive(
          owner.actor.tenantId,
          owner.actor.userId,
          retryToken,
          new Date()
        )
      ).toBe(true);
      expect((await pool.query('SELECT id FROM sessions')).rowCount).toBe(1);
      // Archive preserves existing sessions and does not block already-started work.
      const existing = await app.inject({
        method: 'POST',
        url: '/api/v1/session-inputs',
        headers: owner.headers,
        payload: { submissionToken: retryToken, sessionId, text: '继续原会话', kind: 'context' }
      });
      expect(existing.statusCode, existing.body).toBe(200);
      const restored = await update(archived.json().project.revision, 'active');
      expect(restored.statusCode).toBe(200);

      const store = pgSessionStore(pool);
      const currentRevision = async () =>
        (await store.getSession({ tenantId: owner.actor.tenantId }, sessionId))!.revision;
      const revision = await currentRevision();
      const moved = await app.inject({
        method: 'POST',
        url: '/api/v1/sessions/' + sessionId + '/project',
        headers: owner.headers,
        payload: { projectId: null, expectedRevision: revision }
      });
      expect(moved.statusCode, moved.body).toBe(200);
      expect((await pool.query('SELECT * FROM project_sessions')).rowCount).toBe(0);
      await expect(
        projects.assign(owner.actor, sessionId, project.id, revision)
      ).rejects.toMatchObject({ code: 'project_conflict' });
      await projects.assign(owner.actor, sessionId, project.id, await currentRevision());
      await expect(
        projects.assign(other.actor, sessionId, null, await currentRevision())
      ).rejects.toMatchObject({ code: 'project_denied' });
      // Pending inputs are an independent reason to reject moving even before a run exists.
      const binding = (
        await pool.query<{ execution_scope: string }>(
          'SELECT execution_scope FROM sessions WHERE id=$1',
          [sessionId]
        )
      ).rows[0]!;
      const executionPool = createPool(database, () => {}, binding.execution_scope);
      const pending = await new PgSessionAdmission(executionPool)
        .accept({
          tenantId: owner.actor.tenantId,
          workspaceId: 'main',
          actor: { type: 'human', id: owner.actor.userId },
          submissionToken: await credential(),
          payloadDigest: 'pending-work',
          sessionId,
          kind: 'advance',
          content: { text: '待执行工作' },
          now: new Date()
        })
        .finally(() => executionPool.end());
      expect(pending.outcome).toBe('accepted');
      await expect(
        projects.assign(owner.actor, sessionId, null, await currentRevision())
      ).rejects.toMatchObject({ code: 'project_busy' });
      expect((await projects.list(owner.actor)).projects[0]?.sessionCount).toBe(1);
      // No resources were written into the second independent account.
      expect(
        (
          await pool.query('SELECT count(*) FROM projects WHERE tenant_id=$1', [
            other.actor.tenantId
          ])
        ).rows[0].count
      ).toBe('0');
      const otherProject = await projects.create(other.actor, {
        name: '另一个人的项目',
        description: '',
        commandKey: 'other-project'
      });
      const closed = await app.inject({
        method: 'POST',
        url: '/api/v1/account/close',
        headers: owner.headers,
        payload: { currentPassword: 'Isolated-project-password-123', confirmation: 'close-account' }
      });
      expect(closed.statusCode, closed.body).toBe(200);
      for (const table of ['projects', 'project_commands', 'project_sessions'])
        expect(
          (
            await pool.query('SELECT 1 FROM ' + table + ' WHERE tenant_id=$1', [
              owner.actor.tenantId
            ])
          ).rowCount
        ).toBe(0);
      expect((await projects.get(other.actor, otherProject.id)).name).toBe('另一个人的项目');
    } finally {
      try {
        await api?.app.close();
      } finally {
        try {
          await dropTestSchema(pool, schema);
        } finally {
          await pool.end();
          rmSync(directory, { recursive: true, force: true });
        }
      }
    }
  }, 120_000);
});
