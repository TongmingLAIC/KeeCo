import { act, cleanup, fireEvent, screen, waitFor, within } from '@testing-library/react';
import { MemoryRouter, useLocation } from 'react-router-dom';
import { renderWithQueryClient } from '@keeco/shared/test/renderWithQueryClient';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { i18n } from '@keeco/shared/i18n';
import { MOBILE_FORM_QUERY } from '@keeco/shared/hooks/useMobileForm';
import { WorkspaceSearch } from './WorkspaceSearch';
import { tenantMenu } from '../workspace/menu/test/fixtures';
import { applicationCatalog } from '../../shared/applications/catalog';
const api = vi.hoisted(() => ({
  query: vi.fn(),
  detail: vi.fn(),
  remove: vi.fn(),
  get: vi.fn(),
  agents: vi.fn(),
  models: vi.fn(),
  providers: vi.fn(),
  installed: true,
  user: {
    id: 'owner',
    accountId: 'account',
    tenantId: 'personal',
    roles: [] as string[],
    unavailableFeatures: [] as string[],
    productSurface: 'application' as 'application' | 'web'
  }
}));
vi.mock('@keeco/shared/api', async (original) => ({
  ...(await original<typeof import('@keeco/shared/api')>()),
  apiCommand: api.query,
  selfMaasCatalogApi: { list: api.models },
  selfMaasProvidersApi: { list: api.providers }
}));
vi.mock('@keeco/plugins/agents/client/api/endpoints', () => ({
  agentCenterApi: { listSelfAgents: api.agents }
}));
vi.mock('../session/sessionApi', () => ({
  getSessionDetail: api.detail,
  deleteSession: api.remove
}));
vi.mock('@keeco/shared/api/client', async (original) => ({
  ...(await original<typeof import('@keeco/shared/api/client')>()),
  apiGet: api.get
}));
vi.mock('@keeco/shared/auth', () => ({
  useAuth: () => ({ user: api.user, status: 'authenticated' })
}));
vi.mock('../../shared/auth/useManagementScopes', () => ({
  useManagementScopes: () => ({
    scopes: [
      {
        tenantId: 'enterprise',
        roles: api.user.roles,
        menu: api.installed ? tenantMenu : undefined
      }
    ]
  })
}));
const first = {
  id: '01a12573-73a9-759e-8dfd-1510ea567fd3',
  kind: 'session',
  category: 'sessions',
  title: '发布计划',
  location: '产品发布',
  href: '/session/01a12573-73a9-759e-8dfd-1510ea567fd3',
  excerpt: '',
  updatedAt: '',
  matchedField: 'title'
};
const second = {
  ...first,
  id: '01a12573-73a9-759e-8dfd-1510ea567fd4',
  title: '发布复盘',
  href: '/session/01a12573-73a9-759e-8dfd-1510ea567fd4'
};
function Location() {
  const { pathname, search, state } = useLocation();
  return (
    <output aria-label="当前路径" data-return-to={state?.marketReturnTo?.pathname}>
      {pathname + search}
    </output>
  );
}
function phone() {
  vi.stubGlobal('matchMedia', (query: string) => ({
    matches: query === MOBILE_FORM_QUERY,
    media: query,
    addEventListener: vi.fn(),
    removeEventListener: vi.fn()
  }));
}
function show(props: Partial<Parameters<typeof WorkspaceSearch>[0]> = {}, entry = '/') {
  const close = vi.fn();
  const view = renderWithQueryClient(
    <MemoryRouter initialEntries={[entry]}>
      <WorkspaceSearch open signedIn onClose={close} onLogin={vi.fn()} {...props} />
      <Location />
    </MemoryRouter>
  );
  return { ...view, close };
}
const input = () => screen.getByRole('combobox', { name: '搜索工作空间内容' });
const results = () => within(screen.getByRole('listbox', { name: '搜索结果' }));
beforeEach(() => {
  api.query.mockResolvedValue({ items: [first, second], unavailable: [], hasMore: false });
  for (const list of [api.agents, api.models, api.providers]) list.mockResolvedValue({ data: [] });
  api.get.mockImplementation(async (path: string) => {
    if (path.endsWith('/packages')) return { packages: [] };
    if (path.endsWith('/installations')) return [];
    throw new Error(path);
  });
});
afterEach(() => {
  cleanup();
  api.user.roles = [];
  api.installed = true;
  api.user.accountId = 'account';
  api.user.unavailableFeatures = [];
  api.user.productSurface = 'application';
  vi.resetAllMocks();
  vi.unstubAllGlobals();
});
it.each([
  { productSurface: 'application', desktop: false, visible: false },
  { productSurface: 'web', desktop: false, visible: true },
  { productSurface: 'web', desktop: true, visible: false }
] as const)(
  'lists management search entries for $productSurface with desktop=$desktop only when allowed',
  ({ productSurface, desktop, visible }) => {
    if (desktop) vi.stubGlobal('keecoHost', { version: 1, getStatus: vi.fn(), onStatus: vi.fn() });
    api.user.roles = ['system_admin'];
    api.user.productSurface = productSurface;
    show();
    fireEvent.change(input(), { target: { value: '模型与供应商' } });
    expect(Boolean(results().queryByRole('option', { name: /模型与供应商/ }))).toBe(visible);
  }
);
it('removes management search entries once a scope no longer supplies its installed menu', () => {
  api.user.roles = ['system_admin'];
  api.user.productSurface = 'web';
  show();
  fireEvent.change(input(), { target: { value: '模型与供应商' } });
  expect(results().queryByRole('option', { name: /模型与供应商/ })).toBeTruthy();
  api.installed = false;
  fireEvent.change(input(), { target: { value: '模型与供应商 ' } });
  expect(results().queryByRole('option', { name: /模型与供应商/ })).toBeNull();
});
it('shows recent conversations with project context and opens the keyboard selection', async () => {
  const { close } = show();
  const recent = await results().findByRole('option', { name: /发布计划/ });
  expect(recent.querySelector('svg')).toBeNull();
  expect(api.query.mock.calls[0]?.[1]).toEqual({
    query: '',
    category: 'sessions',
    offset: 0,
    language: 'zh'
  });
  expect(results().getAllByText('产品发布')).toHaveLength(2);
  fireEvent.keyDown(input(), { key: 'ArrowDown' });
  fireEvent.keyDown(input(), { key: 'ArrowDown' });
  fireEvent.keyDown(input(), { key: 'ArrowDown' });
  expect(
    results()
      .getByRole('option', { name: /发布复盘/ })
      .getAttribute('aria-selected')
  ).toBe('true');
  fireEvent.keyDown(input(), { key: 'Enter' });
  expect(screen.getByLabelText('当前路径').textContent).toBe(second.href);
  expect(close).toHaveBeenCalledOnce();
});
it('ignores Enter during Chinese composition and supports direct result shortcuts', async () => {
  const { close } = show();
  fireEvent.click(screen.getByRole('tab', { name: '会话' }));
  await results().findByRole('option', { name: /发布计划/ });
  expect(screen.getByRole('tablist', { name: '搜索范围' })).toBeTruthy();
  expect(screen.queryByRole('button', { name: '搜索文件' })).toBeNull();
  fireEvent.keyDown(input(), { key: 'Enter', isComposing: true });
  expect(close).not.toHaveBeenCalled();
  fireEvent.keyDown(input(), { key: '2', ctrlKey: true });
  expect(screen.getByLabelText('当前路径').textContent).toBe(second.href);
});
it('uses the backend for the selected scope, appends pages and rejects stale responses', async () => {
  let resolveOld!: (value: unknown) => void;
  api.query.mockImplementation((_path, body) =>
    body.query === '旧'
      ? new Promise((resolve) => {
          resolveOld = resolve;
        })
      : Promise.resolve({
          items: body.offset ? [second] : [first],
          unavailable: [],
          hasMore: !body.offset
        })
  );
  show();
  fireEvent.click(screen.getByRole('tab', { name: '会话' }));
  await results().findByRole('option', { name: /发布计划/ });
  fireEvent.click(screen.getByRole('button', { name: '加载更多结果' }));
  await results().findByRole('option', { name: /发布复盘/ });
  expect(api.query.mock.calls.at(-1)?.[1].offset).toBe(20);
  fireEvent.change(input(), { target: { value: '旧' } });
  await waitFor(() => expect(resolveOld).toBeDefined());
  const oldSignal = api.query.mock.calls.at(-1)?.[2].signal as AbortSignal;
  fireEvent.change(input(), { target: { value: '新' } });
  await results().findByRole('option', { name: /发布计划/ });
  expect(oldSignal.aborted).toBe(true);
  expect(api.query.mock.calls.at(-1)?.[1].category).toBe('sessions');
  resolveOld({ items: [second], unavailable: [], hasMore: false });
  await waitFor(() => expect(results().queryByRole('option', { name: /发布复盘/ })).toBeNull());
});
it('keeps the dialog open when the existing draft navigation guard blocks a result', async () => {
  const guard = vi.fn(() => false);
  const { close } = show({ beforeNavigate: guard });
  fireEvent.click(await results().findByRole('option', { name: /发布计划/ }));
  expect(guard).toHaveBeenCalledOnce();
  expect(close).not.toHaveBeenCalled();
  expect(screen.getByLabelText('当前路径').textContent).toBe('/');
});
it('retries failed requests without presenting failure as an empty result', async () => {
  api.query.mockRejectedValueOnce(new Error('offline'));
  show();
  await screen.findByRole('alert');
  expect(screen.queryByText('暂无最近记录')).toBeNull();
  fireEvent.click(screen.getByRole('button', { name: '重试' }));
  await results().findByRole('option', { name: /发布计划/ });
});
it('switches search scope through category tabs and respects the search length limit', async () => {
  show();
  fireEvent.click(screen.getByRole('tab', { name: applicationCatalog.files.name }));
  await waitFor(() => expect(api.query.mock.calls.at(-1)?.[1].category).toBe('files'));
  expect(input().getAttribute('maxlength')).toBe('120');
  fireEvent.click(screen.getByRole('tab', { name: '知识库' }));
  await waitFor(() => expect(api.query.mock.calls.at(-1)?.[1].category).toBe('knowledge'));
  expect(document.activeElement).toBe(input());
});
it('updates scope tabs and unavailable category names when the interface language changes', async () => {
  api.query.mockResolvedValue({ items: [], unavailable: ['files'], hasMore: false });
  show();
  const warning = await screen.findByText(/部分内容暂时无法搜索/);
  expect(warning.textContent).toContain(applicationCatalog.files.name);
  expect(screen.getByRole('tab', { name: applicationCatalog.files.name })).toBeTruthy();

  try {
    await act(() => i18n.changeLanguage('en-US'));
    const translated = await screen.findByText(/Some content cannot be searched/);
    expect(translated.textContent).toContain('Files');
    expect(screen.getByRole('tab', { name: 'Files' })).toBeTruthy();
  } finally {
    await act(() => i18n.changeLanguage('zh-CN'));
  }
});
it('uses one global panel for quick actions and backend-supported categories', async () => {
  api.query.mockResolvedValue({
    items: [first],
    unavailable: [],
    hasMore: false,
    categories: ['sessions', 'files', 'projects']
  });
  show();
  await results().findByRole('option', { name: /发布计划/ });
  expect(screen.queryByRole('tab', { name: '知识库' })).toBeNull();
  expect(screen.getByRole('tab', { name: '项目' })).toBeTruthy();
  const calls = api.query.mock.calls.length;
  fireEvent.click(screen.getByRole('tab', { name: '操作' }));
  expect(results().queryByRole('option', { name: /发布计划/ })).toBeNull();
  fireEvent.keyDown(input(), { key: 'ArrowDown' });
  fireEvent.keyDown(input(), { key: 'Enter' });
  expect(screen.getByLabelText('当前路径').textContent).toBe('/projects');
  expect(api.query).toHaveBeenCalledTimes(calls);
});

it('keeps category navigation after the input and results and closes with Escape', async () => {
  const { close } = show();
  await results().findByRole('option', { name: /发布计划/ });
  const tabs = screen.getByRole('tablist', { name: '搜索范围' });
  expect(input().compareDocumentPosition(tabs) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  expect(
    screen.getByRole('listbox').compareDocumentPosition(tabs) & Node.DOCUMENT_POSITION_FOLLOWING
  ).toBeTruthy();
  fireEvent.keyDown(input(), { key: 'Escape' });
  expect(close).toHaveBeenCalledOnce();
});

it('preserves supported scopes while appending another page of results', async () => {
  api.query.mockImplementation(async (_url, body) => ({
    items: body.offset ? [second] : [first],
    unavailable: [],
    hasMore: !body.offset,
    categories: ['sessions']
  }));
  show();
  await results().findByRole('option', { name: /发布计划/ });
  fireEvent.click(screen.getByRole('tab', { name: '会话' }));
  fireEvent.click(await screen.findByRole('button', { name: '加载更多结果' }));
  await results().findByRole('option', { name: /发布复盘/ });
  expect(results().getByRole('option', { name: /发布计划/ })).toBeTruthy();
  expect(screen.queryByRole('tab', { name: '知识库' })).toBeNull();
  expect(screen.queryByRole('button', { name: '加载更多结果' })).toBeNull();
});

it('keeps local quick actions usable after remote search fails', async () => {
  api.query.mockRejectedValue(new Error('offline'));
  show();
  await screen.findByRole('alert');
  fireEvent.click(screen.getByRole('tab', { name: '操作' }));
  expect(screen.queryByRole('alert')).toBeNull();
  expect(results().getByRole('option', { name: '新会话' })).toBeTruthy();
});

it('opens the mobile session shortcut with no quick actions mixed into its results', async () => {
  phone();
  const { close } = show({ initialCategory: 'sessions' });
  await results().findByRole('option', { name: /发布计划/ });
  expect(screen.getByRole('tab', { name: '会话' }).getAttribute('aria-selected')).toBe('true');
  expect(results().queryByRole('option', { name: '新会话' })).toBeNull();
  fireEvent.click(screen.getByRole('button', { name: '返回' }));
  expect(close).toHaveBeenCalledOnce();
});

it('retries an unavailable mobile source without changing the scope', async () => {
  phone();
  api.query.mockResolvedValueOnce({ items: [], unavailable: ['sessions'], hasMore: false });
  show({ initialCategory: 'sessions' });
  fireEvent.click(await screen.findByRole('button', { name: '重试' }));
  await results().findByRole('option', { name: /发布计划/ });
  expect(api.query.mock.calls.at(-1)?.[1]).toEqual(api.query.mock.calls[0]?.[1]);
  expect(screen.queryByRole('button', { name: '重试' })).toBeNull();
});

it('narrows a phone preview to the full category with the same query and keyboard selection', async () => {
  phone();
  api.query.mockResolvedValue({
    items: [first, second, { ...second, id: 'third', title: '发布通知' }],
    unavailable: [],
    hasMore: false
  });
  show();
  fireEvent.change(input(), { target: { value: '发布' } });
  const sessions = await results().findByRole('group', { name: '会话' });
  expect(within(sessions).getAllByRole('option')).toHaveLength(2);
  fireEvent.click(within(sessions).getByRole('button', { name: '更多' }));
  await results().findByRole('option', { name: /发布通知/ });
  expect(api.query.mock.calls.at(-1)?.[1]).toMatchObject({
    category: 'sessions',
    query: '发布',
    offset: 0
  });
  fireEvent.keyDown(input(), { key: 'ArrowDown' });
  fireEvent.keyDown(input(), { key: 'Enter' });
  expect(screen.getByLabelText('当前路径').textContent).toBe(second.href);
});

it('uses the native host scopes and searches available capability entries without unsupported requests', async () => {
  phone();
  vi.stubGlobal('__keecoNativeBridge', { request: vi.fn() });
  api.user.unavailableFeatures = ['workflowCatalog'];
  api.query.mockResolvedValue({
    items: [first],
    unavailable: [],
    categories: ['sessions', 'projects', 'files'],
    hasMore: false
  });
  show();
  await results().findByRole('option', { name: /发布计划/ });
  expect(screen.getAllByRole('tab').map((item) => item.textContent)).toEqual([
    '全部',
    '会话',
    '项目',
    applicationCatalog.files.name,
    '能力'
  ]);
  fireEvent.click(screen.getByRole('tab', { name: '能力' }));
  expect(results().queryByRole('option', { name: /工作流/ })).toBeNull();
  fireEvent.change(input(), { target: { value: '技能' } });
  fireEvent.click(results().getByRole('option', { name: /技能/ }));
  expect(screen.getByLabelText('当前路径').textContent).toBe(applicationCatalog.skills.href);
  expect(api.query).toHaveBeenCalledOnce();
});

function nativeCatalog() {
  phone();
  vi.stubGlobal('__keecoNativeBridge', { request: vi.fn() });
  const revision = {
    packageId: first.id,
    packageKey: '@local/voice',
    name: '友声',
    digest: 'pinned',
    components: [
      { id: 'report', kind: 'agent-skill', name: '周报归档', summary: '整理录音' },
      { id: 'records', kind: 'mcp-server', name: '工作资料库' }
    ]
  };
  api.get.mockImplementation(async (path: string) => {
    if (path.endsWith('/packages')) return { packages: [revision] };
    if (path.endsWith('/installations'))
      return [
        { installation: { id: second.id, observedState: 'installed_disabled' }, revision },
        { installation: { id: 'old', observedState: 'tombstoned' }, revision }
      ];
    throw new Error(path);
  });
  api.agents.mockResolvedValue({
    data: [{ id: 'helper', name: '内置助手', description: '本机运行' }]
  });
  api.models.mockResolvedValue({
    data: [{ id: 'configured', displayName: 'My Model', providerName: 'Personal' }]
  });
  api.providers.mockResolvedValue({
    data: [{ id: 'service', name: 'Personal', apiKeyPreview: 'not-for-search' }]
  });
}

it('searches native catalog contents and opens the installed skill revision from the keyboard', async () => {
  nativeCatalog();
  api.query.mockResolvedValue({
    items: [first],
    categories: ['sessions', 'projects', 'files'],
    unavailable: [],
    hasMore: false
  });
  show({ initialCategory: 'capabilities' });
  expect(input().getAttribute('placeholder')).toBe('搜索能力');
  await screen.findByText('6 条');
  expect(screen.getByRole('tab', { name: '项目' })).toBeTruthy();
  expect(screen.getByRole('tab', { name: applicationCatalog.files.name })).toBeTruthy();
  expect(results().queryByRole('option', { name: /发布计划/ })).toBeNull();
  fireEvent.change(input(), { target: { value: '整理录音' } });
  expect(results().getByRole('option', { name: /周报归档/ }).textContent).toContain('已停用');
  fireEvent.keyDown(input(), { key: 'Enter' });
  const href = new URL(screen.getByLabelText('当前路径').textContent!, 'https://example.test');
  expect(href.pathname).toBe('/market/plugins');
  expect(Object.fromEntries(href.searchParams)).toEqual({
    plugin: '@local/voice',
    panel: 'skill',
    installation: second.id,
    digest: 'pinned',
    member: 'report'
  });
  expect(api.query).toHaveBeenCalledOnce();
  expect(api.query.mock.calls[0]?.[1]).toEqual({ category: 'sessions', query: '', limit: 1 });
  expect(api.get.mock.calls.map(([path]) => path).sort()).toEqual([
    '/api/v1/standard-plugins/installations',
    '/api/v1/standard-plugins/packages'
  ]);
});

it.each([
  [
    /工作资料库.*未连接/,
    '/market/plugins?plugin=%40local%2Fvoice&panel=mcp&installation=' +
      second.id +
      '&member=records&digest=pinned'
  ],
  [/^友声/, '/market/plugins?plugin=%40local%2Fvoice&digest=pinned'],
  [/内置助手/, '/market/agents?agent=helper'],
  [/My Model/, '/settings/models?tab=services&q=My+Model&model=configured'],
  [/^Personal/, '/settings/models?tab=services&q=Personal&provider=service']
] as const)('opens the matching capability target for %s', async (name, target) => {
  nativeCatalog();
  show({ initialCategory: 'capabilities' });
  fireEvent.click(await results().findByRole('option', { name }));
  expect(screen.getByLabelText('当前路径').textContent).toBe(target);
});

it.each([
  ['我的联系人', '/contacts', '/market'],
  ['我的待办', applicationCatalog.todos.href, '/market'],
  ['我的待办', applicationCatalog.todos.href, '/']
] as const)('preserves the catalog origin for %s at %s only from %s', async (name, path, entry) => {
  nativeCatalog();
  show({ initialCategory: 'capabilities' }, entry);
  fireEvent.change(input(), { target: { value: name } });
  fireEvent.click(await results().findByRole('option', { name: new RegExp(name) }));
  const target = screen.getByLabelText('当前路径');
  expect(target.textContent).toBe(path);
  expect(target.dataset.returnTo).toBe(entry === '/market' ? entry : undefined);
});

it('keeps working native results when a catalog fails and retries only that source', async () => {
  nativeCatalog();
  api.user.unavailableFeatures = ['agentCatalog', 'meetingAgenda'];
  api.get.mockRejectedValueOnce(new Error('offline'));
  show({ initialCategory: 'capabilities' });
  const retry = await screen.findByRole('button', { name: '重试' });
  expect(screen.queryByText('没有匹配结果')).toBeNull();
  expect(results().getByRole('option', { name: /My Model/ })).toBeTruthy();
  expect(api.agents).not.toHaveBeenCalled();
  fireEvent.click(retry);
  await results().findByRole('option', { name: /周报归档/ });
  expect(api.models).toHaveBeenCalledOnce();
  expect(screen.queryByRole('button', { name: '重试' })).toBeNull();
  fireEvent.change(input(), { target: { value: 'not-for-search' } });
  expect(screen.getByText('没有匹配结果')).toBeTruthy();
  fireEvent.click(screen.getByRole('button', { name: '清除搜索' }));
  fireEvent.click(screen.getByRole('button', { name: '浏览全部能力' }));
  expect(screen.getByLabelText('当前路径').textContent).toBe('/market');
});

it('merges matching capabilities into native all results without asking the host for unsupported categories', async () => {
  nativeCatalog();
  api.query.mockResolvedValue({
    items: [],
    categories: ['sessions', 'projects', 'files'],
    unavailable: [],
    hasMore: false
  });
  show();
  expect(api.get).not.toHaveBeenCalled();
  fireEvent.change(input(), { target: { value: '周报' } });
  const matched = await results().findByRole('group', { name: '能力' });
  fireEvent.click(within(matched).getByRole('button', { name: '更多' }));
  expect((input() as HTMLInputElement).value).toBe('周报');
  await results().findByRole('option', { name: /周报归档/ });
  expect(api.query.mock.calls.some(([, body]) => body.category === 'capabilities')).toBe(false);
});

it('drops search results when the account changes while the panel is open', async () => {
  nativeCatalog();
  const { rerender, close } = show({ initialCategory: 'capabilities' });
  await screen.findByText('6 条');
  api.user.accountId = 'next-account';
  api.agents.mockResolvedValue({ data: [] });
  api.models.mockRejectedValue(new Error('access changed'));
  api.providers.mockResolvedValue({ data: [] });
  api.get.mockRejectedValue(new Error('forbidden'));
  rerender(
    <MemoryRouter>
      <WorkspaceSearch
        open
        signedIn
        initialCategory="capabilities"
        onClose={close}
        onLogin={vi.fn()}
      />
      <Location />
    </MemoryRouter>
  );
  expect(results().queryAllByRole('option')).toHaveLength(0);
  await screen.findByRole('button', { name: '重试' });
  expect(results().queryAllByRole('option')).toHaveLength(0);
});

it('uses the authorized web search and opens a matching mobile catalog without taking an editor route', async () => {
  phone();
  api.query.mockResolvedValue({
    items: [
      {
        ...first,
        category: 'capabilities',
        kind: 'agent',
        title: '演示助手',
        href: '/market/agent?id=demo'
      }
    ],
    unavailable: [],
    hasMore: false
  });
  show({ initialCategory: 'capabilities' });
  fireEvent.click(await results().findByRole('option', { name: /演示助手/ }));
  expect(api.query.mock.calls[0]?.[1].category).toBe('capabilities');
  expect(api.get).not.toHaveBeenCalled();
  expect(screen.getByLabelText('当前路径').textContent).toBe(
    '/market/agents?q=' + encodeURIComponent('演示助手')
  );
});

it('opens a mobile file result’s containing folder without opening the file', async () => {
  phone();
  api.query.mockResolvedValue({
    items: [
      {
        ...first,
        category: 'files',
        kind: 'document',
        title: '发布清单.xlsx',
        href: '/files?folderId=launch&fileKind=document&fileId=sheet'
      }
    ],
    unavailable: [],
    hasMore: false
  });
  show();
  fireEvent.click(screen.getByRole('tab', { name: applicationCatalog.files.name }));
  fireEvent.click(await screen.findByRole('button', { name: /发布清单.xlsx 的更多操作/ }));
  fireEvent.click(await screen.findByRole('menuitem', { name: '打开文件夹' }));
  expect(screen.getByLabelText('当前路径').textContent).toBe('/files?folderId=launch');
});

it('continues the phone search history past nine rows without switching tabs', async () => {
  phone();
  const items = Array.from({ length: 20 }, (_, index) => ({
    ...first,
    id: 'row-' + index,
    title: '发布计划 ' + index,
    excerpt: '**简报** ' + index
  }));
  api.query.mockImplementation((_path, body) =>
    Promise.resolve({
      items: body.offset ? [second] : items,
      unavailable: [],
      hasMore: !body.offset
    })
  );
  let intersect!: () => void;
  vi.stubGlobal(
    'IntersectionObserver',
    class {
      constructor(private callback: IntersectionObserverCallback) {}
      observe(target: Element) {
        if (target.classList.contains('mobile-history-more')) {
          intersect = () =>
            this.callback(
              [{ isIntersecting: true } as IntersectionObserverEntry],
              this as unknown as IntersectionObserver
            );
        }
      }
      disconnect() {}
    }
  );
  show();
  await results().findByText('简报 19');
  expect(screen.queryByText('显示更多会话')).toBeNull();
  await waitFor(() => expect(intersect).toBeDefined());
  intersect();
  await results().findByText('发布复盘');
  expect(results().getByText('简报 19')).toBeTruthy();
  expect(api.query.mock.calls.at(-1)?.[1]).toMatchObject({ category: 'sessions', offset: 20 });
  expect(screen.getByRole('tab', { name: '全部' }).getAttribute('aria-selected')).toBe('true');
});

it('selects phone history without opening results and lets Escape restore global search', async () => {
  phone();
  const { close } = show();
  const row = await results().findByRole('option', { name: /发布计划/ });
  fireEvent(row, new MouseEvent('pointerdown', { bubbles: true, clientX: 100, clientY: 40 }));
  const checks = await screen.findAllByRole('checkbox');
  expect(screen.queryByRole('combobox')).toBeNull();
  expect(screen.queryByRole('tablist')).toBeNull();
  expect(screen.queryByText('新会话')).toBeNull();
  expect(checks[0]?.getAttribute('aria-checked')).toBe('true');
  fireEvent.click(checks[0]!);
  expect(checks[0]?.getAttribute('aria-checked')).toBe('true');
  fireEvent.keyDown(checks[1]!, { key: 'Enter' });
  expect(checks[1]?.getAttribute('aria-checked')).toBe('true');
  fireEvent.keyDown(checks[0]!, { ctrlKey: true, key: '1' });
  fireEvent.keyDown(checks[0]!, { key: 'Escape' });
  expect(input()).toBeTruthy();
  expect(screen.queryByRole('checkbox')).toBeNull();
  expect(close).not.toHaveBeenCalled();
  expect(screen.getByLabelText('当前路径').textContent).toBe('/');
});

it('selects across phone search pages and refreshes the same query after deletion', async () => {
  phone();
  api.query.mockImplementation((_path, { offset, query }) =>
    Promise.resolve({
      items: !query || api.remove.mock.calls.length ? [] : [offset ? second : first],
      unavailable: [],
      hasMore: !!query && !offset && !api.remove.mock.calls.length
    })
  );
  api.detail.mockImplementation(async (id) => ({ session: { id, revision: 3 }, role: 'owner' }));
  api.remove.mockResolvedValue({ lifecycle: 'tombstoned' });
  const { close } = show({ initialCategory: 'sessions' });
  fireEvent.change(input(), { target: { value: '发布' } });
  const row = await results().findByRole('option', { name: /发布计划/ });
  fireEvent(row, new MouseEvent('pointerdown', { bubbles: true, clientX: 100, clientY: 40 }));
  fireEvent.click(await screen.findByRole('button', { name: '全选' }));
  await screen.findByRole('button', { name: '清空选择' });
  expect(screen.getAllByRole('checkbox', { checked: true })).toHaveLength(2);
  fireEvent.click(screen.getByRole('button', { name: '删除' }));
  const confirm = await screen.findByRole('dialog', { name: /删除 2 个会话/ });
  fireEvent.click(within(confirm).getByRole('button', { name: '删除' }));
  await screen.findByText('没有匹配结果');
  expect(api.remove.mock.calls).toEqual([
    [first.id, 3],
    [second.id, 3]
  ]);
  expect(api.query.mock.calls.at(-1)?.[1]).toMatchObject({
    query: '发布',
    category: 'sessions',
    offset: 0
  });
  expect(close).not.toHaveBeenCalled();
});
