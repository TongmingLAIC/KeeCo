import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { MemoryRouter, useLocation } from 'react-router-dom';
import { afterEach, expect, it, vi } from 'vitest';
import type { ProjectView } from '@keeco/contracts';
import { MobileSessionSwitcher as View } from './MobileSessionSwitcher';
import { withNavigationHost } from '../../../../../../../src/client/app/plugins/SessionNavigationHost';
const MobileSessionSwitcher = withNavigationHost(View);
import {
  SharedSessionLayout,
  type SessionLayoutContext
} from '../../../../../../../src/client/app/session/SessionLayoutContext';
import type { SessionSummary } from '../../../../../../../src/client/app/session/types';

const source = vi.hoisted(() => ({ search: vi.fn(), read: vi.fn(), waiting: vi.fn() }));
vi.mock('@keeco/shared/auth', () => ({
  useAuth: () => ({ user: { id: 'member', tenantId: 'team', accountId: 'owner' } })
}));
vi.mock('@keeco/shared/api', async (original) => ({
  ...(await original<typeof import('@keeco/shared/api')>()),
  apiCommand: source.search
}));
vi.mock('../session/projectSessionQueries', () => ({
  readProjectSessionPage: source.read
}));
vi.mock(
  '../../../../../../../src/client/app/session/SessionActivityIndicator',
  async (original) => ({
    ...(await original<
      typeof import('../../../../../../../src/client/app/session/SessionActivityIndicator')
    >()),
    useWaitingSessions: source.waiting
  })
);

const common = { createdAt: '2026-12-01', updatedAt: '2026-12-02', revision: 1 };
function project(id: string, name: string, sessionCount: number): ProjectView {
  return { ...common, id, name, sessionCount, description: '', lifecycle: 'active' };
}
function session(id: string, title: string, projectId: string | null): SessionSummary {
  return { ...common, id, title, projectId, mainRunId: null, lifecycle: 'open' };
}
function Location() {
  const { pathname, search, state } = useLocation();
  return (
    <output
      aria-label="地址"
      data-origin={state?.sessionReturnTo}
      data-resolve-project={state?.mobileSwitchSession}
    >
      {pathname + search}
    </output>
  );
}
function show(
  projects: ProjectView[],
  sessions: SessionSummary[],
  path = '/files',
  activeSession?: SessionSummary
) {
  const beforeNavigate = vi.fn(() => true);
  const toggleHistory = vi.fn();
  const history: SessionLayoutContext = {
    historyOpen: true,
    historyPanelId: 'panel',
    refreshHistory: vi.fn(),
    toggleHistory,
    beforeNavigate,
    recentHistory: {
      sessions,
      loading: false,
      home: {
        hasMore: false,
        retry: vi.fn(),
        catalog: {
          projects,
          available: true,
          loading: false,
          error: '',
          revision: 1,
          localFoldersAvailable: false,
          unavailableReason: undefined,
          retry: vi.fn()
        }
      }
    }
  };
  render(
    <MemoryRouter initialEntries={[path]}>
      <QueryClientProvider client={new QueryClient()}>
        <SharedSessionLayout value={history}>
          <MobileSessionSwitcher
            activeSession={activeSession}
            previous={{
              href: '/session/last',
              title: '整理周报',
              subtitle: '协作',
              state: { sessionReturnTo: '/projects' }
            }}
            footer={<a href="/">主页</a>}
          />
          <Location />
        </SharedSessionLayout>
      </QueryClientProvider>
    </MemoryRouter>
  );
  return { beforeNavigate, toggleHistory, location: screen.getByLabelText('地址') };
}

afterEach(() => {
  cleanup();
  vi.resetAllMocks();
});

it('separates expansion, project spaces and direct conversation links while protecting drafts', () => {
  const { location, beforeNavigate } = show(
    [project('a', '用户研究', 1)],
    [session('one', '访谈反馈', 'a'), session('two', '临时问题', null)]
  );
  const disclosure = screen.getByRole('button', { name: '用户研究' });
  fireEvent.click(disclosure);
  expect(screen.queryByText('访谈反馈')).toBeNull();
  expect(beforeNavigate).not.toHaveBeenCalled();
  beforeNavigate.mockReturnValueOnce(false);
  fireEvent.click(screen.getByRole('link', { name: /打开项目.*用户研究/ }));
  expect(location.textContent).toBe('/files');
  fireEvent.click(disclosure);
  fireEvent.click(screen.getByText('访谈反馈'));
  expect(location.textContent).toBe('/session/one');
  expect(location.dataset.origin).toBe('/projects?project=a');
  expect(screen.getByRole('link', { current: 'page' }).textContent).toBe('访谈反馈');
  fireEvent.click(screen.getByRole('button', { name: '未归入项目' }));
  fireEvent.click(screen.getByText('临时问题'));
  expect(location.textContent).toBe('/session/two');
  expect(location.dataset.origin).toBe('/');
  fireEvent.click(screen.getByRole('link', { name: /打开项目.*用户研究/ }));
  expect(location.textContent).toBe('/projects?project=a');
  expect(source.read).not.toHaveBeenCalled();
});

it('keeps a current conversation in place and switches back with its original return path', () => {
  const { location, beforeNavigate, toggleHistory } = show(
    [],
    [
      { ...session('now', '新的会话', null), inputPreview: '**准备演示**' },
      { ...session('pending', '发送邀请', null), liveRun: { runId: 'run', status: 'waiting' } }
    ],
    '/session/now'
  );
  expect(screen.getByRole('link', { name: /发送邀请.*等你确认/ })).toBeTruthy();
  fireEvent.click(screen.getByText('准备演示'));
  expect(toggleHistory).toHaveBeenCalledOnce();
  expect(beforeNavigate).not.toHaveBeenCalled();
  const back = screen.getByRole('link', { name: /整理周报.*切回/ });
  beforeNavigate.mockReturnValueOnce(false);
  fireEvent.click(back);
  expect(location.textContent).toBe('/session/now');
  fireEvent.click(back);
  expect(location.textContent).toBe('/session/last');
  expect(location.dataset.origin).toBe('/projects');
  fireEvent.click(screen.getByRole('button', { name: '收起导航' }));
  expect(toggleHistory).toHaveBeenCalledTimes(2);
});

it('drops stale confirmation hints once the roster has loaded', () => {
  source.waiting.mockReturnValue([]);
  show(
    [],
    [{ ...session('done', '发送邀请', null), liveRun: { runId: 'run', status: 'waiting' } }]
  );
  expect(screen.getByRole('link', { name: '发送邀请' })).toBeTruthy();
  expect(screen.queryByText('等你确认')).toBeNull();
});

it('loads older project pages on expansion, scopes members by host grouping and keeps the real project origin', async () => {
  const cursor = { id: 'first', updatedAt: '2026-12-02' };
  const first = session('first', '年中访谈', 'c');
  source.read
    .mockResolvedValueOnce({
      ok: true,
      sessions: [first, session('hidden', '无关会话', 'a')],
      nextCursor: cursor
    })
    .mockResolvedValueOnce({ ok: true, sessions: [first, session('last', '季度计划', 'd')] });
  const { location } = show(
    [
      project('a', '项目一', 0),
      project('b', '项目二', 0),
      project('c', '归并项目', 1),
      { ...project('d', '另一工作目录', 1), navigationGroupId: 'c' }
    ],
    []
  );
  expect(source.read).not.toHaveBeenCalled();
  const toggle = screen.getByRole('button', { name: '归并项目' });
  expect(within(toggle).getByText('2')).toBeTruthy();
  fireEvent.click(toggle);
  await screen.findByText('年中访谈');
  expect(screen.queryByText('无关会话')).toBeNull();
  fireEvent.click(screen.getByRole('button', { name: '显示更多会话' }));
  fireEvent.click(await screen.findByText('季度计划'));
  expect(source.read).toHaveBeenCalledWith({ projectIds: ['c', 'd'], before: cursor });
  expect(location.dataset.origin).toBe('/projects?project=d');
});

it('opens an older project and shows its current session first without duplicating later pages', async () => {
  const active = session('old', '早期访谈', 'c');
  source.read
    .mockResolvedValueOnce({
      ok: true,
      sessions: [session('latest', '本月访谈', 'c')],
      nextCursor: { id: 'latest', updatedAt: '2026-12-02' }
    })
    .mockResolvedValueOnce({ ok: true, sessions: [active] });
  show(
    [project('a', '甲', 1), project('b', '乙', 1), project('c', '丙', 2)],
    [session('a', '甲会话', 'a'), session('b', '乙会话', 'b')],
    '/session/old',
    active
  );
  const current = await screen.findByRole('link', { name: '早期访谈', current: 'page' });
  const latest = await screen.findByText('本月访谈');
  expect(current.compareDocumentPosition(latest) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  fireEvent.click(screen.getByRole('button', { name: '显示更多会话' }));
  await waitFor(() => expect(screen.queryByText('显示更多会话')).toBeNull());
  expect(screen.getAllByText('早期访谈')).toHaveLength(1);
});

it('removes cached project rows when access is revoked while paging', async () => {
  source.read
    .mockResolvedValueOnce({
      ok: true,
      sessions: [session('old', '项目材料', 'a')],
      nextCursor: { id: 'old', updatedAt: '2026-12-02' }
    })
    .mockRejectedValueOnce(Object.assign(new Error('denied'), { status: 403 }));
  show([project('a', '发布', 2)], [], '/session/earlier', session('earlier', '旧项目摘要', 'a'));
  await screen.findByText('项目材料');
  expect(screen.getByText('旧项目摘要')).toBeTruthy();
  fireEvent.click(screen.getByRole('button', { name: '显示更多会话' }));
  await screen.findByRole('button', { name: '重试' });
  expect(screen.queryByText('项目材料')).toBeNull();
  expect(screen.queryByText('旧项目摘要')).toBeNull();
});

it('searches the whole session directory, keeps project matches on failure and restores browsing with Escape', async () => {
  source.search.mockRejectedValueOnce(new Error('offline')).mockResolvedValueOnce({
    items: [{ id: 'old', title: '访谈准备', category: 'sessions' }],
    hasMore: false,
    unavailable: []
  });
  show([project('research', '访谈项目', 0)], [session('new', '每天安排', null)]);
  const input = screen.getByRole('searchbox', { name: '搜索项目或会话' });
  fireEvent.change(input, { target: { value: '访谈' } });
  expect(screen.getByRole('link', { name: '访谈项目' }).getAttribute('href')).toBe(
    '/projects?project=research'
  );
  fireEvent.click(await screen.findByRole('button', { name: '重试' }));
  expect((await screen.findByRole('link', { name: '访谈准备' })).getAttribute('href')).toBe(
    '/session/old'
  );
  expect(source.search).toHaveBeenCalledWith(
    '/api/v1/search/query',
    expect.objectContaining({ query: '访谈', category: 'sessions' }),
    expect.anything()
  );
  fireEvent.keyDown(input, { key: 'Escape' });
  expect(screen.getByRole('button', { name: '访谈项目' })).toBeTruthy();
  expect(screen.queryByText('访谈准备')).toBeNull();
});

it('shows where a search hit matched or its content excerpt instead of only the title', async () => {
  source.search.mockResolvedValue({
    items: [
      {
        id: 'by-title',
        title: '访谈准备',
        category: 'sessions',
        location: '用户研究',
        excerpt: ''
      },
      {
        id: 'by-content',
        title: '季度回顾',
        category: 'sessions',
        location: '年度计划',
        excerpt: '讨论了**预算**调整'
      }
    ],
    hasMore: false,
    unavailable: []
  });
  show([], [session('new', '今天的记录', null)]);
  fireEvent.change(screen.getByRole('searchbox'), { target: { value: '访谈' } });
  const located = await screen.findByRole('link', { name: /访谈准备/ });
  expect(within(located).getByText('用户研究')).toBeTruthy();
  const excerpted = screen.getByRole('link', { name: /季度回顾/ });
  expect(within(excerpted).getByText('讨论了预算调整')).toBeTruthy();
  expect(within(excerpted).getByTitle('年度计划')).toBeTruthy();
});

it('defers the return path of a search result outside recent history until session details load', async () => {
  source.search.mockResolvedValue({
    items: [{ id: 'old', title: '年初访谈', category: 'sessions' }],
    hasMore: false,
    unavailable: []
  });
  const { location } = show([], [session('new', '今天的记录', null)]);
  fireEvent.change(screen.getByRole('searchbox'), { target: { value: '访谈' } });
  fireEvent.click(await screen.findByRole('link', { name: '年初访谈' }));
  expect(location.textContent).toBe('/session/old');
  expect(location.dataset.origin).toBeUndefined();
  expect(location.dataset.resolveProject).toBe('true');
});
