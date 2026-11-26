import {
  PluginMemberViewsContext,
  pluginMemberViewKey,
  type PluginMemberView
} from '@keeco/shared/pluginUI/members';
import { workflowApi } from '@keeco/plugins/workflows/client/api/workflow';
import { workflowInstallationApi } from '@keeco/plugins/workflows/client/api/workflowInstallations';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { i18n } from '@keeco/shared/i18n';
import { ConfigProvider } from 'antd';
import { MemoryRouter, Routes, Route, useLocation } from 'react-router-dom';
import { afterEach, beforeEach, expect, it, onTestFinished, vi } from 'vitest';
import { apiGet } from '@keeco/shared/api';
import { apiGet as pluginApiGet, apiCommand as pluginApiCommand } from '@keeco/shared/api/client';
import type { InstalledSkillEntry } from '@keeco/contracts';
import { scopedMemoryApi } from '@keeco/plugins/memory/client/api/scopedMemory';
import { ApiError } from '@keeco/shared/api/errors';
import { capabilityMarks } from '@keeco/shared/assets/logos/capabilities';
import { useExternalAgents } from '@keeco/plugins/external-agents/client/hooks/useExternalAgents';
import { readUserTaskDefaults, userTaskDefaultsStorageKey } from '@keeco/shared/userTaskDefaults';
const id = (n: number) => '01900000-0000-7000-8000-' + String(n).padStart(12, '0');
import CapabilitiesPage from './CapabilitiesPage';
import { createApplicationUI } from '../plugins/runtime';
import { UISurfaceProvider, type UISurfaceRegistry } from '@keeco/shared/pluginUI/index';
const auth = vi.hoisted(() => ({
  user: {
    kind: 'local-owner',
    ownerId: 'owner-one',
    accountId: '',
    id: '',
    roles: ['system_admin']
  },
  status: 'authenticated'
}));
vi.mock('@keeco/shared/api', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@keeco/shared/api')>()),
  apiGet: vi.fn(),
  apiCommand: vi.fn()
}));
vi.mock('@keeco/shared/api/client', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@keeco/shared/api/client')>()),
  apiGet: vi.fn(),
  apiCommand: vi.fn()
}));
vi.mock('@keeco/shared/auth', () => ({ useAuth: () => auth }));
vi.mock('@keeco/plugins/external-agents/client/hooks/useExternalAgents', () => ({
  useExternalAgents: vi.fn(() => ({
    data: { agents: [] },
    loading: false,
    settled: true,
    refresh: async () => {}
  }))
}));
vi.mock('@keeco/shared/hooks', () => ({ useSelfModels: () => ({ data: [] }) }));
vi.mock('@keeco/components/advanced/ProPageContainer', async () => {
  const { LoadFailureScope } = await import('@keeco/components/basic/LoadFailure');
  return {
    ProPageContainer: ({ children, title }: { children: React.ReactNode; title?: string }) => (
      <main>
        <h1>{title}</h1>
        <LoadFailureScope>{children}</LoadFailureScope>
      </main>
    )
  };
});
function Path() {
  const location = useLocation();
  return (
    <>
      <output aria-label="location">{location.pathname + location.search}</output>
      <output aria-label="navigation-state">{JSON.stringify(location.state)}</output>
    </>
  );
}
function mount(
  path = '/market',
  views = new Map<string, PluginMemberView>(),
  registry?: UISurfaceRegistry
) {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false }, mutations: { retry: false } }
  });
  const tree = (
    <ConfigProvider theme={{ token: { motion: false } }}>
      <QueryClientProvider client={client}>
        <PluginMemberViewsContext.Provider value={views}>
          <MemoryRouter initialEntries={[path]}>
            <Routes>
              <Route path="/market/*" element={<CapabilitiesPage />} />
              <Route path="/settings/capabilities/*" element={<CapabilitiesPage />} />
              <Route path="/session" element={null} />
              <Route path="/permission-control" element={null} />
            </Routes>
            <Path />
          </MemoryRouter>
        </PluginMemberViewsContext.Provider>
      </QueryClientProvider>
    </ConfigProvider>
  );
  return {
    ...render(registry ? <UISurfaceProvider value={registry}>{tree}</UISurfaceProvider> : tree),
    client,
    tree
  };
}
async function mountMemory(path: string, pluginKey: string) {
  const runtime = createApplicationUI({
    bindings: [{ pluginKey, version: '0.1.0', active: true, generation: 'installed' }]
  });
  onTestFinished(() => runtime.dispose());
  await runtime.ready;
  const { client } = mount(path, undefined, runtime.registry);
  return { runtime, client };
}
beforeEach(() => {
  auth.user.ownerId = 'owner-one';
  auth.user.id = '';
  auth.status = 'authenticated';
  vi.mocked(apiGet).mockResolvedValue({ capabilities: [], executors: [], records: [] });
  vi.mocked(pluginApiGet).mockImplementation(async (path) => {
    if (path === '/api/v1/skills/hub/sources') return { data: [] } as never;
    if (path === '/api/v1/standard-plugins/cordis') return { items: [] } as never;
    if (path === '/api/v1/skill/installed') return { data: [], unavailable: [] } as never;
    if (
      path === '/api/v1/plugin-resources/items' ||
      path === '/api/v1/plugin-resources/installations'
    )
      return [] as never;
    if (path.endsWith('/client-installations'))
      return { installations: { cursor: true, 'kimi-work': true, 'gemini-cli': false } } as never;
    if (path.endsWith('/mcp-registry'))
      return { entries: [], local: { listeners: [], calls: [], scanFailed: false } } as never;
    if (path === '/api/v1/protocol-agents') return [] as never;
    if (path === '/api/v1/standard-plugins/updates') return { packageKeys: [] } as never;
    if (path === '/api/v1/standard-plugins/packages') return { packages: [] } as never;
    if (path === '/api/v1/standard-plugins/installations') return [] as never;
    if (path === '/api/v1/standard-plugins/capabilities')
      return { import: true, catalog: true } as never;
    throw new Error(`Unexpected plugin request: ${path}`);
  });
});
afterEach(() => {
  cleanup();
  vi.resetAllMocks();
});
it('lists a shipped external agent only in Agents and keeps its host enable control there', async () => {
  const agent = {
    packageKey: '@keeco/plugins/codex',
    packageId: id(910),
    digest: 'shipped',
    name: 'Codex',
    externalAgentProvider: 'codex',
    hostKey: 'codex',
    components: []
  };
  const plugin = {
    packageKey: '@team/codex-tools',
    packageId: id(911),
    digest: 'tools',
    name: 'Codex 工具',
    components: [],
    purpose: 'agents',
    clientMembers: [{ kind: 'agent', id: 'review', title: '审阅', description: '' }]
  };
  const fallback = vi.mocked(pluginApiGet).getMockImplementation()!;
  vi.mocked(pluginApiGet).mockImplementation(async (path, options) => {
    if (path.endsWith('/packages')) return { packages: [agent, plugin] } as never;
    if (path === '/api/v1/standard-plugins/installations')
      return [agent, plugin].map((revision, i) => ({
        revision,
        installation: { id: id(912 + i), observedState: 'installed_disabled', controlVersion: 2 }
      })) as never;
    return fallback(path, options);
  });
  vi.mocked(useExternalAgents).mockReturnValue({
    data: {
      agents: [
        {
          name: 'Codex',
          provider: 'codex',
          aliases: ['codex'],
          available: false,
          installed: true,
          authentication: 'not-checked',
          state: 'disabled',
          message: '',
          installationUrl: ''
        }
      ]
    },
    settled: true,
    loading: false,
    error: undefined,
    refresh: async () => {}
  });
  const directory = mount('/market/plugins?q=Codex');
  const library = await screen.findByLabelText('插件库');
  expect(await within(library).findByText('Codex 工具')).toBeTruthy();
  expect(within(screen.getByLabelText('已安装插件')).getByText('Codex 工具')).toBeTruthy();
  expect(screen.queryByText('Codex')).toBeNull();
  directory.unmount();
  const settings = mount('/settings/capabilities/plugins');
  await screen.findByText('Codex 工具');
  expect(screen.queryByText('Codex')).toBeNull();
  settings.unmount();
  mount('/market/plugins?' + new URLSearchParams({ plugin: agent.packageKey }));
  await screen.findByRole('heading', { name: 'Codex' });
  expect(screen.getByLabelText('location').textContent).toBe('/market/agents?external=codex');
  fireEvent.click(screen.getByRole('button', { name: '管理' }));
  fireEvent.click(await screen.findByRole('switch', { name: '启用 宿主插件' }));
  await waitFor(() =>
    expect(pluginApiCommand).toHaveBeenCalledWith(
      '/api/v1/standard-plugins/installations/' + id(912) + '/enable',
      { expectedControlVersion: 2 }
    )
  );
});

it('opens authorization records from the details menu and manages the permission plugin from the catalog', async () => {
  const revision = {
    key: 'permission-control',
    builtin: 'permission-control',
    hostKey: 'permission-control',
    packageKey: '@keeco/plugins/permission-control',
    packageId: id(920),
    digest: 'builtin-release',
    name: '权限许可',
    originalVersion: '0.1.0',
    section: 'builtin',
    components: [{ kind: 'bundle-host' }]
  };
  const installation = { id: id(921), observedState: 'active', controlVersion: 2 };
  const fallback = vi.mocked(pluginApiGet).getMockImplementation()!;
  vi.mocked(pluginApiGet).mockImplementation(async (path, options) => {
    if (path.endsWith('/standard-plugins/packages')) return { packages: [revision] } as never;
    if (path.endsWith('/standard-plugins/installations'))
      return [{ revision, installation: { ...installation }, codeApproved: true }] as never;
    return fallback(path, options);
  });
  const view = mount('/market/plugins?q=权限');
  const library = await screen.findByLabelText('插件库');
  const card = await within(library).findByRole('link', { name: /^权限许可/ });
  expect(within(card).queryByText('KeeCo内置')).toBeNull();
  fireEvent.click(card);
  const header = (await screen.findByRole('heading', { name: '权限许可' })).closest('header')!;
  expect(within(header).getByRole('switch', { name: '启用 权限许可', checked: true })).toBeTruthy();
  expect(within(header).queryByText('已启用')).toBeNull();
  const levelsHeading = screen.getByRole('heading', { name: '执行权限级别' });
  const levels = levelsHeading.closest('section')!;
  const cards = within(levels).getAllByRole('listitem');
  const defaultCard = () => within(levels).getByText('默认').closest('li');
  expect(cards.map((item) => item.querySelector('strong')?.textContent)).toEqual([
    '始终询问',
    '变更前确认',
    '自动审查',
    '完全访问'
  ]);
  expect(defaultCard()).toBe(cards[2]);
  expect(defaultCard()?.hasAttribute('data-default')).toBe(true);
  expect(within(levels).queryByText('默认执行权限')).toBeNull();
  expect(within(levels).getByText('所有级别都受资源权限和安全规则限制。')).toBeTruthy();
  const changeDefault = within(levelsHeading.closest('header')!).getByRole('button', {
    name: '更改默认级别'
  });
  expect(changeDefault.classList.contains('ant-btn-variant-solid')).toBe(true);
  fireEvent.click(changeDefault);
  let defaultDialog = within(await screen.findByRole('dialog', { name: '更改默认级别' }));
  expect(defaultDialog.getAllByRole('radio')).toHaveLength(4);
  expect(defaultDialog.getByRole('radio', { name: '自动审查', checked: true })).toBeTruthy();
  fireEvent.click(defaultDialog.getByRole('radio', { name: '完全访问' }));
  const acknowledgement = defaultDialog.getByRole('checkbox', {
    name: '我了解减少操作前的确认可能带来的风险。'
  });
  expect(defaultDialog.getByRole('button', { name: '保存' }).hasAttribute('disabled')).toBe(true);
  fireEvent.click(acknowledgement);
  expect(defaultDialog.getByRole('button', { name: '保存' }).hasAttribute('disabled')).toBe(false);
  fireEvent.click(defaultDialog.getByRole('button', { name: '取消' }));
  await waitFor(() => expect(screen.queryByRole('dialog', { name: '更改默认级别' })).toBeNull());
  expect(readUserTaskDefaults().permission).toBe('on_risk');

  const preferenceStorage = window.localStorage.getItem(userTaskDefaultsStorageKey);
  onTestFinished(() => {
    if (preferenceStorage === null) window.localStorage.removeItem(userTaskDefaultsStorageKey);
    else window.localStorage.setItem(userTaskDefaultsStorageKey, preferenceStorage);
  });
  fireEvent.click(changeDefault);
  defaultDialog = within(await screen.findByRole('dialog', { name: '更改默认级别' }));
  fireEvent.click(defaultDialog.getByRole('radio', { name: '变更前确认' }));
  const storageWrite = vi.spyOn(Storage.prototype, 'setItem').mockImplementationOnce(() => {
    throw new DOMException('Storage is full', 'QuotaExceededError');
  });
  fireEvent.click(defaultDialog.getByRole('button', { name: '保存' }));
  storageWrite.mockRestore();
  expect(defaultDialog.getByRole('alert').textContent).toContain('默认级别保存失败');
  expect(defaultCard()).toBe(cards[2]);
  fireEvent.click(defaultDialog.getByRole('button', { name: '保存' }));
  await waitFor(() => expect(screen.queryByRole('dialog', { name: '更改默认级别' })).toBeNull());
  expect(defaultCard()).toBe(cards[1]);
  expect(cards[1].hasAttribute('data-default')).toBe(true);
  expect(cards[2].hasAttribute('data-default')).toBe(false);
  expect(readUserTaskDefaults().permission).toBe('on_demand');
  expect(JSON.parse(window.localStorage.getItem(userTaskDefaultsStorageKey)!).permission).toBe(
    'on_demand'
  );
  expect(screen.getByText('/permission')).toBeTruthy();
  expect(screen.queryByText('查看授权记录')).toBeNull();
  const origin = screen.getByLabelText('location').textContent;
  fireEvent.click(await screen.findByRole('button', { name: '权限许可的更多操作' }));
  const menu = within(await screen.findByRole('menu'));
  expect(menu.getAllByRole('menuitem').map((item) => item.textContent)).toEqual([
    '查看详情',
    '查看授权记录',
    '卸载'
  ]);
  fireEvent.click(menu.getByRole('menuitem', { name: '查看授权记录' }));
  expect(screen.getByLabelText('location').textContent).toBe('/permission-control');
  const { marketReturnTo } = JSON.parse(screen.getByLabelText('navigation-state').textContent!);
  expect(marketReturnTo.pathname + marketReturnTo.search).toBe(origin);
  view.unmount();
  mount('/market/plugins?q=权限');
  const control = await screen.findByRole('switch', { name: '启用 权限许可', checked: true });
  expect(control.hasAttribute('disabled')).toBe(false);
  expect(control.closest('li')?.querySelector('.plugin-catalog-status')).toBeNull();
  vi.mocked(pluginApiCommand).mockImplementationOnce(async () => {
    installation.observedState = 'installed_disabled';
    installation.controlVersion++;
    return {} as never;
  });
  fireEvent.click(control);
  await screen.findByRole('switch', { name: '启用 权限许可', checked: false });
  expect(pluginApiCommand).toHaveBeenCalledWith(
    `/api/v1/standard-plugins/installations/${installation.id}/disable`,
    { expectedControlVersion: 2 }
  );
  fireEvent.click(screen.getByRole('button', { name: '权限许可的更多操作' }));
  fireEvent.click(await screen.findByRole('menuitem', { name: '卸载' }));
  vi.mocked(pluginApiCommand).mockImplementationOnce(async () => {
    installation.observedState = 'tombstoned';
    installation.controlVersion++;
    return {} as never;
  });
  const confirm = await screen.findByRole('dialog', { name: '卸载「权限许可」？' });
  fireEvent.click(within(confirm).getByRole('button', { name: '卸载' }));
  expect(await screen.findByRole('button', { name: '安装权限许可' })).toBeTruthy();
  expect(pluginApiCommand).toHaveBeenCalledWith(
    `/api/v1/standard-plugins/installations/${installation.id}/revoke`,
    { expectedControlVersion: 3 }
  );
});

it('opens the canonical authorization entry from a previous implementation detail link', async () => {
  const module = '@keeco/connections/auth-device-code';
  const entryId = 'keeco-connections-auth-device-code';
  const implementationKey = JSON.stringify(['host', 'fiber', entryId, module]);
  const fallback = vi.mocked(pluginApiGet).getMockImplementation()!;
  vi.mocked(pluginApiGet).mockImplementation(async (path, options) => {
    if (path.endsWith('/cordis'))
      return {
        items: [
          {
            key: JSON.stringify(['host', 'entry', entryId, module]),
            implementationKey,
            module,
            entryId,
            name: '设备码授权',
            state: 'loaded'
          }
        ]
      } as never;
    return fallback(path, options);
  });
  mount('/market/plugins?' + new URLSearchParams({ plugin: 'cordis:' + implementationKey }));
  expect(await screen.findByRole('heading', { name: '设备码授权' })).toBeTruthy();
  expect(screen.getByText(entryId)).toBeTruthy();
});
it('shows one Feishu application for its nested modules and preserves purpose, module search and detail links', async () => {
  const pkg = {
    originalVersion: '1',
    components: [{ id: 'host', name: 'host', kind: 'bundle-host' }],
    packageId: id(51),
    packageKey: '@keeco/plugins/feishu',
    digest: 'digest-a',
    hostKey: 'feishu',
    publicActions: [{ id: 'docs.read', title: '读取文档', description: '读取文档' }],
    declaredCapabilities: [
      {
        kind: 'connector',
        id: 'docs.read',
        title: '读取文档',
        description: '读取文档',
        permissions: []
      }
    ],
    name: '飞书'
  };
  const owner = { key: pkg.packageKey, digest: pkg.digest };
  const moduleName = '@keeco/plugins/feishu/documents';
  const items = [
    {
      key: 'root',
      entryId: 'keeco-feishu',
      module: '@keeco/plugins/feishu',
      name: '飞书',
      state: 'loaded',
      package: owner
    },
    {
      key: 'docs',
      module: moduleName,
      name: moduleName,
      parent: 'keeco-feishu / provider',
      state: 'loaded',
      package: owner
    },
    { key: 'conn', module: 'keeco-cursor-connection', name: 'Cursor 连接', state: 'loaded' },
    { key: 'monitor', module: '@keeco/monitor', name: '运行监测', state: 'other-host' },
    {
      key: 'old',
      module: 'other-release',
      name: '另一个版本的模块',
      state: 'not-loaded',
      package: { ...owner, digest: 'old-release' }
    }
  ];
  const fallback = vi.mocked(pluginApiGet).getMockImplementation()!;
  vi.mocked(pluginApiGet).mockImplementation(async (path, options) => {
    if (path.endsWith('/cordis')) return { items } as never;
    if (path.endsWith('/packages')) return { packages: [pkg] } as never;
    return fallback(path, options);
  });
  mount('/market/plugins?group=cordis');
  const library = within(await screen.findByLabelText('插件库'));
  const feishu = await library.findByRole('link', { name: /飞书/ });
  expect(feishu.closest('.capability-list')?.getAttribute('data-layout')).toBe('grid');
  expect(library.getAllByRole('link')).toHaveLength(1);
  expect(screen.getByText('共 1 个插件')).toBeTruthy();
  expect(vi.mocked(pluginApiGet).mock.calls.some(([path]) => path.endsWith('/cordis'))).toBe(false);
  const categories = within(screen.getByRole('group', { name: '插件目录' }));
  expect(categories.queryByRole('button', { name: 'Cordis 插件' })).toBeNull();
  const search = screen.getByRole('textbox', { name: '搜索插件' });
  fireEvent.change(search, { target: { value: '运行监测' } });
  expect(await screen.findByText('没有匹配的插件')).toBeTruthy();
  fireEvent.click(categories.getByRole('button', { name: '应用' }));
  fireEvent.change(search, { target: { value: 'other-release' } });
  expect(screen.queryByRole('link', { name: /飞书/ })).toBeNull();
  fireEvent.change(search, { target: { value: moduleName } });
  await waitFor(() => expect(library.getAllByRole('link')).toHaveLength(1));
  fireEvent.click(library.getByRole('link', { name: /飞书/ }));
  fireEvent.click(screen.getByRole('button', { name: '飞书的更多操作' }));
  fireEvent.click(await screen.findByRole('menuitem', { name: '查看详情' }));
  expect(await screen.findByRole('heading', { name: '功能概览' })).toBeTruthy();
  const section = (await screen.findByRole('heading', { name: '运行模块' })).closest('section')!;
  expect(within(section).getAllByRole('link')).toHaveLength(2);
  fireEvent.click(within(section).getByRole('link', { name: moduleName }));
  expect(await screen.findByText('keeco-feishu / provider')).toBeTruthy();
  expect(screen.getByRole('link', { name: '飞书' }).getAttribute('href')).toContain(
    'digest=digest-a'
  );
  fireEvent.click(screen.getByRole('button', { name: '返回插件详情' }));
  expect(await screen.findByRole('heading', { name: '飞书' })).toBeTruthy();
  await waitFor(() =>
    expect(document.activeElement).toBe(screen.getByRole('list', { name: '运行模块' }))
  );
  fireEvent.click(within(screen.getByRole('dialog')).getByRole('button', { name: /close|关闭/i }));
  fireEvent.click(screen.getByRole('button', { name: '返回插件目录' }));
  expect(
    within(screen.getByRole('group', { name: '插件目录' })).getByRole('button', {
      name: '应用',
      pressed: true
    })
  ).toBeTruthy();
  expect((screen.getByRole('textbox', { name: '搜索插件' }) as HTMLInputElement).value).toBe(
    moduleName
  );
});
it('keeps saved host module links navigable while hiding runtime-only rows from search', async () => {
  const items = [
    { key: 'auth', module: '@keeco/connections/auth-cli', name: '命令行授权', state: 'loaded' },
    { key: 'memory', module: '@keeco/plugins/memory', name: '记忆服务', state: 'loaded' },
    {
      key: 'context',
      module: 'memory-context',
      name: '记忆上下文',
      state: 'loaded',
      parent: 'KeeCoMem / LinkeeMem',
      rootKey: 'memory'
    }
  ];
  const fallback = vi.mocked(pluginApiGet).getMockImplementation()!;
  vi.mocked(pluginApiGet).mockImplementation((path, options) =>
    path.endsWith('/cordis') ? Promise.resolve({ items } as never) : fallback(path, options)
  );
  mount('/market/plugins?plugin=cordis%3Amemory&q=memory-context');
  const list = within(await screen.findByRole('list', { name: '运行模块' }));
  fireEvent.click(list.getByRole('link', { name: '记忆上下文' }));
  expect(await screen.findByRole('heading', { name: '记忆上下文' })).toBeTruthy();
  fireEvent.click(screen.getByRole('button', { name: '返回插件详情' }));
  expect(await screen.findByRole('heading', { name: '记忆服务' })).toBeTruthy();
  await waitFor(() =>
    expect(document.activeElement).toBe(screen.getByRole('list', { name: '运行模块' }))
  );
  fireEvent.click(screen.getByRole('button', { name: '返回插件目录' }));
  expect((await screen.findByRole<HTMLInputElement>('textbox', { name: '搜索插件' })).value).toBe(
    'memory-context'
  );
  expect(await screen.findByText('没有匹配的插件')).toBeTruthy();
});
it('carries a plugin update from the category to the installed shortcut, card and update control', async () => {
  const latest = {
    packageKey: 'sample',
    packageId: id(930),
    digest: 'new-revision',
    name: '示例插件',
    originalVersion: '2.0',
    components: []
  };
  const previous = {
    ...latest,
    packageId: id(931),
    digest: 'old-revision',
    originalVersion: '1.0'
  };
  const other = { ...latest, packageKey: 'other', packageId: id(932), name: '另一个插件' };
  let installed = previous;
  const fallback = vi.mocked(pluginApiGet).getMockImplementation()!;
  vi.mocked(pluginApiGet).mockImplementation(async (path, options) => {
    if (path.endsWith('/updates'))
      return { packageKeys: installed === previous ? [latest.packageKey] : [] } as never;
    if (path.endsWith('/packages')) return { packages: [latest, previous, other] } as never;
    if (path.endsWith('/installations'))
      return [installed, other].map((revision, index) => ({
        revision,
        installation: {
          id: id(933 + index),
          packageId: revision.packageId,
          observedState: 'installed_disabled',
          controlVersion: 2
        }
      })) as never;
    return fallback(path, options);
  });
  vi.mocked(pluginApiCommand).mockImplementation(async () => {
    installed = latest;
    return {} as never;
  });

  mount('/market/skills');
  const categories = within(screen.getByRole('navigation', { name: '能力分类' }));
  const plugins = categories.getByRole('link', { name: '插件' });
  expect(await within(plugins).findByTitle('1 个插件可更新')).toBeTruthy();
  expect(categories.getAllByTitle('1 个插件可更新')).toHaveLength(1);
  fireEvent.click(plugins);

  const shortcuts = within(await screen.findByRole('navigation', { name: '已安装插件' }));
  const cards = within(screen.getByLabelText('插件库'));
  for (const list of [shortcuts, cards]) {
    expect(within(list.getByRole('link', { name: /示例插件/ })).getByText('有更新')).toBeTruthy();
    expect(within(list.getByRole('link', { name: /另一个插件/ })).queryByText('有更新')).toBeNull();
  }
  fireEvent.click(shortcuts.getByRole('link', { name: /示例插件/ }));
  const heading = await screen.findByRole('heading', { name: '示例插件' });
  expect(within(heading.closest('header')!).getByText('有更新')).toBeTruthy();
  fireEvent.click(await screen.findByRole('button', { name: '更新' }));
  expect(pluginApiCommand).toHaveBeenCalledWith(
    `/api/v1/standard-plugins/installations/${id(933)}/upgrade`,
    { expectedControlVersion: 2, targetPackageId: latest.packageId }
  );
  await waitFor(() => expect(screen.queryByText('有更新')).toBeNull());
  expect(screen.queryByTitle('1 个插件可更新')).toBeNull();
});

it('groups plugins by declared section and shows only declared tags on directory cards', async () => {
  const pkg = { packageId: id(31), digest: 'digest', originalVersion: '1.0', components: [] };
  const applications = [
    ['agenda', '日程'],
    ['calendar', '系统日历'],
    ['directory', '通讯录'],
    ['documents', 'Office'],
    ['knowledge-subscription', '知识订阅'],
    ['meeting', '会议']
  ].map(([hostKey, name]) => ({
    ...pkg,
    hostKey,
    packageKey: '@keeco/plugins/' + hostKey,
    section: 'builtin',
    name
  }));
  const commands = ['ask', 'plan', 'execute', 'goal', 'compact'].map((id) => ({
    ...pkg,
    packageKey: 'keeco-command-' + id,
    name: '/' + id,
    command: '/' + id,
    components: [{ id, name: id, kind: 'session-command' }]
  }));
  const packages = [
    {
      ...pkg,
      packageKey: 'external-klein',
      name: '灵玑•Klein',
      publisher: 'KeeCo',
      tags: ['官方', 'Linkee', '灵玑专区', 'Klein app plugins', '工具']
    },
    { ...pkg, packageKey: '@keeco/plugins/klein', digest: 'other-content', name: '灵玑•Klein' },
    { ...pkg, packageKey: '@keeco/plugins/klein', hostKey: 'klein' },
    { ...pkg, packageKey: '@keeco/plugins/whiteboard', hostKey: 'whiteboard', name: '白板' },
    {
      ...pkg,
      packageKey: 'managed-connector',
      builtin: 'managed-connector',
      section: 'linkee',
      name: '托管连接器'
    },
    {
      ...pkg,
      packageKey: 'plane',
      generatedBy: 'Klein',
      name: 'Plane',
      features: [{ key: 'run_workflow', name: 'Plane', summary: '' }]
    },
    ...[
      ['github', 'GitHub'],
      ['gitee', 'Gitee'],
      ['tencent-meeting', '腾讯会议'],
      ['feishu', '飞书'],
      ['http-request', '示例服务']
    ].map(([hostKey, name]) => ({
      ...pkg,
      packageKey: '@keeco/plugins/' + hostKey,
      icon: hostKey === 'github' ? undefined : '/supplied/' + hostKey + '.png',
      hostKey,
      name
    })),
    {
      ...pkg,
      packageKey: '@keeco/plugins/linkee-community',
      hostKey: 'linkee-community',
      name: '灵玑社区',
      developer: 'KeeCo',
      localizedTags: {
        'zh-CN': ['灵玑', '社区', '作品分享'],
        en: ['LinkeeOS', 'Community', 'Sharing']
      }
    }
  ];
  vi.mocked(pluginApiGet).mockImplementation(async (path) => {
    if (path === '/api/v1/plugin-resources/items') return [] as never;
    if (path.endsWith('/packages'))
      return {
        packages: [...packages, ...applications, ...commands],
        builtins: [
          {
            key: 'memory',
            packageKey: 'linkeemem',
            name: 'LinkeeMem',
            digest: 'memory-supply',
            version: '0.1.0',
            localizedTags: { 'zh-CN': ['灵玑', '共享记忆'], en: ['LinkeeOS', 'Shared memory'] },
            components: [
              { id: 'skill:linkeemem', name: 'linkeemem', kind: 'agent-skill' },
              { id: 'mcp:linkeemem', name: 'linkeemem', kind: 'mcp-server' }
            ]
          }
        ]
      } as never;
    if (path.endsWith('/installations'))
      return [
        {
          installation: { id: id(35), observedState: 'installed_disabled', controlVersion: 1 },
          revision: packages[2]
        },
        {
          installation: { id: id(36), observedState: 'releasing', controlVersion: 2 },
          revision: { ...packages[4], digest: 'prior-release' },
          managedRevisionDigest: 'digest'
        },
        ...packages.slice(6, -1).map((revision, index) => ({
          installation: { id: id(40 + index), observedState: 'active' },
          revision
        }))
      ] as never;
    return { import: false, catalog: true } as never;
  });
  mount('/market/plugins');
  const library = await screen.findByLabelText('插件库');
  expect(
    within(library)
      .getAllByRole('heading')
      .map((h) => h.textContent)
  ).toEqual(['灵玑OS', '内置', '应用', '指令', 'Klein', '其他']);
  const section = (title: string) =>
    within(library).getByRole('heading', { name: title }).closest('section')!;
  const apps = section('应用');
  const commandSection = section('指令');
  const linkee = section('灵玑OS');
  const klein = section('Klein');
  const other = section('其他');
  for (const { name } of applications)
    expect(within(apps).getByRole('link', { name: new RegExp('^' + name) })).toBeTruthy();
  for (const { name } of commands)
    expect(within(commandSection).getByRole('link', { name: new RegExp('^' + name) })).toBeTruthy();
  const memoryPlugin = within(linkee).getByRole('link', { name: /LinkeeMem/ });
  expect(memoryPlugin.getAttribute('href')).toBe('/market/plugins?plugin=linkeemem');
  expect(within(memoryPlugin).getByText('灵玑')).toBeTruthy();
  expect(within(memoryPlugin).getByText('共享记忆')).toBeTruthy();
  const communityPlugin = within(linkee).getByRole('link', { name: /^灵玑社区/ });
  expect(within(communityPlugin).queryByText('KeeCo')).toBeNull();
  expect(within(communityPlugin).getByText('灵玑')).toBeTruthy();
  expect(within(communityPlugin).getByText('社区')).toBeTruthy();
  expect(within(communityPlugin).getByText('作品分享')).toBeTruthy();
  expect(within(section('内置')).getByRole('link', { name: /白板/ })).toBeTruthy();
  const imported = within(other).getByRole('link', { name: /灵玑•Klein/ });
  expect(imported.querySelector('img')?.getAttribute('src')).toBe(capabilityMarks.plugin);
  expect(within(imported).queryByText('KeeCo')).toBeNull();
  expect(within(imported).queryByText('灵玑')).toBeNull();
  expect(within(imported).queryByText('Klein 生成')).toBeNull();
  expect(within(imported).queryByText('工具')).toBeNull();
  const kleinPlugin = within(klein).getByRole('link', { name: /Plane/ });
  expect(within(kleinPlugin).queryByText('Klein 生成')).toBeNull();
  const shortcuts = screen.getByRole('navigation', { name: '已安装插件' });
  for (const [name, logo] of [
    ['GitHub', capabilityMarks.plugin],
    ['Gitee', '/supplied/gitee.png'],
    ['腾讯会议', '/supplied/tencent-meeting.png']
  ] as const) {
    const card = within(apps!).getByRole('link', { name: new RegExp(name) });
    const shortcut = within(shortcuts).getByRole('link', { name });
    for (const link of [card, shortcut]) {
      expect(link.querySelector('img')?.getAttribute('src')).toBe(logo);
    }
  }
  expect(within(library).getByRole('link', { name: /示例服务/ })).toBeTruthy();
  expect(within(linkee).getByRole('switch', { name: '启用 Klein', checked: false })).toBeTruthy();
  expect(within(klein).queryByRole('switch', { name: '启用 Klein' })).toBeNull();
  const releasing = within(linkee).getByRole('switch', { name: '启用 托管连接器', checked: false });
  expect(releasing.hasAttribute('disabled')).toBe(true);
  expect(within(library).queryByText('已安装其他版本')).toBeNull();
  fireEvent.click(memoryPlugin);
  expect(await screen.findByRole('heading', { name: 'LinkeeMem' })).toBeTruthy();
  expect(screen.getByRole('heading', { name: '技能' })).toBeTruthy();
  expect(screen.queryByRole('link', { name: 'MCP 注册中心' })).toBeNull();
  fireEvent.click(screen.getByRole('button', { name: '返回插件目录' }));
  fireEvent.click(
    (
      await within(screen.getByLabelText('插件库')).findByText('Klein', { selector: 'strong' })
    ).closest('a')!
  );
  const header = (await screen.findByRole('heading', { name: 'Klein' })).closest('header')!;
  expect(within(header).getByText('灵玑')).toBeTruthy();
  fireEvent.click(screen.getByRole('button', { name: '返回插件目录' }));
  fireEvent.click(
    within(screen.getByRole('group', { name: '插件目录' })).getByRole('button', { name: '已安装' })
  );
  expect(screen.queryByText('LinkeeMem')).toBeNull();
  expect(within(library).getByRole('link', { name: /示例服务/ })).toBeTruthy();
  const filters = within(screen.getByRole('group', { name: '插件目录' }));
  fireEvent.click(filters.getByRole('button', { name: '指令' }));
  expect(filters.getByRole('button', { name: '指令', pressed: true })).toBeTruthy();
  await waitFor(() => {
    const filtered = within(screen.getByLabelText('插件库'));
    expect(filtered.getAllByRole('link')).toHaveLength(commands.length);
    expect(filtered.queryByRole('heading', { name: '应用' })).toBeNull();
  });
});
it.each([
  { form: 'pairs', localizedTags: [{ 'zh-CN': '字符统计', en: 'Character counts' }] },
  {
    form: 'locale lists',
    localizedTags: { 'zh-CN': ['字符统计', '文本'], en: ['Character counts'] }
  }
])(
  'uses the declared section and searches app-defined tags from $form',
  async ({ localizedTags }) => {
    const pkg = {
      packageId: id(81),
      packageKey: 'text-kit',
      digest: 'text-kit-digest',
      components: [],
      name: 'Text kit',
      purpose: 'content',
      section: 'apps',
      localizedTags
    };
    const fallback = vi.mocked(pluginApiGet).getMockImplementation()!;
    vi.mocked(pluginApiGet).mockImplementation((path, options) =>
      path.endsWith('/packages')
        ? Promise.resolve({ packages: [pkg] } as never)
        : fallback(path, options)
    );
    mount('/market/plugins?group=apps&q=Character+counts');
    const row = await screen.findByRole('link', { name: /Text kit/ });
    expect(within(row).getByText('字符统计')).toBeTruthy();
    const language = i18n.language;
    try {
      await act(async () => {
        await i18n.changeLanguage('en-US');
      });
      expect(screen.getByRole('heading', { name: 'Apps' })).toBeTruthy();
      expect(within(row).getByText('Character counts')).toBeTruthy();
      expect(within(row).queryByText('字符统计')).toBeNull();
    } finally {
      await act(async () => {
        await i18n.changeLanguage(language);
      });
    }
  }
);
it.each(['form', 'chat', 'custom source'])(
  'starts the knowledge subscription assistant and configures a plan via %s',
  async (entry) => {
    const pkg = {
      packageId: id(31),
      packageKey: '@keeco/plugins/knowledge-subscription',
      hostKey: 'knowledge-subscription',
      name: '知识订阅',
      summary: '知识订阅助手按你选择的新闻来源和关注点生成简报，并附上原文链接。',
      digest: 'shipped',
      originalVersion: '0.5.0',
      components: []
    };
    let enabled = false;
    const plans: object[] = [];
    const sources = ['量子位'];
    vi.mocked(pluginApiCommand).mockImplementation(async (path, body) => {
      if (path.endsWith('/enable')) {
        enabled = true;
        return {} as never;
      }
      if (path.endsWith('/sources/preview'))
        return {
          listing: 'https://journal.example.org/news',
          articles: [{ title: '本期文章', url: 'https://journal.example.org/article' }]
        } as never;
      if (path.endsWith('/sources')) {
        sources.push('期刊');
        return { name: '期刊' } as never;
      }
      const plan = { ...(body as object), id: id(34), version: 1 };
      plans.push(plan);
      return plan as never;
    });
    vi.mocked(pluginApiGet).mockImplementation(async (path) => {
      if (path === '/api/v1/knowledge-subscription/plans')
        return { sources, plans, videoAvailable: true } as never;
      if (path.endsWith('/packages')) return { packages: [pkg] } as never;
      if (path === '/api/v1/standard-plugins/installations')
        return [
          {
            installation: {
              id: id(32),
              observedState: enabled ? 'active' : 'installed_disabled',
              controlVersion: 1
            },
            revision: pkg,
            control: { phase: 'idle', acquisitions: [] }
          }
        ] as never;
      if (path.endsWith('/capabilities')) return { import: true, catalog: true } as never;
      return [] as never;
    });
    mount('/market/plugins?q=知识订阅助手');
    const library = await screen.findByLabelText('插件库');
    const link = await within(library).findByRole('link', { name: /知识订阅/ });
    fireEvent.click(link);
    const onboarding = await screen.findByRole('region', { name: '订阅方案' });
    fireEvent.click(within(onboarding).getByRole('button', { name: '启用知识订阅' }));
    const createPlan = await screen.findByRole('button', { name: '新建方案' });
    await waitFor(() => expect(createPlan.matches(':disabled')).toBe(false));
    if (entry === 'chat') {
      fireEvent.click(screen.getByRole('button', { name: '在会话中配置' }));
      expect(screen.getByLabelText('location').textContent).toBe('/session');
      expect(JSON.parse(screen.getByLabelText('navigation-state').textContent!)).toMatchObject({
        sessionPlugins: [
          {
            cordis: { sourceNamespace: 'bundled', packageKey: 'knowledge-subscription' },
            operations: [
              'knowledge.plans.list',
              'knowledge.plans.save',
              'knowledge.sources.preview',
              'knowledge.sources.add',
              'knowledge.speech.get',
              'knowledge.speech.save'
            ]
          }
        ]
      });
      return;
    }
    fireEvent.click(createPlan);
    fireEvent.change(await screen.findByRole('textbox', { name: /方案名称/ }), {
      target: { value: '每周 AI' }
    });
    fireEvent.click(screen.getByRole('button', { name: '量子位' }));
    if (entry === 'custom source') {
      const editor = screen.getByRole('dialog', { name: '新建订阅方案' });
      fireEvent.click(within(editor).getByRole('button', { name: '添加来源' }));
      fireEvent.change(screen.getByLabelText(/栏目、RSS 或 Atom 网址/), {
        target: { value: 'https://journal.example.org/news' }
      });
      fireEvent.click(screen.getByRole('button', { name: '预览文章' }));
      expect(await screen.findByRole('link', { name: '本期文章' })).toBeTruthy();
      fireEvent.change(screen.getByLabelText(/来源名称/), { target: { value: '期刊' } });
      fireEvent.click(
        within(screen.getByRole('dialog', { name: '添加新闻来源' })).getByRole('button', {
          name: '添加来源'
        })
      );
      expect(
        (await screen.findByRole('button', { name: '期刊' })).getAttribute('aria-pressed')
      ).toBe('true');
    }
    fireEvent.click(screen.getByRole('button', { name: '保存' }));
    await waitFor(() =>
      expect(pluginApiCommand).toHaveBeenCalledWith('/api/v1/knowledge-subscription/plans', {
        name: '每周 AI',
        sources: entry === 'custom source' ? ['量子位', '期刊'] : ['量子位'],
        focus: ''
      })
    );
    fireEvent.click(await screen.findByRole('button', { name: '在会话中使用' }));
    expect(screen.getByLabelText('location').textContent).toBe('/session');
    expect(JSON.parse(screen.getByLabelText('navigation-state').textContent!)).toMatchObject({
      sessionPlugins: [
        {
          config: { planId: id(34) },
          operations: [
            'knowledge.brief',
            'knowledge.video',
            'knowledge.speech.get',
            'knowledge.speech.save'
          ]
        }
      ]
    });
  }
);
it('renders service contributions and installs them without a product-specific page', async () => {
  const pkg = {
    packageKey: 'sample-service',
    name: '示例服务',
    builtin: 'sample-service',
    digest: 'sample-digest',
    originalVersion: '1.0.0',
    packageId: id(28),
    servicePanel: {
      label: { 'zh-CN': '服务状态', en: 'Service status' },
      heading: '引擎服务',
      installHint: '安装后启动',
      failures: {}
    },
    components: []
  };
  let installed = false;
  vi.mocked(pluginApiGet).mockImplementation(async (path) => {
    if (path.endsWith('/packages'))
      return {
        packages: [pkg],
        builtins: [{ ...pkg, key: pkg.builtin, version: pkg.originalVersion }]
      } as never;
    if (path.endsWith('/standard-plugins/installations'))
      return (
        installed ? [{ revision: pkg, installation: { id: id(29), observedState: 'active' } }] : []
      ) as never;
    if (path.endsWith('/sample-service/server'))
      return {
        state: installed ? 'running' : 'stopped',
        workspace: '/local/sample-service/workspace',
        connection: { installationId: id(29), tools: 26 },
        view: {
          title: { 'zh-CN': '服务运行中', en: 'Service running' },
          detail: '服务在线',
          action: 'refresh',
          items: [{ id: 'sample', label: '测试服务', value: 'healthy' }]
        }
      } as never;
    if (path.startsWith('/api/v1/plugin-resources/')) return [] as never;
    return { import: false, catalog: true } as never;
  });
  vi.mocked(pluginApiCommand).mockImplementation(async (path) => {
    expect(path).toBe('/api/v1/standard-plugins/builtins/sample-service/install');
    installed = true;
    return {} as never;
  });
  mount('/market/plugins?plugin=sample-service');
  const install = await screen.findByRole('button', { name: '安装并启动服务' });
  expect(screen.queryByRole('button', { name: '安装插件' })).toBeNull();
  fireEvent.click(install);
  expect(await screen.findByRole('heading', { name: '服务运行中' })).toBeTruthy();
  const panel = within(screen.getByRole('region', { name: '服务状态' }));
  expect(panel.getByText('healthy')).toBeTruthy();
  expect(panel.queryByText('/local/sample-service/workspace')).toBeNull();
  expect(panel.queryByText(/MCP 工具（26）/)).toBeNull();
  expect(pluginApiCommand).toHaveBeenCalledTimes(1);
});
it('groups catalog and plugin read failures, keeps usable controls and retries only affected reads', async () => {
  const pkg = {
    packageKey: 'linkeemem',
    name: 'LinkeeMem',
    builtin: 'memory',
    digest: 'core-digest',
    originalVersion: '0.1.0',
    packageId: id(28),
    components: []
  };
  const failed = new Set([
    '/cordis',
    '/memory/server',
    '/mcp-registrations',
    '/plugin-resources/items'
  ]);
  const fallback = vi.mocked(pluginApiGet).getMockImplementation()!;
  vi.mocked(pluginApiGet).mockImplementation(async (path, options) => {
    if ([...failed].some((suffix) => path.endsWith(suffix))) throw new Error('unavailable');
    if (path.endsWith('/packages'))
      return {
        packages: [pkg],
        builtins: [{ ...pkg, key: 'memory', version: pkg.originalVersion }]
      } as never;
    if (path.endsWith('/memory/server')) return { state: 'stopped' } as never;
    if (path.endsWith('/mcp-registrations')) return { connections: [] } as never;
    return fallback(path, options);
  });

  await mountMemory('/market/plugins?plugin=linkeemem', 'keeco.memory');
  const summary = await screen.findByText('有 3 项内容加载失败');
  expect(screen.getAllByRole('alert')).toHaveLength(1);
  expect(screen.getAllByRole('button', { name: '重试' })).toHaveLength(1);
  expect(screen.getByRole('button', { name: /连接其他服务端/ })).toBeTruthy();
  expect(screen.queryByText('无法读取已发布的技能和智能体')).toBeNull();
  expect(summary.closest('details')?.open).toBe(false);
  fireEvent.click(summary);
  expect(summary.closest('details')?.open).toBe(true);
  expect(within(screen.getByRole('alert')).getByText('无法读取独立记忆库')).toBeTruthy();

  failed.delete('/cordis');
  failed.delete('/mcp-registrations');
  vi.mocked(pluginApiGet).mockClear();
  fireEvent.click(screen.getByRole('button', { name: '重试' }));
  await waitFor(() =>
    expect(screen.getByRole('alert').textContent).toContain('无法读取记忆服务状态')
  );
  await waitFor(() => expect(screen.queryByText('无法读取独立记忆库')).toBeNull());
  expect(
    vi
      .mocked(pluginApiGet)
      .mock.calls.map(([path]) => path.split('/').pop())
      .sort()
  ).toEqual(['cordis', 'mcp-registrations', 'server']);

  failed.clear();
  vi.mocked(pluginApiGet).mockClear();
  fireEvent.click(screen.getByRole('button', { name: '重试' }));
  await screen.findByText('记忆服务尚未启动');
  expect(screen.queryByRole('alert')).toBeNull();
  expect(pluginApiGet).toHaveBeenCalledTimes(1);
  expect(pluginApiCommand).not.toHaveBeenCalled();
});
it('starts the full local engine and shows its graph in the same workspace', async () => {
  const pkg = {
    packageKey: 'linkeemem',
    name: 'LinkeeMem',
    builtin: 'memory',
    digest: 'core-digest',
    originalVersion: '0.1.0',
    packageId: id(28),
    components: []
  };
  let running = false;
  const scopes = vi
    .spyOn(scopedMemoryApi, 'scopes')
    .mockResolvedValue([{ kind: 'personal', id: 'owner-one', label: '个人记忆', writable: true }]);
  vi.mocked(pluginApiGet).mockImplementation(async (path) => {
    if (path.endsWith('/packages'))
      return {
        packages: [pkg],
        builtins: [{ ...pkg, key: 'memory', version: pkg.originalVersion }]
      } as never;
    if (path === '/api/v1/standard-plugins/installations')
      return [
        { revision: pkg, installation: { id: id(29), observedState: 'installed_disabled' } }
      ] as never;
    if (path.endsWith('/mcp-registrations'))
      return {
        connections: running
          ? [
              {
                installationId: id(411),
                name: 'LinkeeMem',
                status: 'active',
                canBrowse: true,
                hostedMemory: true,
                access: {
                  sections: ['graph', 'memories', 'passages', 'experiences', 'skills'],
                  createExperience: true,
                  saveSkill: true
                }
              }
            ]
          : []
      } as never;
    if (path.endsWith('/memory/server'))
      return (
        running
          ? { state: 'running', origin: 'http://127.0.0.1:12345' }
          : { state: 'failed', reason: 'listener' }
      ) as never;
    if (path.startsWith('/api/v1/plugin-resources/')) return [] as never;
    return { import: false, catalog: true } as never;
  });
  vi.mocked(pluginApiCommand).mockImplementation(async (path, input) => {
    if (path.endsWith('/library-content'))
      return {
        view: 'graph',
        nodes: 2,
        edges: 1,
        node_types: { Person: 2 },
        relations: { knows: 1 }
      } as never;
    expect(path).toBe('/api/v1/standard-plugins/builtins/memory/install');
    expect(input).toMatchObject({ mode: 'server' });
    running = true;
    return { server: { state: 'running' } } as never;
  });
  await mountMemory('/market/plugins?plugin=linkeemem', 'keeco.memory');
  expect(await screen.findByText('对外服务启动失败')).toBeTruthy();
  expect(screen.queryByRole('heading', { name: '客户端' })).toBeNull();
  expect(scopes).not.toHaveBeenCalled();
  fireEvent.click(screen.getByRole('switch', { name: '启用本机记忆服务' }));
  const workspace = '/market/plugins?plugin=linkeemem&panel=memory';
  expect((await screen.findByRole('link', { name: '个人记忆' })).getAttribute('href')).toBe(
    workspace + '&section=personal&scope=owner-one'
  );
  expect(screen.getByLabelText('location').textContent).toBe(workspace);
  expect(screen.getAllByRole('tablist')).toHaveLength(1);
  fireEvent.click(screen.getByRole('tab', { name: '个人记忆' }));
  expect(screen.getByLabelText('location').textContent).toBe(workspace + '&section=personal');
  fireEvent.click(screen.getByRole('tab', { name: '关系图谱' }));
  expect(screen.getByLabelText('location').textContent).toBe(workspace + '&view=graph');
  expect(await screen.findByText('实体类型')).toBeTruthy();
  expect(screen.getAllByRole('tablist')).toHaveLength(1);
  expect(screen.queryByRole('button', { name: '连接其他服务端' })).toBeNull();
  expect(screen.getByLabelText('location').textContent).toBe(workspace + '&view=graph');
  scopes.mockRestore();
  expect(
    vi
      .mocked(pluginApiGet)
      .mock.calls.some(([path]) => path.startsWith('/api/v1/plugin-mcp/installations/'))
  ).toBe(false);
});
it('opens an authorized library view within LinkeeMem without an embedded engine UI binding', async () => {
  const connection = {
    canBrowse: true,
    access: { sections: ['graph', 'passages'], createExperience: false, saveSkill: false },
    installationId: id(411),
    name: '项目资料库',
    status: 'active'
  };
  vi.mocked(pluginApiGet).mockResolvedValue({ connections: [connection] });
  vi.mocked(pluginApiCommand).mockResolvedValue({ view: 'documents', items: [] });
  const workspace = '/market/plugins?plugin=linkeemem&panel=memory';
  const { runtime } = await mountMemory(workspace + '&view=passages', 'linkeemem');
  expect(await screen.findByText('库中暂无笔记或上传文档')).toBeTruthy();
  expect(screen.getByLabelText('location').textContent).toBe(
    workspace + '&library=' + connection.installationId + '&view=passages'
  );
  expect(screen.getByRole('tab', { name: '文档' }).getAttribute('aria-selected')).toBe('true');
  expect(screen.queryByRole('tab', { name: '经验' })).toBeNull();
  expect(screen.getByRole('link', { name: 'LinkeeMem' }).getAttribute('href')).toBe(
    '/market/plugins?plugin=linkeemem'
  );
  expect(pluginApiCommand).toHaveBeenCalledWith(
    '/api/v1/standard-plugins/mcp-registrations/' + connection.installationId + '/library-content',
    { view: 'documents' },
    { signal: expect.any(AbortSignal) }
  );
  await act(() => runtime.reconcile({ bindings: [] }));
  expect(await screen.findByText('插件已停用或暂不可用')).toBeTruthy();
  expect(screen.queryByRole('tab', { name: '文档' })).toBeNull();
  expect(screen.getByLabelText('location').textContent).toContain(
    'library=' + connection.installationId
  );
});
it.each([false, true])(
  'opens a service plugin and reflects its installation state (%s)',
  async (installed) => {
    let isInstalled = installed;
    const pkg = {
      packageId: id(60),
      packageKey: '@example/service',
      digest: 'old',
      name: '示例服务',
      originalVersion: '1.0',
      components: []
    };
    vi.mocked(pluginApiGet).mockImplementation(async (path) => {
      if (path.endsWith('/packages')) return { packages: [pkg] } as never;
      if (path === '/api/v1/standard-plugins/installations')
        return (
          isInstalled
            ? [
                {
                  revision: pkg,
                  installation: {
                    id: id(61),
                    packageId: pkg.packageId,
                    controlVersion: 3,
                    observedState: 'installed_disabled'
                  }
                }
              ]
            : []
        ) as never;
      if (path.startsWith('/api/v1/plugin-resources/')) return [] as never;
      return { import: false, catalog: true } as never;
    });
    mount('/market/plugins?plugin=' + encodeURIComponent(pkg.packageKey));
    if (installed) {
      expect(await screen.findByRole('switch', { name: '启用 示例服务' })).toBeTruthy();
      expect(screen.queryByRole('button', { name: '管理' })).toBeNull();
      expect(screen.queryByRole('button', { name: '安装插件' })).toBeNull();
      const header = screen.getByRole('heading', { name: pkg.name }).closest('header')!;
      fireEvent.click(within(header).getByRole('button', { name: '示例服务的更多操作' }));
      const menu = within(await screen.findByRole('menu'));
      expect(menu.queryByRole('menuitem', { name: '试用' })).toBeNull();
      fireEvent.click(menu.getByRole('menuitem', { name: '卸载' }));
      const confirm = await screen.findByRole('dialog', { name: '卸载「示例服务」？' });
      fireEvent.click(within(confirm).getByRole('button', { name: '取消' }));
      expect(pluginApiCommand).not.toHaveBeenCalled();
      fireEvent.click(screen.getByRole('button', { name: '返回插件目录' }));
      fireEvent.click(await screen.findByRole('button', { name: '示例服务的更多操作' }));
      fireEvent.click(await screen.findByRole('menuitem', { name: '卸载' }));
      vi.mocked(pluginApiCommand).mockImplementationOnce(async () => {
        isInstalled = false;
        return {} as never;
      });
      const dialog = await screen.findByRole('dialog', { name: '卸载「示例服务」？' });
      fireEvent.click(within(dialog).getByRole('button', { name: '卸载' }));
      expect(await screen.findByRole('button', { name: '安装示例服务' })).toBeTruthy();
      expect(pluginApiCommand).toHaveBeenCalledExactlyOnceWith(
        '/api/v1/standard-plugins/installations/' + id(61) + '/revoke',
        { expectedControlVersion: 3 }
      );
    } else {
      expect(
        (await screen.findByRole('button', { name: '安装插件' })).closest('header')
      ).toBeTruthy();
      expect(screen.queryByRole('switch', { name: /启用/ })).toBeNull();
    }
    expect(screen.queryByRole('heading', { name: '安装与启停' })).toBeNull();
  }
);

it('opens the personal Feishu account and read-only calendar permissions from the marketplace', async () => {
  const pkg = {
    packageKey: '@keeco/plugins/feishu',
    hostKey: 'feishu',
    packageId: id(72),
    name: '飞书',
    digest: 'feishu',
    components: [],
    calendarSource: id(76),
    capabilityGroups: [{ id: 'calendar', title: '日历', capabilities: ['calendar.list'] }],
    publicActions: [{ id: 'calendar.list', title: '查看日历', description: '查看日历' }],
    declaredCapabilities: [
      {
        id: 'calendar.list',
        kind: 'connector',
        title: '查看日历',
        description: '查看日历',
        permissions: []
      }
    ],
    declaredConnections: [{ id: 'feishu', title: '飞书', authMethods: ['device-code'] }]
  };
  const fallback = vi.mocked(pluginApiGet).getMockImplementation()!;
  vi.mocked(pluginApiGet).mockImplementation(async (path, options) => {
    if (path.endsWith('/packages')) return { packages: [pkg] } as never;
    if (path.endsWith('/feishu-calendar/installations')) return [] as never;
    if (path.endsWith('/feishu-calendar/items/' + pkg.calendarSource))
      return {
        item: { id: pkg.calendarSource, name: '飞书日历' },
        version: { id: id(77), manifest: {} },
        brandKey: 'feishu',
        installAvailable: true,
        installationHosts: ['desktop']
      } as never;
    if (path.endsWith('/installations'))
      return [
        {
          revision: pkg,
          installation: { id: id(73), packageId: pkg.packageId, observedState: 'active' }
        }
      ] as never;
    if (path.endsWith('/feishu-permissions'))
      return {
        identities: [],
        selectedId: null,
        account: null,
        platform: { status: 'unconnected' },
        features: []
      } as never;
    return fallback(path, options);
  });
  mount('/market/plugins?plugin=' + encodeURIComponent(pkg.packageKey));
  const accounts = within(await screen.findByRole('region', { name: '飞书账号' }));
  await accounts.findByRole('button', { name: '去认证' });
  expect(screen.queryByRole('button', { name: '连接应用身份' })).toBeNull();
  expect(screen.getByRole('heading', { name: '关于' })).toBeTruthy();
  expect(screen.queryByRole('heading', { name: '功能概览' })).toBeNull();
  expect(screen.queryByRole('tablist')).toBeNull();
  expect(screen.getByRole('switch', { name: '日历访问权限' })).toBeTruthy();
  expect(screen.getByText('查看日历')).toBeTruthy();
  expect(screen.queryByRole('dialog')).toBeNull();
  expect(pluginApiCommand).not.toHaveBeenCalled();
});

it('shows the declared operation and permissions before a package is installed', async () => {
  const pkg = {
    packageId: id(63),
    packageKey: '@example/text-kit',
    originalVersion: '1.0.0',
    digest: 'digest',
    name: '文字工具',
    purpose: 'content',
    components: [],
    declaredCapabilities: [
      {
        kind: 'tool',
        id: 'text.count',
        version: '1.0.0',
        title: '统计字符数',
        description: '按字符统计所选文件内容。',
        input: { type: 'object' },
        output: { type: 'integer' },
        effect: 'none',
        permissions: [{ resourceType: 'file', action: 'read' }]
      }
    ]
  };
  const fallback = vi.mocked(pluginApiGet).getMockImplementation()!;
  vi.mocked(pluginApiGet).mockImplementation(async (path, options) => {
    if (path.endsWith('/packages')) return { packages: [pkg] } as never;
    if (path.endsWith('/installations')) return [] as never;
    return fallback(path, options);
  });
  mount('/market/plugins?plugin=' + encodeURIComponent(pkg.packageKey));
  const title = await screen.findByText('统计字符数');
  expect(title.closest('li')?.textContent).toContain('统计字符数');
  expect(screen.queryByRole('tablist')).toBeNull();
  const contract = await screen.findByText('text.count');
  fireEvent.click(contract);
  const operation = contract.closest('li')!;
  await waitFor(() => expect(operation.querySelector('pre')).toBeTruthy());
  expect(operation.textContent).toContain('"action": "read"');
  expect(operation.textContent).toContain('"type": "integer"');
  expect(pluginApiCommand).not.toHaveBeenCalled();
});

it('lists declared permissions in the access panel without raw permission ids', async () => {
  const pkg = {
    packageId: id(90),
    packageKey: '@example/meeting-notes',
    originalVersion: '1.0.0',
    digest: 'meeting-notes',
    name: '会议',
    purpose: 'tasks',
    components: [],
    declaredPermissions: [
      {
        id: 'meeting.read',
        resourceType: 'meeting',
        title: '读取会议',
        description: '读取会议',
        group: '会议',
        effect: 'none'
      },
      {
        id: 'meeting.capture',
        resourceType: 'meeting',
        title: '录音和保存转写',
        description: '录音和保存转写',
        group: '会议',
        effect: 'idempotent',
        hosts: ['desktop']
      }
    ]
  };
  const fallback = vi.mocked(pluginApiGet).getMockImplementation()!;
  vi.mocked(pluginApiGet).mockImplementation(async (path, options) => {
    if (path.endsWith('/packages')) return { packages: [pkg] } as never;
    if (path.endsWith('/installations')) return [] as never;
    return fallback(path, options);
  });
  mount('/market/plugins?plugin=' + encodeURIComponent(pkg.packageKey));
  const panel = await screen.findByRole('button', { name: /操作授权/ });
  expect(panel.textContent).toContain('查看权限');
  expect(screen.queryByRole('heading', { name: '插件权限' })).toBeNull();
  fireEvent.click(panel);
  const dialog = await screen.findByRole('dialog');
  expect(within(dialog).getByText('读取会议')).toBeTruthy();
  expect(within(dialog).getByText('录音和保存转写')).toBeTruthy();
  expect(within(dialog).queryByText(/meeting\./)).toBeNull();
  expect(pluginApiCommand).not.toHaveBeenCalled();
});

it('counts and searches public actions across implementations, keeping internal interfaces out of the overview', async () => {
  const { DeclaredPluginCapabilities, DeclaredPluginContracts } =
    await import('./DeclaredPluginCapabilities');
  const operations = Array.from({ length: 10 }, (_, i) => ({
    kind: 'service' as const,
    entry: 'docs',
    version: '1.0.0',
    id: 'docs.read' + i,
    title: '读取资料 ' + i,
    description: '查看已选择的资料 ' + i,
    permissions: []
  }));
  const pkg = {
    packageKey: '@example/docs',
    packageId: id(63),
    originalVersion: '1.0.0',
    digest: 'test',
    components: [],
    declaredCapabilities: operations,
    publicActions: operations.slice(0, 8).map(({ id, title, description }, i) => ({
      id,
      title,
      description,
      ...(i === 0
        ? { requirements: '先选择资料库，并授权读取。', implementations: ['docs.read8'] }
        : {})
    })),
    capabilityGroups: [
      {
        id: 'docs',
        title: '团队文档',
        summary: '查看团队共享的资料。',
        capabilities: operations.slice(0, 7).map((c) => c.id)
      }
    ]
  };
  const view = render(<DeclaredPluginCapabilities pkg={pkg} />);
  const group = screen.getByRole('heading', { name: '团队文档' }).closest('section')!;
  expect(within(group).getByText('读取资料 0')).toBeTruthy();
  expect(within(group).getByText('先选择资料库，并授权读取。')).toBeTruthy();
  expect(within(group).queryByText('取决于当前宿主')).toBeNull();
  expect(within(group).queryByText('docs.read0')).toBeNull();
  expect(screen.getByText('其他功能')).toBeTruthy();
  expect(screen.getByText('8 项操作')).toBeTruthy();
  const search = screen.getByRole('textbox', { name: '搜索功能' });
  fireEvent.change(search, { target: { value: 'docs.read8' } });
  expect(screen.getByText('1 项操作')).toBeTruthy();
  expect(screen.getByText('读取资料 0')).toBeTruthy();
  expect(screen.queryByText('读取资料 8')).toBeNull();
  fireEvent.change(search, { target: { value: 'docs.read9' } });
  expect(screen.getByText('没有匹配的功能，请尝试其他关键词。')).toBeTruthy();
  view.rerender(<DeclaredPluginContracts pkg={pkg} />);
  fireEvent.click(screen.getByText('docs.read8'));
  expect(await screen.findByText('用于「读取资料 0」')).toBeTruthy();
  fireEvent.click(screen.getByText('docs.read9'));
  expect(await screen.findByText('此接口未单独发布为用户操作。')).toBeTruthy();
});

it('keeps a legacy Klein bookmark searchable and displays its source independently of purpose', async () => {
  const pkg = {
    packageId: id(32),
    packageKey: 'plane',
    originalVersion: '0.1.0',
    digest: 'digest',
    name: 'Plane',
    generatedBy: 'Klein',
    tags: ['灵玑', 'Klein', '任务与自动化'],
    components: []
  };
  vi.mocked(pluginApiGet).mockImplementation(async (path) => {
    if (path.endsWith('/packages')) return { packages: [pkg] } as never;
    if (path.endsWith('/installations')) return [] as never;
    return { import: true, catalog: true } as never;
  });
  mount('/market/plugins?group=klein-app&search=Klein');
  const row = await screen.findByRole('link', { name: /Plane/ });
  const categories = within(screen.getByRole('group', { name: '插件目录' }));
  expect(categories.getByRole('button', { name: 'Klein', pressed: true })).toBeTruthy();
  expect(screen.getByLabelText('location').textContent).toBe(
    '/market/plugins?group=klein&search=Klein'
  );
  fireEvent.click(categories.getByRole('button', { name: '全部' }));
  expect(within(row).queryByText('Klein 生成')).toBeNull();
  fireEvent.click(row);
  const header = (await screen.findByRole('heading', { name: 'Plane' })).closest('header')!;
  expect(within(header).getByText('Klein 生成')).toBeTruthy();
  expect(screen.getByText('用途').parentElement!.textContent).toContain('任务与自动化');
});
it('keeps a failed current plugin installation retryable without granting code trust', async () => {
  const pkg = {
    packageId: id(30),
    packageKey: '@example/current',
    originalVersion: '1.0.0',
    digest: `sha256:${'a'.repeat(64)}`,
    components: [{ id: 'host', name: 'Current plugin', kind: 'bundle-host' }]
  };
  vi.mocked(pluginApiGet).mockImplementation(async (path) => {
    if (path.endsWith('/packages')) return { packages: [pkg] } as never;
    if (path.endsWith('/installations')) return [] as never;
    return { import: true, catalog: true } as never;
  });
  vi.mocked(pluginApiCommand).mockRejectedValue(new Error('Isolated install failure'));
  mount(`/market/plugins?plugin=${encodeURIComponent(pkg.packageKey)}`);
  const install = await screen.findByRole('button', { name: '安装插件' });
  fireEvent.click(install);
  await screen.findByRole('alert');
  expect(pluginApiCommand).toHaveBeenCalledWith(
    '/api/v1/standard-plugins/installations',
    expect.objectContaining({ packageId: pkg.packageId, scopeKind: 'user' })
  );
  expect((install as HTMLButtonElement).disabled).toBe(false);
  expect(pluginApiCommand).toHaveBeenCalledTimes(1);
  expect(screen.queryByRole('button', { name: '信任此版本' })).toBeNull();
  fireEvent.click(install);
  await waitFor(() => expect(pluginApiCommand).toHaveBeenCalledTimes(2));
  expect(
    vi
      .mocked(pluginApiCommand)
      .mock.calls.every(([path]) => path === '/api/v1/standard-plugins/installations')
  ).toBe(true);
});

it('keeps an existing installed-catalog bookmark usable across both views', async () => {
  mount('/market/mcp?section=installed&search=文档');
  const nav = within(await screen.findByRole('group', { name: 'MCP 目录' }));
  expect(nav.queryByRole('button', { name: /已安装|灵玑社区/ })).toBeNull();
  fireEvent.click(nav.getByRole('button', { name: '发现 MCP' }));
  expect(nav.getByRole('button', { name: '发现 MCP' }).getAttribute('aria-pressed')).toBe('true');
  expect(screen.queryByRole('button', { name: /授权并检测/ })).toBeNull();
  fireEvent.click(nav.getByRole('button', { name: /最近调用来源/ }));
  expect(await screen.findByText('尚无调用记录')).toBeTruthy();
  expect(screen.getByLabelText('location').textContent).toContain('search=');
});

it('filters recent MCP calls by the directions present in the registry', async () => {
  const fallback = vi.mocked(pluginApiGet).getMockImplementation()!;
  vi.mocked(pluginApiGet).mockImplementation(async (path, options) => {
    if (path.endsWith('/mcp-registry'))
      return {
        entries: [],
        local: {
          sources: [],
          listeners: [],
          calls: [
            {
              id: id(70),
              client: 'test client',
              server: 'registry',
              tool: 'read-note',
              outcome: 'success',
              at: '2026-11-01T10:00:00Z'
            }
          ]
        },
        outbound: [
          {
            id: id(71),
            connectionId: 'connector',
            tool: 'find-note',
            state: 'sent',
            at: '2026-11-01T10:01:00Z'
          }
        ]
      } as never;
    return fallback(path, options);
  });
  mount('/market/mcp?view=calls&q=note');
  const tags = within(await screen.findByRole('group', { name: '调用方向' }));
  fireEvent.click(tags.getByRole('button', { name: '入站' }));
  expect(screen.getByText('read-note')).toBeTruthy();
  expect(screen.queryByText('find-note')).toBeNull();
  fireEvent.click(tags.getByRole('button', { name: '出站' }));
  expect(screen.getByText('find-note')).toBeTruthy();
  expect(screen.queryByText('read-note')).toBeNull();
});

it('runs a separate consented detection per card and retains results across searches and retries', async () => {
  const baseline = vi.mocked(pluginApiGet).getMockImplementation()!;
  vi.mocked(pluginApiGet).mockImplementation(async (path, options) =>
    path.endsWith('/mcp-registry')
      ? ({
          entries: [],
          local: {
            sources: [],
            calls: [],
            listeners: [],
            pluginClientNames: { cursor: ['keeco-own-grant'] }
          }
        } as never)
      : baseline(path, options)
  );
  mount('/market/mcp?view=discover');
  const cursor = within(await screen.findByRole('region', { name: 'Cursor' }));
  expect(screen.queryByRole('region', { name: 'Gemini CLI' })).toBeNull();
  expect(screen.queryByText('Kimi Work')).toBeNull();
  expect(screen.getByText('已安装 1 个')).toBeTruthy();
  expect(screen.getAllByRole('button', { name: /授权并检测/ })).toHaveLength(1);
  expect(pluginApiCommand).not.toHaveBeenCalled();
  fireEvent.click(screen.getByRole('button', { name: /显示其他/ }));
  expect(screen.queryByText('Kimi Work')).toBeNull();
  const gemini = within(screen.getByRole('region', { name: 'Gemini CLI' }));
  expect(screen.getAllByRole('button', { name: /授权并检测/ })).toHaveLength(8);
  expect(pluginApiCommand).not.toHaveBeenCalled();
  vi.mocked(pluginApiCommand).mockResolvedValueOnce({
    peers: [
      { name: 'keeco-own-grant', framework: 'cursor', transport: 'http', enabled: true },
      {
        name: 'lookup',
        framework: 'cursor',
        origin: 'https://tools.example',
        transport: 'http',
        enabled: true
      }
    ],
    found: true
  });
  fireEvent.click(cursor.getByRole('button', { name: /授权并检测/ }));
  expect(await cursor.findByText('lookup')).toBeTruthy();
  expect(cursor.queryByText('keeco-own-grant')).toBeNull();
  vi.mocked(pluginApiCommand).mockRejectedValueOnce(new Error('read failed'));
  fireEvent.click(gemini.getByRole('button', { name: /授权并检测/ }));
  expect(await gemini.findByRole('alert')).toBeTruthy();
  vi.mocked(pluginApiCommand).mockResolvedValueOnce({ peers: [], found: false });
  fireEvent.click(gemini.getByRole('button', { name: /重新检测/ }));
  expect(await gemini.findByText('未找到该框架的用户配置')).toBeTruthy();
  const input = screen.getByRole('textbox', { name: '搜索MCP' });
  fireEvent.change(input, { target: { value: 'Kimi Work' } });
  expect(screen.queryByText('Kimi Work')).toBeNull();
  fireEvent.change(input, { target: { value: 'lookup' } });
  expect(screen.queryByRole('region', { name: 'Gemini CLI' })).toBeNull();
  expect(screen.getByText('https://tools.example')).toBeTruthy();
  fireEvent.change(input, { target: { value: '' } });
  expect(await screen.findByText('未找到该框架的用户配置')).toBeTruthy();
  expect(vi.mocked(pluginApiCommand).mock.calls.map(([, body]) => body)).toEqual([
    { framework: 'cursor', consent: true },
    { framework: 'gemini-cli', consent: true },
    { framework: 'gemini-cli', consent: true }
  ]);
});

it('keeps a filtered plugin catalog when moving between details and settings, without running a prompt', async () => {
  const pkg = {
    packageId: id(31),
    packageKey: '@keeco/plugins/whiteboard',
    hostKey: 'whiteboard',
    name: '白板',
    summary: '整理图形',
    publisher: 'KeeCo',
    digest: 'sha256:test',
    originalVersion: '1.0',
    features: [],
    components: []
  };
  vi.mocked(pluginApiGet).mockImplementation(async (path) => {
    if (path.endsWith('/packages')) return { packages: [pkg] } as never;
    if (path.endsWith('/installations'))
      return [
        {
          revision: pkg,
          installation: {
            id: id(32),
            packageId: pkg.packageId,
            controlVersion: 1,
            observedState: 'active'
          },
          control: { phase: 'idle', acquisitions: [] }
        }
      ] as never;
    throw new ApiError(403, 'Forbidden');
  });
  mount('/market/plugins?view=installed&q=白板');
  const catalogRow = (await screen.findByText('整理图形')).closest('li')!;
  expect(within(catalogRow).getByRole('switch', { name: '启用 白板' })).toBeTruthy();
  expect(within(catalogRow).queryByRole('button', { name: '安装白板' })).toBeNull();
  fireEvent.click(within(catalogRow).getByRole('button', { name: '白板的更多操作' }));
  const menu = within(await screen.findByRole('menu'));
  expect(menu.getByRole('menuitem', { name: '试用' })).toBeTruthy();
  expect(menu.getByRole('menuitem', { name: '卸载' }).getAttribute('aria-disabled')).toBe('true');
  fireEvent.click(menu.getByRole('menuitem', { name: '查看详情' }));
  expect(await screen.findByRole('switch', { name: '启用 白板' })).toBeTruthy();
  expect(screen.queryByRole('button', { name: '管理' })).toBeNull();
  expect(screen.queryByRole('button', { name: '安装插件' })).toBeNull();
  expect(screen.queryByRole('button', { name: '立即试用' })).toBeNull();
  fireEvent.click(screen.getByRole('button', { name: '白板的更多操作' }));
  fireEvent.click(await screen.findByRole('menuitem', { name: '查看详情' }));
  expect(screen.getByRole('heading', { name: '关于' }).closest('footer')).toBe(
    document.activeElement
  );
  fireEvent.click(screen.getByRole('button', { name: '返回插件目录' }));
  expect(
    ((await screen.findByRole('textbox', { name: '搜索插件' })) as HTMLInputElement).value
  ).toBe('白板');
  expect(screen.getByText('整理图形').closest('a')!).toBe(document.activeElement);
  expect(pluginApiCommand).not.toHaveBeenCalled();
  fireEvent.click(screen.getByText('整理图形').closest('a')!);
  fireEvent.click(await screen.findByRole('button', { name: '白板的更多操作' }));
  fireEvent.click(await screen.findByRole('menuitem', { name: '试用' }));
  expect(screen.getByLabelText('location').textContent).toBe('/session');
  expect(screen.getByLabelText('navigation-state').textContent).toContain('launchPrompt');
  expect(pluginApiCommand).not.toHaveBeenCalled();
});

it.each([
  '/market',
  '/market/protocols',
  '/market/components',
  '/market/applications',
  '/settings/capabilities/applications'
])('opens the plugin library from %s', async (path) => {
  mount(path);
  const management = path.startsWith('/settings');
  await screen.findByRole('heading', { name: management ? '插件' : '插件目录' });
  expect(screen.getByLabelText('location').textContent).toBe(
    management ? '/settings/capabilities/plugins' : '/market/plugins'
  );
  expect(screen.queryByRole('link', { name: '应用' })).toBeNull();
  expect(screen.queryByRole('link', { name: '协议' })).toBeNull();
});
it.each([
  ['agents', 'agent-adapter'],
  ['mcp', 'mcp-server']
])('applies category ownership to %s', async (category, kind) => {
  vi.mocked(pluginApiGet).mockImplementation(async (path) => {
    if (path === '/api/v1/protocol-agents') return [] as never;
    if (path.endsWith('/mcp-registry')) return { entries: [] } as never;
    if (path.endsWith('/packages'))
      return {
        packages: ['agent-adapter', 'agent-skill', 'mcp-server'].map((value) => ({
          packageId: value,
          packageKey: value,
          digest: 'sha256:' + value,
          components: [{ id: value, name: value, kind: value }]
        }))
      } as never;
    if (path.endsWith('/installations') || path.endsWith('/frameworks')) return [] as never;
    return { import: true, catalog: true } as never;
  });
  mount('/market/' + category + (category === 'mcp' ? '?view=discover' : ''));
  await waitFor(() =>
    expect(pluginApiGet).toHaveBeenCalledWith(
      '/api/v1/standard-plugins/packages',
      expect.anything()
    )
  );
  expect(screen.queryByRole('link', { name: new RegExp(kind) })).toBeNull();
  expect(screen.queryByRole('link', { name: /agent-skill/ })).toBeNull();
  expect(pluginApiCommand).not.toHaveBeenCalled();
});

const memberBundle = {
  packageId: id(810),
  packageKey: 'accounting',
  name: '财务套件',
  originalVersion: '1.0',
  digest: 'old',
  contents: {
    tools: [],
    skills: [
      {
        key: 'review',
        slug: 'report-review',
        name: '报表核对',
        summary: '核对金额',
        instruction: '按行复核金额。'
      }
    ]
  },
  components: [
    { id: 'skill:review', kind: 'agent-skill', name: 'review' },
    { id: 'mcp:ledger', kind: 'mcp-server', name: 'ledger', displayName: '账本查询' },
    { id: 'mcp:tax', kind: 'mcp-server', name: '税率查询' }
  ]
};
function memberCatalog(externalSkills: InstalledSkillEntry[] = []) {
  const external = {
    ...memberBundle,
    packageId: id(815),
    packageKey: 'imported',
    name: 'Wrapper',
    contents: { tools: [], skills: [] },
    components: [{ id: 'skill:notes', kind: 'agent-skill', name: '整理笔记' }]
  };
  const published = (n: number, name: string) => ({
    item: { id: id(n), kind: 'skill', name, publisherName: '编辑部', summary: '' },
    version: { id: id(n + 10), label: '1.0', artifactDigest: 'market' }
  });
  vi.mocked(pluginApiGet).mockImplementation(async (path, options) => {
    if (path === '/api/v1/skill/installed')
      return {
        unavailable: [],
        data: [
          {
            name: '报表核对',
            description: '核对金额',
            state: 'partially_active',
            skillId: id(900),
            versions: [{ label: '1.0', selections: [{ skillId: id(900), revisionId: id(901) }] }],
            source: {
              kind: 'standard',
              installationId: id(812),
              packageId: id(810),
              packageKey: 'accounting',
              memberKey: 'review',
              slug: 'report-review',
              publisher: { name: '财务套件' }
            }
          },
          {
            name: '整理笔记',
            state: 'installed_disabled',
            skillId: null,
            versions: [],
            source: {
              kind: 'standard',
              installationId: id(816),
              packageId: id(815),
              packageKey: 'imported',
              memberKey: 'skill:notes',
              slug: 'notes',
              publisher: { name: 'Wrapper' },
              framework: 'Codex · my-tools'
            }
          },
          {
            name: '已装市场技能',
            state: 'active',
            skillId: id(910),
            versions: [],
            source: {
              kind: 'published',
              installationId: id(830),
              itemId: id(821),
              publisher: '编辑部',
              enterprise: false
            }
          },
          ...externalSkills
        ]
      } as never;
    if (path.endsWith('/packages'))
      return {
        packages: [
          {
            ...memberBundle,
            packageId: id(811),
            digest: 'new',
            contents: { tools: [], skills: [{ key: 'future', name: '新版技能', summary: '' }] },
            components: memberBundle.components.slice(1)
          },
          memberBundle,
          external
        ]
      } as never;
    if (path === '/api/v1/standard-plugins/installations')
      return [
        {
          installation: { id: id(812), observedState: 'partially_active' },
          revision: {
            ...memberBundle,
            components: memberBundle.components.map((c) => ({
              ...c,
              descriptor: { config: { type: 'streamable-http', url: 'https://example.org/mcp' } }
            }))
          },
          control: { phase: 'idle', acquisitions: [] },
          connectedComponentIds: options?.query?.inventory === 'mcp' ? ['mcp:ledger'] : []
        },
        {
          installation: { id: id(816), observedState: 'installed_disabled' },
          revision: external,
          skillOrigin: 'Codex · my-tools'
        }
      ] as never;
    if (path === '/api/v1/plugin-resources/items')
      return [published(820, '市场新技能'), published(821, '已装市场技能')] as never;
    if (path === '/api/v1/plugin-resources/installations')
      return [
        {
          id: id(830),
          itemId: id(821),
          realizationState: 'ready',
          admissionOpen: true,
          desiredState: 'enabled'
        }
      ] as never;
    if (path === '/api/self/v1/skill')
      return {
        data: [
          {
            id: id(850),
            name: '周报写作',
            key: 'creator.weekly',
            origin: 'unrecorded',
            createdByCurrentUser: true,
            latestRevisionNumber: 1,
            latestRevisionId: id(851),
            latestRevisionStatus: 'ready',
            latestRevisionRevoked: false,
            status: 'active'
          }
        ]
      } as never;
    if (path.endsWith('/frameworks/links')) return [] as never;
    if (path.endsWith('/approvals')) return { data: [] } as never;
    if (path.endsWith('/frameworks'))
      return [{ key: 'codex', label: 'Codex', projects: false }] as never;
    if (path.endsWith('/frameworks/origin/' + id(815)))
      return {
        origin: { framework: 'codex', scope: 'user', plugin: 'my-tools', path: '/skills/notes' }
      } as never;
    return { import: false, catalog: true } as never;
  });
}

it('lists independently created, imported and published skills without plugin members or their counts', async () => {
  memberCatalog();
  mount('/market/skills');
  const directory = within(await screen.findByLabelText('技能目录'));
  await screen.findByText('周报写作');
  expect(await directory.findByText('整理笔记')).toBeTruthy();
  expect(directory.queryByText('报表核对')).toBeNull();
  expect(screen.queryByRole('button', { name: '插件提供' })).toBeNull();
  fireEvent.click(screen.getByRole('button', { name: '发现技能' }));
  expect(await directory.findByText('市场新技能')).toBeTruthy();
  expect(directory.queryByText('报表核对')).toBeNull();
  fireEvent.click(
    within(await screen.findByRole('group', { name: '技能筛选' })).getByRole('button', {
      name: '已安装'
    })
  );
  expect(directory.queryByText('报表核对')).toBeNull();
  expect(directory.queryByText('新版技能')).toBeNull();
  expect(directory.getByText('已装市场技能')).toBeTruthy();
  fireEvent.click(directory.getByRole('link', { name: '来源 Codex · my-tools' }));
  expect(await screen.findByText('/skills/notes')).toBeTruthy();
});

it('opens an old skill bookmark inside the exact supplying plugin release and launches its pinned skill', async () => {
  memberCatalog();
  mount(
    '/market/skills?plugin=accounting&member=review&installation=' +
      id(812) +
      '&packageId=' +
      id(810)
  );
  expect(await screen.findByRole('heading', { name: '报表核对', level: 1 })).toBeTruthy();
  expect(screen.getByLabelText('location').textContent).toContain(
    '/market/plugins?plugin=accounting&panel=skill'
  );
  expect(screen.getByLabelText('location').textContent).toContain('digest=old');
  expect(screen.getByText('按行复核金额。')).toBeTruthy();
  expect(screen.getByRole('heading', { name: '链接到外部智能体' })).toBeTruthy();
  fireEvent.click(await screen.findByRole('link', { name: '在会话中使用' }));
  expect(JSON.parse(screen.getByLabelText('navigation-state').textContent!)).toEqual({
    launchInstalledSkill: { skillId: id(900), revisionId: id(901), name: '报表核对' }
  });
});

it('keeps authored links in the skill registry and scopes external plugin links to the open release', async () => {
  memberCatalog();
  const base = vi.mocked(pluginApiGet).getMockImplementation()!;
  const rows = [
    {
      key: 'mine',
      name: 'weekly',
      skillId: id(850),
      destination: '/personal/weekly',
      framework: 'Codex'
    },
    {
      key: 'first',
      name: 'report-review',
      packageKey: 'accounting',
      sourceVersion: id(810),
      destination: '/v1/report-review',
      framework: 'Codex'
    },
    {
      key: 'next',
      name: 'report-review',
      packageKey: 'accounting',
      sourceVersion: id(811),
      destination: '/v2/report-review',
      framework: 'Codex'
    }
  ];
  vi.mocked(pluginApiGet).mockImplementation(async (path, options) =>
    path.endsWith('/frameworks/links') ? (rows as never) : base(path, options)
  );
  mount('/market/skills');
  expect(await screen.findByText('/personal/weekly')).toBeTruthy();
  expect(screen.queryByText('/v1/report-review')).toBeNull();
  expect(screen.queryByText('/v2/report-review')).toBeNull();
  cleanup();
  mount('/market/plugins?plugin=accounting&panel=skill&member=review&digest=old');
  const current = (await screen.findByText('/v1/report-review')).closest('li')!;
  expect(screen.queryByText('/v2/report-review')).toBeNull();
  expect(screen.queryByText('/personal/weekly')).toBeNull();
  fireEvent.click(within(current).getByRole('button', { name: '移除链接' }));
  await waitFor(() =>
    expect(pluginApiCommand).toHaveBeenCalledWith(
      '/api/v1/standard-plugins/frameworks/links/remove',
      { key: 'first' }
    )
  );
});

it('does not open controls for a different revision of a managed installation', async () => {
  memberCatalog();
  mount(
    '/market/plugins?plugin=accounting&panel=mcp&member=mcp%3Aledger&digest=new&installation=' +
      id(812)
  );
  await screen.findByText('找不到此资源');
  expect(screen.queryByRole('button', { name: '保存连接配置' })).toBeNull();
  expect(pluginApiCommand).not.toHaveBeenCalled();
});

it('combines skill source tags with search and resets the source when switching views', async () => {
  memberCatalog();
  mount('/market/skills');
  const tags = within(await screen.findByRole('group', { name: '技能筛选' }));
  const authored = tags.getByRole('button', { name: '我创建的' });
  fireEvent.click(authored);
  expect(await screen.findByText('周报写作')).toBeTruthy();
  const directory = within(screen.getByLabelText('技能目录'));
  expect(directory.queryByText('报表核对')).toBeNull();
  expect(tags.queryByRole('button', { name: '插件提供' })).toBeNull();
  fireEvent.click(tags.getByRole('button', { name: '外部安装' }));
  expect(await directory.findByText('整理笔记')).toBeTruthy();
  expect(screen.queryByText('周报写作')).toBeNull();
  fireEvent.change(screen.getByRole('textbox', { name: '搜索技能' }), {
    target: { value: '市场' }
  });
  expect(await screen.findByText('没有匹配的结果')).toBeTruthy();
  expect(tags.getByRole('button', { name: '外部安装', pressed: true })).toBeTruthy();
  fireEvent.click(screen.getByRole('button', { name: '发现技能' }));
  expect(await directory.findByText('市场新技能')).toBeTruthy();
  expect(screen.getByLabelText('location').textContent).not.toContain('group=');
  expect((screen.getByRole('textbox', { name: '搜索技能' }) as HTMLInputElement).value).toBe(
    '市场'
  );
});

it('finds skills installed in a session by repository and counts each usable local skill once', async () => {
  const skill = (n: number, name: string, versions: number[]): InstalledSkillEntry => ({
    name,
    state: 'installed',
    skillId: id(n),
    source: {
      kind: 'community',
      sourceKey: 'public.https',
      remoteAssetId: 'https://github.com/obra/superpowers#' + name
    },
    versions: versions.map((v) => ({
      label: 'v' + v,
      selections: [{ skillId: id(n), revisionId: id(v) }]
    }))
  });
  memberCatalog([skill(860, 'brainstorming', [861, 859]), skill(870, 'writing-plans', [871])]);
  mount('/market/skills?q=superpowers');
  const directory = within(await screen.findByLabelText('技能目录'));
  expect(await directory.findByText('writing-plans')).toBeTruthy();
  expect(directory.getAllByText('brainstorming')).toHaveLength(1);
  const requested = vi.mocked(pluginApiGet).mock.calls.map(([path]) => path);
  expect(requested).toContain('/api/v1/skill/installed');
  for (const source of [
    '/api/v1/standard-plugins/installations',
    '/api/v1/plugin-resources/installations',
    '/api/v1/skills/hub/installed'
  ])
    expect(requested).not.toContain(source);
  expect(directory.queryByText('retired')).toBeNull();
  expect(
    within(screen.getByRole('navigation', { name: '已安装技能' })).getByText('brainstorming')
  ).toBeTruthy();
  fireEvent.click(
    within(screen.getByRole('group', { name: '技能筛选' })).getByRole('button', { name: '已安装' })
  );
  const card = directory.getByRole('link', { name: /brainstorming/ });
  expect(card.getAttribute('href')).toContain(encodeURIComponent('skill:' + id(860)));
  fireEvent.click(card);
  expect(await screen.findByRole('heading', { level: 1, name: 'brainstorming' })).toBeTruthy();
  expect(screen.getByText('v861, v859')).toBeTruthy();
  fireEvent.click(screen.getByRole('button', { name: '返回技能目录' }));
  expect(await within(screen.getByLabelText('技能目录')).findByText('writing-plans')).toBeTruthy();
  fireEvent.click(screen.getByRole('button', { name: '发现技能' }));
  expect(within(screen.getByLabelText('技能目录')).queryByText('writing-plans')).toBeNull();
});

it.each([
  ['agents', '添加智能体', ['手工创建', '使用 KeeCo 创建', 'A2A 接入', 'ACP 接入']],
  ['skills', '添加技能', ['本地导入', '外部导入', '使用 KeeCo 创建']],
  ['plugins', '添加插件', ['本地导入', 'DSH 插件市场', '使用 KeeCo 创建']],
  ['mcp', '添加 MCP', ['连接服务地址', '连接本机程序', '从本机客户端发现']]
] as const)(
  'offers only the add actions for the %s directory',
  async (category, label, expected) => {
    mount('/market/' + category);
    fireEvent.click(await screen.findByRole('button', { name: label }));
    const menu = within(await screen.findByRole('menu'));
    await waitFor(() =>
      expect(menu.getAllByRole('menuitem').map((item) => item.textContent)).toEqual(expected)
    );
    expect(pluginApiCommand).not.toHaveBeenCalled();
  }
);

it.each(['A2A', 'ACP'] as const)(
  'adds a new %s agent from its configuration and opens a conversation',
  async (protocol) => {
    const agent = { protocol, id: id(810), name: 'Custom agent' };
    let saved = false;
    const previous = vi.mocked(pluginApiGet).getMockImplementation()!;
    vi.mocked(pluginApiGet).mockImplementation((path, options) =>
      path === '/api/v1/protocol-agents'
        ? (Promise.resolve(saved ? [agent] : []) as never)
        : previous(path, options)
    );
    vi.mocked(pluginApiCommand).mockImplementation(async () => {
      saved = true;
      return agent as never;
    });
    mount('/market/agents');
    fireEvent.click(await screen.findByRole('button', { name: '添加智能体' }));
    fireEvent.click(await screen.findByRole('menuitem', { name: protocol + ' 接入' }));
    const dialog = within(await screen.findByRole('dialog'));
    const cardUrl = 'https://agent.example/my-card.json';
    fireEvent.change(
      dialog.getByLabelText(protocol === 'A2A' ? 'Agent Card 地址' : '本地启动命令'),
      { target: { value: protocol === 'A2A' ? cardUrl : 'my-acp' } }
    );
    if (protocol === 'ACP')
      fireEvent.change(dialog.getByLabelText('启动参数'), {
        target: { value: '--profile\nmy profile' }
      });
    fireEvent.click(dialog.getByRole('button', { name: '添加智能体' }));
    expect(await screen.findByText('Custom agent')).toBeTruthy();
    expect(pluginApiCommand).toHaveBeenCalledWith(
      '/api/v1/protocol-agents',
      protocol === 'A2A'
        ? { protocol, cardUrl }
        : { protocol, command: 'my-acp', args: ['--profile', 'my profile'] }
    );
    fireEvent.click(screen.getByRole('button', { name: '发起会话' }));
    await waitFor(() =>
      expect(
        JSON.parse(screen.getByLabelText('navigation-state').textContent ?? 'null')
      ).toMatchObject({ mentionAgent: { id: 'external:registered:' + agent.id, name: agent.name } })
    );
  }
);

it.each([
  ['连接服务地址', 'Streamable HTTP'],
  ['连接本机程序', '本机程序（stdio）']
])('opens MCP registration with the transport chosen via %s', async (action, transport) => {
  mount('/market/mcp');
  fireEvent.click(await screen.findByRole('button', { name: '添加 MCP' }));
  fireEvent.click(await screen.findByRole('menuitem', { name: action }));
  expect(await screen.findByRole('radio', { name: transport, checked: true })).toBeTruthy();
  expect(pluginApiCommand).not.toHaveBeenCalled();
});

it('reviews an external skill before installing it in the registry', async () => {
  const publicUrl = 'https://example.com/test/SKILL.md';
  const review = {
    id: id(901),
    sourceKey: 'public.https',
    remoteAssetId: publicUrl,
    requestedVersion: 'v1',
    installable: true,
    status: 'previewed',
    findings: []
  };
  vi.mocked(pluginApiCommand).mockImplementation(async (path) => {
    if (path === '/api/v1/skills/hub/public/preview') return { data: [review] } as never;
    if (path === '/api/v1/skills/hub/acquisitions')
      return {
        data: [
          {
            ...review,
            status: 'installed',
            localSkillId: id(902),
            localRevisionId: id(903),
            publicationDigest: 'digest'
          }
        ]
      } as never;
    throw new Error('Unexpected command: ' + path);
  });
  mount('/market/skills');
  fireEvent.click(await screen.findByRole('button', { name: '添加技能' }));
  await screen.findByRole('menuitem', { name: '本地导入' });
  fireEvent.click(screen.getByRole('menuitem', { name: '外部导入' }));
  const dialog = within(await screen.findByRole('dialog', { name: '外部导入' }));
  fireEvent.change(dialog.getByRole('textbox', { name: '搜索社区技能' }), {
    target: { value: publicUrl }
  });
  fireEvent.click(dialog.getByRole('button', { name: '搜索' }));
  const confirm = await screen.findByRole('button', { name: '确认安装' });
  expect(pluginApiCommand).toHaveBeenCalledTimes(1);
  fireEvent.click(confirm);
  await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
  expect(pluginApiCommand).toHaveBeenCalledWith('/api/v1/skills/hub/acquisitions', {
    acquisitionIds: [id(901)]
  });
  expect(screen.getByLabelText('location').textContent).toBe('/market/skills');
});

it('opens skill creation from the registry even without plugin import permission', async () => {
  memberCatalog();
  mount('/market/skills');
  fireEvent.click(await screen.findByRole('button', { name: '添加技能' }));
  expect(screen.queryByRole('menuitem', { name: '本地导入' })).toBeNull();
  fireEvent.click(await screen.findByRole('menuitem', { name: '使用 KeeCo 创建' }));
  expect(screen.getByLabelText('location').textContent).toBe('/session');
  expect(JSON.parse(screen.getByLabelText('navigation-state').textContent!)).toEqual({
    launchPrompt: '/skill-creator '
  });
  expect(pluginApiCommand).not.toHaveBeenCalled();
});

it('does not find plugin skills by slug or show them in installed shortcuts', async () => {
  memberCatalog();
  mount('/market/skills?view=installed&q=report-review');
  await screen.findByText('没有匹配的结果');
  expect(screen.queryByText('报表核对')).toBeNull();
  expect(screen.queryByText('report-review')).toBeNull();
});

it('excludes installed plugin MCP components from connected counts and opens old bookmarks inside the plugin', async () => {
  memberCatalog();
  mount('/market/mcp?view=installed');
  await screen.findByRole('button', { name: '已连接' });
  expect(screen.queryByText('账本查询')).toBeNull();
  expect(screen.queryByText('税率查询')).toBeNull();
  cleanup();
  mount('/market/mcp?plugin=accounting&member=mcp%3Aledger&digest=old&installation=' + id(812));
  await screen.findByRole('region', { name: 'MCP 连接 ledger' });
  expect(screen.queryByRole('region', { name: 'MCP 连接 税率查询' })).toBeNull();
  expect(screen.getByLabelText('location').textContent).toContain(
    '/market/plugins?plugin=accounting&panel=mcp'
  );
  expect(pluginApiCommand).not.toHaveBeenCalled();
});

it('uses keywords from community agents as filters', async () => {
  const fallback = vi.mocked(pluginApiGet).getMockImplementation()!;
  vi.mocked(pluginApiGet).mockImplementation(async (path, options) => {
    if (path.endsWith('/linkee-community'))
      return { enabled: true, account: null, expiresAt: null, credentialStorage: true } as never;
    if (path.endsWith('/markets/community'))
      return {
        configured: true,
        plugins: ['编程', '写作'].map((tag, index) => ({
          id: id(81 + index),
          name: tag + '助手',
          summary: tag,
          tags: ['官方', tag],
          detailUrl: 'https://example.org/agents/' + index,
          version: null
        }))
      } as never;
    return fallback(path, options);
  });
  mount('/market/agents?view=community');
  const tags = within(await screen.findByRole('group', { name: '分类' }));
  expect(tags.queryByRole('button', { name: '官方' })).toBeNull();
  fireEvent.click(tags.getByRole('button', { name: '写作' }));
  expect(await screen.findByRole('link', { name: /写作助手/ })).toBeTruthy();
  expect(screen.queryByRole('link', { name: /编程助手/ })).toBeNull();
});

it('opens the community source and keeps remote keywords separate from verified labels', async () => {
  vi.mocked(pluginApiGet).mockImplementation(async (path, options) => {
    if (path.endsWith('/packages')) return { packages: [] } as never;
    if (path.endsWith('/installations'))
      return [
        {
          installation: { id: id(91), observedState: 'active' },
          revision: {
            packageKey: '@keeco/plugins/linkee-community',
            hostKey: 'linkee-community',
            digest: 'community',
            components: []
          }
        }
      ] as never;
    if (path.endsWith('/linkee-community'))
      return {
        enabled: true,
        settingsUrl: 'https://ops.linkee.ac.cn/admin/publish/tokens',
        credentialStorage: true,
        authorizationRequest: null,
        authorizationNotice: null,
        account: null,
        expiresAt: null
      } as never;
    if (path.endsWith('/community') && options?.query?.q)
      return { configured: true, plugins: [] } as never;
    if (path.endsWith('/community'))
      return {
        configured: true,
        plugins: [
          {
            id: id(42),
            name: '社区项目',
            summary: '跨团队协作',
            version: '1.0',
            tags: ['官方', '协作'],
            detailUrl: 'https://example.org/hub/plugins/detail?id=' + id(42)
          }
        ]
      } as never;
    return { import: false, catalog: true } as never;
  });
  mount('/market/plugins');
  fireEvent.click(await screen.findByRole('button', { name: '灵玑社区' }));
  const remote = await screen.findByRole('link', { name: /社区项目/ });
  expect(remote.getAttribute('href')).toContain(id(42));
  expect(within(remote).getByText('协作')).toBeTruthy();
  expect(within(remote).queryByText('官方')).toBeNull();
  expect(screen.queryByLabelText('插件库')).toBeNull();
  fireEvent.change(screen.getByRole('textbox', { name: '搜索插件' }), {
    target: { value: '不存在' }
  });
  await screen.findByText('没有匹配的插件');
  fireEvent.click(screen.getByRole('button', { name: '清除筛选' }));
  await screen.findByRole('link', { name: /社区项目/ });
  fireEvent.click(screen.getByRole('button', { name: '关联社区账号' }));
  const drawer = await screen.findByRole('dialog');
  expect(within(drawer).queryByRole('combobox')).toBeNull();
  expect(within(drawer).queryByLabelText('一次性配对码')).toBeNull();
  const popup = { opener: null, closed: false, location: { replace: vi.fn() }, close: vi.fn() };
  const open = vi.spyOn(window, 'open').mockReturnValue(popup as unknown as Window);
  const target = 'https://ops.linkee.ac.cn/admin/publish/tokens?keeco=request_fixture';
  vi.mocked(pluginApiCommand).mockResolvedValue({ url: target });
  try {
    fireEvent.click(within(drawer).getByRole('button', { name: '前往社区授权' }));
    await waitFor(() => expect(popup.location.replace).toHaveBeenCalledWith(target));
    expect(pluginApiCommand).toHaveBeenCalledWith('/api/v1/linkee-community/authorize', {});
  } finally {
    open.mockRestore();
  }
});

it('renders supplied resources in order and ends the detail with About', async () => {
  const pkg = {
    packageId: id(39),
    packageKey: 'resources',
    digest: 'release',
    source: '社区',
    references: [
      { label: 'GitHub', url: 'https://github.com/example/resources' },
      { url: 'https://example.org/docs#quick-start' }
    ],
    contents: {
      tools: [],
      skills: [
        { key: 's', name: 'Skill S', summary: '核对报表', instruction: '逐项核对本期报表。' }
      ]
    },
    components: [
      { id: 'a', kind: 'agent', name: 'Agent A' },
      { id: 's', kind: 'skill', name: 'Skill S' },
      { id: 'm', kind: 'mcp-server', name: 'MCP M' },
      { id: 'w', kind: 'workflow', name: 'Workflow W' }
    ]
  };
  vi.mocked(pluginApiGet).mockImplementation(async (path) => {
    if (path.endsWith('/frameworks') || path.endsWith('/links')) return [] as never;
    if (path.endsWith('/packages')) return { packages: [pkg] } as never;
    if (path.endsWith('/installations')) return [] as never;
    return { import: false, catalog: true } as never;
  });
  mount('/market/plugins?plugin=resources');
  const detail = await screen.findByLabelText('插件详情正文');
  const headings = within(detail)
    .getAllByRole('heading', { level: 2 })
    .map((el) => el.textContent);
  expect(headings).toEqual(['连接', '授权', '智能体', '技能', 'MCP 服务', '工作流', '关于']);
  const about = within(within(detail).getByRole('heading', { name: '关于' }).closest('footer')!);
  expect(about.getByText('社区')).toBeTruthy();
  expect(
    about
      .getAllByRole('link')
      .map((link) => [
        link.textContent,
        link.getAttribute('href'),
        link.getAttribute('target'),
        link.getAttribute('rel')
      ])
  ).toEqual(
    pkg.references.map(({ label, url }) => [label ?? url, url, '_blank', 'noopener noreferrer'])
  );
  expect(within(detail).queryByText('模板库')).toBeNull();
  fireEvent.click(within(detail).getByRole('link', { name: /Skill S/ }));
  expect(await screen.findByRole('heading', { level: 1, name: 'Skill S' })).toBeTruthy();
  expect(screen.getByText('逐项核对本期报表。')).toBeTruthy();
  fireEvent.click(screen.getByRole('button', { name: '返回插件详情' }));
  fireEvent.click(await screen.findByRole('link', { name: 'Agent A' }));
  expect(await screen.findByRole('heading', { level: 1, name: 'Agent A' })).toBeTruthy();
  expect(screen.getByLabelText('location').textContent).toContain('panel=agent');
  fireEvent.click(screen.getByRole('button', { name: '返回插件详情' }));
  fireEvent.click(await screen.findByRole('link', { name: 'Workflow W' }));
  expect(await screen.findByRole('heading', { level: 1, name: 'Workflow W' })).toBeTruthy();
  expect(screen.getByLabelText('location').textContent).toContain('panel=workflow');
  expect(pluginApiCommand).not.toHaveBeenCalled();
});

it.each(['agent', 'skill'] as const)(
  'opens an installed published %s alongside standard plugins and passes only the original pinned grant to Session',
  async (kind) => {
    const title = kind === 'agent' ? '内部审阅智能体' : '内部审阅技能';
    const item = { id: id(701), kind, name: title, summary: '审阅报告', publisherName: '研发' };
    const version = {
      id: id(702),
      label: '2.0',
      artifactDigest: 'sha256:' + 'a'.repeat(64),
      manifest: { schemaVersion: 1, capabilities: [], permissions: [], hosts: ['personal-local'] }
    };
    const resource = { item, version, installAvailable: true };
    const installation = {
      id: id(703),
      itemId: item.id,
      desiredState: 'enabled',
      realizationState: 'ready',
      controlRevision: 5,
      effectiveRevisionId: id(704),
      admissionOpen: true,
      operationId: id(705),
      versionPolicy: 'fixed'
    };
    const selection =
      kind === 'agent'
        ? {
            agentId: id(710),
            agentInstallationId: installation.id,
            agentInstallationRevisionId: installation.effectiveRevisionId,
            skills: []
          }
        : {
            skills: [
              {
                skillId: id(711),
                revisionId: id(712),
                storeInstallationId: installation.id,
                storeInstallationRevisionId: installation.effectiveRevisionId
              }
            ]
          };
    vi.mocked(pluginApiGet).mockImplementation(async (path, options) => {
      if (path === '/api/v1/skill/installed')
        return {
          unavailable: [],
          data: [
            {
              name: title,
              description: item.summary,
              skillId: id(711),
              state: 'active',
              versions: [{ label: version.label, selections: selection.skills }],
              source: {
                kind: 'published',
                installationId: installation.id,
                itemId: item.id,
                publisher: item.publisherName,
                enterprise: false
              }
            }
          ]
        } as never;
      if (path === '/api/v1/standard-plugins/packages') return { packages: [] } as never;
      if (path === '/api/v1/standard-plugins/installations') return [] as never;
      if (path === '/api/v1/standard-plugins/capabilities')
        return { catalog: true, import: true } as never;
      if (path === '/api/v1/plugin-resources/items')
        return (options?.query?.kind === kind ? [resource] : []) as never;
      if (path === '/api/v1/plugin-resources/installations')
        return (options?.query?.kind === kind ? [installation] : []) as never;
      if (path === '/api/v1/plugin-resources/installations/' + installation.id)
        return {
          installation,
          operation: { phase: 'succeeded' },
          effective: {
            revision: { id: installation.effectiveRevisionId },
            version: { id: version.id, label: version.label },
            plan: { graph: [], versionId: version.id }
          },
          resource,
          actions: { useInSessionAvailable: true }
        } as never;
      throw new Error('Unexpected path ' + path);
    });
    vi.mocked(pluginApiCommand).mockResolvedValue(selection as never);
    const category = kind === 'agent' ? 'agents' : 'skills';
    mount(`/market/${category}?status=active&q=${encodeURIComponent(title)}`);
    const card = await screen.findByRole('link', {
      name: title
    });
    fireEvent.click(card);
    await screen.findByRole('button', { name: '管理' });
    const enabledSwitch = { name: '启用 ' + title, checked: true };
    expect(screen.getByRole('switch', enabledSwitch)).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: '管理' }));
    await screen.findByRole('button', { name: '查看详情' });
    expect(screen.getByRole('switch', enabledSwitch)).toBeTruthy();
    expect(screen.getByLabelText('location').textContent).toContain(
      '/settings/capabilities/' + category
    );

    await screen.findByRole('heading', { name: title });
    fireEvent.click(await screen.findByRole('button', { name: '在会话中使用' }));
    await waitFor(() => expect(screen.getByLabelText('location').textContent).toBe('/session'));
    const state = JSON.parse(screen.getByLabelText('navigation-state').textContent!);
    expect(state).toEqual(
      kind === 'agent'
        ? {
            mentionAgent: {
              id: id(710),
              name: title,
              installationId: id(703),
              installationRevisionId: id(704)
            }
          }
        : { launchSkills: [{ ...selection.skills[0], name: title }] }
    );
    expect(pluginApiCommand).toHaveBeenCalledWith(
      '/api/v1/plugin-resources/installations/' + installation.id + '/session-selection',
      kind === 'agent' ? { allowAgent: true } : { maxSkills: 8 },
      { inheritTenantScope: false }
    );
  }
);

it('separates hosted memory from an independently deployed endpoint and opens client configuration', async () => {
  vi.mocked(pluginApiGet).mockImplementation(async (path) => {
    if (path.endsWith('/packages')) return { packages: [] } as never;
    if (path.endsWith('/installations')) return [] as never;
    if (path.endsWith('/mcp-registrations')) return { stdioPrograms: [] } as never;
    if (path.endsWith('/mcp-registry'))
      return {
        entries: [
          {
            kind: 'embedded',
            role: 'server-and-client',
            name: 'LinkeeMem',
            serviceKey: 'keeco.memory',
            tools: ['memory.read', 'memory.write'],
            managementPath: '/market/plugins?plugin=linkeemem'
          },
          {
            kind: 'connection',
            role: 'client',
            name: 'LinkeeMem',
            packageKey: 'custom-mcp-' + 'a'.repeat(40),
            installationId: id(401),
            componentId: 'mcp:linkeemem',
            connected: true,
            memoryLibrary: true,
            standaloneMcp: true
          },
          {
            kind: 'discovered',
            role: 'client',
            name: '独立记忆',
            url: 'https://memory.example.org/mcp'
          }
        ]
      } as never;
    return { import: true, catalog: true } as never;
  });
  mount('/market/mcp');
  const separate = (await screen.findByText('LinkeeMem', { exact: true })).closest('li')!;
  expect(within(separate).getByText('custom-mcp-' + 'a'.repeat(40))).toBeTruthy();
  expect(within(separate).queryByText('Server')).toBeNull();
  fireEvent.click(within(separate).getByRole('button', { name: '连接设置' }));
  expect(await screen.findByRole('dialog')).toBeTruthy();
  expect(screen.getByLabelText('location').textContent).toContain('/market/mcp?manage=');
  fireEvent.click(within(screen.getByRole('dialog')).getByRole('button', { name: /close|关闭/i }));
  const external = screen.getByText('独立记忆', { exact: true }).closest('li')!;
  expect(within(external).getByText('Client')).toBeTruthy();
  expect(within(external).queryByText('Server')).toBeNull();
  expect(screen.queryByRole('link', { name: '管理服务' })).toBeNull();
  expect(
    within(screen.getByRole('group', { name: 'MCP 目录' })).getByRole('button', {
      name: '内嵌服务'
    })
  ).toBeTruthy();
  fireEvent.click(screen.getByRole('button', { name: '配置客户端' }));
  expect(((await screen.findByLabelText('服务地址')) as HTMLInputElement).value).toBe(
    'https://memory.example.org/mcp'
  );
  expect((screen.getByLabelText('名称') as HTMLInputElement).value).toBe('独立记忆');
  expect(pluginApiCommand).not.toHaveBeenCalled();
});

it('prioritizes community authentication until the linked account qualifies, then opens the three markets', async () => {
  const pkg = {
    packageKey: '@keeco/plugins/linkee-community',
    hostKey: 'linkee-community',
    name: '灵玑社区',
    digest: 'community',
    components: []
  };
  let canPublish = false;
  const path = '/market/plugins?plugin=%40keeco%2Fplugins%2Flinkee-community';
  vi.mocked(pluginApiGet).mockImplementation(async (url) => {
    if (url.endsWith('/packages')) return { packages: [pkg] } as never;
    if (url.endsWith('/installations'))
      return [{ installation: { id: id(91), observedState: 'active' }, revision: pkg }] as never;
    if (url.endsWith('/linkee-community'))
      return {
        enabled: true,
        credentialStorage: true,
        attribution: 'KeeCo用户<reader>',
        settingsUrl: 'https://ops.linkee.ac.cn/admin/publish/tokens',
        authorizationRequest: null,
        authorizationNotice: null,
        account: { id: id(82), username: 'reader' },
        expiresAt: new Date(Date.now() + 86400000).toISOString(),
        authorization: { state: 'verified', canPublish, scopes: ['skills:publish'] }
      } as never;
    if (url.endsWith('/community')) return { configured: true, plugins: [] } as never;
    return { import: false, catalog: true } as never;
  });
  mount(path);
  const account = await screen.findByRole('region', { name: '账号与授权' });
  const market = await screen.findByRole('navigation', { name: '社区市场' });
  expect(account.compareDocumentPosition(market) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  expect(within(account).getByRole('link', { name: '前往社区实名认证' }).getAttribute('href')).toBe(
    'https://ops.linkee.ac.cn/admin/publish/profile'
  );
  canPublish = true;
  fireEvent.click(within(account).getByRole('button', { name: '重新核验' }));
  await screen.findByText('社区身份已核验');
  const updatedMarket = screen.getByRole('navigation', { name: '社区市场' });
  expect(
    updatedMarket.compareDocumentPosition(screen.getByRole('region', { name: '账号与授权' })) &
      Node.DOCUMENT_POSITION_FOLLOWING
  ).toBeTruthy();
  expect(
    within(updatedMarket)
      .getAllByRole('link')
      .map((a) => a.getAttribute('href'))
  ).toEqual([
    '/market/skills?view=community',
    '/market/plugins?view=community',
    '/market/agents?view=community'
  ]);
  fireEvent.click(within(updatedMarket).getByRole('link', { name: /PluginHub/ }));
  await screen.findByText('此分类暂无可用内容');
  expect(screen.queryByRole('button', { name: '向社区投稿' })).toBeNull();
});

it('saves and withdraws a declared permission for the reviewed installation and release', async () => {
  const { DeclaredOperationGrant } = await import('./DeclaredPluginAccess');
  const capability = {
    kind: 'tool' as const,
    id: 'page.read',
    version: '1.0.0',
    title: '读取页面',
    description: '读取页面',
    input: {},
    output: {},
    effect: 'none' as const,
    permissions: [{ resourceType: 'session-browser', action: 'read' }]
  };
  const pkg = {
    packageKey: '@example/page',
    packageId: id(51),
    originalVersion: '1.0.0',
    digest: 'sha256:' + 'a'.repeat(64),
    name: '页面',
    components: [],
    declaredCapabilities: [capability]
  };
  const base = '/api/v1/standard-plugins/installations/' + id(52) + '/access';
  vi.mocked(pluginApiGet).mockResolvedValue({ allowed: false, choices: [], expiresAt: null });
  vi.mocked(pluginApiCommand).mockImplementation(
    async (_url, change) => ({ ...(change as object), expiresAt: null }) as never
  );
  render(
    <QueryClientProvider
      client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}
    >
      <DeclaredOperationGrant pkg={pkg} installationId={id(52)} capability={capability} />
    </QueryClientProvider>
  );
  await screen.findByText('待授权');
  expect(pluginApiCommand).not.toHaveBeenCalled();
  fireEvent.click(screen.getByRole('button', { name: '授权' }));
  const dialog = within(await screen.findByRole('dialog', { name: capability.title }));
  const save = await dialog.findByRole('button', { name: '保存授权' });
  await waitFor(() => expect(save.hasAttribute('disabled')).toBe(false));
  fireEvent.click(save);
  expect(await dialog.findByText('已授权')).toBeTruthy();
  expect(pluginApiCommand).toHaveBeenCalledWith(base, {
    capability: 'page.read',
    digest: pkg.digest,
    choices: [{}],
    allowed: true
  });
  fireEvent.click(screen.getByRole('button', { name: '撤销授权' }));
  expect(await dialog.findByText('待授权')).toBeTruthy();
  expect(pluginApiCommand).toHaveBeenCalledWith(base, {
    capability: 'page.read',
    digest: pkg.digest,
    choices: [],
    allowed: false
  });
});

it.each(['agent', 'workflow'] as const)(
  'opens only the selected installation of a plugin %s for use and management',
  async (kind) => {
    const pkg = {
      packageId: id(921),
      packageKey: '@test/month-end',
      digest: 'pinned',
      originalVersion: '1.0.0',
      name: '财务套件',
      components: [],
      clientMembers: [{ kind, id: 'close', title: '月结', description: '核对本月记录' }]
    };
    const install = id(922);
    const fallback = vi.mocked(pluginApiGet).getMockImplementation()!;
    vi.mocked(pluginApiGet).mockImplementation((path, options) => {
      if (path.endsWith('/packages')) return Promise.resolve({ packages: [pkg] }) as never;
      if (path === '/api/v1/standard-plugins/installations')
        return Promise.resolve([
          {
            installation: { id: install, observedState: 'active', controlVersion: 2 },
            revision: pkg,
            control: { phase: 'idle' }
          },
          {
            installation: { id: id(923), observedState: 'installed_disabled', controlVersion: 3 },
            revision: pkg,
            control: { phase: 'idle' }
          }
        ]) as never;
      return fallback(path, options);
    });
    const view: PluginMemberView = {
      View: (props) => (
        <output>{[props.memberId, props.mode, props.installationId].join('/')}</output>
      ),
      signal: new AbortController().signal
    };
    const receipt = pkg.packageId + ':2';
    const views = new Map([
      [pluginMemberViewKey(install, receipt, pkg.packageKey, kind, 'close'), view]
    ]);
    mount(
      '/market/' +
        (kind === 'agent' ? 'agents' : 'workflows') +
        '?' +
        new URLSearchParams({ plugin: pkg.packageKey, member: 'close', digest: pkg.digest }),
      views
    );
    fireEvent.click(await screen.findByRole('link', { name: install }));
    await screen.findByRole('heading', { name: '月结' });
    expect(screen.getByLabelText('location').textContent).toContain('/market/plugins?');
    expect(screen.queryByText('close/use/' + install)).toBeNull();
    fireEvent.click(
      await screen.findByRole('button', { name: kind === 'agent' ? '使用智能体' : '运行工作流' })
    );
    await screen.findByText('close/use/' + install);
    fireEvent.click(
      screen.getByRole('button', { name: kind === 'agent' ? '管理智能体' : '管理工作流' })
    );
    await screen.findByText('close/manage/' + install);
    expect(pluginApiCommand).not.toHaveBeenCalled();
  }
);

it('keeps a personally authored agent with the same name as an installed Bundle member', async () => {
  auth.user.id = id(925);
  const pkg = {
    packageId: id(921),
    packageKey: '@test/month-end',
    digest: 'pinned',
    originalVersion: '1.0.0',
    name: '财务插件',
    components: [],
    clientMembers: [{ kind: 'agent', id: 'close', title: '月结', description: '插件提供' }]
  };
  const fallback = vi.mocked(pluginApiGet).getMockImplementation()!;
  vi.mocked(pluginApiGet).mockImplementation((path, options) => {
    if (path.endsWith('/packages')) return Promise.resolve({ packages: [pkg] }) as never;
    if (path === '/api/v1/agents')
      return Promise.resolve([
        { id: id(926), name: '月结', version: 1, createdBy: auth.user.id }
      ]) as never;
    if (path === '/api/v1/standard-plugins/installations')
      return Promise.resolve([
        { installation: { id: id(924), observedState: 'active' }, revision: pkg }
      ]) as never;
    return fallback(path, options);
  });
  mount('/market/agents?q=' + encodeURIComponent('月结'));
  expect((await screen.findByRole('link', { name: '月结' })).getAttribute('href')).toBe(
    '/market/agent?id=' + id(926)
  );
  expect(screen.queryByText('财务插件')).toBeNull();
  expect(screen.queryByText('插件提供')).toBeNull();
  await screen.findByText('共 1 项');
});

it('opens independent workflows on their original editor and installation receipt', async () => {
  vi.spyOn(workflowApi, 'listSelfWorkflows').mockResolvedValue([
    { id: id(926), name: '月结', version: 1 }
  ]);
  vi.spyOn(workflowInstallationApi, 'list').mockResolvedValue([
    {
      ownerId: auth.user.ownerId,
      id: id(927),
      workflowId: id(926),
      tenantId: id(928),
      releaseId: id(929),
      runtimeRevisionId: id(930),
      runtimeRevisionDigest: 'digest',
      createdAt: '',
      updatedAt: '',
      status: 'installed',
      version: 2
    }
  ]);
  mount('/market/workflows?q=' + encodeURIComponent('月结'));
  expect((await screen.findByRole('link', { name: '月结' })).getAttribute('href')).toBe(
    '/market/workflow?id=' + id(926)
  );
  expect(await screen.findByRole('button', { name: '运行工作流' })).toBeTruthy();
  expect(screen.getByRole('button', { name: '卸载' })).toBeTruthy();
  expect(pluginApiGet).not.toHaveBeenCalledWith(
    '/api/v1/standard-plugins/packages',
    expect.anything()
  );
});

it.each([
  ['installed_disabled', 'release', '启用插件后可使用此成员。'],
  ['active', 'stale', '找不到此资源']
])(
  'keeps an unavailable or outdated member bookmark closed (%s / %s)',
  async (observedState, digest, message) => {
    const pkg = {
      packageId: id(931),
      packageKey: 'month-end',
      digest: 'release',
      components: [],
      clientMembers: [
        { id: 'close', kind: 'workflow', title: 'Close', description: 'Close period' }
      ]
    };
    const fallback = vi.mocked(pluginApiGet).getMockImplementation()!;
    vi.mocked(pluginApiGet).mockImplementation((path, options) => {
      if (path.endsWith('/packages')) return Promise.resolve({ packages: [pkg] }) as never;
      if (path === '/api/v1/standard-plugins/installations')
        return Promise.resolve([
          {
            revision: pkg,
            installation: { id: id(932), controlVersion: 2, observedState },
            control: { phase: 'idle' }
          }
        ]) as never;
      return fallback(path, options);
    });
    const views = new Map([
      [
        pluginMemberViewKey(id(932), pkg.packageId + ':2', pkg.packageKey, 'workflow', 'close'),
        { View: () => <span>unexpected runtime</span>, signal: new AbortController().signal }
      ]
    ]);
    mount(
      '/market/plugins?' +
        new URLSearchParams({
          plugin: pkg.packageKey,
          panel: 'workflow',
          member: 'close',
          installation: id(932),
          digest
        }),
      views
    );
    await screen.findByText(message);
    expect(screen.queryByRole('button', { name: '运行工作流' })).toBeNull();
    expect(screen.queryByText('unexpected runtime')).toBeNull();
  }
);
