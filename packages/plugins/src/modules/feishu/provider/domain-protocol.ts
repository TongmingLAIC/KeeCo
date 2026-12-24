import { z } from 'zod';
import { ConnectorInvokeError } from '@keeco/connections';

// Protocol identifiers belong to Feishu; they are never KeeCo entity IDs.
// Exported so the chat-facing connectors validate inputs with the same strict
// schemas the domain readers use, instead of failing later on re-parse.
export const token = z
  .string()
  .min(1)
  .max(100)
  .regex(/^[A-Za-z0-9_-]+$/);
const minuteToken = token.length(24);
const whiteboardId = token.min(22).max(27);
export const range = z
  .string()
  .max(100)
  .regex(/^[A-Za-z0-9_-]+![A-Z]{1,3}[1-9]\d{0,6}:[A-Z]{1,3}[1-9]\d{0,6}$/);
const file = z.object({
  token: z.string().min(1),
  name: z.string(),
  type: z.string(),
  parent_token: z.string().optional(),
  url: z.string().optional(),
  created_time: z.string().optional(),
  modified_time: z.string().optional(),
  shortcut_info: z.object({ target_type: z.string(), target_token: z.string() }).optional()
});
const member = z.object({
  id: z.string(),
  type: z.string().optional(),
  role: z.string().optional(),
  name: z.string().optional()
});
const task = z.object({
  guid: z.string().min(1),
  summary: z.string(),
  description: z.string().optional(),
  completed_at: z.string().optional(),
  created_at: z.string().optional(),
  updated_at: z.string().optional(),
  url: z.string().optional(),
  creator: member.optional(),
  members: z.array(member).optional(),
  tasklists: z.array(z.object({ tasklist_guid: z.string() })).optional(),
  parent_task_guid: z.string().optional(),
  repeat_rule: z.string().optional(),
  start: z.object({ timestamp: z.string(), is_all_day: z.boolean() }).optional(),
  reminders: z.array(z.object({ id: z.string().optional() })).optional(),
  due: z.object({ timestamp: z.string(), is_all_day: z.boolean() }).optional()
});
const approval = z.object({
  instance_code: z.string().min(1),
  approval_name: z.string(),
  status: z.enum(['PENDING', 'APPROVED', 'REJECTED', 'CANCELED', 'DELETED']),
  form: z.string(),
  start_time: z.string().optional(),
  end_time: z.string().optional(),
  open_id: z.string().optional(),
  approval_code: z.string().optional(),
  task_list: z
    .array(
      z.object({
        id: z.string(),
        open_id: z.string().optional(),
        status: z.string(),
        node_id: z.string().optional(),
        node_name: z.string().optional()
      })
    )
    .optional()
});

export interface FeishuDomainTransport {
  json(path: string, method?: 'GET' | 'POST', body?: string): Promise<unknown>;
  text(path: string): Promise<string>;
}

export interface FeishuDomainOperation {
  readonly connectorId: string;
  readonly id: string;
  readonly title: string;
  readonly scope: string;
  readonly resourceType: string;
  readonly appOnly?: boolean;
  readonly input: z.ZodObject;
  read(input: unknown, transport: FeishuDomainTransport): Promise<unknown>;
}

function operation<S extends z.ZodObject>(
  definition: Omit<FeishuDomainOperation, 'input' | 'read'>,
  input: S,
  read: (value: z.infer<S>, transport: FeishuDomainTransport) => Promise<unknown>
): FeishuDomainOperation {
  return { ...definition, input, read: (value, transport) => read(input.parse(value), transport) };
}

/** A bounded complete traversal: a cap or broken cursor is an error, never a partial result. */
const pageLimitError = () =>
  new ConnectorInvokeError(
    'feishu_page_limit',
    '飞书返回的结果超过单次读取上限，请缩小范围或增加过滤条件后重试。'
  );

async function walkPages<T>(
  request: (cursor: string) => Promise<unknown>,
  parse: (value: unknown) => { items: T[]; more: boolean; cursor?: string },
  maxPages: number,
  maxItems: number
): Promise<T[]> {
  const result: T[] = [],
    seen = new Set<string>();
  let cursor = '';
  for (let page = 0; page < maxPages; page++) {
    const data = parse(await request(cursor));
    result.push(...data.items);
    if (result.length > maxItems) throw pageLimitError();
    if (!data.more) return result;
    if (!data.cursor || seen.has(data.cursor)) throw pageLimitError();
    seen.add(data.cursor);
    cursor = data.cursor;
  }
  throw pageLimitError();
}

async function pages<T>(
  request: (cursor: string) => Promise<unknown>,
  parse: (value: unknown) => { items: T[]; more: boolean; cursor?: string }
): Promise<T[]> {
  return walkPages(request, parse, 50, 10_000);
}

/** Standard `{ items, has_more, page_token }` traversal for the chat-facing
 * connectors: a page or item cap and a broken or looping cursor all throw
 * `feishu_page_limit` with an actionable message; partial results are never
 * returned silently. */
export async function collectPages<T>(
  transport: FeishuDomainTransport,
  build: (cursor?: string) => string,
  item: z.ZodType<T>,
  options: { maxPages?: number; maxItems?: number; method?: 'GET' | 'POST'; body?: string } = {}
): Promise<T[]> {
  const { maxPages = 50, maxItems = 10_000, method = 'GET', body } = options;
  return walkPages(
    (cursor) => transport.json(build(cursor || undefined), method, body),
    (value) => {
      const data = z
        .object({
          items: z.array(item).optional(),
          has_more: z.boolean().optional(),
          page_token: z.string().optional()
        })
        .parse(value);
      return {
        items: data.items ?? [],
        more: data.has_more ?? false,
        ...(data.page_token ? { cursor: data.page_token } : {})
      };
    },
    maxPages,
    maxItems
  );
}

const part = encodeURIComponent;

export async function readFeishuDocument(documentId: string, transport: FeishuDomainTransport) {
  const { content } = z
    .object({ content: z.string() })
    .parse(await transport.json(`docx/v1/documents/${part(documentId)}/raw_content`));
  return { documentId, content };
}

/** Official specifications checked 2026-11-01 through open.feishu.cn/llms.txt.
 * These adapters return source content, not locally owned domain entities.
 * Minimal scopes are deliberate: no broad write scope is requested for a read.
 */
export const feishuDomainOperations: readonly FeishuDomainOperation[] = [
  operation(
    {
      connectorId: 'feishu-documents',
      id: 'read-document',
      title: '读取飞书文档',
      scope: 'docx:document:readonly',
      resourceType: 'feishu.document'
    },
    z.object({ documentId: token }).strict(),
    ({ documentId }, transport) => readFeishuDocument(documentId, transport)
  ),
  operation(
    {
      connectorId: 'feishu-files',
      id: 'list-files',
      title: '读取飞书文件夹',
      scope: 'space:document:retrieve',
      resourceType: 'feishu.folder'
    },
    z.object({ folderToken: token.optional() }).strict(),
    async ({ folderToken }, transport) => ({
      folderToken: folderToken ?? null,
      files: await pages(
        (cursor) =>
          transport.json(
            `drive/v1/files?${new URLSearchParams({ ...(folderToken ? { folder_token: folderToken } : {}), page_size: '200', user_id_type: 'open_id', ...(cursor ? { page_token: cursor } : {}) })}`
          ),
        (value) => {
          const data = z
            .object({
              files: z.array(file),
              has_more: z.boolean(),
              next_page_token: z.string().optional()
            })
            .parse(value);
          return {
            items: data.files,
            more: data.has_more,
            ...(data.next_page_token ? { cursor: data.next_page_token } : {})
          };
        }
      )
    })
  ),
  operation(
    {
      connectorId: 'feishu-data',
      id: 'read-sheet-range',
      title: '读取飞书表格范围',
      scope: 'sheets:spreadsheet:readonly',
      resourceType: 'feishu.spreadsheet'
    },
    z.object({ spreadsheetToken: token, range }).strict(),
    async (input, transport) => {
      const data = z
        .object({
          spreadsheetToken: z.literal(input.spreadsheetToken),
          revision: z.number().int().nonnegative(),
          valueRange: z.object({
            range: z.string(),
            majorDimension: z.literal('ROWS'),
            revision: z.number().int().optional(),
            values: z.array(z.array(z.json())).optional()
          })
        })
        .parse(
          await transport.json(
            `sheets/v2/spreadsheets/${part(input.spreadsheetToken)}/values/${part(input.range)}?valueRenderOption=ToString&dateTimeRenderOption=FormattedString&user_id_type=open_id`
          )
        );
      if (data.valueRange.range && data.valueRange.range !== input.range)
        throw new Error('feishu_range_mismatch');
      return data;
    }
  ),
  operation(
    {
      connectorId: 'feishu-data',
      id: 'read-base-records',
      title: '读取飞书多维表格记录',
      scope: 'base:record:retrieve',
      resourceType: 'feishu.base-table'
    },
    z.object({ appToken: token, tableId: token.max(50) }).strict(),
    async ({ appToken, tableId }, transport) => ({
      appToken,
      tableId,
      records: await pages(
        (cursor) =>
          transport.json(
            `bitable/v1/apps/${part(appToken)}/tables/${part(tableId)}/records/search?${new URLSearchParams({ page_size: '500', user_id_type: 'open_id', ...(cursor ? { page_token: cursor } : {}) })}`,
            'POST',
            '{}'
          ),
        (value) => {
          const data = z
            .object({
              items: z.array(
                z.object({ record_id: z.string().min(1), fields: z.record(z.string(), z.json()) })
              ),
              has_more: z.boolean(),
              page_token: z.string().optional()
            })
            .parse(value);
          return {
            items: data.items,
            more: data.has_more,
            ...(data.page_token ? { cursor: data.page_token } : {})
          };
        }
      )
    })
  ),
  operation(
    {
      connectorId: 'feishu-todos',
      id: 'read-task',
      title: '读取飞书任务',
      scope: 'task:task:read',
      resourceType: 'feishu.task'
    },
    z.object({ taskGuid: token }).strict(),
    async ({ taskGuid }, transport) => {
      const data = z
        .object({ task })
        .parse(await transport.json(`task/v2/tasks/${part(taskGuid)}?user_id_type=open_id`));
      if (data.task.guid !== taskGuid) throw new Error('feishu_task_mismatch');
      return {
        task: {
          ...data.task,
          appLink:
            'https://applink.feishu.cn/client/todo/detail?guid=' + part(taskGuid) + '&mode=app'
        }
      };
    }
  ),
  operation(
    {
      connectorId: 'feishu-meetings',
      id: 'read-transcript',
      title: '读取飞书妙记转写',
      scope: 'minutes:minutes.transcript:export',
      resourceType: 'feishu.minute'
    },
    z.object({ minuteToken }).strict(),
    async ({ minuteToken }, transport) => ({
      minuteToken,
      format: 'txt',
      content: await transport.text(
        `minutes/v1/minutes/${part(minuteToken)}/transcript?file_format=txt&need_speaker=true&need_timestamp=true`
      )
    })
  ),
  operation(
    {
      connectorId: 'feishu-whiteboards',
      id: 'read-nodes',
      title: '读取飞书画板',
      scope: 'board:whiteboard:node:read',
      resourceType: 'feishu.whiteboard'
    },
    z.object({ whiteboardId }).strict(),
    async ({ whiteboardId }, transport) => ({
      whiteboardId,
      ...z
        .object({
          // Provider node properties are intentionally retained for lossless rendering;
          // this is not a KeeCo whiteboard entity or an executable document.
          nodes: z
            .array(z.object({ id: z.string().min(1), type: z.string().min(1) }).catchall(z.json()))
            .max(10_000)
        })
        .parse(
          await transport.json(
            `board/v1/whiteboards/${part(whiteboardId)}/nodes?user_id_type=open_id`
          )
        )
    })
  ),
  operation(
    {
      connectorId: 'feishu-approvals',
      id: 'read-instance',
      title: '读取飞书原生审批',
      scope: 'approval:approval:readonly',
      resourceType: 'feishu.approval-instance',
      appOnly: true
    },
    z.object({ instanceId: token }).strict(),
    async ({ instanceId }, transport) => {
      const data = approval.parse(
        await transport.json(`approval/v4/instances/${part(instanceId)}?user_id_type=open_id`)
      );
      if (data.instance_code !== instanceId) throw new Error('feishu_instance_mismatch');
      return { instanceId, ...data };
    }
  )
];
