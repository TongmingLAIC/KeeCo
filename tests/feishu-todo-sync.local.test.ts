import { randomBytes } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it, vi } from 'vitest';
import { z } from 'zod';
import { configSchema } from '@keeco/config';
import { SqlConnectionCoreStore, setConnectionModuleAccess } from '@keeco/connections';
import { emptyTodoDetails, type PersonalTodo } from '@keeco/contracts';
import { credentialKey } from '@keeco/credentials';
import { newEntityId } from '@keeco/ids';
import { sqliteEngine } from '@keeco/storage';
import { startPersonalLocal } from './helpers/warm-personal-local.js';
import { hostPluginBinding } from './helpers/host-plugin.js';
import { taskUrl } from '../apps/api/src/feishu-todo-merge.js';

it(
  'FS-S01–05: syncs approved personal links and pauses on conflict, lost receipts or withdrawal',
  { timeout: 180000 },
  async () => {
    const root = await mkdtemp(join(tmpdir(), 'feishu-todo-'));
    const key = randomBytes(32);
    const origin = 'http://127.0.0.1';
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
    const host = await startPersonalLocal(
      configSchema.parse({
        identity: { mode: 'local-default', localOrigin: origin, cookieName: 'isolated_sync' },
        personal: { dataRoot: join(root, 'data') },
        artifacts: { directory: join(root, 'attachments') },
        logging: { level: 'silent' }
      }),
      {
        admissionRuns: true,
        userTerminalHome: join(root, 'home'),
        hostKey: {
          id: 'test',
          state: async () => 'available',
          current: async () => ({ keyId: 'test', key }),
          historical: async () => null,
          close: async () => {}
        }
      }
    );
    try {
      const boot = await host.owners.bootstrap({ ip: '127.0.0.1', userAgent: 'test' });
      const { ownerId, tenantId, userId, deviceId } = (await host.owners.current())!;
      const { installationId } = await hostPluginBinding(host, 'feishu');
      const { connections, credentials, sqliteDatabase, egress } = host.runtime.context;
      const core = new SqlConnectionCoreStore(sqliteEngine(sqliteDatabase));
      const app = await core.saveApp({
        providerId: 'feishu',
        appType: 'personal',
        clientType: 'confidential',
        clientId: 'cli_test',
        tenantId,
        owner: { kind: 'local-owner', id: ownerId },
        redirectUris: []
      });
      const subject = 'ou_test',
        tenantKey = 'tenant-test';
      const account = await core.upsertExternalAccount({
        providerId: 'feishu',
        providerAppId: app.appId,
        subject,
        tenantKey,
        label: 'test'
      });
      const connectionId = newEntityId();
      await core.insertConnection({
        connectionId,
        tenantId,
        userId,
        providerId: 'feishu',
        providerAppId: app.appId,
        externalAccountId: account.id,
        authMethod: 'oauth-pkce',
        grantedScopes: ['task:task:read', 'task:task:writeonly'],
        enabledOperations: [],
        status: 'active',
        credentialRevision: 1,
        expiresAt: new Date(Date.now() + 3600_000).toISOString()
      });
      await credentials.modifyRecord(tenantId, credentialKey('connection', connectionId), () => ({
        subject,
        tenant: tenantKey,
        token: 'fixture',
        label: 'test'
      }));
      const guid = 'test-task_1';
      const creator = { type: 'user', id: subject };
      const task = {
        guid,
        creator,
        members: [creator],
        tasklists: [],
        summary: 'shared baseline',
        updated_at: '1786048200000',
        completed_at: '0'
      };
      const patches: unknown[] = [];
      const creates: unknown[] = [];
      let uncertain = false;
      const send = vi.fn(async (request: Request) => {
        expect(request.headers.get('authorization')).toBe('Bearer fixture');
        if (request.method === 'POST') {
          expect(new URL(request.url).pathname).toBe('/open-apis/task/v2/tasks');
          creates.push(await request.json());
          return Response.json({ code: 0, data: { task } });
        }
        expect(new URL(request.url).pathname).toBe('/open-apis/task/v2/tasks/' + guid);
        if (request.method === 'PATCH') {
          const data = (await request.json()) as { task: object };
          patches.push(data);
          Object.assign(task, data.task);
          if (uncertain) throw Error('lost receipt');
        }
        return Response.json({ code: 0, data: { task } });
      });
      vi.spyOn(connections.registry.providerOf('feishu')!.transport!, 'prepare').mockResolvedValue({
        send
      });
      const headers = { host: '127.0.0.1', origin, cookie: 'isolated_sync=' + boot.token };
      const post = (url: string, payload: object) =>
        host.app.inject({ method: 'POST', url, payload, headers });
      const syncUrl =
        '/api/v1/standard-plugins/installations/' + installationId + '/feishu-todo-sync';
      const sync = (payload: object) => post(syncUrl, payload);
      const run = async (payload: object) => {
        const res = await sync(payload);
        expect(res.statusCode, res.body).toBe(200);
        return res.json();
      };
      const todos = '/api/v1/personal-todos';
      const details = {
        ...emptyTodoDetails(),
        description: 'private notes',
        links: [{ kind: 'url', target: taskUrl(guid), label: '飞书任务' }]
      };
      const create = (links = details.links) =>
        post(todos, {
          title: task.summary,
          commandKey: newEntityId(),
          details: { ...details, links }
        });
      const created = await create([]);
      expect(created.statusCode, created.body).toBe(200);
      const todoId = created.json().todo.id;
      const target = { todoId, connectionId };
      const get = async (): Promise<PersonalTodo> =>
        (await host.app.inject({ url: todos + '/' + todoId, headers })).json().todo;
      const edit = async (title: string, completed?: boolean) => {
        const todo = await get();
        const res = await post(todos + '/' + todoId, {
          title,
          expectedRevision: todo.revision,
          completed: completed ?? todo.completed,
          details:
            completed === undefined
              ? todo.details
              : {
                  ...todo.details,
                  status: completed ? 'completed' : 'pending'
                }
        });
        expect(res.statusCode, res.body).toBe(200);
      };
      const preview = { action: 'preview', ...target };
      const apply = async (choice: object = {}) =>
        run({ action: 'apply', ...target, version: (await run(preview)).version, choice });
      const list = () => run({ action: 'list' });
      const tick = () => run({ action: 'tick' });
      expect(await tick()).toEqual({ enabled: false });
      // FS-R009: the caller keeps the original todo and creation receipt. The sync service
      // has not been authorized yet, so it cannot recover a pair from just a remote GUID.
      const original = await get();
      await setConnectionModuleAccess(
        credentials,
        tenantId,
        connectionId,
        'mcp-tasks-writing',
        true
      );
      const scope = { tenantId, userId };
      const principal = {
        kind: 'local-owner' as const,
        ownerId,
        deviceId,
        scope,
        proof: {
          kind: 'loopback' as const,
          channel: 'trusted-host' as const,
          verifiedAt: new Date().toISOString()
        }
      };
      const runId = newEntityId();
      const callId = newEntityId();
      const access = connections.invocation!;
      const confirmed = await access.invoke({
        principal,
        scope,
        connectionId,
        connectorId: 'feishu-mcp',
        operationId: 'task-v2-task-create',
        input: { arguments: { data: { summary: original.title } } },
        call: { runId, callId, operationVersion: '1.0.0', idempotencyKey: runId + ':' + callId },
        markEffectStarted: () => {}
      });
      const receipt = z
        .object({ structuredContent: z.object({ task: z.object({ guid: z.string() }) }) })
        .parse(confirmed.output);
      expect(confirmed.connection.connectionId).toBe(connectionId);
      const taskGuid = receipt.structuredContent.task.guid;
      expect(taskGuid).toBe(guid);
      expect(creates).toEqual([{ summary: original.title, client_token: expect.any(String) }]);
      const relink = async (todo: PersonalTodo) => {
        const read = await access.invoke({
          principal,
          scope,
          connectionId: confirmed.connection.connectionId,
          connectorId: 'feishu-task',
          operationId: 'read-task',
          input: { taskGuid },
          call: { runId, callId: newEntityId() }
        });
        const { task: remote } = z
          .object({
            task: z.object({ guid: z.literal(taskGuid), appLink: z.literal(taskUrl(taskGuid)) })
          })
          .parse(read.output);
        return post(todos + '/' + todoId, {
          title: todo.title,
          expectedRevision: todo.revision,
          completed: todo.completed,
          details: {
            ...todo.details,
            links: [{ kind: 'url', target: remote.appLink, label: '飞书任务' }]
          }
        });
      };
      expect(
        (await sync({ action: 'preview-link', id: newEntityId(), connectionId })).statusCode
      ).toBe(409);
      await edit('核对预算');
      expect((await relink(original)).statusCode).toBe(409);
      expect(await list()).toEqual({ links: [], candidates: [] });
      expect((await sync(preview)).statusCode).toBe(409);
      expect((await relink(await get())).statusCode).toBe(200);
      expect(send.mock.calls.map(([request]) => request.method)).toEqual(['POST', 'GET', 'GET']);
      await setConnectionModuleAccess(
        credentials,
        tenantId,
        connectionId,
        'mcp-tasks-writing',
        false
      );
      send.mockClear();
      expect(await get()).toMatchObject({ title: '核对预算', details });
      expect(await list()).toEqual({
        links: [],
        candidates: [{ guid, todoId, title: '核对预算' }]
      });
      expect((await sync(preview)).statusCode).toBe(409);
      expect(send).not.toHaveBeenCalled();
      await setConnectionModuleAccess(
        credentials,
        tenantId,
        connectionId,
        'mcp-tasks-writing',
        true
      );
      expect(
        (
          await host.app.inject({
            method: 'POST',
            url: syncUrl,
            headers: { ...headers, origin: 'https://untrusted.test' },
            payload: preview
          })
        ).statusCode
      ).toBe(403);
      await apply({ title: 'feishu' });
      expect(patches).toEqual([]);
      const id = (await list()).links[0].id;
      let now = Date.now();
      vi.spyOn(Date, 'now').mockImplementation(() => now);
      now += 61_000;
      send.mockClear();
      await vi.advanceTimersByTimeAsync(15_001);
      expect(send).not.toHaveBeenCalled();
      const background = await run(preview);
      expect(background.background).toBe(false);
      await run({
        action: 'apply',
        ...target,
        version: background.version,
        choice: {},
        background: true
      });
      await edit('from background');
      now += 61_000;
      await vi.advanceTimersByTimeAsync(15_001);
      await vi.waitFor(() => expect(task.summary).toBe('from background'), { timeout: 5000 });
      await vi.waitFor(async () => expect((await list()).links[0].status).toBe('synced'), {
        timeout: 5000
      });
      expect(patches).toEqual([
        { task: { summary: 'from background' }, update_fields: ['summary'] }
      ]);
      patches.length = 0;
      await edit('from KeeCo');
      Object.assign(task, {
        due: { timestamp: String(Date.parse('2026-12-31T00:00:00.000Z')), is_all_day: true }
      });
      task.completed_at = '1786048210000';
      now += 61_000;
      await Promise.all([tick(), tick()]);
      expect(patches).toEqual([{ task: { summary: 'from KeeCo' }, update_fields: ['summary'] }]);
      expect(await get()).toMatchObject({
        completed: true,
        details: {
          description: 'private notes',
          status: 'completed',
          links: details.links,
          due: { kind: 'date', value: '2026-12-31' }
        }
      });
      expect(egress.auditLog()).toContainEqual(
        expect.objectContaining({
          operation: 'task-v2-task-patch',
          activity: 'application-sync',
          runId: null,
          method: 'PATCH',
          outcome: 'response'
        })
      );
      await edit('from KeeCo', false);
      now += 61_000;
      await tick();
      expect(patches.pop()).toEqual({
        task: { completed_at: '0' },
        update_fields: ['completed_at']
      });
      expect(task.completed_at).toBe('0');
      expect((await get()).details?.status).toBe('pending');
      await edit('local change');
      task.summary = 'remote change';
      now += 61_000;
      await tick();
      expect((await list()).links[0].status).toBe('conflict');
      const stale = await run(preview);
      expect(stale.conflicts).toEqual(['title']);
      task.summary = 'newer';
      expect(
        (
          await sync({
            action: 'apply',
            ...target,
            version: stale.version,
            choice: { title: 'local' }
          })
        ).statusCode
      ).toBe(409);
      await apply({ title: 'feishu' });
      expect((await get()).title).toBe('newer');
      // FS-R008: withdraw only writes while the approved background timer is
      // waiting on its first read. Restoring the grant must not replay the edit.
      await edit('cannot send');
      send.mockClear();
      send.mockImplementationOnce(async () => {
        await setConnectionModuleAccess(
          credentials,
          tenantId,
          connectionId,
          'mcp-tasks-writing',
          false
        );
        return Response.json({ code: 0, data: { task } });
      });
      now += 61_000;
      await vi.advanceTimersByTimeAsync(15_001);
      await vi.waitFor(async () => expect((await list()).links[0].status).toBe('unavailable'), {
        timeout: 5000
      });
      expect(send).toHaveBeenCalledTimes(1);
      expect(patches).toHaveLength(1);
      await setConnectionModuleAccess(
        credentials,
        tenantId,
        connectionId,
        'mcp-tasks-writing',
        true
      );
      now += 61_000;
      await vi.advanceTimersByTimeAsync(15_001);
      expect(send).toHaveBeenCalledTimes(1);
      await apply();
      expect(task.summary).toBe('cannot send');
      expect(patches.pop()).toEqual({
        task: { summary: 'cannot send' },
        update_fields: ['summary']
      });
      await edit('receipt lost');
      await setConnectionModuleAccess(credentials, tenantId, connectionId, 'tasks', false);
      send.mockClear();
      now += 61_000;
      await tick();
      expect(send).not.toHaveBeenCalled();
      expect((await list()).links[0].status).toBe('unavailable');
      expect(patches).toHaveLength(1);
      await setConnectionModuleAccess(credentials, tenantId, connectionId, 'tasks', true);
      uncertain = true;
      const approved = await run(preview);
      expect(
        (await sync({ action: 'apply', ...target, version: approved.version, choice: {} }))
          .statusCode
      ).toBe(409);
      expect((await list()).links[0].status).toBe('uncertain');
      now += 61_000;
      await tick();
      expect(patches).toHaveLength(2);
      uncertain = false;
      expect(task.summary).toBe('receipt lost');
      await apply();
      expect((await list()).links[0].status).toBe('synced');
      expect(patches).toHaveLength(2);

      // Only an established pair can repair a missing URL. Neither action
      // accepts a destination from the caller or enables future sync.
      const otherLink = { kind: 'url', target: 'https://example.test/notes', label: '备注' };
      const latest = await get();
      expect(
        (
          await post(todos + '/' + todoId, {
            title: '本机修改',
            expectedRevision: latest.revision,
            completed: latest.completed,
            details: { ...latest.details, links: [otherLink] }
          })
        ).statusCode
      ).toBe(200);
      const detached = await list();
      expect(detached).toMatchObject({ links: [{ id, restorable: true }], candidates: [] });
      expect(JSON.stringify(detached)).not.toContain('本机修改');
      const checkLink = { action: 'preview-link', id, connectionId };
      send.mockClear();
      expect((await sync({ ...checkLink, guid: 'other' })).statusCode).toBe(400);
      expect((await sync({ ...checkLink, connectionId: newEntityId() })).statusCode).toBe(409);
      expect(send).not.toHaveBeenCalled();
      const firstView = await run(checkLink);
      expect(firstView).toMatchObject({ guid, localTitle: '本机修改', remoteTitle: task.summary });
      const restore = { ...checkLink, action: 'restore-link', version: firstView.version };
      await setConnectionModuleAccess(credentials, tenantId, connectionId, 'tasks', false);
      expect((await sync(restore)).statusCode).toBe(409);
      expect(send).toHaveBeenCalledTimes(1);
      await setConnectionModuleAccess(credentials, tenantId, connectionId, 'tasks', true);
      await edit('保留这次修改');
      expect((await sync(restore)).statusCode).toBe(409);
      expect((await get()).details?.links).toEqual([otherLink]);
      const confirmation = { ...restore, version: (await run(checkLink)).version };
      expect(
        (await Promise.all([sync(confirmation), sync(confirmation)]))
          .map((r) => r.statusCode)
          .sort()
      ).toEqual([200, 409]);
      expect((await sync(confirmation)).statusCode).toBe(409);
      expect(await get()).toMatchObject({
        title: '保留这次修改',
        details: { description: 'private notes', links: [otherLink, ...details.links] }
      });
      expect((await list()).links).toMatchObject([
        { id, background: false, status: 'unavailable' }
      ]);
      expect(send.mock.calls.every(([request]) => request.method === 'GET')).toBe(true);
      send.mockClear();
      now += 61_000;
      await tick();
      expect(send).not.toHaveBeenCalled();
      await apply({ title: 'feishu' });

      // A stopped background run must not even request a second snapshot.
      await edit('do not send');
      send.mockClear();
      send.mockImplementationOnce(async () => {
        await run({ action: 'disable', id });
        return Response.json({ code: 0, data: { task } });
      });
      now += 61_000;
      await tick();
      expect((await list()).links).toEqual([]);
      expect((await sync(confirmation)).statusCode).toBe(409);
      expect(send).toHaveBeenCalledTimes(1);
      expect(patches).toHaveLength(2);
      send.mockClear();
      now += 61_000;
      await vi.advanceTimersByTimeAsync(15_001);
      expect(send).not.toHaveBeenCalled();
      expect((await run(preview)).conflicts).toEqual(['title']);
      await create();
      expect((await list()).candidates).toHaveLength(0);
      expect((await sync(preview)).statusCode).toBe(409);
      expect(creates).toHaveLength(1);
    } finally {
      vi.restoreAllMocks();
      await host.close();
      vi.useRealTimers();
      await rm(root, { recursive: true, force: true });
    }
  }
);
