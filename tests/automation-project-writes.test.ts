import { existsSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomBytes } from 'node:crypto';
import { expect, it, vi } from 'vitest';
import { configSchema } from '@keeco/config';
import { newEntityId } from '@keeco/ids';
import { SqlProjects } from '@keeco/plugins/sessions';
import { startPersonalLocal } from './helpers/warm-personal-local.js';
import { accountWorld, accountCookie } from './helpers/account-world.js';
import { isolatedHostKey } from './helpers/isolated-host-key.js';

async function projectHost(driver: 'sqlite' | 'postgres', cleanup: (() => Promise<unknown>)[]) {
  if (driver === 'postgres') {
    const { app } = await accountWorld(cleanup, 'automation_projects', {
      secrets: { masterKey: randomBytes(32).toString('base64') }
    });
    const registered = await app.inject({
      method: 'POST',
      url: '/api/v1/auth/register',
      payload: {
        email: 'automation-projects@example.test',
        password: 'Isolated-Automation-Project-123'
      }
    });
    expect(registered.statusCode, registered.body).toBe(201);
    return { app, headers: { cookie: accountCookie(registered) } };
  }
  const root = await mkdtemp(join(tmpdir(), 'keeco-automation-projects-'));
  cleanup.push(() => rm(root, { recursive: true, force: true }));
  const host = await startPersonalLocal(
    configSchema.parse({
      personal: { dataRoot: join(root, 'data') },
      artifacts: { directory: join(root, 'attachments') },
      identity: {
        mode: 'local-default',
        localOrigin: 'http://127.0.0.1',
        cookieName: 'isolated_automation_projects'
      },
      logging: { level: 'silent' }
    }),
    { hostKey: isolatedHostKey(), admissionRuns: true }
  );
  cleanup.push(() => host.close());
  const owner = await host.owners.bootstrap({ ip: '127.0.0.1', userAgent: 'automation-projects' });
  return {
    app: host.app,
    headers: {
      host: '127.0.0.1',
      origin: 'http://127.0.0.1',
      cookie: 'isolated_automation_projects=' + owner.token
    }
  };
}

for (const driver of ['sqlite', 'postgres'] as const) {
  it.skipIf(
    driver === 'postgres' &&
      !existsSync(process.env.KEECO_TEST_DATABASE_CONFIG ?? '.local/test-database.yaml')
  )(
    `${driver}: writes to a project outside the catalog page and replays its receipt after archival`,
    async () => {
      const cleanup: (() => Promise<unknown>)[] = [];
      try {
        const { app, headers } = await projectHost(driver, cleanup);
        const post = async (url: string, payload: object, status = 200) => {
          const res = await app.inject({ method: 'POST', url, headers, payload });
          expect(res.statusCode, res.body).toBe(status);
          return res.json();
        };
        const createProject = (n: number) =>
          post('/api/v1/projects', {
            name: 'Project ' + n,
            description: '',
            commandKey: 'project-' + n
          });
        const { project } = await createProject(0);
        for (let n = 1; n <= 200; n++) await createProject(n);
        const catalog = await app.inject({ url: '/api/v1/projects', headers });
        expect(catalog.statusCode, catalog.body).toBe(200);
        const ids = catalog.json().projects.map((item: { id: string }) => item.id);
        expect(ids).toHaveLength(200);
        expect(ids).not.toContain(project.id);

        const path = '/api/v1/automation-tasks';
        const definition = {
          name: 'Project reminder',
          prompt: 'Read project notes',
          projectId: project.id,
          agentId: newEntityId(),
          enabled: false,
          schedule: { kind: 'daily', time: '09:00', timezone: 'UTC' },
          idempotencyKey: 'project-write'
        };
        const first = await post(path, definition);
        expect(first.projectId).toBe(project.id);
        const patch = {
          id: first.id,
          projectId: project.id,
          patchFields: ['projectId'],
          idempotencyKey: 'project-update'
        };
        const updated = await post(path + '/update', patch);
        await post('/api/v1/projects/' + project.id + '/update', {
          name: project.name,
          description: '',
          lifecycle: 'archived',
          expectedRevision: project.revision
        });
        expect((await post(path, definition)).id).toBe(first.id);
        expect(await post(path + '/update', patch)).toEqual(updated);
        expect((await post(path, { ...definition, prompt: 'Changed' }, 409)).error.code).toBe(
          'automation_idempotency_conflict'
        );
        expect(
          (await post(path, { ...definition, idempotencyKey: 'fresh-write' }, 403)).error.code
        ).toBe('project_not_accessible');
        expect(
          (
            await post(
              path,
              { ...definition, projectId: newEntityId(), idempotencyKey: 'missing-project' },
              403
            )
          ).error.code
        ).toBe('project_not_accessible');
      } finally {
        for (const close of cleanup.reverse()) await close();
      }
    },
    120_000
  );
}

it('reports a concurrent SQLite project update without committing the task or receipt', async () => {
  const cleanup: (() => Promise<unknown>)[] = [];
  try {
    const { app, headers } = await projectHost('sqlite', cleanup);
    const post = (url: string, payload: object) =>
      app.inject({ method: 'POST', url, headers, payload });
    const tasks = '/api/v1/automation-tasks';
    for (const lifecycle of ['active', 'archived'] as const) {
      const created = await post('/api/v1/projects', {
        name: 'Concurrent ' + lifecycle,
        description: '',
        commandKey: newEntityId()
      });
      expect(created.statusCode, created.body).toBe(200);
      const { project } = created.json();
      const command = {
        projectId: project.id,
        name: 'Reminder',
        prompt: 'Read notes',
        enabled: false,
        agentId: newEntityId(),
        schedule: { kind: 'daily', time: '09:00', timezone: 'UTC' },
        idempotencyKey: newEntityId()
      };
      const original = SqlProjects.prototype.accessGuards;
      const fence = vi
        .spyOn(SqlProjects.prototype, 'accessGuards')
        .mockImplementationOnce(async function (this: SqlProjects, ...args) {
          const guard = await original.apply(this, args);
          // A second request commits after the automation has captured the original revision.
          const edit = await post('/api/v1/projects/' + project.id + '/update', {
            name: 'Updated',
            description: '',
            lifecycle,
            expectedRevision: project.revision
          });
          expect(edit.statusCode, edit.body).toBe(200);
          return guard;
        });
      try {
        const rejected = await post(tasks, command);
        expect(rejected.statusCode, rejected.body).toBe(lifecycle === 'archived' ? 403 : 409);
        expect(rejected.json().error.code).toBe(
          lifecycle === 'archived' ? 'project_not_accessible' : 'project_conflict'
        );
      } finally {
        fence.mockRestore();
      }
      const receipt = await app.inject({
        url: tasks + '/write-result?idempotencyKey=' + command.idempotencyKey,
        headers
      });
      expect(receipt.statusCode, receipt.body).toBe(200);
      expect(receipt.json()).toEqual({});
      const list = await app.inject({ url: tasks, headers });
      expect(list.statusCode, list.body).toBe(200);
      expect(
        list.json().data.some((task: { projectId: string }) => task.projectId === project.id)
      ).toBe(false);
      if (lifecycle === 'active') {
        const retried = await post(tasks, command);
        expect(retried.statusCode, retried.body).toBe(200);
        expect((await post(tasks, command)).json().id).toBe(retried.json().id);
      }
    }
  } finally {
    for (const close of cleanup.reverse()) await close();
  }
}, 120_000);
