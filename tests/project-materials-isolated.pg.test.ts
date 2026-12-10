import { boundedTestDatabase } from './helpers/bounded-test-database.js';
import { createDocumentContentStore } from '@keeco/document';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { randomBytes } from 'node:crypto';
import { tmpdir } from 'node:os';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { loadConfig, configSchema } from '@keeco/config';
import { createPool, migrate, postgresEngine } from '@keeco/storage';
import { SqlDocumentStore, documentDigest, type DocumentActor } from '@keeco/document';
import { pgProjectMaterials, pgProjects, projectContextSnapshot } from '@keeco/session';
import { createProjectToolsAccess } from '@keeco/execution-plane';
import { buildApp } from '../apps/api/src/app.js';

const describePg = existsSync('.local/test-database.yaml') ? describe : describe.skip;
describePg('project materials pinning, context index and cross-session search', () => {
  it('enforces ownership, replays commands, pins versions and reports source drift honestly', async () => {
    const config = await loadConfig('.local/test-database.yaml');
    if (!config.database) throw Error('Dedicated test database required');
    const schema = 'materials_' + randomBytes(8).toString('hex');
    const directory = mkdtempSync(resolve(tmpdir(), 'keeco-materials-'));
    const database = boundedTestDatabase(config.database, schema);
    const pool = createPool(database, () => {});
    let api: Awaited<ReturnType<typeof buildApp>> | undefined;
    try {
      await migrate(pool, resolve('migrations'), schema);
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
          payload: { email, password: 'Isolated-material-password-123' }
        });
        expect(response.statusCode, response.body).toBe(201);
        const cookies = response.headers['set-cookie'];
        const cookie = (Array.isArray(cookies) ? cookies[0] : cookies)!.split(';')[0]!;
        const {
          rows: [user]
        } = await pool.query<{ id: string; tenant_id: string }>(
          'SELECT id,tenant_id FROM identity_users WHERE email=$1',
          [email]
        );
        return { headers: { cookie }, actor: { tenantId: user!.tenant_id, userId: user!.id } };
      }
      const owner = await register('material-owner@example.test');
      const other = await register('material-other@example.test');
      const documentActor = (who: typeof owner): DocumentActor => ({
        tenantId: who.actor.tenantId,
        userId: who.actor.userId
      });
      const created = await app.inject({
        method: 'POST',
        url: '/api/v1/projects',
        headers: owner.headers,
        payload: { name: '资料项目', description: '固定版本的资料引用', commandKey: 'create' }
      });
      expect(created.statusCode, created.body).toBe(200);
      const project = created.json().project;

      async function credential(headers = owner.headers) {
        const response = await app.inject({
          method: 'POST',
          url: '/api/v1/session-drafts',
          headers
        });
        expect(response.statusCode).toBe(201);
        return response.json().submissionToken as string;
      }
      async function startSession(text: string) {
        const response = await app.inject({
          method: 'POST',
          url: '/api/v1/session-inputs',
          headers: owner.headers,
          payload: {
            submissionToken: await credential(),
            projectId: project.id,
            text,
            kind: 'context'
          }
        });
        expect(response.statusCode, response.body).toBe(200);
        return response.json().sessionId as string;
      }
      const currentSession = await startSession('当前会话');
      const historySession = await startSession('历史调研');

      const documents = new SqlDocumentStore(
        postgresEngine(pool),
        createDocumentContentStore({ directory, s3: null })
      );
      const documentId = 'material-document-1';
      const v1 = Buffer.from('# 需求\n第一版内容：接口必须固定版本。');
      const v2 = Buffer.from('# 需求\n第二版内容：改成了按需读取。');
      async function commit(content: Buffer, key: string) {
        await documents.transact(
          documentActor(owner),
          documentId,
          key,
          documentDigest(content),
          async (tx) => {
            await tx.commit({
              id: documentId,
              version: tx.current().version + 1,
              content,
              digest: documentDigest(content),
              format: 'markdown',
              sourceName: '需求说明.md'
            });
            return null;
          }
        );
      }
      await commit(v1, 'rev-1');

      // Unauthenticated reads never reach the store.
      expect(
        (
          await app.inject({
            url: '/api/v1/projects/' + project.id + '/materials'
          })
        ).statusCode
      ).toBe(401);

      const add = (payload: Record<string, unknown>, headers = owner.headers) =>
        app.inject({
          method: 'POST',
          url: '/api/v1/projects/' + project.id + '/materials',
          headers,
          payload
        });
      // Concurrent identical commands deduplicate to one material row.
      const concurrent = await Promise.all([
        add({ documentId, commandKey: 'add-once' }),
        add({ documentId, commandKey: 'add-once' })
      ]);
      for (const response of concurrent) expect(response.statusCode, response.body).toBe(200);
      const material = concurrent[0]!.json().material;
      expect(concurrent[1]!.json().material.id).toBe(material.id);
      expect((await pool.query('SELECT id FROM project_materials')).rowCount).toBe(1);
      expect(material).toMatchObject({
        projectId: project.id,
        kind: 'document',
        documentId,
        title: '需求说明.md',
        format: 'markdown',
        pinnedVersion: 1,
        lifecycle: 'active',
        source: 'current',
        currentVersion: 1
      });
      // Same command key with different content is a conflict, not a silent re-pin.
      expect(
        (await add({ documentId: 'another-document', commandKey: 'add-once' })).statusCode
      ).toBe(409);
      // Ownership: a second account cannot list or add into this project.
      expect(
        (
          await app.inject({
            url: '/api/v1/projects/' + project.id + '/materials',
            headers: other.headers
          })
        ).statusCode
      ).toBe(403);
      expect((await add({ documentId, commandKey: 'foreign' }, other.headers)).statusCode).toBe(
        403
      );
      // Unknown documents are refused before any row is written.
      expect((await add({ documentId: 'does-not-exist', commandKey: 'missing' })).statusCode).toBe(
        403
      );
      expect((await pool.query('SELECT id FROM project_materials')).rowCount).toBe(1);

      // The context snapshot carries the bounded index, not document bodies.
      const snapshot = await projectContextSnapshot(pgProjects(pool), owner.actor, currentSession);
      expect(snapshot).toMatchObject({
        format: 'keeco.project-context.v1',
        projectId: project.id,
        name: '资料项目',
        description: '固定版本的资料引用',
        lifecycle: 'active',
        materials: [
          {
            id: material.id,
            kind: 'document',
            title: '需求说明.md',
            pinnedVersion: 1,
            source: 'current'
          }
        ]
      });
      expect(JSON.stringify(snapshot)).not.toContain('第一版内容');
      // Other principals and unlinked sessions resolve null — no shared leakage.
      expect(
        await projectContextSnapshot(pgProjects(pool), other.actor, currentSession)
      ).toBeNull();
      expect(
        await projectContextSnapshot(pgProjects(pool), owner.actor, 'unlinked-session')
      ).toBeNull();

      // Revising the document leaves the pin at v1 and reports the drift.
      await commit(v2, 'rev-2');
      const listed = await app.inject({
        url: '/api/v1/projects/' + project.id + '/materials',
        headers: owner.headers
      });
      expect(listed.statusCode, listed.body).toBe(200);
      expect(listed.json().materials[0]).toMatchObject({
        id: material.id,
        pinnedVersion: 1,
        source: 'revised',
        currentVersion: 2
      });
      expect(
        (await projectContextSnapshot(pgProjects(pool), owner.actor, currentSession))!.materials[0]
      ).toMatchObject({ pinnedVersion: 1, source: 'revised' });

      // The tool reads the PINNED version and rechecks everything per call.
      const tools = createProjectToolsAccess(pool, documents);
      const pinnedRead = await tools.readMaterial({
        actor: owner.actor,
        sessionId: currentSession,
        materialId: material.id,
        offset: 0
      });
      expect(pinnedRead).toMatchObject({
        materialId: material.id,
        pinnedVersion: 1,
        source: 'revised',
        formatClass: 'text',
        // Characters, not Buffer bytes — the page counts decoded text.
        totalCharacters: v1.toString('utf8').length
      });
      expect(pinnedRead.text).toContain('第一版内容');
      expect(pinnedRead.text).not.toContain('第二版内容');
      // Materials of other sessions/projects are invisible to the run context.
      await expect(
        tools.readMaterial({
          actor: other.actor,
          sessionId: currentSession,
          materialId: material.id,
          offset: 0
        })
      ).rejects.toThrow('material_not_in_project');

      // Cross-session search: only the owner's member-visible items, never the
      // asking session itself, with LIKE metacharacters escaped.
      await pool.query(
        `INSERT INTO session_items(id,session_id,tenant_id,kind,audience,through_seq,payload)
         VALUES
          ('item-hit',$1,$3,'user_message','members',1,$4::jsonb),
          ('item-current',$2,$3,'user_message','members',1,$4::jsonb),
          ('item-private',$1,$3,'user_message','owner',2,$5::jsonb)`,
        [
          historySession,
          currentSession,
          owner.actor.tenantId,
          JSON.stringify({ detail: '调研结论：接口必须固定版本，进度 50% 完成。' }),
          JSON.stringify({ detail: '私密备注：固定版本。' })
        ]
      );
      const search = await pgProjectMaterials(pool).searchSessions(
        owner.actor,
        currentSession,
        '50% 完成',
        10
      );
      expect(search).toMatchObject({ project: { id: project.id } });
      if (!search || 'unavailable' in search) throw new Error('Expected project search results');
      expect(search!.hits).toHaveLength(1);
      expect(search!.hits[0]).toMatchObject({
        sessionId: historySession,
        itemId: 'item-hit',
        kind: 'user_message'
      });
      expect(search!.hits[0]!.excerpt).toContain('固定版本');
      await expect(
        pgProjectMaterials(pool).searchSessions(other.actor, currentSession, '固定版本')
      ).resolves.toBeNull();
      await expect(
        pgProjectMaterials(pool).searchSessions(owner.actor, 'unlinked-session', '固定版本')
      ).resolves.toBeNull();

      // Removing is idempotent and revokes both index and tool access.
      const remove = () =>
        app.inject({
          method: 'POST',
          url: '/api/v1/projects/' + project.id + '/materials/' + material.id + '/remove',
          headers: owner.headers
        });
      expect((await remove()).statusCode).toBe(200);
      expect((await remove()).statusCode).toBe(200);
      expect(
        (
          await app.inject({
            url: '/api/v1/projects/' + project.id + '/materials',
            headers: owner.headers
          })
        ).json().materials[0]
      ).toMatchObject({ id: material.id, lifecycle: 'removed' });
      expect(
        (await projectContextSnapshot(pgProjects(pool), owner.actor, currentSession))!.materials
      ).toEqual([]);
      await expect(
        tools.readMaterial({
          actor: owner.actor,
          sessionId: currentSession,
          materialId: material.id,
          offset: 0
        })
      ).rejects.toThrow('material_removed');

      // Re-adding after a remove re-pins the current head under the same row.
      expect((await add({ documentId, commandKey: 're-add' })).statusCode).toBe(200);
      const readded = (
        await app.inject({
          url: '/api/v1/projects/' + project.id + '/materials',
          headers: owner.headers
        })
      ).json().materials[0];
      expect(readded).toMatchObject({
        id: material.id,
        pinnedVersion: 2,
        source: 'current',
        lifecycle: 'active'
      });

      // Archived projects refuse new materials with the archive reason, while
      // the existing material stays listed and readable.
      const archived = await app.inject({
        method: 'POST',
        url: '/api/v1/projects/' + project.id + '/update',
        headers: owner.headers,
        payload: {
          expectedRevision: project.revision,
          name: '资料项目',
          description: '固定版本的资料引用',
          lifecycle: 'archived'
        }
      });
      expect(archived.statusCode, archived.body).toBe(200);
      const blocked = await add({ documentId, commandKey: 'after-archive' });
      expect(blocked.statusCode).toBe(403);
      expect(blocked.json().error.message).toContain('归档');

      // Deleting the source revisions reports the loss instead of substituting.
      await pool.query('DELETE FROM document_revisions WHERE document_id=$1', [documentId]);
      const orphaned = (
        await app.inject({
          url: '/api/v1/projects/' + project.id + '/materials',
          headers: owner.headers
        })
      ).json().materials[0];
      expect(orphaned).toMatchObject({ source: 'missing', currentVersion: null });
      await expect(
        tools.readMaterial({
          actor: owner.actor,
          sessionId: currentSession,
          materialId: material.id,
          offset: 0
        })
      ).rejects.toThrow('material_source_missing');

      // Account closure purges the material rows alongside the project.
      const closed = await app.inject({
        method: 'POST',
        url: '/api/v1/account/close',
        headers: owner.headers,
        payload: {
          currentPassword: 'Isolated-material-password-123',
          confirmation: 'close-account'
        }
      });
      expect(closed.statusCode, closed.body).toBe(200);
      for (const table of ['project_materials', 'project_material_commands'])
        expect(
          (
            await pool.query('SELECT 1 FROM ' + table + ' WHERE tenant_id=$1', [
              owner.actor.tenantId
            ])
          ).rowCount
        ).toBe(0);
    } finally {
      try {
        await api?.app.close();
      } finally {
        try {
          await pool.query('DROP SCHEMA IF EXISTS "' + schema + '" CASCADE');
        } finally {
          await pool.end();
          rmSync(directory, { recursive: true, force: true });
        }
      }
    }
  }, 120_000);
});
