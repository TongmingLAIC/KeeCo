import { ZodError, z } from 'zod';
import {
  ConnectionInvokeError,
  ConnectorInvokeError,
  EgressError,
  type ConnectorDefinition,
  type ConnectorExec
} from '@keeco/connections';
import { feishuDomainOperations } from './domain-protocol.js';
import { feishuDomainTransport } from './domain-readers.js';
import { reference } from './workspace.js';

const searchInput = z.strictObject({
  query: z.string().trim().min(1).max(200).describe('资料关键词，如项目名称或会议主题'),
  types: z
    .array(z.enum(['doc', 'sheet', 'bitable', 'slides', 'mindnote', 'file']))
    .min(1)
    .max(6)
    .optional()
    .describe('按文件类型筛选，doc 包含新旧文档'),
  offset: z
    .number()
    .int()
    .min(0)
    .max(198)
    .optional()
    .describe('继续查找时使用上一页返回的 nextOffset')
});
const searchResult = z.object({
  docs_entities: z
    .array(
      z.object({
        docs_token: z.string().regex(/^[a-zA-Z0-9_-]{1,256}$/),
        docs_type: z.string().min(1).max(32),
        title: z.string().max(4096)
      })
    )
    .max(20)
    .optional(),
  total: z.number().int().nonnegative(),
  has_more: z.boolean()
});

async function searchDocuments(input: unknown, exec: ConnectorExec) {
  const parsed = searchInput.safeParse(input);
  if (!parsed.success)
    throw new ConnectorInvokeError('feishu_invalid_input', '请提供资料关键词和有效的搜索范围。');
  const { query, types, offset = 0 } = parsed.data;
  const count = Math.min(20, 199 - offset);
  const result = searchResult.safeParse(
    await feishuDomainTransport(exec).json(
      'suite/docs-api/search/object',
      'POST',
      JSON.stringify({
        search_key: query,
        count,
        offset,
        ...(types && { docs_types: Array.from(new Set(types)) })
      })
    )
  );
  if (!result.success)
    throw new ConnectorInvokeError('feishu_response_invalid', '飞书搜索结果格式无效。');
  const { docs_entities: hits = [], total, has_more: more } = result.data;
  if (hits.length > count || (!hits.length && (more || offset < total)))
    throw new ConnectorInvokeError(
      'feishu_response_invalid',
      '飞书搜索结果不完整，请缩小搜索范围。'
    );
  const next = offset + hits.length;
  return {
    files: hits.map(({ docs_token, docs_type, title }) => ({
      token: docs_token,
      type: docs_type,
      title
    })),
    total,
    ...(more && (next < 199 ? { nextOffset: next } : { truncated: true }))
  };
}

const folderInput = z
  .object({
    folderToken: z
      .string()
      .max(4096)
      .optional()
      .describe('云盘文件夹 token 或 /drive/folder/ 链接；省略时列出根目录')
  })
  .strict();

// Feishu's root folder has no token; `0` and `root` are the aliases users and
// models reach for, and an omitted value means the same thing.
const rootFolderTokens = new Set(['', '0', 'root']);

const listFiles = feishuDomainOperations.find(
  (entry) => entry.connectorId === 'feishu-files' && entry.id === 'list-files'
);
if (!listFiles) throw new Error('feishu_drive_operation_missing');
const readListFiles = listFiles.read;

/** Chat-facing Drive browsing. The domain reader stays application-only; this
 * connector exposes the same read through the user OAuth lane. */
export function createFeishuDriveConnector(): ConnectorDefinition {
  return {
    id: 'feishu-drive',
    provider: 'feishu',
    version: '1.0.0',
    operations: [
      {
        id: 'list-files',
        title: '读取飞书文件夹',
        version: '1.0.0',
        effect: 'none',
        requiredScopes: [],
        requiredScopeAlternatives: [
          ['space:document:retrieve'],
          ['drive:drive:readonly'],
          ['drive:drive']
        ],
        resourceType: 'feishu.folder',
        dataClasses: ['personal-read'],
        credentialIdentities: ['user'],
        inputSchema: z.toJSONSchema(folderInput),
        timeoutMs: 60_000
      },
      {
        id: 'search-documents',
        title: '搜索飞书云文档',
        description:
          '按项目、会议主题或关键词查找有权访问的飞书资料。不需要文件夹链接。结果只含标题、类型和 token。同名时先让用户选择，再用 token 按类型单独读取新版文档、电子表格或多维表格。不要推断未返回的链接或正文。',
        version: '1.0.0',
        effect: 'none',
        requiredScopes: [],
        requiredScopeAlternatives: [
          ['search:docs:read'],
          ['drive:drive:readonly'],
          ['drive:drive']
        ],
        resourceType: 'feishu.drive-search',
        dataClasses: ['personal-read'],
        credentialIdentities: ['user'],
        inputSchema: z.toJSONSchema(searchInput),
        timeoutMs: 60_000
      }
    ],
    async invoke(operation, input, exec: ConnectorExec) {
      try {
        if (operation === 'search-documents') return await searchDocuments(input, exec);
        if (operation !== 'list-files')
          throw new ConnectorInvokeError('feishu_invalid_input', '飞书读取参数无效。');
        const parsed = folderInput.safeParse(input);
        if (!parsed.success)
          throw new ConnectorInvokeError(
            'feishu_invalid_input',
            '请提供有效的飞书文件夹 token 或 /drive/folder/ 链接。'
          );
        const requested = parsed.data.folderToken?.trim();
        const folderToken =
          !requested || rootFolderTokens.has(requested.toLowerCase())
            ? undefined
            : reference(requested, 'drive/folder');
        return await readListFiles({ folderToken }, feishuDomainTransport(exec));
      } catch (error) {
        exec.signal.throwIfAborted();
        if (error instanceof ZodError)
          throw new ConnectorInvokeError(
            'feishu_invalid_input',
            '飞书参数或返回数据格式无效，请确认文件夹 token 或 /drive/folder/ 链接。'
          );
        if (
          error instanceof ConnectionInvokeError ||
          error instanceof EgressError ||
          error instanceof ConnectorInvokeError
        )
          throw error;
        throw new ConnectorInvokeError(
          'feishu_response_invalid',
          '飞书返回的数据不完整或格式无效，请稍后重试。'
        );
      }
    }
  };
}
