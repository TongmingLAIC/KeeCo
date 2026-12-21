import { createHash } from 'node:crypto';
import { expect, it, vi } from 'vitest';
import { InMemoryCredentialStore } from '@keeco/credentials';
import {
  readDisabledConnectionModules,
  setConnectionModuleAccess,
  type ConnectorExec
} from '@keeco/connections';
import { createFeishuMcpConnector } from '../packages/plugins/src/modules/feishu/provider/mcp.js';
import { feishuProviderDefinition } from '../packages/plugins/src/modules/feishu/provider/provider.js';
import {
  automaticModule,
  catalogByName
} from '../packages/plugins/src/modules/feishu/provider/catalog.js';

const grant = 'insights:report:read';
const name = 'insights.reports.get';

function fixture() {
  const plugin = createFeishuMcpConnector();
  const hooks = feishuProviderDefinition().hooks;
  const policy = new InMemoryCredentialStore();
  const base = plugin.publicCatalog!.baseUrl;
  const discovery: string[] = [];
  const requests: Request[] = [];
  let revision = 1;
  let corrupt = false;
  const metadata = Object.assign(
    async (url: string | URL | Request, init?: RequestInit) => {
      const req = new Request(url, init);
      discovery.push(req.url);
      if (req.method !== 'GET' || [...req.headers].length || req.body)
        throw Error('unexpected request');
      const get = {
        id: 'reports.get',
        path: 'reports/{id}',
        httpMethod: 'GET',
        risk: 'read',
        accessTokens: ['user'],
        parameters: { id: { type: 'string', location: 'path', required: true } },
        scopes: [grant],
        description: '读取报告'
      };
      const list = {
        ...get,
        id: 'reports.list',
        path: 'reports',
        parameters: {},
        description: '列出报告'
      };
      const methods =
        revision === 1
          ? { list }
          : revision === 2
            ? { list, get }
            : { get: { ...get, description: '查询报告' } };
      const body = JSON.stringify({
        name: 'insights',
        title: '洞察 API',
        servicePath: '/open-apis/insights/v1',
        resources: { reports: { methods } }
      });
      if (req.url === base + 'manifest.json')
        return Response.json({
          schema_version: 1,
          services: [
            {
              name: 'insights',
              file: 'services/insights.json',
              revision,
              sha256: createHash('sha256').update(body).digest('hex'),
              size: Buffer.byteLength(body)
            }
          ]
        });
      if (req.url !== base + 'services/insights.json') throw Error('unexpected source');
      return new Response(corrupt ? body.replace('报告', '错误') : body);
    },
    { boundOrigins: [new URL(base).origin] }
  );
  const set = (user: string, enabled: boolean, module = automaticModule) =>
    setConnectionModuleAccess(policy, 'tenant', user, module, enabled);
  const run = async (user: string, id: string, raw: unknown, scopes = [grant]) => {
    const exec: ConnectorExec = {
      signal: new AbortController().signal,
      authority: { runId: 'run', callId: 'call' },
      grant: {
        grantedScopes: scopes,
        enabledOperations: [],
        disabledModules: await readDisabledConnectionModules(
          policy,
          'tenant',
          user,
          undefined,
          hooks.defaultDisabledModules,
          hooks.defaultModuleParent
        )
      },
      catalogFetch: metadata,
      fetch: Object.assign(
        async (url: string | URL | Request, init?: RequestInit) => {
          const request = new Request(url, init);
          requests.push(request);
          return Response.json({ code: 0, data: { report: 'sample' } });
        },
        { boundOrigins: ['https://open.feishu.cn'] }
      ),
      markEffectStarted() {}
    };
    return plugin.invoke(id, raw, exec);
  };
  return {
    plugin,
    discovery,
    requests,
    set,
    run,
    advance: () => {
      revision++;
    },
    corrupt: () => {
      corrupt = true;
    }
  };
}

it('FS-T087 keeps document-specific event checks off until explicitly enabled', async () => {
  const f = fixture();
  const tool = catalogByName.get('drive.files.get_subscribe')!;
  const discover = () => f.run('a', 'discover', { name: tool.name }, ['drive:drive']);
  await f.set('a', true);
  await expect(discover()).rejects.toMatchObject({ code: 'feishu_mcp_not_available' });
  await f.set('a', true, tool.id);
  await expect(discover()).resolves.toMatchObject({ name: tool.name, risk: 'read' });
  expect(f.requests).toHaveLength(0);
});

it.each([
  ['drive.user.subscription_status', 'mcp-catalog-85263d5d9c25f3c16d1be5a15b7a740c'],
  ['mail.user_mailbox.draft.send', 'mcp-catalog-ed7a49da1bf3c9dde877af562bb9dd8e'],
  ['mail.user_mailbox.draft.get', 'mcp-catalog-511824cc6417df1de4d5c98c711513d5'],
  ['okr.objectives.patch', 'mcp-catalog-f951eaa2dc8085544e706a4435f7ec4e'],
  ['slides.xml_presentation.history.revert', 'mcp-catalog-4fb423af890bab8345650489b92d35a1']
])('preserves an explicit denial of %s when the input contract changes', async (name, previous) => {
  const f = fixture();
  const tool = catalogByName.get(name)!;
  const discover = (user: string) => f.run(user, 'discover', { name }, tool.scopes[0]!);
  await f.set('a', false, previous);
  await f.set('a', true);
  await f.set('b', true, previous);
  await expect(discover('b')).rejects.toMatchObject({ code: 'feishu_mcp_not_available' });
  await f.set('b', true);
  await expect(discover('b')).resolves.toMatchObject({ name });
  await expect(discover('a')).rejects.toMatchObject({ code: 'feishu_mcp_not_available' });
  await f.set('a', true, tool.id);
  await expect(discover('a')).resolves.toMatchObject({ name });
  expect(f.requests).toHaveLength(0);
});

it('activates an entirely new scoped tool without restarting, separates accounts and respects removal, local denials and revocation', async () => {
  const time = vi.spyOn(Date, 'now');
  try {
    const f = fixture();
    expect(catalogByName.has(name)).toBe(false);
    await expect(f.run('a', 'discover', {})).resolves.toEqual({ tools: [], nextOffset: null });
    expect(f.discovery).toHaveLength(0);
    await f.set('a', true);
    await f.set('b', true);
    const [first, second] = await Promise.all([
      f.run('a', 'discover', {}),
      f.run('b', 'discover', {}, [])
    ]);
    expect(first).toMatchObject({ tools: [{ name: 'insights.reports.list' }] });
    expect(second).toMatchObject({ tools: [] });
    expect(f.discovery).toHaveLength(2);
    const advance = () => {
      f.advance();
      time.mockReturnValue(Date.now() + 3_601_000);
    };
    advance();
    await expect(f.run('a', 'discover', { query: '洞察' })).resolves.toMatchObject({
      tools: [{ name }, { name: 'insights.reports.list' }]
    });
    await expect(f.run('a', 'discover', { name })).resolves.toMatchObject({
      inputSchema: { properties: { path: { required: ['id'] } } }
    });
    const args = { name, arguments: { path: { id: '42' } } };
    await expect(f.run('a', 'catalog-read', args)).resolves.toMatchObject({
      structuredContent: { report: 'sample' }
    });
    expect(f.requests[0]!.url).toBe('https://open.feishu.cn/open-apis/insights/v1/reports/42');
    await expect(f.run('b', 'catalog-read', args, [])).rejects.toThrow();
    await expect(f.run('a', 'catalog-read', args, [])).rejects.toThrow();
    await expect(f.run('c', 'catalog-read', args)).rejects.toThrow();
    const id = (await f.plugin.feishuCatalog()).catalog.byName.get(name)!.id;
    await f.set('a', false, id);
    advance();
    await expect(f.run('a', 'catalog-read', args)).rejects.toThrow();
    await expect(f.run('b', 'discover', {})).resolves.toMatchObject({ tools: [{ name }] });
    await expect(
      f.run('b', 'catalog-read', { name: 'insights.reports.list', arguments: {} })
    ).rejects.toThrow();
    await f.set('b', false);
    await expect(f.run('b', 'catalog-read', args)).rejects.toThrow();
    expect(f.requests).toHaveLength(1);
    expect(f.discovery).toHaveLength(6);
  } finally {
    time.mockRestore();
  }
});

it('keeps the last verified catalog on digest failure and never runs an unverified method', async () => {
  const time = vi.spyOn(Date, 'now');
  try {
    const f = fixture();
    await f.set('a', true);
    await f.run('a', 'discover', {});
    const old = await f.plugin.feishuCatalog();
    expect(old.status.source).toBe('online');
    time.mockReturnValue(Date.now() + 3_601_000);
    f.advance();
    f.corrupt();
    await expect(f.run('a', 'discover', { name })).rejects.toThrow();
    const next = await f.plugin.feishuCatalog();
    expect(next.catalog).toBe(old.catalog);
    expect(next.status).toEqual({ ...old.status, source: 'cached' });
    await f.run('a', 'discover', {});
    expect(f.discovery).toHaveLength(4);
    expect(f.requests).toHaveLength(0);
  } finally {
    time.mockRestore();
  }
});
