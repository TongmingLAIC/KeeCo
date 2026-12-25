import { ConfigProvider } from 'antd';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { MemoryRouter } from 'react-router-dom';
import { i18n } from '@keeco/shared/i18n';
import { HomeOverview } from './HomeOverview';
const api = vi.hoisted(() => ({
  get: vi.fn(),
  sessions: vi.fn(),
  pending: vi.fn()
}));
vi.mock('@keeco/shared/api', async (original) => ({
  ...(await original<typeof import('@keeco/shared/api')>()),
  apiGet: api.get
}));
vi.mock('@keeco/shared/api/client', async (original) => ({
  ...(await original<typeof import('@keeco/shared/api/client')>()),
  apiGet: api.get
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
  api.get.mockResolvedValue({ agents: [], originalApps: [] });
  api.pending.mockResolvedValue({ todos: [], failed: 0, truncated: false });
});
it('loads older pending session questions after an empty first page', async () => {
  api.pending.mockResolvedValueOnce({ todos: [], failed: 0, nextCursor: 'older' });
  api.pending.mockResolvedValueOnce({
    todos: [{ itemId: 'q', sessionId: 's', title: '较早的待答复', kind: 'question' }],
    failed: 0
  });
  setup();
  expect(screen.queryByText('暂时没有需要你处理的事项')).toBeNull();
  expect(await screen.findByRole('article', { name: '较早的待答复' })).toBeTruthy();
});
afterEach(() => {
  cleanup();
  client?.clear();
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
it('keeps pending conversations and the composer available for old home links', async () => {
  api.pending.mockResolvedValue({
    todos: [{ itemId: 'q', sessionId: 's', title: '待答复问题', kind: 'question' }],
    failed: 0
  });
  setup('/?homeView=todos', { compact: true });
  await screen.findByRole('article', { name: '待答复问题' });
  expect(screen.getAllByLabelText('原有输入框')).toHaveLength(1);
  expect(api.get.mock.calls.some(([path]) => /personal-todos|meeting-agenda/.test(path))).toBe(
    false
  );
});

it('does not request hidden home data while search or another device is selected', () => {
  setup('/', { compact: true, active: false });
  expect(api.get).not.toHaveBeenCalled();
  expect(api.pending).not.toHaveBeenCalled();
});

it('retries attention without losing the draft', async () => {
  api.pending
    .mockRejectedValueOnce(new Error('offline'))
    .mockResolvedValue({ todos: [], failed: 0 });
  setup();
  const warning = await screen.findByText('待处理事项加载失败');
  const draft = screen.getByRole('textbox', { name: '原有输入框' }) as HTMLTextAreaElement;
  fireEvent.change(draft, { target: { value: '待发送内容' } });
  fireEvent.click(within(warning.closest('[role="alert"]')!).getByRole('button', { name: '重试' }));
  await waitFor(() => expect(screen.queryByText('待处理事项加载失败')).toBeNull());
  expect(draft.value).toBe('待发送内容');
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

it('switches the overview to English without reloading', async () => {
  try {
    setup();
    await screen.findByText('暂时没有需要你处理的事项');
    await act(() => i18n.changeLanguage('en-US'));
    expect(screen.getByRole('heading', { name: 'Home' })).toBeTruthy();
    expect(screen.getByRole('heading', { name: 'Needs your attention' })).toBeTruthy();
  } finally {
    await act(() => i18n.changeLanguage('zh-CN'));
  }
});
