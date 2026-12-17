import { z } from 'zod';
import {
  ConnectionInvokeError,
  ConnectorInvokeError,
  EgressError,
  type ConnectorDefinition,
  type ConnectorExec
} from '@keeco/connections';
import { collectPages, feishuDomainOperations, token } from './domain-protocol.js';
import { feishuDomainTransport } from './domain-readers.js';

// Same strict shape as the domain reader, so a malformed GUID fails at input
// validation instead of surfacing as a provider data error after the call.
const taskGuid = token.describe(
  '任务 GUID，先调用 get-my-tasks 或 search 获取，再传入本参数，例如 "task123"'
);
const isoTime = z.string().min(1).max(64).describe('ISO 8601 时间');
const completed = z
  .boolean()
  .optional()
  .describe('true 只看已完成，false 只看未完成，省略时两者都返回');

const readInput = z.object({ taskGuid }).strict();

const myTasksInput = z
  .object({
    query: z.string().max(200).optional().describe('按任务摘要过滤，支持部分匹配'),
    completed,
    createdFrom: isoTime.optional().describe('只看此时间之后创建的任务'),
    dueFrom: isoTime.optional().describe('只看截止时间在此之后的任务'),
    dueTo: isoTime.optional().describe('只看截止时间在此之前的任务')
  })
  .strict();

const relatedInput = z.strictObject({ completed });
const tasklistTasksInput = z
  .strictObject({
    tasklistGuid: token.describe('清单 GUID，从 list-tasklists 获取。'),
    completed,
    createdFrom: z.iso
      .datetime({ offset: true })
      .optional()
      .describe('创建时间起点（含），ISO 8601，带时区。'),
    createdTo: z.iso
      .datetime({ offset: true })
      .optional()
      .describe('创建时间终点（含），ISO 8601，带时区。')
  })
  .refine(
    ({ createdFrom, createdTo }) =>
      !createdFrom || !createdTo || Date.parse(createdFrom) <= Date.parse(createdTo)
  );
const subtasksInput = z.strictObject({
  taskGuid: token.describe('父任务 GUID，从 list-tasklist-tasks、get-my-tasks 或 search 获取。'),
  completed
});

const searchInput = z
  .object({
    query: z.string().min(1).max(200).describe('搜索关键词'),
    creatorIds: z.array(z.string().min(1)).max(20).optional().describe('创建人 open_id 列表'),
    assigneeIds: z.array(z.string().min(1)).max(20).optional().describe('负责人 open_id 列表'),
    followerIds: z.array(z.string().min(1)).max(20).optional().describe('关注人 open_id 列表'),
    completed: z.boolean().optional().describe('true 只看已完成，false 只看未完成'),
    dueFrom: isoTime.optional().describe('只看截止时间在此之后的任务'),
    dueTo: isoTime.optional().describe('只看截止时间在此之前的任务')
  })
  .strict();

const tasklistsInput = z.object({}).strict();

const readTaskOperation = feishuDomainOperations.find(
  (entry) => entry.connectorId === 'feishu-todos' && entry.id === 'read-task'
);
if (!readTaskOperation) throw new Error('feishu_task_operation_missing');
const readTask = readTaskOperation.read;

const taskItem = z
  .object({
    guid: z.string().optional(),
    id: z.string().optional(),
    summary: z.string().optional(),
    url: z.string().optional(),
    created_at: z.string().optional(),
    updated_at: z.string().optional(),
    completed_at: z.string().optional(),
    due: z.object({ timestamp: z.string().optional() }).passthrough().optional()
  })
  .passthrough();

const tasklistItem = z
  .object({
    guid: z.string().optional(),
    name: z.string().optional(),
    description: z.string().optional(),
    created_at: z.string().optional(),
    updated_at: z.string().optional()
  })
  .passthrough();

const taskTime = z.object({ timestamp: z.string(), is_all_day: z.boolean().optional() });
const taskSummary = z.object({
  guid: token,
  summary: z.string(),
  url: z.string().optional(),
  completed_at: z.string().regex(/^\d+$/).optional(),
  start: taskTime.optional(),
  due: taskTime.optional(),
  subtask_count: z.number().int().nonnegative().optional(),
  members: z
    .array(
      z.object({
        id: z.string(),
        type: z.string().optional(),
        role: z.string().optional(),
        name: z.string().optional()
      })
    )
    .optional()
});

function matchesCompletion(timestamp?: string, completed?: boolean) {
  const isCompleted = Number(timestamp) > 0;
  return completed === undefined || completed === isCompleted;
}

function taskPages(path: string, filters: Record<string, string> = {}) {
  return (cursor?: string) =>
    `task/v2/${path}?${new URLSearchParams({
      page_size: '50',
      user_id_type: 'open_id',
      ...filters,
      ...(cursor ? { page_token: cursor } : {})
    })}`;
}

function toMillis(value: string | undefined): number | undefined {
  if (!value) return undefined;
  if (/^\d+$/.test(value)) return Number(value);
  const parsed = Date.parse(value);
  return Number.isFinite(parsed) ? parsed : undefined;
}

function inRange(value: string | undefined, from?: string, to?: string): boolean {
  if (!from && !to) return true;
  const time = toMillis(value);
  if (time === undefined) return false;
  const fromMs = toMillis(from);
  const toMs = toMillis(to);
  if (fromMs !== undefined && time < fromMs) return false;
  if (toMs !== undefined && time > toMs) return false;
  return true;
}

function taskRead(
  id: string,
  title: string,
  description: string,
  input: z.ZodObject,
  resource: 'task' | 'tasklist'
): ConnectorDefinition['operations'][number] {
  return {
    id,
    title,
    description,
    version: '1.0.0',
    effect: 'none',
    requiredScopes: [],
    requiredScopeAlternatives: [[`task:${resource}:read`]],
    resourceType: `feishu.${resource}`,
    dataClasses: ['personal-read'],
    credentialIdentities: ['user'],
    inputSchema: z.toJSONSchema(input),
    timeoutMs: 60_000
  };
}

export function createFeishuTaskConnector(): ConnectorDefinition {
  return {
    id: 'feishu-task',
    provider: 'feishu',
    version: '1.0.0',
    operations: [
      taskRead(
        'read-task',
        '查看任务详情',
        '查看飞书任务详情。用任务列表或搜索结果中的 guid 作为 taskGuid，读取 task 下的标题、说明、成员和截止时间。引用原文时使用返回的 task.url（如有）。',
        readInput,
        'task'
      ),
      taskRead(
        'get-my-tasks',
        '查看分配给我的任务',
        '查看我负责的飞书任务。查未完成的待办用 completed=false，按到期时间筛选时用用户时区的 ISO 8601 起止时间 dueFrom、dueTo（含两端）。按 due.timestamp 比较，无截止时间的任务会被排除。query 可省略。',
        myTasksInput,
        'task'
      ),
      taskRead(
        'get-related-tasks',
        '查看相关任务',
        '列出我创建、负责或关注的飞书任务。仅支持按完成状态 completed 筛选，用 items[].guid 查看详情。',
        relatedInput,
        'task'
      ),
      taskRead(
        'search',
        '搜索任务',
        '按关键词 query 搜索飞书任务，可按创建人、负责人、关注人、完成状态和截止时间筛选。用 items[].guid 作为 taskGuid 读取详情。',
        searchInput,
        'task'
      ),
      taskRead(
        'list-tasklists',
        '查看任务清单',
        '列出可访问的飞书任务清单。按 items[].name 确认清单，将对应的 guid 作为 tasklistGuid 传给 list-tasklist-tasks，读取清单里的任务。',
        tasklistsInput,
        'tasklist'
      ),
      taskRead(
        'list-tasklist-tasks',
        '查看清单中的任务',
        '查看飞书任务清单中的任务。用 list-tasklists 返回的清单 guid 作为 tasklistGuid。可按完成状态和创建时间（createdFrom、createdTo）筛选。按 subtask_count 判断是否有子任务，将任务 guid 作为 taskGuid 传给 list-subtasks。',
        tasklistTasksInput,
        'tasklist'
      ),
      taskRead(
        'list-subtasks',
        '查看子任务',
        '查看子任务。传入飞书任务清单或搜索结果中父任务的 guid 作为 taskGuid，仅返回直接子任务，可按完成状态 completed 筛选。继续展开时传入子任务的 guid。',
        subtasksInput,
        'task'
      )
    ],
    async invoke(operation, input, exec: ConnectorExec) {
      const transport = feishuDomainTransport(exec);
      try {
        if (operation === 'read-task') {
          const parsed = readInput.safeParse(input);
          if (!parsed.success)
            throw new ConnectorInvokeError('feishu_invalid_input', '请提供有效的任务 GUID。');
          return await readTask({ taskGuid: parsed.data.taskGuid }, transport);
        }
        if (operation === 'get-my-tasks') {
          const parsed = myTasksInput.safeParse(input);
          if (!parsed.success)
            throw new ConnectorInvokeError('feishu_invalid_input', '请检查任务列表的过滤参数。');
          const query = parsed.data.query?.trim();
          const items = await collectPages(
            transport,
            taskPages('tasks', {
              type: 'my_tasks',
              ...(parsed.data.completed === undefined
                ? {}
                : { completed: String(parsed.data.completed) })
            }),
            taskItem
          );
          return {
            items: items.filter(
              (item) =>
                (!query || (item.summary ?? '').includes(query)) &&
                inRange(item.created_at, parsed.data.createdFrom) &&
                inRange(item.due?.timestamp, parsed.data.dueFrom, parsed.data.dueTo)
            )
          };
        }
        if (operation === 'get-related-tasks') {
          const parsed = relatedInput.safeParse(input);
          if (!parsed.success)
            throw new ConnectorInvokeError('feishu_invalid_input', '请检查任务列表的过滤参数。');
          const items = await collectPages(
            transport,
            taskPages('task_v2/list_related_task', {
              page_size: '100',
              ...(parsed.data.completed === false ? { completed: 'false' } : {})
            }),
            taskItem
          );
          return {
            items: items.filter((item) =>
              matchesCompletion(item.completed_at, parsed.data.completed)
            )
          };
        }
        if (operation === 'search') {
          const parsed = searchInput.safeParse(input);
          if (!parsed.success)
            throw new ConnectorInvokeError(
              'feishu_invalid_input',
              '请提供搜索关键词并检查筛选条件。'
            );
          const filter: Record<string, unknown> = {};
          if (parsed.data.creatorIds?.length) filter.creator_ids = parsed.data.creatorIds;
          if (parsed.data.assigneeIds?.length) filter.assignee_ids = parsed.data.assigneeIds;
          if (parsed.data.followerIds?.length) filter.follower_ids = parsed.data.followerIds;
          if (parsed.data.completed !== undefined) filter.is_completed = parsed.data.completed;
          if (parsed.data.dueFrom || parsed.data.dueTo)
            filter.due_time = {
              ...(parsed.data.dueFrom ? { start_time: parsed.data.dueFrom } : {}),
              ...(parsed.data.dueTo ? { end_time: parsed.data.dueTo } : {})
            };
          const body = JSON.stringify({
            query: parsed.data.query,
            ...(Object.keys(filter).length ? { filter } : {})
          });
          // Feishu caps the task search page size at 30.
          const items = await collectPages(
            transport,
            taskPages('tasks/search', { page_size: '30' }),
            taskItem.transform((item) => ({ ...item, guid: token.parse(item.guid ?? item.id) })),
            { method: 'POST', body }
          );
          return { items };
        }
        if (operation === 'list-tasklists') {
          const parsed = tasklistsInput.safeParse(input);
          if (!parsed.success)
            throw new ConnectorInvokeError('feishu_invalid_input', '任务清单列表不接受参数。');
          return { items: await collectPages(transport, taskPages('tasklists'), tasklistItem) };
        }
        if (operation === 'list-tasklist-tasks') {
          const parsed = tasklistTasksInput.safeParse(input);
          if (!parsed.success)
            throw new ConnectorInvokeError(
              'feishu_invalid_input',
              '请检查清单 GUID 和创建时间范围，时间应带时区且起点不能晚于终点。'
            );
          const { tasklistGuid, completed, createdFrom, createdTo } = parsed.data;
          const items = await collectPages(
            transport,
            taskPages(`tasklists/${encodeURIComponent(tasklistGuid)}/tasks`, {
              ...(completed === undefined ? {} : { completed: String(completed) }),
              ...(createdFrom ? { created_from: String(Date.parse(createdFrom)) } : {}),
              ...(createdTo ? { created_to: String(Date.parse(createdTo)) } : {})
            }),
            taskSummary
          );
          return { tasklistGuid, items };
        }
        if (operation === 'list-subtasks') {
          const parsed = subtasksInput.safeParse(input);
          if (!parsed.success)
            throw new ConnectorInvokeError('feishu_invalid_input', '请提供有效的父任务 GUID。');
          const { taskGuid, completed } = parsed.data;
          const items = await collectPages(
            transport,
            taskPages(`tasks/${encodeURIComponent(taskGuid)}/subtasks`),
            taskSummary.extend({ parent_task_guid: z.literal(taskGuid).optional() })
          );
          return {
            taskGuid,
            items: items.filter((item) => matchesCompletion(item.completed_at, completed))
          };
        }
        throw new ConnectorInvokeError('feishu_invalid_input', '飞书读取参数无效。');
      } catch (error) {
        if (error instanceof EgressError && error.code === 'egress_audit_failed') throw error;
        exec.signal.throwIfAborted();
        if (error instanceof ConnectorInvokeError && error.code === 'feishu_scope_missing') {
          const resource =
            operation === 'list-tasklists' || operation === 'list-tasklist-tasks'
              ? '任务清单'
              : '任务';
          throw new ConnectorInvokeError(
            'feishu_scope_missing',
            `请在插件详情中为当前飞书账号补充${resource}读取权限。`
          );
        }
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
