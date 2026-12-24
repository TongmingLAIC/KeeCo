import { existsSync } from 'node:fs';
import { expect, it, vi } from 'vitest';
import { AccountIdentityService, LoginThrottle } from '@keeco/identity';
import { credentialKey } from '@keeco/credentials';
import { emptyTodoDetails } from '@keeco/contracts';
import { newEntityId } from '@keeco/ids';
import { SqlConnectionCoreStore, setConnectionModuleAccess } from '@keeco/connections';
import { postgresIsolatedEngine } from '@keeco/storage';
import { cloudCredentialWorld } from './helpers/cloud-credentials.js';
import { taskUrl } from '../apps/api/src/feishu-todo-merge.js';

it.skipIf(!existsSync(process.env['KEECO_TEST_DATABASE_CONFIG'] ?? '.local/test-database.yaml'))(
  'binds Feishu sync to the current web account and denies shared tasks before contacting Feishu',
  { timeout: 120000 },
  async () => {
    const world = await cloudCredentialWorld();
    try {
      const accounts = new AccountIdentityService(world.pool, {
        sessionTtlMs: 180000,
        rememberMeTtlMs: 180000,
        throttle: new LoginThrottle({ maxAttempts: 5, lockoutMs: 1000 })
      });
      const register = (name: string) =>
        accounts.authenticateFeishu(
          {
            clientId: 'cli_login',
            openId: 'ou_login_' + name,
            externalOrg: 'test-enterprise',
            email: name + '@example.test',
            displayName: name
          },
          { ip: null, userAgent: null },
          { kind: 'register' }
        );
      const { login, tenantId } = await register('owner');
      const other = await register('other');
      const { accountId } = login.principal.authentication;
      const userId = await accounts.ensureOwnerContext(login.principal.authentication);
      const call = async (url: string, payload?: object, token = login.token, status = 200) => {
        const res = await world.app.inject({
          url,
          headers: {
            cookie: world.cookieName + '=' + token,
            'x-keeco-credential-audience': 'use',
            host: 'localhost',
            origin: 'http://localhost'
          },
          ...(payload ? { method: 'POST' as const, payload } : {})
        });
        expect(res.statusCode, res.body).toBe(status);
        return res.json();
      };
      const root = '/api/v1/standard-plugins';
      await call(root + '/builtins/feishu/install', {});
      const { installation, revision } = (await call(root + '/installations')).find(
        (row: { revision: { packageKey: string } }) =>
          row.revision.packageKey === '@keeco/plugins/feishu'
      );
      const path = root + '/installations/' + installation.id;
      await call(path + '/enable', {
        expectedControlVersion: installation.controlVersion,
        approvedDigest: revision.digest
      });
      const url = path + '/feishu-todo-sync';
      const core = new SqlConnectionCoreStore(postgresIsolatedEngine(world.pool));
      const { appId } = await core.saveApp({
        providerId: 'feishu',
        appType: 'personal',
        clientType: 'confidential',
        clientId: 'cli_sync',
        tenantId,
        owner: { kind: 'account', id: accountId },
        redirectUris: []
      });
      const subject = 'ou_test',
        tenantKey = 'tenant-test';
      const external = await core.upsertExternalAccount({
        providerId: 'feishu',
        providerAppId: appId,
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
        providerAppId: appId,
        externalAccountId: external.id,
        authMethod: 'oauth-pkce',
        grantedScopes: ['task:task:read', 'task:task:writeonly'],
        enabledOperations: [],
        status: 'active',
        credentialRevision: 1,
        expiresAt: new Date(Date.now() + 3600_000).toISOString()
      });
      const { credentials, connections } = world.runtime.context;
      await credentials.modifyRecord(tenantId, credentialKey('connection', connectionId), () => ({
        subject,
        tenant: tenantKey,
        token: 'fixture',
        label: 'test'
      }));
      await setConnectionModuleAccess(
        credentials,
        tenantId,
        connectionId,
        'mcp-tasks-writing',
        true
      );
      const guid = 'private-task';
      const user = { type: 'user', id: subject };
      const task = {
        guid,
        creator: user,
        members: [user],
        summary: 'From Feishu',
        updated_at: '1786048200000',
        completed_at: '0'
      };
      const send = vi.fn(async (request: Request) => {
        expect(request.method).toBe('GET');
        return Response.json({ code: 0, data: { task } });
      });
      vi.spyOn(connections.registry.providerOf('feishu')!.transport!, 'prepare').mockResolvedValue({
        send
      });
      const todos = '/api/v1/personal-todos';
      const add = (id: string, members?: object[]) =>
        call(todos, {
          title: 'Original',
          commandKey: newEntityId(),
          details: {
            ...emptyTodoDetails(),
            links: [{ kind: 'url', target: taskUrl(id), label: 'task' }]
          },
          ...(members ? { members } : {})
        });
      const todoId = (await add(guid)).todo.id;
      await add('shared', [
        { accountId: other.login.principal.authentication.accountId, role: 'participant' }
      ]);
      const list = () => call(url, { action: 'list' });
      expect((await list()).candidates).toEqual([{ todoId, guid, title: 'Original' }]);
      expect(send).not.toHaveBeenCalled();
      const preview = await call(url, { action: 'preview', todoId, connectionId });
      expect(preview.conflicts).toEqual(['title']);
      expect(preview).not.toHaveProperty('background');
      expect(
        await call(url, {
          action: 'apply',
          version: preview.version,
          todoId,
          connectionId,
          choice: { title: 'feishu' }
        })
      ).toEqual({ enabled: true, changed: true });
      expect((await call(todos + '/' + todoId)).todo.title).toBe('From Feishu');
      const [link] = (await list()).links;
      expect(await call(url, { action: 'disable', id: link.id }, other.login.token)).toEqual({
        enabled: false
      });
      expect((await list()).links).toHaveLength(1);
      const unlink = async () => {
        const current = (await call(todos + '/' + todoId)).todo;
        await call(todos + '/' + todoId, {
          title: current.title,
          completed: current.completed,
          expectedRevision: current.revision,
          details: { ...current.details, links: [] }
        });
      };
      await unlink();
      const review = { action: 'preview-link', id: link.id, connectionId };
      const restore = {
        ...review,
        action: 'restore-link',
        version: (await call(url, review)).version
      };
      send.mockClear();
      await call(url, review, other.login.token, 409);
      await call(url, restore, other.login.token, 409);
      expect(send).not.toHaveBeenCalled();
      expect(await call(url, restore)).toEqual({ enabled: true, changed: true });
      expect((await call(todos + '/' + todoId)).todo.details.links).toMatchObject([
        { target: taskUrl(guid) }
      ]);
      expect((await list()).links).toMatchObject([{ status: 'unavailable' }]);
      await call(url, {
        action: 'apply',
        version: (await call(url, { action: 'preview', todoId, connectionId })).version,
        todoId,
        connectionId,
        choice: {}
      });
      await unlink();
      const pending = { ...restore, version: (await call(url, review)).version };
      send.mockClear();
      await core.updateConnection(connectionId, { status: 'revoked' });
      await call(url, pending, login.token, 409);
      expect(await call(url, { action: 'disable', id: link.id })).toEqual({ enabled: false });
      await call(url, pending, login.token, 409);
      expect(send).not.toHaveBeenCalled();
      expect((await call(todos + '/' + todoId)).todo.details.links).toEqual([]);
    } finally {
      vi.restoreAllMocks();
      await world.close();
    }
  }
);
