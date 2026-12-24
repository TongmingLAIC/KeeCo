import {
  PluginMemberViewsContext,
  pluginMemberViewKey,
  type PluginMemberView
} from '@keeco/shared/pluginUI/members';
import { workflowApi } from '@keeco/plugins/workflows/client/api/workflow';
import { workflowInstallationApi } from '@keeco/plugins/workflows/client/api/workflowInstallations';
import { PageErrorBoundary } from '@keeco/components/basic/PageErrorBoundary';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import {
  act,
  cleanup,
  fireEvent,
  render,
  renderHook,
  screen,
  waitFor,
  within
} from '@testing-library/react';
import { i18n } from '@keeco/shared/i18n';
import { App, ConfigProvider } from 'antd';
import { MemoryRouter, Routes, Route, useLocation, type InitialEntry } from 'react-router-dom';
import { RouteReturnProvider } from '@keeco/shared/hooks/useRouteReturn';
import { afterEach, beforeEach, expect, it, onTestFinished, vi } from 'vitest';
import { apiGet } from '@keeco/shared/api';
import { AuthContext, type AuthContextValue } from '@keeco/shared/auth/AuthContext';
import { MOBILE_FORM_QUERY } from '@keeco/shared/hooks/useMobileForm';
import * as catalogGuides from '@keeco/shared/pluginUI/catalogGuides';
import { queryKeys } from '@keeco/shared/hooks/queryKeys';
import {
  apiGet as pluginApiGet,
  apiResponse as pluginApiResponse,
  apiCommand as pluginApiCommand,
  apiQuery as pluginApiQuery,
  apiRequest as accountApiRequest
} from '@keeco/shared/api/client';
import type { InstalledSkillEntry } from '@keeco/contracts';
import { scopedMemoryApi } from '@keeco/plugins/memory/client/api/scopedMemory';
import { ApiError } from '@keeco/shared/api/errors';
import { capabilityMarks } from '@keeco/shared/assets/logos/capabilities';
import { useExternalAgents } from '@keeco/plugins/external-agents/client/hooks/useExternalAgents';
import { readUserTaskDefaults, userTaskDefaultsStorageKey } from '@keeco/shared/userTaskDefaults';
import {
  modelRoutingManagement,
  useAutomaticModelChoice
} from '@keeco/plugins/model-routing/client';
import { runtimePluginsApi } from '@keeco/shared/api/runtimePlugins';
const id = (n: number) => '01900000-0000-7000-8000-' + String(n).padStart(12, '0');
const linkedCommunityAccount = { id: id(82), username: 'reader' };
const communityExpiration = () => new Date(Date.now() + 86400000).toISOString();
const verifiedCommunityAuthorization = { state: 'verified', canPublish: false, scopes: [] };
import CapabilitiesPage from './CapabilitiesPage';
import ModelSettingsPage from '../settings/ModelSettingsPage';
import { WorkspacePluginSlot } from '../workspace/WorkspacePluginSlot';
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
vi.mock('@keeco/shared/api/client', async (importOriginal) => {
  const original = await importOriginal<typeof import('@keeco/shared/api/client')>();
  return {
    ...original,
    apiGet: vi.fn(),
    apiCommand: vi.fn(),
    apiResponse: vi.fn(),
    apiQuery: vi.fn(original.apiQuery),
    apiRequest: vi.fn(async (path, options) =>
      path === '/api/v1/account/connection'
        ? { mode: 'local', connections: [] }
        : original.apiRequest(path, options)
    )
  };
});
vi.mock('@keeco/shared/auth', () => ({
  useAuth: () => (auth.status === 'authenticated' ? auth : { status: auth.status, user: null })
}));
vi.mock('@keeco/shared/api/runtimePlugins', async (importOriginal) => {
  const original = await importOriginal<typeof import('@keeco/shared/api/runtimePlugins')>();
  return { ...original, runtimePluginsApi: { list: vi.fn(), change: vi.fn() } };
});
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
      <output aria-label="location" data-key={location.key}>
        {location.pathname + location.search}
      </output>
      <output aria-label="navigation-state">{JSON.stringify(location.state)}</output>
    </>
  );
}
function MarketRoute() {
  const { key } = useLocation();
  return (
    <PageErrorBoundary resetKey={key}>
      <CapabilitiesPage />
    </PageErrorBoundary>
  );
}
function mount(
  path: InitialEntry = '/market',
  views = new Map<string, PluginMemberView>(),
  registry?: UISurfaceRegistry,
  { session, workspace }: { session?: AuthContextValue; workspace?: boolean } = {}
) {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false }, mutations: { retry: false } }
  });
  const tree = (
    <ConfigProvider theme={{ token: { motion: false } }}>
      <App>
        <QueryClientProvider client={client}>
          <PluginMemberViewsContext.Provider value={views}>
            <MemoryRouter initialEntries={[path]}>
              <RouteReturnProvider>
                {workspace && (
                  <nav aria-label="主导航">
                    <WorkspacePluginSlot />
                  </nav>
                )}
                <Routes>
                  <Route path="/market/*" element={<MarketRoute />} />
                  <Route
                    path="/settings/capabilities/*"
                    element={
                      <section className="settings-layout-panel">
                        <CapabilitiesPage />
                      </section>
                    }
                  />
                  <Route path="/settings/models" element={<ModelSettingsPage />} />
                  <Route path="/files" element={null} />
                  <Route path="/session" element={null} />
                  <Route path="/permission-control" element={null} />
                </Routes>
                <Path />
              </RouteReturnProvider>
            </MemoryRouter>
          </PluginMemberViewsContext.Provider>
        </QueryClientProvider>
      </App>
    </ConfigProvider>
  );
  const page = registry ? <UISurfaceProvider value={registry}>{tree}</UISurfaceProvider> : tree;
  return {
    ...render(session ? <AuthContext.Provider value={session}>{page}</AuthContext.Provider> : page),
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
  vi.mocked(runtimePluginsApi.list).mockResolvedValue({
    scope: '当前本机',
    canManage: true,
    entries: []
  });
  vi.mocked(apiGet).mockImplementation(
    async (path) =>
      (path === '/api/v1/projects'
        ? { available: true, projects: [] }
        : { capabilities: [], executors: [], records: [] }) as never
  );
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

it('preserves the selected catalog and search when offering guest sign-in', () => {
  auth.status = 'unauthenticated';
  const path = '/market/skills?q=calendar';
  mount(path);

  expect(screen.getByText('登录后查看目录')).toBeTruthy();
  expect(screen.getByRole('button', { name: '登录 KeeCo' })).toBeTruthy();
  expect(screen.getByLabelText('location').textContent).toBe(path);
});

function phoneCatalog(native = false, compact = true) {
  vi.stubGlobal('matchMedia', (media: string) => ({
    media,
    matches: compact && media === MOBILE_FORM_QUERY,
    addEventListener: vi.fn(),
    removeEventListener: vi.fn()
  }));
  if (native) {
    vi.stubGlobal('__keecoNativeBridge', { request: vi.fn() });
    Object.assign(auth.user, {
      unavailableFeatures: ['meetingAgenda', 'workflowCatalog', 'pluginUpdates']
    });
  }
  onTestFinished(() => {
    vi.unstubAllGlobals();
    Reflect.deleteProperty(auth.user, 'unavailableFeatures');
  });
  vi.mocked(pluginApiQuery).mockImplementation(async (path) => {
    if (path === '/api/self/v1/models/default')
      return { available: true, displayName: '本机默认模型' } as never;
    if (path === '/api/self/v1/agent-center/agents')
      return {
        data: [
          { id: id(5), name: '内置助手', status: 'disabled' },
          ...(native ? [] : [{ id: id(6), name: '会议助手', status: 'enabled' }])
        ]
      } as never;
    throw new Error(path);
  });
  vi.mocked(apiGet).mockImplementation(async (path) => {
    if (path === '/api/v1/personal-todos')
      return {
        todos: [
          { completed: false },
          { completed: true },
          { completed: false, details: { status: 'cancelled' } }
        ]
      } as never;
    if (path === '/api/v1/meeting-agenda') return { sources: [], events: [] } as never;
    throw new Error(path);
  });
}

it('shows live mobile capability summaries, preserves the installed filter and scopes search', async () => {
  phoneCatalog();
  mount();
  expect(await screen.findByText('1 个智能体可用')).toBeTruthy();
  expect(await screen.findByText('还有 1 件待办')).toBeTruthy();
  expect(await screen.findByText('本机默认模型')).toBeTruthy();
  expect(screen.getByRole('link', { name: '已安装' }).getAttribute('href')).toBe(
    '/market/plugins?view=installed'
  );
  expect(screen.getByRole('link', { name: '管理插件' }).getAttribute('href')).toBe(
    '/settings/capabilities/plugins'
  );
  const search = vi.fn();
  window.addEventListener('keeco:open-search', search, { once: true });
  fireEvent.click(screen.getByRole('button', { name: '搜索能力' }));
  expect(search).toHaveBeenCalledWith(expect.objectContaining({ detail: 'capabilities' }));
});

it('keeps unsupported native capabilities out of navigation and never launches a disabled agent', async () => {
  phoneCatalog(true);
  mount();
  await screen.findByText('本机默认模型');
  expect(screen.queryByText(/工作流|创作者中心|我的日程|应用程序|个智能体可用/)).toBeNull();
  expect(vi.mocked(apiGet).mock.calls.some(([path]) => path.includes('meeting-agenda'))).toBe(
    false
  );
  fireEvent.click(screen.getByRole('link', { name: '智能体' }));
  expect(await screen.findByText('内置助手')).toBeTruthy();
  fireEvent.click(screen.getByRole('link', { name: /内置助手/ }));
  expect(await screen.findByText('智能体详情')).toBeTruthy();
  expect(screen.queryByRole('link', { name: '新建会话' })).toBeNull();
  expect(screen.getByRole('link', { name: '模型设置' }).getAttribute('href')).toBe(
    '/settings/models'
  );
  expect(screen.queryByText(/工作流|创作者中心/)).toBeNull();
  expect(pluginApiCommand).not.toHaveBeenCalled();
});

it('opens an available agent directly and restores the filtered installed directory', async () => {
  phoneCatalog(true);
  const fallback = vi.mocked(pluginApiQuery).getMockImplementation()!;
  vi.mocked(pluginApiQuery).mockImplementation(async (path, options) =>
    path === '/api/self/v1/agent-center/agents'
      ? ({
          data: [{ id: id(5), name: '内置助手', source: 'builtin', executionAvailable: true }]
        } as never)
      : fallback(path, options)
  );
  mount('/market/agents');
  const featured = await screen.findByRole('link', { name: /内置助手.*可用/ });
  fireEvent.click(featured);
  expect(await screen.findByRole('link', { name: '新建会话' })).toBeTruthy();
  fireEvent.click(screen.getByRole('button', { name: '返回目录' }));
  fireEvent.click(await screen.findByRole('link', { name: '管理助手' }));
  expect(await screen.findByText('1 个可用')).toBeTruthy();
  fireEvent.change(screen.getByRole('searchbox'), { target: { value: '助手' } });
  fireEvent.click(screen.getByRole('link', { name: /内置助手/ }));
  fireEvent.click(await screen.findByRole('button', { name: '返回目录' }));
  expect(await screen.findByDisplayValue('助手')).toBeTruthy();
  expect(screen.getByRole('link', { name: '浏览智能体目录' }).getAttribute('href')).toBe(
    '/market/agents'
  );
});

it.each([true, false])(
  'uses native installed revisions without the desktop skill registry, compact %s',
  async (compact) => {
    phoneCatalog(true, compact);
    const revision = {
      packageKey: '@keeco/plugins/meeting',
      packageId: id(31),
      digest: 'release-a',
      name: '友声',
      components: [{ kind: 'agent-skill', id: 'summary', name: '会议摘要' }]
    };
    vi.mocked(pluginApiGet).mockImplementation(async (path) => {
      if (path.endsWith('/packages')) return { packages: [revision] } as never;
      if (path.endsWith('/installations'))
        return [
          { installation: { id: id(32), observedState: 'installed_disabled' }, revision }
        ] as never;
      if (path.endsWith('/capabilities')) return { catalog: true, import: false } as never;
      throw new Error(path);
    });
    mount('/market/skills');
    const row = await screen.findByRole('link', { name: /会议摘要/ });
    expect(screen.queryByText(/工作流|创作者中心/)).toBeNull();
    expect(row.textContent).toContain('已停用');
    const target = new URL(row.getAttribute('href')!, 'https://example.test');
    expect(target.pathname).toBe('/market/plugins');
    expect(Object.fromEntries(target.searchParams)).toMatchObject({
      plugin: revision.packageKey,
      installation: id(32),
      digest: revision.digest,
      panel: 'skill',
      member: 'summary'
    });
    fireEvent.change(screen.getByRole('searchbox'), { target: { value: '摘要' } });
    fireEvent.click(row);
    const manage = await screen.findByRole('link', { name: '管理来源插件' });
    const settings = new URL(manage.getAttribute('href')!, 'https://example.test');
    expect(Object.fromEntries(settings.searchParams)).toEqual({
      plugin: revision.packageKey,
      installation: id(32),
      digest: revision.digest,
      panel: 'settings'
    });
    fireEvent.click(screen.getByRole('button', { name: '返回目录' }));
    expect(((await screen.findByRole('searchbox')) as HTMLInputElement).value).toBe('摘要');
    expect(
      vi
        .mocked(pluginApiGet)
        .mock.calls.every(([path]) => path.startsWith('/api/v1/standard-plugins/'))
    ).toBe(true);
  }
);

function mobilePluginSettings(native: boolean) {
  phoneCatalog(native);
  const revision = {
    packageKey: '@local/voice',
    hostKey: 'voice',
    packageId: id(941),
    name: '录音',
    originalVersion: '1.3.0',
    digest: 'sha256:' + 'a'.repeat(64),
    components: [{ id: 'host', kind: 'bundle-host', name: 'recorder' }]
  };
  const latest = {
    ...revision,
    packageId: id(942),
    originalVersion: '1.4.0',
    digest: 'sha256:' + 'b'.repeat(64)
  };
  const target = {
    installation: { id: id(943), observedState: 'installed_disabled', controlVersion: 4 },
    revision,
    codeApproved: true
  };
  const sibling = {
    installation: { id: id(944), observedState: 'active', controlVersion: 9 },
    revision: latest,
    codeApproved: true
  };
  const fallback = vi.mocked(pluginApiGet).getMockImplementation()!;
  vi.mocked(pluginApiGet).mockImplementation(async (route, options) => {
    if (route.endsWith('/packages')) return { packages: [latest, revision] } as never;
    if (route.endsWith('/installations')) return (native ? [target] : [sibling, target]) as never;
    return fallback(route, options);
  });
  return { revision, target, latest };
}

it('reuses the filtered list when switching back between plugin settings and the catalog', async () => {
  mobilePluginSettings(true);
  mount('/settings/capabilities/plugins?q=recorder');
  const location = screen.getByLabelText('location');
  const settings = location.dataset.key;
  fireEvent.click(await screen.findByRole('link', { name: '浏览目录' }));
  fireEvent.click(await screen.findByRole('button', { name: '设置' }));
  expect(location.dataset.key).toBe(settings);
  expect(location.textContent).toBe('/settings/capabilities/plugins?q=recorder');
  fireEvent.click(await screen.findByRole('link', { name: '浏览目录' }));
  fireEvent.click(await screen.findByRole('link', { name: '管理插件' }));
  expect(location.dataset.key).toBe(settings);
});

it('returns to the existing filtered catalog from the browse shortcut', async () => {
  mobilePluginSettings(true);
  mount('/market/plugins?view=installed&q=recorder');
  const location = screen.getByLabelText('location');
  const catalog = location.dataset.key;
  fireEvent.click(await screen.findByRole('button', { name: '设置' }));
  fireEvent.click(await screen.findByRole('link', { name: '浏览目录' }));
  expect(location.dataset.key).toBe(catalog);
  expect(location.textContent).toBe('/market/plugins?view=installed&q=recorder');
});

it('filters mobile plugin settings and restores the selected installation after managing it', async () => {
  const { revision, target } = mobilePluginSettings(true);
  mount('/settings/capabilities/plugins');
  const input = await screen.findByRole('searchbox', { name: '搜索插件' });
  fireEvent.change(input, { target: { value: '1.4' } });
  expect(await screen.findByText('没有匹配的结果')).toBeTruthy();
  fireEvent.click(screen.getByRole('button', { name: '清除筛选' }));
  fireEvent.click(screen.getByRole('button', { name: '筛选' }));
  fireEvent.click(screen.getByRole('button', { name: '未启用' }));
  fireEvent.change(input, { target: { value: 'recorder' } });
  const link = await screen.findByRole('link', { name: '查看录音详情' });
  const detail = new URL(link.getAttribute('href')!, 'https://example.test');
  expect(Object.fromEntries(detail.searchParams)).toEqual({
    plugin: revision.packageKey,
    installation: target.installation.id,
    packageId: revision.packageId,
    digest: revision.digest,
    panel: 'settings'
  });
  const panel = link.closest<HTMLElement>('.settings-layout-panel')!;
  panel.scrollTop = 412;
  fireEvent.scroll(panel);
  const key = screen.getByLabelText('location').dataset.key;
  fireEvent.click(link);
  fireEvent.click(await screen.findByRole('button', { name: '完成' }));
  expect(screen.getByLabelText('location').dataset.key).toBe(key);
  const returned = await screen.findByRole('link', { name: '查看录音详情' });
  expect(document.activeElement).toBe(returned);
  expect(returned.closest('.settings-layout-panel')?.scrollTop).toBe(412);
  expect(screen.getByRole('button', { name: '未启用' }).getAttribute('aria-pressed')).toBe('true');
  expect(screen.getByRole('searchbox')).toHaveProperty('value', 'recorder');
  const toggle = screen.getByRole('switch', { name: '启用 录音' });
  await waitFor(() => expect(toggle.hasAttribute('disabled')).toBe(false));
  fireEvent.click(toggle);
  await waitFor(() =>
    expect(pluginApiCommand).toHaveBeenCalledWith(
      '/api/v1/standard-plugins/installations/' + target.installation.id + '/enable',
      { expectedControlVersion: 4 }
    )
  );
});

it('hides stale mobile plugin settings on failure and retries the installation inventory', async () => {
  const emptyCatalog = vi.mocked(pluginApiGet).getMockImplementation()!;
  mobilePluginSettings(true);
  const { client } = mount('/settings/capabilities/plugins');
  await screen.findByRole('switch', { name: '启用 录音' });
  vi.mocked(pluginApiGet).mockRejectedValue(new Error('offline'));
  await act(async () => {
    await client.invalidateQueries({ queryKey: ['plugin-installations'] });
  });
  expect(await screen.findByText('无法读取目录')).toBeTruthy();
  expect(screen.queryByRole('switch')).toBeNull();
  vi.mocked(pluginApiGet).mockImplementation(emptyCatalog);
  fireEvent.click(screen.getByRole('button', { name: '重试' }));
  expect(await screen.findByText('尚未安装插件')).toBeTruthy();
  expect(pluginApiCommand).not.toHaveBeenCalled();
});

it.each([false, true])(
  'pins mobile web plugin controls to one release, stale=%s',
  async (stale) => {
    const { revision, target, latest } = mobilePluginSettings(false);
    mount(
      '/market/plugins?' +
        new URLSearchParams({
          plugin: revision.packageKey,
          panel: 'settings',
          installation: target.installation.id,
          digest: stale ? latest.digest : revision.digest,
          packageId: stale ? latest.packageId : revision.packageId
        })
    );
    if (stale) {
      expect(await screen.findByText('找不到此资源')).toBeTruthy();
      expect(screen.queryByRole('switch')).toBeNull();
      expect(pluginApiCommand).not.toHaveBeenCalled();
      return;
    }
    const toggle = await screen.findByRole('switch', { name: '启用插件' });
    expect(toggle.getAttribute('aria-checked')).toBe('false');
    fireEvent.click(toggle);
    await waitFor(() =>
      expect(pluginApiCommand).toHaveBeenCalledWith(
        '/api/v1/standard-plugins/installations/' + target.installation.id + '/enable',
        { expectedControlVersion: 4 }
      )
    );
  }
);

it('returns to real files from an unavailable native template library', async () => {
  phoneCatalog(true);
  mount('/market/templates');
  expect(screen.getByText('请在电脑端打开模板库。')).toBeTruthy();
  expect(screen.getByRole('link', { name: '返回文件列表' }).getAttribute('href')).toBe(
    '/files?section=self'
  );
  expect(pluginApiGet).not.toHaveBeenCalled();
});

it('returns from the market template list to the plugin that opened the preview', async () => {
  const origin = '/market/plugins?plugin=' + encodeURIComponent('@keeco/plugins/templates');
  mount({ pathname: '/market/templates', state: { templatePluginReturn: origin } });
  fireEvent.click(await screen.findByRole('button', { name: '返回插件详情' }));
  expect(screen.getByLabelText('location').textContent).toBe(origin);
});

it('keeps a saved workspace shortcut visible only while its plugin is active', async () => {
  const key = 'keeco.workspace-plugins.v1:local-owner:owner-one';
  localStorage.setItem(key, JSON.stringify({ '@keeco/plugins/model-routing': true }));
  onTestFinished(() => localStorage.removeItem(key));
  mockRoutingInstallation('active');
  const { name, href } = modelRoutingManagement;
  const { client } = mount(href, undefined, undefined, { workspace: true });
  const rail = within(screen.getByRole('navigation', { name: '主导航' }));
  expect((await rail.findByRole('link', { name })).getAttribute('href')).toBe(href);
  const refresh = () =>
    act(async () => {
      await client.invalidateQueries({ queryKey: ['plugin-installations'] });
    });
  mockRoutingInstallation('installed_disabled');
  await refresh();
  await waitFor(() => expect(rail.queryByRole('link', { name })).toBeNull());
  mockRoutingInstallation('active');
  await refresh();
  expect(await rail.findByRole('link', { name })).toBeTruthy();
  expect(pluginApiCommand).not.toHaveBeenCalled();
});

it('shows both Web consoles locally and opens a connected Web market without sending credentials', async () => {
  const session = '/api/v1/auth/management-session';
  vi.mocked(accountApiRequest).mockImplementation(async (path) => {
    if (path === '/api/v1/account/connection')
      return {
        mode: 'local',
        connections: [
          {
            id: 'web',
            name: '示例站点',
            state: 'connected',
            availability: 'available',
            baseUrl: 'https://site.example/?session=discard#secret'
          },
          {
            id: 'unsafe',
            name: '无效站点',
            state: 'connected',
            availability: 'available',
            baseUrl: 'https://user:secret@site.example/'
          }
        ]
      };
    throw new Error(path);
  });
  mount('/market/plugins', undefined, undefined, { session: auth as unknown as AuthContextValue });
  const library = within(await screen.findByLabelText('插件库'));
  expect(await library.findByRole('link', { name: /^平台管理/ })).toBeTruthy();
  fireEvent.click(library.getByRole('link', { name: /^租户控制台/ }));
  const launch = await screen.findByRole('link', { name: '在 示例站点 打开' });
  expect(launch.getAttribute('href')).toBe(
    'https://site.example/market/plugins?plugin=%40keeco%2Fplugins%2Ftenant-console'
  );
  expect(screen.queryByRole('link', { name: /无效站点/ })).toBeNull();
  expect(screen.queryByText('版本')).toBeNull();
  expect(screen.queryByRole('button', { name: /^安装/ })).toBeNull();
  expect(vi.mocked(accountApiRequest).mock.calls.some(([path]) => path.startsWith(session))).toBe(
    false
  );
});

it.each([
  ['platform-console', '平台管理', '/platform'],
  ['tenant-console', '租户控制台', '/console?tid=enterprise'],
  ['tenant-console', '租户控制台', null]
] as const)(
  'opens %s from the market and limits %s to its own lifecycle (%s)',
  async (key, name, href) => {
    const tenantId = key === 'tenant-console' ? 'enterprise' : '';
    const session = '/api/v1/auth/management-session';
    vi.mocked(accountApiRequest).mockImplementation(async (path, options) => {
      if (path === session && options?.method === 'POST') return { active: { tenantId } };
      if (path === session + '/tenant-console') return {};
      if (path === session)
        return {
          scopes: href ? [{ tenantId, name: '示例企业' }] : [],
          consoleInstallations: tenantId
            ? [{ tenantId, name: '示例企业', installed: !!href, revision: 3 }]
            : [],
          consolePlugins: [
            {
              key,
              packageKey: '@keeco/plugins/' + key,
              installationScope: tenantId ? 'enterprise' : 'deployment',
              name: { 'zh-CN': name },
              summary: { 'zh-CN': '管理服务' },
              origin: 'community',
              section: 'apps',
              version: '0.1.0',
              digest: key,
              platformState: href ? 'active' : 'not-installed'
            }
          ]
        };
      if (path === '/api/v1/account/connection') return { mode: 'local', connections: [] };
      throw new Error(path);
    });
    mount('/market/plugins', undefined, undefined, {
      workspace: true,
      session: { user: { accountId: id(81), productSurface: 'web' } } as AuthContextValue
    });
    const library = within(await screen.findByLabelText('插件库'));
    const offer = await library.findByRole('link', { name: new RegExp('^' + name) });
    expect(library.queryByRole('button', { name: '安装' + name })).toBeNull();
    fireEvent.click(offer);
    await screen.findByRole('heading', { name });
    expect(screen.queryByRole('button', { name: '安装插件' })).toBeNull();
    if (href) {
      const rail = within(screen.getByRole('navigation', { name: '主导航' }));
      expect((await rail.findByRole('link', { name })).getAttribute('href')).toBe(href);
      expect(accountApiRequest).not.toHaveBeenCalledWith(
        session + '/tenant-console',
        expect.anything()
      );
    }
    if (!tenantId) {
      expect(screen.getByRole('link', { name: '进入平台管理' }).getAttribute('href')).toBe(href);
    } else {
      const enterprise = within(screen.getByRole('group', { name: '示例企业' }));
      if (href) {
        expect(enterprise.getByRole('link', { name: '打开' }).getAttribute('href')).toBe(href);
      } else {
        expect(enterprise.queryByRole('link')).toBeNull();
        fireEvent.click(enterprise.getByRole('button', { name: '安装' }));
        const confirm = await screen.findByRole('dialog', {
          name: '为「示例企业」安装控制台插件？'
        });
        fireEvent.click(within(confirm).getByRole('button', { name: '确认安装' }));
        await waitFor(() =>
          expect(accountApiRequest).toHaveBeenCalledWith(
            session + '/tenant-console',
            expect.objectContaining({
              method: 'POST',
              body: { tenantId, installed: true, expectedRevision: 3, digest: key }
            })
          )
        );
      }
    }
    expect(pluginApiCommand).not.toHaveBeenCalled();
  }
);

it.each([
  ['/market/plugins', '@keeco/plugins/starmap', 'devices', '设备连接'],
  ['/settings/capabilities/plugins', '@keeco/plugins/device-link', 'devices', '设备连接'],
  ['/market/plugins', '@keeco/plugins/enterprise-link', 'enterprise', '企业连接'],
  ['/market/plugins', '@keeco/bundle-device-link', 'devices', '设备连接']
] as const)(
  'opens %s links for %s in the active Starweave workspace',
  async (path, packageKey, section, label) => {
    const pkg = {
      packageId: id(193),
      packageKey: '@keeco/plugins/starmap',
      hostKey: 'starmap',
      digest: 'starmap-release',
      originalVersion: '1.0.0',
      name: 'KeeCo 织星',
      components: [{ id: 'host', kind: 'bundle-host', name: 'host' }]
    };
    const fallback = vi.mocked(pluginApiGet).getMockImplementation()!;
    vi.mocked(pluginApiGet).mockImplementation(async (url, options) => {
      if (url.endsWith('/standard-plugins/packages')) return { packages: [pkg] } as never;
      if (url.endsWith('/standard-plugins/installations'))
        return [
          {
            revision: pkg,
            codeApproved: true,
            installation: {
              id: id(194),
              packageId: pkg.packageId,
              observedState: 'active',
              controlVersion: 1
            }
          }
        ] as never;
      return fallback(url, options);
    });
    vi.mocked(accountApiRequest).mockImplementation(async (url) => {
      if (url.endsWith('/account/connection')) return { mode: 'local', connections: [] };
      if (url.endsWith('/lan/status')) return { available: true, pairs: [], listener: 'off' };
      if (url.endsWith('/lan/sessions-list')) return { groups: [] };
      if (url.endsWith('/starmap/agent-groups')) return { groups: [], candidates: [] };
      throw new Error(url);
    });
    const runtime = createApplicationUI({
      bindings: [
        { pluginKey: 'keeco.starmap', version: '1.0.0', active: true, generation: 'installed' }
      ]
    });
    onTestFinished(() => runtime.dispose());
    await runtime.ready;
    const legacy = packageKey !== pkg.packageKey;
    mount(
      `${path}?plugin=${encodeURIComponent(packageKey)}${legacy ? '&digest=old' : ''}`,
      undefined,
      runtime.registry
    );
    expect(await screen.findByRole('heading', { name: 'KeeCo 织星' })).toBeTruthy();
    if (!legacy) {
      expect(screen.queryByRole('dialog')).toBeNull();
      fireEvent.click(await screen.findByRole('button', { name: '管理连接' }, { timeout: 30000 }));
    }
    const dialog = within(await screen.findByRole('dialog'));
    expect(dialog.getByRole('tab', { name: label, selected: true })).toBeTruthy();
    expect(screen.getByLabelText('location').textContent).toBe(
      '/market/plugins?plugin=%40keeco%2Fplugins%2Fstarmap&connections=' + section
    );
    fireEvent.click(dialog.getByRole('tab', { name: '设备连接' }));
    expect(await dialog.findByRole('button', { name: '连接设备' })).toBeTruthy();
    fireEvent.click(dialog.getByRole('tab', { name: '企业连接' }));
    expect(await dialog.findByRole('button', { name: '连接企业' })).toBeTruthy();
  }
);

function mockRoutingInstallation(observedState: string) {
  const pkg = {
    packageId: id(191),
    packageKey: '@keeco/plugins/model-routing',
    hostKey: 'model-routing',
    digest: 'routing-release',
    originalVersion: '0.1.0',
    name: modelRoutingManagement.name,
    components: [{ id: 'host', kind: 'bundle-host', name: 'host' }]
  };
  const fallback = vi.mocked(pluginApiGet).getMockImplementation()!;
  vi.mocked(pluginApiGet).mockImplementation(async (path, options) => {
    if (path.endsWith('/packages')) return { packages: [pkg] } as never;
    if (path.endsWith('/installations'))
      return [
        {
          revision: pkg,
          codeApproved: true,
          installation: { id: id(192), packageId: pkg.packageId, observedState, controlVersion: 2 }
        }
      ] as never;
    return fallback(path, options);
  });
}

it.each([
  '/settings/capabilities/plugins',
  '/settings/models?tab=routing',
  '/settings/capabilities/plugins?plugin=keeco.model-routing'
])('opens the standard model routing plugin detail from %s', async (path) => {
  mockRoutingInstallation('installed_disabled');
  vi.mocked(pluginApiQuery).mockResolvedValue({
    settings: { mode: 'off', candidates: [], minimumSavingsRatio: 0.1, revision: 0 },
    defaultKey: null,
    models: [],
    recent: []
  });
  mount(path);
  if (path === '/settings/capabilities/plugins') {
    fireEvent.click(await screen.findByRole('link', { name: '查看KeeCo 模型路由详情' }));
  }
  expect(await screen.findByRole('heading', { name: modelRoutingManagement.name })).toBeTruthy();
  expect(screen.getByLabelText('location').textContent).toBe(modelRoutingManagement.href);
  expect(await screen.findByRole('region', { name: '模型路由' })).toBeTruthy();
  expect(screen.getByText('自动路由插件已停用。路由设置将在启用后生效。')).toBeTruthy();
  fireEvent.click(screen.getByRole('switch', { name: '启用 KeeCo 模型路由', checked: false }));
  await waitFor(() =>
    expect(pluginApiCommand).toHaveBeenCalledWith(
      '/api/v1/standard-plugins/installations/' + id(192) + '/enable',
      { expectedControlVersion: 2 }
    )
  );
  expect(runtimePluginsApi.change).not.toHaveBeenCalled();
});

it.each(['active', 'installed_disabled'])(
  'loads and saves the full routing settings when the plugin is %s',
  async (state) => {
    const routingPath = '/api/self/v1/models/routing';
    const settings = {
      mode: 'observe',
      strategy: 'cost',
      candidates: ['candidate'],
      minimumSavingsRatio: 0.15,
      revision: 3
    };
    const view = {
      settings,
      defaultKey: 'default',
      models: [
        { value: 'default', label: 'Default model', missingFeatures: [] },
        { value: 'candidate', label: 'Candidate model', missingFeatures: [] }
      ],
      recent: []
    };
    const runtime = createApplicationUI({
      bindings: [
        {
          pluginKey: modelRoutingManagement.key,
          version: modelRoutingManagement.version,
          active: true,
          generation: 'routing-active'
        }
      ]
    });
    onTestFinished(() => runtime.dispose());
    await runtime.ready;
    mockRoutingInstallation(state);
    vi.mocked(pluginApiQuery).mockImplementation(async (path) => {
      if (path === routingPath) return view as never;
      throw new Error(`Unexpected query: ${path}`);
    });
    vi.mocked(pluginApiCommand).mockResolvedValue({
      ...view,
      settings: { ...settings, mode: 'auto', revision: 4 }
    });
    mount(
      modelRoutingManagement.href,
      undefined,
      state === 'active' ? runtime.registry : undefined
    );
    const routing = await screen.findByRole('region', { name: '模型路由' });
    expect(screen.getAllByRole('heading', { name: '自动路由' })).toHaveLength(1);
    expect(within(routing).getByRole('heading', { name: '工作模式' })).toBeTruthy();
    expect(within(routing).getByRole('heading', { name: '路由策略' })).toBeTruthy();
    expect(within(routing).getByRole('heading', { name: '候选模型' })).toBeTruthy();
    expect(
      (within(routing).getByRole('spinbutton', { name: '节省阈值' }) as HTMLInputElement).value
    ).toBe('15');
    expect(
      (within(routing).getByRole('radio', { name: '仅观察' }) as HTMLInputElement).checked
    ).toBe(true);
    expect(within(routing).getByText('Candidate model')).toBeTruthy();
    fireEvent.click(within(routing).getByRole('radio', { name: '自动' }));
    fireEvent.click(within(routing).getByRole('button', { name: '保存' }));
    await within(routing).findByText('已保存');
    expect(pluginApiCommand).toHaveBeenCalledWith(
      routingPath,
      { ...settings, mode: 'auto' },
      { signal: state === 'active' ? expect.any(AbortSignal) : undefined }
    );
    if (state === 'installed_disabled')
      expect(
        screen.getByRole('switch', { name: '启用 KeeCo 模型路由', checked: false })
      ).toBeTruthy();
    expect(pluginApiCommand).toHaveBeenCalledTimes(1);
  }
);

it.each(['active', 'installed_disabled'])(
  'opens routing records from the plugin menu while %s',
  async (state) => {
    mockRoutingInstallation(state);
    const runtime = createApplicationUI({
      bindings: [
        {
          pluginKey: modelRoutingManagement.key,
          version: modelRoutingManagement.version,
          active: true,
          generation: 'records-test'
        }
      ]
    });
    onTestFinished(() => runtime.dispose());
    await runtime.ready;
    const history = [
      {
        mode: 'auto',
        selected: { key: 'saved-model', reason: 'default' },
        applied: { key: 'saved-model', reason: 'default' },
        createdAt: '2026-11-28T05:00:00.000Z'
      }
    ];
    vi.mocked(pluginApiQuery).mockImplementation(async (path) => {
      if (path === '/api/self/v1/models/routing/records') return { records: history } as never;
      return {
        settings: { mode: 'off', candidates: [], minimumSavingsRatio: 0.1, revision: 0 },
        defaultKey: null,
        models: [],
        recent: history
      } as never;
    });
    mount(
      modelRoutingManagement.href,
      undefined,
      state === 'active' ? runtime.registry : undefined
    );
    await screen.findByRole('region', { name: '模型路由' });
    expect(screen.queryByText('最近路由')).toBeNull();
    expect(screen.queryByText('saved-model')).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'KeeCo 模型路由的更多操作' }));
    fireEvent.click(await screen.findByRole('menuitem', { name: '路由记录' }));
    expect(await screen.findByRole('heading', { name: '路由记录' })).toBeTruthy();
    expect(screen.getByLabelText('location').textContent).toBe(
      modelRoutingManagement.href + '&view=records'
    );
    expect(await screen.findByText('2026-11-28 13:00:00')).toBeTruthy();
    expect(screen.queryByRole('region', { name: '模型路由' })).toBeNull();
    fireEvent.click(screen.getByRole('link', { name: '返回路由配置' }));
    expect(await screen.findByRole('region', { name: '模型路由' })).toBeTruthy();
  }
);

it('offers automatic model selection when the active plugin has a usable saved candidate', async () => {
  const runtime = createApplicationUI();
  onTestFinished(() => runtime.dispose());
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const key = ['model-routing', 'owner-one', 'choice'];
  const view = {
    settings: { mode: 'auto', candidates: ['candidate'] },
    defaultKey: 'default',
    models: [{ value: 'candidate', missingFeatures: [] }]
  };
  const unconfigured = { ...view, settings: { ...view.settings, candidates: [] } };
  vi.mocked(pluginApiQuery).mockResolvedValue(unconfigured);
  const { result, rerender } = renderHook((open) => useAutomaticModelChoice('owner-one', open), {
    initialProps: false,
    wrapper: ({ children }) => (
      <QueryClientProvider client={client}>
        <UISurfaceProvider value={runtime.registry}>{children}</UISurfaceProvider>
      </QueryClientProvider>
    )
  });
  expect(result.current.mode).toBeUndefined();
  expect(pluginApiQuery).not.toHaveBeenCalled();
  await act(() =>
    runtime.reconcile({
      bindings: [
        {
          pluginKey: modelRoutingManagement.key,
          version: modelRoutingManagement.version,
          active: true,
          generation: 'active'
        }
      ]
    })
  );
  expect(pluginApiQuery).not.toHaveBeenCalled();
  rerender(true);
  await waitFor(() => expect(client.getQueryData(key)).toEqual(unconfigured));
  expect(pluginApiQuery).toHaveBeenCalledWith(
    '/api/self/v1/models/routing',
    expect.objectContaining({ query: { view: 'choice' } })
  );
  rerender(false);
  expect(result.current.mode).toBeUndefined();
  const variants = [
    [view, 'auto'],
    [{ ...view, models: [] }, undefined],
    [{ ...view, settings: { ...view.settings, mode: 'observe' } }, 'observe'],
    [{ ...view, settings: { ...view.settings, mode: 'off' } }, undefined],
    [view, 'auto']
  ] as const;
  for (const [saved, mode] of variants) {
    act(() => {
      client.setQueryData(key, saved);
    });
    await waitFor(() => expect(result.current.mode).toBe(mode));
  }
  await act(() => runtime.reconcile({ bindings: [] }));
  expect(result.current.mode).toBeUndefined();
  client.clear();
});

it('keeps the way back outside the busy detail and restores the catalog search', async () => {
  const fallback = vi.mocked(pluginApiGet).getMockImplementation()!;
  vi.mocked(pluginApiGet).mockImplementation((path, options) =>
    path === '/api/v1/standard-plugins/packages'
      ? new Promise<never>(() => {})
      : fallback(path, options)
  );
  vi.mocked(pluginApiGet).mockClear();
  mount('/market/plugins?q=office&plugin=office');
  const reads = vi.mocked(pluginApiGet).mock.calls.map(([path]) => path);
  expect(reads).not.toContain('/api/v1/standard-plugins/capabilities');
  expect(reads).not.toContain('/api/v1/plugin-resources/items');
  const loading = screen.getByRole('status', { name: '正在读取目录' });
  const back = screen.getByRole('button', { name: '返回插件目录' });
  expect(loading.contains(back)).toBe(false);
  fireEvent.click(back);
  expect(
    ((await screen.findByRole('textbox', { name: '搜索插件' })) as HTMLInputElement).value
  ).toBe('office');
});

it('opens the plugin and its installation control without waiting for the usage guide', async () => {
  const guide = vi
    .spyOn(catalogGuides, 'loadPluginGuides')
    .mockImplementation(() => new Promise<never>(() => {}));
  onTestFinished(() => guide.mockRestore());
  const fallback = vi.mocked(pluginApiGet).getMockImplementation()!;
  vi.mocked(pluginApiGet).mockImplementation(async (path, options) => {
    if (path.endsWith('/packages'))
      return {
        packages: [
          {
            packageKey: '@keeco/plugins/data',
            builtin: 'data',
            packageId: id(910),
            name: '灵玑织数',
            digest: 'data',
            components: []
          }
        ],
        installations: []
      } as never;
    return fallback(path, options);
  });
  const { container } = mount('/market/plugins?plugin=%40keeco%2Fplugins%2Fdata');
  expect(await screen.findByRole('button', { name: '安装插件' })).toBeTruthy();
  expect(guide).toHaveBeenCalledOnce();
  expect(container.querySelector('.loading-logo')).toBeNull();
  expect(vi.mocked(pluginApiGet).mock.calls.map(([path]) => path)).not.toContain(
    '/api/v1/standard-plugins/installations'
  );
});

it('shows catalog entries while import permission is pending', async () => {
  const fallback = vi.mocked(pluginApiGet).getMockImplementation()!;
  vi.mocked(pluginApiGet).mockImplementation(async (path, options) => {
    if (path.endsWith('/capabilities')) return new Promise<never>(() => {});
    if (path.endsWith('/packages'))
      return {
        packages: [
          {
            packageKey: 'user/office',
            packageId: id(910),
            digest: 'office',
            name: '办公助手',
            purpose: 'content',
            components: []
          }
        ]
      } as never;
    return fallback(path, options);
  });
  mount('/market/plugins');
  expect(await screen.findByRole('link', { name: /^办公助手/ })).toBeTruthy();
  expect(screen.queryByRole('status', { name: '正在读取目录' })).toBeNull();
});

it('keeps a single catalog status while independent agent sources are pending', async () => {
  const fallback = vi.mocked(pluginApiGet).getMockImplementation()!;
  vi.mocked(pluginApiGet).mockImplementation((path, options) =>
    path === '/api/v1/standard-plugins/packages'
      ? new Promise<never>(() => {})
      : fallback(path, options)
  );
  vi.mocked(useExternalAgents).mockReturnValue({
    data: undefined,
    loading: true,
    settled: false,
    refresh: async () => {}
  } as ReturnType<typeof useExternalAgents>);
  const { container } = mount('/market/agents');
  expect(screen.getByRole('status', { name: '正在读取目录' })).toBeTruthy();
  expect(container.querySelectorAll('.loading-logo')).toHaveLength(1);
});

it('keeps catalog filters above the loading, failure and retry results', async () => {
  const fallback = vi.mocked(pluginApiGet).getMockImplementation()!;
  let fail!: (error: Error) => void;
  const pending = new Promise<never>((_, reject) => {
    fail = reject;
  });
  let first = true;
  vi.mocked(pluginApiGet).mockImplementation(async (path, options) => {
    if (path === '/api/v1/standard-plugins/packages' && first) {
      first = false;
      return pending;
    }
    return fallback(path, options);
  });
  mount('/market/plugins');
  const filters = screen.getByRole('group', { name: '状态' });
  const loading = screen.getByRole('status', { name: '正在读取目录' });
  expect(filters.compareDocumentPosition(loading) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  fail(new Error('unavailable'));
  const failure = await screen.findByText('无法读取目录');
  expect(filters.compareDocumentPosition(failure) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  fireEvent.click(screen.getByRole('button', { name: '重试' }));
  const empty = await screen.findByText('此分类暂无可用内容');
  expect(filters.compareDocumentPosition(empty) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  expect(screen.getByRole('group', { name: '状态' })).toBe(filters);
});

it.each([
  ['plugins', '此分类暂无可用内容', '技能', '技能注册中心', '暂无已登记的技能'],
  ['skills', '暂无已登记的技能', '插件', '插件', '此分类暂无可用内容']
])(
  'keeps capability navigation available when switching from %s',
  async (from, empty, name, title, nextEmpty) => {
    const fallback = vi.mocked(pluginApiGet).getMockImplementation()!;
    let finishLoading!: () => void;
    const pending = new Promise<void>((resolve) => {
      finishLoading = resolve;
    });
    let switching = false;
    vi.mocked(pluginApiGet).mockImplementation(async (path, options) => {
      if (switching && path === '/api/v1/standard-plugins/packages') await pending;
      if (path === '/api/self/v1/skill') return { data: [] } as never;
      if (path.endsWith('/frameworks')) return [] as never;
      return fallback(path, options);
    });
    mount('/market/' + from);
    await screen.findByText(empty);
    const categories = screen.getByRole('navigation', { name: '能力分类' });
    const target = within(categories).getByRole('link', { name });

    switching = true;
    fireEvent.click(target);
    expect(screen.getByRole('navigation', { name: '能力分类' })).toBe(categories);
    expect(target.getAttribute('aria-current')).toBe('page');
    expect(screen.getByRole('heading', { name: title })).toBeTruthy();
    expect(screen.getByRole('textbox', { name: '搜索' + name })).toBeTruthy();
    expect(screen.getByRole('group', { name: '来源' })).toBeTruthy();
    expect(screen.getByRole('status', { name: '正在读取目录' })).toBeTruthy();

    finishLoading();
    await screen.findByText(nextEmpty);
  }
);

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
  fireEvent.click(await screen.findByRole('button', { name: '管理已安装能力', expanded: false }));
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
    name: 'KeeCo 权限许可',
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
  const card = await within(library).findByRole('link', { name: /^KeeCo 权限许可/ });
  expect(within(card).queryByText('KeeCo内置')).toBeNull();
  fireEvent.click(card);
  const header = (await screen.findByRole('heading', { name: 'KeeCo 权限许可' })).closest(
    'header'
  )!;
  expect(screen.getByRole('switch', { name: '启用 KeeCo 权限许可', checked: true })).toBeTruthy();
  expect(within(header).queryByText('已启用')).toBeNull();
  expect(screen.getAllByRole('switch')).toHaveLength(1);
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
  fireEvent.click(await screen.findByRole('button', { name: 'KeeCo 权限许可的更多操作' }));
  const menu = within(await screen.findByRole('menu'));
  expect(menu.getAllByRole('menuitem').map((item) => item.textContent)).toEqual([
    '关于插件',
    '查看授权记录',
    '卸载'
  ]);
  fireEvent.click(menu.getByRole('menuitem', { name: '查看授权记录' }));
  expect(screen.getByLabelText('location').textContent).toBe('/permission-control');
  const { marketReturnTo } = JSON.parse(screen.getByLabelText('navigation-state').textContent!);
  expect(marketReturnTo.pathname + marketReturnTo.search).toBe(origin);
  view.unmount();
  mount('/market/plugins?q=权限');
  const control = await screen.findByRole('switch', { name: '启用 KeeCo 权限许可', checked: true });
  expect(control.hasAttribute('disabled')).toBe(false);
  expect(control.closest('li')?.querySelector('.plugin-catalog-status')).toBeNull();
  vi.mocked(pluginApiCommand).mockImplementationOnce(async () => {
    installation.observedState = 'installed_disabled';
    installation.controlVersion++;
    return {} as never;
  });
  fireEvent.click(control);
  const disable = await screen.findByRole('dialog', { name: '停用KeeCo 权限许可？' });
  fireEvent.click(within(disable).getByRole('button', { name: '确认停用' }));
  await screen.findByRole('switch', { name: '启用 KeeCo 权限许可', checked: false });
  expect(pluginApiCommand).toHaveBeenCalledWith(
    `/api/v1/standard-plugins/installations/${installation.id}/disable`,
    { expectedControlVersion: 2 }
  );
  fireEvent.click(screen.getByRole('button', { name: 'KeeCo 权限许可的更多操作' }));
  fireEvent.click(await screen.findByRole('menuitem', { name: '卸载' }));
  vi.mocked(pluginApiCommand).mockImplementationOnce(async () => {
    installation.observedState = 'tombstoned';
    installation.controlVersion++;
    return {} as never;
  });
  const confirm = await screen.findByRole('dialog', { name: '卸载「KeeCo 权限许可」？' });
  fireEvent.click(within(confirm).getByRole('button', { name: '卸载' }));
  expect(await screen.findByRole('button', { name: '安装KeeCo 权限许可' })).toBeTruthy();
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
  expect(screen.queryByText(entryId)).toBeNull();
  expect(screen.queryByText('运行框架')).toBeNull();
});
it('shows one Feishu application with user features and no runtime or developer sections', async () => {
  const pkg = {
    originalVersion: '1',
    components: [{ id: 'host', name: 'host', kind: 'bundle-host' }],
    packageId: id(51),
    packageKey: '@keeco/plugins/feishu',
    digest: 'digest-a',
    hostKey: 'feishu',
    documentationFiles: [
      {
        path: 'README.md',
        title: '使用说明',
        digest: 'readme',
        content: '# 使用说明\n\n连接飞书账号后即可读取文档。'
      }
    ],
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
  const categories = within(screen.getByRole('group', { name: '来源' }));
  expect(categories.queryByRole('button', { name: 'Cordis 插件' })).toBeNull();
  const search = screen.getByRole('textbox', { name: '搜索插件' });
  fireEvent.change(search, { target: { value: '运行监测' } });
  expect(await screen.findByText('没有匹配的插件')).toBeTruthy();
  fireEvent.click(categories.getByRole('button', { name: 'KeeCo内置' }));
  fireEvent.change(search, { target: { value: 'other-release' } });
  expect(screen.queryByRole('link', { name: /飞书/ })).toBeNull();
  fireEvent.change(search, { target: { value: moduleName } });
  expect(await screen.findByText('没有匹配的插件')).toBeTruthy();
  fireEvent.change(search, { target: { value: '飞书' } });
  await waitFor(() => expect(library.getAllByRole('link')).toHaveLength(1));
  fireEvent.click(library.getByRole('link', { name: /飞书/ }));
  const about = (await screen.findByRole('heading', { name: '关于' })).closest('footer')!;
  const docs = within(about).getByRole('button', { name: '插件文档' });
  const detailKey = screen.getByLabelText('location').dataset.key;
  expect(screen.queryByText('连接飞书账号后即可读取文档。')).toBeNull();
  fireEvent.click(docs);
  const guide = within(await screen.findByRole('dialog', { name: '插件文档' }));
  expect(guide.getByText('连接飞书账号后即可读取文档。')).toBeTruthy();
  fireEvent.click(guide.getByRole('button', { name: /close|关闭/i }));
  await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
  expect(screen.getByLabelText('location').dataset.key).toBe(detailKey);
  expect(screen.getByRole('button', { name: '插件文档' })).toBe(docs);
  fireEvent.click(screen.getByRole('button', { name: '飞书的更多操作' }));
  fireEvent.click(await screen.findByRole('menuitem', { name: '插件详情' }));
  const additionalInfo = await screen.findByRole('dialog', { name: '插件详情' });
  expect(within(additionalInfo).getByRole('heading', { name: '功能概览' })).toBeTruthy();
  expect(within(additionalInfo).queryByText('插件文档')).toBeNull();
  expect(within(additionalInfo).queryByRole('heading', { name: '运行模块' })).toBeNull();
  expect(within(additionalInfo).queryByText('开发者信息')).toBeNull();
  expect(within(additionalInfo).queryByText('docs.read')).toBeNull();
  expect(within(additionalInfo).queryByText(moduleName)).toBeNull();
  fireEvent.click(within(screen.getByRole('dialog')).getByRole('button', { name: /close|关闭/i }));
  fireEvent.click(screen.getByRole('button', { name: '返回插件目录' }));
  expect(
    within(screen.getByRole('group', { name: '来源' })).getByRole('button', {
      name: 'KeeCo内置',
      pressed: true
    })
  ).toBeTruthy();
  expect((screen.getByRole('textbox', { name: '搜索插件' }) as HTMLInputElement).value).toBe(
    '飞书'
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
  expect(await screen.findByRole('heading', { name: '记忆服务' })).toBeTruthy();
  expect(screen.queryByRole('list', { name: '运行模块' })).toBeNull();
  expect(screen.queryByRole('link', { name: '记忆上下文' })).toBeNull();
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
    hostKey: 'sample',
    packageId: id(931),
    digest: 'old-revision',
    originalVersion: '1.0'
  };
  const other = { ...latest, packageKey: 'other', packageId: id(932), name: '另一个插件' };
  let installed: typeof latest = previous;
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

  fireEvent.click(await screen.findByRole('button', { name: '管理已安装能力', expanded: false }));
  const shortcuts = within(await screen.findByRole('navigation', { name: '已安装插件' }));
  const cards = within(screen.getByLabelText('插件库'));
  for (const list of [shortcuts, cards]) {
    expect(within(list.getByRole('link', { name: /示例插件/ })).getByText('有更新')).toBeTruthy();
    expect(within(list.getByRole('link', { name: /另一个插件/ })).queryByText('有更新')).toBeNull();
  }
  fireEvent.click(shortcuts.getByRole('link', { name: /示例插件/ }));
  await screen.findByRole('heading', { name: '示例插件' });
  const version = within(await screen.findByRole('region', { name: '版本与安装' }));
  expect(version.getByText('有更新')).toBeTruthy();
  fireEvent.click(await version.findByRole('button', { name: '更新' }));
  expect(pluginApiCommand).toHaveBeenCalledWith(
    `/api/v1/standard-plugins/installations/${id(933)}/upgrade`,
    { expectedControlVersion: 2, targetPackageId: latest.packageId }
  );
  await waitFor(() => expect(screen.queryByText('有更新')).toBeNull());
  expect(screen.queryByTitle('1 个插件可更新')).toBeNull();
});

it.each([
  ['1.1.0', '已安装其他版本', '切换到此版本'],
  ['1.0.0', '安装包有变化', '更换安装包']
] as const)(
  'switches a disabled Starweave installation to an unimported builtin version %s',
  async (targetVersion, status, action) => {
    const pkg = {
      hostKey: 'starmap',
      packageKey: '@keeco/plugins/starmap',
      name: 'KeeCo 织星',
      components: [{ id: 'host', kind: 'bundle-host', name: 'host' }]
    };
    const revision = { ...pkg, packageId: id(935), digest: 'previous', originalVersion: '1.0.0' };
    const offer = {
      ...pkg,
      key: 'starmap',
      digest: 'sha256:' + 'a'.repeat(64),
      version: targetVersion
    };
    const installation = {
      id: id(936),
      packageId: revision.packageId,
      observedState: 'installed_disabled',
      controlVersion: 3
    };
    let changed = false;
    let resume!: () => void;
    const waiting = new Promise<void>((resolve) => {
      resume = resolve;
    });
    const current = {
      ...revision,
      packageId: id(939),
      originalVersion: targetVersion,
      digest: offer.digest
    };
    const updated = { ...installation, packageId: current.packageId, controlVersion: 4 };
    const fallback = vi.mocked(pluginApiGet).getMockImplementation()!;
    vi.mocked(pluginApiGet).mockImplementation(async (path, options) => {
      if (path.endsWith('/packages')) {
        if (changed) await waiting;
        return {
          packages: changed ? [current, revision] : [revision],
          builtins: [offer],
          installations: [{ revision, installation }]
        } as never;
      }
      if (path.endsWith('/standard-plugins/installations'))
        return [
          changed
            ? { revision: current, installation: updated, codeApproved: false }
            : { revision, installation, codeApproved: true }
        ] as never;
      return fallback(path, options);
    });
    vi.mocked(pluginApiCommand).mockImplementationOnce(async () => {
      changed = true;
      return updated as never;
    });
    mount('/market/plugins?plugin=' + encodeURIComponent(pkg.packageKey));
    const version = within(await screen.findByRole('region', { name: '版本与安装' }));
    expect(version.getByText(status)).toBeTruthy();
    fireEvent.click(await version.findByRole('button', { name: action }));
    await waitFor(() =>
      expect(pluginApiCommand).toHaveBeenCalledExactlyOnceWith(
        '/api/v1/standard-plugins/builtins/starmap/install',
        {
          upgrade: {
            installationId: installation.id,
            expectedControlVersion: installation.controlVersion,
            targetDigest: offer.digest
          }
        }
      )
    );
    const enable = () => screen.getByRole<HTMLButtonElement>('switch', { name: '启用 KeeCo 织星' });
    await waitFor(() => expect(screen.queryByRole('button', { name: action })).toBeNull());
    expect(enable().disabled).toBe(true);
    fireEvent.click(enable());
    expect(pluginApiCommand).toHaveBeenCalledTimes(1);
    resume();
    await waitFor(() => expect(enable().disabled).toBe(false));
    fireEvent.click(enable());
    await waitFor(() =>
      expect(pluginApiCommand).toHaveBeenLastCalledWith(
        `/api/v1/standard-plugins/installations/${installation.id}/enable`,
        { expectedControlVersion: updated.controlVersion, approvedDigest: offer.digest }
      )
    );
  }
);

it.each(['confirmed', 'changed'] as const)(
  'rechecks the %s installation before resuming an active builtin',
  async (scenario) => {
    const pkg = {
      hostKey: 'starmap',
      packageKey: '@keeco/plugins/starmap',
      name: 'KeeCo 织星',
      components: [{ id: 'host', kind: 'bundle-host', name: 'host' }]
    };
    const offer = { ...pkg, key: 'starmap', digest: 'sha256:' + 'a'.repeat(64), version: '1.0.0' };
    const original = { ...pkg, packageId: id(935), digest: 'previous', originalVersion: '1.0.0' };
    const current = { ...original, packageId: id(939), digest: offer.digest };
    const installation = {
      id: id(936),
      packageId: original.packageId,
      observedState: 'active',
      controlVersion: 3
    };
    const updated = {
      ...installation,
      packageId: current.packageId,
      observedState: 'installed_disabled',
      controlVersion: 4
    };
    let changed = false;
    const fallback = vi.mocked(pluginApiGet).getMockImplementation()!;
    vi.mocked(pluginApiGet).mockImplementation(async (path, options) => {
      if (path.endsWith('/packages'))
        return { packages: changed ? [current, original] : [original], builtins: [offer] } as never;
      if (path.endsWith('/standard-plugins/installations'))
        return [
          {
            revision: changed ? current : original,
            installation: changed
              ? scenario === 'changed'
                ? { ...updated, controlVersion: 5 }
                : updated
              : installation,
            control: { phase: 'idle' },
            codeApproved: !changed
          }
        ] as never;
      return fallback(path, options);
    });
    vi.mocked(pluginApiCommand).mockImplementationOnce(async () => {
      changed = true;
      return updated as never;
    });
    mount('/market/plugins?plugin=' + encodeURIComponent(pkg.packageKey));
    fireEvent.click(await screen.findByRole('button', { name: '更换安装包' }));
    const dialog = within(await screen.findByRole('dialog', { name: '更换安装包并重新启用？' }));
    expect(pluginApiCommand).not.toHaveBeenCalled();
    fireEvent.click(dialog.getByRole('button', { name: '更换并启用' }));
    await waitFor(() =>
      expect(pluginApiCommand).toHaveBeenNthCalledWith(
        1,
        '/api/v1/standard-plugins/builtins/starmap/install',
        {
          upgrade: {
            installationId: installation.id,
            expectedControlVersion: 3,
            targetDigest: offer.digest,
            replaceActive: true
          }
        }
      )
    );
    if (scenario === 'changed') {
      await screen.findByText(/安装状态已变化/);
      expect(pluginApiCommand).toHaveBeenCalledTimes(1);
      const enable = await screen.findByRole<HTMLButtonElement>('switch', {
        name: '启用 KeeCo 织星'
      });
      await waitFor(() => expect(enable.disabled).toBe(false));
      fireEvent.click(enable);
      await waitFor(() =>
        expect(pluginApiCommand).toHaveBeenNthCalledWith(
          2,
          `/api/v1/standard-plugins/installations/${installation.id}/enable`,
          { expectedControlVersion: 5, approvedDigest: offer.digest }
        )
      );
      expect(screen.queryByText(/安装状态已变化/)).toBeNull();
    } else {
      await waitFor(() =>
        expect(pluginApiCommand).toHaveBeenNthCalledWith(
          2,
          `/api/v1/standard-plugins/installations/${installation.id}/enable`,
          { expectedControlVersion: updated.controlVersion, approvedDigest: offer.digest }
        )
      );
    }
  }
);

it.each([
  ['capability_contract_mismatch', /插件声明与实际注册的能力不一致/],
  ['component_failed', /插件组件未能启动/]
] as const)(
  'shows %s once beside recovery and clears it after recovery',
  async (reason, message) => {
    const revision = {
      packageKey: '@example/connector',
      packageId: id(937),
      digest: 'current',
      originalVersion: '1.0.0',
      name: '示例连接器',
      components: [{ id: 'host', kind: 'bundle-host', name: 'host' }]
    };
    let failed = false;
    let controlVersion = 2;
    const fallback = vi.mocked(pluginApiGet).getMockImplementation()!;
    vi.mocked(pluginApiGet).mockImplementation(async (path, options) => {
      if (path.endsWith('/packages')) return { packages: [revision] } as never;
      if (path.endsWith('/standard-plugins/installations'))
        return [
          {
            revision,
            codeApproved: true,
            control: { phase: failed ? 'activation_failed' : 'idle', acquisitions: [] },
            installation: {
              id: id(938),
              packageId: revision.packageId,
              observedState: failed ? 'failed' : 'installed_disabled',
              controlVersion,
              lastError: failed ? reason : null
            }
          }
        ] as never;
      return fallback(path, options);
    });
    vi.mocked(pluginApiCommand)
      .mockImplementationOnce(async () => {
        failed = true;
        controlVersion++;
        throw new ApiError(502, 'Activation failed', {
          error: { code: 'activation_failed', reason }
        });
      })
      .mockImplementationOnce(async () => {
        failed = false;
        controlVersion++;
        return {} as never;
      });
    mount('/market/plugins?plugin=' + encodeURIComponent(revision.packageKey));
    fireEvent.click(await screen.findByRole('switch', { name: '启用 示例连接器', checked: false }));
    const version = within(await screen.findByRole('region', { name: '版本与安装' }));
    await version.findByRole('button', { name: '恢复安装' });
    expect(screen.queryByRole('switch', { name: '启用 示例连接器' })).toBeNull();
    expect(pluginApiCommand).toHaveBeenCalledExactlyOnceWith(
      '/api/v1/standard-plugins/installations/' + id(938) + '/enable',
      { expectedControlVersion: 2 }
    );
    expect(screen.getByText(message)).toBe(version.getByText(message));
    fireEvent.click(version.getByRole('button', { name: '恢复安装' }));
    await screen.findByRole('switch', { name: '启用 示例连接器', checked: false });
    expect(pluginApiCommand).toHaveBeenLastCalledWith(
      '/api/v1/standard-plugins/installations/' + id(938) + '/recover',
      { expectedControlVersion: 3 }
    );
    expect(screen.queryByText(message)).toBeNull();
    expect(screen.queryByRole('button', { name: '恢复安装' })).toBeNull();
  }
);

it('switches between collaboration, search and management while keeping active filters', async () => {
  const fallback = vi.mocked(pluginApiGet).getMockImplementation()!;
  const packages = [
    ['whiteboard', '白板'],
    ['monitor', 'KeeCo Monitor'],
    ['data', '灵玑织数']
  ].map(([hostKey, name], index) => ({
    packageId: id(401 + index),
    packageKey: '@keeco/plugins/' + hostKey,
    digest: hostKey,
    hostKey,
    name,
    summary: '团队工具',
    originalVersion: '1.0',
    components: []
  }));
  vi.mocked(pluginApiGet).mockImplementation(async (path, options) => {
    if (path.endsWith('/packages')) return { packages } as never;
    if (path.endsWith('/installations'))
      return [packages[0], packages[2]].map((revision, index) => ({
        installation: { id: id(414 + index), observedState: 'active', controlVersion: 1 },
        revision
      })) as never;
    return fallback(path, options);
  });
  mount('/market/plugins');
  const banner = await screen.findByRole('button', { name: /连接你的协作工具/ });
  const library = () => within(screen.getByLabelText('插件库'));
  fireEvent.click(banner);
  expect(
    library()
      .getAllByRole('link')
      .map((link) => link.querySelector('strong')?.textContent)
  ).toEqual(['白板', '灵玑织数']);
  expect(screen.getByRole('button', { name: '导入插件' })).toBeTruthy();
  fireEvent.change(screen.getByRole('textbox', { name: '搜索插件' }), {
    target: { value: '团队' }
  });
  expect(library().getAllByRole('link')).toHaveLength(3);
  expect(library().queryByRole('heading')).toBeNull();
  expect(screen.queryByRole('button', { name: /连接你的协作工具/ })).toBeNull();
  fireEvent.click(screen.getByRole('button', { name: 'KeeCo内置' }));
  fireEvent.click(screen.getByRole('button', { name: '管理' }));
  expect(screen.getByRole('button', { name: 'KeeCo内置', pressed: true })).toBeTruthy();
  expect(screen.getByLabelText('location').textContent).toContain('layout=list');
  expect(library().getAllByRole('link')).toHaveLength(2);
  expect(library().queryByRole('link', { name: /KeeCo Monitor/ })).toBeNull();
  expect(library().getByRole('heading', { name: '灵玑OS' })).toBeTruthy();
  fireEvent.click(screen.getByRole('button', { name: '返回' }));
  expect(screen.getByLabelText('location').textContent).not.toContain('layout=list');
  expect(library().getByRole('link', { name: /KeeCo Monitor/ })).toBeTruthy();
  expect(library().queryByRole('heading')).toBeNull();
  expect(screen.getByRole('button', { name: 'KeeCo内置', pressed: true })).toBeTruthy();
});

it('can leave an empty installed view and clear an empty failure filter', async () => {
  mount('/market/plugins?view=installed');
  fireEvent.click(await screen.findByRole('button', { name: '查看全部插件' }));
  fireEvent.click(await screen.findByRole('button', { name: '失败' }));
  expect(await screen.findByText('没有安装失败的插件')).toBeTruthy();
  fireEvent.click(screen.getByRole('button', { name: '清除筛选' }));
  expect(screen.getByLabelText('location').textContent).toBe('/market/plugins');
});

it('clears both the plugin source and installed view from a filtered empty directory', async () => {
  mount('/market/plugins?source=user&view=installed');
  await screen.findByText('没有符合条件的插件');
  fireEvent.click(screen.getByRole('button', { name: '清除筛选' }));
  expect(screen.getByLabelText('location').textContent).toBe('/market/plugins');
});

it('opens enterprise connections from an empty enterprise plugin directory', async () => {
  mockEnterpriseDirectory({ plugins: [] });
  mount('/market/plugins?source=enterprise');
  await screen.findByText('当前账号暂无可用的企业插件');
  fireEvent.click(screen.getByRole('button', { name: '查看企业连接' }));
  expect(screen.getByLabelText('location').textContent).toBe(
    '/market/plugins?plugin=%40keeco%2Fplugins%2Fstarmap&connections=enterprise'
  );
});

it('offers a community connection when there are no disabled community plugins', async () => {
  const fallback = vi.mocked(pluginApiGet).getMockImplementation()!;
  vi.mocked(pluginApiGet).mockImplementation((path, options) =>
    path.endsWith('/packages')
      ? Promise.resolve({
          packages: [],
          connections: { enterprise: false, community: true }
        } as never)
      : fallback(path, options)
  );
  mount('/market/plugins?source=community&status=installed_disabled');
  await screen.findByText('没有已停用的插件');
  expect(screen.getByRole('button', { name: '关联社区账号' })).toBeTruthy();
  expect(screen.queryByRole('button', { name: '清除筛选' })).toBeNull();
});

it('groups plugins into presentation shelves and keeps the source off the cards', async () => {
  const pkg = { packageId: id(31), digest: 'digest', originalVersion: '1.0', components: [] };
  const applications = [
    ['agenda', '日程'],
    ['calendar', '系统日历'],
    ['directory', '通讯录'],
    ['documents', 'KeeCo Office'],
    ['knowledge-subscription', 'KeeCo 内容订阅'],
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
    { ...pkg, packageKey: '@keeco/plugins/klein', hostKey: 'klein' },
    { ...pkg, packageKey: '@keeco/plugins/klein', digest: 'other-content', name: '灵玑•Klein' },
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
            name: { 'zh-CN': '灵玑众忆', en: 'LinkeeMem' },
            summary: { 'zh-CN': '插件声明的共享记忆介绍' },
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
          revision: packages[1]
        },
        {
          installation: { id: id(36), observedState: 'releasing', controlVersion: 2 },
          revision: packages[4]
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
  expect((await within(library).findAllByRole('heading')).map((h) => h.textContent)).toEqual([
    '灵玑OS',
    'KeeCo 内置',
    '应用集成',
    '生成作品',
    '其他'
  ]);
  const section = (title: string) =>
    within(library).getByRole('heading', { name: title }).closest('section')!;
  const linkee = section('灵玑OS');
  const keeco = section('KeeCo 内置');
  const integrations = section('应用集成');
  const generated = section('生成作品');
  const other = section('其他');
  const byName = (scope: HTMLElement, name: string) =>
    within(scope).getByRole('link', { name: new RegExp('^' + name) });
  for (const { name } of applications) expect(byName(keeco, name)).toBeTruthy();
  for (const { name } of commands) expect(byName(keeco, name)).toBeTruthy();
  const memoryPlugin = within(linkee).getByRole('link', { name: /灵玑众忆/ });
  expect(memoryPlugin.getAttribute('href')).toBe('/market/plugins?plugin=linkeemem');
  expect(within(memoryPlugin).getByText('灵玑')).toBeTruthy();
  expect(within(memoryPlugin).getByText('共享记忆')).toBeTruthy();
  const communityPlugin = within(linkee).getByRole('link', { name: /^灵玑社区/ });
  expect(within(communityPlugin).queryByText('KeeCo')).toBeNull();
  expect(within(communityPlugin).getByText('灵玑')).toBeTruthy();
  expect(within(communityPlugin).getByText('社区')).toBeTruthy();
  expect(within(communityPlugin).getByText('作品分享')).toBeTruthy();
  expect(within(keeco).getByRole('link', { name: /白板/ })).toBeTruthy();
  const imported = within(other).getByRole('link', { name: /灵玑•Klein/ });
  expect(imported.querySelector('img')?.getAttribute('src')).toBe(capabilityMarks.plugin);
  expect(within(imported).queryByText('KeeCo')).toBeNull();
  expect(within(imported).queryByText('灵玑')).toBeNull();
  expect(within(imported).queryByText('Klein 生成')).toBeNull();
  expect(within(imported).queryByText('工具')).toBeNull();
  const kleinPlugin = within(generated).getByRole('link', { name: /Plane/ });
  expect(within(kleinPlugin).queryByText('Klein 生成')).toBeNull();
  // The source is a filter and a detail fact; a card does not repeat it underneath itself.
  for (const link of [memoryPlugin, communityPlugin, imported, kleinPlugin])
    expect(link.closest('li')!.querySelector('.capability-item-source')).toBeNull();
  fireEvent.click(await screen.findByRole('button', { name: '管理已安装能力', expanded: false }));
  const shortcuts = screen.getByRole('navigation', { name: '已安装插件' });
  for (const [name, logo] of [
    ['GitHub', capabilityMarks.plugin],
    ['Gitee', '/supplied/gitee.png'],
    ['腾讯会议', '/supplied/tencent-meeting.png']
  ] as const) {
    const card = within(integrations).getByRole('link', { name: new RegExp(name) });
    const shortcut = within(shortcuts).getByRole('link', { name });
    for (const link of [card, shortcut]) {
      expect(link.querySelector('img')?.getAttribute('src')).toBe(logo);
    }
  }
  expect(within(integrations).getByRole('link', { name: /示例服务/ })).toBeTruthy();
  expect(
    within(linkee).getByRole('switch', { name: '启用 灵玑拓镜', checked: false })
  ).toBeTruthy();
  expect(within(keeco).queryByRole('switch', { name: '启用 灵玑拓镜' })).toBeNull();
  const releasing = within(linkee).getByRole('switch', { name: '启用 托管连接器', checked: false });
  expect(releasing.hasAttribute('disabled')).toBe(true);
  expect(within(library).queryByText('已安装其他版本')).toBeNull();
  fireEvent.click(memoryPlugin);
  expect(await screen.findByRole('heading', { name: '灵玑众忆' })).toBeTruthy();
  expect(screen.getByText('插件声明的共享记忆介绍')).toBeTruthy();
  fireEvent.click(screen.getByRole('button', { name: /^灵玑众忆记忆使用指南/ }));
  const skillInfo = within(await screen.findByRole('dialog'));
  expect(skillInfo.getByText('用途')).toBeTruthy();
  expect(skillInfo.queryByRole('link')).toBeNull();
  fireEvent.click(skillInfo.getByRole('button', { name: '完成' }));
  expect(screen.queryByRole('link', { name: 'MCP 注册中心' })).toBeNull();
  fireEvent.click(screen.getByRole('button', { name: '返回插件目录' }));
  fireEvent.click(
    (
      await within(screen.getByLabelText('插件库')).findByText('灵玑拓镜', { selector: 'strong' })
    ).closest('a')!
  );
  await screen.findByRole('heading', { name: '灵玑拓镜' });
  expect(within(screen.getByLabelText('插件详情正文')).getByText('KeeCo内置')).toBeTruthy();
  fireEvent.click(screen.getByRole('button', { name: '返回插件目录' }));
  const sources = () => within(screen.getByRole('group', { name: '来源' }));
  const status = () => within(screen.getByRole('group', { name: '状态' }));
  expect(
    sources()
      .getAllByRole('button')
      .map((button) => button.textContent)
  ).toEqual(['全部', 'KeeCo内置', '仅用户']);
  fireEvent.click(status().getByRole('button', { name: '已安装' }));
  expect(screen.queryByText('灵玑众忆')).toBeNull();
  expect(within(library).getByRole('link', { name: /示例服务/ })).toBeTruthy();
  // Which sources are offered does not depend on what the current view happens to hold.
  expect(
    sources()
      .getAllByRole('button')
      .map((button) => button.textContent)
  ).toEqual(['全部', 'KeeCo内置', '仅用户']);
  fireEvent.click(status().getByRole('button', { name: '已安装' }));
  fireEvent.click(sources().getByRole('button', { name: '仅用户' }));
  await waitFor(() => {
    const filtered = within(screen.getByLabelText('插件库'));
    expect(filtered.getAllByRole('link')).toHaveLength(2);
    expect(filtered.getByRole('link', { name: /Plane/ })).toBeTruthy();
    expect(filtered.queryByRole('heading', { name: '应用集成' })).toBeNull();
  });
  expect(sources().getByRole('button', { name: '仅用户', pressed: true })).toBeTruthy();
  fireEvent.click(sources().getByRole('button', { name: 'KeeCo内置' }));
  await waitFor(() =>
    expect(within(screen.getByLabelText('插件库')).queryByText('灵玑•Klein')).toBeNull()
  );
  expect(within(screen.getByLabelText('插件库')).getByText('共享记忆')).toBeTruthy();
});
it.each([
  {
    category: 'plugins',
    connections: { enterprise: false, community: false },
    offered: ['KeeCo内置', '仅用户']
  },
  {
    category: 'plugins',
    connections: { enterprise: true, community: false },
    offered: ['KeeCo内置', '仅用户', '企业']
  },
  {
    category: 'plugins',
    connections: { enterprise: false, community: true },
    offered: ['KeeCo内置', '仅用户', '社区']
  },
  {
    category: 'agents',
    connections: { enterprise: true, community: true },
    offered: ['KeeCo内置', '仅用户', '企业', '社区']
  },
  {
    category: 'skills',
    connections: { enterprise: true, community: true },
    offered: ['KeeCo内置', '仅用户', '企业', '社区']
  }
] as const)(
  'offers the sources whose connection plugins the host reports as running on the $category directory',
  async ({ category, connections, offered }) => {
    const fallback = vi.mocked(pluginApiGet).getMockImplementation()!;
    vi.mocked(pluginApiGet).mockImplementation((path, options) =>
      path.endsWith('/packages')
        ? Promise.resolve({ packages: [], connections } as never)
        : fallback(path, options)
    );
    mount('/market/' + category);
    const sources = await screen.findByRole('group', { name: '来源' });
    // The row settles once the catalog has loaded.
    await waitFor(() =>
      expect(
        within(sources)
          .getAllByRole('button')
          .map((button) => button.textContent)
      ).toEqual(['全部', ...offered])
    );
  }
);
it('names an empty source and offers the step that can fill it', async () => {
  const fallback = vi.mocked(pluginApiGet).getMockImplementation()!;
  vi.mocked(pluginApiGet).mockImplementation((path, options) =>
    path.endsWith('/packages')
      ? Promise.resolve({
          packages: [],
          connections: { enterprise: true, community: true }
        } as never)
      : path.endsWith('/linkee-community')
        ? Promise.resolve({
            enabled: true,
            account: linkedCommunityAccount,
            expiresAt: communityExpiration(),
            authorization: verifiedCommunityAuthorization
          } as never)
        : fallback(path, options)
  );
  mount('/market/plugins');
  const sources = await screen.findByRole('group', { name: '来源' });
  const pick = (name: string) => within(sources).getByRole('button', { name });
  // Enterprise and community are offered once the catalog has reported the connection plugins.
  fireEvent.click(await within(sources).findByRole('button', { name: '企业' }));
  expect(await screen.findByText('尚未连接企业')).toBeTruthy();
  expect(screen.queryByText('清除筛选')).toBeNull();
  expect(screen.getByRole('button', { name: '企业连接' })).toBeTruthy();
  fireEvent.click(pick('社区'));
  expect(await screen.findByText('暂无来自社区的插件')).toBeTruthy();
  // Each step is the primary action of its empty state and opens where the source is filled.
  fireEvent.click(screen.getByRole('button', { name: '浏览灵玑社区' }));
  await waitFor(() =>
    expect(screen.getByLabelText('location').textContent).toContain('view=community')
  );
  fireEvent.click(pick('仅用户'));
  expect(await screen.findByText('暂无仅自己可用的插件')).toBeTruthy();
  expect(screen.getByRole('button', { name: '本地导入' })).toBeTruthy();
  fireEvent.click(pick('KeeCo内置'));
  expect(await screen.findByText('暂无 KeeCo 内置的插件')).toBeTruthy();
  // KeeCo's own source has no step to offer, so the state carries text only.
  expect(screen.queryByRole('button', { name: '企业连接' })).toBeNull();
  expect(screen.queryByRole('button', { name: '本地导入' })).toBeNull();
  fireEvent.click(pick('企业'));
  fireEvent.click(await screen.findByRole('button', { name: '企业连接' }));
  await waitFor(() =>
    expect(screen.getByLabelText('location').textContent).toBe(
      '/market/plugins?plugin=%40keeco%2Fplugins%2Fstarmap&connections=enterprise'
    )
  );
});
it.each([
  ['skills', '社区', '暂无来自社区的技能', '关联社区账号'],
  ['skills', '仅用户', '暂无仅自己可用的技能', '本地导入'],
  ['agents', '仅用户', '暂无仅自己可用的智能体', '创建智能体'],
  ['agents', 'KeeCo内置', '暂无 KeeCo 内置的智能体', null]
] as const)(
  'names an empty $1 source in the $0 directory',
  async (category, source, title, action) => {
    const fallback = vi.mocked(pluginApiGet).getMockImplementation()!;
    vi.mocked(pluginApiGet).mockImplementation((path, options) =>
      path.endsWith('/packages')
        ? Promise.resolve({
            packages: [],
            connections: { enterprise: true, community: true }
          } as never)
        : path === '/api/self/v1/skill' || path.endsWith('/approvals')
          ? Promise.resolve({ data: [] } as never)
          : fallback(path, options)
    );
    mount('/market/' + category);
    const sources = await screen.findByRole('group', { name: '来源' });
    fireEvent.click(await within(sources).findByRole('button', { name: source }));
    expect(await screen.findByText(title)).toBeTruthy();
    expect(screen.queryByText('清除筛选')).toBeNull();
    if (action) expect(screen.getByText(action)).toBeTruthy();
  }
);

const enterpriseConnection = {
  id: id(850),
  accountId: id(851),
  deviceId: id(852),
  baseUrl: 'https://enterprise.example.test',
  state: 'connected',
  availability: 'available',
  enterprises: [{ id: id(853), name: '示例企业' }]
};

function mockEnterpriseDirectory(catalog: unknown, connections = [enterpriseConnection]) {
  const fallback = vi.mocked(pluginApiGet).getMockImplementation()!;
  vi.mocked(pluginApiGet).mockImplementation((path, options) =>
    path === '/api/v1/standard-plugins/packages'
      ? Promise.resolve({
          packages: [],
          connections: { enterprise: true, community: false }
        } as never)
      : fallback(path, options)
  );
  const request = vi.mocked(accountApiRequest);
  const original = request.getMockImplementation()!;
  request.mockImplementation(async (path, options) => {
    if (path === '/api/v1/account/connection') return { mode: 'local', connections } as never;
    if (path.endsWith('/resources/catalog')) {
      if (catalog instanceof Error) throw catalog;
      return catalog as never;
    }
    return original(path, options);
  });
}

it.each([
  ['agents', '智能体'],
  ['plugins', '插件'],
  ['skills', '技能']
] as const)('queries the existing connection for enterprise %s', async (kind, label) => {
  const source = { ...enterpriseConnection.enterprises[0], kind: 'organization' };
  mockEnterpriseDirectory({
    agents: [],
    [kind]: [
      { id: id(854), name: { zh: `企业${label}示例`, en: 'Organization example' }, source },
      { id: id(855), name: '不属于当前企业', source: { ...source, id: id(856) } }
    ]
  });
  mount('/market/' + kind + '?source=enterprise');
  const name = `企业${label}示例`;
  expect(await screen.findByText(name)).toBeTruthy();
  expect(screen.queryByText('不属于当前企业')).toBeNull();
  expect(accountApiRequest).toHaveBeenCalledWith(
    '/api/v1/account/resources/catalog',
    expect.objectContaining({
      body: {
        connectionId: enterpriseConnection.id,
        input: { includeEnterpriseCapabilities: true }
      }
    })
  );
  if (kind === 'agents') {
    fireEvent.click(screen.getByRole('button', { name: new RegExp(name) }));
    const dialog = await screen.findByRole('dialog');
    expect(accountApiRequest).not.toHaveBeenCalledWith(
      '/api/v1/account/resources/agent',
      expect.anything()
    );
    fireEvent.click(within(dialog).getByRole('button', { name: 'Close' }));
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
  } else {
    expect(screen.getByRole('link', { name: '打开企业服务' }).getAttribute('href')).toBe(
      'https://enterprise.example.test'
    );
  }
  fireEvent.change(screen.getByRole('textbox', { name: '搜索' + label }), {
    target: { value: '无匹配' }
  });
  expect(
    await screen.findByText(kind === 'plugins' ? '没有匹配的插件' : '没有匹配的结果')
  ).toBeTruthy();
  expect(screen.queryByText(name)).toBeNull();
});

it.each([
  [{ agents: [] }, '企业服务尚未提供技能目录'],
  [
    { skills: [], enterpriseCatalog: { skills: { denied: [id(853)] } } },
    '当前账号缺少企业技能的查看权限'
  ],
  [new Error('offline'), '授权资源暂时无法读取'],
  [{ skills: [] }, '当前账号暂无可用的企业技能']
] as const)('reports the enterprise skill directory state as %s', async (catalog, title) => {
  mockEnterpriseDirectory(catalog);
  mount('/market/skills?source=enterprise');
  expect(await screen.findByText(title)).toBeTruthy();
  expect(screen.queryByRole('button', { name: '企业连接' })).toBeNull();
});

it.each([
  { form: 'pairs', localizedTags: [{ 'zh-CN': '字符统计', en: 'Character counts' }] },
  {
    form: 'locale lists',
    localizedTags: { 'zh-CN': ['字符统计', '文本'], en: ['Character counts'] }
  }
])(
  'searches app-defined tags from $form and keeps the source and the declared purpose readable',
  async ({ localizedTags }) => {
    const pkg = {
      packageId: id(81),
      packageKey: 'text-kit',
      digest: 'text-kit-digest',
      components: [],
      name: 'Text kit',
      purpose: 'content',
      localizedTags
    };
    const fallback = vi.mocked(pluginApiGet).getMockImplementation()!;
    vi.mocked(pluginApiGet).mockImplementation((path, options) =>
      path.endsWith('/packages')
        ? Promise.resolve({ packages: [pkg] } as never)
        : fallback(path, options)
    );
    mount('/market/plugins?source=user&q=Character+counts');
    const row = await screen.findByRole('link', { name: /Text kit/ });
    expect(within(row).getByText('字符统计')).toBeTruthy();
    const language = i18n.language;
    try {
      await act(async () => {
        await i18n.changeLanguage('en-US');
      });
      // One purpose is the whole list, so the page title stands in for a section heading.
      expect(within(screen.getByLabelText('Plugin library')).queryByRole('heading')).toBeNull();
      expect(within(row).getByText('Character counts')).toBeTruthy();
      expect(within(row).queryByText('字符统计')).toBeNull();
      expect(
        within(screen.getByRole('group', { name: 'Source' })).getByRole('button', {
          name: 'User only',
          pressed: true
        })
      ).toBeTruthy();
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
    const hostSettingsPath = '/api/v1/knowledge-subscription/host-settings';
    const hostSettings = {
      ffmpeg: '/usr/bin/ffmpeg',
      ffprobe: '/usr/bin/ffprobe',
      videoOrientation: 'portrait',
      cdnHosts: [{ host: 'old.example.org', sourceName: null as string | null }]
    };
    const hostSettingsView = () => ({
      ...hostSettings,
      networkHosts: hostSettings.cdnHosts.map(({ host }) => host)
    });
    vi.mocked(pluginApiCommand).mockImplementation(async (path, body) => {
      if (path.endsWith('/enable')) {
        enabled = true;
        return {} as never;
      }
      if (path.endsWith('/sources/preview'))
        return {
          listing: 'https://journal.example.org/news',
          articles: [{ title: '本期文章', url: 'https://journal.example.org/article' }],
          imageHosts: ['images.example.org', 'other-cdn.example.org']
        } as never;
      if (path === hostSettingsPath + '/cdn') {
        const { action, host } = body as { action: string; host: string };
        hostSettings.cdnHosts =
          action === 'add'
            ? [...hostSettings.cdnHosts, { host, sourceName: null }]
            : hostSettings.cdnHosts.filter((entry) => entry.host !== host);
        return hostSettingsView() as never;
      }
      if (path.endsWith('/sources')) {
        sources.push('期刊');
        for (const host of (body as { imageHosts?: string[] }).imageHosts ?? []) {
          hostSettings.cdnHosts.push({ host, sourceName: '期刊' });
        }
        return { name: '期刊' } as never;
      }
      const plan = { ...(body as object), id: id(34), version: 1 };
      plans.push(plan);
      return plan as never;
    });
    vi.mocked(pluginApiGet).mockImplementation(async (path) => {
      if (path === '/api/v1/knowledge-subscription/history')
        return { issues: [], next: null } as never;
      if (path === '/api/v1/knowledge-subscription/plans')
        return { sources, plans, videoAvailable: true } as never;
      if (path === hostSettingsPath) return hostSettingsView() as never;
      // The narration box reads these three; the test only needs it to render.
      if (path.endsWith('/speech-prefs')) return null as never;
      if (path.endsWith('/speech-defaults'))
        return {
          provider: 'gateway-tts',
          modelId: id(35),
          voice: 'zh_female_vv_uranus_bigtts'
        } as never;
      if (path.endsWith('/tts-models')) return { models: [] } as never;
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
    const market = mount('/market/plugins?q=知识订阅助手');
    const library = await screen.findByLabelText('插件库');
    const link = await within(library).findByRole('link', { name: /KeeCo 内容订阅/ });
    fireEvent.click(link);
    const toggle = await screen.findByRole('switch', { name: /启用 KeeCo/, checked: false });
    expect(screen.queryByRole('button', { name: '启用知识订阅' })).toBeNull();
    fireEvent.click(toggle);
    await screen.findByRole('button', { name: '查看简报' });
    market.unmount();
    mount('/market/plugins?' + new URLSearchParams({ plugin: pkg.packageKey, panel: 'settings' }));
    const createPlan = await screen.findByRole('button', { name: '新建方案' });
    await waitFor(() => expect(createPlan.matches(':disabled')).toBe(false));
    const history = screen.getByRole('region', { name: '简报历史' });
    expect(await within(history).findByText('这个日期范围内没有简报。')).toBeTruthy();
    expect(createPlan.classList.contains('ant-btn-variant-solid')).toBe(true);
    // Re-queried: enabling the plugin re-renders the plans section as a new element.
    const plansSection = () => screen.getByRole('region', { name: '订阅方案' });
    for (const name of ['在会话中配置', '配置来源']) {
      expect(
        within(plansSection())
          .getByRole('button', { name })
          .classList.contains('ant-btn-variant-outlined')
      ).toBe(true);
    }
    if (entry === 'chat') {
      fireEvent.click(within(plansSection()).getByRole('button', { name: '在会话中配置' }));
      expect(screen.getByLabelText('location').textContent).toBe('/session');
      expect(JSON.parse(screen.getByLabelText('navigation-state').textContent!)).toMatchObject({
        sessionPlugins: [
          {
            cordis: { sourceNamespace: 'bundled', packageKey: 'knowledge-subscription' },
            // Narration is configured from its own box, not while editing plans.
            operations: [
              'knowledge.plans.list',
              'knowledge.plans.save',
              'knowledge.plans.remove',
              'knowledge.sources.preview',
              'knowledge.sources.add',
              'knowledge.sources.update',
              'knowledge.sources.remove',
              'knowledge.config.get',
              'knowledge.config.save'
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
      const imageDomain = screen.getByRole('checkbox', { name: 'images.example.org' });
      expect((imageDomain as HTMLInputElement).checked).toBe(false);
      fireEvent.click(imageDomain);
      fireEvent.change(screen.getByLabelText(/来源名称/), { target: { value: '期刊' } });
      fireEvent.click(
        within(screen.getByRole('dialog', { name: '添加新闻来源' })).getByRole('button', {
          name: '添加来源'
        })
      );
      expect(
        (await screen.findByRole('button', { name: '期刊' })).getAttribute('aria-pressed')
      ).toBe('true');
      expect(pluginApiCommand).toHaveBeenCalledWith('/api/v1/knowledge-subscription/sources', {
        name: '期刊',
        listing: 'https://journal.example.org/news',
        imageHosts: ['images.example.org']
      });
    }
    fireEvent.click(screen.getByRole('button', { name: '保存' }));
    await waitFor(() =>
      expect(pluginApiCommand).toHaveBeenCalledWith('/api/v1/knowledge-subscription/plans', {
        name: '每周 AI',
        sources: entry === 'custom source' ? ['量子位', '期刊'] : ['量子位'],
        focus: '',
        // Untouched in the form, so saved with their defaults.
        days: 5,
        orientation: 'follow'
      })
    );
    // The saved plan shows both on its card.
    const card = await screen.findByRole('article', { name: '每周 AI' });
    expect(within(card).getByText('5 天')).toBeTruthy();
    expect(within(card).getByText('跟随全局设置')).toBeTruthy();
    // The host settings card offers the default video format the plan follows.
    const host = screen.getByRole('region', { name: '本机运行配置' });
    expect(within(host).getByText('竖版 9:16')).toBeTruthy();
    if (entry === 'custom source') {
      // The CDN allowlist is its own card beside the FFmpeg card.
      const cdn = within(screen.getByRole('region', { name: '放行的配图CDN' }));
      expect(await cdn.findByText('images.example.org')).toBeTruthy();
      expect(cdn.getByText('来自来源：期刊')).toBeTruthy();
      expect(cdn.getByText('手动添加')).toBeTruthy();
      expect(cdn.queryByText('other-cdn.example.org')).toBeNull();
      expect(
        vi.mocked(pluginApiCommand).mock.calls.some(([path]) => path === hostSettingsPath)
      ).toBe(false);
      const input = cdn.getByRole('textbox', { name: '新增域名' });
      const add = cdn.getByRole('button', { name: '添加域名' });
      const save = within(screen.getByRole('region', { name: '本机运行配置' })).getByRole(
        'button',
        { name: '保存配置' }
      );
      fireEvent.change(input, { target: { value: 'https://cdn.example.org/image' } });
      fireEvent.click(add);
      expect(cdn.getByText(/请输入公网主机名/)).toBeTruthy();
      expect((save as HTMLButtonElement).disabled).toBe(true);
      fireEvent.change(input, { target: { value: 'OLD.EXAMPLE.ORG' } });
      fireEvent.click(add);
      expect(cdn.getByText('该域名已在列表中。')).toBeTruthy();
      fireEvent.change(input, { target: { value: 'CDN.Example.org' } });
      fireEvent.keyDown(input, { key: 'Enter', code: 'Enter', keyCode: 13 });
      expect(await cdn.findByText('cdn.example.org')).toBeTruthy();
      fireEvent.click(cdn.getByRole('button', { name: '移除域名 images.example.org' }));
      await waitFor(() =>
        expect(pluginApiCommand).toHaveBeenCalledWith(hostSettingsPath + '/cdn', {
          action: 'remove',
          host: 'images.example.org'
        })
      );
      await waitFor(() => expect(cdn.queryByText('images.example.org')).toBeNull());
      expect((save as HTMLButtonElement).disabled).toBe(true);
    }
    fireEvent.click(await screen.findByRole('button', { name: '在会话中使用' }));
    expect(screen.getByLabelText('location').textContent).toBe('/session');
    expect(JSON.parse(screen.getByLabelText('navigation-state').textContent!)).toMatchObject({
      sessionPlugins: [
        {
          config: { planId: id(34) },
          // Reading a brief does not carry narration tools; those live in the
          // narration box's own session.
          operations: [
            'knowledge.brief',
            'knowledge.video',
            'knowledge.config.get',
            'knowledge.config.save'
          ]
        }
      ]
    });
  },
  60_000
);
it.each([
  [
    '放行的配图CDN',
    '在会话中配置放行的配图 CDN',
    '帮我配置放行的配图 CDN，先看看现在已经放行了哪些域名。',
    ['knowledge.config.get', 'knowledge.config.save']
  ],
  [
    '视频配音',
    '在会话中配置视频配音',
    '帮我配置视频配音，先看看现在有哪些语音模型和音色，现在用的模型和音色是什么。',
    [
      'knowledge.speech.get',
      'knowledge.speech.save',
      'knowledge.speech.verify',
      'knowledge.speech.voice.remove'
    ]
  ]
] as const)(
  "opens a session from the %s box carrying only that box's tools",
  async (region, button, launchPrompt, operations) => {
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
    const hostSettingsPath = '/api/v1/knowledge-subscription/host-settings';
    vi.mocked(pluginApiCommand).mockResolvedValue({} as never);
    vi.mocked(pluginApiGet).mockImplementation(async (path) => {
      if (path === '/api/v1/knowledge-subscription/plans')
        return { sources: ['量子位'], plans: [], videoAvailable: true } as never;
      if (path === hostSettingsPath)
        return {
          ffmpeg: '/usr/bin/ffmpeg',
          ffprobe: '/usr/bin/ffprobe',
          cdnHosts: [],
          networkHosts: []
        } as never;
      if (path.endsWith('/speech-prefs')) return null as never;
      if (path.endsWith('/speech-defaults'))
        return {
          provider: 'gateway-tts',
          modelId: id(35),
          voice: 'zh_female_vv_uranus_bigtts'
        } as never;
      if (path.endsWith('/tts-models')) return { models: [] } as never;
      if (path.endsWith('/packages')) return { packages: [pkg] } as never;
      if (path === '/api/v1/standard-plugins/installations')
        return [
          {
            installation: { id: id(32), observedState: 'active', controlVersion: 1 },
            revision: pkg,
            control: { phase: 'idle', acquisitions: [] }
          }
        ] as never;
      if (path.endsWith('/capabilities')) return { import: true, catalog: true } as never;
      return [] as never;
    });
    mount('/market/plugins?q=知识订阅助手');
    const library = await screen.findByLabelText('插件库');
    fireEvent.click(await within(library).findByRole('link', { name: /KeeCo 内容订阅/ }));
    // Each box names its own button, so a screen reader can tell the three apart.
    const box = await screen.findByRole('region', { name: region });
    fireEvent.click(await within(box).findByRole('button', { name: button }));
    expect(screen.getByLabelText('location').textContent).toBe('/session');
    expect(JSON.parse(screen.getByLabelText('navigation-state').textContent!)).toMatchObject({
      launchPrompt,
      sessionPlugins: [
        { cordis: { sourceNamespace: 'bundled', packageKey: 'knowledge-subscription' }, operations }
      ]
    });
  }
);
it.each([
  [
    '放行的配图CDN',
    '在会话中配置放行的配图 CDN',
    '帮我配置放行的配图 CDN，先看看现在已经放行了哪些域名。',
    ['knowledge.config.get', 'knowledge.config.save']
  ],
  [
    '视频配音',
    '在会话中配置视频配音',
    '帮我配置视频配音，先看看现在有哪些语音模型和音色，现在用的模型和音色是什么。',
    [
      'knowledge.speech.get',
      'knowledge.speech.save',
      'knowledge.speech.verify',
      'knowledge.speech.voice.remove'
    ]
  ]
] as const)(
  "opens a session from the %s box carrying only that box's tools",
  async (region, button, launchPrompt, operations) => {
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
    const hostSettingsPath = '/api/v1/knowledge-subscription/host-settings';
    vi.mocked(pluginApiCommand).mockResolvedValue({} as never);
    vi.mocked(pluginApiGet).mockImplementation(async (path) => {
      if (path === '/api/v1/knowledge-subscription/history')
        return { issues: [], next: null } as never;
      if (path === '/api/v1/knowledge-subscription/plans')
        return { sources: ['量子位'], plans: [], videoAvailable: true } as never;
      if (path === hostSettingsPath)
        return {
          ffmpeg: '/usr/bin/ffmpeg',
          ffprobe: '/usr/bin/ffprobe',
          cdnHosts: [],
          networkHosts: []
        } as never;
      if (path.endsWith('/speech-prefs')) return null as never;
      if (path.endsWith('/speech-defaults'))
        return {
          provider: 'gateway-tts',
          modelId: id(35),
          voice: 'zh_female_vv_uranus_bigtts'
        } as never;
      if (path.endsWith('/tts-models')) return { models: [] } as never;
      if (path.endsWith('/packages')) return { packages: [pkg] } as never;
      if (path === '/api/v1/standard-plugins/installations')
        return [
          {
            installation: { id: id(32), observedState: 'active', controlVersion: 1 },
            revision: pkg,
            control: { phase: 'idle', acquisitions: [] }
          }
        ] as never;
      if (path.endsWith('/capabilities')) return { import: true, catalog: true } as never;
      return [] as never;
    });
    mount('/market/plugins?q=知识订阅助手');
    const library = await screen.findByLabelText('插件库');
    fireEvent.click(await within(library).findByRole('link', { name: /KeeCo 内容订阅/ }));
    // Each box names its own button, so a screen reader can tell the three apart.
    const box = await screen.findByRole('region', { name: region });
    fireEvent.click(await within(box).findByRole('button', { name: button }));
    expect(screen.getByLabelText('location').textContent).toBe('/session');
    expect(JSON.parse(screen.getByLabelText('navigation-state').textContent!)).toMatchObject({
      launchPrompt,
      sessionPlugins: [
        { cordis: { sourceNamespace: 'bundled', packageKey: 'knowledge-subscription' }, operations }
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
  const summary = await screen.findByText('有 2 项内容加载失败');
  expect(vi.mocked(pluginApiGet).mock.calls.some(([path]) => path.endsWith('/cordis'))).toBe(false);
  expect(screen.getAllByRole('alert')).toHaveLength(1);
  expect(screen.getAllByRole('button', { name: '重试' })).toHaveLength(1);
  expect(screen.getByRole('button', { name: /连接其他服务端/ })).toBeTruthy();
  expect(screen.queryByText('无法读取已发布的技能和智能体')).toBeNull();
  expect(summary.closest('details')?.open).toBe(false);
  fireEvent.click(summary);
  expect(summary.closest('details')?.open).toBe(true);
  expect(within(screen.getByRole('alert')).getByText('无法读取独立记忆库')).toBeTruthy();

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
  ).toEqual(['mcp-registrations', 'server']);

  failed.clear();
  vi.mocked(pluginApiGet).mockClear();
  fireEvent.click(screen.getByRole('button', { name: '重试' }));
  await screen.findByText('记忆服务尚未启动');
  expect(screen.queryByRole('alert')).toBeNull();
  expect(pluginApiGet).toHaveBeenCalledTimes(1);
  expect(pluginApiCommand).not.toHaveBeenCalled();
});
it.each([false, true])(
  'distinguishes an enabled Office installation from enterprise session access (mobile=%s)',
  async (mobile) => {
    if (mobile) phoneCatalog();
    auth.user.kind = 'account';
    auth.user.accountId = id(81);
    onTestFinished(() => {
      auth.user.kind = 'local-owner';
      auth.user.accountId = '';
    });
    const pkg = {
      packageId: id(194),
      packageKey: '@keeco/plugins/documents',
      hostKey: 'documents',
      name: 'KeeCo Office',
      digest: 'office-release',
      command: '生成汇报演示文稿',
      features: [{ key: 'office', name: 'Office', summary: '' }],
      components: [{ id: 'host', kind: 'bundle-host', name: 'host' }]
    };
    let granted = false;
    const fallback = vi.mocked(pluginApiGet).getMockImplementation()!;
    vi.mocked(pluginApiGet).mockImplementation(async (path, options) => {
      if (path.endsWith('/standard-plugins/packages')) return { packages: [pkg] } as never;
      if (path.endsWith('/standard-plugins/installations'))
        return [
          {
            installation: { id: id(95), observedState: 'active', controlVersion: 1 },
            revision: pkg
          }
        ] as never;
      if (path.endsWith('/session-plugins'))
        return {
          items: [
            {
              packageKey: 'office',
              composition: { name: pkg.packageKey },
              cordisDocument: {
                product: { sourceNamespace: 'bundled', publisherOrigin: 'first-party' },
                context: granted
                  ? { admission: 'session_available' }
                  : {
                      admission: 'session_unavailable',
                      admissionReason: 'enterprise_grant_required'
                    }
              }
            }
          ]
        } as never;
      return fallback(path, options);
    });
    const { client } = mount('/market/plugins');
    const badge = await screen.findByText('企业未授权');
    if (mobile) {
      fireEvent.click(badge.closest('a')!);
      expect(await screen.findByText(/当前企业未授权此账号/)).toBeTruthy();
      return;
    }
    const card = within(badge.closest('li')!);
    expect(card.getByRole('switch').getAttribute('aria-checked')).toBe('true');
    fireEvent.click(card.getByRole('link', { name: /Office/ }));
    expect(
      await screen.findByText('当前企业未授权此账号在会话中使用该插件，请联系管理员。')
    ).toBeTruthy();
    expect(screen.getByRole('switch', { name: /Office/ }).getAttribute('aria-checked')).toBe(
      'true'
    );
    fireEvent.click(await screen.findByRole('button', { name: '更多使用示例' }));
    await screen.findByRole('dialog', { name: '更多使用示例' });
    expect(screen.queryByRole('button', { name: /在会话中使用：/ })).toBeNull();
    granted = true;
    await act(() => client.invalidateQueries({ queryKey: queryKeys.sessionPluginCatalog.current }));
    expect(
      await screen.findByRole('button', { name: /在会话中使用：生成汇报演示文稿/ })
    ).toBeTruthy();
    expect(screen.queryByText(/当前企业未授权/)).toBeNull();
  }
);

it('opens host management for System One on the web before sending a switch command', async () => {
  auth.user.kind = 'account';
  auth.user.accountId = id(81);
  onTestFinished(() => {
    auth.user.kind = 'local-owner';
    auth.user.accountId = '';
  });
  const control = {
    key: 'keeco.system-one',
    name: 'System One',
    version: '0.1.0',
    revision: 0,
    status: 'enabled' as const,
    active: true,
    available: true,
    enabled: true,
    consequence: '需要审查的操作会等待确认。',
    href: '/market/plugins?plugin=%40keeco%2Fplugins%2Fsystem-one'
  };
  const fallback = vi.mocked(pluginApiGet).getMockImplementation()!;
  vi.mocked(pluginApiGet).mockImplementation(async (path, options) => {
    if (!path.endsWith('/packages')) return fallback(path, options);
    return {
      packages: [],
      builtins: [
        {
          key: 'system-one',
          name: control.name,
          packageKey: '@keeco/plugins/system-one',
          digest: 'system-one-release',
          version: control.version,
          runtimeControl: control
        }
      ]
    } as never;
  });
  vi.mocked(runtimePluginsApi.list).mockResolvedValue({
    scope: '当前服务器的所有用户',
    canManage: false,
    entries: [control]
  });
  mount('/market/plugins');
  fireEvent.click(await screen.findByRole('switch', { name: '启用 System One' }));
  const dialog = await screen.findByRole('dialog');
  expect(await within(dialog).findByRole('button', { name: '管理授权' })).toBeTruthy();
  expect(runtimePluginsApi.change).not.toHaveBeenCalled();
});

it('uses the same switches in the catalog and detail to control the host plugins', async () => {
  const memory = {
    key: 'memory',
    packageKey: 'linkeemem',
    name: '灵玑众忆',
    digest: 'memory-release',
    version: '0.1.0'
  };
  const creation = {
    packageKey: 'keeco-creation',
    builtin: 'keeco-creation',
    name: 'KeeCo 创作',
    packageId: id(424),
    components: [],
    digest: 'creation-release',
    originalVersion: '0.1.0'
  };
  let installed = {
    id: id(425),
    packageId: creation.packageId,
    observedState: 'active',
    controlVersion: 1
  };
  let memoryRunning = true;
  const runtime = {
    'keeco.memory': { active: true, revision: 0 }
  };
  const view = (key: keyof typeof runtime) => ({
    key,
    ...runtime[key],
    status: runtime[key].active ? 'enabled' : 'disabled'
  });
  const remoteId = id(422);
  const fallback = vi.mocked(pluginApiGet).getMockImplementation()!;
  vi.mocked(pluginApiGet).mockImplementation(async (path, options) => {
    if (path.endsWith('/packages'))
      return {
        packages: [creation],
        builtins: [{ ...memory, runtimeControl: view('keeco.memory') }]
      } as never;
    if (path.endsWith('/installations'))
      return [
        {
          installation: installed,
          revision: creation,
          control: { phase: 'idle', acquisitions: [] }
        }
      ] as never;
    if (path.endsWith('/memory/server'))
      return { state: memoryRunning ? 'running' : 'stopped' } as never;
    if (path.endsWith('/mcp-registrations'))
      return {
        connections: [
          { installationId: remoteId, name: '远程记忆库', status: 'active', canBrowse: true }
        ]
      } as never;
    return fallback(path, options);
  });
  vi.mocked(pluginApiCommand).mockImplementation(async (path, body) => {
    if (path.startsWith('/api/v1/standard-plugins/installations/')) {
      const enable = installed.observedState !== 'active';
      expect(path).toBe(
        '/api/v1/standard-plugins/installations/' + installed.id + (enable ? '/enable' : '/disable')
      );
      expect(body).toMatchObject({ expectedControlVersion: installed.controlVersion });
      installed = {
        ...installed,
        observedState: enable ? 'active' : 'installed_disabled',
        controlVersion: installed.controlVersion + 1
      };
      return installed as never;
    }
    expect(path).toBe('/api/v1/standard-plugins/builtins/memory/server/stop');
    memoryRunning = false;
    return { state: 'stopped' } as never;
  });
  vi.mocked(runtimePluginsApi.change).mockImplementation(async (command) => {
    expect(Object.hasOwn(runtime, command.key)).toBe(true);
    const state = runtime[command.key as keyof typeof runtime];
    expect(command.expectedRevision).toBe(state.revision);
    state.active = command.enabled;
    state.revision++;
    return { status: state.active ? 'enabled' : 'disabled' };
  });
  mount('/market/plugins');
  const memorySwitch = { name: '启用 灵玑众忆' };
  const creationSwitch = { name: '启用 KeeCo 创作' };
  const memoryControl = await screen.findByRole('switch', { ...memorySwitch, checked: true });
  fireEvent.click(memoryControl);
  const cancel = await screen.findByRole('dialog', { name: '停用灵玑众忆？' });
  fireEvent.click(within(cancel).getByRole('button', { name: '取消' }));
  expect(runtimePluginsApi.change).not.toHaveBeenCalled();
  expect(memoryControl.getAttribute('aria-checked')).toBe('true');
  fireEvent.click(memoryControl);
  fireEvent.click(await screen.findByRole('button', { name: '确认停用' }));
  await screen.findByRole('switch', { ...memorySwitch, checked: false });
  expect(pluginApiCommand).not.toHaveBeenCalled();
  const list = await screen.findByLabelText('插件库');
  fireEvent.click(await within(list).findByRole('link', { name: /^灵玑众忆/ }));
  await screen.findByRole('heading', { name: '灵玑众忆' });
  const memoryToggle = screen.getByRole('switch', {
    ...memorySwitch,
    checked: false
  });
  expect(screen.getAllByRole('switch', memorySwitch)).toHaveLength(1);
  await screen.findByRole('button', { name: '停止服务端' });
  fireEvent.click(memoryToggle);
  const activeMemoryToggle = await screen.findByRole('switch', {
    ...memorySwitch,
    checked: true
  });
  const stopButton = screen.getByRole('button', { name: '停止服务端' });
  await waitFor(() => expect(stopButton.hasAttribute('disabled')).toBe(false));
  fireEvent.click(stopButton);
  await screen.findByRole('button', { name: '启动服务端' });
  expect(activeMemoryToggle.getAttribute('aria-checked')).toBe('true');
  await waitFor(() =>
    expect(screen.getByRole('link', { name: '打开记忆' }).getAttribute('href')).toBe(
      '/market/plugins?plugin=linkeemem&panel=memory&library=' + remoteId
    )
  );
  fireEvent.click(screen.getByRole('button', { name: '返回插件目录' }));
  const creationToggle = await screen.findByRole('switch', { ...creationSwitch, checked: true });
  await waitFor(() => expect(creationToggle.hasAttribute('disabled')).toBe(false));
  fireEvent.click(creationToggle);
  fireEvent.click(await screen.findByRole('button', { name: '确认停用' }));
  await screen.findByRole('switch', { ...creationSwitch, checked: false });
  fireEvent.click(
    within(await screen.findByLabelText('插件库')).getByRole('link', { name: /^KeeCo 创作/ })
  );
  await screen.findByRole('heading', { name: 'KeeCo 创作' });
  fireEvent.click(screen.getByRole('switch', { ...creationSwitch, checked: false }));
  await screen.findByRole('switch', { ...creationSwitch, checked: true });
  expect(
    vi.mocked(runtimePluginsApi.change).mock.calls.map(([{ key, enabled }]) => [key, enabled])
  ).toEqual([
    ['keeco.memory', false],
    ['keeco.memory', true]
  ]);
  expect(installed.controlVersion).toBe(3);
  expect(screen.queryByRole('button', { name: '安装插件' })).toBeNull();
});

it('starts the full local engine and opens its graph from the workspace link', async () => {
  const pkg = {
    packageKey: 'linkeemem',
    name: '灵玑众忆',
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
  vi.mocked(pluginApiResponse).mockResolvedValueOnce(
    Response.json({
      view: 'graph',
      nodes: 2,
      edges: 1,
      node_types: { Person: 2 },
      relations: { knows: 1 }
    })
  );
  vi.mocked(pluginApiCommand).mockImplementation(async (path, input) => {
    expect(path).toBe('/api/v1/standard-plugins/builtins/memory/install');
    expect(input).toMatchObject({ mode: 'server' });
    running = true;
    return { server: { state: 'running' } } as never;
  });
  await mountMemory('/market/plugins?plugin=linkeemem', 'keeco.memory');
  expect(await screen.findByText('对外服务启动失败')).toBeTruthy();
  expect(screen.queryByRole('heading', { name: '客户端' })).toBeNull();
  expect(scopes).not.toHaveBeenCalled();
  fireEvent.click(screen.getByRole('button', { name: '启动服务端' }));
  const openMemory = await screen.findByRole('link', { name: '打开记忆' });
  expect(screen.getByLabelText('location').textContent).toBe('/market/plugins?plugin=linkeemem');
  fireEvent.click(openMemory);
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
  expect(screen.getByRole('link', { name: '众忆插件' }).getAttribute('href')).toBe(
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
      const version = within(await screen.findByRole('region', { name: '版本与安装' }));
      expect(version.getByRole('button', { name: '安装插件' })).toBeTruthy();
      expect(screen.queryByRole('switch', { name: /启用/ })).toBeNull();
    }
    expect(screen.queryByRole('heading', { name: '安装与启停' })).toBeNull();
  }
);

it.each([
  ['github', 'GitHub', 'github'],
  ['gitee', 'Gitee', 'gitee'],
  ['tencent-meeting', '腾讯会议', 'tencent-meeting-cli']
])(
  'keeps the %s connection status and actions together in the marketplace',
  async (hostKey, name, connectorId) => {
    const pkg = {
      packageId: id(72),
      packageKey: `@keeco/plugins/${hostKey}`,
      hostKey,
      name,
      digest: hostKey,
      components: [],
      declaredConnections: [{ id: hostKey, title: name, authMethods: ['oauth-pkce'] }]
    };
    const fallback = vi.mocked(pluginApiGet).getMockImplementation()!;
    vi.mocked(pluginApiGet).mockImplementation(async (path, options) => {
      if (path.endsWith('/packages')) return { packages: [pkg] } as never;
      if (path.endsWith('/installations'))
        return [
          {
            revision: pkg,
            installation: { id: id(73), packageId: pkg.packageId, observedState: 'active' }
          }
        ] as never;
      if (path === '/api/v1/connections') return { connections: [] } as never;
      return fallback(path, options);
    });
    const base = vi.mocked(apiGet).getMockImplementation()!;
    vi.mocked(apiGet).mockImplementation(async (path, options) => {
      if (path === '/api/v1/connectors')
        return {
          connectors: [{ connectorId, kind: 'service', title: name, operations: [] }]
        } as never;
      return base(path, options);
    });
    mount('/market/plugins?plugin=' + encodeURIComponent(pkg.packageKey));
    const more = await screen.findByRole('button', { name: '更多使用示例' });
    const heading = await screen.findByRole('heading', { name: '连接与授权' });
    const account = within(heading.closest('section')!);
    expect(await account.findByRole('button', { name: '连接账号' })).toBe(
      screen.getByRole('button', { name: '连接账号' })
    );
    expect(account.getByText('未连接')).toBe(screen.getByText('未连接'));
    expect(account.getByRole('button', { name: /查看权限$/ })).toBeTruthy();
    const examples = screen.getByRole('heading', { name: '使用示例' });
    expect(examples.closest('header')?.contains(more)).toBe(true);
    const about = screen.getByRole('heading', { name: '关于' });
    expect(screen.queryByRole('heading', { name: '更多使用示例' })).toBeNull();
    fireEvent.click(more);
    const dialog = within(await screen.findByRole('dialog', { name: '更多使用示例' }));
    expect(dialog.getByRole('list', { name: '使用示例' }).textContent).toContain(name);
    fireEvent.click(dialog.getByRole('button', { name: /关闭|close/i }));
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    expect(screen.getAllByRole('heading', { level: 2 }).at(-1)).toBe(about);
    expect(about.closest('footer')?.nextElementSibling).toBeNull();
    expect(about.closest('.plugin-detail-document')?.nextElementSibling).toBeNull();
  }
);

async function openMarketplaceFeishuAccount(connected: boolean) {
  const identity = { id: id(74), kind: 'user', label: '张明' };
  const scopes = ['calendar:calendar:read'];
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
        permissions: [{ connection: 'feishu', scopeAlternatives: [scopes] }]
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
    if (path.endsWith('/feishu-permissions')) {
      if (connected)
        return {
          identities: [identity],
          selectedId: identity.id,
          account: { label: identity.label, status: 'active', scopes },
          userBinding: {
            connectionId: identity.id,
            appId: id(75),
            authMethod: 'device-code',
            grantedScopes: scopes
          }
        } as never;
      return {
        identities: [],
        selectedId: null,
        account: null,
        platform: { status: 'unconnected' },
        features: []
      } as never;
    }
    return fallback(path, options);
  });
  mount('/market/plugins?plugin=' + encodeURIComponent(pkg.packageKey));
  const account = within(await screen.findByRole('region', { name: '飞书账号' }));
  await account.findByRole('heading', { name: '连接与授权' });
  return account;
}

it('keeps Feishu connection in the marketplace account card and cancels without requesting access', async () => {
  const account = await openMarketplaceFeishuAccount(false);
  const connect = account.getByRole('button', { name: '连接账号' });
  expect(screen.getByRole('button', { name: '连接账号' })).toBe(connect);
  fireEvent.click(connect);
  const review = within(await screen.findByRole('dialog', { name: '连接飞书' }));
  fireEvent.click(review.getByRole('button', { name: '取消' }));
  await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
  expect(account.getByText('尚未连接飞书账号')).toBeTruthy();
  expect(screen.queryByRole('region', { name: '飞书功能设置' })).toBeNull();
  expect(screen.queryByRole('button', { name: '连接应用身份' })).toBeNull();
  expect(pluginApiCommand).not.toHaveBeenCalled();
});

it('opens the personal Feishu account and read-only calendar permissions from the marketplace', async () => {
  const account = await openMarketplaceFeishuAccount(true);
  fireEvent.click(account.getByRole('button', { name: '管理连接' }));
  const review = within(await screen.findByRole('dialog', { name: '管理连接 · 飞书' }));
  fireEvent.click(review.getByRole('button', { name: '功能设置' }));
  const settings = within(await screen.findByRole('region', { name: '飞书功能设置' }));
  fireEvent.click(settings.getByRole('tab', { name: '日历与待办' }));
  expect(screen.queryByRole('button', { name: '连接应用身份' })).toBeNull();
  expect(screen.getByRole('heading', { name: '关于' })).toBeTruthy();
  expect(screen.queryByRole('heading', { name: '功能概览' })).toBeNull();
  const calendar = await settings.findByRole('button', { name: '查看日历访问权限详情' });
  expect(within(calendar).getByText('查看日历')).toBeTruthy();
  expect(within(calendar).getByText('已授权')).toBeTruthy();
  expect(settings.queryByRole('switch', { name: '日历访问权限' })).toBeNull();
  expect(screen.queryByRole('dialog')).toBeNull();
  fireEvent.click(calendar);
  const detail = within(await screen.findByRole('dialog', { name: '日历访问权限' }));
  expect(detail.getByText('查看日历', { selector: 'dt span' })).toBeTruthy();
  expect(screen.queryByRole('dialog', { name: '连接飞书' })).toBeNull();
  expect(pluginApiCommand).not.toHaveBeenCalled();
  expect(accountApiRequest).not.toHaveBeenCalledWith(
    expect.stringMatching(/feishu-permissions$/),
    expect.objectContaining({ method: 'PATCH' })
  );
});

it('requires explicit installation before configuring the model routing catalog offer', async () => {
  const fallback = vi.mocked(pluginApiGet).getMockImplementation()!;
  vi.mocked(pluginApiGet).mockImplementation(async (path, options) => {
    if (path.endsWith('/packages'))
      return {
        packages: [],
        builtins: [
          {
            key: 'model-routing',
            packageKey: '@keeco/plugins/model-routing',
            hostKey: 'model-routing',
            digest: 'routing-release',
            version: '0.1.0',
            name: modelRoutingManagement.name,
            components: [{ id: 'host', kind: 'bundle-host', name: 'host' }]
          }
        ]
      } as never;
    return fallback(path, options);
  });
  mount(modelRoutingManagement.href);
  expect(await screen.findByRole('heading', { name: modelRoutingManagement.name })).toBeTruthy();
  expect(screen.getByRole('button', { name: '安装插件' })).toBeTruthy();
  expect(screen.getByText('安装插件后，可配置路由策略和候选模型。')).toBeTruthy();
  expect(screen.queryByRole('region', { name: '模型路由' })).toBeNull();
});

it.each([
  ['documents', 'Office'],
  ['meeting', '会议']
] as const)(
  'shows the %s overview and keeps its plugin-specific entry accessible',
  async (hostKey, name) => {
    const pkg = {
      packageId: id(194),
      packageKey: `@keeco/plugins/${hostKey}`,
      hostKey,
      name,
      digest: 'first-release',
      platformState: 'active',
      ...(hostKey === 'documents' && {
        declaredPermissions: [
          { id: 'file.read', resourceType: 'file', title: '读取文件', effect: 'none' }
        ],
        features: [{ key: 'office', name: 'Office', summary: '' }]
      }),
      components: [{ id: 'skill:sample', kind: 'agent-skill', name: 'sample' }],
      contents: {
        tools: hostKey === 'documents' ? ['create'] : [],
        skills: [{ key: 'sample', name: '示例技能', summary: '用于验证技能顺序' }]
      }
    };
    const fallback = vi.mocked(pluginApiGet).getMockImplementation()!;
    vi.mocked(pluginApiGet).mockImplementation(async (path, options) => {
      if (path.endsWith('/packages')) return { packages: [pkg] } as never;
      return fallback(path, options);
    });
    const path = '/market/plugins?plugin=' + encodeURIComponent(pkg.packageKey);
    mount(path);
    const document = await screen.findByLabelText('插件详情正文');
    const reading = within(document.closest<HTMLElement>('.plugin-record')!);
    const access = await reading.findByRole('heading', { name: '连接与授权' });
    const headings = reading
      .getAllByRole('heading', { level: 2 })
      .map((heading) => heading.textContent);
    expect(headings.slice(0, 4)).toEqual(['功能', '连接与授权', '技能', '使用示例']);
    if (hostKey === 'meeting') expect(headings).toContain('语音与录制设置');
    expect(headings.at(-1)).toBe('关于');
    fireEvent.click(reading.getByRole('button', { name: /^示例技能/ }));
    const skill = within(await screen.findByRole('dialog'));
    expect(skill.getByRole('link', { name: '查看技能详情' }).getAttribute('href')).toContain(
      'sample'
    );
    fireEvent.click(skill.getByRole('button', { name: /关闭|close/i }));
    if (hostKey === 'documents') {
      expect(
        within(access.closest('section')!).getByRole('button', { name: /查看权限$/ })
      ).toBeTruthy();
      expect(reading.queryByText('开发者信息')).toBeNull();
      expect(reading.queryByRole('heading', { name: '内置 MCP 工具（1）' })).toBeNull();
      expect(reading.queryByText('office.create')).toBeNull();
      expect(reading.queryByRole('link', { name: '打开模板库' })).toBeNull();
    }
  }
);

it.each(['active', 'installed_disabled'] as const)(
  'opens the Files library only from the enabled templates plugin (%s)',
  async (platformState) => {
    const pkg = {
      packageId: id(195),
      packageKey: '@keeco/plugins/templates',
      hostKey: 'templates',
      name: '模板库',
      digest: 'first-release',
      platformState,
      components: [],
      contents: { tools: [], skills: [], templateLibrary: '/files?section=templates' }
    };
    const fallback = vi.mocked(pluginApiGet).getMockImplementation()!;
    vi.mocked(pluginApiGet).mockImplementation(async (path, options) => {
      if (path.endsWith('/packages')) return { packages: [pkg] } as never;
      return fallback(path, options);
    });
    mount('/market/plugins?plugin=' + encodeURIComponent(pkg.packageKey));
    const record = await screen.findByLabelText('插件详情正文');
    const reading = within(record.closest<HTMLElement>('.plugin-record')!);
    if (platformState === 'installed_disabled') {
      expect(reading.queryByRole('link', { name: '打开模板库' })).toBeNull();
      return;
    }
    const templates = reading.getByRole('link', { name: '打开模板库' });
    expect(templates.getAttribute('href')).toBe('/files?section=templates');
    expect(templates.classList.contains('ant-btn-variant-outlined')).toBe(true);
    fireEvent.click(templates);
    expect(screen.getByLabelText('location').textContent).toBe('/files?section=templates');
  }
);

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
  expect(screen.queryByText('开发者信息')).toBeNull();
  expect(screen.queryByRole('heading', { name: /接口契约/ })).toBeNull();
  expect(screen.queryByText('text.count')).toBeNull();
  expect(screen.queryByText('"type": "integer"', { exact: false })).toBeNull();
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
  const { DeclaredPluginCapabilities } = await import('./DeclaredPluginCapabilities');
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
  render(<DeclaredPluginCapabilities pkg={pkg} />);
  const group = screen.getByText('团队文档').closest('details')!;
  expect(group.open).toBe(false);
  fireEvent.click(within(group).getByText('团队文档'));
  expect(group.open).toBe(true);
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
});

it('turns a legacy Klein bookmark into the user source and shows the source apart from the purpose', async () => {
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
  const sources = within(screen.getByRole('group', { name: '来源' }));
  expect(sources.getByRole('button', { name: '仅用户', pressed: true })).toBeTruthy();
  expect(screen.getByLabelText('location').textContent).toBe(
    '/market/plugins?search=Klein&source=user'
  );
  expect(within(row).queryByText('Klein 生成')).toBeNull();
  fireEvent.click(sources.getByRole('button', { name: '全部' }));
  expect(screen.getByLabelText('location').textContent).toBe('/market/plugins?search=Klein');
  fireEvent.click(row);
  const header = (await screen.findByRole('heading', { name: 'Plane' })).closest('header')!;
  expect(within(header).getByText('仅用户')).toBeTruthy();
  expect(screen.getByText('分类').parentElement!.textContent).toContain('任务与自动化');
});
it('confirms the organization scope when installing a previously imported Model service', async () => {
  const pkg = {
    packageId: id(30),
    packageKey: 'Model/example/atlas',
    name: 'Atlas',
    originalVersion: '1.0.0',
    digest: `sha256:${'a'.repeat(64)}`,
    components: [{ id: 'atlas', name: 'Atlas', kind: 'model-service' }]
  };
  vi.mocked(pluginApiGet).mockImplementation(async (path) => {
    if (path.endsWith('/packages')) return { packages: [pkg] } as never;
    if (path.endsWith('/installations')) return [] as never;
    return { import: true, catalog: true } as never;
  });
  mount(`/market/plugins?plugin=${encodeURIComponent(pkg.packageKey)}`);
  const detailEntry = screen.getByLabelText('location').getAttribute('data-key');
  fireEvent.click(await screen.findByRole('button', { name: '安装插件' }));
  await screen.findByText(/模型服务将安装到当前组织/);
  expect(pluginApiCommand).not.toHaveBeenCalled();
  fireEvent.click(screen.getByRole('button', { name: /^安\s*装$/ }));
  await waitFor(() =>
    expect(pluginApiCommand).toHaveBeenCalledExactlyOnceWith(
      '/api/v1/standard-plugins/installations',
      { packageId: pkg.packageId, scopeKind: 'tenant', idempotencyKey: expect.any(String) }
    )
  );
  await waitFor(() => {
    const dialog = screen.queryByRole('dialog');
    if (dialog) fireEvent.transitionEnd(dialog);
    expect(dialog).toBeNull();
  });
  expect(screen.getByLabelText('location').getAttribute('data-key')).toBe(detailEntry);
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
  fireEvent.click(await screen.findByRole('button', { name: '添加 MCP' }));
  fireEvent.click(await screen.findByRole('menuitem', { name: '从本机客户端发现' }));
  expect(screen.getByRole('heading', { name: '发现 MCP' })).toBeTruthy();
  expect(screen.queryByRole('group', { name: '来源' })).toBeNull();
  expect(screen.queryByRole('group', { name: '调用方向' })).toBeNull();
  fireEvent.click(screen.getByRole('button', { name: '返回目录' }));
  expect(screen.getByLabelText('location').textContent).toContain('section=installed');
  fireEvent.click(screen.getByRole('button', { name: '最近调用来源' }));
  expect(await screen.findByText('尚无调用记录')).toBeTruthy();
  expect(screen.getByLabelText('location').textContent).toContain('search=');
});

it('combines MCP source and connection filters from an existing connected bookmark', async () => {
  const fallback = vi.mocked(pluginApiGet).getMockImplementation()!;
  const connection = (installationId: string, name: string, connected: boolean) => ({
    kind: 'connection',
    role: 'client',
    name,
    packageKey: 'custom-' + installationId,
    componentId: 'mcp:service',
    installationId,
    connected,
    standaloneMcp: true
  });
  vi.mocked(pluginApiGet).mockImplementation(async (path, options) => {
    if (path.endsWith('/mcp-registry'))
      return {
        entries: [
          connection(id(68), 'Direct connection', true),
          connection(id(69), 'Disconnected service', false),
          connection(id(70), 'Imported service', true)
        ],
        local: {
          sources: [
            {
              id: id(71),
              name: 'Codex configuration',
              framework: 'codex',
              transport: 'stdio',
              enabled: true,
              installationId: id(70)
            },
            {
              id: id(72),
              name: 'Unconnected configuration',
              framework: 'codex',
              transport: 'stdio',
              enabled: true
            }
          ],
          listeners: [],
          calls: []
        }
      } as never;
    return fallback(path, options);
  });
  mount('/market/mcp?view=connected');
  expect(await screen.findByText('Direct connection')).toBeTruthy();
  expect(screen.getByText('Codex configuration')).toBeTruthy();
  expect(screen.queryByText('Disconnected service')).toBeNull();
  expect(screen.queryByText('Unconnected configuration')).toBeNull();
  const sources = within(screen.getByRole('group', { name: '来源' }));
  const clients = sources.getByRole('button', { name: '客户端配置' });
  expect(screen.getByRole('switch', { name: '仅显示已连接', checked: true })).toBeTruthy();
  fireEvent.click(clients);
  expect(screen.getByText('Codex configuration')).toBeTruthy();
  expect(screen.queryByText('Direct connection')).toBeNull();
  expect(screen.getByRole('switch', { name: '仅显示已连接', checked: true })).toBeTruthy();
  fireEvent.click(screen.getByRole('switch', { name: '仅显示已连接' }));
  expect(clients.getAttribute('aria-pressed')).toBe('true');
  expect(screen.getByText('Unconnected configuration')).toBeTruthy();
  fireEvent.click(sources.getByRole('button', { name: '外部服务' }));
  expect(screen.getByText('Disconnected service')).toBeTruthy();
  expect(screen.queryByText('Codex configuration')).toBeNull();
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
  mount('/market/mcp?q=note');
  expect(screen.queryByRole('group', { name: '调用方向' })).toBeNull();
  fireEvent.click(screen.getByRole('button', { name: '最近调用来源' }));
  expect(screen.queryByRole('group', { name: '状态' })).toBeNull();
  await screen.findByText('read-note');
  const tags = within(await screen.findByRole('group', { name: '调用方向' }));
  fireEvent.click(tags.getByRole('button', { name: '入站' }));
  expect(screen.getByText('read-note')).toBeTruthy();
  expect(screen.queryByText('find-note')).toBeNull();
  fireEvent.click(tags.getByRole('button', { name: '出站' }));
  expect(screen.getByText('find-note')).toBeTruthy();
  expect(screen.queryByText('read-note')).toBeNull();
  fireEvent.click(tags.getByRole('button', { name: '全部' }));
  expect(screen.getByText('read-note')).toBeTruthy();
  expect(screen.getByText('find-note')).toBeTruthy();
  fireEvent.click(screen.getByRole('button', { name: '返回目录' }));
  expect(screen.queryByRole('group', { name: '调用方向' })).toBeNull();
  expect(
    (screen.getByRole('textbox', { name: '搜索服务名称或地址' }) as HTMLInputElement).value
  ).toBe('note');
});

it('checks local MCP clients only when visible and shows a single indicator per read', async () => {
  const fallback = vi.mocked(pluginApiGet).getMockImplementation()!;
  let finish!: () => void;
  const detection = vi.fn(() => new Promise<void>((resolve) => (finish = resolve)));
  vi.mocked(pluginApiGet).mockImplementation(async (path, options) => {
    if (path.endsWith('/client-installations')) await detection();
    return fallback(path, options);
  });
  const { container } = mount('/market/mcp?view=discover&group=server');
  const clear = await screen.findByRole('button', { name: '清除筛选' });
  expect(detection).not.toHaveBeenCalled();
  fireEvent.click(clear);
  await screen.findByRole('status', { name: '正在检测本机客户端…' });
  const refresh = screen.getByRole('button', { name: '重新检测安装' });
  expect(refresh.hasAttribute('disabled')).toBe(true);
  expect(container.querySelectorAll('.loading-logo')).toHaveLength(1);
  await act(async () => finish());
  await screen.findByRole('region', { name: 'Cursor' });
  fireEvent.click(refresh);
  await waitFor(() => expect(refresh.getAttribute('aria-busy')).toBe('true'));
  expect(screen.getByRole('region', { name: 'Cursor' })).toBeTruthy();
  expect(container.querySelectorAll('.loading-logo')).toHaveLength(1);
  expect(detection).toHaveBeenCalledTimes(2);
  expect(pluginApiCommand).not.toHaveBeenCalled();
  await act(async () => finish());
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
  expect(await screen.findByText('客户端检测完成')).toBeTruthy();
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
  const whiteboardLink = async () =>
    within(await screen.findByLabelText('插件库')).findByRole('link', { name: /^白板/ });
  const catalogRow = (await whiteboardLink()).closest('li')!;
  expect(within(catalogRow).getByRole('switch', { name: '启用 白板' })).toBeTruthy();
  expect(within(catalogRow).queryByRole('button', { name: '安装白板' })).toBeNull();
  fireEvent.click(within(catalogRow).getByRole('button', { name: '白板的更多操作' }));
  const menu = within(await screen.findByRole('menu'));
  expect(menu.getByRole('menuitem', { name: '试用' })).toBeTruthy();
  expect(menu.getByRole('menuitem', { name: '卸载' }).getAttribute('aria-disabled')).toBe('true');
  fireEvent.click(menu.getByRole('menuitem', { name: '查看详情' }));
  expect(await screen.findByRole('switch', { name: '启用 白板' })).toBeTruthy();
  expect(screen.getByRole('button', { name: '打开白板目录' })).toBeTruthy();
  const preview = screen.getByRole('region', { name: '春季发布计划 · 白板预览' });
  expect(within(preview).getByRole('heading', { name: '春季发布计划 · 白板预览' })).toBeTruthy();
  expect(within(preview).getByRole('button', { name: '新建白板' })).toBeTruthy();
  expect(
    preview.compareDocumentPosition(screen.getByRole('heading', { name: '关于' })) &
      Node.DOCUMENT_POSITION_FOLLOWING
  ).toBeTruthy();
  expect(screen.queryByRole('button', { name: '管理' })).toBeNull();
  expect(screen.queryByRole('button', { name: '安装插件' })).toBeNull();
  expect(screen.queryByRole('button', { name: '立即试用' })).toBeNull();
  fireEvent.click(screen.getByRole('button', { name: '白板的更多操作' }));
  fireEvent.click(await screen.findByRole('menuitem', { name: '关于插件' }));
  expect(screen.getByRole('heading', { name: '关于' }).closest('footer')).toBe(
    document.activeElement
  );
  fireEvent.click(screen.getByRole('button', { name: '返回插件目录' }));
  expect(
    ((await screen.findByRole('textbox', { name: '搜索插件' })) as HTMLInputElement).value
  ).toBe('白板');
  const restored = await whiteboardLink();
  expect(restored).toBe(document.activeElement);
  expect(pluginApiCommand).not.toHaveBeenCalled();
  fireEvent.click(restored);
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
  await screen.findByRole('heading', { name: '插件' });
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
    if (path.endsWith('/approvals')) return { data: [] } as never;
    if (path.endsWith('/frameworks'))
      return [{ key: 'codex', label: 'Codex', projects: true }] as never;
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
  const directory = within(await screen.findByLabelText('技能'));
  await screen.findByText('周报写作');
  expect(await directory.findByText('整理笔记')).toBeTruthy();
  expect(directory.queryByText('报表核对')).toBeNull();
  expect(screen.queryByRole('button', { name: '插件提供' })).toBeNull();
  fireEvent.click(screen.getByRole('button', { name: '添加技能' }));
  fireEvent.click(await screen.findByRole('menuitem', { name: '发现技能' }));
  expect(await directory.findByText('市场新技能')).toBeTruthy();
  expect(directory.queryByText('报表核对')).toBeNull();
  fireEvent.click(
    within(await screen.findByRole('group', { name: '状态' })).getByRole('button', {
      name: '已安装'
    })
  );
  expect(directory.queryByText('报表核对')).toBeNull();
  expect(directory.queryByText('新版技能')).toBeNull();
  expect(directory.getByText('已装市场技能')).toBeTruthy();
  // A skill brought in from an external agent framework is the user's own, like one published here.
  expect(directory.getByText('整理笔记')).toBeTruthy();
});

it('opens an old skill bookmark inside the exact supplying plugin release without a direct launch', async () => {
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
  expect(screen.queryByRole('heading', { name: '链接到外部智能体' })).toBeNull();
  expect(screen.queryByRole('link', { name: '在会话中使用' })).toBeNull();
});

it('launches a standalone manifest skill with its own revision', async () => {
  const pin = { skillId: id(905), revisionId: id(906) };
  memberCatalog([
    {
      name: '校对合同',
      state: 'active',
      skillId: pin.skillId,
      versions: [{ label: '1.0', selections: [pin] }],
      source: {
        kind: 'standard',
        standalone: true,
        packageId: id(907),
        installationId: id(908),
        packageKey: 'contracts',
        memberKey: 'skill:review',
        slug: 'review',
        publisher: { name: '法务' }
      }
    }
  ]);
  mount('/market/skills');
  fireEvent.click(await screen.findByRole('link', { name: '在会话中使用' }));
  expect(JSON.parse(screen.getByLabelText('navigation-state').textContent!)).toEqual({
    launchInstalledSkill: { ...pin, name: '校对合同' }
  });
});

it('opens the skill registry from a retired link filter bookmark', async () => {
  memberCatalog();
  mount('/market/skills?group=linked&source=user');
  expect(await screen.findByText('周报写作')).toBeTruthy();
  expect(screen.getByLabelText('location').textContent).toBe('/market/skills?source=user');
  expect(vi.mocked(pluginApiGet).mock.calls.map(([path]) => path)).not.toContain(
    '/api/v1/standard-plugins/frameworks/links'
  );
});

it('leaves external agent controls out of the standalone skill detail', async () => {
  memberCatalog();
  mount('/market/skills?plugin=imported&member=skill%3Anotes&installation=' + id(816));
  expect(await screen.findByRole('heading', { name: '整理笔记', level: 1 })).toBeTruthy();
  expect(screen.queryByRole('button', { name: '链接到 Codex' })).toBeNull();
  expect(screen.queryByRole('button', { name: '选择项目目录' })).toBeNull();
  expect(vi.mocked(pluginApiGet).mock.calls.map(([path]) => path)).not.toContain(
    '/api/v1/standard-plugins/frameworks'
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

it('combines the skill source with search and keeps it when switching to discovery', async () => {
  memberCatalog();
  mount('/market/skills');
  const sources = within(await screen.findByRole('group', { name: '来源' }));
  // The row only offers sources once the catalog has loaded.
  fireEvent.click(await sources.findByRole('button', { name: '仅用户' }));
  expect(await screen.findByText('周报写作')).toBeTruthy();
  const directory = within(screen.getByLabelText('技能'));
  expect(directory.queryByText('报表核对')).toBeNull();
  expect(sources.queryByRole('button', { name: '插件提供' })).toBeNull();
  fireEvent.change(screen.getByRole('textbox', { name: '搜索技能' }), {
    target: { value: '查不到的技能' }
  });
  expect(await screen.findByText('没有匹配的结果')).toBeTruthy();
  expect(sources.getByRole('button', { name: '仅用户', pressed: true })).toBeTruthy();
  fireEvent.change(screen.getByRole('textbox', { name: '搜索技能' }), {
    target: { value: '市场' }
  });
  fireEvent.click(screen.getByRole('button', { name: '添加技能' }));
  fireEvent.click(await screen.findByRole('menuitem', { name: '发现技能' }));
  expect(await directory.findByText('市场新技能')).toBeTruthy();
  const location = screen.getByLabelText('location').textContent ?? '';
  expect(location).not.toContain('group=');
  expect(location).toContain('source=user');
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
      acquisitionId: id(v + 1000),
      selections: [{ skillId: id(n), revisionId: id(v) }]
    }))
  });
  const commit = '22f0b463e7a5e579904dd6211a520321035526f7';
  const brainstorming = skill(860, 'brainstorming', [861, 859]);
  brainstorming.versions[0]!.label = commit;
  memberCatalog([brainstorming, skill(870, 'writing-plans', [871])]);
  const readCatalog = vi.mocked(pluginApiGet).getMockImplementation()!;
  vi.mocked(pluginApiGet).mockImplementation(async (path, options) => {
    if (path === '/api/v1/skill/installed/document')
      return {
        content:
          options?.query?.revisionId === id(861)
            ? '---\nname: brainstorming\n---\n# brainstorming\n\n## 触发场景\n\n先收集约束。\n\n## 实现细节\n\n![预览](https://example.test/image.png)\n\n<script>badScript()</script>'
            : '使用旧版流程。'
      } as never;
    return readCatalog(path, options);
  });
  mount('/market/skills?q=superpowers');
  const directory = within(await screen.findByLabelText('技能'));
  expect(await directory.findByText('writing-plans')).toBeTruthy();
  expect(directory.getAllByText('brainstorming')).toHaveLength(1);
  const requested = vi.mocked(pluginApiGet).mock.calls.map(([path]) => path);
  expect(requested).toContain('/api/v1/skill/installed');
  expect(requested).not.toContain('/api/v1/skill/installed/document');
  for (const source of [
    '/api/v1/standard-plugins/installations',
    '/api/v1/plugin-resources/installations',
    '/api/v1/skills/hub/installed'
  ])
    expect(requested).not.toContain(source);
  expect(directory.queryByText('retired')).toBeNull();
  fireEvent.click(await screen.findByRole('button', { name: '管理已安装能力', expanded: false }));
  expect(
    within(screen.getByRole('navigation', { name: '已安装技能' })).getByText('brainstorming')
  ).toBeTruthy();
  fireEvent.click(
    within(screen.getByRole('group', { name: '状态' })).getByRole('button', { name: '已安装' })
  );
  const card = directory.getByRole('link', { name: /brainstorming/ });
  expect(card.getAttribute('href')).toContain(encodeURIComponent('skill:' + id(860)));
  expect(within(card).getByText('github.com/obra/superpowers')).toBeTruthy();
  fireEvent.click(card);
  expect(await screen.findByRole('heading', { level: 1, name: 'brainstorming' })).toBeTruthy();
  expect(
    screen.getByRole('link', { name: 'github.com/obra/superpowers' }).getAttribute('href')
  ).toBe('https://github.com/obra/superpowers');
  const guide = within(await screen.findByRole('article', { name: '技能说明' }));
  expect(guide.getByRole('heading', { name: '触发场景' })).toBeTruthy();
  expect(guide.getByRole('heading', { name: '实现细节' })).toBeTruthy();
  expect(guide.queryByRole('img')).toBeNull();
  expect(guide.queryByText(/name: brainstorming|badScript/)).toBeNull();
  expect(pluginApiGet).toHaveBeenCalledWith('/api/v1/skill/installed/document', {
    query: { skillId: id(860), revisionId: id(861), acquisitionId: id(1861) },
    signal: expect.any(AbortSignal)
  });
  fireEvent.click(screen.getByText(commit.slice(0, 8), { selector: 'summary code' }));
  expect(screen.getByText(commit)).toBeTruthy();
  fireEvent.click(screen.getByRole('radio', { name: 'v859' }));
  expect(await screen.findByText('使用旧版流程。')).toBeTruthy();
  expect(pluginApiGet).toHaveBeenCalledWith('/api/v1/skill/installed/document', {
    query: { skillId: id(860), revisionId: id(859), acquisitionId: id(1859) },
    signal: expect.any(AbortSignal)
  });
  expect(screen.queryByText('先收集约束。')).toBeNull();
  fireEvent.click(screen.getByRole('button', { name: '返回技能目录' }));
  expect(await within(screen.getByLabelText('技能')).findByText('writing-plans')).toBeTruthy();
  fireEvent.click(screen.getByRole('button', { name: '添加技能' }));
  fireEvent.click(await screen.findByRole('menuitem', { name: '发现技能' }));
  expect(within(screen.getByLabelText('技能')).queryByText('writing-plans')).toBeNull();
});

it('uninstalls a hub-acquired community skill after confirmation', async () => {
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
      acquisitionId: id(v + 1000),
      selections: [{ skillId: id(n), revisionId: id(v) }]
    }))
  });
  const brainstorming = skill(860, 'brainstorming', [861]);
  let uninstalled = false;
  memberCatalog([brainstorming, skill(870, 'writing-plans', [871])]);
  const readCatalog = vi.mocked(pluginApiGet).getMockImplementation()!;
  vi.mocked(pluginApiGet).mockImplementation(async (path, options) => {
    if (path === '/api/v1/skills/hub/installed')
      return {
        data: uninstalled
          ? []
          : [
              {
                acquisitionId: id(1861),
                sourceKey: 'public.https',
                remoteAssetId: 'https://github.com/obra/superpowers#brainstorming',
                version: 'v861',
                archiveDigest: null,
                skill: { id: id(860), key: 'superpowers.brainstorming', name: 'brainstorming' },
                revisionId: id(861),
                revision: null,
                publicationDigest: null,
                installedAt: '2026-01-01T00:00:00.000Z'
              }
            ]
      } as never;
    if (path === '/api/v1/skill/installed' && uninstalled) {
      const catalog = (await readCatalog(path, options)) as { data: InstalledSkillEntry[] };
      return { ...catalog, data: catalog.data.filter((entry) => entry.skillId !== id(860)) };
    }
    return readCatalog(path, options);
  });
  mount('/market/skills');
  const directory = within(await screen.findByLabelText('技能'));
  fireEvent.click(await directory.findByRole('link', { name: /brainstorming/ }));
  expect(await screen.findByRole('heading', { level: 1, name: 'brainstorming' })).toBeTruthy();
  fireEvent.click(screen.getByRole('button', { name: '卸载' }));
  const dialog = await screen.findByRole('dialog', { name: '卸载「brainstorming」？' });
  expect(within(dialog).getByText(/采集记录/)).toBeTruthy();
  fireEvent.click(within(dialog).getByRole('button', { name: '取消' }));
  expect(pluginApiCommand).not.toHaveBeenCalled();
  fireEvent.click(screen.getByRole('button', { name: '卸载' }));
  const retry = await screen.findByRole('dialog', { name: '卸载「brainstorming」？' });
  vi.mocked(pluginApiCommand).mockImplementationOnce(async () => {
    uninstalled = true;
    return { data: { uninstalled: true } } as never;
  });
  fireEvent.click(within(retry).getByRole('button', { name: '卸载' }));
  await waitFor(() =>
    expect(
      vi.mocked(pluginApiCommand).mock.calls.filter(([path]) => String(path).endsWith('/uninstall'))
    ).toEqual([['/api/v1/skills/hub/installed/' + id(860) + '/uninstall', {}]])
  );
  await waitFor(() =>
    expect(screen.queryByRole('dialog', { name: '卸载「brainstorming」？' })).toBeNull()
  );
  const list = within(await screen.findByLabelText('技能'));
  await waitFor(() => expect(list.queryByText('brainstorming')).toBeNull());
  expect(list.getByText('writing-plans')).toBeTruthy();
  expect(screen.getByLabelText('location').textContent).toBe('/market/skills');
});

it.each([
  ['agents', '添加智能体', ['手工创建', 'A2A 接入', 'ACP 接入', '关联社区账号']],
  ['skills', '添加技能', ['本地导入', '外部导入', '发现技能', '关联社区账号']],
  ['plugins', '添加插件', ['本地导入', 'DSH 插件市场', '关联社区账号']],
  ['mcp', '添加 MCP', ['导入配置', '从本机客户端发现']]
] as const)(
  'offers only the add actions for the %s directory',
  async (category, label, expected) => {
    mount('/market/' + category);
    fireEvent.click(await screen.findByRole('button', { name: label }));
    const menu = within(await screen.findByRole('menu'));
    await waitFor(() =>
      expect(menu.getAllByRole('menuitem').map((item) => item.getAttribute('aria-label'))).toEqual(
        expected
      )
    );
    expect(pluginApiCommand).not.toHaveBeenCalled();
  }
);

it.each([
  ['agents', '添加智能体'],
  ['skills', '添加技能'],
  ['plugins', '添加插件']
] as const)(
  'links the community account from the %s add menu without leaving the page',
  async (category, label) => {
    const fallback = vi.mocked(pluginApiGet).getMockImplementation()!;
    vi.mocked(pluginApiGet).mockImplementation(async (path, options) =>
      path.endsWith('/linkee-community')
        ? ({
            enabled: true,
            settingsUrl: 'https://ops.linkee.ac.cn/admin/publish/tokens',
            credentialStorage: true,
            authorizationRequest: null,
            authorizationNotice: null,
            account: null,
            expiresAt: null,
            authorization: { state: 'unchecked' }
          } as never)
        : fallback(path, options)
    );
    const mounted = mount('/market/' + category);
    fireEvent.click(await screen.findByRole('button', { name: label }));
    // Settling queries swap the open dropdown's items; clicking before they do loses the click.
    await waitFor(() => expect(mounted.client.isFetching()).toBe(0));
    fireEvent.click(await screen.findByRole('menuitem', { name: '关联社区账号' }));
    const drawer = await screen.findByRole('dialog');
    expect(within(drawer).getByRole('button', { name: '前往社区授权' })).toBeTruthy();
    expect(screen.getByLabelText('location').textContent).toBe('/market/' + category);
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
    fireEvent.click(dialog.getByRole('button', { name: '接入' }));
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

it('opens MCP registration with a JSON editor', async () => {
  mount('/market/mcp');
  fireEvent.click(await screen.findByRole('button', { name: '添加 MCP' }));
  fireEvent.click(await screen.findByRole('menuitem', { name: '导入配置' }));
  const editor = await screen.findByRole('textbox', { name: 'MCP 配置（JSON）' });
  fireEvent.change(editor, { target: { value: '{}' } });
  fireEvent.click(screen.getByRole('button', { name: '保存并配置授权' }));
  fireEvent.click(await screen.findByRole('button', { name: '修改 JSON' }));
  expect(document.activeElement).toBe(editor);
  const value = JSON.stringify({
    mcpServers: {
      docs: { url: 'https://docs.example/mcp' },
      board: { url: 'https://board.example/mcp', type: 'sse' }
    }
  });
  fireEvent.change(editor, { target: { value } });
  expect(screen.getByText('HTTP')).toBeTruthy();
  fireEvent.click(screen.getByRole('button', { name: 'docs' }));
  fireEvent.click(await screen.findByRole('menuitem', { name: 'board' }));
  expect(screen.getByText('SSE')).toBeTruthy();
  expect((editor as HTMLTextAreaElement).value).toBe(value);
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
  await screen.findByRole('switch', { name: '仅显示已连接' });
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
      return {
        enabled: true,
        account: linkedCommunityAccount,
        expiresAt: communityExpiration(),
        authorization: verifiedCommunityAuthorization,
        credentialStorage: true
      } as never;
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

it('loads the community market one page at a time and extends it on demand', async () => {
  const plugins = ['甲', '乙', '丙'].map((name, index) => ({
    id: id(60 + index),
    name,
    summary: name,
    tags: [] as string[],
    version: null,
    detailUrl: 'https://example.org/' + name
  }));
  const calls: Record<string, unknown>[] = [];
  vi.mocked(pluginApiGet).mockImplementation(async (path, options) => {
    if (path.endsWith('/linkee-community'))
      return {
        enabled: true,
        account: linkedCommunityAccount,
        expiresAt: communityExpiration(),
        authorization: verifiedCommunityAuthorization,
        credentialStorage: true
      } as never;
    if (path.endsWith('/markets/community')) {
      const query = options?.query as { limit: number; offset: number };
      calls.push({ ...query });
      // Simulates the gateway serving this fixture two rows per page.
      const start = Number(query.offset);
      return {
        configured: true,
        total: plugins.length,
        plugins: plugins.slice(start, start + 2)
      } as never;
    }
    throw new Error('Unexpected get: ' + path);
  });
  mount('/market/plugins?view=community');
  await screen.findByRole('link', { name: /甲/ });
  expect(screen.queryByRole('link', { name: /丙/ })).toBeNull();
  expect(calls.at(-1)).toMatchObject({ limit: 50, offset: 0 });
  fireEvent.click(screen.getByRole('button', { name: '加载更多' }));
  await screen.findByRole('link', { name: /丙/ });
  expect(calls.at(-1)).toMatchObject({ limit: 50, offset: 2 });
  expect(screen.queryByRole('button', { name: '加载更多' })).toBeNull();
  expect(screen.getByText('共 3 个插件')).toBeTruthy();
});

function communityBackend({
  rows,
  calls,
  facets,
  installedRows
}: {
  rows: unknown[];
  calls?: Record<string, unknown>[];
  facets?: unknown;
  installedRows?: unknown[];
}) {
  return async (path: string, options?: { query?: Record<string, unknown> }) => {
    if (path.endsWith('/linkee-community'))
      return {
        enabled: true,
        account: linkedCommunityAccount,
        expiresAt: communityExpiration(),
        authorization: verifiedCommunityAuthorization,
        credentialStorage: true
      } as never;
    if (path.endsWith('/markets/community/facets'))
      return (facets ?? { platforms: [], publishers: [], tags: [] }) as never;
    if (path.endsWith('/markets/community')) {
      calls?.push({ ...options?.query });
      return { configured: true, total: rows.length, plugins: rows } as never;
    }
    if (path === '/api/v1/skills/hub/installed') return { data: installedRows ?? [] } as never;
    throw new Error('Unexpected get: ' + path);
  };
}

const communityFacets = {
  platforms: [{ value: 'windows', count: 3 }],
  publishers: [{ value: 'linkee-team', count: 4, label: '灵玑团队' }],
  tags: [{ value: '编程', count: 12 }]
};

it('passes community directory sort and filters to the server and resets them from chips', async () => {
  const rows = [
    {
      id: id(61),
      name: '编程助手',
      summary: '写代码',
      tags: ['编程'],
      version: null,
      detailUrl: 'https://example.org/61'
    }
  ];
  const calls: Record<string, unknown>[] = [];
  vi.mocked(pluginApiGet).mockImplementation(
    communityBackend({ rows, calls, facets: communityFacets })
  );
  const mounted = mount('/market/plugins?view=community');
  await screen.findByRole('link', { name: /编程助手/ });
  expect(calls.at(-1)).toMatchObject({ sort: 'default', category: 'plugins' });

  fireEvent.mouseDown(screen.getByRole('combobox', { name: '排序' }));
  fireEvent.click(
    await screen.findByText('最近更新', { selector: '.ant-select-item-option-content' })
  );
  await waitFor(() => expect(calls.at(-1)).toMatchObject({ sort: 'updated' }));

  fireEvent.click(screen.getByRole('button', { name: '筛选' }));
  fireEvent.click(await screen.findByRole('checkbox', { name: /编程/ }));
  await waitFor(() => expect(calls.at(-1)).toMatchObject({ tag: ['编程'] }));
  fireEvent.click(screen.getByRole('radio', { name: /windows/ }));
  await waitFor(() => expect(calls.at(-1)).toMatchObject({ tag: ['编程'], system: 'windows' }));
  expect(screen.getByText('场景分类 · 编程')).toBeTruthy();
  expect(screen.getByText('适配系统 · windows')).toBeTruthy();

  fireEvent.click(screen.getByRole('button', { name: '重置筛选' }));
  // The reset lands on the still-fresh default cache entry, so the key must
  // lose the filter parts instead of re-fetching.
  await waitFor(() => {
    const keys = mounted.client
      .getQueryCache()
      .getAll()
      .map((query) => JSON.stringify(query.queryKey));
    expect(
      keys.some((key) => key.includes('community-plugin-directory') && !key.includes('编程'))
    ).toBe(true);
  });
  expect(screen.queryByText('场景分类 · 编程')).toBeNull();
  expect(screen.queryByText('适配系统 · windows')).toBeNull();
  expect(screen.queryByRole('button', { name: '重置筛选' })).toBeNull();
});

it('renders community directory card details and tolerates missing fields', async () => {
  const rows = [
    {
      id: id(61),
      name: '报表核对',
      summary: '自动核对报表',
      tags: ['编程', '写作', '办公', '教育', '财经'],
      version: null,
      latestVersion: 'v2',
      iconUrl: 'https://cdn.example/icon.png',
      heat: 1500,
      detailUrl: 'https://example.org/61',
      publisher: { label: '灵玑团队', logoUrl: 'https://cdn.example/logo.png', kind: 'team' }
    },
    {
      id: id(62),
      name: '极简技能',
      summary: '字段最少的行',
      tags: [],
      version: null,
      detailUrl: 'https://example.org/62'
    }
  ];
  vi.mocked(pluginApiGet).mockImplementation(communityBackend({ rows, facets: communityFacets }));
  mount('/market/plugins?view=community');
  const rich = await screen.findByRole('link', { name: /报表核对/ });
  expect(rich.querySelector('img[src="https://cdn.example/icon.png"]')).toBeTruthy();
  expect(within(rich).getByText('灵玑团队')).toBeTruthy();
  expect(within(rich).getByText('1.5k')).toBeTruthy();
  expect(within(rich).getByText('+2')).toBeTruthy();
  expect(within(rich).getByText('办公')).toBeTruthy();
  const bare = screen.getByRole('link', { name: /极简技能/ });
  expect(within(bare).queryByText(/个人发布|外部收录|灵玑团队/)).toBeNull();
  expect(within(bare).queryByText(/^\+\d+$/)).toBeNull();
  // The hub card keeps the version off the surface, like the community site.
  expect(screen.queryByText('v2')).toBeNull();
  expect(screen.queryByRole('button', { name: '安装' })).toBeNull();
});

it('installs a community skill in one click and flips the card to use', async () => {
  const row = {
    id: id(63),
    name: '报表核对',
    summary: '自动核对报表',
    tags: ['编程'],
    version: null,
    latestVersion: 'v2',
    detailUrl: 'https://example.org/63',
    publisher: { label: '个人发布', kind: 'individual' }
  };
  const preview = {
    id: id(901),
    status: 'previewed',
    sourceKey: 'community',
    remoteAssetId: id(63),
    requestedVersion: 'v2',
    actualVersion: 'v2',
    archiveDigest: null,
    manifestDigest: null,
    entryContentDigest: null,
    integrity: null,
    findings: [],
    failure: null,
    installable: true,
    localSkillId: null,
    localRevisionId: null,
    publicationDigest: null
  };
  let installed = false;
  const installedRows = () =>
    installed
      ? [
          {
            acquisitionId: id(1901),
            sourceKey: 'community',
            remoteAssetId: id(63),
            version: 'v2',
            archiveDigest: null,
            skill: { id: id(902), key: 'report', name: '报表核对' },
            revisionId: id(903),
            revision: null,
            publicationDigest: 'digest',
            installedAt: '2026-01-01T00:00:00.000Z'
          }
        ]
      : [];
  vi.mocked(pluginApiGet).mockImplementation(
    communityBackend({ rows: [row], installedRows: installedRows() })
  );
  vi.mocked(pluginApiCommand).mockImplementation(async (path) => {
    if (path === '/api/v1/skills/hub/acquisitions/preview')
      return { data: { ...preview, entryHead: null, files: [], alreadyInstalled: null } } as never;
    if (path === '/api/v1/skills/hub/acquisitions') {
      installed = true;
      vi.mocked(pluginApiGet).mockImplementation(
        communityBackend({ rows: [row], installedRows: installedRows() })
      );
      return {
        data: [
          {
            ...preview,
            status: 'installed',
            localSkillId: id(902),
            localRevisionId: id(903),
            publicationDigest: 'digest'
          }
        ]
      } as never;
    }
    throw new Error('Unexpected command: ' + path);
  });
  mount('/market/skills?view=community');
  fireEvent.click(await screen.findByRole('button', { name: '安装' }));
  await screen.findByRole('button', { name: '使用' });
  expect(pluginApiCommand).toHaveBeenCalledWith('/api/v1/skills/hub/acquisitions/preview', {
    sourceKey: 'community',
    remoteAssetId: id(63),
    version: 'v2'
  });
  expect(pluginApiCommand).toHaveBeenCalledWith('/api/v1/skills/hub/acquisitions', {
    acquisitionIds: [id(901)]
  });
});

it('reviews blocking community findings in the install dialog instead of installing', async () => {
  const row = {
    id: id(64),
    name: '风险技能',
    summary: '带阻断发现',
    tags: [],
    version: null,
    latestVersion: 'v1',
    detailUrl: 'https://example.org/64'
  };
  const blocked = {
    id: id(901),
    status: 'previewed',
    sourceKey: 'community',
    remoteAssetId: id(64),
    requestedVersion: 'v1',
    actualVersion: 'v1',
    archiveDigest: null,
    manifestDigest: null,
    entryContentDigest: null,
    integrity: null,
    findings: [{ code: 'unsafe_entry', message: '入口包含未声明的命令', severity: 'high' }],
    failure: null,
    installable: false,
    localSkillId: null,
    localRevisionId: null,
    publicationDigest: null
  };
  const backend = communityBackend({ rows: [row], installedRows: [] });
  vi.mocked(pluginApiGet).mockImplementation(async (path, options) => {
    if (path.startsWith('/api/v1/skills/hub/acquisitions/')) return { data: blocked } as never;
    return backend(path, options);
  });
  vi.mocked(pluginApiCommand).mockImplementation(async (path) => {
    if (path === '/api/v1/skills/hub/acquisitions/preview')
      return { data: { ...blocked, entryHead: null, files: [], alreadyInstalled: null } } as never;
    throw new Error('Unexpected command: ' + path);
  });
  mount('/market/skills?view=community');
  fireEvent.click(await screen.findByRole('button', { name: '安装' }));
  const dialog = await screen.findByRole('dialog', { name: '审核技能安装' });
  expect(await within(dialog).findByText('入口包含未声明的命令')).toBeTruthy();
  expect(
    (within(dialog).getByRole('button', { name: '确认安装' }) as HTMLButtonElement).disabled
  ).toBe(true);
  expect(pluginApiCommand).toHaveBeenCalledWith('/api/v1/skills/hub/acquisitions/preview', {
    sourceKey: 'community',
    remoteAssetId: id(64),
    version: 'v1'
  });
  expect(pluginApiCommand).not.toHaveBeenCalledWith('/api/v1/skills/hub/acquisitions', {
    acquisitionIds: [id(901)]
  });
  fireEvent.click(within(dialog).getByRole('button', { name: '关闭' }));
  await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
});

it('launches an installed community skill into a session', async () => {
  const row = {
    id: id(65),
    name: '报表核对',
    summary: '自动核对报表',
    tags: [],
    version: null,
    latestVersion: 'v1',
    detailUrl: 'https://example.org/65'
  };
  const installedRow = {
    acquisitionId: id(1651),
    sourceKey: 'community',
    remoteAssetId: id(65),
    version: 'v1',
    archiveDigest: null,
    skill: { id: id(902), key: 'report', name: '报表核对' },
    revisionId: id(903),
    revision: null,
    publicationDigest: 'digest',
    installedAt: '2026-01-01T00:00:00.000Z'
  };
  vi.mocked(pluginApiGet).mockImplementation(
    communityBackend({ rows: [row], installedRows: [installedRow] })
  );
  mount('/market/skills?view=community');
  fireEvent.click(await screen.findByRole('button', { name: '使用' }));
  expect(JSON.parse(screen.getByLabelText('navigation-state').textContent ?? 'null')).toMatchObject(
    {
      launchInstalledSkill: { skillId: id(902), revisionId: id(903), name: '报表核对' }
    }
  );
});

it('uninstalls an installed community skill from the card menu', async () => {
  const row = {
    id: id(65),
    name: '报表核对',
    summary: '自动核对报表',
    tags: [],
    version: null,
    latestVersion: 'v1',
    detailUrl: 'https://example.org/65'
  };
  let installed = true;
  const installedRows = () =>
    installed
      ? [
          {
            acquisitionId: id(1651),
            sourceKey: 'community',
            remoteAssetId: id(65),
            version: 'v1',
            archiveDigest: null,
            skill: { id: id(902), key: 'report', name: '报表核对' },
            revisionId: id(903),
            revision: null,
            publicationDigest: 'digest',
            installedAt: '2026-01-01T00:00:00.000Z'
          }
        ]
      : [];
  vi.mocked(pluginApiGet).mockImplementation(
    communityBackend({ rows: [row], installedRows: installedRows() })
  );
  mount('/market/skills?view=community');
  await screen.findByRole('button', { name: '使用' });
  fireEvent.click(screen.getByRole('button', { name: '更多操作' }));
  fireEvent.click(await screen.findByRole('menuitem', { name: '卸载' }));
  const dialog = await screen.findByRole('dialog', { name: '卸载「报表核对」？' });
  expect(within(dialog).getByText(/采集记录/)).toBeTruthy();
  vi.mocked(pluginApiCommand).mockImplementationOnce(async () => {
    installed = false;
    vi.mocked(pluginApiGet).mockImplementation(
      communityBackend({ rows: [row], installedRows: installedRows() })
    );
    return { data: { uninstalled: true } } as never;
  });
  fireEvent.click(within(dialog).getByRole('button', { name: '卸载' }));
  await waitFor(() =>
    expect(pluginApiCommand).toHaveBeenCalledWith(
      '/api/v1/skills/hub/installed/' + id(902) + '/uninstall',
      {}
    )
  );
  await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
  expect(await screen.findByRole('button', { name: '安装' })).toBeTruthy();
});

it('passes community directory sort and filters to the server and resets them from chips', async () => {
  const rows = [
    {
      id: id(61),
      name: '编程助手',
      summary: '写代码',
      tags: ['编程'],
      version: null,
      detailUrl: 'https://example.org/61'
    }
  ];
  const calls: Record<string, unknown>[] = [];
  vi.mocked(pluginApiGet).mockImplementation(
    communityBackend({ rows, calls, facets: communityFacets })
  );
  const mounted = mount('/market/plugins?view=community');
  await screen.findByRole('link', { name: /编程助手/ });
  expect(calls.at(-1)).toMatchObject({ sort: 'default', category: 'plugins' });

  fireEvent.mouseDown(screen.getByRole('combobox', { name: '排序' }));
  fireEvent.click(
    await screen.findByText('最近更新', { selector: '.ant-select-item-option-content' })
  );
  await waitFor(() => expect(calls.at(-1)).toMatchObject({ sort: 'updated' }));

  fireEvent.click(screen.getByRole('button', { name: '筛选' }));
  fireEvent.click(await screen.findByRole('checkbox', { name: /编程/ }));
  await waitFor(() => expect(calls.at(-1)).toMatchObject({ tag: ['编程'] }));
  fireEvent.click(screen.getByRole('radio', { name: /windows/ }));
  await waitFor(() => expect(calls.at(-1)).toMatchObject({ tag: ['编程'], system: 'windows' }));
  expect(screen.getByText('场景分类 · 编程')).toBeTruthy();
  expect(screen.getByText('适配系统 · windows')).toBeTruthy();

  fireEvent.click(screen.getByRole('button', { name: '重置筛选' }));
  // The reset lands on the still-fresh default cache entry, so the key must
  // lose the filter parts instead of re-fetching.
  await waitFor(() => {
    const keys = mounted.client
      .getQueryCache()
      .getAll()
      .map((query) => JSON.stringify(query.queryKey));
    expect(
      keys.some((key) => key.includes('community-plugin-directory') && !key.includes('编程'))
    ).toBe(true);
  });
  expect(screen.queryByText('场景分类 · 编程')).toBeNull();
  expect(screen.queryByText('适配系统 · windows')).toBeNull();
  expect(screen.queryByRole('button', { name: '重置筛选' })).toBeNull();
});

it('renders community directory card details and tolerates missing fields', async () => {
  const rows = [
    {
      id: id(61),
      name: '报表核对',
      summary: '自动核对报表',
      tags: ['编程', '写作', '办公', '教育', '财经'],
      version: null,
      latestVersion: 'v2',
      iconUrl: 'https://cdn.example/icon.png',
      heat: 1500,
      detailUrl: 'https://example.org/61',
      publisher: { label: '灵玑团队', logoUrl: 'https://cdn.example/logo.png', kind: 'team' }
    },
    {
      id: id(62),
      name: '极简技能',
      summary: '字段最少的行',
      tags: [],
      version: null,
      detailUrl: 'https://example.org/62'
    }
  ];
  vi.mocked(pluginApiGet).mockImplementation(communityBackend({ rows, facets: communityFacets }));
  mount('/market/plugins?view=community');
  const rich = await screen.findByRole('link', { name: /报表核对/ });
  expect(rich.querySelector('img[src="https://cdn.example/icon.png"]')).toBeTruthy();
  expect(within(rich).getByText('灵玑团队')).toBeTruthy();
  expect(within(rich).getByText('1.5k')).toBeTruthy();
  expect(within(rich).getByText('+2')).toBeTruthy();
  expect(within(rich).getByText('办公')).toBeTruthy();
  const bare = screen.getByRole('link', { name: /极简技能/ });
  expect(within(bare).queryByText(/个人发布|外部收录|灵玑团队/)).toBeNull();
  expect(within(bare).queryByText(/^\+\d+$/)).toBeNull();
  // The hub card keeps the version off the surface, like the community site.
  expect(screen.queryByText('v2')).toBeNull();
  expect(screen.queryByRole('button', { name: '安装' })).toBeNull();
});

it('installs a community skill in one click and flips the card to use', async () => {
  const row = {
    id: id(63),
    name: '报表核对',
    summary: '自动核对报表',
    tags: ['编程'],
    version: null,
    latestVersion: 'v2',
    detailUrl: 'https://example.org/63',
    publisher: { label: '个人发布', kind: 'individual' }
  };
  const preview = {
    id: id(901),
    status: 'previewed',
    sourceKey: 'community',
    remoteAssetId: id(63),
    requestedVersion: 'v2',
    actualVersion: 'v2',
    archiveDigest: null,
    manifestDigest: null,
    entryContentDigest: null,
    integrity: null,
    findings: [],
    failure: null,
    installable: true,
    localSkillId: null,
    localRevisionId: null,
    publicationDigest: null
  };
  let installed = false;
  const installedRows = () =>
    installed
      ? [
          {
            acquisitionId: id(1901),
            sourceKey: 'community',
            remoteAssetId: id(63),
            version: 'v2',
            archiveDigest: null,
            skill: { id: id(902), key: 'report', name: '报表核对' },
            revisionId: id(903),
            revision: null,
            publicationDigest: 'digest',
            installedAt: '2026-01-01T00:00:00.000Z'
          }
        ]
      : [];
  vi.mocked(pluginApiGet).mockImplementation(
    communityBackend({ rows: [row], installedRows: installedRows() })
  );
  vi.mocked(pluginApiCommand).mockImplementation(async (path) => {
    if (path === '/api/v1/skills/hub/acquisitions/preview')
      return { data: { ...preview, entryHead: null, files: [], alreadyInstalled: null } } as never;
    if (path === '/api/v1/skills/hub/acquisitions') {
      installed = true;
      vi.mocked(pluginApiGet).mockImplementation(
        communityBackend({ rows: [row], installedRows: installedRows() })
      );
      return {
        data: [
          {
            ...preview,
            status: 'installed',
            localSkillId: id(902),
            localRevisionId: id(903),
            publicationDigest: 'digest'
          }
        ]
      } as never;
    }
    throw new Error('Unexpected command: ' + path);
  });
  mount('/market/skills?view=community');
  fireEvent.click(await screen.findByRole('button', { name: '安装' }));
  await screen.findByRole('button', { name: '使用' });
  expect(pluginApiCommand).toHaveBeenCalledWith('/api/v1/skills/hub/acquisitions/preview', {
    sourceKey: 'community',
    remoteAssetId: id(63),
    version: 'v2'
  });
  expect(pluginApiCommand).toHaveBeenCalledWith('/api/v1/skills/hub/acquisitions', {
    acquisitionIds: [id(901)]
  });
});

it('reviews blocking community findings in the install dialog instead of installing', async () => {
  const row = {
    id: id(64),
    name: '风险技能',
    summary: '带阻断发现',
    tags: [],
    version: null,
    latestVersion: 'v1',
    detailUrl: 'https://example.org/64'
  };
  const blocked = {
    id: id(901),
    status: 'previewed',
    sourceKey: 'community',
    remoteAssetId: id(64),
    requestedVersion: 'v1',
    actualVersion: 'v1',
    archiveDigest: null,
    manifestDigest: null,
    entryContentDigest: null,
    integrity: null,
    findings: [{ code: 'unsafe_entry', message: '入口包含未声明的命令', severity: 'high' }],
    failure: null,
    installable: false,
    localSkillId: null,
    localRevisionId: null,
    publicationDigest: null
  };
  const backend = communityBackend({ rows: [row], installedRows: [] });
  vi.mocked(pluginApiGet).mockImplementation(async (path, options) => {
    if (path.startsWith('/api/v1/skills/hub/acquisitions/')) return { data: blocked } as never;
    return backend(path, options);
  });
  vi.mocked(pluginApiCommand).mockImplementation(async (path) => {
    if (path === '/api/v1/skills/hub/acquisitions/preview')
      return { data: { ...blocked, entryHead: null, files: [], alreadyInstalled: null } } as never;
    throw new Error('Unexpected command: ' + path);
  });
  mount('/market/skills?view=community');
  fireEvent.click(await screen.findByRole('button', { name: '安装' }));
  const dialog = await screen.findByRole('dialog', { name: '审核技能安装' });
  expect(await within(dialog).findByText('入口包含未声明的命令')).toBeTruthy();
  expect(
    (within(dialog).getByRole('button', { name: '确认安装' }) as HTMLButtonElement).disabled
  ).toBe(true);
  expect(pluginApiCommand).toHaveBeenCalledWith('/api/v1/skills/hub/acquisitions/preview', {
    sourceKey: 'community',
    remoteAssetId: id(64),
    version: 'v1'
  });
  expect(pluginApiCommand).not.toHaveBeenCalledWith('/api/v1/skills/hub/acquisitions', {
    acquisitionIds: [id(901)]
  });
  fireEvent.click(within(dialog).getByRole('button', { name: '关闭' }));
  await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
});

it('launches an installed community skill into a session', async () => {
  const row = {
    id: id(65),
    name: '报表核对',
    summary: '自动核对报表',
    tags: [],
    version: null,
    latestVersion: 'v1',
    detailUrl: 'https://example.org/65'
  };
  const installedRow = {
    acquisitionId: id(1651),
    sourceKey: 'community',
    remoteAssetId: id(65),
    version: 'v1',
    archiveDigest: null,
    skill: { id: id(902), key: 'report', name: '报表核对' },
    revisionId: id(903),
    revision: null,
    publicationDigest: 'digest',
    installedAt: '2026-01-01T00:00:00.000Z'
  };
  vi.mocked(pluginApiGet).mockImplementation(
    communityBackend({ rows: [row], installedRows: [installedRow] })
  );
  mount('/market/skills?view=community');
  fireEvent.click(await screen.findByRole('button', { name: '使用' }));
  expect(JSON.parse(screen.getByLabelText('navigation-state').textContent ?? 'null')).toMatchObject(
    {
      launchInstalledSkill: { skillId: id(902), revisionId: id(903), name: '报表核对' }
    }
  );
});

it('uninstalls an installed community skill from the card menu', async () => {
  const row = {
    id: id(65),
    name: '报表核对',
    summary: '自动核对报表',
    tags: [],
    version: null,
    latestVersion: 'v1',
    detailUrl: 'https://example.org/65'
  };
  let installed = true;
  const installedRows = () =>
    installed
      ? [
          {
            acquisitionId: id(1651),
            sourceKey: 'community',
            remoteAssetId: id(65),
            version: 'v1',
            archiveDigest: null,
            skill: { id: id(902), key: 'report', name: '报表核对' },
            revisionId: id(903),
            revision: null,
            publicationDigest: 'digest',
            installedAt: '2026-01-01T00:00:00.000Z'
          }
        ]
      : [];
  vi.mocked(pluginApiGet).mockImplementation(
    communityBackend({ rows: [row], installedRows: installedRows() })
  );
  mount('/market/skills?view=community');
  await screen.findByRole('button', { name: '使用' });
  fireEvent.click(screen.getByRole('button', { name: '更多操作' }));
  fireEvent.click(await screen.findByRole('menuitem', { name: '卸载' }));
  const dialog = await screen.findByRole('dialog', { name: '卸载「报表核对」？' });
  expect(within(dialog).getByText(/采集记录/)).toBeTruthy();
  vi.mocked(pluginApiCommand).mockImplementationOnce(async () => {
    installed = false;
    vi.mocked(pluginApiGet).mockImplementation(
      communityBackend({ rows: [row], installedRows: installedRows() })
    );
    return { data: { uninstalled: true } } as never;
  });
  fireEvent.click(within(dialog).getByRole('button', { name: '卸载' }));
  await waitFor(() =>
    expect(pluginApiCommand).toHaveBeenCalledWith(
      '/api/v1/skills/hub/installed/' + id(902) + '/uninstall',
      {}
    )
  );
  await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
  expect(await screen.findByRole('button', { name: '安装' })).toBeTruthy();
});

it('opens the community source and keeps remote keywords separate from verified labels', async () => {
  let linked = false;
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
        account: linked ? linkedCommunityAccount : null,
        expiresAt: linked ? communityExpiration() : null,
        authorization: linked ? verifiedCommunityAuthorization : { state: 'unchecked' }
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
  mount('/market/plugins?view=community');
  await screen.findByText('请先在插件中心启用灵玑社区。');
  expect(pluginApiGet).not.toHaveBeenCalledWith(
    '/api/v1/plugins/markets/community',
    expect.anything()
  );
  fireEvent.click(screen.getByRole('button', { name: '关联社区账号' }));
  const drawer = await screen.findByRole('dialog');
  expect(within(drawer).queryByRole('combobox')).toBeNull();
  expect(within(drawer).queryByLabelText('一次性配对码')).toBeNull();
  const popup = { opener: null, closed: false, location: { replace: vi.fn() }, close: vi.fn() };
  const open = vi.spyOn(window, 'open').mockReturnValue(popup as unknown as Window);
  const target = 'https://ops.linkee.ac.cn/admin/publish/tokens?keeco=request_fixture';
  const settingsUrl = 'https://ops.linkee.tlaic.ac.cn/admin/publish/tokens';
  const deniedMessage = '社区尚未信任当前 KeeCo 身份，请联系运营方核验主机配置。';
  const unavailableMessage = '无法连接灵玑发布平台，请重试。';
  vi.mocked(pluginApiCommand)
    .mockRejectedValueOnce(new ApiError(502, unavailableMessage))
    .mockRejectedValueOnce(
      new ApiError(403, deniedMessage, {
        error: { code: 'community_identity_untrusted', message: deniedMessage },
        settingsUrl
      })
    )
    .mockImplementation(async () => {
      linked = true;
      return { url: target } as never;
    });
  try {
    fireEvent.click(within(drawer).getByRole('button', { name: '前往社区授权' }));
    expect((await within(drawer).findByRole('alert')).textContent).toContain(unavailableMessage);
    expect(popup.close).toHaveBeenCalledOnce();
    popup.close.mockClear();

    fireEvent.click(within(drawer).getByRole('button', { name: '前往社区授权' }));
    const retry = await within(drawer).findByRole('button', { name: '重试授权' });
    // An untrusted identity is reported in place; the reserved tab is cancelled, not reused.
    expect(
      within(drawer)
        .getAllByRole('status')
        .map((s) => s.textContent)
    ).toContain('社区尚未信任当前 KeeCo 身份，请先在社区完成实名核验。');
    expect(within(drawer).queryByText('网页授权中，请前往网页操作。')).toBeNull();
    expect(within(drawer).queryByRole('alert')).toBeNull();
    expect(popup.location.replace).not.toHaveBeenCalled();
    expect(popup.close).toHaveBeenCalledOnce();

    fireEvent.click(retry);
    await waitFor(() => expect(popup.location.replace).toHaveBeenCalledWith(target));
    expect(pluginApiCommand).toHaveBeenCalledWith('/api/v1/linkee-community/authorize', {
      returnTo: window.location.origin
    });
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
  // A package's own label is not its source; the host's decision is shown instead.
  expect(about.getByText('仅用户')).toBeTruthy();
  expect(about.queryByText('社区')).toBeNull();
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
    fireEvent.click(await screen.findByRole('button', { name: '管理已安装能力', expanded: false }));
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

it.each([
  ['embedded', '/market/plugins?plugin=linkeemem&panel=sharing'],
  ['connection', '/market/plugins?plugin=linkeemem&connection=' + id(401)]
])('resolves a saved service link to its %s management view', async (kind, target) => {
  const fallback = vi.mocked(pluginApiGet).getMockImplementation()!;
  vi.mocked(pluginApiGet).mockImplementation(async (path, options) => {
    if (!path.endsWith('/mcp-registry')) return fallback(path, options);
    const entry =
      kind === 'embedded'
        ? {
            kind,
            role: 'server-and-client',
            serviceKey: 'keeco.memory',
            tools: [],
            managementPath: 'https://example.invalid'
          }
        : {
            kind,
            role: 'client',
            installationId: id(401),
            packageKey: 'linkeemem',
            componentId: 'mcp:linkeemem',
            connected: false,
            management: { serviceKey: 'keeco.memory', primary: true }
          };
    return {
      entries: [{ ...entry, name: 'LinkeeMem' }],
      local: { listeners: [], calls: [] }
    } as never;
  });
  mount('/market/mcp?manage=keeco.memory');
  await waitFor(() => expect(screen.getByLabelText('location').textContent).toBe(target));
});

it('keeps external LinkeeMem in the registry and links its settings to the plugin', async () => {
  vi.mocked(pluginApiGet).mockImplementation(async (path) => {
    if (path.endsWith('/packages')) return { packages: [] } as never;
    if (path.endsWith('/installations')) return [] as never;
    if (path.endsWith('/mcp-registrations')) return { stdioPrograms: [] } as never;
    if (path.endsWith('/session-plugins')) return { items: [] } as never;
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
            packageSource: { digest: 'sha256:fixture', version: '1.0.0' },
            installationId: id(401),
            componentId: 'mcp:linkeemem',
            connected: true,
            management: { serviceKey: 'keeco.memory' },
            standaloneMcp: true,
            serverOrigin: 'https://memory.example.org'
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
  expect(within(separate).getByText('memory.example.org', { exact: true })).toBeTruthy();
  expect(within(separate).queryByText(/custom-mcp-/)).toBeNull();
  expect(within(separate).queryByText('Server')).toBeNull();
  expect(within(separate).queryByRole('button', { name: '连接设置' })).toBeNull();
  expect(within(separate).getByRole('link', { name: '在插件中管理' }).getAttribute('href')).toBe(
    '/market/plugins?plugin=linkeemem&connection=' + id(401)
  );
  const external = screen.getByText('独立记忆', { exact: true }).closest('li')!;
  expect(within(external).getByText('Client')).toBeTruthy();
  expect(within(external).queryByText('Server')).toBeNull();
  expect(screen.queryByRole('link', { name: '管理服务' })).toBeNull();
  expect(
    within(screen.getByRole('group', { name: '来源' })).queryByRole('button', {
      name: /内嵌服务|对外服务/
    })
  ).toBeNull();
  fireEvent.click(screen.getByRole('button', { name: '配置客户端' }));
  const imported = await screen.findByLabelText<HTMLTextAreaElement>('MCP 配置（JSON）');
  expect(JSON.parse(imported.value)).toEqual({
    mcpServers: { 独立记忆: { type: 'streamable-http', url: 'https://memory.example.org/mcp' } }
  });
  expect(pluginApiCommand).not.toHaveBeenCalled();
});

it('opens the selected LinkeeMem connection from its card and sidebar shortcut', async () => {
  const personal = {
    name: 'LinkeeMem',
    installationId: id(421),
    packageKey: 'custom-mcp-' + 'a'.repeat(40)
  };
  const enterprise = {
    name: 'linkeemem-enterprise',
    installationId: id(422),
    packageKey: 'custom-mcp-' + 'b'.repeat(40)
  };
  const memory = {
    packageKey: 'linkeemem',
    name: '灵玑众忆',
    builtin: 'memory',
    digest: 'core-digest',
    originalVersion: '0.1.0',
    packageId: id(423),
    components: []
  };
  const componentId = 'mcp:linkeemem';
  const installed = [personal, enterprise].map(({ name, installationId, packageKey }) => ({
    standaloneMcp: true,
    installation: { id: installationId, observedState: 'active', controlVersion: 2 },
    revision: {
      name,
      packageKey,
      packageId: installationId,
      components: [{ id: componentId, kind: 'mcp-server', name: 'linkeemem' }]
    },
    connectedComponentIds: [componentId]
  }));
  const fallback = vi.mocked(pluginApiGet).getMockImplementation()!;
  vi.mocked(pluginApiGet).mockImplementation(async (path) => {
    if (path.endsWith('/packages'))
      return {
        packages: [memory],
        builtins: [{ ...memory, key: 'memory', version: '0.1.0' }]
      } as never;
    if (path.endsWith('/installations')) return installed as never;
    if (path.endsWith('/mcp-registry'))
      return {
        entries: [personal, enterprise].map((entry) => ({
          ...entry,
          kind: 'connection',
          role: 'client',
          componentId,
          connected: true,
          management: { serviceKey: 'keeco.memory' },
          standaloneMcp: true,
          serverOrigin: 'https://memory.example.org'
        }))
      } as never;
    if (path.endsWith('/memory/server')) return { state: 'stopped' } as never;
    if (path.endsWith('/mcp-registrations'))
      return {
        connections: [personal, enterprise].map((entry) => ({
          ...entry,
          status: 'active',
          canBrowse: true,
          availableToolCount: entry === personal ? 4 : 8,
          access: { sections: ['memories'] },
          serverOrigin: 'https://memory.example.org'
        }))
      } as never;
    return fallback(path);
  });

  mount('/market/mcp');
  const region = within(await screen.findByRole('region', { name: '外部服务' }));
  expect(region.getByText(personal.name)).toBeTruthy();
  const card = region.getByText(enterprise.name).closest('li')!;
  fireEvent.click(await screen.findByRole('button', { name: '管理已安装能力', expanded: false }));
  const sidebar = within(await screen.findByRole('navigation', { name: '已连接' }));
  const href = (id: string) => '/market/plugins?plugin=linkeemem&connection=' + id;
  expect(sidebar.getByRole('link', { name: personal.name }).getAttribute('href')).toBe(
    href(personal.installationId)
  );
  expect(sidebar.getByRole('link', { name: enterprise.name }).getAttribute('href')).toBe(
    href(enterprise.installationId)
  );
  expect(within(card).queryByRole('link', { name: '在会话中使用' })).toBeNull();
  expect(within(card).queryByRole('link', { name: '打开记忆库' })).toBeNull();
  expect(
    vi.mocked(pluginApiGet).mock.calls.some(([path]) => path.endsWith('/session-plugins'))
  ).toBe(false);
  fireEvent.click(within(card).getByRole('link', { name: '在插件中管理' }));
  expect(screen.getByLabelText('location').textContent).toBe(href(enterprise.installationId));
  const settings = await screen.findByRole('dialog', { name: '连接设置' });
  expect(within(settings).getByText('服务已连接，可用工具 8 个。')).toBeTruthy();
  expect(pluginApiCommand).not.toHaveBeenCalled();
});

it('opens the three markets only while a verified community account is connected', async () => {
  const pkg = {
    packageKey: '@keeco/plugins/linkee-community',
    hostKey: 'linkee-community',
    name: '灵玑社区',
    digest: 'community',
    components: []
  };
  let linked = false;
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
        account: linked ? linkedCommunityAccount : null,
        expiresAt: linked ? communityExpiration() : null,
        authorization: linked ? verifiedCommunityAuthorization : { state: 'unchecked' }
      } as never;
    if (url.endsWith('/community')) return { configured: true, plugins: [] } as never;
    return { import: false, catalog: true } as never;
  });
  const { client } = mount(path);
  const account = await screen.findByRole('region', { name: '账号与授权' });
  const market = await screen.findByRole('navigation', { name: '社区市场' });
  expect(account.compareDocumentPosition(market) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  expect(within(market).queryAllByRole('link')).toHaveLength(0);
  linked = true;
  await act(() => client.invalidateQueries({ queryKey: ['linkee-community'] }));
  expect(await within(account).findByText(linkedCommunityAccount.username)).toBeTruthy();
  expect(within(account).getByText('社区身份已核验')).toBeTruthy();
  expect(
    within(market)
      .getAllByRole('link')
      .map((a) => a.getAttribute('href'))
  ).toEqual([
    '/market/skills?view=community',
    '/market/plugins?view=community',
    '/market/agents?view=community'
  ]);
  fireEvent.click(within(market).getByRole('link', { name: /PluginHub/ }));
  await screen.findByText('此分类暂无可用内容');
  expect(screen.queryByRole('button', { name: '向社区投稿' })).toBeNull();
  linked = false;
  await act(() => client.invalidateQueries({ queryKey: ['linkee-community'] }));
  await screen.findByText('请先在插件中心启用灵玑社区。');
  expect(screen.queryByText('此分类暂无可用内容')).toBeNull();
});

it.each([1, 2])(
  'edits %i declared operations in one dialog for the reviewed release',
  async (count) => {
    const { DeclaredPluginAccessPanel } = await import('./DeclaredPluginAccess');
    const capability = {
      kind: 'tool' as const,
      id: 'page.read',
      version: '1.0.0',
      title: 'page.read',
      description: '读取页面。开始时传 action=start。',
      input: {},
      output: {},
      effect: 'none' as const,
      permissions: [{ resourceType: 'session-browser', action: 'read' }]
    };
    const preview = {
      ...capability,
      id: 'page.preview',
      title: '预览页面',
      description: '预览页面',
      permissions: [{ resourceType: 'session-browser', action: 'interact' }]
    };
    const capabilities = count === 1 ? [capability] : [capability, preview];
    const pkg = {
      packageKey: '@example/page',
      packageId: id(51),
      originalVersion: '1.0.0',
      digest: 'sha256:' + 'a'.repeat(64),
      name: '页面',
      components: [],
      declaredCapabilities: capabilities
    };
    const base = '/api/v1/standard-plugins/installations/' + id(52) + '/access';
    vi.mocked(pluginApiGet).mockImplementation(async (_url, options) => ({
      allowed: false,
      choices: [],
      expiresAt: options?.query?.operation === preview.id ? '2026-01-01T00:00:00Z' : null
    }));
    vi.mocked(pluginApiCommand).mockImplementation(
      async (_url, change) => ({ ...(change as object), expiresAt: null }) as never
    );
    render(
      <QueryClientProvider
        client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}
      >
        <DeclaredPluginAccessPanel
          pkg={pkg}
          installationId={id(52)}
          capabilities={capabilities}
          readOnlyOperations={[]}
          title="操作授权"
        />
      </QueryClientProvider>
    );
    fireEvent.click(screen.getByRole('button', { name: /操作授权.*管理权限/ }));
    const panel = await screen.findByRole('dialog');
    const dialog = within(panel);
    if (count > 1) {
      await dialog.findByText(/已到期 · \d{4}/);
      const previewAction = dialog.getByRole('button', { name: /预览页面.*重新授权/ });
      fireEvent.click(previewAction);
      expect(await screen.findByRole('dialog', { name: '预览页面' })).toBe(panel);
      expect(dialog.getByRole('status').textContent).toContain('已到期');
      expect(dialog.getByRole('button', { name: '重新授权' }).hasAttribute('disabled')).toBe(true);
      const deadline = dialog.getByLabelText('到期时间') as HTMLInputElement;
      expect(deadline.value).toBe('');
      fireEvent.change(deadline, { target: { value: '2000-01-01T12:00' } });
      expect(dialog.getByText('到期时间须晚于当前时间。')).toBeTruthy();
      const back = dialog.getByRole('button', { name: '返回权限列表' });
      await waitFor(() => expect(document.activeElement).toBe(back));
      fireEvent.click(back);
      expect(await screen.findByRole('dialog', { name: '操作授权' })).toBe(panel);
      await waitFor(() => expect(document.activeElement).toBe(previewAction));
      fireEvent.click(dialog.getByRole('button', { name: /读取页面.*授权/ }));
    } else {
      expect(dialog.queryByRole('button', { name: '返回权限列表' })).toBeNull();
    }
    expect(await screen.findByRole('dialog', { name: '读取页面' })).toBe(panel);
    expect(screen.getAllByRole('dialog')).toHaveLength(1);
    await dialog.findByText('可读取你在会话里交给 KeeCo 的标签页内容。');
    expect(dialog.queryByText(/action=start/)).toBeNull();
    expect(dialog.getByText('不设期限')).toBeTruthy();
    expect(pluginApiGet).toHaveBeenCalledWith(base, {
      query: { operation: capability.id, digest: pkg.digest }
    });
    expect(pluginApiCommand).not.toHaveBeenCalled();
    const save = await dialog.findByRole('button', { name: '授权' });
    await waitFor(() => expect(save.hasAttribute('disabled')).toBe(false));
    fireEvent.click(save);
    expect(await dialog.findByText('已授权')).toBeTruthy();
    expect(dialog.getByRole('button', { name: '完成' })).toBeTruthy();
    expect(pluginApiCommand).toHaveBeenCalledWith(base, {
      capability: 'page.read',
      digest: pkg.digest,
      choices: [{}],
      allowed: true
    });
    fireEvent.click(screen.getByRole('button', { name: '撤销授权' }));
    await waitFor(() => expect(dialog.getByRole('status').textContent).toContain('待授权'));
    expect(pluginApiCommand).toHaveBeenCalledWith(base, {
      capability: 'page.read',
      digest: pkg.digest,
      choices: [],
      allowed: false
    });
  }
);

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
    {
      id: id(926),
      name: '月结',
      version: 1,
      installable: true,
      latestRelease: {
        id: id(935),
        channel: 'stable',
        createdAt: '2026-01-01',
        releaseNotes: '补充核对步骤'
      }
    }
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
  const listKey = screen.getByLabelText('location').dataset.key;
  expect((await screen.findByRole('link', { name: '月结' })).getAttribute('href')).toBe(
    '/market/workflow?id=' + id(926)
  );
  expect(await screen.findByRole('button', { name: '运行工作流' })).toBeTruthy();
  expect(screen.getByRole('button', { name: '卸载' })).toBeTruthy();
  fireEvent.click(screen.getByRole('button', { name: '月结，查看详情' }));
  expect(await screen.findByRole('heading', { name: '月结' })).toBeTruthy();
  expect(screen.getByRole('button', { name: '运行工作流' })).toBeTruthy();
  expect(screen.getByRole('button', { name: '卸载' })).toBeTruthy();
  // The catalog read returns latestRelease.channel; the detail must name which
  // channel is installed instead of only its date and notes.
  expect(screen.getByText('发布渠道')).toBeTruthy();
  expect(screen.getByText('正式版')).toBeTruthy();
  const update = vi
    .spyOn(workflowInstallationApi, 'update')
    .mockRejectedValue(new Error('unexpected update'));
  fireEvent.click(screen.getByRole('button', { name: '更新' }));
  const confirm = within(await screen.findByRole('dialog'));
  expect(confirm.getByText('补充核对步骤')).toBeTruthy();
  expect(confirm.getByText('发布渠道')).toBeTruthy();
  expect(confirm.getByText('正式版')).toBeTruthy();
  fireEvent.click(confirm.getByRole('button', { name: '取消' }));
  fireEvent.click(screen.getByRole('button', { name: '返回工作流目录' }));
  expect(screen.getByLabelText('location').dataset.key).toBe(listKey);
  expect(
    ((await screen.findByRole('textbox', { name: '搜索工作流' })) as HTMLInputElement).value
  ).toBe('月结');
  expect(update).not.toHaveBeenCalled();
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

it('offers saved voices with their proof, verifies the chosen one and forgets a voice', async () => {
  const pkg = {
    packageId: id(33),
    packageKey: '@keeco/plugins/knowledge-subscription',
    hostKey: 'knowledge-subscription',
    name: '知识订阅',
    summary: '知识订阅助手按你选择的新闻来源和关注点生成简报，并附上原文链接。',
    digest: 'shipped',
    originalVersion: '0.5.0',
    components: []
  };
  const modelId = id(35);
  const speechPath = '/api/v1/knowledge-subscription/speech-prefs';
  let prefs = {
    provider: 'gateway-tts',
    modelId,
    voice: 'Cherry',
    verified: false,
    voices: [
      { voice: 'Cherry', verified: false },
      { voice: 'Nova', verified: true }
    ]
  };
  vi.mocked(pluginApiGet).mockImplementation(async (path) => {
    if (path === '/api/v1/knowledge-subscription/plans')
      return { sources: ['量子位'], plans: [], videoAvailable: true } as never;
    if (path === '/api/v1/knowledge-subscription/speech-defaults')
      return { provider: 'gateway-tts', modelId, voice: '', macSupported: false } as never;
    if (path === '/api/v1/knowledge-subscription/tts-models')
      return {
        models: [{ modelId, name: 'qwen-tts', source: 'Example', upstreamModelId: 'qwen-tts' }]
      } as never;
    if (path.endsWith('/packages')) return { packages: [pkg] } as never;
    if (path === '/api/v1/standard-plugins/installations')
      return [
        {
          installation: {
            id: id(32),
            observedState: 'active',
            controlVersion: 1
          },
          revision: pkg,
          control: { phase: 'idle', acquisitions: [] }
        }
      ] as never;
    if (path.endsWith('/capabilities')) return { import: true, catalog: true } as never;
    if (path === speechPath) return prefs as never;
    return [] as never;
  });
  vi.mocked(pluginApiCommand).mockImplementation(async (path, body) => {
    if (path === speechPath) prefs = { ...prefs, voice: String((body as { voice: string }).voice) };
    if (path === '/api/v1/knowledge-subscription/speech-verify')
      prefs = {
        ...prefs,
        verified: true,
        voices: prefs.voices.map((row) =>
          row.voice === prefs.voice ? { ...row, verified: true } : row
        )
      };
    if (path === '/api/v1/knowledge-subscription/speech-voices/remove')
      prefs = {
        ...prefs,
        voices: prefs.voices.filter((row) => row.voice !== (body as { voice: string }).voice)
      };
    return {} as never;
  });
  mount('/market/plugins?q=知识订阅助手');
  const link = await within(await screen.findByLabelText('插件库')).findByRole('link', {
    name: /KeeCo 内容订阅/
  });
  fireEvent.click(link);
  const narration = await screen.findByRole('region', { name: '视频配音' });
  await within(narration).findByText('未验证，验证通过后才能生成视频');

  // The voice list shows each saved voice with whether it is proven.
  fireEvent.mouseDown(within(narration).getByRole('combobox', { name: '音色' }));
  await waitFor(() => expect(document.querySelectorAll('.knowledge-voice-option')).toHaveLength(2));
  const option = (voice: string) =>
    [...document.querySelectorAll<HTMLElement>('.knowledge-voice-option')].find(
      (node) => node.querySelector('.knowledge-voice-option-name')?.textContent === voice
    )!;
  expect(option('Cherry').dataset.verified).toBe('false');
  expect(option('Nova').dataset.verified).toBe('true');

  // Verifying proves the chosen voice, then the page says it can be used.
  fireEvent.click(within(narration).getByRole('button', { name: '验证配音' }));
  await waitFor(() =>
    expect(pluginApiCommand).toHaveBeenCalledWith('/api/v1/knowledge-subscription/speech-verify', {
      modelId,
      voice: 'Cherry'
    })
  );
  expect(await within(narration).findByText('已验证，可以生成视频')).toBeTruthy();
  const notice = await within(narration).findByText('配音可用，可以生成视频了。');
  // The result can be dismissed.
  fireEvent.click(within(notice.closest('.ant-alert')!).getByRole('button'));
  await waitFor(() => expect(screen.queryByText('配音可用，可以生成视频了。')).toBeNull());

  // Forgetting a voice removes it from the list.
  fireEvent.click(screen.getByRole('button', { name: '删除音色 Nova' }));
  await waitFor(() =>
    expect(pluginApiCommand).toHaveBeenCalledWith(
      '/api/v1/knowledge-subscription/speech-voices/remove',
      { modelId, voice: 'Nova' }
    )
  );
  fireEvent.mouseDown(within(narration).getByRole('combobox', { name: '音色' }));
  await waitFor(() => expect(screen.queryByText('Nova')).toBeNull());
  // The remaining voice is still offered in the list.
  await waitFor(() =>
    expect(
      document.querySelectorAll('.knowledge-voice-option .knowledge-voice-option-name')
    ).toHaveLength(1)
  );
  expect(
    document.querySelector('.knowledge-voice-option .knowledge-voice-option-name')?.textContent
  ).toBe('Cherry');
});

// A model with no voice yet must still take a typed one, and switching models must
// carry the new model's own voice instead of leaving the choice empty.

function mountNarrationWith(
  prefs: Record<string, unknown>,
  voicesByModel: Record<string, { voice: string; verified: boolean; lastUsedAt?: number }[]>,
  models: { modelId: string; name: string }[]
) {
  const pkg = {
    packageId: id(36),
    packageKey: '@keeco/plugins/knowledge-subscription',
    hostKey: 'knowledge-subscription',
    name: '知识订阅',
    summary: '知识订阅助手按你选择的新闻来源和关注点生成简报，并附上原文链接。',
    digest: 'shipped',
    originalVersion: '0.5.0',
    components: []
  };
  const speechPath = '/api/v1/knowledge-subscription/speech-prefs';
  const voicesPath = '/api/v1/knowledge-subscription/speech-voices';
  let current = prefs;
  let clock = 1000;
  // A save moves the current model and voice and marks the chosen voice as the one
  // used last, the way the server does, so a later read sees what was saved.
  vi.mocked(pluginApiCommand).mockImplementation(async (path, body) => {
    if (path !== speechPath) return {} as never;
    const next = body as { modelId: string; voice: string };
    if (next.voice)
      for (const row of voicesByModel[next.modelId] ?? [])
        row.lastUsedAt = row.voice === next.voice ? ++clock : 0;
    current = {
      provider: 'gateway-tts',
      modelId: next.modelId,
      voice: next.voice,
      verified:
        voicesByModel[next.modelId]?.find((row) => row.voice === next.voice)?.verified ?? false,
      voices: voicesByModel[next.modelId] ?? []
    };
    return {} as never;
  });
  vi.mocked(pluginApiGet).mockImplementation(async (path, options) => {
    // The real apiURL refuses a query embedded in the path; the mock holds callers
    // to the same rule so a hand-joined '?key=' cannot pass here and fail live.
    if (path.includes('?')) throw new Error(`embedded query in path: ${path}`);
    const query = (options as { query?: Record<string, unknown> } | undefined)?.query ?? {};
    if (path === '/api/v1/knowledge-subscription/plans')
      return { sources: ['量子位'], plans: [], videoAvailable: true } as never;
    if (path === '/api/v1/knowledge-subscription/speech-defaults')
      return {
        provider: 'gateway-tts',
        modelId: models[0]!.modelId,
        voice: '',
        macSupported: false
      } as never;
    if (path === '/api/v1/knowledge-subscription/tts-models')
      return {
        models: models.map((model) => ({
          ...model,
          source: 'Example',
          upstreamModelId: model.name
        }))
      } as never;
    if (path === voicesPath)
      return {
        modelName: models.find((model) => model.modelId === query.modelId)?.name,
        voices: voicesByModel[String(query.modelId)] ?? [],
        currentVoice: '',
        currentVoiceVerified: false
      } as never;
    if (path.endsWith('/packages')) return { packages: [pkg] } as never;
    if (path === '/api/v1/standard-plugins/installations')
      return [
        {
          installation: { id: id(32), observedState: 'active', controlVersion: 1 },
          revision: pkg,
          control: { phase: 'idle', acquisitions: [] }
        }
      ] as never;
    if (path.endsWith('/capabilities')) return { import: true, catalog: true } as never;
    if (path === speechPath) return current as never;
    return [] as never;
  });
  return speechPath;
}

async function openNarration() {
  mount('/market/plugins?q=知识订阅助手');
  const link = await within(await screen.findByLabelText('插件库')).findByRole('link', {
    name: /KeeCo 内容订阅/
  });
  fireEvent.click(link);
  return screen.findByRole('region', { name: '视频配音' });
}

it('takes a typed voice for a model that has no saved voice yet', async () => {
  const modelId = id(37);
  const speechPath = mountNarrationWith(
    { provider: 'gateway-tts', modelId, voice: '', verified: false, voices: [] },
    {},
    [{ modelId, name: 'qwen-tts' }]
  );
  vi.mocked(pluginApiCommand).mockResolvedValue({} as never);
  const narration = await openNarration();
  // The narration controls stay disabled until the saved preferences have loaded.
  const box = await within(narration).findByRole('combobox', { name: '音色' }, { timeout: 8000 });
  await waitFor(() => expect(box.getAttribute('disabled')).toBeNull());
  // Nothing to offer, so typing is the only way in, and it has to work.
  fireEvent.change(box, { target: { value: 'Brand-new' } });
  fireEvent.keyDown(box, { key: 'Enter' });
  await waitFor(() =>
    expect(pluginApiCommand).toHaveBeenCalledWith(speechPath, {
      provider: 'gateway-tts',
      modelId,
      voice: 'Brand-new'
    })
  );
});

it('carries the new model’s own voice when switching models on the page', async () => {
  const first = id(38);
  const second = id(39);
  const speechPath = mountNarrationWith(
    {
      provider: 'gateway-tts',
      modelId: first,
      voice: 'Cherry',
      verified: false,
      voices: [{ voice: 'Cherry', verified: false }]
    },
    {
      // The voice used last wins, even though it is unproven and a proven one exists.
      [second]: [
        { voice: 'Proven', verified: true, lastUsedAt: 0 },
        { voice: 'Saved-only', verified: false, lastUsedAt: 0 },
        { voice: 'Used-last', verified: false, lastUsedAt: 1700000000 }
      ]
    },
    [
      { modelId: first, name: 'first-model' },
      { modelId: second, name: 'second-model' }
    ]
  );
  vi.mocked(pluginApiCommand).mockResolvedValue({} as never);
  const narration = await openNarration();
  await within(narration).findByRole('combobox', { name: '音色' });
  fireEvent.mouseDown(within(narration).getByRole('combobox', { name: '语音模型' }));
  fireEvent.click(await screen.findByText('second-model · Example'));
  await waitFor(() =>
    expect(pluginApiCommand).toHaveBeenCalledWith(speechPath, {
      provider: 'gateway-tts',
      modelId: second,
      voice: 'Used-last'
    })
  );
});

it('falls back to a proven voice, then any saved one, when none was used last', async () => {
  const first = id(40);
  const second = id(41);
  const third = id(42);
  const speechPath = mountNarrationWith(
    {
      provider: 'gateway-tts',
      modelId: first,
      voice: 'Cherry',
      verified: false,
      voices: [{ voice: 'Cherry', verified: false }]
    },
    {
      // No last-used voice: the proven one is preferred over one merely saved.
      [second]: [
        { voice: 'Saved-only', verified: false, lastUsedAt: 0 },
        { voice: 'Proven', verified: true, lastUsedAt: 0 }
      ],
      // Nothing proven either: the first saved voice is taken.
      [third]: [{ voice: 'Only-one', verified: false, lastUsedAt: 0 }]
    },
    [
      { modelId: first, name: 'first-model' },
      { modelId: second, name: 'second-model' },
      { modelId: third, name: 'third-model' }
    ]
  );
  vi.mocked(pluginApiCommand).mockResolvedValue({} as never);
  const narration = await openNarration();
  await within(narration).findByRole('combobox', { name: '音色' });
  fireEvent.mouseDown(within(narration).getByRole('combobox', { name: '语音模型' }));
  fireEvent.click(await screen.findByText('third-model · Example'));
  await waitFor(() =>
    expect(pluginApiCommand).toHaveBeenCalledWith(speechPath, {
      provider: 'gateway-tts',
      modelId: third,
      voice: 'Only-one'
    })
  );
  fireEvent.mouseDown(within(narration).getByRole('combobox', { name: '语音模型' }));
  fireEvent.click(await screen.findByText('second-model · Example'));
  await waitFor(() =>
    expect(pluginApiCommand).toHaveBeenCalledWith(speechPath, {
      provider: 'gateway-tts',
      modelId: second,
      voice: 'Proven'
    })
  );
});

it('returns to the voice a person had chosen after switching away and back', async () => {
  const first = id(43);
  const second = id(44);
  // Real state, not a stub: each save moves the current model and voice, and marks
  // the chosen voice as the one used last, the way the server does.
  const voicesByModel: Record<string, { voice: string; verified: boolean; lastUsedAt: number }[]> =
    {
      // The person chose "Chosen-later" on the first model earlier, so it carries
      // the time it was last used; "First-saved" was only ever added.
      [first]: [
        { voice: 'First-saved', verified: true, lastUsedAt: 0 },
        { voice: 'Chosen-later', verified: true, lastUsedAt: 900 }
      ],
      [second]: [{ voice: 'On-second', verified: true, lastUsedAt: 0 }]
    };
  const current = {
    provider: 'gateway-tts',
    modelId: first,
    voice: 'Chosen-later',
    verified: true,
    voices: voicesByModel[first]
  };
  mountNarrationWith(current, voicesByModel, [
    { modelId: first, name: 'first-model' },
    { modelId: second, name: 'second-model' }
  ]);
  const narration = await openNarration();
  const box = await within(narration).findByRole('combobox', { name: '音色' });
  await waitFor(() => expect((box as HTMLInputElement).value).toBe('Chosen-later'));

  // Away to the other model, then back.
  fireEvent.mouseDown(within(narration).getByRole('combobox', { name: '语音模型' }));
  fireEvent.click(await screen.findByText('second-model · Example'));
  await waitFor(() => expect((box as HTMLInputElement).value).toBe('On-second'));
  fireEvent.mouseDown(within(narration).getByRole('combobox', { name: '语音模型' }));
  fireEvent.click(await screen.findByText('first-model · Example'));

  // The voice the person had chosen on this model comes back with it.
  await waitFor(() => expect((box as HTMLInputElement).value).toBe('Chosen-later'));
  expect(current).toMatchObject({ modelId: first, voice: 'Chosen-later' });
});
