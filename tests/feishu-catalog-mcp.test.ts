import { expect, it } from 'vitest';
import type { ConnectorExec } from '@keeco/connections';
import { shippedDeclaration } from '@keeco/plugins/composition';
import { createFeishuMcpConnector } from '../packages/plugins/src/modules/feishu/provider/mcp.js';
import {
  availableCatalog,
  catalogByName,
  catalogRoutes,
  feishuMcpCatalog
} from '../packages/plugins/src/modules/feishu/provider/catalog.js';
import { feishuProviderDefinition } from '../packages/plugins/src/modules/feishu/provider/provider.js';

const connector = createFeishuMcpConnector();
const provider = feishuProviderDefinition();
function account(enabled: string[], scopes: string[], operations: string[] = [], remote = true) {
  const modules = new Set(enabled.map((name) => catalogByName.get(name)?.id ?? name));
  const requests: Request[] = [];
  const grant = {
    enabledOperations: operations,
    grantedScopes: scopes,
    disabledModules: provider.hooks.defaultDisabledModules!.filter((id) => !modules.has(id))
  };
  const exec: ConnectorExec = {
    grant,
    signal: new AbortController().signal,
    authority: {
      runId: 'test',
      callId: 'action',
      operationVersion: '1.0.0',
      idempotencyKey: 'test:action'
    },
    markEffectStarted() {},
    fetch: Object.assign(
      async (url: string | URL | Request, init?: RequestInit) => {
        const req = new Request(url, init);
        requests.push(req.clone());
        expect(req.redirect).toBe('manual');
        if (req.url === 'https://mcp.feishu.cn/mcp') {
          const { id, method, params } = await req.json();
          const name = req.headers.get('x-lark-mcp-allowed-tools');
          expect(name).toBe('search-groups');
          if (method === 'notifications/initialized') return new Response(null, { status: 202 });
          const ok = (result: unknown) => Response.json({ jsonrpc: '2.0', id, result });
          if (method === 'initialize')
            return ok({
              protocolVersion: '2024-11-05',
              serverInfo: { name: 'Feishu', version: '1.0.0' },
              capabilities: { tools: {} }
            });
          if (method === 'tools/list')
            return ok({
              tools: remote
                ? [
                    {
                      name,
                      inputSchema: {
                        type: 'object',
                        properties: { query: { type: 'string' } },
                        required: ['query'],
                        additionalProperties: false
                      }
                    }
                  ]
                : []
            });
          expect(method).toBe('tools/call');
          expect(params).toEqual({ name, arguments: { query: '开发' } });
          return ok({ content: [{ type: 'text', text: 'ok' }] });
        }
        return Response.json({
          code: 0,
          data: { ok: true, next: { page_token: 'next', access_token: 'private-token' } }
        });
      },
      { boundOrigins: provider.endpoints.origins }
    )
  };
  return { exec, requests, run: (id: string, input: unknown) => connector.invoke(id, input, exec) };
}

it('limits the live catalog to the current account, enabled modules, granted alternatives and allowed operations', async () => {
  const scopes = ['wiki:wiki:readonly', 'task:section:write'];
  const a = account(['wiki.spaces.get', 'wiki.spaces.list', 'task.sections.create'], scopes, [
    'discover',
    'catalog-read'
  ]);
  const b = account(['task.sections.create', 'wiki.spaces.get'], ['task:section:write']);
  const [page, other] = await Promise.all([
    a.run('discover', { query: '飞书 知识库 wiki', limit: 1 }),
    b.run('discover', {})
  ]);
  expect(page).toMatchObject({
    tools: [{ name: 'wiki.spaces.get', capability: 'connector.feishu-mcp.catalog-read' }],
    nextOffset: 1
  });
  expect(other).toMatchObject({
    tools: [{ name: 'task.sections.create', risk: 'write' }],
    nextOffset: null
  });
  await expect(a.run('discover', { offset: 1 })).resolves.toMatchObject({
    tools: [{ name: 'wiki.spaces.list' }],
    nextOffset: null
  });
  await expect(a.run('discover', { name: 'task.sections.create' })).rejects.toMatchObject({
    code: 'feishu_mcp_not_available'
  });
  await expect(account([], scopes).run('discover', {})).resolves.toEqual({
    tools: [],
    nextOffset: null
  });
  expect([...a.requests, ...b.requests]).toHaveLength(0);
});

it('requires the discovery route and keeps privileged mutations out of normal and read-only grants', async () => {
  const name = 'im.chat.managers.add_managers';
  expect(availableCatalog(['catalog-read'])).toEqual([]);
  for (const id of [
    name,
    'im.chat.members.create',
    'calendar.event.attendee.batch_delete',
    'mail.user_mailbox.sent_message.recall',
    'mail.user_mailbox.thread.batch_trash',
    'task.tasklists.remove_members'
  ])
    expect(catalogByName.get(id)?.risk, id).toBe('high-risk-write');
  const a = account([name], ['im:chat.managers:write_only'], ['discover', 'catalog-write']);
  await expect(a.run('catalog-write', { name, arguments: {} })).rejects.toMatchObject({
    code: 'feishu_mcp_not_available'
  });
  const b = account(
    ['drive.file.comments.patch', 'task.custom_field_options.create', 'approval.approvals.search'],
    ['drive:drive:readonly', 'task:tasklist:read', 'approval:approval:read']
  );
  await expect(b.run('discover', {})).resolves.toMatchObject({
    tools: [{ name: 'approval.approvals.search', risk: 'read' }]
  });
  expect([...a.requests, ...b.requests]).toHaveLength(0);
});

it('discovers a generated schema then calls a permission-bound MCP method with validated path and query', async () => {
  const name = 'wiki.spaces.get';
  const a = account([name], ['wiki:space:read']);
  await expect(a.run('discover', { name })).resolves.toMatchObject({
    name,
    inputSchema: { properties: { path: { required: ['space_id'] } } }
  });
  expect(a.requests).toHaveLength(0);
  const result = await a.run('catalog-read', {
    name,
    arguments: { path: { space_id: '721' }, params: { lang: 'zh' } }
  });
  expect(result).toMatchObject({ structuredContent: { ok: true, next: { page_token: 'next' } } });
  expect(JSON.stringify(result)).not.toContain('private-token');
  expect(a.requests).toHaveLength(1);
  expect(a.requests[0]!.url).toBe('https://open.feishu.cn/open-apis/wiki/v2/spaces/721?lang=zh');
  expect(a.requests[0]!.method).toBe('GET');
});

it('separates reads, writes and high-risk changes and rechecks the grant without trusting previous discovery', async () => {
  const create = 'task.sections.create',
    remove = 'task.sections.delete';
  const a = account([create, remove], ['task:section:write']);
  const data = { name: '本周', resource_type: 'my_tasks' };
  const input = { name: create, arguments: { data } };
  const deletion = { name: remove, arguments: { path: { section_guid: 'section_1' } } };
  await a.run('discover', { name: create });
  for (const [route, payload] of [
    ['catalog-read', input],
    ['catalog-sensitive', input],
    ['catalog-write', deletion]
  ] as const)
    await expect(a.run(route, payload)).rejects.toThrow();
  expect(a.requests).toHaveLength(0);
  await a.run('catalog-write', input);
  await a.run('catalog-sensitive', deletion);
  expect(a.requests.map((r) => [r.method, r.url])).toEqual([
    ['POST', 'https://open.feishu.cn/open-apis/task/v2/sections'],
    ['DELETE', 'https://open.feishu.cn/open-apis/task/v2/sections/section_1']
  ]);
  expect(await a.requests[0]!.json()).toEqual(data);
  const revoked = account([], ['task:section:write']);
  await expect(revoked.run('catalog-write', input)).rejects.toThrow();
  expect(revoked.requests).toHaveLength(0);
});

it('refuses missing scopes, IDs from another mailbox, alternate routes and caller-provided credentials', async () => {
  const name = 'wiki.spaces.get';
  const mail = 'mail.user_mailbox.folder.get';
  const batch = 'mail.user_mailbox.message.batch_get';
  const a = account(
    [name, mail, batch],
    ['wiki:wiki:readonly', 'mail:user_mailbox.folder:read', 'mail:user_mailbox.message:readonly']
  );
  await expect(a.run('discover', { name: batch })).rejects.toThrow();
  for (const space_id of ['get_node', '..', '../other', '?a=b', '%2f', '//bad.invalid', 'a#secret'])
    await expect(
      a.run('catalog-read', { name, arguments: { path: { space_id } } })
    ).rejects.toThrow();
  for (const input of [
    { name, arguments: { path: { space_id: '1' }, params: { access_token: 'override' } } },
    { name, arguments: { path: { space_id: '1' }, headers: { authorization: 'override' } } },
    { name, arguments: { path: { space_id: '1' } }, url: 'https://bad.invalid' },
    { name: mail, arguments: { path: { folder_id: 'INBOX', user_mailbox_id: 'other' } } },
    { name: 'task.v2.task.create', arguments: {} },
    { name: 'arbitrary', arguments: {} }
  ])
    await expect(a.run('catalog-read', input)).rejects.toThrow();
  expect(a.requests).toHaveLength(0);
});

it('only lists remote names actually returned by Feishu and rejects unavailable tools at call time', async () => {
  const name = 'search-groups';
  const disabled = account([name], ['im:chat:read'], [], false);
  await expect(disabled.run('discover', {})).resolves.toMatchObject({
    tools: [],
    warning: expect.any(String)
  });
  await expect(
    disabled.run('catalog-read', { name, arguments: { query: '开发' } })
  ).rejects.toThrow();
  const a = account([name], ['im:chat:read']);
  await expect(a.run('discover', { name })).resolves.toMatchObject({
    name,
    inputSchema: { required: ['query'] }
  });
  await expect(
    a.run('catalog-read', { name, arguments: { query: '开发' } })
  ).resolves.toMatchObject({ content: [{ text: 'ok' }] });
});

it('keeps catalog scope declarations, typed MCP contracts and opt-in groups in sync', async () => {
  const declared = shippedDeclaration('feishu').connections?.find((c) => c.id === 'feishu');
  if (!declared || !('scopes' in declared)) throw Error('missing provider');
  const modules = new Set(provider.hooks.defaultDisabledModules);
  expect(new Set(feishuMcpCatalog.map((t) => t.id)).size).toBe(feishuMcpCatalog.length);
  for (const tool of catalogByName.values()) {
    expect(modules.has(tool.id), tool.name).toBe(true);
    expect(tool.scopes.length).toBeGreaterThan(0);
    for (const scope of tool.scopes.flat())
      expect(Object.hasOwn(declared.scopes, scope), scope).toBe(true);
    if (tool.remote) continue;
    const enabled = [tool.name];
    if (tool.name === 'mail.user_mailbox.draft.send') {
      const senderOnly = account(enabled, tool.scopes[0]!);
      await expect(senderOnly.run('discover', { name: tool.name })).rejects.toMatchObject({
        code: 'feishu_mcp_not_available'
      });
      expect(senderOnly.requests).toHaveLength(0);
      enabled.push('mail.user_mailbox.draft.get');
    }
    const a = account(enabled, tool.scopes[0]!);
    await expect(a.run('discover', { name: tool.name }), tool.name).resolves.toMatchObject({
      name: tool.name,
      capability: 'connector.feishu-mcp.' + catalogRoutes[tool.risk],
      inputSchema: { type: 'object' }
    });
    expect(a.requests).toHaveLength(0);
  }
}, 20000);
