import { createHash } from 'node:crypto';
import { z } from 'zod';
import {
  ConnectionInvokeError,
  ConnectorInvokeError,
  EgressError,
  type ConnectorDefinition,
  type ConnectorExec
} from '@keeco/connections';
import { readFeishuDocument } from './domain-protocol.js';
import { feishuDomainTransport } from './domain-readers.js';
import {
  createFeishuDocumentWriter,
  feishuDocumentWriteReceipt,
  plainFeishuBlockText
} from './document-writes.js';

const token = z
  .string()
  .min(1)
  // Aligned with the domain protocol token cap; Feishu tokens stay far below it.
  .max(100)
  .regex(/^[A-Za-z0-9_-]+$/);
const cursor = z.string().min(1).max(4096);
const revision = z.number().int().positive();
const docScopes = [['docx:document:readonly'], ['docx:document']];
const writeScopes = [['docx:document:write_only'], ['docx:document']];
const wikiScopes = (scope: string) => [[scope], ['wiki:wiki:readonly'], ['wiki:wiki']];
const documentRef = z
  .string()
  .min(1)
  .max(4096)
  .describe('飞书 /docx/ 链接或文档 ID。知识库链接请先解析节点，使用 docx 类型的 obj_token。');
const docInput = z.strictObject({ documentId: documentRef });
// Some providers serialize an array argument as a JSON string. Accept that
// form so a correct call is not refused for a transport-level shape difference.
const paragraphs = z.preprocess(
  (value) => {
    if (typeof value !== 'string') return value;
    try {
      return JSON.parse(value);
    } catch {
      return value;
    }
  },
  z.array(z.string().min(1).max(2000)).min(1).max(50)
);
const nodeRef = z
  .string()
  .min(1)
  .max(4096)
  .describe(
    '飞书 /wiki/ 链接或节点 token；space ID 不是节点 token，请先用 list-wiki-spaces 获取 space_id，再用 list-wiki-nodes 获取节点 token'
  );
const wikiNode = z.object({
  space_id: token,
  node_token: token,
  obj_type: z.string().min(1),
  obj_token: token,
  title: z.string(),
  has_child: z.boolean(),
  parent_node_token: z.string().optional()
});

export function reference(
  value: string,
  kind: 'wiki' | 'docx' | 'drive/folder' | 'sheets' | 'base' | 'minutes' | 'whiteboard'
) {
  if (token.safeParse(value).success) return value;
  const url = URL.parse(value);
  // Feishu exposes whiteboards at /board/{token}; the API path uses /board/v1/whiteboards.
  const prefix = kind === 'whiteboard' ? '/board/' : '/' + kind + '/';
  if (
    url &&
    url.protocol === 'https:' &&
    !url.username &&
    !url.password &&
    !url.port &&
    url.pathname.startsWith(prefix) &&
    /(^|\.)(feishu\.cn|larkoffice\.com|larksuite\.com)$/.test(url.hostname)
  ) {
    const id = token.safeParse(url.pathname.slice(prefix.length).replace(/\/$/, ''));
    if (id.success) return id.data;
  }
  throw new ConnectorInvokeError(
    'feishu_invalid_input',
    `请提供有效的飞书 /${kind === 'whiteboard' ? 'board' : kind}/ 链接或资源 ID。`
  );
}

function pageQuery(pageToken?: string, pageSize = 50) {
  return new URLSearchParams({
    page_size: String(pageSize),
    ...(pageToken ? { page_token: pageToken } : {})
  });
}

function page<T>(raw: unknown, item: z.ZodType<T>, previous?: string) {
  const data = z
    .object({ items: z.array(item), has_more: z.boolean(), page_token: z.string().optional() })
    .parse(raw);
  if (data.has_more && (!cursor.safeParse(data.page_token).success || data.page_token === previous))
    throw new Error('invalid Feishu page token');
  return { items: data.items, nextPageToken: data.has_more ? data.page_token! : null };
}

function workspaceOperation<S extends z.ZodObject>(
  id: string,
  title: string,
  schema: S,
  scopeAlternatives: string[][],
  effect: 'none' | 'external-unknown',
  run: (input: z.infer<S>, exec: ConnectorExec) => Promise<unknown>,
  options: Pick<ConnectorDefinition['operations'][number], 'businessOperation'> & {
    version?: string;
  } = {}
) {
  const manifest: ConnectorDefinition['operations'][number] = {
    id,
    title,
    version: options.version ?? '1.0.0',
    effect,
    ...(options.businessOperation ? { businessOperation: options.businessOperation } : {}),
    requiredScopes: [],
    requiredScopeAlternatives: scopeAlternatives,
    credentialIdentities: ['user'],
    dataClasses:
      effect === 'none'
        ? ['personal-read', 'enterprise-read']
        : ['personal-write', 'enterprise-write', 'external-write'],
    resourceType: 'feishu.workspace',
    inputSchema: z.toJSONSchema(schema),
    timeoutMs: 60_000
  };
  return {
    manifest,
    async invoke(input: unknown, exec: ConnectorExec) {
      exec.signal.throwIfAborted();
      const parsed = schema.safeParse(input);
      if (!parsed.success) {
        const fields = [
          ...new Set(parsed.error.issues.flatMap((issue) => issue.path.map(String)).filter(Boolean))
        ];
        throw new ConnectorInvokeError(
          'feishu_invalid_input',
          fields.length
            ? `请核对飞书参数：${fields.join('、')} 的格式不正确。`
            : '请核对飞书链接和操作参数。'
        );
      }
      try {
        const result = await run(parsed.data, exec);
        exec.signal.throwIfAborted();
        return result;
      } catch (error) {
        exec.signal.throwIfAborted();
        if (
          error instanceof ConnectionInvokeError ||
          error instanceof EgressError ||
          error instanceof ConnectorInvokeError
        )
          throw error;
        throw effect === 'none'
          ? new ConnectorInvokeError('feishu_response_invalid', '飞书返回的数据不完整，无法读取。')
          : new ConnectorInvokeError(
              'feishu_write_unconfirmed',
              '飞书写入结果尚未确认，请检查原文档后再决定是否重试。'
            );
      }
    }
  };
}

// Feishu accepts an operation token for block mutations. Keep it stable across a replay
// of the same sealed call, even when the host ledger key is longer than the API field.
function clientToken(exec: ConnectorExec) {
  const key = exec.authority.idempotencyKey;
  if (!key)
    throw new ConnectorInvokeError('feishu_write_authority_required', '飞书写入缺少执行标识。');
  return createHash('sha256').update(key).digest('hex').slice(0, 32);
}

async function post(exec: ConnectorExec, path: string, body: unknown) {
  return feishuDocumentWriteReceipt(
    await exec.fetch('https://open.feishu.cn/open-apis/' + path, {
      method: 'POST',
      signal: exec.signal,
      headers: { 'content-type': 'application/json; charset=utf-8' },
      body: JSON.stringify(body)
    }),
    exec.signal
  );
}

const operations = [
  workspaceOperation(
    'list-wiki-spaces',
    '列出飞书知识空间',
    z.strictObject({
      pageToken: cursor.optional(),
      pageSize: z.coerce.number().int().min(1).max(50).optional()
    }),
    wikiScopes('wiki:space:retrieve'),
    'none',
    async ({ pageToken, pageSize }, exec) =>
      page(
        await feishuDomainTransport(exec).json('wiki/v2/spaces?' + pageQuery(pageToken, pageSize)),
        z.object({ space_id: token, name: z.string(), description: z.string().optional() }),
        pageToken
      ),
    { version: '1.1.0' }
  ),
  workspaceOperation(
    'get-wiki-node',
    '解析飞书知识库链接',
    z.strictObject({ nodeToken: nodeRef }),
    wikiScopes('wiki:node:read'),
    'none',
    async ({ nodeToken }, exec) => {
      const id = reference(nodeToken, 'wiki');
      try {
        const { node } = z
          .object({ node: wikiNode })
          .parse(
            await feishuDomainTransport(exec).json(
              'wiki/v2/spaces/get_node?' + new URLSearchParams({ token: id })
            )
          );
        if (node.node_token !== id) throw new Error('unexpected wiki node');
        return node;
      } catch (error) {
        if (error instanceof ConnectorInvokeError && error.code === 'feishu_folder_not_found')
          throw new ConnectorInvokeError(
            'feishu_wiki_node_not_found',
            '飞书知识库节点不存在，请确认传入的是 /wiki/ 节点 token；space ID 不是节点 token，可先用 list-wiki-spaces 获取 space_id，再用 list-wiki-nodes 获取节点 token。'
          );
        throw error;
      }
    }
  ),
  workspaceOperation(
    'list-wiki-nodes',
    '浏览飞书知识库目录',
    z.strictObject({
      spaceId: token,
      parentNodeToken: nodeRef.optional(),
      pageToken: cursor.optional()
    }),
    wikiScopes('wiki:node:retrieve'),
    'none',
    async ({ spaceId, parentNodeToken, pageToken }, exec) => {
      const params = pageQuery(pageToken);
      if (parentNodeToken) params.set('parent_node_token', reference(parentNodeToken, 'wiki'));
      return page(
        await feishuDomainTransport(exec).json('wiki/v2/spaces/' + spaceId + '/nodes?' + params),
        wikiNode,
        pageToken
      );
    }
  ),
  workspaceOperation(
    'read-document',
    '阅读飞书文档正文',
    docInput,
    docScopes,
    'none',
    async (input, exec) => {
      const documentId = reference(input.documentId, 'docx');
      return readFeishuDocument(documentId, feishuDomainTransport(exec));
    }
  ),
  workspaceOperation(
    'list-document-blocks',
    '查看飞书文档段落及块 ID',
    docInput.extend({ pageToken: cursor.optional() }),
    docScopes,
    'none',
    async (input, exec) => {
      const documentId = reference(input.documentId, 'docx');
      const raw = await feishuDomainTransport(exec).json(
        'docx/v1/documents/' + documentId + '/blocks?' + pageQuery(input.pageToken)
      );
      const blocks = page(
        raw,
        z.looseObject({ block_id: token, block_type: z.number().int() }),
        input.pageToken
      );
      return {
        documentId,
        nextPageToken: blocks.nextPageToken,
        blocks: blocks.items.map((block) => {
          const text = plainFeishuBlockText(block);
          const board = z
            .object({ board: z.object({ token: z.string().min(1) }).optional() })
            .safeParse(block);
          return {
            blockId: block.block_id,
            blockType: block.block_type,
            ...(text !== undefined ? { text } : {}),
            ...(board.success && board.data.board ? { boardToken: board.data.board.token } : {})
          };
        })
      };
    }
  ),
  workspaceOperation(
    'create-document',
    '新建飞书文档',
    z.strictObject({
      title: z.string().min(1).max(800),
      folderToken: z
        .string()
        .min(1)
        .max(4096)
        .optional()
        .describe('云盘文件夹 token 或 /drive/folder/ 链接，省略时创建在根目录')
    }),
    [['docx:document:create'], ['docx:document']],
    'external-unknown',
    async ({ title, folderToken }, exec) => {
      const body = {
        title,
        ...(folderToken ? { folder_token: reference(folderToken, 'drive/folder') } : {})
      };
      const { document } = z
        .object({
          document: z.object({ document_id: token, revision_id: revision, title: z.string() })
        })
        .parse(await post(exec, 'docx/v1/documents', body));
      return {
        documentId: document.document_id,
        title: document.title,
        revisionId: document.revision_id,
        ...(folderToken?.startsWith('https://')
          ? { url: new URL('/docx/' + document.document_id, folderToken).href }
          : {})
      };
    }
  ),
  workspaceOperation(
    'append-paragraphs',
    '向飞书文档末尾追加段落',
    docInput.extend({
      paragraphs
    }),
    writeScopes,
    'external-unknown',
    async (input, exec) => {
      const documentId = reference(input.documentId, 'docx');
      const key = clientToken(exec);
      const path =
        'docx/v1/documents/' +
        documentId +
        '/blocks/' +
        documentId +
        '/children?' +
        new URLSearchParams({ client_token: key, document_revision_id: '-1' });
      const children = input.paragraphs.map((content) => ({
        block_type: 2,
        text: { elements: [{ text_run: { content } }] }
      }));
      const result = z
        .object({
          children: z.array(
            z.object({
              block_id: token,
              parent_id: token,
              block_type: z.literal(2),
              text: z.object({
                elements: z.array(z.object({ text_run: z.object({ content: z.string() }) }))
              })
            })
          ),
          document_revision_id: revision,
          client_token: z.literal(key)
        })
        .parse(await post(exec, path, { index: -1, children }));
      if (
        result.children.length !== children.length ||
        new Set(result.children.map((block) => block.block_id)).size !== children.length ||
        result.children.some(
          (block, index) =>
            block.parent_id !== documentId ||
            block.text.elements.map((element) => element.text_run.content).join('') !==
              input.paragraphs[index]
        )
      )
        throw new Error('unexpected created blocks');
      return {
        documentId,
        blockIds: result.children.map((block) => block.block_id),
        revisionId: result.document_revision_id
      };
    }
  ),
  workspaceOperation(
    'replace-text-block',
    '替换飞书文档中的普通文本段落',
    docInput.extend({
      blockId: token,
      expectedText: z.string().max(100_000).describe('从段落列表读取的原文'),
      text: z.string().max(100_000)
    }),
    [['docx:document:readonly', 'docx:document:write_only'], ['docx:document']],
    'external-unknown',
    async (input, exec) => {
      const documentId = reference(input.documentId, 'docx');
      const key = clientToken(exec);
      const api = feishuDomainTransport(exec);
      const writer = createFeishuDocumentWriter({
        identity: 'user',
        dataClasses: ['personal-write'],
        async authorizeTextBlock({ blockId }) {
          const path = 'docx/v1/documents/' + documentId;
          const { document } = z
            .object({
              document: z.object({ document_id: z.literal(documentId), revision_id: revision })
            })
            .parse(await api.json(path));
          const { block } = z
            .object({ block: z.unknown() })
            .parse(
              await api.json(
                path + '/blocks/' + blockId + '?document_revision_id=' + document.revision_id
              )
            );
          if (plainFeishuBlockText(block) !== input.expectedText) return null;
          return { documentId, blockId, documentRevisionId: document.revision_id, block };
        }
      });
      return writer.invoke(
        'replace-text-block',
        { documentId, blockId: input.blockId, text: input.text },
        { ...exec, authority: { ...exec.authority, idempotencyKey: key } }
      );
    },
    // A document link and its token can identify the same block.
    {
      businessOperation: {
        scope: 'feishu.document-block',
        objectFields: ['blockId'],
        checkTool: ''
      }
    }
  )
];

export function createFeishuWorkspaceConnector(): ConnectorDefinition {
  // One connector pins the same personal account across wiki resolution, reading and writing.
  return {
    id: 'feishu-workspace',
    provider: 'feishu',
    version: '1.0.0',
    operations: operations.map((op) => op.manifest),
    async invoke(id, input, exec) {
      const op = operations.find((candidate) => candidate.manifest.id === id);
      if (!op) throw new ConnectorInvokeError('feishu_invalid_input', '未知飞书操作。');
      return op.invoke(input, exec);
    }
  };
}
