import { boundedTestDatabase } from './helpers/bounded-test-database.js';
import { randomBytes } from 'node:crypto';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { resolve } from 'node:path';
import { expect, it } from 'vitest';
import { configSchema, loadConfig } from '@keeco/config';
import { createPool, migrate } from '@keeco/storage';
import { isEntityId, newEntityId } from '@keeco/ids';
import { pgProjects, projectContextSnapshot, pgSessionStore } from '@keeco/session';
import { PgCoreMemoryProvider } from '@keeco/execution-plane';
import { buildApp } from '../apps/api/src/app.js';

const databaseConfig = process.env.KEECO_TEST_DATABASE_CONFIG ?? '.local/test-database.yaml';
it.skipIf(!existsSync(databaseConfig)).each(['personal', 'organization'] as const)(
  'account with %s membership: project memories follow the owner destination, retain revisions and isolate owners',
  async (kind) => {
    const config = await loadConfig(databaseConfig);
    const schema = 'project_memory_' + randomBytes(8).toString('hex');
    const directory = mkdtempSync(resolve(tmpdir(), 'keeco-project-memory-'));
    const database = boundedTestDatabase(config.database!, schema);
    const organizationId = newEntityId();
    const pool = createPool(database, () => {});
    let api: Awaited<ReturnType<typeof buildApp>> | undefined;
    try {
      await migrate(pool, resolve('migrations'), schema);
      api = await buildApp(
        configSchema.parse({
          database,
          runtime: { tenantId: organizationId },
          artifacts: { directory },
          identity: { cookieName: 'keeco_' + schema },
          secrets: { masterKey: randomBytes(32).toString('base64') },
          logging: { level: 'silent' }
        })
      );
      const app = api.app;
      async function register(email: string) {
        const result = await app.inject({
          method: 'POST',
          url: '/api/v1/auth/register',
          payload: { email, password: 'Project-memory-isolated-123' }
        });
        expect(result.statusCode, result.body).toBe(201);
        const cookies = result.headers['set-cookie'];
        const cookie = (Array.isArray(cookies) ? cookies[0]! : String(cookies)).split(';')[0]!;
        const user = (
          await pool.query<{ id: string; tenant_id: string }>(
            'SELECT id,tenant_id FROM identity_users WHERE email=$1',
            [email]
          )
        ).rows[0]!;
        if (kind === 'organization') {
          const memberId = newEntityId();
          await pool.query(
            `INSERT INTO identity_users(id,tenant_id,email,display_name,status,roles,password_hash,created_at,updated_at)
             VALUES($1,$2,$3,$4,'active','["member"]','unusable:account',now(),now())`,
            [memberId, organizationId, `member-${email}`, email]
          );
          await pool.query(
            'INSERT INTO identity_account_memberships(user_id,account_id,tenant_id) VALUES($1,$2,$3)',
            [memberId, result.json().accountId, organizationId]
          );
        }
        return { headers: { cookie }, actor: { tenantId: user.tenant_id, userId: user.id } };
      }
      const owner = await register('project-memory-owner@example.test');
      const other = await register('project-memory-other@example.test');
      const projects = pgProjects(pool);
      expect(
        (await app.inject({ url: '/api/v1/projects', headers: owner.headers })).json().available
      ).toBe(true);
      const createdProject = await app.inject({
        method: 'POST',
        url: '/api/v1/projects',
        headers: owner.headers,
        payload: { name: '产品项目', description: '', commandKey: 'a' }
      });
      expect(createdProject.statusCode, createdProject.body).toBe(200);
      const a = createdProject.json().project;
      // Joining an organization never redirects personal project ownership.
      expect(
        (await pool.query('SELECT tenant_id,owner_user_id FROM projects WHERE id=$1', [a.id]))
          .rows[0]
      ).toEqual({ tenant_id: owner.actor.tenantId, owner_user_id: owner.actor.userId });
      expect(
        (await app.inject({ url: '/api/v1/projects/' + a.id + '/files', headers: owner.headers }))
          .statusCode
      ).toBe(200);
      expect(
        (await app.inject({ url: '/api/v1/projects/' + a.id + '/files', headers: other.headers }))
          .statusCode
      ).toBe(403);
      expect(
        (await app.inject({ url: '/api/v1/projects', headers: other.headers })).json().projects
      ).toEqual([]);
      const b = await projects.create(owner.actor, {
        name: '研究项目',
        description: '',
        commandKey: 'b'
      });
      const root = '/api/v1/memory/records';
      const list = (projectId: string, headers = owner.headers) =>
        app.inject({ url: root + '?kind=project&id=' + projectId, headers });
      const write = (
        projectId: string,
        commandId: string,
        changes: { id?: string; expectedRevision?: number; body?: string; enabled?: boolean } = {}
      ) =>
        app.inject({
          method: 'POST',
          url: '/api/v1/projects/' + projectId + '/memory',
          headers: owner.headers,
          payload: {
            commandId,
            expectedRevision: changes.expectedRevision ?? 0,
            memory: {
              text:
                changes.body ??
                (projectId === a.id ? '先在小范围验证，再对外发布。' : '每项结论标注来源。')
            },
            enabled: changes.enabled ?? true
          }
        });
      expect(
        (
          await app.inject({ url: '/api/v1/projects/' + a.id + '/memory', headers: owner.headers })
        ).json()
      ).toEqual({ memory: { text: '' }, revision: 0, enabled: true, updatedAt: null });
      const created = await write(a.id, 'create-a');
      expect(created.statusCode, created.body).toBe(200);
      const recordA = (await list(a.id)).json().records[0];
      expect(isEntityId(recordA.id)).toBe(true);
      expect((await write(a.id, 'create-a')).json()).toMatchObject({ revision: 1, replayed: true });
      expect((await write(a.id, 'second-create')).statusCode).toBe(409);
      expect((await list(a.id)).json().records).toHaveLength(1);
      await write(b.id, 'create-b');
      const recordB = (await list(b.id)).json().records[0];
      expect((await list(a.id, other.headers)).statusCode).toBe(403);
      expect(
        (
          await app.inject({
            method: 'POST',
            url: '/api/v1/projects/' + a.id + '/memory',
            headers: other.headers,
            payload: {
              commandId: 'foreign',
              expectedRevision: 0,
              memory: { text: 'x' }
            }
          })
        ).statusCode
      ).toBe(403);
      const scopes = (
        await app.inject({ url: '/api/v1/memory/scopes', headers: owner.headers })
      ).json().scopes;
      expect(scopes).toContainEqual(expect.objectContaining({ kind: 'personal' }));
      expect(scopes).toContainEqual(
        expect.objectContaining({ kind: 'project', id: a.id, writable: true })
      );
      expect(
        (await app.inject({ url: '/api/v1/memory/scopes', headers: other.headers }))
          .json()
          .scopes.some((s: { kind: string }) => s.kind === 'project')
      ).toBe(false);
      const credential = await app.inject({
        method: 'POST',
        url: '/api/v1/session-drafts',
        headers: owner.headers
      });
      const started = await app.inject({
        method: 'POST',
        url: '/api/v1/session-inputs',
        headers: owner.headers,
        payload: {
          submissionToken: credential.json().submissionToken,
          projectId: a.id,
          kind: 'context',
          text: '项目记忆验收'
        }
      });
      expect(started.statusCode, started.body).toBe(200);
      const sessionId = started.json().sessionId as string;
      const provider = new PgCoreMemoryProvider(pool);
      const request = { ...owner.actor, sessionId };
      expect(
        (await projectContextSnapshot(pgProjects(pool), owner.actor, sessionId))?.projectId
      ).toBe(a.id);
      expect(await projectContextSnapshot(pgProjects(pool), other.actor, sessionId)).toBeNull();
      const materials = async () => (await provider.readMaterials(request)).materials;
      expect(await materials()).toMatchObject([
        {
          source: { id: recordA.id, resourceType: 'project', revision: '1' },
          text: '先在小范围验证，再对外发布。'
        }
      ]);
      expect((await provider.readMaterials({ ...request, sessionId: null })).materials).toEqual([]);
      expect((await provider.readMaterials({ ...request, delegated: true })).materials).toEqual([]);
      await expect(provider.readMaterials({ ...other.actor, sessionId })).rejects.toThrow(
        'memory_destination_denied'
      );
      await expect(
        provider.command(
          { ...request, runId: 'unused' },
          {
            scope: 'project',
            scopeId: b.id,
            text: 'x',
            forget: false
          },
          'tool'
        )
      ).rejects.toThrow('memory_write_destination_denied');
      // CAS prevents an old editor from overwriting a newer version.
      expect(
        (
          await write(a.id, 'edit', {
            id: recordA.id,
            expectedRevision: 1,
            body: '先完成可用性测试。'
          })
        ).statusCode
      ).toBe(200);
      expect(
        (await write(a.id, 'stale', { id: recordA.id, expectedRevision: 1, body: '过时内容' }))
          .statusCode
      ).toBe(409);
      expect(await materials()).toMatchObject([
        { source: { revision: '2' }, text: '先完成可用性测试。' }
      ]);
      expect(
        (await write(a.id, 'disable', { id: recordA.id, expectedRevision: 2, enabled: false }))
          .statusCode
      ).toBe(200);
      expect(await materials()).toEqual([]);
      expect((await list(a.id)).json().records[0]).toMatchObject({ enabled: false, revision: 3 });
      expect(
        (await write(a.id, 'enable', { id: recordA.id, expectedRevision: 3 })).statusCode
      ).toBe(200);
      const store = pgSessionStore(pool);
      async function move(projectId: string | null) {
        const session = await store.getSession({ tenantId: owner.actor.tenantId }, sessionId);
        await projects.assign(owner.actor, sessionId, projectId, session!.revision);
      }
      await move(b.id);
      expect(await materials()).toMatchObject([
        { source: { id: recordB.id, resourceType: 'project' } }
      ]);
      await move(null);
      expect(await materials()).toEqual([]);
      expect((await list(a.id)).json().records[0]).toMatchObject({ id: recordA.id, enabled: true });
      await move(a.id);
      // A session with an additional audience must never inherit private project memory.
      await pool.query(
        `INSERT INTO session_memberships (session_id,tenant_id,principal_type,principal_id,status,id,role) VALUES($1,$2,'human',$3,'active',$4,'viewer')`,
        [sessionId, owner.actor.tenantId, other.actor.userId, newEntityId()]
      );
      expect(await materials()).toEqual([]);
      await pool.query('DELETE FROM session_memberships WHERE session_id=$1 AND principal_id=$2', [
        sessionId,
        other.actor.userId
      ]);
      expect(await materials()).toHaveLength(1);
      expect((await write(a.id, 'clear', { expectedRevision: 4, body: '' })).statusCode).toBe(200);
      expect(await materials()).toEqual([]);
      expect(
        (
          await app.inject({ url: '/api/v1/projects/' + a.id + '/memory', headers: owner.headers })
        ).json().memory
      ).toEqual({ text: '' });
      expect((await write(a.id, 'restore-text', { expectedRevision: 5 })).statusCode).toBe(200);
      const archived = await app.inject({
        method: 'POST',
        url: '/api/v1/projects/' + a.id + '/update',
        headers: owner.headers,
        payload: {
          expectedRevision: a.revision,
          name: a.name,
          description: '',
          lifecycle: 'archived'
        }
      });
      expect(archived.statusCode, archived.body).toBe(200);
      expect(await materials()).toEqual([]);
      expect((await list(a.id)).json().records).toHaveLength(1);
      expect((await write(a.id, 'archived-write')).statusCode).toBe(403);
      expect(
        (
          await pool.query(
            'SELECT revision FROM memory_versions WHERE record_id=$1 ORDER BY revision',
            [recordA.id]
          )
        ).rows.map((r) => r.revision)
      ).toEqual([1, 2, 3, 4, 5, 6]);
    } finally {
      await api?.app.close();
      await pool.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`);
      await pool.end();
      rmSync(directory, { recursive: true, force: true });
    }
  },
  90_000
);
