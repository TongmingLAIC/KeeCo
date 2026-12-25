import { currentCapabilityId } from '@keeco/contracts';
import { discoverContributions, uniqueEntries } from './discovery';
import { interfaceCopy } from '@keeco/shared/interfaceCopy';

interface ToolLabels {
  names?: Readonly<Record<string, string>>;
  verbs?: Readonly<Record<string, string>>;
  aliases?: Readonly<Record<string, string>>;
  hideObject?: (name: string) => boolean;
}
const labels = discoverContributions<ToolLabels>(
  'tool.labels',
  import.meta.glob(
    '../../../../packages/plugins/src/modules/**/client/contributions/tool.labels.ts',
    { eager: true, import: 'default' }
  )
);
const combine = (field: 'names' | 'verbs' | 'aliases') =>
  uniqueEntries(
    'tool.labels.' + field,
    labels.flatMap((entry) => Object.entries(entry[field] ?? {}))
  );
export const invocationAliases = combine('aliases');
export const invocationVerbs = combine('verbs');
export const hideInvocationObject = (name: string) =>
  labels.some((entry) => entry.hideObject?.(name));
export const capabilityNames: Record<string, string> = {
  ...Object.fromEntries(combine('names')),
  执行图已封存: '准备工作流',
  'model.generate': '生成回复',
  'mcp.search': '查找 MCP 连接',
  'model.search': '查找模型',
  'plugins.search': '查找插件',
  'mcp.read': '读取 MCP 服务详情',
  'model.read': '读取模型详情',
  'plugins.read': '读取插件详情',
  'tools.load': '查看可用能力',
  'capabilities.search': '查看可用能力',
  'text.normalize': '规范化文本'
};
/** The conversation label of a built-in capability. Tools that name themselves on each call stay unnamed. */
export function capabilityName(identity: string | undefined): string | undefined {
  const id = identity && currentCapabilityId(identity);
  return id && Object.hasOwn(capabilityNames, id) ? interfaceCopy(capabilityNames[id]!) : undefined;
}
