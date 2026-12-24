import { describe, expect, it, vi } from 'vitest';
import { type ConnectorExec } from '@keeco/connections';
import { createFeishuTaskConnector } from '../packages/plugins/src/modules/feishu/provider/task.js';

const taskGuid = 'task123';
const connector = createFeishuTaskConnector();

function fixture(reply: (req: Request) => unknown | Promise<unknown>) {
  const send = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const response = await reply(new Request(input, init));
    return response instanceof Response ? response : Response.json({ code: 0, data: response });
  });
  const exec: ConnectorExec = {
    authority: { runId: 'run', callId: 'call', idempotencyKey: 'run:call' },
    signal: AbortSignal.timeout(5000),
    fetch: Object.assign(send, { boundOrigins: ['https://open.feishu.cn'] }),
    markEffectStarted: () => {
      throw Error('The gateway marks effects at send time');
    }
  };
  return { send, invoke: (id: string, input: unknown) => connector.invoke(id, input, exec) };
}

const task = (guid: string, summary: string, extra: Record<string, unknown> = {}) => ({
  guid,
  summary,
  url: `https://team.feishu.cn/task/${guid}`,
  ...extra
});

describe('Feishu Task reads through the user connection', () => {
  it('reads a task by guid', async () => {
    const f = fixture((req) => {
      const url = new URL(req.url);
      expect(url.pathname).toBe(`/open-apis/task/v2/tasks/${taskGuid}`);
      expect(url.searchParams.get('user_id_type')).toBe('open_id');
      return { task: task(taskGuid, 'Review', { completed_at: '0' }) };
    });
    await expect(f.invoke('read-task', { taskGuid })).resolves.toMatchObject({
      task: {
        guid: taskGuid,
        summary: 'Review',
        appLink: 'https://applink.feishu.cn/client/todo/detail?guid=task123&mode=app'
      }
    });
    expect(f.send).toHaveBeenCalledTimes(1);
  });

  it('lists my tasks, follows the cursor and applies the summary filter', async () => {
    const f = fixture((req) => {
      const url = new URL(req.url);
      expect(url.pathname).toBe('/open-apis/task/v2/tasks');
      expect(url.searchParams.get('type')).toBe('my_tasks');
      expect(url.searchParams.get('completed')).toBe('false');
      return url.searchParams.get('page_token')
        ? { items: [task('task2', 'Write report')], has_more: false }
        : {
            items: [task('task1', 'Review plan')],
            has_more: true,
            page_token: 'a+b/='
          };
    });
    await expect(f.invoke('get-my-tasks', { completed: false, query: 'report' })).resolves.toEqual({
      items: [task('task2', 'Write report')]
    });
    expect(f.send).toHaveBeenCalledTimes(2);
  });

  it('filters my tasks by created and due time', async () => {
    const f = fixture(() => ({
      items: [
        task('task1', 'Old', { created_at: '1700000000000' }),
        task('task2', 'New', {
          created_at: '1800000000000',
          due: { timestamp: '1800000000000' }
        }),
        task('task3', 'No due', { created_at: '1800000000000' })
      ],
      has_more: false
    }));
    await expect(
      f.invoke('get-my-tasks', {
        createdFrom: '2026-01-01T00:00:00Z',
        dueFrom: '2026-01-01T00:00:00Z'
      })
    ).resolves.toEqual({
      items: [
        task('task2', 'New', { created_at: '1800000000000', due: { timestamp: '1800000000000' } })
      ]
    });
  });

  it('lists related tasks and keeps the completed filter on the request', async () => {
    const open = task('task1', 'Follow up', { completed_at: '0' });
    const f = fixture((req) => {
      const url = new URL(req.url);
      expect(url.pathname).toBe('/open-apis/task/v2/task_v2/list_related_task');
      expect(url.searchParams.get('completed')).toBe('false');
      return {
        items: [open, task('task2', 'Closed', { completed_at: '1675742789470' })],
        has_more: false
      };
    });
    await expect(f.invoke('get-related-tasks', { completed: false })).resolves.toEqual({
      items: [open]
    });
    expect(f.send).toHaveBeenCalledTimes(1);
  });

  it('posts the search query and filters', async () => {
    const f = fixture(async (req) => {
      const url = new URL(req.url);
      expect(req.method).toBe('POST');
      expect(url.pathname).toBe('/open-apis/task/v2/tasks/search');
      expect(url.searchParams.get('page_size')).toBe('30');
      expect(await req.json()).toEqual({
        query: 'release',
        filter: {
          assignee_ids: ['ou_a'],
          is_completed: false,
          due_time: { start_time: '2026-11-01T00:00:00Z' }
        }
      });
      return { items: [{ id: 'task1', summary: 'Release checklist' }], has_more: false };
    });
    await expect(
      f.invoke('search', {
        query: 'release',
        assigneeIds: ['ou_a'],
        completed: false,
        dueFrom: '2026-11-01T00:00:00Z'
      })
    ).resolves.toEqual({ items: [{ id: 'task1', guid: 'task1', summary: 'Release checklist' }] });
    expect(f.send).toHaveBeenCalledTimes(1);
  });

  it('lists tasklists', async () => {
    const tasklist = { guid: 'tl1', name: 'Team tasks' };
    const f = fixture((req) => {
      const url = new URL(req.url);
      expect(url.pathname).toBe('/open-apis/task/v2/tasklists');
      return { items: [tasklist], has_more: false };
    });
    await expect(f.invoke('list-tasklists', {})).resolves.toEqual({ items: [tasklist] });
    expect(f.send).toHaveBeenCalledTimes(1);
  });

  it('keeps list filters across an empty page and converts creation bounds to milliseconds', async () => {
    const input = {
      tasklistGuid: 'list1',
      completed: false,
      createdFrom: '2026-11-01T08:00:00+08:00',
      createdTo: '2026-11-03T00:00:00Z'
    };
    const summary = { guid: 'parent', summary: 'Release', completed_at: '0', subtask_count: 2 };
    const f = fixture((req) => {
      const url = new URL(req.url);
      expect(req.method).toBe('GET');
      expect(url.pathname).toBe('/open-apis/task/v2/tasklists/list1/tasks');
      expect(Object.fromEntries(url.searchParams)).toMatchObject({
        completed: 'false',
        created_from: String(Date.parse(input.createdFrom)),
        created_to: String(Date.parse(input.createdTo)),
        user_id_type: 'open_id'
      });
      if (!url.searchParams.has('page_token'))
        return { items: [], has_more: true, page_token: 'a+b/=' };
      expect(url.searchParams.get('page_token')).toBe('a+b/=');
      return { items: [summary], has_more: false };
    });
    await expect(f.invoke('list-tasklist-tasks', input)).resolves.toEqual({
      tasklistGuid: 'list1',
      items: [summary]
    });
    expect(f.send).toHaveBeenCalledTimes(2);
  });

  it('returns only summaries of matching direct subtasks and rejects mismatched parents', async () => {
    const open = task('child1', 'Draft', { parent_task_guid: taskGuid, completed_at: '0' });
    const closed = task('child2', 'Revise', {
      parent_task_guid: taskGuid,
      completed_at: '1675742789470'
    });
    const f = fixture((req) => {
      const url = new URL(req.url);
      expect(url.pathname).toBe('/open-apis/task/v2/tasks/task123/subtasks');
      expect(url.searchParams.has('completed')).toBe(false);
      return {
        items: [open, { ...closed, attachments: [{ file_token: 'excluded' }] }],
        has_more: false
      };
    });
    await expect(f.invoke('list-subtasks', { taskGuid, completed: true })).resolves.toEqual({
      taskGuid,
      items: [closed]
    });
    const mismatch = fixture(() => ({ items: [open], has_more: false }));
    await expect(mismatch.invoke('list-subtasks', { taskGuid: 'other' })).rejects.toMatchObject({
      code: 'feishu_response_invalid'
    });
  });

  it('refuses unsafe IDs and invalid or reversed time bounds before reading task lists', async () => {
    const f = fixture(() => {
      throw Error('Unexpected endpoint');
    });
    for (const input of [
      { tasklistGuid: '../other' },
      { tasklistGuid: 'list', createdFrom: '2026-11-01' },
      {
        tasklistGuid: 'list',
        createdFrom: '2026-11-02T00:00:00Z',
        createdTo: '2026-11-01T00:00:00Z'
      }
    ])
      await expect(f.invoke('list-tasklist-tasks', input)).rejects.toMatchObject({
        code: 'feishu_invalid_input'
      });
    await expect(f.invoke('list-subtasks', { taskGuid: 'parent/tasks' })).rejects.toMatchObject({
      code: 'feishu_invalid_input'
    });
    expect(f.send).not.toHaveBeenCalled();
  });

  it('refuses invalid search input before calling Feishu', async () => {
    const f = fixture(() => {
      throw Error('Unexpected endpoint');
    });
    await expect(f.invoke('search', { query: '' })).rejects.toMatchObject({
      code: 'feishu_invalid_input'
    });
    expect(f.send).not.toHaveBeenCalled();
  });

  it('refuses a malformed task GUID before calling Feishu', async () => {
    const f = fixture(() => {
      throw Error('Unexpected endpoint');
    });
    await expect(f.invoke('read-task', { taskGuid: 'a:b' })).rejects.toMatchObject({
      code: 'feishu_invalid_input'
    });
    expect(f.send).not.toHaveBeenCalled();
  });

  it('reports page overflow instead of returning a partial task list', async () => {
    const f = fixture((req) => {
      const page = new URL(req.url).searchParams.get('page_token') ?? '0';
      return Response.json({
        code: 0,
        data: {
          items: [task(`guid${page}`, 'T')],
          has_more: true,
          page_token: String(Number(page) + 1)
        }
      });
    });
    await expect(f.invoke('get-my-tasks', {})).rejects.toMatchObject({
      code: 'feishu_page_limit'
    });
    expect(f.send.mock.calls.length).toBeLessThanOrEqual(50);
  });

  it('maps a missing-scope business code', async () => {
    const f = fixture(() =>
      Response.json({ code: 99991679, msg: 'user did not grant the scope' }, { status: 403 })
    );
    await expect(f.invoke('get-my-tasks', {})).rejects.toMatchObject({
      code: 'feishu_scope_missing',
      message: expect.stringContaining('任务读取权限')
    });
    await expect(f.invoke('list-tasklist-tasks', { tasklistGuid: 'list1' })).rejects.toMatchObject({
      code: 'feishu_scope_missing',
      message: expect.stringContaining('任务清单读取权限')
    });
  });

  it('points the read-task GUID at the list and search tools', () => {
    const operation = connector.operations.find((entry) => entry.id === 'read-task');
    expect(operation?.title).toBe('查看任务详情');
    expect(operation?.inputSchema).toMatchObject({
      properties: { taskGuid: { description: expect.stringContaining('get-my-tasks') } }
    });
    expect(JSON.stringify(operation?.inputSchema)).toContain('task123');
  });

  it('advertises the task and tasklist scope alternatives', () => {
    for (const [operation, resource] of [
      ['list-tasklist-tasks', 'tasklist'],
      ['list-subtasks', 'task']
    ])
      expect(connector.operations.find((entry) => entry.id === operation)).toMatchObject({
        requiredScopeAlternatives: [[`task:${resource}:read`]],
        dataClasses: ['personal-read'],
        credentialIdentities: ['user'],
        effect: 'none'
      });
    expect(
      connector.operations.find((entry) => entry.id === 'get-my-tasks')?.requiredScopeAlternatives
    ).toEqual([['task:task:read']]);
    expect(
      connector.operations.find((entry) => entry.id === 'list-tasklists')?.requiredScopeAlternatives
    ).toEqual([['task:tasklist:read']]);
    expect(connector.operations.find((entry) => entry.id === 'search')?.inputSchema).toMatchObject({
      required: ['query']
    });
  });
});
