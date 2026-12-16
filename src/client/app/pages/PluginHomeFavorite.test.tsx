import { Context } from '@keeco/cordis';
import {
  act,
  cleanup,
  fireEvent,
  render,
  renderHook,
  screen,
  within
} from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import type { ReactNode } from 'react';
import { Link, MemoryRouter, Route, Routes } from 'react-router-dom';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { createLinkeeMemLibraryUIPlugin } from '@keeco/plugins/memory/client';
import { MemoryWorkspaceSurface } from '@keeco/plugins/memory/client/marketRoute';
import { pluginMemoryScopeHref } from '@keeco/plugins/memory/client/sections';
import { HomeWelcome } from '../desktop/HomeWelcome';
import { i18n } from '../../shared/i18n';
import { UISurfaceProvider, UISurfaceRegistry } from '../../shared/pluginUI/index';
import { readHomeFavorites } from '../../shared/systemAppearance/homeFavorites';
import {
  homeRecentScope,
  recordHomeUsage,
  useRecordHomeWorkspace
} from '../../shared/systemAppearance/homeRecentUsage';
import { PluginHomeFavoriteButton } from './PluginHomeFavorite';

const apiGet = vi.hoisted(() => vi.fn());
const owner = {
  kind: 'local-owner' as const,
  ownerId: 'owner',
  id: 'local-user',
  name: '',
  email: '',
  roles: []
};
const recentScope = homeRecentScope(owner);
const communityPackage = {
  packageKey: '@keeco/plugins/linkee-community',
  name: '灵玑社区',
  components: []
};
vi.mock('@keeco/shared/api/client', async (original) => ({
  ...(await original<object>()),
  apiGet
}));
vi.mock('@keeco/shared/auth', () => ({
  useAuth: () => ({
    status: 'authenticated',
    user: owner
  })
}));
beforeEach(() => {
  apiGet
    .mockReset()
    .mockImplementation(async (path) =>
      path === '/api/v1/session-plugins' ? { items: [] } : { packages: [communityPackage] }
    );
});
afterEach(async () => {
  cleanup();
  await i18n.changeLanguage('zh-CN');
  localStorage.clear();
  vi.restoreAllMocks();
});

function renderHome(content: ReactNode) {
  return render(
    <QueryClientProvider client={new QueryClient()}>
      <MemoryRouter>{content}</MemoryRouter>
    </QueryClientProvider>
  );
}

function installedPlugin(packageKey: string, name: string, installationId = packageKey) {
  return { packageKey, name, selectable: true, selection: { installationId } };
}

function setup(registry?: UISurfaceRegistry) {
  const content = (
    <>
      <PluginHomeFavoriteButton
        packageKey="@keeco/plugins/example"
        name="示例插件"
        hostKey="example"
        installationIds={['install-1']}
      />
      <PluginHomeFavoriteButton
        packageKey="@keeco/plugins/whiteboard"
        name="白板"
        hostKey="whiteboard"
      />
      <HomeWelcome />
    </>
  );
  return renderHome(
    registry ? <UISurfaceProvider value={registry}>{content}</UISurfaceProvider> : content
  );
}

it('keeps plugin favorites independent of recent use', async () => {
  setup();
  expect(await screen.findByRole('region', { name: '推荐应用' })).toBeTruthy();
  fireEvent.click(screen.getByRole('button', { name: '收藏示例插件' }));
  expect(readHomeFavorites('owner')).toEqual([
    {
      packageKey: '@keeco/plugins/example',
      name: '示例插件',
      href: '/market/plugins?plugin=%40keeco%2Fplugins%2Fexample',
      hostKey: 'example',
      installationIds: ['install-1']
    }
  ]);
  expect(screen.getByRole('region', { name: '推荐应用' })).toBeTruthy();
  expect(screen.queryByRole('region', { name: '最近常用' })).toBeNull();
  expect(screen.queryByRole('link', { name: '示例插件' })).toBeNull();
  expect(
    screen.getByRole('button', { name: '取消收藏示例插件' }).getAttribute('aria-pressed')
  ).toBe('true');
  fireEvent.click(screen.getByRole('button', { name: '取消收藏示例插件' }));
  expect(readHomeFavorites('owner')).toEqual([]);
  expect(screen.getByRole('region', { name: '推荐应用' })).toBeTruthy();
  expect(screen.getByRole('heading', { name: '今天，想做点什么？' })).toBeTruthy();
});

it('shows recommendations when the saved history contains only host applications', async () => {
  localStorage.setItem(recentScope!, JSON.stringify([{ kind: 'application', id: 'whiteboard' }]));
  setup();
  const recommended = await screen.findByRole('region', { name: '推荐应用' });
  expect(within(recommended).queryByRole('link', { name: '白板' })).toBeNull();
  expect(screen.queryByRole('region', { name: '最近常用' })).toBeNull();
});

it('links successfully opened workspaces in order of recent use without a session plugin', async () => {
  const { rerender } = renderHook((ready) => useRecordHomeWorkspace(owner, 'kee', ready), {
    initialProps: false
  });
  renderHook(() => useRecordHomeWorkspace(owner, 'meeting-records', true));
  renderHome(<HomeWelcome />);
  const recent = within(await screen.findByRole('region', { name: '最近常用' }));
  expect(recent.queryByRole('link', { name: /KeeBot/ })).toBeNull();
  expect(recent.getByRole('link', { name: /会议记录/ }).getAttribute('href')).toBe(
    '/files/meetings'
  );
  rerender(true);
  expect(recent.getAllByRole('link').map((link) => link.getAttribute('href'))).toEqual([
    '/kee',
    '/files/meetings'
  ]);
});

it('waits for catalog entries and lets the user retry a failed recommendation read', async () => {
  apiGet.mockRejectedValueOnce(new Error('unavailable'));
  renderHome(<HomeWelcome />);
  expect(screen.queryByRole('navigation', { name: '首页快捷入口' })).toBeNull();
  const failure = await screen.findByRole('alert');
  expect(within(failure).getByText('插件目录加载失败')).toBeTruthy();
  expect(screen.queryByRole('region', { name: '推荐应用' })).toBeNull();
  fireEvent.click(within(failure).getByRole('button', { name: '重试' }));
  const shortcuts = await screen.findByRole('navigation', { name: '首页快捷入口' });
  expect(within(shortcuts).getAllByRole('link')).toEqual([
    within(shortcuts).getByRole('link', { name: '灵玑社区' })
  ]);
  expect(screen.queryByRole('alert')).toBeNull();
});

it('remembers opening LinkeeMem even when it is absent from the session plugin catalog', async () => {
  const pkg = { packageKey: 'linkeemem', hostKey: 'memory', name: '灵玑众忆', components: [] };
  apiGet.mockImplementation(async (path) => {
    if (path === '/api/v1/standard-plugins/mcp-registrations') return { connections: [] };
    if (path === '/api/v1/session-plugins') return { items: [] };
    return { packages: [pkg] };
  });
  const root = new Context();
  const registry = new UISurfaceRegistry(root);
  const fiber = root.plugin(createLinkeeMemLibraryUIPlugin());
  await fiber;
  try {
    renderHome(
      <UISurfaceProvider value={registry}>
        <Link to={pluginMemoryScopeHref()}>打开记忆库</Link>
        <Link to="/">返回首页</Link>
        <Routes>
          <Route path="/" element={<HomeWelcome />} />
          <Route path="/market/plugins" element={<MemoryWorkspaceSurface />} />
        </Routes>
      </UISurfaceProvider>
    );
    expect(screen.queryByRole('region', { name: '最近常用' })).toBeNull();
    fireEvent.click(screen.getByRole('link', { name: '打开记忆库' }));
    expect(await screen.findByRole('heading', { name: '记忆库' })).toBeTruthy();
    fireEvent.click(screen.getByRole('link', { name: '返回首页' }));
    const recent = await screen.findByRole('region', { name: '最近常用' });
    expect(within(recent).getByRole('link', { name: '灵玑众忆' }).getAttribute('href')).toBe(
      pluginMemoryScopeHref()
    );
    expect(apiGet.mock.calls.map(([path]) => path)).not.toContain('/api/v1/session-plugins');
    await act(() => fiber.dispose());
    expect(screen.queryByRole('region', { name: '最近常用' })).toBeNull();
  } finally {
    await fiber.dispose();
  }
});

it('uses current catalog names for recent plugins across interface languages', async () => {
  apiGet.mockImplementation(async (path) =>
    path === '/api/v1/session-plugins'
      ? {
          items: [
            installedPlugin('@keeco/plugins/linkee-community', 'Linkee Community'),
            installedPlugin('user/ruoyi', 'Ruoyi')
          ]
        }
      : {
          packages: [
            {
              packageKey: '@keeco/plugins/linkee-community',
              name: { 'zh-CN': '灵玑社区', en: 'Linkee Community' },
              components: []
            },
            { packageKey: 'user/ruoyi', name: { 'zh-CN': '若依', en: 'Ruoyi' }, components: [] }
          ]
        }
  );
  const packages = [
    {
      kind: 'plugin' as const,
      packageKey: '@keeco/plugins/linkee-community',
      name: 'Linkee Community'
    },
    { kind: 'plugin' as const, packageKey: 'user/ruoyi', name: 'Ruoyi' }
  ];
  recordHomeUsage(recentScope, packages);
  renderHome(
    <>
      <PluginHomeFavoriteButton
        packageKey="user/localized"
        name="示例插件"
        nameZh="示例插件"
        nameEn="Example plugin"
      />
      <HomeWelcome />
    </>
  );
  const nav = await screen.findByRole('navigation', { name: '首页快捷入口' });
  expect((await within(nav).findByRole('link', { name: '灵玑社区' })).getAttribute('href')).toBe(
    '/market/plugins?plugin=%40keeco%2Fplugins%2Flinkee-community'
  );
  expect((await within(nav).findByRole('link', { name: '若依' })).getAttribute('href')).toBe(
    '/market/plugins?plugin=user%2Fruoyi'
  );
  expect(apiGet).toHaveBeenCalledWith('/api/v1/standard-plugins/packages', expect.anything());
  fireEvent.click(screen.getByRole('button', { name: '收藏示例插件' }));
  const saved = readHomeFavorites('owner');
  await act(() => i18n.changeLanguage('en-US'));
  expect(within(nav).getByRole('link', { name: 'Linkee Community' })).toBeTruthy();
  expect(within(nav).queryByRole('link', { name: 'Example plugin' })).toBeNull();
  expect(within(nav).getByRole('link', { name: 'Ruoyi' })).toBeTruthy();
  expect(readHomeFavorites('owner')).toEqual(saved);
});

it('shows catalog summary and tags for a plugin remembered by its short key', async () => {
  apiGet.mockImplementation(async (path) =>
    path === '/api/v1/session-plugins'
      ? { items: [installedPlugin('@keeco/plugins/klein', '灵玑拓镜')] }
      : {
          packages: [
            {
              packageKey: '@keeco/plugins/klein',
              hostKey: 'klein',
              name: { 'zh-CN': '灵玑拓镜', en: 'Klein' },
              summary: {
                'zh-CN': '把网页操作整理成任务图',
                en: 'Turn web operations into task graphs'
              },
              localizedTags: { 'zh-CN': ['网页自动化'], en: ['Web automation'] },
              components: []
            }
          ]
        }
  );
  recordHomeUsage(recentScope, [{ kind: 'plugin', packageKey: 'klein' }]);
  renderHome(<HomeWelcome />);
  const card = await screen.findByRole('link', { name: /把网页操作整理成任务图/ });
  expect(card.textContent).toContain('灵玑拓镜');
  expect(card.textContent).toContain('网页自动化');
});

it.each(['unused', 'catalog', 'composer'])(
  'hides the bundled creator and optimizer shortcuts and keeps the recorded KeeCo Creation action (%s)',
  async (action) => {
    const items = [
      ['agent-creator', '智能体创建', 'agent_creator_catalog'],
      ['skill-creator', '技能创建', 'skill_creator_catalog'],
      ['agent-optimizer', '智能体优化', 'agent_optimize_catalog'],
      ['skill-optimizer', '技能优化', 'skill_optimize_catalog'],
      ['keeco-creation', 'KeeCo 创作', 'creation.catalog']
    ].map(([packageKey, name, operation]) => {
      const cordis = { sourceNamespace: 'bundled', packageKey };
      return {
        packageKey,
        name,
        selectable: true,
        cordisDocument: { product: { ...cordis, name } },
        selection: { cordis, operations: [operation] }
      };
    });
    const creation = {
      key: 'keeco-creation',
      packageKey: '@keeco/plugins/authoring',
      platformState: 'active',
      name: 'KeeCo 创作'
    };
    apiGet.mockImplementation(async (path) =>
      path === '/api/v1/session-plugins' ? { items } : { packages: [], platformPlugins: [creation] }
    );
    localStorage.setItem(
      recentScope!,
      JSON.stringify([
        { kind: 'plugin', packageKey: 'skill-creator' },
        { kind: 'agent', id: 'assistant', name: '我的助手', entry: 'card' },
        { kind: 'plugin', packageKey: 'agent-creator' },
        { kind: 'plugin', packageKey: 'agent-optimizer' },
        { kind: 'plugin', packageKey: 'skill-optimizer' },
        ...(action === 'unused' ? [] : [{ kind: 'plugin', packageKey: 'keeco-creation' }])
      ])
    );
    const select = vi.fn();
    const mention = {
      id: 'cordis:bundled:keeco-creation',
      packageKey: creation.key,
      name: creation.name,
      description: '',
      onSelect: select
    };
    renderHome(
      <HomeWelcome
        pluginMentions={{ options: action === 'composer' ? [mention] : [], loading: false }}
      />
    );
    const recent = within(await screen.findByRole('region', { name: '最近常用' }));
    expect(recent.getByRole('link', { name: '我的助手' }).getAttribute('href')).toBe(
      '/agent-cards/assistant'
    );
    expect(recent.queryByRole('link', { name: '技能创建' })).toBeNull();
    expect(recent.queryByRole('link', { name: '智能体创建' })).toBeNull();
    expect(recent.queryByRole('link', { name: '技能优化' })).toBeNull();
    expect(recent.queryByRole('link', { name: '智能体优化' })).toBeNull();
    if (action === 'composer') {
      fireEvent.click(recent.getByRole('button', { name: creation.name }));
      expect(select).toHaveBeenCalledOnce();
    } else if (action === 'catalog') {
      expect(recent.getByRole('link', { name: 'KeeCo 创作' }).getAttribute('href')).toBe(
        '/market/plugins?plugin=%40keeco%2Fplugins%2Fauthoring'
      );
    } else {
      expect(recent.queryByText(creation.name)).toBeNull();
    }
  }
);

it('waits for the current execution catalog and drops a shortcut tied to a removed installation', async () => {
  localStorage.setItem(
    recentScope!,
    JSON.stringify([
      { kind: 'plugin', packageKey: 'user/example', installationId: 'old', name: '旧插件名' },
      { kind: 'plugin', packageKey: 'user/available', name: '旧显示名' }
    ])
  );
  let finish!: () => void;
  const initial = new Promise<{ items: ReturnType<typeof installedPlugin>[] }>((resolve) => {
    finish = () =>
      resolve({
        items: [
          installedPlugin('user/example', '另一个安装', 'new'),
          installedPlugin('user/available', '当前插件名')
        ]
      });
  });
  apiGet.mockImplementation(async (path) =>
    path === '/api/v1/session-plugins' ? initial : { packages: [] }
  );
  renderHome(<HomeWelcome />);
  const loading = screen.getByRole('status', { name: '加载中' });
  expect(screen.getAllByRole('status')).toEqual([loading]);
  expect(screen.queryByRole('heading', { name: '最近常用' })).toBeNull();
  expect(screen.queryByText('旧插件名')).toBeNull();
  expect(screen.queryByText('旧显示名')).toBeNull();
  finish();
  expect(await screen.findByRole('link', { name: '当前插件名' })).toBeTruthy();
  expect(screen.queryByText('另一个安装')).toBeNull();
  expect(screen.queryByRole('status', { name: '加载中' })).toBeNull();
});

it('keeps the previous favorite when saving fails', () => {
  setup();
  fireEvent.click(screen.getByRole('button', { name: '收藏示例插件' }));
  vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => {
    throw new Error('full');
  });
  fireEvent.click(screen.getByRole('button', { name: '收藏白板' }));
  expect(screen.getByRole('alert').textContent).toBe('收藏保存失败，请重试。');
  expect(readHomeFavorites('owner').map((item) => item.packageKey)).toEqual([
    '@keeco/plugins/example'
  ]);
  expect(screen.queryByRole('link', { name: '白板' })).toBeNull();
});

it('keeps favorited plugin panels outside the shortcut list', async () => {
  const root = new Context();
  const registry = new UISurfaceRegistry(root);
  const fiber = registry
    .scope(root, {
      bundledPluginKey: 'keeco.example',
      moduleId: 'example',
      version: '1.0.0',
      generation: 'first'
    })
    .plugin({
      apply(ctx) {
        ctx.slots.register(
          { name: 'home.panel', id: 'example.tasks', presentation: { title: '示例任务' } },
          async () => () => <p>示例任务内容</p>
        );
      }
    });
  await fiber;
  try {
    setup(registry);
    fireEvent.click(screen.getByRole('button', { name: '收藏示例插件' }));
    expect(screen.queryByRole('link', { name: '示例插件' })).toBeNull();
    const panel = await screen.findByRole('region', { name: '示例任务' });
    expect((await screen.findByRole('region', { name: '推荐应用' })).contains(panel)).toBe(false);
    expect(panel.querySelector('h2')?.textContent).toBe('示例任务');
    expect(await within(panel).findByText('示例任务内容')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: '取消收藏示例插件' }));
    expect(screen.queryByRole('region', { name: '示例任务' })).toBeNull();
  } finally {
    await fiber.dispose();
  }
});
