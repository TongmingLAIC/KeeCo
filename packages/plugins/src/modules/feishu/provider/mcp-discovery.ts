import {
  ConnectorInvokeError,
  type ConnectorExec,
  type ConnectorDefinition
} from '@keeco/connections';
import type { McpListedTool } from '@keeco/protocol-mcp/sdk';
import { z } from 'zod';
import { type CatalogSnapshot, catalogRoutes, discoveryDescription, granted } from './catalog.js';
import { feishuMcpTools } from './mcp-tools.js';

const name = z.string().min(1).max(160).describe('发现结果中的 MCP 工具名。');
const search = z.strictObject({
  query: z
    .string()
    .trim()
    .max(180)
    .optional()
    .describe('按关键词查找工具，例如 日历、审批、邮件、wiki。'),
  name: name.optional().describe('指定完整工具名可查看其当前参数定义。'),
  offset: z.int().min(0).max(100000).optional(),
  limit: z.int().min(1).max(50).optional()
});
export const catalogCall = z.strictObject({
  name,
  arguments: z.record(z.string(), z.unknown()).describe('严格按发现结果的 inputSchema 填写参数。')
});
const routes = [
  ['discover', '发现飞书工具', discoveryDescription],
  [catalogRoutes.read, '调用飞书查询工具', '先通过 discover 获取工具名和参数定义，只读查询。'],
  [
    catalogRoutes.write,
    '调用飞书写入工具',
    '先通过 discover 获取工具名和参数定义，确认目标与内容后写入。'
  ],
  [
    catalogRoutes['high-risk-write'],
    '调用飞书高风险写入工具',
    '先通过 discover 获取工具名和参数定义，确认收件人、删除、审批或权限变更的影响后再执行。'
  ]
] as const;
export const discoveryOperations: ConnectorDefinition['operations'] = routes.map(
  ([id, title, description]) => {
    const read = id === 'discover' || id === catalogRoutes.read;
    return {
      id,
      title,
      description,
      version: '1.0.0',
      resourceType: 'feishu.mcp',
      credentialIdentities: ['user'],
      requiredScopes: [],
      effect: read ? 'none' : 'external-unknown',
      dataClasses: read
        ? ['personal-read', 'enterprise-read']
        : ['personal-write', 'enterprise-write', 'external-write'],
      timeoutMs: 60_000,
      inputSchema: z.toJSONSchema(id === 'discover' ? search : catalogCall)
    };
  }
);

type Entry = {
  name: string;
  title: string;
  remote: boolean;
  service: string;
  risk: string;
  operation: string;
  module: string;
  scopes: string[][];
  catalog: boolean;
};
const fixedEntries: Entry[] = [
  ...feishuMcpTools.map((t) => ({
    ...t,
    service: t.remote ? 'remote' : t.name.split('.')[0]!,
    risk: t.name === 'im.v1.message.create' ? 'high-risk-write' : t.write ? 'write' : 'read',
    operation: t.id,
    catalog: false
  }))
];
function entriesOf(catalog: CatalogSnapshot): Entry[] {
  return [
    ...fixedEntries,
    ...Array.from(catalog.byName.values(), (t) => ({
      ...t,
      operation: catalogRoutes[t.risk],
      module: t.id,
      catalog: true
    }))
  ];
}

export async function discoverFeishuTools(
  raw: unknown,
  exec: ConnectorExec,
  catalog: CatalogSnapshot,
  inspect: (tool: Entry) => Promise<McpListedTool>
) {
  const parsed = search.safeParse(raw);
  if (!parsed.success)
    throw new ConnectorInvokeError('feishu_invalid_input', '请提供要查询的飞书关键词或工具名。');
  if (!exec.grant)
    throw new ConnectorInvokeError('feishu_mcp_not_available', '请先连接并授权飞书账号。');
  const { name, query, offset = 0, limit = 20 } = parsed.data;
  const words =
    query
      ?.toLowerCase()
      .replace(/飞书|\bmcp\b/g, ' ')
      .trim()
      .split(/\s+/) ?? [];
  const matches = entriesOf(catalog).filter((t) => {
    if (name && name !== t.name) return false;
    if (!granted(exec, t.operation, t.module, t.scopes)) return false;
    const text = [t.name, t.title, t.service, catalog.services[t.service], ...t.scopes.flat()]
      .join(' ')
      .toLowerCase();
    return words.every((word) => text.includes(word));
  });
  const page = name ? matches : matches.slice(offset, offset + limit);
  const summary = (t: Entry) => ({
    name: t.name,
    title: t.title,
    service: t.service,
    risk: t.risk,
    capability: 'connector.feishu-mcp.' + t.operation,
    input: t.catalog ? '传入 name 和 arguments。' : '只传入 arguments。'
  });
  if (name) {
    const [tool] = page;
    if (!tool)
      throw new ConnectorInvokeError('feishu_mcp_not_available', '当前账号未授权此工具或已停用。');
    const detail = await inspect(tool);
    return {
      ...summary(tool),
      description: detail.description ?? tool.title,
      inputSchema: detail.inputSchema
    };
  }
  const results = [];
  let incomplete = false;
  // Never widen the single-tool remote allowlist for discovery.
  for (let i = 0; i < page.length; i += 4) {
    const batch = await Promise.all(
      page.slice(i, i + 4).map(async (t) => {
        if (t.remote) {
          try {
            await inspect(t);
          } catch (error) {
            exec.signal.throwIfAborted();
            if (!(error instanceof ConnectorInvokeError)) throw error;
            incomplete = true;
            return;
          }
        }
        return summary(t);
      })
    );
    results.push(...batch.filter((t) => t !== undefined));
  }
  exec.signal.throwIfAborted();
  return {
    tools: results,
    nextOffset: offset + limit < matches.length ? offset + limit : null,
    ...(incomplete ? { warning: '部分飞书远程工具未通过可用性检查，已从本页隐藏。' } : {})
  };
}
