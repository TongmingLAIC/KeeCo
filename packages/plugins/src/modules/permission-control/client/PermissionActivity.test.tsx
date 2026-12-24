import { App as AntApp } from 'antd';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { MemoryRouter, useLocation } from 'react-router-dom';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import PermissionActivity, { type OperationFact } from './PermissionActivity';
import { PermissionRecordLink } from './PermissionRecordLink';

const { query, command } = vi.hoisted(() => ({ query: vi.fn(), command: vi.fn() }));
vi.mock('@keeco/shared/api/client', () => ({ apiQuery: query, apiCommand: command }));
vi.mock('@keeco/shared/auth', () => ({ useAuth: () => ({ user: { accountId: 'owner' } }) }));

const conversations = [
  { id: 'A', title: 'RuoYi目录权限验证' },
  { id: 'B', title: '验证项目读取授权' }
];
const access = {
  capabilities: [
    { id: 'browser.read', title: '浏览器 · 读取网页' },
    { id: 'project.files.glob', title: '按模式查找项目文件' },
    { id: 'browser.tabs', title: '浏览器 · 管理标签页' },
    { id: 'skill.read', title: '读取技能说明' }
  ],
  executorNames: { 'builtin:assistant': 'KeeCo 内置助手' },
  grants: [],
  taskDelegations: [
    {
      id: 'd1',
      capability: 'browser.read',
      scopeKind: 'operation',
      runId: 'run-1',
      sessionId: 'A',
      sourceCallId: 'call-1',
      status: 'running',
      revokedAt: '2026-11-24T02:00:00.000Z',
      expiresAt: null
    },
    {
      id: 'd2',
      capability: 'project.files.glob',
      scopeKind: 'operation',
      runId: 'run-1',
      sessionId: 'A',
      sourceCallId: 'call-2',
      status: 'running',
      revokedAt: null,
      expiresAt: null
    },
    {
      id: 'd3',
      capability: 'catalog.consult',
      scopeKind: 'consultation',
      runId: 'run-2',
      sessionId: 'B',
      sourceCallId: 'call-3',
      status: 'running',
      revokedAt: null,
      expiresAt: null
    },
    {
      id: 'd4',
      capability: 'connector.feishu-workspace.list-wiki-spaces',
      scopeKind: 'operation',
      runId: 'run-2',
      sessionId: 'B',
      sourceCallId: 'call-4',
      status: 'running',
      revokedAt: null,
      expiresAt: '2026-01-01T00:00:00.000Z'
    },
    {
      id: 'd5',
      capability: 'browser.tabs',
      scopeKind: 'operation',
      runId: 'run-2',
      sessionId: 'B',
      sourceCallId: 'call-5',
      status: 'running',
      revokedAt: null,
      expiresAt: null
    },
    {
      // Its task has ended, so the module will not match this authorization again.
      id: 'd6',
      capability: 'skill.read',
      scopeKind: 'operation',
      runId: 'run-3',
      sessionId: 'B',
      sourceCallId: 'call-6',
      status: 'succeeded',
      revokedAt: null,
      expiresAt: null
    },
    {
      // An earlier task of the same conversation held the same operation.
      id: 'd7',
      capability: 'project.files.glob',
      scopeKind: 'operation',
      runId: 'run-0',
      sessionId: 'A',
      sourceCallId: 'call-7',
      status: 'succeeded',
      revokedAt: null,
      expiresAt: null
    }
  ],
  taskConfirmations: [],
  records: [
    {
      id: 'u1',
      runId: 'run-3',
      callId: 'c3',
      capability: 'project.files.glob',
      executorKey: 'builtin:assistant',
      basis: 'task-full-access',
      createdAt: '2026-11-24T12:00:00.000Z'
    }
  ]
};
const decisions = [
  {
    id: 'j1',
    runId: 'run-1',
    sessionId: 'A',
    callId: 'c1',
    capability: 'browser.read',
    executorKey: 'builtin:assistant',
    mode: 'on_risk',
    rule: 'mode',
    decision: 'allow',
    createdAt: '2026-11-24T13:28:46.000Z'
  },
  {
    id: 'j2',
    runId: 'run-2',
    sessionId: 'B',
    callId: 'c2',
    capability: 'project.files.glob',
    executorKey: 'builtin:assistant',
    mode: 'on_risk',
    rule: 'delegation',
    decision: 'ask',
    createdAt: '2026-11-24T13:20:00.000Z'
  }
];
const calls: OperationFact[] = [
  {
    id: 'i1',
    runId: 'run-1',
    callId: 'tool:c1',
    at: '2026-11-24T13:28:46.000Z',
    action: '读取网页 · example.com',
    approval: null,
    reason: null,
    outcome: { status: 'succeeded', summary: 'ok' }
  },
  {
    id: 'i2',
    runId: 'run-9',
    callId: 'c9',
    at: '2026-11-24T13:30:00.000Z',
    action: '读取文件',
    approval: 'allowed',
    reason: 'operation-confirmation',
    outcome: { status: 'failed' }
  }
];

beforeEach(() => {
  query.mockReset();
  command.mockReset();
  command.mockResolvedValue({ ok: true });
  query.mockImplementation(
    async (path: string, options: { query?: Record<string, string> } = {}) => {
      if (path.endsWith('/permission-activity')) return access;
      const sessionId = options.query?.sessionId;
      return {
        rows: sessionId ? decisions.filter((row) => row.sessionId === sessionId) : decisions,
        nextCursor: null
      };
    }
  );
});
afterEach(cleanup);

type History = (
  sessionId: string,
  before: number | undefined,
  signal: AbortSignal
) => Promise<{
  rows: OperationFact[];
  before?: number;
}>;
type Entry = string | { pathname: string; search?: string; state?: unknown };
/** Shows where the page under test has navigated to. */
function Where() {
  const location = useLocation();
  return <output data-testid="where">{location.pathname + location.search}</output>;
}
function mount(
  url: Entry | Entry[],
  history: History = async () => ({ rows: [] }),
  source: { operationName?: (capability: string) => string | undefined } = {}
) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  render(
    <QueryClientProvider client={client}>
      <AntApp>
        <MemoryRouter initialEntries={[url].flat()}>
          <Where />
          <PermissionActivity
            sessions={async () => ({ sessions: conversations })}
            history={history}
            {...source}
          />
        </MemoryRouter>
      </AntApp>
    </QueryClientProvider>
  );
  return history;
}
const rowOf = (text: string | HTMLElement) =>
  (typeof text === 'string' ? screen.getByText(text) : text).closest(
    'tr, .keeco-list-row'
  ) as HTMLElement;

it('groups only active permissions under their conversation with explicit actions', async () => {
  mount('/permission-control');
  await screen.findByRole('heading', { name: '会话中的任务授权' });
  expect(
    screen.getByText('这些操作只在获准的任务运行期间可用，任务结束后授权自动失效。')
  ).toBeTruthy();

  const first = within(screen.getByRole('heading', { name: 'RuoYi目录权限验证' }).closest('li')!);
  const second = within(screen.getByRole('heading', { name: '验证项目读取授权' }).closest('li')!);
  expect(first.getAllByText('按模式查找项目文件')).toHaveLength(1);
  expect(first.getByRole('button', { name: '撤销授权：按模式查找项目文件' })).toBeTruthy();
  expect(
    first.getByRole('link', { name: '打开会话「RuoYi目录权限验证」' }).getAttribute('href')
  ).toBe('/session/A');
  expect(second.getByText('交给本次选定的能力处理')).toBeTruthy();
  expect(screen.queryByText('浏览器 · 读取网页')).toBeNull();
  expect(screen.queryByText('读取技能说明')).toBeNull();
  expect(screen.queryByText('插件操作')).toBeNull();
  expect(screen.queryByText('长期授权')).toBeNull();
  expect(screen.queryByRole('combobox', { name: '授权状态' })).toBeNull();
});

it('offers operation records when all task authorizations have lapsed', async () => {
  const resolveQuery = query.getMockImplementation()!;
  query.mockImplementation(async (path: string, options?: unknown) =>
    path.endsWith('/permission-activity')
      ? {
          ...access,
          taskDelegations: access.taskDelegations.map((grant) => ({
            ...grant,
            status: 'succeeded'
          }))
        }
      : resolveQuery(path, options)
  );
  mount('/permission-control');
  await screen.findByRole('heading', { name: '当前没有生效中的授权' });
  expect(screen.queryByText('RuoYi目录权限验证')).toBeNull();
  fireEvent.click(screen.getByRole('button', { name: '查看记录' }));
  await screen.findByRole('columnheader', { name: '会话' });
  expect(screen.getByRole('tab', { name: '记录', selected: true })).toBe(document.activeElement);
  expect(await screen.findByText('浏览器 · 读取网页')).toBeTruthy();
});

it('names the format of a PDF document task grant instead of dropping it', async () => {
  const resolveQuery = query.getMockImplementation()!;
  query.mockImplementation(async (path: string, options?: unknown) =>
    path.endsWith('/permission-activity')
      ? {
          ...access,
          taskConfirmations: [
            {
              id: 'pdf-grant',
              title: '季度报告.pdf',
              format: 'pdf',
              expiresAt: '2999-01-01T00:00:00.000Z',
              revokedAt: null
            }
          ]
        }
      : resolveQuery(path, options)
  );
  mount('/permission-control');
  await screen.findByRole('heading', { name: '文档任务授权' });
  expect(screen.getByText('PDF')).toBeTruthy();
});

it('releases one held operation only after the reader confirms it', async () => {
  const resolveQuery = query.getMockImplementation()!;
  command.mockImplementationOnce(async () => {
    query.mockImplementation(async (path: string, options?: unknown) =>
      path.endsWith('/permission-activity')
        ? {
            ...access,
            taskDelegations: access.taskDelegations.map((grant) =>
              grant.id === 'd2' ? { ...grant, revokedAt: '2026-11-24T14:00:00.000Z' } : grant
            )
          }
        : resolveQuery(path, options)
    );
    return { ok: true };
  });
  mount('/permission-control');
  fireEvent.click(await screen.findByRole('button', { name: '撤销授权：按模式查找项目文件' }));
  await screen.findByText('撤销「按模式查找项目文件」的授权？');
  expect(command).not.toHaveBeenCalled();
  fireEvent.click(screen.getByRole('button', { name: '撤销授权' }));
  await waitFor(() =>
    expect(command).toHaveBeenCalledWith('/api/v1/account/task-delegations/d2/revoke', {
      sourceCallId: 'call-2'
    })
  );
  // The same operation held by an earlier, ended task of that conversation is left alone.
  await waitFor(() => expect(command).toHaveBeenCalledTimes(1));
  await waitFor(() =>
    expect(screen.queryByRole('heading', { name: 'RuoYi目录权限验证' })).toBeNull()
  );
});

it('releases every active operation of a conversation with one confirmation', async () => {
  mount('/permission-control');
  fireEvent.click(await screen.findByRole('button', { name: '撤销全部授权：验证项目读取授权' }));
  expect(screen.queryByRole('button', { name: '撤销全部授权：RuoYi目录权限验证' })).toBeNull();
  const dialog = await screen.findByText('撤销「验证项目读取授权」的全部授权？');
  expect(command).not.toHaveBeenCalled();
  // The lapsed operation is listed in the dialog nowhere.
  expect(dialog.closest('.ant-modal')?.textContent).not.toContain('插件操作');
  fireEvent.click(screen.getByRole('button', { name: '撤销全部' }));
  await waitFor(() => expect(command).toHaveBeenCalledTimes(2));
  expect(command).toHaveBeenCalledWith('/api/v1/account/task-delegations/d3/revoke', {
    sourceCallId: 'call-3'
  });
  expect(command).toHaveBeenCalledWith('/api/v1/account/task-delegations/d5/revoke', {
    sourceCallId: 'call-5'
  });
});

it('lists decisions across every conversation with usage records as their own rows', async () => {
  mount('/permission-control?tab=records');
  await screen.findByRole('columnheader', { name: '会话' });
  expect(screen.queryByRole('columnheader', { name: '结果' })).toBeNull();
  const rows = screen.getAllByRole('row').slice(1);
  expect(rows).toHaveLength(3);
  const cells = (row: HTMLElement) =>
    within(row)
      .getAllByRole('cell')
      .map((cell) => cell.textContent);
  expect(cells(rows[0])).toEqual([
    '2026-11-24 21:28:46',
    '浏览器 · 读取网页',
    '会话权限级别自动审查',
    '自动放行',
    'RuoYi目录权限验证'
  ]);
  expect(cells(rows[1])).toEqual([
    '2026-11-24 21:20:00',
    '按模式查找项目文件',
    '需要补充授权',
    '要求确认',
    '验证项目读取授权'
  ]);
  // A call that ran under the task's full access and left no decision names that grant instead.
  expect(cells(rows[2])).toEqual([
    '2026-11-24 20:00:00',
    '按模式查找项目文件',
    '任务的完全访问授权',
    '自动放行',
    '—'
  ]);
  expect(
    within(rows[0]).getByRole('link', { name: 'RuoYi目录权限验证' }).getAttribute('href')
  ).toBe('/session/A');
  // The reader's single assistant repeats on no row.
  expect(screen.queryByText('KeeCo 内置助手')).toBeNull();
  fireEvent.click(within(rows[0]).getByRole('button', { name: '浏览器 · 读取网页' }));
  const detail = await screen.findByRole('dialog', { name: '授权决策详情' });
  expect(within(detail).getByText('KeeCo 内置助手')).toBeTruthy();
  fireEvent.click(within(detail).getByRole('button', { name: '返回记录' }));
  expect(screen.queryByRole('dialog')).toBeNull();
});

it('shows one conversation with each call, the human decision and its result', async () => {
  const history = vi.fn(async (sessionId: string) => ({
    rows: sessionId === 'A' ? calls : [],
    before: undefined
  }));
  mount('/permission-control?session=A', history);
  await screen.findByRole('columnheader', { name: '结果' });
  expect(history).toHaveBeenCalledWith('A', undefined, expect.any(AbortSignal));
  expect(screen.queryByRole('columnheader', { name: '会话' })).toBeNull();

  const approved = rowOf('读取文件');
  expect(within(approved).getByText('操作确认')).toBeTruthy();
  expect(within(approved).getByText('已允许')).toBeTruthy();
  expect(within(approved).getByText('调用失败')).toBeTruthy();

  // The call keeps its own label and gains the result beside the recorded decision.
  const merged = rowOf('读取网页 · example.com');
  expect(within(merged).getByText('自动审查')).toBeTruthy();
  expect(within(merged).getByText('自动放行')).toBeTruthy();
  expect(within(merged).getByText('调用成功')).toBeTruthy();
  expect(within(merged).getByText('ok')).toBeTruthy();
});

it('names a capability the account snapshot leaves out by the host, after the snapshot', async () => {
  // Application capabilities are managed by their application and absent from the snapshot.
  query.mockImplementation(async (path: string) => {
    if (path.endsWith('/permission-activity'))
      return {
        ...access,
        records: [
          {
            ...access.records[0],
            id: 'u9',
            capability: 'project.files.read',
            basis: 'application-declaration'
          }
        ]
      };
    return { rows: [decisions[0]], nextCursor: null };
  });
  mount('/permission-control?tab=records', undefined, {
    operationName: (capability) =>
      capability === 'project.files.read'
        ? '读取项目文件'
        : capability === 'browser.read'
          ? '另一个名字'
          : undefined
  });
  await screen.findByRole('columnheader', { name: '会话' });
  const rows = screen.getAllByRole('row').slice(1);
  expect(within(rows[0]).getByText('浏览器 · 读取网页')).toBeTruthy();
  expect(within(rows[1]).getByText('读取项目文件')).toBeTruthy();
  expect(within(rows[1]).getByText('插件声明')).toBeTruthy();
});

it('shows one row for a call that was asked about and later allowed', async () => {
  const asked = decisions[1];
  const allowed = {
    ...asked,
    id: 'j3',
    rule: 'review',
    decision: 'allow',
    createdAt: '2026-11-24T13:28:34.000Z'
  };
  query.mockImplementation(async (path: string) =>
    path.endsWith('/permission-activity')
      ? { ...access, records: [] }
      : { rows: [allowed, asked, decisions[0]], nextCursor: null }
  );
  const cells = (row: HTMLElement) =>
    within(row)
      .getAllByRole('cell')
      .map((cell) => cell.textContent);
  const view = vi.fn<History>(async () => ({ rows: [] }));
  mount('/permission-control?tab=records', view);
  await screen.findByRole('columnheader', { name: '会话' });
  const rows = screen.getAllByRole('row').slice(1);
  expect(rows).toHaveLength(2);
  // Dated by the first check, explained by the last one, with every step kept.
  expect(cells(rows[1])).toEqual([
    '2026-11-24 21:20:00',
    '按模式查找项目文件',
    '风险审查自动审查',
    '要求确认 → 自动放行',
    '验证项目读取授权'
  ]);

  // With the conversation at hand, what the human decided is the decision.
  const approved: OperationFact = {
    id: 'i3',
    runId: 'run-2',
    callId: 'c2',
    at: '2026-11-24T13:28:34.000Z',
    action: '委派任务',
    approval: 'allowed',
    reason: 'delegation-required',
    outcome: { status: 'succeeded' }
  };
  query.mockImplementation(async (path: string) =>
    path.endsWith('/permission-activity')
      ? { ...access, records: [] }
      : { rows: [allowed, asked], nextCursor: null }
  );
  view.mockImplementation(async () => ({ rows: [approved], before: undefined }));
  cleanup();
  mount('/permission-control?session=B', view);
  await screen.findByRole('columnheader', { name: '结果' });
  expect(screen.getAllByRole('row').slice(1)).toHaveLength(1);
  const merged = rowOf('委派任务');
  expect(within(merged).getByText('已允许')).toBeTruthy();
  expect(within(merged).getByText('风险审查')).toBeTruthy();
  expect(within(merged).getByText('调用成功')).toBeTruthy();
});

it('returns to the conversation it was opened from', async () => {
  mount({
    pathname: '/permission-control',
    search: '?session=A',
    state: { marketReturnTo: { pathname: '/session/A', search: '', state: null } }
  });
  await screen.findByRole('columnheader', { name: '结果' });
  fireEvent.click(screen.getByRole('button', { name: '返回会话' }));
  await waitFor(() => expect(screen.getByTestId('where').textContent).toBe('/session/A'));
});

it('returns to the previous page, or to the catalog listing the plugin when opened directly', async () => {
  mount(['/market/plugins', '/permission-control']);
  await screen.findByRole('heading', { name: '会话中的任务授权' });
  fireEvent.click(screen.getByRole('button', { name: '返回' }));
  await waitFor(() => expect(screen.getByTestId('where').textContent).toBe('/market/plugins'));
  cleanup();

  mount('/permission-control');
  await screen.findByRole('heading', { name: '会话中的任务授权' });
  fireEvent.click(screen.getByRole('button', { name: '返回' }));
  await waitFor(() => expect(screen.getByTestId('where').textContent).toBe('/market/plugins'));
});

it('carries the page it left into the authorization page, and still opens it without a router', () => {
  function WhereState() {
    const location = useLocation();
    return (
      <output data-testid="where">
        {location.pathname + '|' + JSON.stringify(location.state)}
      </output>
    );
  }
  const routed = render(
    <MemoryRouter initialEntries={['/session/A']}>
      <PermissionRecordLink sessionId="A" />
      <WhereState />
    </MemoryRouter>
  );
  const link = screen.getByRole('link', { name: '查看授权记录' });
  expect(link.getAttribute('href')).toBe('/permission-control?session=A');
  fireEvent.click(link);
  expect(screen.getByTestId('where').textContent).toBe(
    '/permission-control|{"marketReturnTo":{"pathname":"/session/A","search":"","state":null}}'
  );
  routed.unmount();

  // Without a router the link still opens the page; only the way back is lost.
  render(<PermissionRecordLink />);
  expect(screen.getByRole('link', { name: '查看授权记录' }).getAttribute('href')).toBe(
    '/permission-control'
  );
});

it('keeps the way back on the title row, outside the heading', async () => {
  mount('/permission-control');
  const title = await screen.findByRole('heading', { level: 1, name: '权限许可' });
  const back = screen.getByRole('button', { name: '返回' });
  const row = title.closest('.keeco-page-header-heading');
  expect(row?.contains(back)).toBe(true);
  expect(title.contains(back)).toBe(false);
});

it('returns to the plugin detail it was opened from', async () => {
  mount({
    pathname: '/permission-control',
    state: { marketReturnTo: { pathname: '/market/plugins', search: '?plugin=x', state: null } }
  });
  await screen.findByRole('heading', { name: '会话中的任务授权' });
  fireEvent.click(screen.getByRole('button', { name: '返回目录' }));
  await waitFor(() =>
    expect(screen.getByTestId('where').textContent).toBe('/market/plugins?plugin=x')
  );
});
