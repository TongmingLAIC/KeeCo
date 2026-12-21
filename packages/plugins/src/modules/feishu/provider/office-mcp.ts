import { createHash } from 'node:crypto';
import {
  ConnectionInvokeError,
  ConnectorEffectUnknownError,
  ConnectorInvokeError,
  EgressError,
  type ConnectorExec
} from '@keeco/connections';
import {
  createMcpToolServer,
  connectMcpInMemory,
  type McpToolClient
} from '@keeco/protocol-mcp/sdk';
import { z } from 'zod';
import { token, range } from './domain-protocol.js';
import { sheetInput, sheetRectangle } from './domain-writers.js';
import { registerFeishuInboxMcpTools } from './inbox-mcp.js';
import { registerCatalogTool } from './catalog-request.js';
import type { CatalogTool } from './catalog.js';
import { feishuMcpTools } from './mcp-tools.js';
import { tablePath, recordsPath, fieldName, recordFields as fields } from './table-mcp.js';
import { transferFile, transferLimit } from './drive-mcp.js';
import { localCatalog } from './local-catalog.js';

export interface OfficeRequest {
  method: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE';
  path: string;
  params?: Record<string, string | number | boolean | undefined>;
  data?: unknown;
  transfer?: 'download' | 'upload';
  download?(response: Response, signal: AbortSignal): Promise<Record<string, unknown>>;
  read(raw: unknown): Record<string, unknown>;
}

export type OfficeLookup = (
  path: string,
  params?: OfficeRequest['params']
) => Promise<Record<string, unknown>>;

export type OfficePlan =
  | OfficeRequest
  | ((host: {
      exec: ConnectorExec;
      send: (request: OfficeRequest, write: boolean) => Promise<Record<string, unknown>>;
    }) => Promise<Record<string, unknown>>);

export type RegisterFeishuOfficeTool = <S extends z.ZodObject>(
  name: string,
  description: string,
  schema: S,
  plan: (args: z.output<S>, get: OfficeLookup) => OfficePlan | Promise<OfficePlan>
) => void;

const text = (max: number) => z.string().min(1).max(max).regex(/\S/);
const openId = z
  .string()
  .regex(/^ou_[a-zA-Z0-9_-]{1,100}$/)
  .describe('飞书用户 open_id。');
const paging = {
  page_size: z.number().int().min(1).max(100).optional(),
  page_token: text(4096).optional().describe('下一页使用同一查询返回的 page_token。')
};
const page = z.object({
  has_more: z.boolean(),
  page_token: z.string().optional()
});
const taskPath = z.strictObject({ task_guid: token.describe('任务列表或搜索结果中的 guid。') });
const taskTime = z.strictObject({
  timestamp: z
    .string()
    .regex(/^\d{13}$/)
    .describe('Unix 毫秒时间戳。'),
  is_all_day: z.boolean().describe('全天任务以该日 UTC 零点表示。')
});
const taskFields = {
  summary: text(3000).describe('任务标题。'),
  description: z.string().max(3000).optional(),
  due: taskTime.optional(),
  start: taskTime.optional()
};
const taskChanges = z.strictObject({
  ...taskFields,
  // Task v2 treats a zero timestamp as clearing the deadline on PATCH.
  due: taskTime.extend({ timestamp: z.string().regex(/^(0|\d{13})$/) }).optional(),
  summary: taskFields.summary.optional(),
  completed_at: z
    .string()
    .regex(/^(0|\d{13})$/)
    .optional()
    .describe('完成时刻的毫秒时间戳，重新打开时填 0。')
});
const validTimes = (task: Pick<z.output<typeof taskChanges>, 'start' | 'due'>) =>
  !task.start || !task.due || task.start.timestamp <= task.due.timestamp;
const taskCreate = z.strictObject(taskFields).refine(validTimes);
const taskUpdate = z
  .strictObject({
    task: taskChanges.refine(validTimes),
    update_fields: z.array(taskChanges.keyof()).min(1).max(5)
  })
  .refine(
    ({ task, update_fields }) =>
      Object.keys(task).length === update_fields.length &&
      Object.keys(task).every((key) => update_fields.some((field) => field === key))
  );
const taskResult = z.object({
  guid: token,
  summary: z.string().optional(),
  completed_at: z.string().optional(),
  url: z.string().optional()
});
const readTask = (guid?: string) => (raw: unknown) =>
  z.object({ task: guid ? taskResult.extend({ guid: z.literal(guid) }) : taskResult }).parse(raw);

function registerTasks(register: RegisterFeishuOfficeTool, requestId: () => string) {
  register(
    'task.v2.task.create',
    '创建飞书任务。时间使用毫秒，返回 task.guid 可用于添加成员或加入清单。',
    z.strictObject({ data: taskCreate }),
    ({ data }) => ({
      method: 'POST',
      path: 'task/v2/tasks',
      data: { ...data, client_token: requestId() },
      read: readTask()
    })
  );
  register(
    'task.v2.taskSubtask.create',
    '在指定父任务下创建一个直接子任务，返回新任务的 guid。',
    z.strictObject({ path: taskPath, data: taskCreate }),
    ({ path, data }) => ({
      method: 'POST',
      path: 'task/v2/tasks/' + path.task_guid + '/subtasks',
      data: { ...data, client_token: requestId() },
      read: (raw) =>
        z
          .object({
            subtask: taskResult.extend({ parent_task_guid: z.literal(path.task_guid).optional() })
          })
          .parse(raw)
    })
  );
  register(
    'task.v2.task.patch',
    '编辑任务。update_fields 必须与 task 内实际更改的字段完全相同。修改 completed_at 可标记完成或重新打开。',
    z.strictObject({ path: taskPath, data: taskUpdate }),
    ({ path, data }) => ({
      method: 'PATCH',
      path: 'task/v2/tasks/' + path.task_guid,
      data,
      read: readTask(path.task_guid)
    })
  );
  register(
    'task.v2.tasklist.create',
    '创建飞书任务清单，返回 tasklist.guid 供任务加入清单。',
    z.strictObject({ data: z.strictObject({ name: text(100) }) }),
    ({ data }) => ({
      method: 'POST',
      path: 'task/v2/tasklists',
      data,
      read: (raw) =>
        z.object({ tasklist: z.object({ guid: token, name: z.string().optional() }) }).parse(raw)
    })
  );
  register(
    'task.v2.task.addTasklist',
    '将指定任务加入已有清单。需要同时拥有任务和目标清单的编辑权限。',
    z.strictObject({
      path: taskPath,
      data: z.strictObject({ tasklist_guid: token.describe('目标清单的 guid。') })
    }),
    ({ path, data }) => ({
      method: 'POST',
      path: 'task/v2/tasks/' + path.task_guid + '/add_tasklist',
      data,
      read: readTask(path.task_guid)
    })
  );
  register(
    'task.v2.task.addMembers',
    '为任务添加负责人（assignee）或关注人（follower）。先确认每位成员的 open_id。',
    z.strictObject({
      path: taskPath,
      data: z.strictObject({
        members: z
          .array(
            z.strictObject({
              id: openId,
              type: z.literal('user'),
              role: z.enum(['assignee', 'follower'])
            })
          )
          .min(1)
          .max(50)
      })
    }),
    ({ path, data }) => ({
      method: 'POST',
      path: 'task/v2/tasks/' + path.task_guid + '/add_members',
      params: { user_id_type: 'open_id' },
      data: { ...data, client_token: requestId() },
      read: readTask(path.task_guid)
    })
  );
  register(
    'task.v2.comment.create',
    '在指定的飞书任务上发表评论。resource_id 填任务 guid。',
    z.strictObject({
      data: z.strictObject({
        resource_type: z.literal('task'),
        resource_id: token,
        content: text(3000)
      })
    }),
    ({ data }) => ({
      method: 'POST',
      path: 'task/v2/comments',
      data,
      read: (raw) =>
        z
          .object({
            comment: z.object({ id: token, resource_id: z.literal(data.resource_id).optional() })
          })
          .parse(raw)
    })
  );
}

const time = z.union([
  z.strictObject({ date: z.iso.date().describe('全天日程日期。结束日期不包含当天。') }),
  z.strictObject({
    timestamp: z
      .string()
      .regex(/^\d{10}$/)
      .describe('Unix 秒级时间戳。'),
    timezone: text(80)
      .regex(/^[A-Za-z0-9_+/-]+$/)
      .optional()
      .describe('IANA 时区，如 Asia/Shanghai。')
  })
]);
const eventData = z
  .strictObject({
    summary: text(1000),
    description: z.string().max(4096).optional(),
    location: z.strictObject({ name: text(500) }).optional(),
    start_time: time,
    end_time: time
  })
  .refine(({ start_time: a, end_time: b }) =>
    'date' in a ? 'date' in b && a.date < b.date : 'timestamp' in b && a.timestamp < b.timestamp
  );
const freebusy = z
  .strictObject({
    time_min: z.iso.datetime({ offset: true }),
    time_max: z.iso.datetime({ offset: true }),
    user_id: openId.optional(),
    room_id: token.optional()
  })
  .refine(({ time_min, time_max, user_id, room_id }) => {
    const span = Date.parse(time_max) - Date.parse(time_min);
    return Boolean(user_id) !== Boolean(room_id) && span > 0 && span <= 90 * 86400000;
  });

function registerCalendarAndChats(register: RegisterFeishuOfficeTool, requestId: () => string) {
  register(
    'calendar.v4.calendarEvent.create',
    '创建日程。用日历列表返回的日历 ID。起止时间须同为日期或同为秒级时间戳，结束晚于开始。',
    z.strictObject({
      path: z.strictObject({
        calendar_id: text(1024)
          .regex(/^[\w.@+-]+$/)
          .refine((s) => s !== '.' && s !== '..')
      }),
      data: eventData
    }),
    ({ path, data }) => ({
      method: 'POST',
      path: 'calendar/v4/calendars/' + encodeURIComponent(path.calendar_id) + '/events',
      params: { idempotency_key: requestId() },
      data,
      read: (raw) =>
        z
          .object({
            event: z.object({
              event_id: text(1024),
              summary: z.string().optional(),
              app_link: z.string().optional()
            })
          })
          .parse(raw)
    })
  );
  register(
    'calendar.v4.freebusy.list',
    '查询用户主日历或会议室的忙闲。user_id 和 room_id 二选一，起止时间带时区，跨度不超过 90 天。',
    z.strictObject({ data: freebusy }),
    ({ data }) => ({
      method: 'POST',
      path: 'calendar/v4/freebusy/list',
      params: { user_id_type: 'open_id' },
      data,
      read: (raw) =>
        z
          .object({
            freebusy_list: z.array(z.object({ start_time: z.string(), end_time: z.string() }))
          })
          .parse(raw)
    })
  );
  register(
    'im.v1.chat.search',
    '按关键词查找飞书群聊，确认群名后用 chat_id 查询成员。',
    z.strictObject({ params: z.strictObject({ ...paging, query: text(64) }) }),
    ({ params }) => ({
      method: 'GET',
      path: 'im/v1/chats/search',
      params: { ...params, user_id_type: 'open_id' },
      read: (raw) =>
        page
          .extend({
            items: z.array(
              z.object({ chat_id: token, name: z.string(), owner_id: z.string().optional() })
            )
          })
          .parse(raw)
    })
  );
  register(
    'im.v1.chatMembers.get',
    '查看指定群的成员。member_id 是当前应用内的用户 open_id。',
    z.strictObject({
      path: z.strictObject({ chat_id: token.describe('群聊搜索返回的 chat_id。') }),
      params: z.strictObject(paging).optional()
    }),
    ({ path, params }) => ({
      method: 'GET',
      path: 'im/v1/chats/' + path.chat_id + '/members',
      params: { ...params, member_id_type: 'open_id' },
      read: (raw) =>
        page
          .extend({
            items: z.array(
              z.object({
                member_id: token,
                member_id_type: z.literal('open_id').optional(),
                name: z.string()
              })
            )
          })
          .parse(raw)
    })
  );
}

const fileName = text(256).refine((name) => Buffer.byteLength(name) <= 256);
const sheetPath = z.strictObject({ spreadsheet_token: token, sheet_id: token });
const searchCells = z.strictObject({
  find_condition: z.strictObject({
    range: range.describe('当前工作表中的矩形区域，如 abc123!A1:B10。'),
    match_entire_cell: z.boolean().optional(),
    match_case: z.boolean().optional()
  }),
  find: text(1000)
});
const matchedCells = z.object({
  matched_cells: z.array(z.string()).optional(),
  matched_formula_cells: z.array(z.string()).optional(),
  rows_count: z.number().int().nonnegative()
});

function inSheet({
  path,
  data
}: {
  path: z.output<typeof sheetPath>;
  data: z.output<typeof searchCells>;
}) {
  const [sheet, coordinates] = data.find_condition.range.split('!');
  if (
    sheet !== path.sheet_id ||
    !coordinates ||
    !sheetInput.shape.range.safeParse(coordinates).success
  )
    return false;
  const { rows, columns } = sheetRectangle(coordinates);
  return rows > 0 && columns > 0 && rows * columns <= 10000;
}
function cellsPath(path: z.output<typeof sheetPath>) {
  return 'sheets/v3/spreadsheets/' + path.spreadsheet_token + '/sheets/' + path.sheet_id;
}

function registerFiles(register: RegisterFeishuOfficeTool) {
  register(
    'drive.v1.file.createFolder',
    '在指定父文件夹下创建一个空文件夹。明确要在根目录创建时将 folder_token 设为空字符串。',
    z.strictObject({
      data: z.strictObject({ name: fileName, folder_token: token.or(z.literal('')) })
    }),
    ({ data }) => ({
      method: 'POST',
      path: 'drive/v1/files/create_folder',
      data,
      read: (raw) => z.object({ token, url: z.string().optional() }).parse(raw)
    })
  );
  register(
    'drive.v1.file.copy',
    '复制指定类型的云盘文件到目标文件夹，保留源文件。',
    z.strictObject({
      path: z.strictObject({ file_token: token }),
      data: z.strictObject({
        name: fileName,
        folder_token: token,
        type: z.enum(['file', 'doc', 'sheet', 'bitable', 'docx', 'mindnote', 'slides'])
      })
    }),
    ({ path, data }) => ({
      method: 'POST',
      path: 'drive/v1/files/' + path.file_token + '/copy',
      data,
      read: (raw) =>
        z
          .object({
            file: z.object({
              token,
              name: z.string().optional(),
              type: z.string().optional(),
              url: z.string().optional()
            })
          })
          .parse(raw)
    })
  );
  register(
    'sheets.v3.spreadsheet.create',
    '按标题创建空白电子表格，可指定目标文件夹。返回 spreadsheet_token。',
    z.strictObject({ data: z.strictObject({ title: text(255), folder_token: token.optional() }) }),
    ({ data }) => ({
      method: 'POST',
      path: 'sheets/v3/spreadsheets',
      data,
      read: (raw) =>
        z
          .object({
            spreadsheet: z.object({
              spreadsheet_token: token,
              title: z.string().optional(),
              url: z.string().optional()
            })
          })
          .parse(raw)
    })
  );
  register(
    'sheets.v3.spreadsheetSheet.find',
    '在当前工作表中查找文本。指定最多一万个单元格的矩形范围。',
    z.strictObject({ path: sheetPath, data: searchCells }).refine(inSheet),
    ({ path, data }) => ({
      method: 'POST',
      path: cellsPath(path) + '/find',
      data,
      read: (raw) => z.object({ find_result: matchedCells }).parse(raw)
    })
  );
  register(
    'sheets.v3.spreadsheetSheet.replace',
    '替换当前工作表指定范围内所有匹配的文本。先查找并确认范围，最多一万个单元格。禁止写入公式。',
    z
      .strictObject({
        path: sheetPath,
        data: searchCells.extend({
          replacement: z
            .string()
            .max(1000)
            .refine((s) => !/^\s*=/.test(s))
        })
      })
      .refine(inSheet),
    ({ path, data }) => ({
      method: 'POST',
      path: cellsPath(path) + '/replace',
      data,
      read: (raw) => z.object({ replace_result: matchedCells }).parse(raw)
    })
  );
}

const condition = z
  .strictObject({
    field_name: fieldName,
    operator: z.enum([
      'is',
      'isNot',
      'contains',
      'doesNotContain',
      'isEmpty',
      'isNotEmpty',
      'isGreater',
      'isGreaterEqual',
      'isLess',
      'isLessEqual'
    ]),
    value: z.array(text(1000)).max(100)
  })
  .refine(
    ({ operator, value }) => ['isEmpty', 'isNotEmpty'].includes(operator) === (value.length === 0)
  );
const searchRecords = z
  .strictObject({
    field_names: z.array(fieldName).min(1).max(100).optional(),
    filter: z
      .strictObject({
        conjunction: z.enum(['and', 'or']),
        conditions: z.array(condition).min(1).max(20)
      })
      .optional(),
    view_id: token.optional()
  })
  .refine(({ filter, view_id }) => !(filter && view_id));

function registerRecords(register: RegisterFeishuOfficeTool, requestId: () => string) {
  register(
    'bitable.v1.appTableRecord.search',
    '按条件筛选多维表格记录。指定视图或筛选条件，二者不能混用。空值判断传空数组。返回 record_id 和字段。',
    z.strictObject({
      path: tablePath,
      data: searchRecords,
      params: z.strictObject(paging).optional()
    }),
    ({ path, data, params }) => ({
      method: 'POST',
      path: recordsPath(path) + '/search',
      data,
      params: { ...params, user_id_type: 'open_id' },
      read: (raw) =>
        page
          .extend({
            items: z.array(z.object({ record_id: token, fields: z.record(z.string(), z.json()) })),
            total: z.number().optional()
          })
          .parse(raw)
    })
  );
  register(
    'bitable.v1.appTableRecord.create',
    '在多维表格中新增一条记录，按列名填写 fields。返回新记录的 record_id。',
    z.strictObject({ path: tablePath, data: z.strictObject({ fields }) }),
    ({ path, data }) => ({
      method: 'POST',
      path: recordsPath(path),
      params: { client_token: requestId() },
      data,
      read: (raw) => z.object({ record: z.object({ record_id: token }) }).parse(raw)
    })
  );
  register(
    'bitable.v1.appTableRecord.update',
    '用筛选结果中的 record_id 更新一条多维表格记录。fields 仅填写要修改的列。',
    z.strictObject({
      path: tablePath.extend({ record_id: token }),
      data: z.strictObject({ fields })
    }),
    ({ path, data }) => ({
      method: 'PUT',
      path: recordsPath(path) + '/' + path.record_id,
      data,
      read: (raw) =>
        z.object({ record: z.object({ record_id: z.literal(path.record_id) }) }).parse(raw)
    })
  );
}

export function requestIdentifier(exec: ConnectorExec, name: string) {
  const key = exec.authority.idempotencyKey;
  if (!key)
    throw new ConnectorInvokeError('feishu_write_authority_required', '飞书写入缺少执行标识。');
  // Base requires a UUID v4-shaped client_token. A replay of this sealed call must keep its value.
  const bytes = createHash('sha256')
    .update(JSON.stringify([name, key]))
    .digest();
  bytes[6] = (bytes[6]! & 15) | 64;
  bytes[8] = (bytes[8]! & 63) | 128;
  const hex = bytes.toString('hex', 0, 16);
  return [
    hex.slice(0, 8),
    hex.slice(8, 12),
    hex.slice(12, 16),
    hex.slice(16, 20),
    hex.slice(20)
  ].join('-');
}

const envelope = z.object({ code: z.number().int(), data: z.unknown().optional() });
// Keep resource and pagination tokens, but never echo authentication fields into a session.
const credentialField =
  /^(?:(?:user_|tenant_|app_)?access_token|refresh_token|app_secret|client_secret|authorization)$/i;
async function readText(response: Response, signal: AbortSignal, limit: number) {
  const reader = response.body?.getReader();
  if (!reader) throw new Error('feishu_empty_response');
  const cancel = () => {
    void reader.cancel().catch(() => undefined);
  };
  signal.addEventListener('abort', cancel, { once: true });
  try {
    const decoder = new TextDecoder('utf8', { fatal: true });
    let remaining = limit;
    let text = '';
    while (true) {
      signal.throwIfAborted();
      const { value, done } = await reader.read();
      signal.throwIfAborted();
      if (done) break;
      remaining -= value.byteLength;
      if (remaining < 0) throw new Error('feishu_response_too_large');
      text += decoder.decode(value, { stream: true });
    }
    const length = response.headers.get('content-length');
    const encoding = response.headers.get('content-encoding');
    if (
      length !== null &&
      (!encoding || encoding === 'identity') &&
      (!/^\d+$/.test(length) || Number(length) !== limit - remaining)
    )
      throw new Error('feishu_response_incomplete');
    return text + decoder.decode();
  } finally {
    signal.removeEventListener('abort', cancel);
    await reader.cancel().catch(() => undefined);
    reader.releaseLock();
  }
}

export async function performFeishuRequest(
  exec: ConnectorExec,
  signal: AbortSignal,
  req: OfficeRequest,
  write: boolean
) {
  signal.throwIfAborted();
  const url = new URL('https://open.feishu.cn/open-apis/' + req.path);
  if (!url.pathname.startsWith('/open-apis/') || url.search || url.hash)
    throw new ConnectorInvokeError('feishu_invalid_input', '飞书资源路径无效。');
  for (const [name, value] of Object.entries(req.params ?? {}))
    if (value !== undefined) url.searchParams.set(name, String(value));
  const body = req.data instanceof FormData ? req.data : JSON.stringify(req.data);
  if (typeof body === 'string' && Buffer.byteLength(body) > 1024 * 1024)
    throw new ConnectorInvokeError('feishu_invalid_input', '请求内容过长，请缩小操作范围。');
  try {
    const response = await exec.fetch(url.href, {
      method: req.method,
      signal,
      redirect: 'manual',
      headers: req.transfer
        ? { accept: req.transfer === 'download' ? '*/*' : 'application/json' }
        : { accept: 'application/json', 'content-type': 'application/json; charset=utf-8' },
      ...(body === undefined ? {} : { body })
    });
    if (response.status !== 200 || response.redirected) {
      await response.body?.cancel().catch(() => undefined);
      if (response.status === 401 || response.status === 403)
        throw new ConnectorInvokeError(
          'feishu_mcp_permission',
          '请确认当前账号的飞书授权和资源访问权限。'
        );
      if (
        req.transfer === 'upload' &&
        !response.redirected &&
        [400, 404, 409, 413, 415, 422, 429].includes(response.status)
      )
        throw new ConnectorInvokeError(
          'feishu_upload_rejected',
          '飞书拒绝了上传（HTTP ' + response.status + '），请核对目标、文件和调用频率。',
          false,
          true
        );
      throw new Error('feishu_response_failed');
    }
    if (req.transfer === 'download') {
      if (req.download) return await req.download(response, signal);
      const mime = response.headers.get('content-type')?.split(';')[0]?.trim().toLowerCase();
      if (
        !response.headers.has('content-disposition') ||
        response.headers.has('content-range') ||
        !['text/plain', 'text/markdown', 'text/csv', 'application/octet-stream'].includes(
          mime ?? ''
        ) ||
        Number(response.headers.get('content-length')) > transferLimit
      ) {
        await response.body?.cancel().catch(() => undefined);
        throw new ConnectorInvokeError(
          'feishu_file_invalid',
          '请选择不超过 64 KiB 的普通文本文件。'
        );
      }
      return req.read(await readText(response, signal, transferLimit));
    }
    const text = await readText(response, signal, 4 * 1024 * 1024);
    const { code, data } = envelope.parse(
      JSON.parse(text, (key, value) => (credentialField.test(key) ? undefined : value))
    );
    if ([99991668, 99991672, 99991679].includes(code))
      throw new ConnectorInvokeError(
        'feishu_mcp_permission',
        '请检查当前账号的飞书授权和应用权限。'
      );
    if (code !== 0)
      throw new ConnectorInvokeError(
        'feishu_mcp_tool_error',
        '飞书拒绝了操作（' + code + '），请核对参数和资源权限。'
      );
    return req.read(data);
  } catch (error) {
    signal.throwIfAborted();
    if (
      error instanceof ConnectionInvokeError ||
      error instanceof EgressError ||
      error instanceof ConnectorInvokeError
    )
      throw error;
    if (write) throw new ConnectorEffectUnknownError();
    throw new ConnectorInvokeError(
      'feishu_response_invalid',
      '飞书未返回有效结果，请检查查询范围。'
    );
  }
}

const unavailable = () =>
  new ConnectorInvokeError('feishu_mcp_not_available', '本次授权未提供此飞书工具。');

export async function connectFeishuOfficeMcp(
  name: string,
  exec: ConnectorExec,
  selected?: CatalogTool
): Promise<McpToolClient> {
  exec.signal.throwIfAborted();
  const tool = selected ?? feishuMcpTools.find((item) => !item.remote && item.name === name);
  if (!tool) throw unavailable();
  const server = createMcpToolServer({ name: 'keeco-feishu-office', version: '1.0.0' });
  const requestId = () => requestIdentifier(exec, name);
  let registered = false;
  let failure: unknown;
  let consumed = false;
  const lifetime = new AbortController();
  const register: RegisterFeishuOfficeTool = (id, description, schema, plan) => {
    if (id !== name) return;
    registered = true;
    server.registerTool(
      id,
      {
        title: tool.title,
        description,
        inputSchema: schema,
        annotations: { readOnlyHint: !tool.write }
      },
      async (args, ctx) => {
        try {
          const signal = AbortSignal.any([exec.signal, ctx.signal, lifetime.signal]);
          const action = await plan(args, (path, params) =>
            performFeishuRequest(
              exec,
              signal,
              {
                method: 'GET',
                path,
                ...(params ? { params } : {}),
                read: (raw) => z.record(z.string(), z.unknown()).parse(raw)
              },
              false
            )
          );
          const send = (request: OfficeRequest, write: boolean) => {
            const dispatch = () => performFeishuRequest(exec, signal, request, write);
            return request.transfer ? transferFile(request.transfer, signal, dispatch) : dispatch();
          };
          const result =
            typeof action === 'function'
              ? await action({ exec: { ...exec, signal }, send })
              : await send(action, tool.write);
          signal.throwIfAborted();
          return {
            structuredContent: result,
            content: [{ type: 'text', text: JSON.stringify(result) }]
          };
        } catch (error) {
          // SDK tool errors are serialized. Preserve the original authority failure for the host.
          failure = error;
          return { isError: true, content: [{ type: 'text', text: '飞书操作未能确认。' }] };
        }
      }
    );
  };
  const local = localCatalog.get(name);
  if (local) local.register(register, requestId);
  else if (selected?.operation) registerCatalogTool(register, selected.operation);
  else {
    registerTasks(register, requestId);
    registerCalendarAndChats(register, requestId);
    registerFiles(register);
    registerRecords(register, requestId);
    registerFeishuInboxMcpTools(register, requestId);
  }
  if (!registered) {
    await server.close();
    throw unavailable();
  }
  const client = await connectMcpInMemory(server, { name: 'keeco-feishu', version: '1.0.0' });
  return {
    listTools: () => client.listTools(),
    async callTool(input, options) {
      exec.signal.throwIfAborted();
      if (consumed || input.name !== name) throw unavailable();
      consumed = true;
      const result = await client.callTool(input, options);
      exec.signal.throwIfAborted();
      if (failure) throw failure;
      if (result.isError)
        throw new ConnectorInvokeError(
          'feishu_invalid_input',
          '请核对飞书工具参数、时间和资源范围。'
        );
      return result;
    },
    async close() {
      lifetime.abort();
      try {
        await client.close();
      } finally {
        await server.close();
      }
    }
  };
}
