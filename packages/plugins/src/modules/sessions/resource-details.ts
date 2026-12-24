import type { ModelToolSpec } from '@keeco/agent-runtime';
import {
  catalogReadQuery,
  catalogReadTool,
  isCatalogFormat,
  type CatalogAssetKind,
  type SessionCatalogDetail
} from '@keeco/contracts';
import { z } from 'zod';

export type DetailKind = Exclude<CatalogAssetKind, 'skill'>;
const labels: Record<DetailKind, [string, string]> = {
  agent: ['读取智能体详情', 'agent capabilities and constraints'],
  mcp: ['读取 MCP 服务详情', 'MCP connection and permitted operations'],
  plugin: ['读取插件详情', 'plugin status and permitted operations'],
  workflow: ['读取工作流详情', 'workflow release, inputs, outputs and structure'],
  model: ['读取模型详情', 'model capabilities, context and pricing if available']
};
const pagedQuery = catalogReadQuery.extend({
  offset: z
    .number()
    .int()
    .min(0)
    .max(Number.MAX_SAFE_INTEGER)
    .describe('Use nextOffset for more operations.')
    .optional()
});
export function detailTool(kind: DetailKind) {
  const [title, description] = labels[kind];
  return {
    id: catalogReadTool(kind),
    schema: kind === 'plugin' || kind === 'mcp' ? pagedQuery : catalogReadQuery,
    description: 'Read ' + description + ' by exact ID. Skip if the search result is sufficient.',
    display: {
      provider: '会话与任务协作',
      operation: {
        zh: title,
        en: 'Read ' + (kind === 'mcp' ? 'MCP' : kind) + ' details'
      }
    }
  };
}

// JSON schema defaults, examples and nested configuration belong to the operation itself.
export function operationParameters({ inputSchema }: ModelToolSpec) {
  const properties = inputSchema?.properties;
  return properties && typeof properties === 'object' && !Array.isArray(properties)
    ? Object.keys(properties)
        .filter((k) => k.length <= 96)
        .slice(0, 24)
    : [];
}

function closedFormats(schema: unknown): string[] {
  if (!schema || typeof schema !== 'object') return [];
  const values = 'enum' in schema ? schema.enum : 'const' in schema ? [schema.const] : [];
  // Truncating or removing an unknown option would turn an open choice into a veto.
  if (!Array.isArray(values) || values.length > 16) return [];
  const formats: string[] = [];
  for (const value of values) {
    if (typeof value !== 'string' || value.length > 48) return [];
    const format = value.replace(/^(?:text|application|image|video|audio)\//i, '');
    if (!isCatalogFormat(format)) return [];
    formats.push(format);
  }
  return formats;
}

export function operationInterface(tool: ModelToolSpec) {
  const fields = operationParameters(tool);
  const properties = tool.inputSchema?.properties;
  if (!fields.length || !properties || typeof properties !== 'object') return {};
  const inputs: string[] = [];
  const outputs: string[] = [];
  const parameters: string[] = [];
  for (const field of fields) {
    const name = field.replace(/[_.-]/g, '').toLowerCase();
    const target = /^(?:output|target|destination)/.test(name) ? outputs : inputs;
    if (/^(?:source|input|output|target|destination)(?:format|mimetype|mediatype)$/.test(name)) {
      target.push(...closedFormats((properties as Record<string, unknown>)[field]));
      continue;
    }
    const file = /^(?:source|input|output|target|destination)?([a-z0-9]+)files?$/.exec(name);
    if (file && isCatalogFormat(file[1]!)) target.push(field);
    else parameters.push(field);
  }
  return {
    ...(inputs.length ? { inputs } : {}),
    ...(outputs.length ? { outputs } : {}),
    ...(parameters.length ? { parameters } : {})
  };
}

export function operationPage(
  tools: readonly ModelToolSpec[],
  offset: number
): SessionCatalogDetail {
  const page = tools.slice(offset, offset + 8);
  return {
    operations: page.map((tool) => {
      const { id, description, inputSchema } = tool;
      const parameters = operationParameters(tool);
      const requiredKeys = inputSchema?.required;
      const required = Array.isArray(requiredKeys)
        ? parameters.filter((k) => requiredKeys.includes(k))
        : [];
      return {
        name: id,
        ...(description ? { description: description.slice(0, 240) } : {}),
        ...(parameters.length ? { parameters } : {}),
        ...(required.length ? { required } : {})
      };
    }),
    ...(offset + page.length < tools.length ? { nextOffset: offset + page.length } : {})
  };
}
