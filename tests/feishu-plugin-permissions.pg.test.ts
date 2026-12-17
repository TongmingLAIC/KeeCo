import { SecretsBox } from '@keeco/secrets';
import { existsSync } from 'node:fs';
import { expect, it, vi } from 'vitest';
import { newEntityId } from '@keeco/ids';
import { channelCredentialKey } from '@keeco/channels';
import { AccountIdentityService, LoginThrottle } from '@keeco/identity';
import { cloudCredentialWorld } from './helpers/cloud-credentials.js';

it.skipIf(!existsSync(process.env['KEECO_TEST_DATABASE_CONFIG'] ?? '.local/test-database.yaml'))(
  'reads every reported scope for the installed enterprise app and isolates members and installations',
  { timeout: 120000 },
  async () => {
    const world = await cloudCredentialWorld();
    try {
      const tenantId = newEntityId(),
        userId = newEntityId();
      await world.pool.query(
        "INSERT INTO identity_tenants(id,name,kind,status) VALUES($1,'Enterprise','organization','active')",
        [tenantId]
      );
      const payload = { email: 'permissions@example.test', password: 'Feishu-Enterprise-2026' };
      const registered = await world.app.inject({
        method: 'POST',
        url: '/api/v1/auth/register',
        payload
      });
      expect(registered.statusCode).toBe(201);
      await world.pool.query(
        "INSERT INTO identity_users(id,tenant_id,email,display_name,status,roles,password_hash,created_at,updated_at) VALUES($1,$2,$3,'Admin','active',$4,'!',now(),now())",
        [userId, tenantId, payload.email, JSON.stringify(['tenant_admin'])]
      );
      await world.pool.query(
        "INSERT INTO identity_user_roles(user_id,role_id) SELECT $1,id FROM identity_roles WHERE code='tenant_admin' AND NOT deleted",
        [userId]
      );
      await world.pool.query(
        'INSERT INTO identity_account_memberships(user_id,account_id,tenant_id) VALUES($1,$2,$3)',
        [userId, registered.json().accountId, tenantId]
      );
      const login = await world.app.inject({ method: 'POST', url: '/api/v1/auth/login', payload });
      await world.installConsole(tenantId);
      const activate = await world.app.inject({
        method: 'POST',
        url: '/api/v1/auth/management-session',
        headers: { cookie: world.cookieOf(login), origin: 'http://localhost' },
        payload: { tenantId }
      });
      expect(activate.statusCode, activate.body).toBe(200);
      const cookie = [world.cookieOf(login), world.cookieOf(activate, true)].join('; ');
      const call = (url: string, body?: object) =>
        world.app.inject({
          url,
          headers: {
            cookie,
            'x-keeco-credential-audience': 'management',
            host: 'localhost',
            origin: 'http://localhost'
          },
          ...(body ? { method: 'POST' as const, payload: body } : {})
        });
      const added = await call('/api/v1/standard-plugins/builtins/feishu/install', {});
      expect(added.statusCode, added.body).toBe(200);
      const result = (await call('/api/v1/standard-plugins/installations'))
        .json()
        .find(
          (row: { revision: { packageKey: string } }) =>
            row.revision.packageKey === '@keeco/plugins/feishu'
        );
      const path = '/api/v1/standard-plugins/installations/' + result.installation.id;
      const enabled = await call(path + '/enable', {
        expectedControlVersion: result.installation.controlVersion,
        approvedDigest: result.revision.digest
      });
      expect(enabled.statusCode, enabled.body).toBe(200);
      const page = `/api/v1/standard-plugins/installations/${result.installation.id}/feishu-permissions`;
      expect((await call(page)).json()).toMatchObject({
        account: null,
        platform: { status: 'unconnected' }
      });
      await world.runtime.context.credentials.modifyRecord(
        tenantId,
        channelCredentialKey('feishu'),
        () => ({ appId: 'cli_scopes', appSecret: 'isolated-key' })
      );
      const transport = world.runtime.context.connections.registry.providerOf('feishu')!.transport!;
      const send = vi.fn(async (request: Request) => {
        const url = new URL(request.url);
        expect(url.origin).toBe('https://open.feishu.cn');
        if (url.pathname === '/open-apis/auth/v3/tenant_access_token/internal') {
          expect(await request.json()).toEqual({
            app_id: 'cli_scopes',
            app_secret: 'isolated-key'
          });
          return Response.json({ code: 0, tenant_access_token: 'test-tenant-token' });
        }
        expect(url.pathname).toBe('/open-apis/application/v6/scopes');
        expect(request.headers.get('authorization')).toBe('Bearer test-tenant-token');
        return Response.json({
          code: 0,
          data: {
            scopes: [
              { scope_name: 'im:message.p2p_msg:readonly', grant_status: 1 },
              { scope_name: 'im:message.group_at_msg:readonly', grant_status: 2 },
              { scope_name: 'im:message:send_as_bot', grant_status: 1 },
              { scope_name: 'extra:scope', grant_status: 2 }
            ]
          }
        });
      });
      const prepared = vi.spyOn(transport, 'prepare').mockResolvedValue({ send });
      try {
        const response = await call(page + '?identity=' + result.installation.id);
        expect(response.statusCode, response.body).toBe(200);
        expect(response.json()).toMatchObject({
          selectedId: result.installation.id,
          account: null,
          platform: {
            status: 'verified',
            clientId: 'cli_scopes',
            scopes: [
              { scopeName: 'im:message.p2p_msg:readonly', grantStatus: 1 },
              { scopeName: 'im:message.group_at_msg:readonly', grantStatus: 2 },
              { scopeName: 'im:message:send_as_bot', grantStatus: 1 },
              { scopeName: 'extra:scope', grantStatus: 2 }
            ]
          },
          features: expect.arrayContaining([
            expect.objectContaining({
              id: 'channel/receive-p2p',
              userAuthorization: false,
              appAuthorization: true,
              requiredScopeAlternatives: [['im:message.p2p_msg:readonly'], ['im:message.p2p_msg']]
            }),
            expect.objectContaining({
              id: 'channel/receive-group-mention',
              userAuthorization: false,
              appAuthorization: true,
              requiredScopeAlternatives: [
                ['im:message.group_at_msg:readonly'],
                ['im:message.group_at_msg'],
                ['im:message.group_at_msg.include_bot:readonly'],
                ['im:message.group_msg:readonly'],
                ['im:message.group_msg'],
                ['im:message.group_msg.include_bot:read']
              ]
            }),
            expect.objectContaining({ id: 'channel/send-message', userAuthorization: false })
          ])
        });
        expect(response.body).not.toContain('isolated-key');
        expect(response.body).not.toContain('test-tenant-token');
        expect((await call(page + '?tenantId=' + newEntityId())).statusCode).toBe(403);
        expect((await call(page + '?identity=' + newEntityId())).statusCode).toBe(404);
        const encrypted = new SecretsBox({ masterKey: world.config.secrets!.masterKey! }).encrypt(
          'directory-key',
          new TextEncoder().encode('platform-oauth-secret')
        );
        const loginHost = await world.pool.query<{ id: string }>(
          "UPDATE platform_login_hosts SET feishu_enabled=true WHERE hostname='localhost' RETURNING id"
        );
        await world.pool.query(
          `INSERT INTO platform_oauth_settings(host_id,provider,enabled,client_id,client_secret_sealed,redirect_uri)
           VALUES ($1,'feishu',true,'cli_directory',$2,'https://localhost/auth/callback/feishu')`,
          [loginHost.rows[0]!.id, encrypted]
        );
        await world.pool.query(
          "INSERT INTO enterprise_auth_settings(tenant_id,provider,enabled,corp_id) VALUES ($1,'feishu',true,'directory-tenant')",
          [tenantId]
        );
        expect((await call('/api/center/v1/auth/feishu/config')).json()).toEqual({ enabled: true });
        const account = await call(page + '?view=account');
        expect(account.statusCode, account.body).toBe(200);
        expect(account.json()).toMatchObject({
          identities: [],
          selectedId: null,
          account: null,
          features: [],
          platform: { status: 'unconnected' }
        });
        expect((await call(page + '?view=account&identity=directory')).statusCode).toBe(404);
        expect(
          (await call(page + '?view=account&identity=' + result.installation.id)).statusCode
        ).toBe(404);
        expect(send).toHaveBeenCalledTimes(2);
        send.mockImplementation(async (request) => {
          const endpoint = new URL(request.url).pathname;
          if (endpoint.endsWith('/internal')) {
            expect(await request.json()).toEqual({
              app_id: 'cli_directory',
              app_secret: 'directory-key'
            });
            return Response.json({ code: 0, tenant_access_token: 'directory-token' });
          }
          expect(request.headers.get('authorization')).toBe('Bearer directory-token');
          if (endpoint.endsWith('/tenant/query'))
            return Response.json({ code: 0, data: { tenant: { tenant_key: 'directory-tenant' } } });
          expect(endpoint).toBe('/open-apis/application/v6/scopes');
          return Response.json({ code: 0, data: { scopes: [] } });
        });
        const directory = await call(page + '?identity=directory');
        expect(directory.json().platform).toMatchObject({
          status: 'verified',
          clientId: 'cli_directory',
          scopes: []
        });
        expect(directory.body).not.toContain('directory-key');
        await world.pool.query(
          "UPDATE enterprise_auth_settings SET corp_id='changed' WHERE tenant_id=$1",
          [tenantId]
        );
        expect((await call(page + '?identity=directory')).json().platform).toEqual({
          status: 'unavailable'
        });
        expect(send).toHaveBeenCalledTimes(7);
        await call(path + '/disable', { expectedControlVersion: enabled.json().controlVersion });
        expect((await call(page)).statusCode).toBe(503);
        expect(send).toHaveBeenCalledTimes(7);
      } finally {
        prepared.mockRestore();
      }
    } finally {
      await world.close();
    }
  }
);

it.skipIf(!existsSync(process.env['KEECO_TEST_DATABASE_CONFIG'] ?? '.local/test-database.yaml'))(
  'reads a personal Feishu plugin status using a Feishu sign-in session and logs failed reads',
  { timeout: 120000 },
  async () => {
    const world = await cloudCredentialWorld();
    try {
      const accounts = new AccountIdentityService(world.pool, {
        sessionTtlMs: 60000,
        rememberMeTtlMs: 120000,
        throttle: new LoginThrottle({ maxAttempts: 5, lockoutMs: 1000 })
      });
      const { login } = await accounts.authenticateFeishu(
        {
          clientId: 'cli_login',
          openId: 'test-feishu-user',
          externalOrg: 'test-enterprise',
          email: 'feishu-plugin-user@example.test',
          displayName: 'Feishu Sign-in'
        },
        { ip: null, userAgent: null },
        { kind: 'register' }
      );
      const call = (url: string, payload?: object) =>
        world.app.inject({
          url,
          headers: {
            cookie: world.cookieName + '=' + login.token,
            'x-keeco-credential-audience': 'use',
            host: 'localhost',
            origin: 'http://localhost'
          },
          ...(payload ? { method: 'POST' as const, payload } : {})
        });
      const root = '/api/v1/standard-plugins';
      const added = await call(root + '/builtins/feishu/install', {});
      expect(added.statusCode, added.body).toBe(200);
      const { installation, revision } = (await call(root + '/installations'))
        .json()
        .find(
          (row: { revision: { packageKey: string } }) =>
            row.revision.packageKey === '@keeco/plugins/feishu'
        );
      const path = root + '/installations/' + installation.id;
      const enabled = await call(path + '/enable', {
        expectedControlVersion: installation.controlVersion,
        approvedDigest: revision.digest
      });
      expect(enabled.statusCode, enabled.body).toBe(200);
      const status = path + '/feishu-permissions?view=account';
      const response = await call(status);
      expect(response.statusCode, response.body).toBe(200);
      expect(response.json()).toMatchObject({ identities: [], account: null });

      await call(path + '/disable', { expectedControlVersion: enabled.json().controlVersion });
      const warn = vi.spyOn(world.app.log, 'warn');
      try {
        const failed = await call(status);
        expect(failed.statusCode).toBe(503);
        expect(warn).toHaveBeenCalledWith(
          {
            event: 'feishu.account_status.read',
            requestId: failed.headers['x-request-id'],
            statusCode: 503,
            durationMs: expect.any(Number)
          },
          'Feishu account status read failed or was slow'
        );
      } finally {
        warn.mockRestore();
      }
    } finally {
      await world.close();
    }
  }
);
