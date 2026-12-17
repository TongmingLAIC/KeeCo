import { expect, it } from 'vitest';
import {
  ConnectionsHost,
  connectorToolCapabilities,
  createAuthMethodPlugin,
  type ConnectorExec
} from '@keeco/connections';
import { Context } from '@keeco/cordis';
import { InMemoryCredentialStore } from '@keeco/credentials';
import { createFeishuAppAuthMethod, createFeishuPlugin } from '@keeco/plugins/feishu';
import { createFeishuMcpConnector } from '../packages/plugins/src/modules/feishu/provider/mcp.js';
import { feishuMcpTools } from '../packages/plugins/src/modules/feishu/provider/mcp-tools.js';

const schema = {
  type: 'object',
  properties: { docID: { type: 'string' } },
  required: ['docID'],
  additionalProperties: false
};
const connector = createFeishuMcpConnector();
function fixture(
  options: {
    listed?: string[];
    error?: boolean;
    redirect?: boolean;
    minimal?: boolean;
    unauthorized?: boolean;
  } = {}
) {
  const controller = new AbortController();
  const calls: { method: string; params?: unknown }[] = [];
  const exec: ConnectorExec = {
    signal: controller.signal,
    authority: { runId: 'run', callId: 'call', operationVersion: '1.0.0' },
    secret: async () => {
      throw new Error('no raw credentials');
    },
    markEffectStarted: () => {},
    fetch: Object.assign(
      async (url: string | URL | Request, init?: RequestInit) => {
        const request = new Request(url, init);
        expect(request.url).toBe('https://mcp.feishu.cn/mcp');
        expect(request.method).toBe('POST');
        expect(request.redirect).toBe('manual');
        expect(request.headers.get('authorization')).toBeNull();
        expect(request.headers.get('x-lark-mcp-uat')).toBeNull();
        const name = request.headers.get('x-lark-mcp-allowed-tools');
        expect(name).toBeTruthy();
        const { method, params, id } = await request.json();
        calls.push({ method, params });
        if (options.redirect) return Response.redirect('https://elsewhere.invalid');
        if (options.unauthorized) return new Response('sensitive', { status: 403 });
        if (method === 'notifications/initialized')
          return new Response(null, { status: options.minimal ? 404 : 202 });
        const ok = (result: unknown) =>
          Response.json(
            { jsonrpc: '2.0', id, result },
            { headers: { 'mcp-session-id': 'fixture' } }
          );
        if (method === 'initialize')
          return ok({
            protocolVersion: '2024-11-05',
            serverInfo: { name: 'Lark MCP Server', version: '1.0.0' },
            ...(options.minimal ? {} : { capabilities: { tools: {} } })
          });
        expect(request.headers.get('mcp-session-id')).toBe('fixture');
        if (method === 'tools/list')
          return ok({
            tools: (options.listed ?? [name]).map((n) => ({ name: n, inputSchema: schema }))
          });
        if (method === 'tools/call') {
          expect(params.name).toBe(name);
          return ok({
            content: [{ type: 'text', text: options.error ? 'sensitive' : 'done' }],
            isError: !!options.error
          });
        }
        throw new Error('unexpected method');
      },
      { boundOrigins: ['https://mcp.feishu.cn'] }
    )
  };
  return {
    calls,
    controller,
    invoke: (name: string, input: unknown) => connector.invoke(name, input, exec)
  };
}
it('inspects only the selected tool without dispatching the write', async () => {
  const f = fixture();
  await expect(f.invoke('create-doc', {})).resolves.toMatchObject({
    name: 'create-doc',
    inputSchema: schema
  });
  expect(f.calls.map((c) => c.method)).toEqual([
    'initialize',
    'notifications/initialized',
    'tools/list'
  ]);
});
it('accepts the minimal initialize response documented for the remote service', async () => {
  const f = fixture({ minimal: true });
  await expect(f.invoke('get-user', {})).resolves.toMatchObject({ name: 'get-user' });
});
it('uses the selected identity and sends one scoped call for each supported remote tool', async () => {
  const remote = feishuMcpTools.filter((t) => t.remote);
  expect(remote).toHaveLength(10);
  for (const tool of remote) {
    const op = connector.operations.find((o) => o.id === tool.id);
    expect(op).toMatchObject({
      credentialIdentities: ['user'],
      effect: tool.write ? 'external-unknown' : 'none',
      requiredScopeAlternatives: tool.scopes
    });
    const f = fixture();
    const args = { docID: 'abc' };
    await expect(f.invoke(tool.id, { arguments: args })).resolves.toMatchObject({
      content: [{ type: 'text', text: 'done' }]
    });
    expect(f.calls.filter((c) => c.method === 'tools/call')).toEqual([
      { method: 'tools/call', params: { name: tool.name, arguments: args } }
    ]);
  }
});
it('rejects missing, unexpected and duplicate grants, invalid input and target overrides before dispatch', async () => {
  for (const listed of [
    [],
    ['update-doc'],
    ['fetch-doc', 'fetch-doc'],
    ['fetch-doc', 'update-doc']
  ]) {
    const f = fixture({ listed });
    await expect(f.invoke('fetch-doc', { arguments: { docID: 'x' } })).rejects.toMatchObject({
      code: 'feishu_mcp_not_available'
    });
    expect(f.calls.some((c) => c.method === 'tools/call')).toBe(false);
  }
  const f = fixture();
  await expect(f.invoke('fetch-doc', { name: 'update-doc' })).rejects.toMatchObject({
    code: 'feishu_invalid_input'
  });
  await expect(f.invoke('unknown', {})).rejects.toMatchObject({ code: 'feishu_invalid_input' });
  expect(f.calls).toHaveLength(0);
  await expect(f.invoke('fetch-doc', { arguments: { docID: 1 } })).rejects.toMatchObject({
    code: 'feishu_invalid_input'
  });
  expect(f.calls.some((c) => c.method === 'tools/call')).toBe(false);
});
it('fails closed on redirects, denial, cancellation and MCP errors without retrying writes or reflecting upstream details', async () => {
  for (const options of [{ redirect: true }, { unauthorized: true }, { error: true }]) {
    const f = fixture(options);
    await expect(f.invoke('update-doc', { arguments: { docID: 'abc' } })).rejects.toMatchObject({
      message: expect.not.stringContaining('sensitive')
    });
    expect(f.calls.filter((c) => c.method === 'tools/call')).toHaveLength(options.error ? 1 : 0);
  }
  const f = fixture();
  f.controller.abort();
  await expect(f.invoke('fetch-doc', {})).rejects.toMatchObject({ name: 'AbortError' });
  expect(f.calls).toHaveLength(0);
});

it('offers every declared office operation through MCP without network access during inspection', async () => {
  const office = feishuMcpTools.filter((t) => !t.remote);
  expect(office).toHaveLength(26);
  for (const tool of office) {
    const f = fixture();
    await expect(f.invoke(tool.id, {}), tool.name).resolves.toMatchObject({
      name: tool.name,
      inputSchema: { type: 'object' }
    });
    expect(f.calls).toHaveLength(0);
  }
});

it('executes an authorized task request only through its embedded MCP tool', async () => {
  const controller = new AbortController();
  const requests: Request[] = [];
  const exec: ConnectorExec = {
    signal: controller.signal,
    authority: {
      runId: 'run',
      callId: 'call',
      operationVersion: '1.0.0',
      idempotencyKey: 'run:call'
    },
    secret: async () => {
      throw new Error('no raw credentials');
    },
    markEffectStarted: () => {},
    fetch: Object.assign(
      async (url: string | URL | Request, init?: RequestInit) => {
        requests.push(new Request(url, init));
        return Response.json({ code: 0, data: { task: { guid: 'created', summary: 'test' } } });
      },
      { boundOrigins: ['https://open.feishu.cn'] }
    )
  };
  await expect(
    connector.invoke('task-v2-task-create', { arguments: { data: { summary: 'test' } } }, exec)
  ).resolves.toMatchObject({ structuredContent: { task: { guid: 'created' } } });
  expect(requests).toHaveLength(1);
  expect(requests[0]!.url.split('?')[0]).toBe('https://open.feishu.cn/open-apis/task/v2/tasks');
  expect(requests[0]!.method).toBe('POST');
  expect(await requests[0]!.json()).toMatchObject({ summary: 'test' });
});

it.each([true, false])(
  'mounts the shipped Web plugin without a CLI and respects the connection service gate (%s)',
  async (connections) => {
    const ctx = new Context();
    try {
      const host = new ConnectionsHost(ctx, { store: new InMemoryCredentialStore() });
      const plugin = await ctx.plugin(
        createFeishuPlugin({
          kind: 'web',
          connections,
          appAuth: createAuthMethodPlugin('feishu-client-credentials', createFeishuAppAuthMethod())
        })
      );
      const web = () =>
        connectorToolCapabilities(host.registry, {
          profile: 'web',
          platform: 'linux',
          arch: 'x64',
          publicIngress: true,
          loopbackCallback: false,
          keystore: 'server-kms',
          clis: {}
        }).filter((t) => t.connectorId === 'feishu-mcp');
      const tools = web();
      expect(tools.map((t) => t.operationId).sort()).toEqual(
        connections
          ? [
              ...feishuMcpTools.map((t) => t.id),
              'discover',
              'catalog-read',
              'catalog-write',
              'catalog-sensitive'
            ].sort()
          : []
      );
      if (connections) {
        const adapter = host.registry.connectorOf('feishu-mcp')!;
        const run = async (owner: string) => {
          const exec: ConnectorExec = {
            signal: new AbortController().signal,
            authority: { runId: owner, callId: 'test', operationVersion: '1.0.0' },
            secret: async () => {
              throw new Error('expected credential injection');
            },
            markEffectStarted: () => {
              throw new Error('unexpected write');
            },
            fetch: Object.assign(
              async (url: string | URL | Request, init?: RequestInit) => {
                const req = new Request(url, init);
                expect(req.url).toContain(
                  'https://open.feishu.cn/open-apis/mail/v1/user_mailboxes/me/messages?'
                );
                return Response.json({ code: 0, data: { items: [owner], has_more: false } });
              },
              { boundOrigins: ['https://open.feishu.cn'] }
            )
          };
          await expect(
            adapter.invoke('mail-v1-user-mailbox-message-list', { arguments: {} }, exec)
          ).resolves.toMatchObject({ structuredContent: { items: [owner] } });
        };
        await Promise.all([run('first'), run('second')]);
      }
      await plugin.dispose();
      expect(web()).toEqual([]);
    } finally {
      await ctx.fiber.dispose();
    }
  }
);
