import { randomBytes } from 'node:crypto';
import { sqliteEngine } from '@keeco/storage';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it, vi } from 'vitest';
import {
  feishuMcpModules,
  feishuMcpTools
} from '../packages/plugins/src/modules/feishu/provider/mcp-tools.js';
import { configSchema } from '@keeco/config';
import { pluginAccountOperation } from '@keeco/contracts';
import { newEntityId } from '@keeco/ids';
import { feishuMcpCatalog } from '@keeco/plugins/feishu';
import { shippedDeclaration } from '@keeco/plugins/composition';
import { SqlConnectionCoreStore } from '@keeco/connections';
import { credentialKey } from '@keeco/credentials';
import { startPersonalLocal } from './helpers/warm-personal-local.js';
import { hostPluginBinding } from './helpers/host-plugin.js';

async function isolatedHost() {
  const root = await mkdtemp(join(tmpdir(), 'feishu-permissions-'));
  const key = randomBytes(32);
  const host = await startPersonalLocal(
    configSchema.parse({
      identity: {
        mode: 'local-default',
        localOrigin: 'http://127.0.0.1',
        cookieName: 'isolated_permissions'
      },
      personal: { dataRoot: join(root, 'data') },
      artifacts: { directory: join(root, 'attachments') },
      logging: { level: 'silent' }
    }),
    {
      admissionRuns: true,
      userTerminalHome: join(root, 'home'),
      hostKey: {
        id: 'isolated',
        state: async () => 'available',
        current: async () => ({ keyId: 'isolated', key }),
        historical: async () => null,
        close: async () => {}
      }
    }
  );
  return { root, host };
}

it(
  'matches user and application scopes only within one Feishu tenant, and drops expired or revoked grants',
  { timeout: 180000 },
  async () => {
    const { root, host } = await isolatedHost();
    try {
      const boot = await host.owners.bootstrap({ ip: '127.0.0.1', userAgent: 'isolated' });
      const { ownerId, tenantId, userId, deviceId } = (await host.owners.current())!;
      const installation = await hostPluginBinding(host, 'feishu');
      const skills = await host.app.inject({
        url: '/api/v1/skill/installed',
        headers: {
          host: '127.0.0.1',
          origin: 'http://127.0.0.1',
          cookie: 'isolated_permissions=' + boot.token
        }
      });
      expect(skills.statusCode, skills.body).toBe(200);
      const installed = skills
        .json()
        .data.filter(
          (entry: { source: { installationId?: string } }) =>
            entry.source.installationId === installation.installationId
        );
      expect(
        installed.map((entry: { source: { slug: string } }) => entry.source.slug).sort()
      ).toEqual(['feishu-inbox-review', 'feishu-knowledge-review', 'feishu-minutes-follow-up']);
      for (const entry of installed) expect(entry.versions).toHaveLength(1);
      const registry = host.runtime.context.connections.registry;
      const declared: string[] = [];
      for (const cap of shippedDeclaration('feishu').capabilities) {
        const account = pluginAccountOperation(cap);
        if (!account) continue;
        declared.push(cap.id);
        const connector = registry.connectorOf(account.connectorId);
        const operation = connector?.operations.find((op) => op.id === account.operationId);
        if (!operation) throw new Error('Missing Feishu operation ' + cap.id);
        expect(operation.dataClasses, cap.id).toEqual(account.dataClasses);
        if (account.connectorId === 'feishu-mcp')
          expect(operation.requiredScopeAlternatives, cap.id).toEqual(
            account.permission.scopeAlternatives
          );
        expect(connector?.jobOperations?.includes(operation.id) ?? false).toBe(account.job);
        const alternatives =
          operation.requiredScopeAlternatives ?? (operation.requiredScopes.length ? [[]] : []);
        expect(
          cap.permissions.flatMap((p) => p.scopeAlternatives ?? []),
          cap.id
        ).toEqual(alternatives.map((group) => [...operation.requiredScopes, ...group]));
        expect(operation.effect, cap.id).toBe(cap.effect);
      }
      const registered = registry
        .connectorsOfProvider('feishu')
        .flatMap((connector) => connector.operations.map((op) => connector.id + '.' + op.id));
      expect(registered.sort()).toEqual(declared.sort());
      const base = `/api/v1/standard-plugins/installations/${installation.installationId}/feishu-permissions`;
      const get = (query = '') =>
        host.app.inject({
          url: base + query,
          headers: {
            host: '127.0.0.1',
            origin: 'http://127.0.0.1',
            cookie: 'isolated_permissions=' + boot.token
          }
        });
      const core = new SqlConnectionCoreStore(sqliteEngine(host.runtime.context.sqliteDatabase));
      const app = await core.saveApp({
        providerId: 'feishu',
        appType: 'personal',
        clientType: 'confidential',
        clientId: 'cli_local_scope',
        tenantId,
        owner: { kind: 'local-owner', id: ownerId },
        redirectUris: []
      });
      const save = async (kind: 'user' | 'app', tenantKey: string) => {
        const subject = kind === 'app' ? 'app:' + app.clientId : 'ou_test_' + tenantKey;
        const external = await core.upsertExternalAccount({
          providerId: 'feishu',
          providerAppId: app.appId,
          subject,
          tenantKey,
          label: kind
        });
        const row = await core.insertConnection({
          connectionId: newEntityId(),
          tenantId,
          userId,
          providerId: 'feishu',
          providerAppId: app.appId,
          externalAccountId: external.id,
          authMethod: kind === 'app' ? 'client-credentials' : 'oauth-pkce',
          grantedScopes: kind === 'app' ? ['tenant:tenant:readonly'] : ['docx:document'],
          enabledOperations: [],
          status: 'active',
          credentialRevision: 1,
          expiresAt: new Date(Date.now() + 300000).toISOString()
        });
        await host.runtime.context.credentials.modifyRecord(
          tenantId,
          credentialKey('connection', row.connectionId),
          () => ({
            token: 'fixture-' + kind,
            subject,
            tenant: tenantKey,
            identity: { kind, clientId: app.clientId, tenantKey }
          })
        );
        return row;
      };
      const user = await save('user', 'tenant-a');
      const otherUser = await save('user', 'tenant-b');
      const url = '?identity=' + user.connectionId;
      expect((await get(url)).json()).toMatchObject({
        account: { status: 'active', scopes: ['docx:document'] },
        platform: { status: 'unconnected' }
      });
      const appConnection = await save('app', 'tenant-a');
      expect((await get('?identity=' + otherUser.connectionId)).json().platform).toMatchObject({
        status: 'unconnected'
      });
      const send = vi.fn(async (request: Request) => {
        expect(request.url).toBe('https://open.feishu.cn/open-apis/application/v6/scopes');
        expect(request.headers.get('authorization')).toBe('Bearer fixture-app');
        return Response.json({
          code: 0,
          data: {
            scopes: [
              { scope_name: 'extra:unmapped', grant_status: 1 },
              { scope_name: 'task:task:read', grant_status: 2 }
            ]
          }
        });
      });
      const prepare = vi
        .spyOn(
          host.runtime.context.connections.registry.providerOf('feishu')!.transport!,
          'prepare'
        )
        .mockResolvedValue({ send });
      try {
        const change = (connectionId: string, module: string, enabled: boolean) =>
          host.app.inject({
            method: 'PATCH',
            url: base,
            headers: {
              host: '127.0.0.1',
              origin: 'http://127.0.0.1',
              cookie: 'isolated_permissions=' + boot.token
            },
            payload: { connectionId, module, enabled }
          });
        expect((await change(appConnection.connectionId, 'documents', false)).statusCode).toBe(404);
        expect((await change(newEntityId(), 'documents', false)).statusCode).toBe(404);
        expect((await change(user.connectionId, 'unknown', false)).statusCode).toBe(400);
        const updates = await Promise.all(
          ['documents', 'drive'].map((module) => change(user.connectionId, module, false))
        );
        for (const update of updates) expect(update.statusCode, update.body).toBe(204);
        const mcpModules = [
          'mcp-auto',
          ...feishuMcpModules,
          ...feishuMcpCatalog.map((tool) => tool.id)
        ].sort();
        const accountView = url + '&view=account';
        expect((await get(accountView)).json().account).toMatchObject({
          scopes: ['docx:document'],
          disabledModules: ['document-writing', 'documents', 'drive', ...mcpModules]
        });
        expect(
          (await get('?view=account&identity=' + otherUser.connectionId)).json().account
            .disabledModules
        ).toEqual(['document-writing', ...mcpModules]);
        expect((await get(accountView)).json().mcpAuto).toBe(false);
        const metadata = registry.connectorOf('feishu-mcp')!.publicCatalog!;
        const catalogSend = vi.fn(async () => new Response(null, { status: 503 }));
        const catalog = vi
          .spyOn(metadata.transport, 'prepare')
          .mockResolvedValue({ send: catalogSend });
        try {
          expect((await change(user.connectionId, 'mcp-auto', true)).statusCode).toBe(204);
          const active = await get(accountView);
          expect(active.statusCode, active.body).toBe(200);
          expect(active.json()).toMatchObject({
            mcpAuto: true,
            mcpCatalogStatus: { source: 'builtin' },
            account: {
              disabledModules: [
                'document-writing',
                'documents',
                'drive',
                feishuMcpCatalog.find((tool) => tool.name === 'drive.files.get_subscribe')!.id
              ]
            }
          });
          expect(catalogSend).toHaveBeenCalledTimes(1);
          expect(
            (await get('?view=account&identity=' + otherUser.connectionId)).json().mcpAuto
          ).toBe(false);
          expect((await change(user.connectionId, 'mcp-auto', false)).statusCode).toBe(204);
        } finally {
          catalog.mockRestore();
        }
        const scope = { tenantId, userId };
        const access = host.runtime.context.connections.invocation!;
        const connectorId = 'feishu-documents-personal';
        const operationId = 'read-document';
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
        await expect(
          access.invoke({
            scope,
            connectorId,
            operationId,
            connectionId: user.connectionId,
            operationVersion: access.operationOf(connectorId, operationId)!.version,
            invocation: { kind: 'human', principal },
            capability: 'documents.read',
            resource: { type: 'documents', id: userId, scope },
            input: { documentId: 'fixture' },
            validateResourceAuthority: async () => {}
          })
        ).rejects.toMatchObject({
          code: 'connection_scope',
          message: '此账号已在 KeeCo 停用该模块。'
        });
        expect(send).not.toHaveBeenCalled();
        expect((await change(user.connectionId, 'documents', true)).statusCode).toBe(204);
        // A historic broad Feishu scope used for reading does not enable writing.
        const prepareAppend = () =>
          access.prepare({
            principal,
            connectionId: user.connectionId,
            connectorId: 'feishu-workspace',
            operationId: 'append-paragraphs',
            operationVersion: '1.0.0'
          });
        await expect(prepareAppend()).rejects.toMatchObject({ code: 'connection_scope' });
        expect((await change(user.connectionId, 'document-writing', true)).statusCode).toBe(204);
        await expect(prepareAppend()).resolves.toMatchObject({ kind: 'ready' });
        await expect(
          access.prepare({
            principal,
            connectionId: user.connectionId,
            connectorId: 'feishu-workspace',
            operationId: 'list-wiki-spaces'
          })
        ).resolves.toMatchObject({
          kind: 'required',
          requirement: { reason: 'scope', requestedScopes: ['wiki:space:retrieve'] }
        });
        await expect(
          access.prepare({
            principal,
            connectionId: appConnection.connectionId,
            connectorId: 'feishu-workspace',
            operationId: 'get-wiki-node'
          })
        ).rejects.toMatchObject({ code: 'connection_forbidden' });
        const prepareBot = (connectionId: string) =>
          access.prepare({
            principal,
            connectionId,
            connectorId: 'feishu-bot',
            operationId: 'send-attachment'
          });
        await expect(prepareBot(user.connectionId)).rejects.toMatchObject({
          code: 'connection_forbidden'
        });
        await expect(prepareBot(appConnection.connectionId)).resolves.toMatchObject({
          kind: 'required',
          requirement: {
            reason: 'scope',
            requestedScopes: ['im:resource:upload', 'im:message:send_as_bot']
          }
        });

        expect((await get(accountView)).json().account.disabledModules).toEqual([
          'drive',
          ...mcpModules
        ]);
        const summary = await get(url + '&view=account');
        expect(summary.statusCode, summary.body).toBe(200);
        expect(summary.json().identities).toContainEqual(
          expect.objectContaining({ id: user.connectionId, kind: 'user', status: 'active' })
        );
        expect(summary.json()).toMatchObject({
          selectedId: user.connectionId,
          account: { status: 'active' },
          features: []
        });
        expect(prepare).not.toHaveBeenCalled();
        const report = await get(url);
        expect(report.statusCode, report.body).toBe(200);
        expect(report.json()).toMatchObject({
          selectedId: user.connectionId,
          account: { status: 'active', scopes: ['docx:document'] },
          platform: {
            status: 'verified',
            scopes: [
              { scopeName: 'extra:unmapped', grantStatus: 1 },
              { scopeName: 'task:task:read', grantStatus: 2 }
            ]
          },
          features: expect.arrayContaining([
            expect.objectContaining({
              id: 'feishu-bot/send-attachment',
              appAuthorization: true,
              userAuthorization: false
            }),
            expect.objectContaining({
              id: 'feishu-application-calendar-write/delete-event',
              title: '删除飞书日程',
              userAuthorization: true,
              appAuthorization: false,
              requiredScopeAlternatives: [['calendar:calendar.event:delete'], ['calendar:calendar']]
            })
          ])
        });
        expect(
          report
            .json()
            .features.map((row: { title: string }) => row.title)
            .sort()
        ).toEqual(
          [
            '查看日历列表',
            '查看日程',
            '更新飞书日程',
            '删除飞书日程',
            '阅读文档',
            '查看文档段落',
            '新建文档',
            '追加文档段落',
            '替换文档段落',
            '查看知识空间',
            '解析知识库链接',
            '浏览知识库目录',
            '浏览文件夹',
            '搜索云文档',
            '读取单元格范围',
            '查看单元格与公式',
            '查看工作表列表',
            '查看数据表记录',
            '查看数据表列表',
            '查看字段',
            '查看任务详情',
            '查看分配给我的任务',
            '查看相关任务',
            '搜索任务',
            '查看任务清单',
            '查看清单中的任务',
            '查看子任务',
            '读取飞书妙记转写',
            '搜索飞书妙记',
            '读取飞书妙记基础信息',
            '读取飞书妙记产物',
            '查看画板内容',
            '提取图表源码',
            '以飞书机器人身份发送附件',
            ...feishuMcpTools.map((tool) => tool.title)
          ].sort()
        );
        expect(report.json().scopeTitles['docx:document:readonly']).toBe('读取文档');
        expect(report.body).not.toContain('fixture-app');
        const sync = (extra: object = {}, origin = 'http://127.0.0.1') =>
          host.app.inject({
            method: 'POST',
            url: base + '/sync',
            headers: { host: '127.0.0.1', origin, cookie: 'isolated_permissions=' + boot.token },
            payload: {
              connectionId: user.connectionId,
              appId: app.appId,
              afterConsent: true,
              ...extra
            }
          });
        expect((await sync({}, 'https://other.test')).statusCode).toBe(403);
        expect((await sync({ tenantId: newEntityId() })).statusCode).toBe(403);
        expect((await sync({ appId: newEntityId() })).statusCode).toBe(409);
        expect((await sync({ connectionId: appConnection.connectionId })).statusCode).toBe(404);
        expect((await sync({ scopes: ['extra:unmapped'] })).statusCode).toBe(400);
        expect((await sync({ connectionId: otherUser.connectionId })).json().platform).toEqual({
          status: 'unconnected'
        });
        const observed = await sync();
        expect(observed.statusCode, observed.body).toBe(200);
        expect(observed.json()).toMatchObject({
          selectedId: user.connectionId,
          account: { scopes: ['docx:document'], disabledModules: ['drive', ...mcpModules] },
          features: [],
          platform: { status: 'verified', scopes: report.json().platform.scopes }
        });
        expect(observed.json().identities).toEqual(summary.json().identities);
        expect(observed.json()).not.toHaveProperty('appBinding');
        expect(observed.body).not.toContain('fixture-app');
        const savedScopes = ['offline_access', 'docx:document'];
        await core.updateConnection(otherUser.connectionId, { grantedScopes: savedScopes });
        await host.runtime.context.credentials.modifyRecord(
          tenantId,
          credentialKey('provider-app', app.appId),
          () => ({ clientSecret: 'isolated-client-secret' })
        );
        const otherCredential = credentialKey('connection', otherUser.connectionId);
        const rotate = () => sync({ connectionId: otherUser.connectionId, afterConsent: false });
        const replace = (tenant: string) =>
          host.runtime.context.credentials.modifyRecord(tenantId, otherCredential, () => ({
            tenant,
            subject: 'ou_test_tenant-b',
            label: 'user',
            token: 'old-test-token',
            refreshToken: 'test-refresh',
            refreshExpiresAt: Date.now() + 60000
          }));
        await replace('tenant-a');
        expect((await rotate()).statusCode).toBe(409);
        await replace('tenant-b');
        send.mockResolvedValueOnce(
          Response.json({
            code: 0,
            token_type: 'Bearer',
            access_token: 'incomplete',
            expires_in: 3600
          })
        );
        expect((await rotate()).statusCode).toBe(503);
        expect(await core.connectionOf(otherUser.connectionId)).toMatchObject({
          grantedScopes: savedScopes,
          credentialRevision: 1,
          status: 'active'
        });
        await core.updateConnection(user.connectionId, { expiresAt: new Date(0).toISOString() });
        expect((await get(url)).json().account).toMatchObject({ status: 'expired', scopes: [] });
        await core.updateConnection(appConnection.connectionId, { status: 'revoked' });
        expect((await get(url)).json().platform.status).toBe('unconnected');
        expect((await get('?identity=' + newEntityId())).statusCode).toBe(404);
        expect(send).toHaveBeenCalledTimes(4);
      } finally {
        prepare.mockRestore();
      }
    } finally {
      await host.close();
      await rm(root, { recursive: true, force: true });
    }
  }
);

it(
  'registers a personal OAuth client through Feishu and resumes polling without exposing secrets',
  { timeout: 180000 },
  async () => {
    const { root, host } = await isolatedHost();
    const provider = vi
      .fn()
      .mockResolvedValueOnce(
        Response.json({
          device_code: 'private-device',
          user_code: 'user-code',
          expires_in: 600,
          interval: 1
        })
      )
      .mockResolvedValueOnce(
        Response.json({
          client_id: 'cli_webtest',
          client_secret: 'private-app-secret',
          user_info: { tenant_brand: 'feishu' }
        })
      );
    try {
      const boot = await host.owners.bootstrap({ ip: '127.0.0.1', userAgent: 'isolated' });
      const { installationId } = await hostPluginBinding(host, 'feishu');
      const transport = host.runtime.context.connections.registry.providerOf('feishu')!.transport!;
      vi.spyOn(transport, 'prepare').mockResolvedValue({ send: provider });
      const headers = {
        host: '127.0.0.1',
        origin: 'http://127.0.0.1',
        cookie: 'isolated_permissions=' + boot.token
      };
      const consent = (appId?: string) =>
        host.app.inject({
          method: 'POST',
          url: '/api/v1/connections/attempts',
          headers,
          payload: {
            providerId: 'feishu',
            authMethod: 'device-code',
            requestedScopes: ['offline_access'],
            ...(appId && { appId })
          }
        });
      const missing = await consent();
      expect(missing.json()).toMatchObject({ error: { code: 'app_missing' } });
      const post = (payload: object, origin = 'http://127.0.0.1') =>
        host.app.inject({
          method: 'POST',
          url: '/api/v1/standard-plugins/installations/' + installationId + '/feishu-personal-app',
          headers: { ...headers, origin },
          payload
        });
      expect((await post({ action: 'start' }, 'https://untrusted.test')).statusCode).toBe(403);
      expect(provider).not.toHaveBeenCalled();
      const begin = await post({ action: 'start' });
      expect(begin.statusCode, begin.body).toBe(200);
      expect(begin.json()).toEqual({
        phase: 'waiting',
        attemptId: expect.any(String),
        url: 'https://open.feishu.cn/page/cli?user_code=user-code',
        intervalMs: 1000
      });
      const poll = { action: 'poll', attemptId: begin.json().attemptId };
      expect((await post({ action: 'start' })).json()).toEqual(begin.json());
      const stale = await post({ ...poll, attemptId: newEntityId() });
      expect(stale.statusCode).toBe(409);
      expect(stale.json().error.code).toBe('feishu_personal_app_registration_failed');
      expect((await post(poll)).json()).toEqual(begin.json());
      expect(provider).toHaveBeenCalledTimes(1);
      await new Promise((resolve) => setTimeout(resolve, 1050));
      const complete = await post(poll);
      expect(complete.statusCode, complete.body).toBe(200);
      expect(complete.json()).toEqual({ phase: 'ready', appId: expect.any(String) });
      expect((await post(poll)).json()).toEqual(complete.json());
      expect((await post({ action: 'start' })).json()).toEqual(complete.json());
      expect(provider).toHaveBeenCalledTimes(2);
      const core = new SqlConnectionCoreStore(sqliteEngine(host.runtime.context.sqliteDatabase));
      expect(await core.appOf(complete.json().appId)).toMatchObject({
        providerId: 'feishu',
        clientType: 'confidential',
        clientId: 'cli_webtest',
        appType: 'personal',
        status: 'active'
      });
      const url = 'https://accounts.feishu.cn/oauth/v1/device/verify?user_code=consent';
      const existingScopes = [
        'offline_access',
        ...Array.from({ length: 60 }, (_, i) => 'historical:' + i)
      ];
      provider
        .mockResolvedValueOnce(
          Response.json({
            device_code: 'private-grant',
            user_code: 'consent',
            verification_uri_complete: url,
            interval: 1,
            expires_in: 600
          })
        )
        .mockResolvedValueOnce(
          Response.json({
            code: 0,
            access_token: 'private-access',
            token_type: 'Bearer',
            expires_in: 3600,
            refresh_token: 'private-refresh',
            refresh_token_expires_in: 86400,
            scope: existingScopes.join(' ')
          })
        )
        .mockResolvedValueOnce(
          Response.json({
            code: 0,
            data: { open_id: 'ou-isolated', tenant_key: 'test-tenant', name: '网页授权账号' }
          })
        );
      const grant = await consent(complete.json().appId);
      expect(grant.json()).toMatchObject({
        status: 'pending',
        step: { kind: 'show-code', verificationUri: url }
      });
      expect(grant.body).not.toContain('private-');
      await vi.waitFor(
        async () => {
          const report = await host.app.inject({
            headers,
            url:
              '/api/v1/standard-plugins/installations/' +
              installationId +
              '/feishu-permissions?view=account'
          });
          expect(report.json()).toMatchObject({
            identities: [{ kind: 'user', label: '网页授权账号' }],
            account: { status: 'active', scopes: existingScopes }
          });
        },
        { timeout: 6000, interval: 100 }
      );
      const owner = (await host.owners.current())!;
      const [original] = await core.listConnections(owner.tenantId, owner.userId, {
        providerId: 'feishu'
      });
      const incremental = (body: Record<string, unknown>) =>
        host.app.inject({
          method: 'POST',
          url: '/api/v1/connections/attempts',
          headers,
          payload: {
            providerId: 'feishu',
            authMethod: 'device-code',
            appId: complete.json().appId,
            requestedScopes: ['sheets:spreadsheet:readonly', 'offline_access'],
            includeGrantedScopes: true,
            ...body
          }
        });
      expect((await incremental({})).statusCode).toBe(400);
      expect(
        (
          await incremental({
            connectionId: original!.connectionId,
            requestedScopes: existingScopes
          })
        ).statusCode
      ).toBe(400);
      const renewedScopes = ['sheets:spreadsheet:readonly', 'offline_access', existingScopes[1]!];
      provider
        .mockImplementationOnce(async (request: Request) => {
          const scopes = new URLSearchParams(await request.text()).get('scope')?.split(' ');
          expect(scopes).toEqual(['sheets:spreadsheet:readonly', ...existingScopes]);
          return Response.json({
            device_code: 'private-extension',
            user_code: 'consent',
            verification_uri_complete: url,
            interval: 1,
            expires_in: 600
          });
        })
        .mockResolvedValueOnce(
          Response.json({
            code: 0,
            token_type: 'Bearer',
            access_token: 'private-renewed',
            refresh_token: 'private-replacement',
            refresh_token_expires_in: 86400,
            expires_in: 3600,
            scope: renewedScopes.join(' ')
          })
        )
        .mockResolvedValueOnce(
          Response.json({
            code: 0,
            data: { open_id: 'ou-isolated', tenant_key: 'test-tenant', name: '网页授权账号' }
          })
        );
      const extended = await incremental({ connectionId: original!.connectionId });
      expect(extended.statusCode, extended.body).toBe(200);
      expect(extended.json().step.verificationUri).toBe(url);
      await vi.waitFor(
        async () => {
          expect(await core.connectionOf(original!.connectionId)).toMatchObject({
            grantedScopes: renewedScopes,
            credentialRevision: original!.credentialRevision + 1
          });
        },
        { timeout: 6000, interval: 100 }
      );
      const sync = (afterConsent = false) =>
        host.app.inject({
          method: 'POST',
          url: `/api/v1/standard-plugins/installations/${installationId}/feishu-permissions/sync`,
          headers,
          payload: {
            appId: complete.json().appId,
            connectionId: original!.connectionId,
            afterConsent
          }
        });
      const accepted = (await sync(true)).json();
      expect(accepted.account.scopes).toEqual(renewedScopes);
      provider.mockImplementationOnce(async (request: Request) => {
        expect(request.url).toBe('https://accounts.feishu.cn/oauth/v3/token');
        const params = new URLSearchParams(await request.text());
        expect(params.get('grant_type')).toBe('refresh_token');
        expect(params.get('refresh_token')).toBe('private-replacement');
        expect(params.get('scope')).toBe(renewedScopes.join(' '));
        return Response.json({
          code: 0,
          token_type: 'Bearer',
          access_token: 'private-rotated',
          expires_in: 3600,
          scope: ''
        });
      });
      const updated = await sync();
      expect(updated.statusCode, updated.body).toBe(200);
      expect(updated.body).not.toContain('private-');
      expect(updated.json()).toMatchObject({
        account: {
          status: 'active',
          scopes: [],
          disabledModules: accepted.account.disabledModules
        },
        userBinding: { grantedScopes: [] },
        platform: { status: 'unconnected' }
      });
      expect(await core.connectionOf(original!.connectionId)).toMatchObject({
        grantedScopes: [],
        credentialRevision: original!.credentialRevision + 2
      });
      expect((await sync()).json().account).toMatchObject({ status: 'expired', scopes: [] });
    } finally {
      await host.close();
      await rm(root, { recursive: true, force: true });
    }
  }
);
