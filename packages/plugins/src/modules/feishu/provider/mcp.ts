import {
  ConnectionInvokeError,
  ConnectorInvokeError,
  EgressError,
  type ConnectorDefinition,
  type ConnectorExec
} from '@keeco/connections';
import {
  createMcpHttpClient,
  createMcpInputValidator,
  type McpListedTool,
  type McpToolClient
} from '@keeco/protocol-mcp/sdk';
import { z } from 'zod';
import { catalogCall, discoverFeishuTools, discoveryOperations } from './mcp-discovery.js';
import {
  accountOperationManifests,
  type HostNetworkResolver,
  type PluginDeclaration
} from '@keeco/contracts';
import { createCatalogSync, publicCatalogSource } from './catalog-sync.js';
import {
  authorizedCatalogTool,
  automaticModule,
  bundledCatalog,
  type CatalogTool
} from './catalog.js';
import { feishuMcpEndpoint } from './mcp-credential.js';
import { feishuMcpTools } from './mcp-tools.js';
import { connectFeishuOfficeMcp } from './office-mcp.js';
import { attachmentDownload } from './attachment-mcp.js';

const inputSchema = {
  type: 'object',
  properties: {
    arguments: {
      type: 'object',
      description: '按授权后返回的 MCP inputSchema 填写。省略 arguments 可查看参数，不执行工具。',
      additionalProperties: true
    }
  },
  additionalProperties: false
};
const input = z.strictObject({ arguments: z.record(z.string(), z.unknown()).optional() });

async function connectRemote(name: string, exec: ConnectorExec): Promise<McpToolClient> {
  const client = createMcpHttpClient({
    identity: { name: 'keeco-feishu', version: '1.0.0' },
    endpoint: new URL(feishuMcpEndpoint),
    fetch: async (url, init) => {
      const request = new Request(url, init);
      exec.signal.throwIfAborted();
      // Feishu exposes only the POST RPC endpoint. Never follow SDK discovery or SSE listener requests.
      if (request.url !== feishuMcpEndpoint || request.method !== 'POST')
        return new Response(null, { status: 405 });
      const body = await request.text();
      const rpc = JSON.parse(body);
      if (
        !['initialize', 'notifications/initialized', 'tools/list', 'tools/call'].includes(
          rpc.method
        ) ||
        (rpc.method === 'tools/call' && rpc.params?.name !== name)
      )
        throw new Error('invalid_mcp_request');
      const headers = new Headers({
        'Content-Type': 'application/json',
        Accept: 'application/json, text/event-stream',
        'X-Lark-MCP-Allowed-Tools': name
      });
      for (const key of ['mcp-session-id', 'mcp-protocol-version']) {
        const value = request.headers.get(key);
        if (value) headers.set(key, value);
      }
      const response = await exec.fetch(feishuMcpEndpoint, {
        method: 'POST',
        headers,
        body,
        signal: AbortSignal.any([request.signal, exec.signal]),
        redirect: 'manual'
      });
      if (!response.ok || response.redirected) {
        await response.body?.cancel();
        if (rpc.method === 'notifications/initialized' && response.status === 404)
          return new Response(null, { status: 202 });
        if (response.status === 401 || response.status === 403)
          throw new ConnectorInvokeError(
            'feishu_mcp_permission',
            '请检查当前飞书账号的授权和应用权限。'
          );
        throw new ConnectorInvokeError(
          'feishu_mcp_unavailable',
          '飞书 MCP 请求失败，请检查服务状态和授权。'
        );
      }
      // The documented 2024-11-05 response omits capabilities. tools/list still has to prove availability.
      if (
        rpc.method === 'initialize' &&
        response.headers.get('content-type')?.includes('application/json')
      ) {
        const payload = await response.clone().json();
        if (
          payload.result?.protocolVersion === '2024-11-05' &&
          payload.result.capabilities === undefined
        ) {
          payload.result.capabilities = { tools: {} };
          const session = response.headers.get('mcp-session-id');
          return Response.json(payload, session ? { headers: { 'mcp-session-id': session } } : {});
        }
      }
      return response;
    }
  });
  try {
    await client.connect({ signal: exec.signal });
    return client;
  } catch (error) {
    await client.close().catch(() => undefined);
    throw error;
  }
}

export function createFeishuMcpConnector(
  resolve?: HostNetworkResolver,
  declaration?: PluginDeclaration
): ConnectorDefinition & { feishuCatalog: ReturnType<typeof createCatalogSync> } {
  const feishuCatalog = createCatalogSync();
  const currentCatalog = async (exec: ConnectorExec) =>
    exec.grant && !exec.grant.disabledModules.includes(automaticModule)
      ? (await feishuCatalog(exec.catalogFetch, exec.signal)).catalog
      : bundledCatalog;
  return {
    publicCatalog: publicCatalogSource(resolve),
    attachmentDownload,
    feishuCatalog,
    id: 'feishu-mcp',
    provider: 'feishu',
    version: '1.0.0',
    includeGrant: true,
    operations: declaration
      ? accountOperationManifests(declaration, 'feishu', 'feishu-mcp', 60_000)
      : [
          ...discoveryOperations,
          ...feishuMcpTools.map<ConnectorDefinition['operations'][number]>((tool) => ({
            id: tool.id,
            title: tool.title,
            version: '1.0.0',
            effect: tool.write ? 'external-unknown' : 'none',
            requiredScopes: [],
            requiredScopeAlternatives: tool.scopes,
            credentialIdentities: ['user'],
            dataClasses: tool.write
              ? ['personal-write', 'enterprise-write', 'external-write']
              : ['personal-read', 'enterprise-read'],
            resourceType: 'feishu.mcp',
            inputSchema,
            timeoutMs: 60_000
          }))
        ],
    async invoke(id, raw, exec) {
      exec.signal.throwIfAborted();
      if (id === 'discover') {
        const catalog = await currentCatalog(exec);
        return discoverFeishuTools(raw, exec, catalog, async (entry) => {
          const selected = entry.catalog ? catalog.byName.get(entry.name) : undefined;
          return withListedTool(entry, exec, selected, async (_client, listed) => listed);
        });
      }
      const fixed = feishuMcpTools.find((item) => item.id === id);
      if (fixed) {
        const parsed = input.safeParse(raw);
        if (!parsed.success) throw invalid();
        return call(fixed, exec, parsed.data.arguments);
      }
      const parsed = catalogCall.safeParse(raw);
      if (!parsed.success) throw invalid();
      const selected = authorizedCatalogTool(
        parsed.data.name,
        exec,
        id,
        await currentCatalog(exec)
      );
      return call(selected, exec, parsed.data.arguments, selected);
    }
  };
}

type Target = { name: string; remote: boolean };
const invalid = () =>
  new ConnectorInvokeError(
    'feishu_invalid_input',
    '请先通过 discover 查询工具名和参数定义，再按返回的入口传入参数。'
  );

async function withListedTool<T>(
  tool: Target,
  exec: ConnectorExec,
  selected: CatalogTool | undefined,
  run: (client: McpToolClient, listed: McpListedTool) => Promise<T>
) {
  let client: McpToolClient | undefined;
  try {
    client = tool.remote
      ? await connectRemote(tool.name, exec)
      : await connectFeishuOfficeMcp(tool.name, exec, selected);
    const { tools } = await client.listTools();
    exec.signal.throwIfAborted();
    const [listed] = tools;
    if (tools.length !== 1 || !listed || listed.name !== tool.name) {
      throw new ConnectorInvokeError(
        'feishu_mcp_not_available',
        '当前飞书授权未提供此工具，请检查应用权限和账号授权。'
      );
    }
    return await run(client, listed);
  } catch (error) {
    exec.signal.throwIfAborted();
    if (
      error instanceof ConnectorInvokeError ||
      error instanceof ConnectionInvokeError ||
      error instanceof EgressError
    )
      throw error;
    throw new ConnectorInvokeError(
      'feishu_mcp_failed',
      '飞书 MCP 未返回有效结果，请核实执行状态。'
    );
  } finally {
    await client?.close().catch(() => undefined);
  }
}
async function call(
  tool: Target,
  exec: ConnectorExec,
  args: Record<string, unknown> | undefined,
  selected?: CatalogTool
) {
  return withListedTool(tool, exec, selected, async (client, listed) => {
    if (args === undefined) return listed;
    if (!createMcpInputValidator()(listed.inputSchema, args)) {
      throw new ConnectorInvokeError(
        'feishu_invalid_input',
        '参数与飞书 MCP 工具定义不符。请使用 discover 查询当前 inputSchema。'
      );
    }
    const result = await client.callTool(
      { name: tool.name, arguments: args },
      { signal: exec.signal }
    );
    exec.signal.throwIfAborted();
    if (result.isError)
      throw new ConnectorInvokeError(
        'feishu_mcp_tool_error',
        '飞书 MCP 执行失败，请检查参数、资源访问权限和操作结果。'
      );
    return result;
  });
}
