import { hostPluginBinding } from './helpers/host-plugin.js';
import { randomBytes } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { newEntityId } from '@keeco/ids';
import { configSchema } from '@keeco/config';
import { sqliteProjects } from '@keeco/plugins/sessions';
import type { PersonalLocalRuntime } from '../apps/api/src/local-entry.js';
import { startPersonalLocal } from './helpers/warm-personal-local.js';

describe('personal-local project and authorization owners', () => {
  let runtime: PersonalLocalRuntime, directory: string, controlPath: string;
  const installation = async () => {
    const response = await get(controlPath);
    expect(response.statusCode, response.body).toBe(200);
    return response.json().installation;
  };
  let headers: Record<string, string>, actor: { tenantId: string; userId: string };
  const get = async (url: string) => runtime.app.inject({ url, headers });
  const post = async (url: string, payload: object) =>
    runtime.app.inject({ method: 'POST', url, headers, payload });
  beforeAll(async () => {
    directory = await mkdtemp(join(tmpdir(), 'keeco-project-tools-'));
    const key = randomBytes(32);
    runtime = await startPersonalLocal(
      configSchema.parse({
        identity: {
          mode: 'local-default',
          localOrigin: 'http://127.0.0.1',
          cookieName: 'isolated_project_tools'
        },
        personal: { dataRoot: join(directory, 'data') },
        artifacts: { directory: join(directory, 'attachments') },
        logging: { level: 'silent' }
      }),
      {
        admissionRuns: true,
        userTerminalHome: join(directory, 'home'),
        hostKey: {
          id: 'isolated-project-tools',
          state: async () => 'available',
          current: async () => ({ keyId: 'isolated-project-tools', key }),
          historical: async () => null,
          close: async () => {}
        }
      }
    );
    const bootstrap = await runtime.owners.bootstrap({
      ip: '127.0.0.1',
      userAgent: 'isolated-project-tools'
    });
    headers = {
      host: '127.0.0.1',
      origin: 'http://127.0.0.1',
      cookie: `isolated_project_tools=${bootstrap.token}`
    };
    const owner = (await runtime.owners.current())!;
    actor = { tenantId: owner.tenantId, userId: owner.userId };
    const ready = await hostPluginBinding(runtime, 'projects');
    expect(ready).not.toBeNull();
    controlPath = `/api/v1/standard-plugins/installations/${ready.installationId}`;
    expect(
      (await runtime.runtime.context.sqliteDatabase.query('SELECT id FROM identity_accounts')).rows
    ).toEqual([]);
  }, 60_000);
  afterAll(async () => {
    await runtime?.close();
    if (directory) await rm(directory, { recursive: true, force: true });
  });
  it('offers mounted personal plugins through the shared catalog and validates their composition', async () => {
    await hostPluginBinding(runtime, 'monitor');
    await hostPluginBinding(runtime, 'documents');
    const response = await get('/api/v1/session-plugins');
    expect(response.statusCode, response.body).toBe(200);
    const items = response.json().items;
    expect(items.map((item: { packageKey: string }) => item.packageKey)).toContain('office');
    expect(items.map((item: { packageKey: string }) => item.packageKey)).toContain('foundation');
    const selected = ['monitor', 'foundation', 'office'].map((key) =>
      items.find((item: { packageKey: string }) => item.packageKey === key)
    );
    for (const item of selected) {
      expect(item?.selectable, JSON.stringify(item)).toBe(true);
      expect(item.cordisDocument.product.distributionSource).toBe('bundled');
    }
    const plugins = selected.map((item) => item.selection);
    const composed = await post('/api/v1/session-plugins/compose', { plugins });
    expect(composed.statusCode, composed.body).toBe(200);
    expect(composed.json().entries).toHaveLength(3);
    expect(
      (await post('/api/v1/session-plugins/compose', { plugins: [...plugins, plugins[0]] }))
        .statusCode
    ).toBe(422);
    expect(
      (
        await post('/api/v1/session-plugins/compose', {
          plugins: [{ ...plugins[2], operations: ['unregistered.permission'] }]
        })
      ).statusCode
    ).toBe(422);
  });
  it('deduplicates concurrent project creation and rejects changed command contents', async () => {
    const payload = { name: '并发项目', description: '保存一次', commandKey: 'same-command' };
    const pair = await Promise.all([
      post('/api/v1/projects', payload),
      post('/api/v1/projects', payload)
    ]);
    expect(pair.map((r) => r.statusCode)).toEqual([200, 200]);
    expect(pair[0]!.json().project.id).toBe(pair[1]!.json().project.id);
    expect(pair[0]!.json().project.revision).toBe(1);
    expect((await post('/api/v1/projects', { ...payload, name: 'changed' })).statusCode).toBe(409);
  });
  it('refuses stale project plugin controls and preserves projects across reactivation', async () => {
    const original = await installation();
    const disabled = await post(controlPath + '/disable', {
      expectedControlVersion: original.controlVersion
    });
    expect(disabled.statusCode, disabled.body).toBe(200);
    const stopped = await installation();
    try {
      const stale = await post(controlPath + '/enable', {
        expectedControlVersion: original.controlVersion
      });
      expect(stale.statusCode, stale.body).toBe(409);
      expect(await installation()).toMatchObject({
        controlVersion: stopped.controlVersion,
        desiredState: 'disabled'
      });
      const created = await post('/api/v1/projects', {
        name: 'Denied project',
        commandKey: 'denied-project'
      });
      expect(created.statusCode, created.body).toBe(409);
      expect((await get('/api/v1/projects')).statusCode).toBe(409);
    } finally {
      const restored = await post(controlPath + '/enable', {
        expectedControlVersion: stopped.controlVersion
      });
      expect(restored.statusCode, restored.body).toBe(200);
    }
    const restored = await post('/api/v1/projects', {
      name: 'Authorized project',
      commandKey: 'restored-project'
    });
    expect(restored.statusCode, restored.body).toBe(200);
    expect((await get('/api/v1/projects')).body).not.toContain('Denied project');
  });
  it('deduplicates managed session creation and binds the project in the same commit', async () => {
    const project = (
      await post('/api/v1/projects', { name: '会话项目', commandKey: 'session-project' })
    ).json().project;
    const store = runtime.runtime.context.personalLocalSessions.store;
    const input = {
      tenantId: actor.tenantId,
      workspaceId: 'default',
      ownerType: 'human' as const,
      ownerId: actor.userId,
      title: '管理创建',
      now: new Date(),
      management: { commandKey: 'same-session-command', projectId: project.id }
    };
    const pair = await Promise.all([
      store.createSession({ ...input, sessionId: newEntityId() }),
      store.createSession({ ...input, sessionId: newEntityId() })
    ]);
    expect(pair[0]!.id).toBe(pair[1]!.id);
    const rows = (await get(`/api/v1/projects/${project.id}/sessions`)).json().sessions;
    expect(rows.map((s: { id: string }) => s.id)).toEqual([pair[0]!.id]);
    const orphanId = newEntityId();
    await expect(
      store.createSession({
        ...input,
        sessionId: orphanId,
        management: { commandKey: 'bad-project', projectId: newEntityId() }
      })
    ).rejects.toThrow('project_not_accessible');
    expect(await store.getSession({ tenantId: actor.tenantId }, orphanId)).toBeNull();
  });
  it('preserves grouping when revision conflicts or a blocking question exists', async () => {
    const projects = sqliteProjects(runtime.runtime.context.sqliteDatabase);
    const project = await projects.create(actor, {
      name: '调整归属',
      description: '',
      commandKey: 'assignment-project'
    });
    const store = runtime.runtime.context.personalLocalSessions.store;
    const session = await store.createSession({
      sessionId: newEntityId(),
      tenantId: actor.tenantId,
      workspaceId: 'default',
      ownerType: 'human',
      ownerId: actor.userId,
      title: '空闲会话',
      now: new Date()
    });
    await projects.assign(actor, session.id, project.id, session.revision);
    await expect(projects.assign(actor, session.id, null, session.revision)).rejects.toMatchObject({
      code: 'project_conflict'
    });
    expect((await projects.sessionProjects(actor, [session.id]))[session.id]).toBe(project.id);
    const latest = (await store.getSession({ tenantId: actor.tenantId }, session.id))!;
    await runtime.runtime.context.sqliteDatabase.query(
      `INSERT INTO session_questions(tenant_id,session_id,question_id,question,blocking,status,created_at) VALUES(?,?,?,?,?,'asked',?)`,
      [actor.tenantId, session.id, newEntityId(), '等待答复', 'run', new Date().toISOString()]
    );
    await expect(projects.assign(actor, session.id, null, latest.revision)).rejects.toMatchObject({
      code: 'project_busy'
    });
  });
  it('refuses inactive local-owner authority for both projects and plugin controls', async () => {
    const before = await installation();
    const db = runtime.runtime.context.sqliteDatabase;
    const projectsBefore = (await db.query('SELECT id,name FROM projects ORDER BY id')).rows;
    await db.query("UPDATE identity_users SET status='suspended' WHERE id=?", [actor.userId]);
    try {
      const creation = await post('/api/v1/projects', { name: '不可创建', commandKey: 'inactive' });
      expect.soft([401, 403], creation.body).toContain(creation.statusCode);
      const grant = await post(controlPath + '/disable', {
        expectedControlVersion: before.controlVersion
      });
      expect.soft([401, 403], grant.body).toContain(grant.statusCode);
      expect((await db.query('SELECT id,name FROM projects ORDER BY id')).rows).toEqual(
        projectsBefore
      );
    } finally {
      await db.query("UPDATE identity_users SET status='active' WHERE id=?", [actor.userId]);
    }
    expect(await installation()).toMatchObject({
      controlVersion: before.controlVersion,
      desiredState: before.desiredState
    });
    expect((await get('/api/v1/projects')).statusCode).toBe(200);
    expect((await db.query('SELECT id FROM identity_accounts')).rows).toEqual([]);
  });
});
