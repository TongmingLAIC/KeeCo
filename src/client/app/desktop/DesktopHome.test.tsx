import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { Link, MemoryRouter, Route, Routes, useLocation } from 'react-router-dom';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { ComponentProps } from 'react';
import type { BuiltinOffer } from '../pages/pluginLibraryPresentation';
import type SessionComposerAdapter from '../session/SessionComposerAdapter';
import type { SessionLayoutContext } from '../session/SessionLayoutContext';
import type { SessionPluginMention } from '../plugins/catalog/useSessionPlugins';
import DesktopHome from './DesktopHome';
import { homeRecentScope, recordHomeUsage } from '../../shared/systemAppearance/homeRecentUsage';

// The shell delegates all editing and submission to the real session adapter.
// Its upload, capability, approval and send contracts are exercised in
// SessionComposerAdapter.test.tsx; browser acceptance covers this composition.
const mocks = vi.hoisted(() => ({
  adapter: vi.fn(),
  overview: vi.fn(),
  view: vi.fn(),
  whiteboardGet: vi.fn(),
  whiteboardCreate: vi.fn(),
  preparePrompt: vi.fn(),
  addFiles: vi.fn(),
  startFresh: vi.fn(() => true),
  session: { submitting: false, pendingFirstMessage: undefined as string | undefined },
  value: '',
  ready: true,
  attachmentNames: [] as string[],
  pluginMentions: [] as SessionPluginMention[],
  catalogOffers: [] as BuiltinOffer[],
  installedPlugins: [] as {
    packageKey: string;
    name: string;
    selectable: boolean;
    selection: { installationId: string };
  }[],
  agents: [] as { id: string; name: string; description: string; tags: string[] }[],
  recent: vi.fn(),
  login: vi.fn(),
  guest: false,
  searchClose: false,
  compact: false,
  unavailableFeatures: [] as string[],
  sessionLayout: undefined as
    | (Pick<SessionLayoutContext, 'toggleHistory' | 'historyOpen'> & Partial<SessionLayoutContext>)
    | undefined
}));
vi.mock('@keeco/shared/api/client', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@keeco/shared/api/client')>()),
  apiGet: mocks.whiteboardGet,
  apiCommand: mocks.whiteboardCreate
}));
vi.mock('../../../../packages/plugins/src/modules/whiteboard/client/Editor', () => ({
  default: (props: import('@keeco/plugins/whiteboard/client').WhiteboardEditorProps) => (
    <button
      onClick={() => props.onAsk('', [new File(['drawing'], '草图.png', { type: 'image/png' })])}
    >
      添加测试草图
    </button>
  )
}));
vi.mock('../session/SessionComposerAdapter', () => ({
  default: (props: ComponentProps<typeof SessionComposerAdapter>) => {
    mocks.adapter(props);
    return props.renderSurface!({
      composer: <div aria-label="共享会话输入区" />,
      pluginMentions: { options: mocks.pluginMentions, loading: false },
      value: mocks.value,
      ready: mocks.ready,
      attachmentNames: mocks.attachmentNames,
      preparePrompt: mocks.preparePrompt,
      addFiles: mocks.addFiles,
      startFresh: mocks.startFresh
    });
  }
}));
vi.mock('./HomeOverview', () => ({
  HomeOverview: (props: {
    composer?: import('react').ReactNode;
    compact?: boolean;
    active?: boolean;
  }) => {
    mocks.overview(props);
    return (
      <section aria-label="首页任务与日程">
        {!props.compact && <h1>首页</h1>}
        {props.composer && <div className="workspace-home-composer">{props.composer}</div>}
      </section>
    );
  }
}));
vi.mock('./MobileHomeDevices', () => ({ MobileHomeDevices: () => <button>本机</button> }));
vi.mock('./TodoHomeSection', () => ({
  TodoHomeSection: () => <section aria-label="本机待办" />
}));
vi.mock('../session/useSessionView', () => ({
  useSessionView: (...args: unknown[]) => {
    mocks.view(...args);
    return mocks.session;
  }
}));
// The unified home reads (never creates) the host session layout: history
// drawer, search dialog and the newConversation chain stay single-authority.
vi.mock('../session/SessionLayoutContext', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../session/SessionLayoutContext')>()),
  useSharedSessionLayout: () => mocks.sessionLayout
}));
vi.mock('@keeco/shared/host/useHostFeature', () => ({
  useHostFeature: (feature: string) => !mocks.unavailableFeatures.includes(feature)
}));
vi.mock('@keeco/shared/auth', () => ({
  useAuth: () => ({
    status: mocks.guest ? 'unauthenticated' : 'authenticated',
    user: mocks.guest ? null : { id: 'user', accountId: 'account', name: '用户' }
  })
}));
vi.mock('@keeco/shared/auth/authChallengeContext', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@keeco/shared/auth/authChallengeContext')>();
  return { ...actual, useAuthChallenge: () => ({ requestLogin: mocks.login }) };
});

vi.mock('@keeco/plugins/documents/client/OfficePreview', () => ({
  useOfficePreview: () => ({ open: vi.fn() }),
  OfficePreviewProvider: ({ children }: { children: import('react').ReactNode }) => children
}));
vi.mock('@tanstack/react-query', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@tanstack/react-query')>()),
  useQuery: (options: { queryKey: readonly unknown[] }) => {
    if (options.queryKey.includes('home-packages'))
      return { data: { packages: [], offers: mocks.catalogOffers } };
    if (options.queryKey.includes('pluginCatalog'))
      return { isSuccess: true, data: { items: mocks.installedPlugins } };
    if (options.queryKey.includes('agentCenter')) return { isSuccess: true, data: mocks.agents };
    if (options.queryKey.includes('session-installed-agents')) return { isSuccess: true, data: [] };
    return mocks.recent(options);
  }
}));
vi.mock('./SystemOverview', () => ({ SystemOverview: () => null }));
vi.mock('./WorkspaceSearch', () => ({
  WorkspaceSearch: (props: { open: boolean; onClose: () => void }) =>
    mocks.searchClose && props.open ? <button onClick={props.onClose}>关闭搜索</button> : null
}));
vi.mock('../session/SessionRecommendations', () => ({ SessionRecommendations: () => null }));
vi.mock('../../shared/hooks/useMobileForm', () => ({
  useMobileForm: () => mocks.compact
}));

function Destination() {
  const location = useLocation();
  return (
    <>
      <output aria-label="目标地址">{location.pathname + location.search}</output>
      <output aria-label="白板导航">{JSON.stringify(location.state?.whiteboard)}</output>
    </>
  );
}
function setup(unified = true, withDock = false, client = new QueryClient(), path = '/') {
  return render(
    <QueryClientProvider client={client}>
      <MemoryRouter initialEntries={[path]}>
        <Routes>
          <Route path="/" element={<DesktopHome unified={unified} />} />
          <Route path="*" element={<Destination />} />
        </Routes>
        <Link to="/" state={{ newConversation: true }}>
          新会话
        </Link>
        {withDock && (
          <nav>
            <div id="keeco-desktop-dock-actions" />
            <div id="keeco-desktop-dock-account" />
            <div id="keeco-desktop-dock-overlays" />
          </nav>
        )}
      </MemoryRouter>
    </QueryClientProvider>
  );
}
function adapterProps() {
  return mocks.adapter.mock.lastCall![0] as ComponentProps<typeof SessionComposerAdapter>;
}
beforeEach(() => {
  mocks.guest = false;
  mocks.unavailableFeatures = [];
  vi.clearAllMocks();
  mocks.whiteboardGet.mockResolvedValue({ available: true });
  mocks.whiteboardCreate.mockResolvedValue({ id: 'server-board', title: '未命名白板' });
  localStorage.clear();
  mocks.value = '';
  mocks.ready = true;
  mocks.attachmentNames = [];
  mocks.pluginMentions = [];
  mocks.catalogOffers = [];
  mocks.installedPlugins = [];
  mocks.agents = [];
  mocks.compact = false;
  mocks.searchClose = false;
  mocks.sessionLayout = undefined;
  mocks.session = { submitting: false, pendingFirstMessage: undefined };
  mocks.startFresh.mockReturnValue(true);
  mocks.recent.mockReturnValue({ data: { sessions: [] }, refetch: vi.fn() });
});
afterEach(cleanup);

it.each([false, true])(
  'offers sign-in from the home header and composer (compact: %s)',
  (compact) => {
    mocks.compact = compact;
    mocks.guest = true;
    setup();
    expect(mocks.login).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: '登录' }));
    fireEvent.click(screen.getByRole('button', { name: '登录 KeeCo 继续' }));
    expect(mocks.login.mock.calls).toEqual([['manual'], ['manual']]);
  }
);

it('uses ordinary session admission for home tasks without resolving the companion', () => {
  setup();
  expect(mocks.view).toHaveBeenCalledWith(null);
});

it.each([false, true])(
  'uses the session adapter and admission hook for home (unified=%s)',
  (unified) => {
    setup(unified);
    expect(screen.getAllByLabelText('共享会话输入区')).toHaveLength(1);
    expect(adapterProps().scope).toBe('new');
    expect(adapterProps().session).toBe(mocks.session);
    expect(adapterProps().projectContext?.projectId).toBeNull();
  }
);
it('docks the welcome composer at the bottom of the home', () => {
  const { container } = setup();
  const content = container.querySelector('.workspace-home-content');
  const welcome = content?.querySelector(':scope > .home-welcome');
  const composer = content?.querySelector(':scope > .workspace-home-composer');
  expect(welcome?.nextElementSibling).toBe(composer);
  expect(welcome?.contains(screen.getByLabelText('共享会话输入区'))).toBe(false);
  expect(composer?.contains(screen.getByLabelText('共享会话输入区'))).toBe(true);
  expect(welcome?.hasAttribute('data-inline-composer')).toBe(false);
});

it.each([false, true])(
  'uses the memory plugin catalog entry on an empty home (compact: %s)',
  (compact) => {
    mocks.compact = compact;
    const summary = '插件声明的共享记忆介绍';
    const select = vi.fn();
    mocks.catalogOffers = [
      {
        key: 'memory',
        packageKey: 'linkeemem',
        digest: 'memory-supply',
        version: '0.1.0',
        name: { 'zh-CN': '新版灵玑众忆', en: 'Updated LinkeeMem' },
        summary: { 'zh-CN': summary },
        icon: '/plugin-memory.svg'
      }
    ];
    mocks.pluginMentions = [
      {
        id: 'linkeemem',
        packageKey: 'linkeemem',
        name: '灵玑众忆',
        description: '',
        onSelect: select
      }
    ];
    const { container } = setup();
    expect(screen.getByRole('heading', { name: '一念为经，众智为纬' })).toBeTruthy();
    const recommended = screen.getByRole('region', { name: '推荐应用' });
    expect(screen.queryByRole('region', { name: '最近会话' })).toBeNull();
    expect(screen.queryByRole('region', { name: '本机待办' })).toBeNull();
    expect(mocks.overview).not.toHaveBeenCalled();
    expect(mocks.recent).not.toHaveBeenCalled();
    expect(container.querySelector('.os-topbar')).toBeNull();
    expect(screen.getAllByLabelText('共享会话输入区')).toHaveLength(1);
    const memory = within(recommended).getByRole('link', { name: /^新版灵玑众忆/ });
    expect(within(recommended).getAllByRole('link')).toEqual([memory]);
    expect(within(memory).getByText(summary)).toBeTruthy();
    expect(memory.querySelector('img')?.getAttribute('src')).toBe('/plugin-memory.svg');
    fireEvent.click(memory);
    expect(screen.getByLabelText('目标地址').textContent).toBe('/market/plugins?plugin=linkeemem');
    expect(select).not.toHaveBeenCalled();
    expect(mocks.preparePrompt).not.toHaveBeenCalled();
  }
);
const recentScope = homeRecentScope({
  id: 'user',
  accountId: 'account',
  name: '',
  email: '',
  roles: []
});

function currentPlugin() {
  mocks.installedPlugins = [
    {
      packageKey: 'example',
      name: '示例插件',
      selectable: true,
      selection: { installationId: 'current' }
    }
  ];
}

it.each([false, true])(
  'opens recently used capabilities from home (compact: %s)',
  async (compact) => {
    mocks.compact = compact;
    currentPlugin();
    mocks.agents = [{ id: 'agent', name: '新助手', description: '处理个人事项', tags: ['个人'] }];
    localStorage.setItem(
      recentScope!,
      JSON.stringify([
        { kind: 'application', id: 'knowledge' },
        { kind: 'application', id: 'memory' },
        { kind: 'plugin', packageKey: 'example', name: '示例插件' },
        { kind: 'template', id: 'report', name: '报告模板' },
        { kind: 'agent', id: 'agent', name: '助手' },
        { kind: 'agent', id: 'removed', name: '已移除' }
      ])
    );
    setup();
    const shortcuts = screen.getByRole('navigation', { name: '首页快捷入口' });
    expect(screen.getByRole('region', { name: '最近常用' }).contains(shortcuts)).toBe(true);
    expect(screen.queryByRole('region', { name: '推荐应用' })).toBeNull();
    const plugin = await within(shortcuts).findByRole('link', { name: '示例插件' });
    const agent = within(shortcuts).getByRole('link', { name: /^新助手/ });
    expect(within(shortcuts).getAllByRole('link')).toEqual([plugin, agent]);
    expect(within(agent).getByText('处理个人事项')).toBeTruthy();
    expect(within(agent).getByText('个人')).toBeTruthy();
    expect(agent.getAttribute('href')).toBe('/session');
    fireEvent.click(within(shortcuts).getByRole('link', { name: '示例插件' }));
    expect(screen.getByLabelText('目标地址').textContent).toBe('/market/plugins?plugin=example');
  }
);

it('uses the shared mention action from a matching app card without changing the draft or route', () => {
  const select = vi.fn();
  const unrelated = vi.fn();
  mocks.value = '原有草稿';
  mocks.catalogOffers = [
    {
      key: 'data',
      packageKey: '@keeco/plugins/data',
      digest: 'data-supply',
      version: '1.0.0',
      summary: { 'zh-CN': '引用资料回答问题', en: 'Answer questions with source citations' },
      localizedTags: { 'zh-CN': ['数据分析'], en: ['Data analysis'] }
    }
  ];
  mocks.pluginMentions = [
    {
      id: 'real',
      packageKey: '@keeco/plugins/data',
      name: 'DataMind',
      description: '',
      onSelect: select
    },
    { id: 'other', packageKey: 'different', name: 'DataMind', description: '', onSelect: unrelated }
  ];
  setup();
  const card = screen.getByRole('button', { name: /^灵玑织数/ });
  expect(within(card).getByText('引用资料回答问题')).toBeTruthy();
  expect(within(card).getByText('数据分析')).toBeTruthy();
  fireEvent.click(card);
  expect(select).toHaveBeenCalledOnce();
  expect(unrelated).not.toHaveBeenCalled();
  expect(screen.getByLabelText('共享会话输入区')).toBeTruthy();
  expect(screen.queryByLabelText('目标地址')).toBeNull();
  expect(mocks.preparePrompt).not.toHaveBeenCalled();
});

it('keeps the brand, device switcher and add menu above the existing composer', () => {
  mocks.compact = true;
  mocks.sessionLayout = { toggleHistory: vi.fn(), historyOpen: false };
  const { container } = setup();
  const header = container.querySelector('.home-mobile-header') as HTMLElement;
  expect(within(header).getByRole('heading', { name: 'KeeCo' })).toBeTruthy();
  expect(within(header).getByRole('button', { name: '展开导航' })).toBeTruthy();
  expect(within(header).getByRole('button', { name: '本机' })).toBeTruthy();
  expect(within(header).queryByRole('button', { name: '扫一扫' })).toBeNull();
  expect(within(header).getByRole('button', { name: '添加' })).toBeTruthy();
  expect(mocks.overview).not.toHaveBeenCalled();
  expect(screen.getByRole('heading', { name: '一念为经，众智为纬' })).toBeTruthy();
  expect(screen.getAllByLabelText('共享会话输入区')).toHaveLength(1);
  expect(screen.queryByRole('button', { name: '理清一个想法' })).toBeNull();
});

it('opens the native scanner from the home header and returns to the draft', async () => {
  const scan = vi.fn().mockResolvedValue({ status: 'cancelled' });
  vi.stubGlobal('__keecoCodeScanner', { scan, cancel: vi.fn() });
  try {
    mobileHomeLayout();
    mocks.value = '未发送';
    const { container } = setup();
    const header = within(container.querySelector('.home-mobile-header') as HTMLElement);
    const button = header.getByRole('button', { name: '扫一扫' });
    expect(scan).not.toHaveBeenCalled();
    fireEvent.click(button);
    expect(scan).toHaveBeenCalledOnce();
    await waitFor(() => expect(document.activeElement).toBe(button));
    expect(mocks.startFresh).not.toHaveBeenCalled();
  } finally {
    vi.unstubAllGlobals();
  }
});

function mobileHomeLayout() {
  mocks.compact = true;
  mocks.sessionLayout = {
    toggleHistory: vi.fn(),
    historyOpen: false,
    recentHistory: {
      sessions: [
        {
          id: 'local-entry',
          title: '会议笔记',
          lifecycle: 'open',
          revision: 1,
          mainRunId: null,
          createdAt: '',
          updatedAt: ''
        }
      ],
      loading: false,
      home: {
        catalog: {
          projects: [],
          available: true,
          localFoldersAvailable: false,
          unavailableReason: undefined,
          loading: false,
          error: '',
          revision: 0,
          retry: vi.fn()
        },
        hasMore: false,
        retry: vi.fn()
      }
    }
  };
  return mocks.sessionLayout;
}
it('exposes creation and four mobile destinations without bypassing the draft guard', () => {
  const layout = mobileHomeLayout();
  layout.requestNewSession = vi.fn();
  layout.recentHistory!.sessions = [];
  setup();
  const shortcuts = screen.getByRole('navigation', { name: '首页快捷入口' });
  expect(
    within(shortcuts)
      .getAllByRole('link')
      .map((link) => [link.textContent, link.getAttribute('href')])
  ).toEqual([
    ['项目', '/projects'],
    ['文件', '/files'],
    ['知识', '/knowledge'],
    ['能力中心', '/market']
  ]);
  expect(screen.getByText('还没有会话')).toBeTruthy();
  expect(screen.queryByRole('button', { name: '多选' })).toBeNull();
  expect(screen.queryByRole('button', { name: '添加' })).toBeNull();
  fireEvent.click(screen.getByRole('button', { name: '新会话' }));
  expect(layout.requestNewSession).toHaveBeenCalledOnce();
});

it('selects recent sessions without a long press and restores the composer on cancel', () => {
  mobileHomeLayout();
  const { container } = setup();
  fireEvent.click(screen.getByRole('button', { name: '多选' }));
  expect(screen.getByText('选择会话')).toBeTruthy();
  expect(container.querySelector('.mobile-home-composer')?.hasAttribute('hidden')).toBe(true);
  fireEvent.click(screen.getByRole('button', { name: '取消' }));
  expect(container.querySelector('.mobile-home-composer')?.hasAttribute('hidden')).toBe(false);
  expect(screen.getByRole('link', { name: '会议笔记' })).toBeTruthy();
});

it('opens the existing project creation dialog from the phone homepage', async () => {
  mobileHomeLayout();
  setup();
  fireEvent.click(screen.getByRole('button', { name: '新建项目' }));
  expect(await screen.findByPlaceholderText('项目名称')).toBeTruthy();
});

it('keeps mobile shortcuts and composition available while reading the first local sessions', () => {
  const history = mobileHomeLayout().recentHistory!;
  history.sessions = [];
  history.loading = true;
  history.home!.catalog.loading = true;
  setup();
  const shortcuts = screen.getByRole('navigation', { name: '首页快捷入口' });
  const project = screen.getByRole('status', { name: '正在读取项目…' });
  expect(shortcuts).toBeTruthy();
  expect(project.getAttribute('aria-busy')).toBe('true');
  expect(
    screen.getByRole('region', { name: '本机会话' }).querySelectorAll('.loading-logo')
  ).toHaveLength(1);
  expect(screen.getByRole('button', { name: '新建项目' }).hasAttribute('disabled')).toBe(true);
  expect(
    screen.getByRole('region', { name: '本机会话' }).querySelector('[aria-busy="true"]')
  ).toBeTruthy();
  expect(screen.queryByText('还没有会话')).toBeNull();
  expect(screen.getByLabelText('共享会话输入区')).toBeTruthy();
});
it('leaves recent sessions interactive below the project loading area', () => {
  const history = mobileHomeLayout().recentHistory!;
  history.home!.catalog.loading = true;
  setup();
  expect(screen.getByRole('status', { name: '正在读取项目…' })).toBeTruthy();
  fireEvent.click(screen.getByRole('link', { name: '会议笔记' }));
  expect(screen.getByLabelText('目标地址').textContent).toBe('/session/local-entry');
});
it('keeps mobile recents readable and retries failed home reads together', () => {
  const history = mobileHomeLayout().recentHistory!;
  history.error = '历史记录读取失败';
  history.home!.catalog.error = '目录读取失败';
  setup();
  const local = within(screen.getByRole('region', { name: '本机会话' }));
  expect(local.getByRole('link', { name: '会议笔记' })).toBeTruthy();
  expect(local.getAllByRole('alert')).toHaveLength(1);
  fireEvent.click(local.getByRole('button', { name: '重试' }));
  expect(history.home!.retry).toHaveBeenCalledOnce();
  expect(history.home!.catalog.retry).toHaveBeenCalledOnce();
});
it('opens ungrouped local sessions from the home list and keeps the composer available', () => {
  const history = mobileHomeLayout().recentHistory!;
  const yesterday = new Date();
  yesterday.setDate(yesterday.getDate() - 1);
  yesterday.setHours(21, 44, 0, 0);
  history.sessions[0]!.updatedAt = yesterday.toISOString();
  history.sessions[0]!.preview = '**确认**发布会彩排的时间';
  setup();
  const recent = within(screen.getByRole('region', { name: '最近会话' }));
  expect(recent.getByText('昨天').getAttribute('datetime')).toBe(yesterday.toISOString());
  expect(recent.getByText('确认发布会彩排的时间')).toBeTruthy();
  expect(screen.queryByText('未归入项目')).toBeNull();
  expect(screen.getByLabelText('共享会话输入区')).toBeTruthy();
  expect(screen.queryByRole('heading', { name: '一念为经，众智为纬' })).toBeNull();
  fireEvent.click(recent.getByRole('link', { name: /会议笔记/ }));
  expect(screen.getByLabelText('目标地址').textContent).toBe('/session/local-entry');
});
it('restores the mobile list offset after opening a session and returning home', () => {
  const home = mobileHomeLayout().recentHistory!.home!;
  home.scrollTop = { current: 0 };
  const view = setup();
  view.container.querySelector('.mobile-home-list')!.scrollTop = 370;
  fireEvent.click(screen.getByRole('link', { name: '会议笔记' }));
  expect(screen.getByLabelText('目标地址').textContent).toBe('/session/local-entry');
  view.unmount();
  expect(setup().container.querySelector('.mobile-home-list')!.scrollTop).toBe(370);
});

it('identifies untitled history by the visible user input without renaming or repeating it', () => {
  const history = mobileHomeLayout().recentHistory!;
  const entry = history.sessions[0]!;
  entry.title = '新的会话';
  entry.inputPreview = '**整理发布计划**';
  entry.preview = entry.inputPreview;
  history.sessions.push({ ...entry, id: 'named', title: '已有标题', preview: '已整理完毕' });
  setup();
  const recent = within(screen.getByRole('region', { name: '最近会话' }));
  expect(recent.getByRole('link', { name: '整理发布计划' })).toBeTruthy();
  expect(recent.getByRole('link', { name: /已有标题\s*已整理完毕/ })).toBeTruthy();
  expect(entry.title).toBe('新的会话');
});
it('shows pinned progress in grouped history and respects the navigation guard for shortcuts', async () => {
  const layout = mobileHomeLayout();
  layout.beforeNavigate = vi.fn(() => false);
  const project = { description: '', revision: 1, sessionCount: 3, createdAt: '', updatedAt: '' };
  layout.recentHistory!.home!.catalog.projects = [
    { ...project, lifecycle: 'active', id: 'recent', name: '最近活动' },
    { ...project, lifecycle: 'archived', id: 'archived', name: '已归档项目' },
    { ...project, lifecycle: 'active', id: 'pinned', name: '当前迭代' }
  ];
  localStorage.setItem(
    'keeco.project.navigation.undefined:user',
    JSON.stringify({ pinned: ['archived', 'pinned'] })
  );
  const client = new QueryClient();
  const key = ['home-dashboard', 'account:undefined:user', 'personal-todos'];
  const todos = [
    { id: 'complete', completed: true, details: { projectId: 'pinned' } },
    { id: 'next', completed: false, details: { projectId: 'pinned' } },
    { id: 'cancelled', completed: false, details: { projectId: 'pinned', status: 'cancelled' } },
    { id: 'other', completed: false, details: { projectId: 'recent' } }
  ];
  client.setQueryData(key, { pages: [{ todos, nextCursor: 'more' }], pageParams: [undefined] });
  setup(true, false, client, '/?homeView=grouped');
  expect(
    screen.getByRole('link', { name: /置顶项目.*当前迭代.*3 个会话/ }).getAttribute('href')
  ).toBe('/projects?project=pinned');
  client.setQueryData(key, { pages: [{ todos }], pageParams: [undefined] });
  await screen.findByText('已完成 1 / 2 项');
  fireEvent.click(screen.getByRole('link', { name: '文件' }));
  expect(layout.beforeNavigate).toHaveBeenCalledOnce();
  expect(screen.queryByLabelText('目标地址')).toBeNull();
});

it('returns to all sessions after resolving the last waiting run', () => {
  mobileHomeLayout();
  setup(true, false, new QueryClient(), '/?homeView=waiting');
  expect(screen.getByText('已处理所有待确认的会话')).toBeTruthy();
  expect(screen.queryByRole('link', { name: '会议笔记' })).toBeNull();
  fireEvent.click(screen.getByRole('button', { name: '查看全部会话' }));
  expect(screen.getByRole('link', { name: '会议笔记' })).toBeTruthy();
  expect(screen.queryByRole('button', { name: /等你确认/ })).toBeNull();
});

it('scopes the session filter and seeds a suggestion without submitting or replacing the draft', () => {
  const layout = mobileHomeLayout();
  layout.reportHomeDraft = vi.fn();
  const history = layout.recentHistory!;
  const entry = history.sessions[0]!;
  history.sessions.push({
    ...entry,
    id: 'pending',
    title: '确认发布',
    liveRun: { runId: 'run', status: 'waiting' }
  });
  history.home!.hasMore = true;
  history.home!.loadMore = vi.fn();
  setup();
  fireEvent.click(screen.getByRole('button', { name: /等你确认.*1/ }));
  expect(screen.getByRole('button', { name: /等你确认/, pressed: true })).toBeTruthy();
  expect(screen.getByLabelText('共享会话输入区')).toBeTruthy();
  expect(screen.queryByRole('link', { name: '会议笔记' })).toBeNull();
  expect(screen.getByRole('link', { name: /确认发布/ })).toBeTruthy();
  expect(screen.queryByRole('button', { name: '更多会话' })).toBeNull();
  fireEvent.click(screen.getByRole('button', { name: '取消' }));
  expect(screen.getByRole('link', { name: '会议笔记' })).toBeTruthy();
  mocks.value = '已有文字';
  fireEvent.click(screen.getByRole('link', { name: '新会话' }));
  expect(layout.reportHomeDraft).toHaveBeenLastCalledWith(true);
  expect(mocks.preparePrompt).not.toHaveBeenCalled();
  fireEvent.click(screen.getByRole('button', { name: /整理会议纪要/ }));
  expect(mocks.preparePrompt).toHaveBeenCalledWith(
    '已有文字\n整理会议纪要\n提炼结论和负责人的行动项'
  );
  expect(screen.getAllByLabelText('共享会话输入区')).toHaveLength(1);
});

it('omits the compact phone header outside the unified mobile home', () => {
  const wide = setup(true);
  expect(wide.container.querySelector('.home-mobile-header')).toBeNull();
  wide.unmount();
  mocks.compact = true;
  const legacy = setup(false);
  expect(legacy.container.querySelector('.home-mobile-header')).toBeNull();
});
it('toggles the existing history drawer through the shared session layout', () => {
  mocks.compact = true;
  const toggleHistory = vi.fn();
  mocks.sessionLayout = { toggleHistory, historyOpen: false };
  const { container } = setup();
  const button = within(container.querySelector('.home-mobile-header') as HTMLElement).getByRole(
    'button',
    { name: '展开导航' }
  );
  expect(button.getAttribute('aria-expanded')).toBe('false');
  fireEvent.click(button);
  expect(toggleHistory).toHaveBeenCalledOnce();
});
it('hides the history entry when no shared session layout context exists', () => {
  mocks.compact = true;
  const { container } = setup();
  const header = container.querySelector('.home-mobile-header') as HTMLElement;
  expect(within(header).queryByRole('button', { name: '展开导航' })).toBeNull();
  expect(within(header).getByRole('button', { name: '本机' })).toBeTruthy();
  expect(within(header).getByRole('button', { name: '添加' })).toBeTruthy();
});
it('opens global search without a separate mobile session search or hiding the composer', async () => {
  mobileHomeLayout();
  const open = vi.fn();
  window.addEventListener('keeco:open-search', open);
  try {
    const { container } = setup();
    fireEvent.click(screen.getByRole('button', { name: '搜索 KeeCo' }));
    expect(open).toHaveBeenCalledOnce();
    expect(container.querySelector('.mobile-home-composer')?.hasAttribute('hidden')).toBe(false);
    expect(container.querySelector('.mobile-inline-search')).toBeNull();
    expect(screen.queryByRole('button', { name: '关闭搜索' })).toBeNull();
  } finally {
    window.removeEventListener('keeco:open-search', open);
  }
});
it('keeps the single home composer and its draft across viewport changes', () => {
  mocks.compact = true;
  mocks.value = '手机上的草稿';
  const tree = () => (
    <MemoryRouter>
      <Routes>
        <Route path="/" element={<DesktopHome unified />} />
        <Route path="*" element={<Destination />} />
      </Routes>
    </MemoryRouter>
  );
  const view = render(tree());
  expect(screen.getAllByLabelText('共享会话输入区')).toHaveLength(1);
  mocks.compact = false;
  view.rerender(tree());
  expect(screen.getAllByLabelText('共享会话输入区')).toHaveLength(1);
  expect(view.container.querySelector('.home-mobile-header')).toBeNull();
  mocks.compact = true;
  view.rerender(tree());
  expect(screen.getAllByLabelText('共享会话输入区')).toHaveLength(1);
  expect(view.container.querySelector('.home-mobile-header')).toBeTruthy();
  // The home overview still presents the SAME unsent draft after the flips.
  expect(adapterProps().scope).toBe('new');
});
it('opens the selected project only after the shared adapter transfers the draft', () => {
  setup();
  fireEvent.click(screen.getByRole('link', { name: '新会话' }));
  expect(adapterProps().freshStartKey).toBeTruthy();
  expect(mocks.startFresh).not.toHaveBeenCalled();
  // This callback is emitted by the adapter after conflict checks and transfer.
  adapterProps().projectContext!.onChange('project-id');
  // Opening a project from the home composer also opens the session composer,
  // matching every other project entry point (ProjectViews, ProjectNavigation,
  // ProjectActionsMenu, SessionPage and IntentSuggestion all pass compose=1).
  return waitFor(() =>
    expect(screen.getByLabelText('目标地址').textContent).toBe(
      '/session?project=project-id&compose=1'
    )
  );
});
it('keeps the selected agent in the shared new-session draft', async () => {
  setup();
  const { act } = await import('@testing-library/react');
  act(() => adapterProps().onAgentChange!({ id: 'agent', name: '助手' }));
  expect(adapterProps().agentId).toBe('agent');
  const { loadSessionDraftAgent } = await import('../session/sessionDraft');
  expect(loadSessionDraftAgent('user', 'new')).toEqual({ id: 'agent', name: '助手' });
});
it.each([false, true])('retains the personal-center entry (dock=%s)', (dock) => {
  setup(false, dock);
  fireEvent.click(screen.getByRole('button', { name: '个人中心' }));
  expect(screen.getByLabelText('目标地址').textContent).toBe('/profile');
});
it('shows the same recent shortcuts on the standalone desktop surface', async () => {
  currentPlugin();
  recordHomeUsage(recentScope, [{ kind: 'plugin', packageKey: 'example' }]);
  setup(false);
  fireEvent.click(
    await within(screen.getByRole('region', { name: '最近常用' })).findByRole('link', {
      name: '示例插件'
    })
  );
  expect(screen.getByLabelText('目标地址').textContent).toBe('/market/plugins?plugin=example');
});

it('opens a drawing dialog on home and returns an attachment without navigating or sending', async () => {
  mocks.value = '原有草稿';
  setup();
  await waitFor(() =>
    expect(adapterProps().workspaceCommands?.some((c) => c.id === 'whiteboard')).toBe(true)
  );
  const { act } = await import('@testing-library/react');
  await act(async () =>
    adapterProps().workspaceCommands!.find((c) => c.id === 'whiteboard')!.onExecute!()
  );
  await screen.findByRole('dialog', { name: '白板' });
  expect(screen.queryByLabelText('目标地址')).toBeNull();
  fireEvent.click(await screen.findByRole('button', { name: '添加测试草图' }));
  await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
  expect(adapterProps().prefill?.files?.[0]?.name).toBe('草图.png');
  expect(adapterProps().prefill?.text).toBe('');
  expect(mocks.value).toBe('原有草稿');
  expect(mocks.startFresh).not.toHaveBeenCalled();
  expect(mocks.preparePrompt).not.toHaveBeenCalled();
});

it.each([true, false])(
  'keeps the welcome and composer without overview services (compact: %s)',
  async (compact) => {
    mocks.compact = compact;
    mocks.unavailableFeatures = ['homeOverview'];
    setup();
    expect(screen.queryByRole('heading', { name: '首页' })).toBeNull();
    expect(screen.getByRole('heading', { name: '一念为经，众智为纬' })).toBeTruthy();
    expect(screen.getByLabelText('共享会话输入区')).toBeTruthy();
    expect(mocks.view).toHaveBeenCalledWith(null);
    expect(mocks.recent).not.toHaveBeenCalled();
  }
);

it.each([{ background: true }, { composerHidden: true }])(
  'does not prompt for model setup from an inactive home surface: %j',
  (props) => {
    render(
      <MemoryRouter>
        <DesktopHome {...props} />
      </MemoryRouter>
    );
    expect(adapterProps().promptForModelSetup).toBe(false);
  }
);

it('keeps the hidden todo-view composer out of the accessibility tree', () => {
  mocks.unavailableFeatures = ['homeOverview'];
  const { container } = render(
    <MemoryRouter initialEntries={['/?homeView=todos']}>
      <DesktopHome />
    </MemoryRouter>
  );
  const hiddenComposer = container.querySelector('.workspace-home-composer');
  expect(hiddenComposer?.hasAttribute('hidden')).toBe(true);
  expect(hiddenComposer?.hasAttribute('inert')).toBe(true);
  expect(hiddenComposer?.getAttribute('aria-hidden')).toBe('true');
  expect(hiddenComposer?.querySelector('[aria-label="共享会话输入区"]')).toBeTruthy();
});

it('does not prompt for local models when browsing a remote home', () => {
  render(
    <MemoryRouter initialEntries={['/?homeDevice=remote']}>
      <DesktopHome />
    </MemoryRouter>
  );
  expect(adapterProps().promptForModelSetup).toBe(false);
});

it.each(
  [true, false].flatMap((unified) => ['homeView', 'homeTab'].map((key) => ({ unified, key })))
)(
  'preserves direct todo navigation with no shortcuts (unified: $unified, key: $key)',
  ({ unified, key }) => {
    render(
      <MemoryRouter initialEntries={['/?' + key + '=todos']}>
        <DesktopHome unified={unified} />
      </MemoryRouter>
    );
    expect(mocks.overview).toHaveBeenCalled();
    expect(screen.queryByRole('heading', { name: '一念为经，众智为纬' })).toBeNull();
  }
);

it.each([false, true])(
  'renders conversation creation progress in DesktopHome (compact: %s)',
  (compact) => {
    mocks.compact = compact;
    mocks.session = { submitting: true, pendingFirstMessage: '第一条消息' };
    const { container } = setup();
    expect(screen.getByText('第一条消息')).toBeTruthy();
    const status = screen.getByRole('status');
    expect(status.textContent).toBe('正在创建会话');
    expect(status.classList.contains('sess-live-label')).toBe(true);
    expect(status.parentElement?.getAttribute('aria-busy')).toBe('true');
    expect(status.querySelector('.sess-live-dot')).toBeNull();
    expect(container.querySelector('.sess-live > .sess-live-dot')).toBeTruthy();
    expect(container.querySelector('.state-icon--info')).toBeNull();
  }
);

it.each([false, true])(
  'shows startup while the accepted home message opens (compact: %s)',
  (compact) => {
    mocks.compact = compact;
    render(
      <MemoryRouter>
        <DesktopHome unified openingText="第一条消息" />
      </MemoryRouter>
    );
    expect(screen.getAllByText('第一条消息')).toHaveLength(1);
    expect(screen.getByRole('status').textContent).toBe('准备开始任务');
    expect(screen.queryByText('正在创建会话')).toBeNull();
  }
);

it('shows every session in the same phone list and groups scheduled tasks in place', () => {
  const history = mobileHomeLayout().recentHistory!;
  history.sessions = Array.from({ length: 7 }, (_, i) => ({
    ...history.sessions[0]!,
    id: 'entry-' + i,
    scheduledTask: true,
    scheduledTaskId: 'job',
    scheduledTaskName: '会议笔记',
    scheduledAt: `2026-11-1${i}T06:00:00.000Z`
  }));
  setup(true, false, new QueryClient(), '/?homeView=grouped');
  const recent = within(screen.getByRole('region', { name: '最近会话' }));
  expect(screen.queryByText('查看全部会话')).toBeNull();
  const tasks = within(screen.getByRole('region', { name: '定时任务运行记录' }));
  expect(tasks.getAllByRole('link')).toHaveLength(5);
  fireEvent.click(tasks.getByRole('button', { name: '显示更多' }));
  expect(tasks.getAllByRole('link')).toHaveLength(7);
  expect(tasks.getAllByRole('link')[0]?.getAttribute('href')).toBe('/session/entry-6');
  fireEvent.click(screen.getByRole('button', { name: '取消' }));
  expect(screen.queryByRole('region', { name: '定时任务运行记录' })).toBeNull();
  expect(recent.getAllByRole('link')).toHaveLength(7);
});

it('fetches the next history page once near the end and offers manual recovery on failure', () => {
  const home = mobileHomeLayout().recentHistory!.home!;
  home.hasMore = true;
  home.loadMore = vi.fn();
  let visible!: () => void;
  vi.stubGlobal(
    'IntersectionObserver',
    class {
      constructor(callback: IntersectionObserverCallback) {
        visible = () =>
          callback(
            [{ isIntersecting: true } as IntersectionObserverEntry],
            this as unknown as IntersectionObserver
          );
      }
      observe() {}
      disconnect() {}
    }
  );
  try {
    const view = setup();
    expect(home.loadMore).not.toHaveBeenCalled();
    visible();
    visible();
    expect(home.loadMore).toHaveBeenCalledOnce();
    view.unmount();
    home.moreFailed = true;
    setup();
    fireEvent.click(screen.getByRole('button', { name: '重新读取较早的会话' }));
    expect(home.loadMore).toHaveBeenCalledTimes(2);
  } finally {
    vi.unstubAllGlobals();
  }
});
