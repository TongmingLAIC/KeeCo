import { randomBytes } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it, vi } from 'vitest';
import { configSchema } from '@keeco/config';
import { emptyTodoDetails } from '@keeco/contracts';
import { startPersonalLocal } from './helpers/warm-personal-local.js';
import { hostPluginBinding } from './helpers/host-plugin.js';

it.each(['desktop', 'mobile'] as const)(
  'prepares real todos on %s, shares plugin policy, preserves data and stopped state across restart',
  async (hostProfile) => {
    const root = await mkdtemp(join(tmpdir(), 'keeco-todos-default-')),
      key = randomBytes(32);
    const config = configSchema.parse({
      identity: {
        mode: 'local-default',
        localOrigin: 'http://127.0.0.1',
        cookieName: 'isolated_default_todos'
      },
      personal: { dataRoot: join(root, 'data') },
      artifacts: { directory: join(root, 'attachments') },
      logging: { level: 'silent' }
    });
    const options = {
      hostProfile,
      admissionRuns: true,
      userTerminalHome: join(root, 'home'),
      hostKey: {
        id: 'isolated',
        state: async () => 'available' as const,
        current: async () => ({ keyId: 'isolated', key }),
        historical: async () => null,
        close: async () => {}
      }
    };
    let host = await startPersonalLocal(config, options);
    try {
      const boot = await host.owners.bootstrap({ ip: '127.0.0.1', userAgent: 'isolated' });
      const headers = {
        host: '127.0.0.1',
        origin: 'http://127.0.0.1',
        cookie: `isolated_default_todos=${boot.token}`
      };
      const get = (url: string) => host.app.inject({ url, headers });
      const post = (url: string, payload: object) =>
        host.app.inject({ method: 'POST', url, headers, payload });
      await expect.poll(async () => (await get('/api/v1/personal-todos')).statusCode).toBe(200);
      const rows = (await get('/api/v1/standard-plugins/installations')).json();
      const todos = rows.find(
        (row: { revision: { packageKey: string } }) =>
          row.revision.packageKey === '@keeco/plugins/todos'
      );
      const permissions = `/api/v1/plugins/installations/${todos.installation.id}/permissions`;
      const initial = await get(permissions);
      expect(initial.statusCode, initial.body).toBe(200);
      expect(
        initial
          .json()
          .capabilities.map((c: { id: string }) => c.id)
          .sort()
      ).toEqual(['todos.create', 'todos.delete', 'todos.read', 'todos.update']);
      const installed = todos.installation;
      expect(installed.owner).toEqual({ kind: 'local-owner', id: boot.owner.ownerId });
      expect(installed.observedState).toBe('active');
      expect(host.runtime.composition.healthIssues(['keeco-personal-todos'])).toEqual([]);
      const body = { title: '准备周会', commandKey: 'todos-create' };
      const first = await post('/api/v1/personal-todos', body);
      expect(first.statusCode, first.body).toBe(200);
      const todo = first.json().todo;
      expect((await post('/api/v1/personal-todos', body)).json().todo.id).toBe(todo.id);
      expect(
        (await post('/api/v1/personal-todos', { ...body, title: '变更意图' })).statusCode
      ).toBe(409);
      const update = (completed: boolean, revision: number) =>
        post(`/api/v1/personal-todos/${todo.id}`, {
          title: '修改标题',
          completed,
          expectedRevision: revision
        });
      expect((await update(true, 1)).json().todo.revision).toBe(2);
      const controlPath = `/api/v1/standard-plugins/installations/${installed.id}`;
      const setEnabled = async (enabled: boolean) => {
        const current = (await get(controlPath)).json().installation;
        const response = await post(controlPath + (enabled ? '/enable' : '/disable'), {
          expectedControlVersion: current.controlVersion
        });
        expect(response.statusCode, response.body).toBe(200);
      };
      const warnings = vi.spyOn(host.app.log, 'warn');
      await setEnabled(false);
      if (hostProfile === 'desktop') {
        // Exercise the real background timer against this isolated disabled installation.
        await new Promise((resolve) => setTimeout(resolve, 15_100));
        expect(warnings.mock.calls.filter((call) => call.includes('plugin job failed'))).toEqual(
          []
        );
      }
      warnings.mockRestore();
      expect((await update(false, 2)).statusCode).toBe(409);
      expect((await get('/api/v1/personal-todos')).statusCode).toBe(409);
      expect(
        (await post('/api/v1/personal-todos', { title: '拒绝新增', commandKey: 'denied-create' }))
          .statusCode
      ).toBe(409);
      if (hostProfile === 'desktop') {
        const agenda = await get('/api/v1/meeting-agenda');
        expect(agenda.statusCode, agenda.body).toBe(200);
      }
      await setEnabled(true);
      expect((await update(false, 2)).json().todo.revision).toBe(3);
      const disposable = (
        await post('/api/v1/personal-todos', {
          title: '删除验证',
          commandKey: 'delete-verification'
        })
      ).json().todo;
      await setEnabled(false);
      expect(
        (await post(`/api/v1/personal-todos/${disposable.id}/delete`, { expectedRevision: 1 }))
          .statusCode
      ).toBe(409);
      await setEnabled(true);
      expect(
        (await post(`/api/v1/personal-todos/${disposable.id}/delete`, { expectedRevision: 2 }))
          .statusCode
      ).toBe(409);
      expect(
        (await post(`/api/v1/personal-todos/${disposable.id}/delete`, { expectedRevision: 1 }))
          .statusCode
      ).toBe(200);

      await setEnabled(false);
      await host.close();
      host = await startPersonalLocal(config, options);
      expect((await get('/api/v1/personal-todos')).statusCode).toBe(409);
      const current = (await get(`/api/v1/standard-plugins/installations/${installed.id}`)).json()
        .installation;
      expect(current.desiredState).toBe('disabled');
      const enabled = await post(`/api/v1/standard-plugins/installations/${installed.id}/enable`, {
        expectedControlVersion: current.controlVersion
      });
      expect(enabled.statusCode, enabled.body).toBe(200);
      await expect.poll(async () => (await get('/api/v1/personal-todos')).statusCode).toBe(200);
      expect((await get('/api/v1/personal-todos')).json().todos).toEqual([
        expect.objectContaining({ id: todo.id, title: '修改标题', completed: false, revision: 3 })
      ]);
      expect((await get(permissions)).json().capabilities.map((c: { id: string }) => c.id)).toEqual(
        initial.json().capabilities.map((c: { id: string }) => c.id)
      );
      if (hostProfile === 'desktop') {
        const due = new Date(Date.now() + 1000).toISOString();
        const reminded = await post('/api/v1/personal-todos', {
          title: '重启后提醒',
          commandKey: 'remind',
          details: { ...emptyTodoDetails(), due: { kind: 'instant', value: due }, reminders: [0] }
        });
        expect(reminded.statusCode, reminded.body).toBe(200);
        await host.close();
        await new Promise((resolve) => setTimeout(resolve, 1000));
        host = await startPersonalLocal(config, options);
        // Nobody opens the to-dos after the restart.
        await expect
          .poll(async () => JSON.stringify((await get('/api/v1/notifications')).json()), {
            timeout: 20_000
          })
          .toContain('重启后提醒');
      }
    } finally {
      await host.close();
      await rm(root, { recursive: true, force: true });
    }
  },
  90_000
);

it.each(['withdraw', 'revoke'] as const)(
  'keeps the composed host available after todos %s and refuses withdrawn or revoked plugin packages',
  async (control) => {
    const root = await mkdtemp(join(tmpdir(), 'keeco-todos-control-')),
      key = randomBytes(32);
    const config = configSchema.parse({
      identity: {
        mode: 'local-default',
        localOrigin: 'http://127.0.0.1',
        cookieName: 'isolated_todos_control'
      },
      personal: { dataRoot: join(root, 'data') },
      artifacts: { directory: join(root, 'attachments') },
      logging: { level: 'silent' }
    });
    const options = {
      admissionRuns: true,
      userTerminalHome: join(root, 'home'),
      hostKey: {
        id: 'isolated',
        state: async () => 'available' as const,
        current: async () => ({ keyId: 'isolated', key }),
        historical: async () => null,
        close: async () => {}
      }
    };
    let host = await startPersonalLocal(config, options);
    try {
      const boot = await host.owners.bootstrap({ ip: '127.0.0.1', userAgent: 'isolated' });
      const actor = {
        tenantId: boot.owner.tenantId,
        subjectId: boot.owner.userId,
        subjectKind: 'user' as const
      };
      const headers = { host: '127.0.0.1', cookie: `isolated_todos_control=${boot.token}` };
      const service = host.pluginPlatform!.service;
      await hostPluginBinding(host, 'todos');
      const todos = (await service.listInstallations(actor)).find(
        (row) => row.revision.packageKey === '@keeco/plugins/todos'
      )!;
      expect(todos.installation.observedState).toBe('active');
      if (control === 'withdraw')
        await service.setCodeApproval(
          actor,
          todos.revision.packageId,
          todos.revision.digest,
          false
        );
      else
        await service.revoke(
          actor,
          todos.installation.id,
          todos.installation.controlVersion,
          'test revocation'
        );
      await host.close();
      host = await startPersonalLocal(config, options);
      expect((await host.app.inject({ url: '/api/v1/personal-todos', headers })).statusCode).toBe(
        409
      );
      const restored = await host.pluginPlatform!.service.inspect(actor, todos.installation.id);
      expect(restored.installation.desiredState).toBe(
        control === 'withdraw' ? 'disabled' : 'uninstalled'
      );
      await expect
        .poll(
          async () => (await host.app.inject({ url: '/api/v1/meeting-agenda', headers })).statusCode
        )
        .toBe(200);
    } finally {
      await host.close();
      await rm(root, { recursive: true, force: true });
    }
  },
  90_000
);
