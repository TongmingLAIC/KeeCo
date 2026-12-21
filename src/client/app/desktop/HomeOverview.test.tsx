import { ConfigProvider } from 'antd';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { MemoryRouter } from 'react-router-dom';
import { i18n } from '@keeco/shared/i18n';
import { ApiError } from '@keeco/shared/api/errors';
import { interfaceLocale } from '@keeco/shared/interfaceLocale';
import { HomeOverview } from './HomeOverview';
const api = vi.hoisted(() => ({
  get: vi.fn(),
  command: vi.fn(),
  sessions: vi.fn(),
  pending: vi.fn()
}));
vi.mock('@keeco/shared/api', async (original) => ({
  ...(await original<typeof import('@keeco/shared/api')>()),
  apiGet: api.get,
  apiCommand: api.command
}));
vi.mock('@keeco/shared/api/client', async (original) => ({
  ...(await original<typeof import('@keeco/shared/api/client')>()),
  apiGet: api.get,
  apiCommand: api.command
}));
vi.mock('@keeco/shared/auth', () => ({
  useAuth: () => ({ status: 'authenticated', user: { id: 'user', accountId: 'account' } })
}));
vi.mock('../session/sessionApi', () => ({ listSessions: api.sessions }));
vi.mock('./homeDashboardData', async (original) => ({
  ...(await original<typeof import('./homeDashboardData')>()),
  loadHomeTodos: api.pending
}));
let client: QueryClient;
function setup(entry = '/', props: { compact?: boolean; active?: boolean } = {}) {
  client = new QueryClient({
    defaultOptions: { queries: { retry: false }, mutations: { retry: false } }
  });
  return render(
    <ConfigProvider theme={{ token: { motion: false } }}>
      <QueryClientProvider client={client}>
        <MemoryRouter initialEntries={[entry]}>
          <HomeOverview {...props} composer={<textarea aria-label="原有输入框" />} />
        </MemoryRouter>
      </QueryClientProvider>
    </ConfigProvider>
  );
}
beforeEach(() => {
  vi.resetAllMocks();
  api.sessions.mockResolvedValue({ sessions: [] });
  api.get.mockImplementation((path: string) =>
    path.includes('meeting-research')
      ? Promise.resolve({ items: [] })
      : Promise.resolve(
          path.includes('personal-todos') ? { todos: [] } : { sources: [], events: [] }
        )
  );
  api.pending.mockResolvedValue({ todos: [], failed: 0, truncated: false });
});
it('automatically reads older todos instead of stopping at the first page', async () => {
  api.pending.mockResolvedValueOnce({ todos: [], failed: 0, nextCursor: 'older' });
  api.pending.mockResolvedValueOnce({
    todos: [{ itemId: 'q', sessionId: 's', title: '较早的待答复', kind: 'question' }],
    failed: 0
  });
  setup('/?homeTab=todos');
  expect(screen.queryByText('暂时没有需要你处理的事项')).toBeNull();
  expect(await screen.findByRole('article', { name: '较早的待答复' })).toBeTruthy();
});
it('restores date selection, avoids duplicate undated events, and navigates seven-day ranges', async () => {
  const now = new Date();
  const next = new Date(now.getFullYear(), now.getMonth(), now.getDate() + 2, 12);
  const later = new Date(next);
  later.setDate(later.getDate() + 7);
  const key = (d: Date) =>
    `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
  const base = { sourceId: 's', status: 'scheduled', evidence: 'calendar' };
  api.get.mockImplementation(async (path: string) =>
    path.includes('meeting-research')
      ? Promise.resolve({ items: [] })
      : path.endsWith('/meeting-agenda')
        ? {
            sources: [
              {
                id: 's',
                provider: 'feishu',
                label: '飞书日历',
                enabled: true,
                connection: 'connected'
              }
            ],
            events: [
              {
                ...base,
                id: 'a',
                externalId: 'a',
                title: '本周会议',
                startsAt: next.toISOString()
              },
              {
                ...base,
                id: 'b',
                externalId: 'b',
                title: '下周会议',
                startsAt: later.toISOString()
              },
              { ...base, id: 'c', externalId: 'c', title: '时间待定会议' }
            ]
          }
        : path.includes('personal-todos')
          ? { todos: [] }
          : {}
  );
  setup(`/?homeTab=agenda&homeDay=${key(next)}`);
  await screen.findByRole('article', { name: '本周会议' });
  expect(screen.getAllByRole('article', { name: '时间待定会议' })).toHaveLength(1);
  expect(screen.queryByRole('article', { name: '下周会议' })).toBeNull();
  fireEvent.click(screen.getByRole('button', { name: '后7天' }));
  await screen.findByRole('article', { name: '下周会议' });
  expect(screen.queryByRole('article', { name: '本周会议' })).toBeNull();
  fireEvent.click(screen.getByRole('button', { name: '今天' }));
  expect(screen.queryByRole('article', { name: '下周会议' })).toBeNull();
  expect(screen.queryByRole('article', { name: '本周会议' })).toBeNull();
  const dayLabel = next.toLocaleDateString(interfaceLocale(), { month: 'long', day: 'numeric' });
  // On a weekend, the restored date two days ahead belongs to the next calendar week.
  if (!screen.queryByRole('button', { name: new RegExp(dayLabel) }))
    fireEvent.click(screen.getByRole('button', { name: '后7天' }));
  fireEvent.click(screen.getByRole('button', { name: new RegExp(dayLabel) }));
  await screen.findByRole('article', { name: '本周会议' });
  // Calendar selection never hides the independent attention column.
  expect(screen.getByRole('region', { name: /等你处理/ })).toBeTruthy();
});
afterEach(() => {
  cleanup();
  client?.clear();
});
it('shows shared source cards and opens the client directly from home while preserving the composer', async () => {
  const event = {
    id: 'event',
    sourceId: 'source',
    externalId: 'external',
    title: '首页会议',
    startsAt: new Date(Date.now() + 3600000).toISOString(),
    endsAt: new Date(Date.now() + 7200000).toISOString(),
    joinUrl: 'https://meeting.tencent.com/s/example',
    status: 'scheduled',
    evidence: 'calendar'
  };
  api.get.mockImplementation(async (path: string) =>
    path.includes('meeting-research')
      ? Promise.resolve({ items: [] })
      : path.endsWith('/meeting-agenda')
        ? {
            sources: [
              {
                id: 'source',
                provider: 'tencent-meeting',
                label: '腾讯会议',
                enabled: true,
                connection: 'connected'
              }
            ],
            events: [event]
          }
        : path.endsWith('/capability')
          ? { nativeLaunch: true, available: true }
          : path.includes('personal-todos')
            ? { todos: [] }
            : { agents: [] }
  );
  api.command.mockResolvedValue({ event, launch: { requested: true, target: 'client' } });
  const popup = vi.spyOn(window, 'open').mockReturnValue(null);
  setup();
  const card = await screen.findByRole('article', { name: '首页会议' });
  expect(within(card).getByText('腾讯会议')).toBeTruthy();
  expect(within(card).getByRole('link', { name: '首页会议' }).getAttribute('href')).toBe(
    '/session/agenda?event=event'
  );
  const composer = screen.getByRole('textbox', { name: '原有输入框' }) as HTMLTextAreaElement;
  fireEvent.change(composer, { target: { value: '未发送草稿' } });
  await waitFor(() =>
    expect(within(card).getByRole('button', { name: '打开会议' }).hasAttribute('disabled')).toBe(
      false
    )
  );
  fireEvent.click(within(card).getByRole('button', { name: '打开会议' }));
  expect(api.command).not.toHaveBeenCalled();
  fireEvent.click(screen.getByRole('button', { name: '仅打开会议' }));
  await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
  expect(api.command).toHaveBeenCalledWith('/api/v1/meeting-agenda', {
    action: 'open-meeting',
    eventId: 'event'
  });
  expect(popup).not.toHaveBeenCalled();
  expect(composer.value).toBe('未发送草稿');
  popup.mockRestore();
});
it('opens real conversation targets while keeping the composer on refresh', async () => {
  api.pending.mockResolvedValue({
    todos: [
      {
        itemId: 'question',
        sessionId: 'session',
        sessionTitle: '发布检查',
        kind: 'question',
        title: '是否发布？'
      }
    ],
    failed: 0
  });
  setup();

  expect((await screen.findByRole('link', { name: '查看详情' })).getAttribute('href')).toBe(
    '/session/session?highlightItem=question'
  );
  const composer = screen.getByRole('textbox', { name: '原有输入框' }) as HTMLTextAreaElement;
  fireEvent.change(composer, { target: { value: '未发送的想法' } });
  window.dispatchEvent(new Event('keeco-session-metadata-changed'));
  await waitFor(() =>
    expect(api.get.mock.calls.filter(([path]) => path === '/api/v1/running-agents')).toHaveLength(2)
  );
  expect(screen.getByRole('textbox', { name: '原有输入框' })).toBe(composer);
  expect(composer.value).toBe('未发送的想法');
});
it('keeps failed creation text and its idempotency key, then completes and restores the saved task', async () => {
  let saved: { id: string; title: string; completed: boolean; revision: number } | undefined;
  const read = api.get.getMockImplementation()!;
  api.get.mockImplementation((path: string) =>
    path === '/api/v1/personal-todos'
      ? Promise.resolve({ todos: saved ? [saved] : [] })
      : read(path)
  );
  api.command
    .mockRejectedValueOnce(new Error('保存失败'))
    .mockImplementation(async (_path, payload) => {
      saved = {
        id: 'todo',
        title: payload.title,
        completed: payload.completed ?? false,
        revision: (saved?.revision ?? 0) + 1
      };
      return { todo: saved };
    });
  setup('/?homeDone=1');
  await waitFor(() => expect(api.get).toHaveBeenCalled());
  fireEvent.click(screen.getByRole('button', { name: '新增待办' }));
  const input = screen.getByRole('textbox', { name: '待办名称' }) as HTMLInputElement;
  fireEvent.change(input, { target: { value: '准备周会' } });
  fireEvent.click(screen.getByRole('button', { name: '创建待办' }));
  await screen.findByText('保存失败');
  expect(input.value).toBe('准备周会');
  fireEvent.click(screen.getByRole('button', { name: '重试原内容' }));
  const detail = await screen.findByRole('dialog', { name: '待办详情' });
  fireEvent.keyDown(detail, { key: 'Escape', keyCode: 27 });
  await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
  const checkbox = await screen.findByRole('checkbox', { name: '准备周会' });
  expect(api.command.mock.calls[0]![1].commandKey).toBe(api.command.mock.calls[1]![1].commandKey);
  fireEvent.click(checkbox);
  await waitFor(() => expect(screen.queryByRole('checkbox', { name: '准备周会' })).toBeNull());
  fireEvent.click(screen.getByRole('button', { name: '全部待办' }));
  const history = await screen.findByRole('region', { name: '全部待办' });
  await within(history).findByRole('checkbox', { name: '准备周会' });
  fireEvent.click(within(history).getByRole('checkbox', { name: '准备周会' }));
  await waitFor(() =>
    expect(
      (within(history).getByRole('checkbox', { name: '准备周会' }) as HTMLInputElement).checked
    ).toBe(false)
  );
  fireEvent.keyDown(history, { key: 'Escape', keyCode: 27 });
  await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
  await waitFor(() =>
    expect(
      within(screen.getByRole('list', { name: '手动待办' })).getByText('准备周会')
    ).toBeTruthy()
  );
});
it('keeps independent sections usable when agenda fails and retries it', async () => {
  let fail = true;
  api.get.mockImplementation((path: string) =>
    path.includes('meeting-research')
      ? Promise.resolve({ items: [] })
      : path.includes('personal-todos')
        ? Promise.resolve({ todos: [] })
        : fail
          ? Promise.reject(new Error('offline'))
          : Promise.resolve({ sources: [], events: [] })
  );
  setup();
  await screen.findByText('日程读取失败');
  expect(screen.getByRole('button', { name: '新增待办' })).toBeTruthy();
  fail = false;
  fireEvent.click(
    within(screen.getByText('日程读取失败').closest('[role="alert"]')!).getByRole('button', {
      name: '重试'
    })
  );
  await waitFor(() => expect(screen.queryByText('日程读取失败')).toBeNull());
});
it('keeps the draft and restores focus when closing live processing records', async () => {
  const fallback = api.get.getMockImplementation()!;
  api.get.mockImplementation((path: string) =>
    path.endsWith('/running-agents')
      ? Promise.resolve({
          agents: [
            {
              key: 'keeco',
              name: 'KeeCo',
              taskCount: 1,
              scope: 'keeco',
              sessions: [{ sessionId: 'active', title: '正在处理的会话', taskCount: 1 }]
            }
          ],
          originalApps: []
        })
      : fallback(path)
  );
  setup();
  const draft = screen.getByRole('textbox', { name: '原有输入框' }) as HTMLTextAreaElement;
  fireEvent.change(draft, { target: { value: '保留草稿' } });
  const trigger = await screen.findByRole('button', { name: '查看任务' });
  fireEvent.click(trigger);
  const records = await screen.findByRole('dialog', { name: '运行中' });
  const link = within(records).getByRole('link', { name: '正在处理的会话' });
  expect(link.getAttribute('href')).toBe('/session/active');
  link.focus();
  fireEvent.keyDown(link, { key: 'Escape', keyCode: 27 });
  await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
  await waitFor(() => expect(document.activeElement).toBe(trigger));
  expect(draft.value).toBe('保留草稿');
});
it('dates the home running preview from the snapshot read time', async () => {
  const fallback = api.get.getMockImplementation()!;
  api.get.mockImplementation((path: string) =>
    path.endsWith('/running-agents')
      ? Promise.resolve({
          observedAt: '2026-12-20T04:05:06.000Z',
          agents: [
            {
              key: 'keeco',
              name: 'KeeCo',
              taskCount: 1,
              scope: 'keeco',
              sessions: [{ sessionId: 'active', title: '正在处理的会话', taskCount: 1 }]
            }
          ],
          originalApps: []
        })
      : fallback(path)
  );
  setup();
  await screen.findByRole('button', { name: '查看任务' });
  // The endpoint stamps each snapshot with observedAt; the home preview polls the
  // same read and must say when that count was observed.
  expect(document.querySelector('time[datetime="2026-12-20T04:05:06.000Z"]')).not.toBeNull();
});
it('dates the running drawer from the snapshot read time', async () => {
  const fallback = api.get.getMockImplementation()!;
  api.get.mockImplementation((path: string) =>
    path.endsWith('/running-agents')
      ? Promise.resolve({
          observedAt: '2026-12-20T04:05:06.000Z',
          agents: [
            {
              key: 'keeco',
              name: 'KeeCo',
              taskCount: 1,
              scope: 'keeco',
              sessions: [{ sessionId: 'active', title: '正在处理的会话', taskCount: 1 }]
            }
          ],
          originalApps: []
        })
      : fallback(path)
  );
  setup();
  const trigger = await screen.findByRole('button', { name: '查看任务' });
  fireEvent.click(trigger);
  const records = await screen.findByRole('dialog', { name: '运行中' });
  // The drawer shows the full running list; it must date that read too, not
  // just the small preview.
  expect(within(records).getByText(/更新于/)).toBeTruthy();
  expect(records.querySelector('time[datetime="2026-12-20T04:05:06.000Z"]')).not.toBeNull();
});
it('keeps attention independent of agenda failures and shows stale source recovery', async () => {
  const fallback = api.get.getMockImplementation()!;
  api.get.mockImplementation((path: string) =>
    path.endsWith('/meeting-agenda')
      ? Promise.resolve({
          events: [],
          sources: [
            {
              id: 'source',
              provider: 'feishu',
              label: '飞书日历',
              enabled: true,
              connection: 'error',
              syncError: '授权已过期',
              lastSyncedAt: new Date().toISOString()
            }
          ]
        })
      : fallback(path)
  );
  setup();
  expect((await screen.findByRole('link', { name: '全部日程' })).getAttribute('href')).toBe(
    '/session/agenda'
  );
  expect(await screen.findByText('授权已过期')).toBeTruthy();
  expect(screen.getByRole('link', { name: '处理日历来源' }).getAttribute('href')).toBe(
    '/session/agenda?tab=sources'
  );
  expect(screen.queryByText('这两天没有日程')).toBeNull();
  expect(await screen.findByText('暂时没有需要你处理的事项')).toBeTruthy();
  expect(screen.getByRole('heading', { name: '首页' })).toBeTruthy();
});

it('puts actionable tasks before the agenda in compact reading and keyboard order', async () => {
  api.pending.mockResolvedValue({
    todos: [{ itemId: 'q', sessionId: 's', title: '待答复问题', kind: 'question' }],
    failed: 0
  });
  const { container } = setup('/', { compact: true });
  await screen.findByRole('article', { name: '待答复问题' });
  const attention = container.querySelector('.home-attention')!;
  const agenda = container.querySelector('.home-planner')!;
  expect(attention.compareDocumentPosition(agenda) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  expect(screen.getAllByLabelText('原有输入框')).toHaveLength(1);
});

it('does not request hidden home data while search or another device is selected', () => {
  setup('/', { compact: true, active: false });
  expect(api.get).not.toHaveBeenCalled();
  expect(api.pending).not.toHaveBeenCalled();
});

it('recovers a failed attention read on the home page without losing a manual task or draft', async () => {
  const fallback = api.get.getMockImplementation()!;
  api.get.mockImplementation((path: string) =>
    path.includes('personal-todos')
      ? Promise.resolve({
          todos: [{ id: 'manual', title: '已保存的待办', completed: false, revision: 1 }]
        })
      : fallback(path)
  );
  api.pending
    .mockRejectedValueOnce(new Error('offline'))
    .mockResolvedValue({ todos: [], failed: 0 });
  setup();
  const warning = await screen.findByText('待处理事项加载失败');
  expect(screen.getByRole('checkbox', { name: '已保存的待办' })).toBeTruthy();
  const draft = screen.getByRole('textbox', { name: '原有输入框' }) as HTMLTextAreaElement;
  fireEvent.change(draft, { target: { value: '待发送内容' } });
  fireEvent.click(within(warning.closest('[role="alert"]')!).getByRole('button', { name: '重试' }));
  await waitFor(() => expect(screen.queryByText('待处理事项加载失败')).toBeNull());
  expect(draft.value).toBe('待发送内容');
  expect(screen.getByRole('checkbox', { name: '已保存的待办' })).toBeTruthy();
});

it('provides separate reading and creation entries and returns focus from the history drawer', async () => {
  setup();
  await screen.findByText('暂无日程');
  const schedule = screen.getByRole('region', { name: '今天的安排' });
  expect(within(schedule).getByRole('link', { name: '全部日程' }).getAttribute('href')).toBe(
    '/session/agenda'
  );
  expect(within(schedule).getByRole('link', { name: '新建日程' }).getAttribute('href')).toBe(
    '/session/agenda'
  );
  const trigger = screen.getByRole('button', { name: '全部待办' });
  trigger.focus();
  fireEvent.click(trigger);
  const dialog = await screen.findByRole('region', { name: '全部待办' });
  fireEvent.keyDown(dialog, { key: 'Escape', keyCode: 27 });
  await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
  await waitFor(() =>
    expect(document.activeElement).toBe(screen.getByRole('button', { name: '全部待办' }))
  );
});

it('retries incomplete attention without scan progress or a false empty state', async () => {
  api.pending.mockResolvedValueOnce({ todos: [], failed: 1 }).mockResolvedValue({
    todos: [{ itemId: 'q', sessionId: 's', title: '恢复后的问题', kind: 'question' }],
    failed: 0
  });
  setup('/?homeDone=1');
  await waitFor(() => expect(api.pending).toHaveBeenCalled());
  const warning = await screen.findByText('部分待处理事项未能加载');
  expect(screen.queryByRole('dialog')).toBeNull();
  expect(screen.queryByText('暂时没有需要你处理的事项')).toBeNull();
  expect(screen.queryByRole('checkbox', { name: '显示已完成' })).toBeNull();
  expect(screen.queryByRole('button', { name: '查看进度' })).toBeNull();
  const draft = screen.getByRole('textbox', { name: '原有输入框' }) as HTMLTextAreaElement;
  fireEvent.change(draft, { target: { value: '保留草稿' } });
  fireEvent.click(within(warning.closest('[role="alert"]')!).getByRole('button', { name: '重试' }));
  await screen.findByRole('article', { name: '恢复后的问题' });
  expect(screen.queryByText('部分待处理事项未能加载')).toBeNull();
  expect(draft.value).toBe('保留草稿');
});

it('keeps the full list open when Escape dismisses a todo detail', async () => {
  const item = { id: 'todo-detail', title: '键盘返回', completed: false, revision: 1 };
  api.get.mockImplementation(async (path: string) =>
    path === '/api/v1/personal-todos' ? { todos: [item] } : { sources: [], events: [] }
  );
  setup('/?homeView=todos');
  fireEvent.click(await screen.findByRole('button', { name: '键盘返回' }));
  const detail = await screen.findByRole('dialog', { name: '待办详情' });
  const drawerRoot = detail.closest('[tabindex="-1"]');
  expect(drawerRoot).toBeTruthy();
  fireEvent.keyDown(drawerRoot!, { key: 'Escape', keyCode: 27 });
  await waitFor(() => expect(screen.queryByRole('dialog', { name: '待办详情' })).toBeNull());
  expect(screen.getByRole('region', { name: '全部待办' })).toBeTruthy();
});

it('opens the real todos drawer from a refreshable URL and creates there', async () => {
  setup('/?homeView=todos&homeDate=2026-12-01');
  const dialog = await screen.findByRole('region', { name: '全部待办' });
  fireEvent.click(within(dialog).getByRole('button', { name: '新增待办' }));
  const create = await screen.findByRole('dialog', { name: '新增待办' });
  expect(within(create).getByRole('textbox', { name: '待办名称' })).toBeTruthy();
});
it('opens the full form directly from home and retains a failed command across reopening', async () => {
  api.command.mockRejectedValueOnce(new Error('结果未知'));
  setup();
  fireEvent.click(screen.getByRole('button', { name: '新增待办' }));
  let form = await screen.findByRole('dialog', { name: '新增待办' });
  expect(screen.queryByRole('button', { name: '完整填写' })).toBeNull();
  const input = within(form).getByRole('textbox', { name: '待办名称' });
  fireEvent.change(input, { target: { value: '原始待办' } });
  fireEvent.click(within(form).getByRole('button', { name: '创建待办' }));
  await within(form).findByText('结果未知');
  expect((input as HTMLInputElement).disabled).toBe(true);
  fireEvent.click(within(form).getByRole('button', { name: '取消' }));
  fireEvent.click(await screen.findByRole('button', { name: '保留草稿并关闭' }));
  await waitFor(() => expect(screen.queryByRole('dialog', { name: '新增待办' })).toBeNull());
  fireEvent.click(screen.getByRole('button', { name: '新增待办' }));
  form = await screen.findByRole('dialog', { name: '新增待办' });
  expect((within(form).getByRole('textbox', { name: '待办名称' }) as HTMLInputElement).value).toBe(
    '原始待办'
  );
  api.command.mockResolvedValueOnce({
    todo: { id: 'resolved-todo', title: '原始待办', completed: false, revision: 1 }
  });
  fireEvent.click(within(form).getByRole('button', { name: '重试原内容' }));
  await screen.findByRole('dialog', { name: '待办详情' });
  expect(api.command).toHaveBeenCalledTimes(2);
  expect(api.command.mock.calls[1]).toEqual(api.command.mock.calls[0]);
});

it('retains the complete create command and draft across closing and reopening the form', async () => {
  setup('/?homeView=todos');
  const all = await screen.findByRole('region', { name: '全部待办' });
  fireEvent.click(within(all).getByRole('button', { name: '新增待办' }));
  let form = await screen.findByRole('dialog', { name: '新增待办' });
  fireEvent.change(within(form).getByRole('textbox', { name: '待办名称' }), {
    target: { value: '未确认待办' }
  });
  fireEvent.change(within(form).getByRole('textbox', { name: '待办描述' }), {
    target: { value: '需要保留的完整内容' }
  });
  api.command.mockRejectedValueOnce(new Error('结果未知'));
  fireEvent.click(within(form).getByRole('button', { name: '创建待办' }));
  await within(form).findByText('结果未知');
  const original = api.command.mock.calls[0];
  fireEvent.click(within(form).getByRole('button', { name: '取消' }));
  fireEvent.click(await screen.findByRole('button', { name: '保留草稿并关闭' }));
  await waitFor(() => expect(screen.queryByRole('dialog', { name: '新增待办' })).toBeNull());
  fireEvent.click(within(all).getByRole('button', { name: '新增待办' }));
  form = await screen.findByRole('dialog', { name: '新增待办' });
  expect(
    (within(form).getByRole('textbox', { name: '待办描述' }) as HTMLTextAreaElement).value
  ).toBe('需要保留的完整内容');
  api.command.mockResolvedValueOnce({
    todo: {
      id: 'saved',
      title: '未确认待办',
      completed: false,
      revision: 1,
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
      details: original![1].details
    }
  });
  fireEvent.click(within(form).getByRole('button', { name: '重试原内容' }));
  await waitFor(() => expect(api.command).toHaveBeenCalledTimes(2));
  expect(api.command.mock.calls[1]).toEqual(original);
});

it('shows one saved record on the home list and detail, and keeps a failed edit', async () => {
  let saved:
    | {
        id: string;
        title: string;
        completed: boolean;
        revision: number;
        createdAt: string;
        updatedAt: string;
        details?: { description?: string };
      }
    | undefined;
  const read = api.get.getMockImplementation()!;
  api.get.mockImplementation((path: string) =>
    path.includes('/api/v1/personal-todos/')
      ? Promise.resolve({ todo: saved })
      : path.includes('personal-todos')
        ? Promise.resolve({ todos: saved ? [saved] : [] })
        : read(path)
  );
  api.command
    .mockImplementationOnce(
      async (_path: string, payload: { title: string; details?: { description?: string } }) => {
        saved = {
          id: 'same-todo',
          title: payload.title,
          completed: false,
          revision: 1,
          createdAt: '2026-11-10T01:00:00.000Z',
          updatedAt: '2026-11-10T01:00:00.000Z',
          details: payload.details
        };
        return { todo: saved };
      }
    )
    .mockRejectedValueOnce(new Error('保存失败，已保留输入。'))
    .mockImplementationOnce(
      async (_path: string, payload: { title: string; details?: { description?: string } }) => {
        saved = {
          ...saved!,
          title: payload.title,
          details: payload.details,
          revision: 2,
          updatedAt: '2026-11-10T02:00:00.000Z'
        };
        return { todo: saved };
      }
    );
  setup();
  fireEvent.click(screen.getByRole('button', { name: '新增待办' }));
  const create = await screen.findByRole('dialog', { name: '新增待办' });
  fireEvent.change(within(create).getByRole('textbox', { name: '待办名称' }), {
    target: { value: '整理接口说明' }
  });
  fireEvent.change(within(create).getByRole('textbox', { name: '待办描述' }), {
    target: { value: '核对字段' }
  });
  fireEvent.click(within(create).getByRole('button', { name: '创建待办' }));
  const created = await screen.findByRole('dialog', { name: '待办详情' });
  expect(within(created).getByRole('heading', { name: '整理接口说明' })).toBeTruthy();
  expect(within(created).getByText('核对字段')).toBeTruthy();
  fireEvent.keyDown(created, { key: 'Escape', keyCode: 27 });
  await screen.findByRole('checkbox', { name: '整理接口说明' });
  fireEvent.click(screen.getByRole('button', { name: '全部待办' }));
  const list = await screen.findByRole('region', { name: '全部待办' });
  fireEvent.click(within(list).getByRole('button', { name: '整理接口说明' }));
  const detail = await screen.findByRole('dialog', { name: '待办详情' });
  expect(within(detail).getByText('核对字段')).toBeTruthy();
  fireEvent.click(within(detail).getByRole('button', { name: '编辑' }));
  const edit = await screen.findByRole('dialog', { name: '编辑待办' });
  const title = within(edit).getByRole('textbox', { name: '待办名称' });
  fireEvent.change(title, { target: { value: '整理接口说明修订' } });
  fireEvent.click(within(edit).getByRole('button', { name: '保存' }));
  await within(edit).findByText('保存失败，已保留输入。');
  expect((title as HTMLInputElement).value).toBe('整理接口说明修订');
  expect(
    (within(edit).getByRole('textbox', { name: '待办描述' }) as HTMLTextAreaElement).value
  ).toBe('核对字段');
  fireEvent.click(within(edit).getByRole('button', { name: '保存' }));
  const updated = await screen.findByRole('dialog', { name: '待办详情' });
  expect(within(updated).getByRole('heading', { name: '整理接口说明修订' })).toBeTruthy();
  expect(within(updated).getByText('核对字段')).toBeTruthy();
  fireEvent.keyDown(updated, { key: 'Escape', keyCode: 27 });
  await within(list).findByRole('checkbox', { name: '整理接口说明修订' });
  fireEvent.keyDown(list, { key: 'Escape', keyCode: 27 });
  await waitFor(() =>
    expect(
      within(screen.getByRole('list', { name: '手动待办' })).getByText('整理接口说明修订')
    ).toBeTruthy()
  );
});

it('places the agenda before attention on the desktop and keeps the shared composer', async () => {
  const { container } = setup();
  await screen.findByText('暂无日程');
  const agenda = container.querySelector('.home-planner')!;
  const attention = container.querySelector('.home-attention')!;
  expect(agenda.compareDocumentPosition(attention) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  expect(screen.getByRole('heading', { name: '首页', level: 1 })).toBeTruthy();
  expect(screen.getAllByRole('textbox', { name: '原有输入框' })).toHaveLength(1);
});

it('switches the overview and full to-do page to English without reloading', async () => {
  try {
    setup();
    await screen.findByText('暂时没有需要你处理的事项');
    await act(() => i18n.changeLanguage('en-US'));
    expect(screen.getByRole('heading', { name: 'Home' })).toBeTruthy();
    expect(screen.getByRole('heading', { name: 'Needs your attention' })).toBeTruthy();
    expect(screen.getByRole('link', { name: 'All events' })).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'All to-dos' }));
    expect(await screen.findByRole('heading', { name: 'To-dos' })).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Add a to-do' })).toBeTruthy();
  } finally {
    await act(() => i18n.changeLanguage('zh-CN'));
  }
});

function usePhoneViewport() {
  const media = window.matchMedia;
  vi.stubGlobal('matchMedia', (query: string) => ({
    ...media?.(query),
    matches: query.includes('max-width: 767px'),
    addEventListener: vi.fn(),
    removeEventListener: vi.fn(),
    addListener: vi.fn(),
    removeListener: vi.fn()
  }));
}

it('keeps mobile todos visible while the next page loads and only reports complete progress', async () => {
  usePhoneViewport();
  try {
    const item = { id: 'first', title: '确认场地', completed: false, revision: 1 };
    let fail!: (error: ApiError) => void;
    let attempts = 0;
    api.get.mockImplementation(async (path, options) => {
      if (path !== '/api/v1/personal-todos') return { sources: [], events: [], connections: [] };
      if (!options.query.cursor) return { todos: [item], nextCursor: 'more' };
      if (++attempts === 1)
        return new Promise((_, reject) => {
          fail = reject;
        });
      return { todos: [{ ...item, id: 'second', title: '核对材料' }] };
    });
    setup('/?homeView=todos', { compact: true });
    await screen.findByRole('checkbox', { name: '确认场地' });
    expect(screen.queryByRole('progressbar')).toBeNull();
    expect(screen.getByRole('status', { name: '正在读取待办…' })).toBeTruthy();
    await act(async () => fail(new ApiError(504, '读取超时')));
    const retry = await screen.findByRole('button', { name: '重试' });
    expect(screen.getByRole('checkbox', { name: '确认场地' })).toBeTruthy();
    fireEvent.click(retry);
    await screen.findByRole('checkbox', { name: '核对材料' });
    expect(screen.getByRole('progressbar').getAttribute('aria-valuemax')).toBe('2');
  } finally {
    vi.unstubAllGlobals();
  }
});

const mobileItem = {
  id: 'shared',
  title: '共享评审',
  createdAt: '2026-11-10T01:00:00.000Z',
  updatedAt: '2026-11-10T01:00:00.000Z',
  completed: false,
  revision: 1,
  sharing: { canEdit: true, canDelete: false, members: [] }
};
const todoKey = ['home-dashboard', 'account:undefined:user', 'personal-todos'];
const draftKey = ['todo-editor-draft', todoKey[1], mobileItem.id];
async function openMobileTodo(edit = false) {
  usePhoneViewport();
  const read = api.get.getMockImplementation()!;
  api.get.mockImplementation(async (path: string) =>
    path === '/api/v1/personal-todos' ? { todos: [mobileItem] } : read(path)
  );
  setup('/?homeView=todos', { compact: true });
  fireEvent.click(await screen.findByText(mobileItem.title));
  const detail = await screen.findByRole('dialog', { name: '待办详情' });
  if (!edit) return within(detail);
  fireEvent.click(within(detail).getByRole('button', { name: '编辑待办' }));
  const form = within(await screen.findByRole('dialog', { name: '编辑待办' }));
  fireEvent.change(form.getByRole('textbox', { name: '待办名称' }), {
    target: { value: '尚未发送的修改' }
  });
  return form;
}

it('dismisses the open mobile detail and removes the inaccessible item after a refused update', async () => {
  try {
    const detail = await openMobileTodo();
    api.command.mockRejectedValueOnce(new ApiError(404, '待办不存在或不可访问。'));
    fireEvent.click(detail.getByRole('button', { name: '标记完成' }));
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    expect(screen.getByText('待办不存在或不可访问。')).toBeTruthy();
    expect(screen.queryByText(mobileItem.title)).toBeNull();
  } finally {
    vi.unstubAllGlobals();
  }
});

it('keeps the mobile editor for an operation-only refusal but removes revoked content on refresh', async () => {
  try {
    const form = await openMobileTodo(true);
    api.command.mockRejectedValueOnce(new ApiError(403, '请仅修改本次。'));
    api.get.mockResolvedValueOnce({ todo: mobileItem });
    fireEvent.click(form.getByRole('button', { name: '保存' }));
    await form.findByText('请仅修改本次。');
    expect(api.get).toHaveBeenCalledWith('/api/v1/personal-todos/shared');
    expect(form.getByDisplayValue('尚未发送的修改')).toBeTruthy();
    expect(client.getQueryData(draftKey)).toBeDefined();
    const read = api.get.getMockImplementation()!;
    api.get.mockImplementation(async (path) => {
      if (path === '/api/v1/personal-todos') throw new ApiError(403, '授权已失效。');
      return read(path);
    });
    await act(() => client.invalidateQueries({ queryKey: todoKey }));
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    expect(client.getQueryData(draftKey)).toBeUndefined();
    expect(screen.queryByText(mobileItem.title)).toBeNull();
  } finally {
    vi.unstubAllGlobals();
  }
});

it('closes the mobile editor when the refreshed list no longer includes a shared item', async () => {
  try {
    await openMobileTodo(true);
    api.get.mockResolvedValueOnce({ todos: [] });
    await act(() => client.invalidateQueries({ queryKey: todoKey }));
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    expect(client.getQueryData(draftKey)).toBeUndefined();
  } finally {
    vi.unstubAllGlobals();
  }
});

it('switches a downgraded mobile todo to read-only while retaining its editable draft separately', async () => {
  try {
    const form = await openMobileTodo(true);
    api.command.mockRejectedValueOnce(new ApiError(403, '仅可查看和评论。'));
    api.get.mockResolvedValueOnce({
      todo: { ...mobileItem, sharing: { ...mobileItem.sharing, canEdit: false } }
    });
    fireEvent.click(form.getByRole('button', { name: '保存' }));
    const detail = within(await screen.findByRole('dialog', { name: '待办详情' }));
    expect((detail.getByRole('button', { name: '编辑待办' }) as HTMLButtonElement).disabled).toBe(
      true
    );
    expect((detail.getByRole('button', { name: '标记完成' }) as HTMLButtonElement).disabled).toBe(
      true
    );
    expect(client.getQueryData(draftKey)).toMatchObject({ title: '尚未发送的修改' });
  } finally {
    vi.unstubAllGlobals();
  }
});

it('does not restore a revoked mobile todo from a delayed save after a failed retry', async () => {
  try {
    const detail = await openMobileTodo();
    let finish!: () => void;
    api.command.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          finish = () => resolve({ todo: { ...mobileItem, revision: 2, completed: true } });
        })
    );
    fireEvent.click(detail.getByRole('button', { name: '标记完成' }));
    api.get
      .mockRejectedValueOnce(new ApiError(403, '授权已失效。'))
      .mockRejectedValueOnce(new ApiError(504, '重试超时'));
    await act(() => client.invalidateQueries({ queryKey: todoKey }));
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    await act(() => client.invalidateQueries({ queryKey: todoKey }));
    await act(async () => finish());
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(screen.queryByText(mobileItem.title)).toBeNull();
  } finally {
    vi.unstubAllGlobals();
  }
});

it('keeps mobile filters as drafts, respects read-only items and undoes against the saved revision', async () => {
  usePhoneViewport();
  try {
    const item = { id: 'writable', title: '确认场地', completed: false, revision: 7 };
    const saved = {
      ...item,
      completed: true,
      revision: 8,
      activity: [{ kind: 'completed', at: new Date().toISOString() }]
    };
    api.get.mockImplementation(async (path: string) =>
      path === '/api/v1/personal-todos'
        ? {
            todos: [item, { ...item, id: 'viewer', title: '共享待办', sharing: { canEdit: false } }]
          }
        : { sources: [], events: [], connections: [] }
    );
    api.command
      .mockResolvedValueOnce({ todo: saved })
      .mockResolvedValueOnce({ todo: { ...item, revision: 9 } });
    setup('/?homeView=todos', { compact: true });
    const disabled = await screen.findByRole('checkbox', { name: '共享待办' });
    expect((disabled as HTMLInputElement).disabled).toBe(true);
    const filters = screen.getByRole('button', { name: '筛选待办' });
    fireEvent.click(filters);
    const panel = await screen.findByRole('dialog', { name: '筛选待办' });
    fireEvent.change(within(panel).getByLabelText('搜索待办'), { target: { value: '共享' } });
    fireEvent.click(within(panel).getByRole('button', { name: '取消' }));
    expect(screen.getByText('确认场地')).toBeTruthy();
    fireEvent.click(screen.getByRole('checkbox', { name: '确认场地' }));
    const undo = await screen.findByRole('button', { name: '撤销' });
    fireEvent.click(screen.getByRole('button', { name: '今天' }));
    expect(screen.getByText('今天已完成 1 项')).toBeTruthy();
    expect(screen.queryByText('共享待办')).toBeNull();
    fireEvent.click(undo);
    await waitFor(() =>
      expect(api.command).toHaveBeenLastCalledWith('/api/v1/personal-todos/writable', {
        title: '确认场地',
        completed: false,
        expectedRevision: 8
      })
    );
  } finally {
    vi.unstubAllGlobals();
  }
});
