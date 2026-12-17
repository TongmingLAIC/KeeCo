import { afterEach, expect, it } from 'vitest';
import { ConnectionInvokeError, EgressError, type ConnectorExec } from '@keeco/connections';
import type { McpToolClient } from '@keeco/protocol-mcp/sdk';
import { createFeishuMcpConnector } from '../packages/plugins/src/modules/feishu/provider/mcp.js';
import { feishuMcpTools } from '../packages/plugins/src/modules/feishu/provider/mcp-tools.js';
import { connectFeishuOfficeMcp } from '../packages/plugins/src/modules/feishu/provider/office-mcp.js';

const clients: McpToolClient[] = [];
const connector = createFeishuMcpConnector();
const operation = (name: string) => feishuMcpTools.find((tool) => tool.name === name)!.id;
afterEach(async () => {
  await Promise.all(clients.splice(0).map((c) => c.close()));
});

function fixture(reply: () => unknown = () => ({})) {
  const sent: Request[] = [];
  const controller = new AbortController();
  const exec: ConnectorExec = {
    signal: controller.signal,
    authority: { runId: 'r', callId: 'c', idempotencyKey: 'r:c' },
    markEffectStarted() {
      throw Error('Only the egress service marks effects');
    },
    fetch: Object.assign(
      async (input: RequestInfo | URL, init?: RequestInit) => {
        sent.push(new Request(input, init));
        const data = reply();
        return data instanceof Response ? data : Response.json({ code: 0, data });
      },
      { boundOrigins: ['https://open.feishu.cn'] }
    )
  };
  async function open(name: string) {
    const client = await connectFeishuOfficeMcp(name, exec);
    clients.push(client);
    return client;
  }
  return {
    exec,
    controller,
    sent,
    open,
    async call(name: string, args: Record<string, unknown>) {
      return connector.invoke(operation(name), { arguments: args }, exec);
    }
  };
}

const task = { guid: 'task-1', summary: '确认方案' };
const taskPath = { task_guid: task.guid };
const taskData = { summary: task.summary };
const calendar = { calendar_id: 'work@group.calendar.feishu.cn' };
const event = {
  summary: '发布讨论',
  start_time: { date: '2026-12-23' },
  end_time: { date: '2026-12-24' }
};
const busy = {
  time_min: '2026-12-23T09:00:00+08:00',
  time_max: '2026-12-23T18:00:00+08:00',
  user_id: 'ou_1'
};
const sheet = { spreadsheet_token: 'sp1', sheet_id: 'sheet1' };
const find = { find_condition: { range: 'sheet1!A1:B2' }, find: '草稿' };
const cells = { rows_count: 1, matched_cells: ['A1'] };
const table = { app_token: 'base1', table_id: 'tbl1' };
const fields = { 状态: '完成', 成本: 120, 已签收: true };
const record = { record_id: 'rec1' };
const create = 'task.v2.task.create';
const patch = 'task.v2.task.patch';
const members = 'im.v1.chatMembers.get';
const freebusy = 'calendar.v4.freebusy.list';
const schedule = 'calendar.v4.calendarEvent.create';
const replace = 'sheets.v3.spreadsheetSheet.replace';
const addRecord = 'bitable.v1.appTableRecord.create';
const editRecord = 'bitable.v1.appTableRecord.update';
const cases: [string, Record<string, unknown>, string, string, Record<string, unknown>][] = [
  [create, { data: taskData }, 'POST', 'task/v2/tasks', { task }],
  [
    patch,
    { path: taskPath, data: { task: { completed_at: '0' }, update_fields: ['completed_at'] } },
    'PATCH',
    'task/v2/tasks/task-1',
    { task }
  ],
  [
    'task.v2.taskSubtask.create',
    { path: taskPath, data: taskData },
    'POST',
    'task/v2/tasks/task-1/subtasks',
    { subtask: { guid: 'child', parent_task_guid: 'task-1' } }
  ],
  [
    'task.v2.tasklist.create',
    { data: { name: '发布' } },
    'POST',
    'task/v2/tasklists',
    { tasklist: { guid: 'list1', name: '发布' } }
  ],
  [
    'task.v2.task.addTasklist',
    { path: taskPath, data: { tasklist_guid: 'list1' } },
    'POST',
    'task/v2/tasks/task-1/add_tasklist',
    { task }
  ],
  [
    'task.v2.task.addMembers',
    { path: taskPath, data: { members: [{ type: 'user', id: 'ou_1', role: 'assignee' }] } },
    'POST',
    'task/v2/tasks/task-1/add_members',
    { task }
  ],
  [
    'task.v2.comment.create',
    { data: { resource_type: 'task', resource_id: task.guid, content: '请确认' } },
    'POST',
    'task/v2/comments',
    { comment: { id: 'c1' } }
  ],
  [
    schedule,
    { path: calendar, data: event },
    'POST',
    'calendar/v4/calendars/work%40group.calendar.feishu.cn/events',
    { event: { event_id: 'evt1' } }
  ],
  [freebusy, { data: busy }, 'POST', 'calendar/v4/freebusy/list', { freebusy_list: [] }],
  [
    'im.v1.chat.search',
    { params: { query: '研发', page_token: 'a+b/=1' } },
    'GET',
    'im/v1/chats/search',
    { items: [{ chat_id: 'oc_1', name: '研发' }], has_more: false }
  ],
  [
    members,
    { path: { chat_id: 'oc_1' } },
    'GET',
    'im/v1/chats/oc_1/members',
    { items: [{ member_id: 'ou_1', name: '张' }], has_more: false }
  ],
  [
    'drive.v1.file.createFolder',
    { data: { folder_token: '', name: '周报' } },
    'POST',
    'drive/v1/files/create_folder',
    { token: 'fld1' }
  ],
  [
    'drive.v1.file.copy',
    { path: { file_token: 'file1' }, data: { folder_token: 'fld1', name: '方案', type: 'docx' } },
    'POST',
    'drive/v1/files/file1/copy',
    { file: { token: 'file2' } }
  ],
  [
    'sheets.v3.spreadsheet.create',
    { data: { title: '计划' } },
    'POST',
    'sheets/v3/spreadsheets',
    { spreadsheet: { spreadsheet_token: 'sp1' } }
  ],
  [
    'sheets.v3.spreadsheetSheet.find',
    { path: sheet, data: find },
    'POST',
    'sheets/v3/spreadsheets/sp1/sheets/sheet1/find',
    { find_result: cells }
  ],
  [
    replace,
    { path: sheet, data: { ...find, replacement: '正式' } },
    'POST',
    'sheets/v3/spreadsheets/sp1/sheets/sheet1/replace',
    { replace_result: cells }
  ],
  [
    'bitable.v1.appTableRecord.search',
    {
      path: table,
      data: {
        filter: {
          conjunction: 'and',
          conditions: [{ field_name: '状态', operator: 'is', value: ['完成'] }]
        }
      }
    },
    'POST',
    'bitable/v1/apps/base1/tables/tbl1/records/search',
    { items: [{ ...record, fields }], has_more: false }
  ],
  [
    addRecord,
    { path: table, data: { fields } },
    'POST',
    'bitable/v1/apps/base1/tables/tbl1/records',
    { record }
  ],
  [
    editRecord,
    { path: { ...table, ...record }, data: { fields } },
    'PUT',
    'bitable/v1/apps/base1/tables/tbl1/records/rec1',
    { record }
  ]
];

it.each(cases)(
  'lists and calls only the approved %s tool',
  async (name, args, method, path, receipt) => {
    const f = fixture(() => ({ ...receipt, access_token: 'never-return' }));
    await expect(connector.invoke(operation(name), {}, f.exec)).resolves.toMatchObject({
      name,
      inputSchema: { type: 'object' }
    });
    expect(f.sent).toHaveLength(0);
    const result = await f.call(name, args);
    expect(result).toMatchObject({ structuredContent: receipt });
    expect(JSON.stringify(result)).not.toContain('never-return');
    expect(f.sent).toHaveLength(1);
    const req = f.sent[0]!;
    const url = new URL(req.url);
    expect(url.origin + url.pathname).toBe('https://open.feishu.cn/open-apis/' + path);
    expect(req.method).toBe(method);
    expect(req.redirect).toBe('manual');
    expect(req.headers.has('authorization')).toBe(false);
    if (args.params) expect(Object.fromEntries(url.searchParams)).toMatchObject(args.params);
    if (args.data) expect(await req.json()).toMatchObject(args.data);
  }
);

it('refuses unlisted tools, a changed name or repeated execution on a bound call', async () => {
  const f = fixture(() => ({ task }));
  await expect(f.open('fetch-doc')).rejects.toMatchObject({ code: 'feishu_mcp_not_available' });
  const client = await f.open(create);
  await expect(client.callTool({ name: patch })).rejects.toMatchObject({
    code: 'feishu_mcp_not_available'
  });
  const call = () => client.callTool({ name: create, arguments: { data: taskData } });
  await call();
  await expect(call()).rejects.toMatchObject({ code: 'feishu_mcp_not_available' });
  expect(f.sent).toHaveLength(1);
});

it('derives stable, operation-specific upstream deduplication keys from the sealed call', async () => {
  const f = fixture(() => ({ task, record, event: { event_id: 'evt1' } }));
  for (const [name, args] of [cases[0]!, cases[0]!, cases[7]!, cases[17]!])
    await f.call(name, args);
  const [first, repeat, calendarRequest, baseRequest] = f.sent;
  const firstKey = (await first!.json()).client_token;
  expect((await repeat!.json()).client_token).toBe(firstKey);
  const keys = [
    firstKey,
    new URL(calendarRequest!.url).searchParams.get('idempotency_key'),
    new URL(baseRequest!.url).searchParams.get('client_token')
  ];
  expect(new Set(keys).size).toBe(3);
  for (const key of keys)
    expect(key).toMatch(/^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/);
});

it.each([
  [create, { data: taskData, useUAT: false }],
  [create, { data: { ...taskData, client_token: 'caller' } }],
  [create, { data: taskData, headers: { authorization: 'Bearer no' } }],
  [create, { data: taskData, url: 'https://example.com' }],
  [
    patch,
    { path: { task_guid: '../other' }, data: { task: taskData, update_fields: ['summary'] } }
  ],
  [patch, { path: taskPath, data: { task: taskData, update_fields: ['due'] } }],
  [schedule, { path: { calendar_id: '..' }, data: event }],
  [schedule, { path: calendar, data: { ...event, end_time: event.start_time } }],
  [freebusy, { data: { ...busy, time_max: '2027-12-23T18:00:00+08:00' } }],
  [freebusy, { data: { ...busy, room_id: 'room' } }],
  [
    replace,
    { path: sheet, data: { ...find, find_condition: { range: 'other!A1:B3' }, replacement: 'ok' } }
  ],
  [replace, { path: sheet, data: { ...find, replacement: '=HYPERLINK()' } }],
  [editRecord, { path: { ...table, ...record }, data: { fields: {} } }],
  [addRecord, { path: table, data: { fields: { 成员: { id: 'ou_1' } } } }]
] as [string, Record<string, unknown>][])(
  'refuses unsafe or ambiguous %s arguments before egress',
  async (name, args) => {
    const f = fixture();
    await expect(f.call(name, args)).rejects.toMatchObject({ code: 'feishu_invalid_input' });
    expect(f.sent).toHaveLength(0);
  }
);
it.each([
  new ConnectionInvokeError('connector_invocation_failed', 'rejected'),
  new EgressError('egress_audit_failed', 'audit')
])('preserves the original authority error through MCP', async (error) => {
  const f = fixture(() => {
    throw error;
  });
  await expect(f.call(create, { data: taskData })).rejects.toBe(error);
  expect(f.sent).toHaveLength(1);
});
it('treats mismatched write receipts as unconfirmed without replay', async () => {
  const f = fixture(() => ({ record: { record_id: 'other' } }));
  await expect(
    f.call(editRecord, { path: { ...table, ...record }, data: { fields } })
  ).rejects.toMatchObject({ code: 'connector_effect_unknown' });
  expect(f.sent).toHaveLength(1);
});
it('never follows a write redirect or repeats a rejected request', async () => {
  const f = fixture(() => Response.redirect('https://example.invalid/redirect', 307));
  await expect(f.call(create, { data: taskData })).rejects.toMatchObject({
    code: 'connector_effect_unknown'
  });
  expect(f.sent).toHaveLength(1);
});
it('separates a timed calendar event in seconds from a task completion in milliseconds', async () => {
  const f = fixture(() => ({ event: { event_id: 'evt' }, task }));
  const timed = {
    summary: event.summary,
    start_time: { timestamp: '1798000000', timezone: 'Asia/Shanghai' },
    end_time: { timestamp: '1798003600', timezone: 'Asia/Shanghai' }
  };
  await f.call(schedule, { path: calendar, data: timed });
  const completion = (completed_at: string) => ({
    path: taskPath,
    data: { task: { completed_at }, update_fields: ['completed_at'] }
  });
  await f.call(patch, completion('1798003600000'));
  await expect(f.call(patch, completion('1798003600'))).rejects.toMatchObject({
    code: 'feishu_invalid_input'
  });
  expect(f.sent).toHaveLength(2);
  expect(await f.sent[0]!.json()).toEqual(timed);
  expect(await f.sent[1]!.json()).toEqual(completion('1798003600000').data);
});
it('does not forward provider error details or reauthorize itself', async () => {
  const f = fixture(() => Response.json({ code: 99991679, msg: 'private' }));
  await expect(f.call(create, { data: taskData })).rejects.toMatchObject({
    code: 'feishu_mcp_permission',
    message: expect.not.stringContaining('private')
  });
  expect(f.sent).toHaveLength(1);
});
it('propagates cancellation to an in-flight authorized request', async () => {
  const f = fixture(() => {
    f.controller.abort();
    return { task };
  });
  await expect(f.call(create, { data: taskData })).rejects.toMatchObject({ name: 'AbortError' });
  expect(f.sent[0]!.signal.aborted).toBe(true);
});
