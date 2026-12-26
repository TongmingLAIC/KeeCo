import { apiCommand as workspaceCommand } from '@keeco/shared/api';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { ConfigProvider } from 'antd';
import { MemoryRouter, Route, Routes, useLocation } from 'react-router-dom';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import {
  apiCommand as pluginApiCommand,
  apiGet as pluginApiGet,
  apiRequest
} from '@keeco/shared/api/client';
import { ApiError } from '@keeco/shared/api/errors';
import CapabilitiesPage from '../CapabilitiesPage';
import type { InstalledSkillEntry } from '@keeco/contracts';
import { downloadPackage, pluginStarterFiles } from './workPackages';
import { agentLifecycleApi } from '@keeco/plugins/authoring/client/api/agentLifecycle';

const id = (n: number) => '01900000-0000-7000-8000-' + String(n).padStart(12, '0');

/** The starter's three files, as a browser reports a picked directory. */
function pluginDirectory() {
  return Object.entries(
    pluginStarterFiles({ packageName: 'my-plugin-7f3a', title: '我的插件' })
  ).map(([path, content]) => {
    const file = new File([content], path);
    Object.defineProperty(file, 'webkitRelativePath', { value: 'project/' + path });
    return file;
  });
}
const auth = vi.hoisted(() => ({
  user: {
    kind: 'local-owner',
    ownerId: 'owner-one',
    accountId: '',
    id: '',
    roles: ['system_admin'],
    unavailableFeatures: [] as string[]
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
  apiCommand: vi.fn(),
  apiRequest: vi.fn()
}));
vi.mock('@keeco/shared/auth', () => ({ useAuth: () => auth }));
vi.mock(
  '../../../../../packages/plugins/src/modules/external-agents/client/capabilities/external.agent.catalog',
  async (original) => ({
    ...(await original<
      typeof import('../../../../../packages/plugins/src/modules/external-agents/client/capabilities/external.agent.catalog')
    >()),
    useExternalAgents: vi.fn(() => ({
      data: { agents: [] },
      loading: false,
      settled: true,
      refresh: async () => {}
    }))
  })
);
vi.mock('@keeco/shared/hooks', () => ({ useSelfModels: () => ({ data: [] }) }));
// What the page asks to publish, read in place of the publish drawer.
const published = vi.hoisted(() => ({ target: null as unknown }));
vi.mock('./CreatorPublish', () => ({
  CreatorPublish: ({ target }: { target: unknown }) => {
    published.target = target;
    return null;
  }
}));
// The package writers stay real; only the save to the user's disk is replaced.
vi.mock('./workPackages', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./workPackages')>()),
  downloadPackage: vi.fn()
}));
vi.mock('@keeco/components/advanced/ProPageContainer', () => ({
  ProPageContainer: ({ children }: { children: React.ReactNode }) => <main>{children}</main>
}));

function Path() {
  const location = useLocation();
  return (
    <>
      <output aria-label="location">{location.pathname + location.search}</output>
      <output aria-label="navigation-state">{JSON.stringify(location.state)}</output>
    </>
  );
}

function mount(path: string) {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false }, mutations: { retry: false } }
  });
  return render(
    <ConfigProvider theme={{ token: { motion: false } }}>
      <QueryClientProvider client={client}>
        <MemoryRouter initialEntries={[path]}>
          <Routes>
            <Route path="/market/agent" element={null} />
            <Route path="/market/*" element={<CapabilitiesPage />} />
            <Route path="/settings/capabilities/*" element={<CapabilitiesPage />} />
            <Route path="/session" element={null} />
          </Routes>
          <Path />
        </MemoryRouter>
      </QueryClientProvider>
    </ConfigProvider>
  );
}

const generatedPlugin = {
  packageId: id(960),
  packageKey: 'ruoyi',
  digest: 'generated',
  originalVersion: '0.10.0',
  name: 'Ruoyi',
  summary: '若依用户管理中按登录名称查询',
  components: [],
  generatedBy: 'Klein',
  origin: 'user'
};
const importedPlugin = {
  packageId: id(961),
  packageKey: 'marketing-kit',
  digest: 'imported',
  originalVersion: '1.0.0',
  name: 'marketing-kit',
  components: [],
  origin: 'user'
};
// A plugin written by hand and saved from the creator center: the host recorded who developed it.
const writtenPlugin = {
  packageId: id(969),
  packageKey: 'team-tools',
  digest: 'written',
  originalVersion: '0.2.0',
  name: '团队工具',
  summary: '整理团队常用的小工具',
  components: [],
  origin: 'user',
  authored: true
};
const connector = {
  packageId: id(962),
  packageKey: 'custom-mcp-' + 'a'.repeat(40),
  digest: 'connector',
  originalVersion: null,
  components: [{ id: 'mcp', kind: 'mcp-server', name: 'custom' }],
  origin: 'user'
};
const importedSkill: InstalledSkillEntry = {
  name: 'design-taste-frontend',
  state: 'installed_disabled',
  skillId: null,
  versions: [],
  source: {
    kind: 'standard',
    installationId: id(965),
    packageId: id(966),
    packageKey: 'local-skill-' + 'b'.repeat(32),
    memberKey: 'design-taste-frontend',
    slug: 'design-taste-frontend',
    publisher: { name: 'Codex · my-tools' },
    framework: 'Codex · my-tools'
  }
};

/** What this host holds: two developed things per kind at most, and several the user only imported. */
function developedWorks(connections = { enterprise: true, community: true }) {
  auth.user.id = id(950);
  const fallback = vi.mocked(pluginApiGet).getMockImplementation()!;
  vi.mocked(pluginApiGet).mockImplementation((path, options) => {
    if (path === '/api/v1/agents')
      return Promise.resolve([
        {
          id: id(951),
          name: '周报助手',
          description: '整理本周进展',
          version: 2,
          createdBy: auth.user.id,
          releaseStatus: 'stable'
        },
        {
          id: id(952),
          name: '别人的智能体',
          version: 1,
          createdBy: id(999),
          releaseStatus: 'not_released'
        }
      ]) as never;
    if (path === '/api/self/v1/skill')
      return Promise.resolve({
        data: [
          {
            id: id(953),
            name: '周报写作',
            description: '按项目整理本周进展',
            key: 'creator.weekly',
            origin: 'unrecorded',
            createdByCurrentUser: true,
            latestRevisionNumber: 3,
            latestRevisionId: id(954),
            latestRevisionStatus: 'ready',
            latestRevisionRevoked: false,
            status: 'active'
          },
          {
            id: id(955),
            name: '别人写的技能',
            key: 'creator.other',
            origin: 'authored',
            createdByCurrentUser: false,
            latestRevisionNumber: 1,
            latestRevisionId: id(956),
            latestRevisionStatus: 'ready',
            latestRevisionRevoked: false,
            status: 'active'
          }
        ]
      }) as never;
    if (path === '/api/v1/skill/installed')
      return Promise.resolve({ data: [importedSkill], unavailable: [] } as never);
    if (path.endsWith('/packages'))
      return Promise.resolve({
        // The catalog returns a package's latest revision before its older revisions.
        packages: [
          generatedPlugin,
          { ...generatedPlugin, packageId: id(968), digest: 'second', originalVersion: '0.9.0' },
          { ...generatedPlugin, packageId: id(967), digest: 'first', originalVersion: '0.1.0' },
          importedPlugin,
          writtenPlugin,
          connector
        ],
        connections
      } as never);
    if (path === '/api/v1/standard-plugins/installations')
      return Promise.resolve([
        {
          installation: { id: id(963), observedState: 'active' },
          revision: connector,
          standaloneMcp: true
        },
        { installation: { id: id(964), observedState: 'active' }, revision: importedPlugin }
      ]) as never;
    return fallback(path, options);
  });
}

async function openCreatorCenter(path = '/market/creator') {
  mount(path);
  await screen.findByRole('heading', { name: '创作者中心' });
}

function works() {
  return within(screen.getByLabelText('我的作品', { selector: '[aria-label="我的作品"]' }));
}

beforeEach(() => {
  published.target = null;
  auth.user.kind = 'local-owner';
  auth.user.accountId = '';
  auth.user.ownerId = 'owner-one';
  auth.user.id = '';
  auth.user.unavailableFeatures = [];
  auth.status = 'authenticated';
  vi.mocked(pluginApiGet).mockImplementation(async (path) => {
    if (path === '/api/v1/agents') return [] as never;
    if (path === '/api/self/v1/skill') return { data: [] } as never;
    if (path === '/api/v1/skill/installed') return { data: [], unavailable: [] } as never;
    if (path.endsWith('/packages'))
      return { packages: [], connections: { enterprise: false, community: false } } as never;
    if (path === '/api/v1/standard-plugins/installations') return [] as never;
    if (path === '/api/v1/standard-plugins/updates') return { packageKeys: [] } as never;
    if (path === '/api/self/v1/creator-reviews')
      return { targets: [], reviews: [], nextCursor: null, desktop: true } as never;
    if (path === '/api/v1/standard-plugins/capabilities')
      return { import: true, catalog: true } as never;
    throw new Error(`Unexpected plugin request: ${path}`);
  });
});
afterEach(() => {
  cleanup();
  vi.resetAllMocks();
});

it('sits last in the capabilities sidebar and lists only what the user developed', async () => {
  developedWorks();
  await openCreatorCenter();
  const sidebar = within(screen.getByRole('navigation', { name: '能力分类' }));
  expect(sidebar.getByRole('link', { name: '创作者中心' }).getAttribute('href')).toBe(
    '/market/creator'
  );
  expect(sidebar.getAllByRole('link').map((link) => link.textContent)).toEqual([
    '智能体',
    '工作流',
    '插件',
    '技能',
    'MCP',
    '模型服务',
    '创作者中心'
  ]);

  // Rows appear once every source has answered.
  const agent = await screen.findByRole('link', { name: '周报助手' });
  const list = works();
  expect(within(agent).getByText('智能体')).toBeTruthy();
  expect(within(agent).getByText('已发布')).toBeTruthy();

  const skill = list.getByText('周报写作').closest<HTMLElement>('.keeco-list-row')!;
  expect(within(skill).getByText('技能')).toBeTruthy();
  expect(within(skill).getByText('版本 3')).toBeTruthy();
  expect(
    within(skill)
      .getAllByRole('button')
      .map((button) => button.textContent)
  ).toEqual(['转为项目', '导出', '发布']);

  // Every stored release of a plugin is one work, shown at its highest version.
  const plugin = list.getByRole('link', { name: 'Ruoyi' });
  expect(
    within(plugin)
      .getByText('插件')
      .closest('.creator-work-heading')
      ?.contains(within(plugin).getByText('Ruoyi'))
  ).toBe(true);
  expect(within(plugin).getByText('版本 0.10.0')).toBeTruthy();
  // What was written by hand is a work by the host's record, not by anything the package says.
  const written = list.getByRole('link', { name: '团队工具' });
  expect(within(written).getByText('插件')).toBeTruthy();
  expect(within(written).getByText('版本 0.2.0')).toBeTruthy();

  // Imported things belong to the "仅用户" source of their directory, not to the creator.
  for (const imported of [
    '别人的智能体',
    '别人写的技能',
    'marketing-kit',
    'design-taste-frontend',
    'custom-mcp'
  ])
    expect(screen.queryByText(imported)).toBeNull();
  expect(screen.getAllByText(/智能体|技能|插件/, { selector: '.global-tag-label' })).toHaveLength(
    4
  );

  // An agent opens in its editor, a plugin in its directory detail.
  expect(
    within(agent)
      .getAllByRole('button')
      .map((button) => button.textContent)
  ).toEqual(['导出', '发布']);
  fireEvent.keyDown(agent, { key: 'Enter' });
  await waitFor(() =>
    expect(screen.getByLabelText('location').textContent).toBe('/market/agent?id=' + id(951))
  );
  // The editor is told where it came from, so its back arrow returns here as it was left.
  expect(JSON.parse(screen.getByLabelText('navigation-state').textContent ?? 'null')).toEqual({
    marketReturnTo: { pathname: '/market/creator', search: '', state: null }
  });
  cleanup();
  await openCreatorCenter();
  fireEvent.click(await screen.findByRole('link', { name: 'Ruoyi' }));
  await waitFor(() =>
    expect(screen.getByLabelText('location').textContent).toBe('/market/plugins?plugin=ruoyi')
  );
});

it('narrows the works by kind and by search, and says so when nothing matches', async () => {
  developedWorks();
  await openCreatorCenter();
  await screen.findByRole('link', { name: 'Ruoyi' });
  const kinds = screen.getByRole('group', { name: '作品类型' });
  fireEvent.click(within(kinds).getByRole('button', { name: '技能' }));
  expect(screen.getByLabelText('location').textContent).toBe('/market/creator?type=skills');
  expect(works().getByText('周报写作')).toBeTruthy();
  expect(screen.queryByText('周报助手')).toBeNull();
  expect(screen.queryByText('Ruoyi')).toBeNull();

  fireEvent.change(screen.getByRole('textbox', { name: '搜索作品' }), {
    target: { value: '不存在的作品' }
  });
  expect(await screen.findByText('没有匹配的结果')).toBeTruthy();
  fireEvent.click(screen.getByRole('button', { name: '清除筛选' }));
  // Only the search is cleared; the kind stays selected and its work is back.
  expect(screen.getByLabelText('location').textContent).toBe('/market/creator?type=skills');
  expect(
    await screen.findByText('周报写作', { selector: '.creator-work-body strong' })
  ).toBeTruthy();
  expect(screen.queryByRole('dialog')).toBeNull();
});

it('names a kind that has nothing yet and offers the create action, not a failed search', async () => {
  await openCreatorCenter('/market/creator?type=skills');
  expect(await screen.findByText('还没有技能作品')).toBeTruthy();
  expect(screen.queryByText('没有匹配的结果')).toBeNull();
  expect(screen.queryByRole('button', { name: '清除筛选' })).toBeNull();
  // One in the header, one as the empty state's only next step.
  expect(screen.getAllByRole('button', { name: /新建/ })).toHaveLength(2);
});

it('starts each kind from the create menu, and never offers an import', async () => {
  auth.user.kind = 'account';
  auth.user.accountId = id(903);
  developedWorks();
  await openCreatorCenter();
  fireEvent.click(screen.getByRole('button', { name: /新建/ }));
  const menu = within(await screen.findByRole('menu'));
  const items = await menu.findAllByRole('menuitem');
  expect(items.map((item) => item.textContent)).toEqual([
    '智能体手工创建',
    '技能手工创建',
    '插件手工编写',
    '从会话开始使用 KeeCo 创建'
  ]);
  expect(menu.queryByText(/导入/)).toBeNull();

  fireEvent.click(menu.getAllByText('手工创建')[0]!);
  await waitFor(() => expect(screen.getByLabelText('location').textContent).toBe('/market/agent'));
  expect(JSON.parse(screen.getByLabelText('navigation-state').textContent ?? 'null')).toEqual({
    marketReturnTo: { pathname: '/market/creator', search: '', state: null }
  });

  cleanup();
  await openCreatorCenter();
  fireEvent.click(screen.getByRole('button', { name: /新建/ }));
  const again = within(await screen.findByRole('menu'));
  fireEvent.click(again.getByRole('menuitem', { name: '从会话开始' }));
  fireEvent.click(again.getByRole('menuitem', { name: '技能' }));
  const prompt = await screen.findByRole('textbox', { name: '会话输入' });
  expect((prompt as HTMLTextAreaElement).value).toBe('/skill-creator ');
  fireEvent.change(prompt, { target: { value: '/skill-creator 从会议记录中提取结论和待办。' } });
  fireEvent.click(screen.getByRole('button', { name: '进入会话' }));
  await waitFor(() =>
    expect(
      JSON.parse(screen.getByLabelText('navigation-state').textContent ?? 'null')
    ).toMatchObject({
      launchPrompt: '/skill-creator 从会议记录中提取结论和待办。'
    })
  );
});

it('brings a new agent back to the creator center with the filter that was set', async () => {
  await openCreatorCenter('/market/creator?type=skills');
  fireEvent.click(screen.getByRole('button', { name: /新建/ }));
  fireEvent.click(within(await screen.findByRole('menu')).getAllByText('手工创建')[0]!);
  await waitFor(() => expect(screen.getByLabelText('location').textContent).toBe('/market/agent'));
  expect(JSON.parse(screen.getByLabelText('navigation-state').textContent ?? 'null')).toEqual({
    marketReturnTo: { pathname: '/market/creator', search: '?type=skills', state: null }
  });
});

it('offers the enabled community from the publish menu on each kind of work', async () => {
  developedWorks();
  await openCreatorCenter();
  const agent = await screen.findByRole('link', { name: '周报助手' });
  fireEvent.click(within(agent).getByRole('button', { name: '发布' }));
  fireEvent.click(await screen.findByRole('menuitem', { name: '灵玑社区' }));
  expect(published.target).toMatchObject({ kind: 'agents', sourceId: id(951) });
  expect(screen.getByLabelText('location').textContent).toBe('/market/creator');

  cleanup();
  await openCreatorCenter();
  const skill = (await screen.findByText('周报写作')).closest<HTMLElement>('.keeco-list-row')!;
  fireEvent.click(within(skill).getByRole('button', { name: '发布' }));
  fireEvent.click(await screen.findByRole('menuitem', { name: '灵玑社区' }));
  expect(published.target).toEqual({ kind: 'skills', skillId: id(953) });

  published.target = null;
  const plugin = works().getByRole('link', { name: 'Ruoyi' });
  expect(
    within(plugin)
      .getAllByRole('button')
      .map((button) => button.textContent)
  ).toEqual(['转为项目', '发布']);
  fireEvent.click(within(plugin).getByRole('button', { name: '发布' }));
  fireEvent.click(await screen.findByRole('menuitem', { name: '灵玑社区' }));
  expect(published.target).toEqual({
    kind: 'plugins',
    name: 'Ruoyi',
    key: 'ruoyi',
    version: '0.10.0',
    summary: '若依用户管理中按登录名称查询'
  });
});

it('opens the selected enterprise directly and shows its returned version with a status badge', async () => {
  developedWorks();
  const called = vi.mocked(pluginApiGet).getMockImplementation()!;
  const enterprise = { id: 'link-a/' + id(980), name: '企业甲' };
  const other = { id: 'link-b/' + id(981), name: '企业乙' };
  const returned = {
    id: id(982),
    tenantId: enterprise.id,
    tenantName: enterprise.name,
    kind: 'plugin',
    workId: writtenPlugin.packageKey,
    decision: 'returned',
    delivery: null,
    sourceVersion: '2',
    reason: '请补充插件说明',
    submittedAt: '2026-11-27T00:00:00Z',
    reviewedAt: '2026-11-28T00:00:00Z'
  };
  vi.mocked(pluginApiGet).mockImplementation((path, options) =>
    path === '/api/self/v1/creator-reviews'
      ? Promise.resolve({
          desktop: true,
          targets: [enterprise, other],
          reviews: [returned],
          nextCursor: null
        } as never)
      : called(path, options)
  );
  vi.mocked(apiRequest).mockResolvedValue(returned);
  await openCreatorCenter();
  const plugin = await screen.findByRole('link', { name: '团队工具' });
  expect(
    (await within(plugin).findByText('企业甲 · 已退回修改')).closest('.creator-review-badge')
  ).toBeTruthy();
  fireEvent.click(within(plugin).getByRole('button', { name: '发布' }));
  const popup = within(await screen.findByRole('menu'));
  expect(popup.getAllByRole('menuitem').map((item) => item.getAttribute('aria-label'))).toEqual([
    '灵玑社区',
    '企业甲',
    '企业乙'
  ]);
  fireEvent.click(popup.getByRole('menuitem', { name: '企业甲' }));
  const panel = within(await screen.findByRole('dialog'));
  expect(await panel.findByText('请补充插件说明')).toBeTruthy();
  // The reviewer's decision date is part of the record; the console shows it too.
  expect(panel.getByText(/审核于/)).toBeTruthy();
  expect(panel.getByText('已退回修改').closest('.creator-review-badge')).toBeTruthy();
  expect(panel.queryByRole('combobox')).toBeNull();
  expect(panel.queryByText(other.name)).toBeNull();
  fireEvent.click(panel.getByRole('button', { name: '提交更新审核' }));
  await waitFor(() =>
    expect(apiRequest).toHaveBeenCalledWith('/api/self/v1/creator-reviews', {
      body: { tenantId: enterprise.id, kind: 'plugin', sourceId: writtenPlugin.packageId },
      inheritTenantScope: false
    })
  );
});

it('hides publication when the desktop connection plugins are disabled', async () => {
  developedWorks({ enterprise: false, community: false });
  const called = vi.mocked(pluginApiGet).getMockImplementation()!;
  vi.mocked(pluginApiGet).mockImplementation((path, options) =>
    path === '/api/self/v1/creator-reviews'
      ? Promise.resolve({
          desktop: true,
          targets: [{ id: id(980), name: '已连接的企业' }],
          reviews: [],
          nextCursor: null
        } as never)
      : called(path, options)
  );
  await openCreatorCenter();
  const authored = await screen.findByRole('link', { name: '团队工具' });
  expect(within(authored).queryByRole('button', { name: '发布' })).toBeNull();
  expect(screen.queryByRole('dialog')).toBeNull();
});

it('offers a connection settings action when a listed enterprise becomes unavailable', async () => {
  developedWorks({ enterprise: true, community: false });
  const called = vi.mocked(pluginApiGet).getMockImplementation()!;
  vi.mocked(pluginApiGet).mockImplementation((path, options) =>
    path === '/api/self/v1/creator-reviews'
      ? Promise.resolve({
          desktop: true,
          targets: options?.query?.workId ? [] : [{ id: id(980), name: '企业甲' }],
          reviews: [],
          nextCursor: null
        } as never)
      : called(path, options)
  );
  await openCreatorCenter();
  const plugin = await screen.findByRole('link', { name: '团队工具' });
  fireEvent.click(within(plugin).getByRole('button', { name: '发布' }));
  fireEvent.click(await screen.findByRole('menuitem', { name: '企业甲' }));
  const panel = within(await screen.findByRole('dialog'));
  const notice = (await panel.findByText('企业连接暂不可用')).closest<HTMLElement>(
    '[role="status"]'
  )!;
  expect(notice.querySelector('svg')).toBeTruthy();
  expect(panel.queryByRole('button', { name: '提交企业审核' })).toBeNull();
  fireEvent.click(within(notice).getByRole('button', { name: '管理企业连接' }));
  expect(screen.getByLabelText('location').textContent).toBe(
    '/market/plugins?plugin=%40keeco%2Fplugins%2Fstarmap&connections=enterprise'
  );
});

it('opens a plugin written by hand on the directory picker and its starter', async () => {
  auth.user.kind = 'account';
  auth.user.accountId = id(903);
  await openCreatorCenter();
  fireEvent.click(screen.getByRole('button', { name: /新建/ }));
  const menu = within(await screen.findByRole('menu'));
  fireEvent.click(menu.getByText('手工编写'));
  const editor = within(await screen.findByRole('dialog'));
  await editor.findByText('新建插件');
  expect((editor.getByLabelText('插件目录') as HTMLInputElement).disabled).toBe(false);
  expect(
    editor.getByRole('button', { name: '选择插件目录' }).classList.contains('ant-btn-variant-solid')
  ).toBe(true);
  expect(
    editor.getByRole('button', { name: '下载' }).classList.contains('ant-btn-variant-outlined')
  ).toBe(true);
  expect(
    editor.getByRole('button', { name: '取消' }).classList.contains('ant-btn-variant-text')
  ).toBe(true);
  expect(editor.getByText('起始模板')).toBeTruthy();
  expect(screen.queryByRole('menu')).toBeNull();
});

it('lists a plugin once it is saved, and says when the import went through but the install did not', async () => {
  auth.user.kind = 'account';
  auth.user.accountId = id(903);
  await openCreatorCenter();
  fireEvent.click(screen.getByRole('button', { name: /新建/ }));
  fireEvent.click(within(await screen.findByRole('menu')).getByText('手工编写'));
  const editor = within(await screen.findByRole('dialog'));
  const input = editor.getByLabelText('插件目录') as HTMLInputElement;
  await waitFor(() => expect(input.disabled).toBe(false));
  vi.mocked(pluginApiCommand)
    .mockResolvedValueOnce({
      revision: { packageId: 'package-one', packageKey: 'my-plugin-7f3a' }
    } as never)
    .mockRejectedValueOnce(new ApiError(403, 'unauthorized'));
  // The directory answers the next read of the works with the saved plugin.
  const fallback = vi.mocked(pluginApiGet).getMockImplementation()!;
  vi.mocked(pluginApiGet).mockImplementation((path, options) =>
    path.endsWith('/packages')
      ? Promise.resolve({
          packages: [writtenPlugin],
          connections: { enterprise: false, community: false }
        } as never)
      : fallback(path, options)
  );
  fireEvent.change(input, {
    target: { files: pluginDirectory() }
  });
  const save = await editor.findByRole('button', { name: /保\s*存/ }, { timeout: 5000 });
  await waitFor(() => expect((save as HTMLButtonElement).disabled).toBe(false));
  fireEvent.click(save);
  // The works are read again, so the saved plugin is among them.
  expect(await screen.findByRole('link', { name: '团队工具' })).toBeTruthy();
  expect(screen.queryByRole('dialog')).toBeNull();
  expect((await screen.findByRole('alert')).textContent).toBe('插件已导入。当前账号没有安装权限。');
  expect(vi.mocked(pluginApiCommand).mock.calls[1]![0]).toBe(
    '/api/v1/standard-plugins/installations'
  );
});

it('offers the create action where there is nothing yet', async () => {
  await openCreatorCenter();
  expect(await screen.findByText('还没有作品')).toBeTruthy();
  // One in the header, one as the empty state's only next step.
  expect(screen.getAllByRole('button', { name: /新建/ })).toHaveLength(2);
});

it('drops creation entries the host cannot provide and has no management view', async () => {
  auth.user.unavailableFeatures = ['agentCatalog', 'sessionAuthoring'];
  await openCreatorCenter('/settings/capabilities/creator');
  await waitFor(() =>
    expect(screen.getByLabelText('location').textContent).toBe('/market/creator')
  );
  expect(await screen.findByText('还没有作品')).toBeTruthy();
  expect(screen.queryByRole('button', { name: '智能体' })).toBeNull();
  fireEvent.click(screen.getAllByRole('button', { name: /新建/ })[0]!);
  const menu = within(await screen.findByRole('menu'));
  expect((await menu.findAllByRole('menuitem')).map((item) => item.textContent)).toEqual([
    '能力项目在项目文件夹里开发和调试工具、技能'
  ]);
  fireEvent.click(menu.getByText('能力项目'));
  expect(await screen.findByLabelText('项目标识')).toBeTruthy();
  expect(screen.queryByLabelText('希望它做什么？')).toBeNull();
});

it('opens a working project from a description and retries initialization in the same folder', async () => {
  const create = vi
    .mocked(workspaceCommand)
    .mockResolvedValueOnce({ workspace: { folderName: 'my-tool' } })
    .mockResolvedValueOnce({ project: { id: id(947) } })
    .mockRejectedValueOnce(new Error('setup failed'))
    .mockResolvedValueOnce({ ok: true });
  await openCreatorCenter();
  fireEvent.click(screen.getAllByRole('button', { name: /新建/ })[0]!);
  fireEvent.click(await screen.findByText('能力项目'));
  const name = ((await screen.findByLabelText('项目标识')) as HTMLInputElement).value;
  expect(name).toMatch(/^my-tool-[a-f0-9]+$/);
  fireEvent.change(screen.getByLabelText('希望它做什么？'), { target: { value: '查询天气' } });
  fireEvent.click(screen.getByRole('button', { name: '创建并打开' }));
  fireEvent.click(await screen.findByRole('button', { name: '重试初始化' }));
  await waitFor(() =>
    expect(screen.getByLabelText('location').textContent).toBe(
      '/session?project=' + id(947) + '&capability=1'
    )
  );
  expect(screen.getByLabelText('navigation-state').textContent).toContain('查询天气');
  expect(create.mock.calls.map((call) => call[0])).toEqual([
    '/api/v1/projects/workspace/resolve',
    '/api/v1/projects/workspace/create',
    ...Array(2).fill('/api/v1/projects/' + id(947) + '/capability/init')
  ]);
  expect(create.mock.calls[3]?.[1]).toEqual({ name, description: '查询天气' });
});

it.each([
  ['团队工具', { kind: 'plugin', id: id(969) }],
  ['周报写作', { kind: 'skill', id: id(953), revisionId: id(954) }]
] as const)('copies %s into a new project using the chosen version', async (title, source) => {
  developedWorks();
  const create = vi
    .mocked(workspaceCommand)
    .mockResolvedValueOnce({ workspace: { folderName: 'tool' } })
    .mockResolvedValueOnce({ project: { id: id(947) } })
    .mockResolvedValueOnce({ ok: true });
  await openCreatorCenter();
  const item = await screen.findByRole('link', { name: title });
  fireEvent.click(within(item).getByRole('button', { name: '转为项目' }));
  const dialog = within(await screen.findByRole('dialog', { name: '转为项目' }));
  expect(dialog.queryByLabelText('希望它做什么？')).toBeNull();
  fireEvent.click(dialog.getByRole('button', { name: '创建并打开' }));
  await waitFor(() =>
    expect(create).toHaveBeenCalledWith(
      '/api/v1/projects/' + id(947) + '/capability/init',
      expect.objectContaining({ source })
    )
  );
  await waitFor(() =>
    expect(screen.getByLabelText('location').textContent).toBe(
      '/session?project=' + id(947) + '&capability=1'
    )
  );
});

const authoredSkill = {
  id: id(953),
  name: '周报写作',
  description: '按项目整理本周进展',
  key: 'authored.5f2f9f5c9a2b4d6e',
  // The server records who made a skill created through the creator center.
  origin: 'authored',
  createdByCurrentUser: true,
  latestRevisionNumber: 3,
  latestRevisionId: id(954),
  latestRevisionStatus: 'ready',
  latestRevisionRevoked: false,
  status: 'active'
};

const dialog = () => within(screen.getByRole('dialog'));
const save = () => dialog().getByRole('button', { name: /保\s*存/ });

it('edits a skill the user made and publishes the change as its next revision', async () => {
  developedWorks();
  const fallback = vi.mocked(pluginApiGet).getMockImplementation()!;
  vi.mocked(pluginApiGet).mockImplementation((path, options) =>
    path === '/api/self/v1/skill/revisions/detail'
      ? Promise.resolve({
          id: id(954),
          skillId: id(953),
          revisionNumber: 3,
          manifest: { instructionTemplate: '按项目列出进展。' }
        } as never)
      : fallback(path, options)
  );
  vi.mocked(pluginApiCommand).mockResolvedValue({
    id: id(957),
    skillId: id(953),
    revisionNumber: 4
  });
  await openCreatorCenter();
  const skill = (await screen.findByText('周报写作')).closest<HTMLElement>('.keeco-list-row')!;
  fireEvent.click(skill);
  expect(await dialog().findByText('编辑技能')).toBeTruthy();
  const entry = dialog().getByRole('textbox', { name: '指令' }) as HTMLTextAreaElement;
  await waitFor(() => expect(entry.value).toBe('按项目列出进展。'));
  expect((dialog().getByRole('textbox', { name: '名称' }) as HTMLInputElement).value).toBe(
    '周报写作'
  );
  // An opened skill has nothing to save until something changes.
  expect((save() as HTMLButtonElement).disabled).toBe(true);

  fireEvent.change(entry, { target: { value: '按项目分组列出完成、进行中和下周计划。' } });
  expect((save() as HTMLButtonElement).disabled).toBe(false);
  // The source view is the package a save writes.
  fireEvent.click(dialog().getByRole('tab', { name: 'keeco.yaml' }));
  expect(dialog().getByRole('heading', { name: 'keeco.yaml' })).toBeTruthy();
  expect(dialog().getAllByText(/kind: Skill/)).toHaveLength(1);
  expect(dialog().getAllByText(/version: 4\.0\.0/)).toHaveLength(2);
  expect(
    dialog().getByText(/按项目分组列出完成、进行中和下周计划。/, { selector: 'pre' })
  ).toBeTruthy();

  fireEvent.click(save());
  await waitFor(() =>
    expect(pluginApiCommand).toHaveBeenCalledWith('/api/v1/skill/personal/revisions', {
      skillId: id(953),
      expectedLatestRevisionId: id(954),
      name: '周报写作',
      description: '按项目整理本周进展',
      instruction: '按项目分组列出完成、进行中和下周计划。'
    })
  );
  await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
});

it('keeps the editor open and explains when the skill changed elsewhere', async () => {
  developedWorks();
  const fallback = vi.mocked(pluginApiGet).getMockImplementation()!;
  vi.mocked(pluginApiGet).mockImplementation((path, options) =>
    path === '/api/self/v1/skill/revisions/detail'
      ? Promise.resolve({
          id: id(954),
          manifest: { instructionTemplate: '按项目列出进展。' }
        } as never)
      : fallback(path, options)
  );
  vi.mocked(pluginApiCommand).mockRejectedValue(new ApiError(409, 'This skill changed.'));
  await openCreatorCenter();
  const skill = (await screen.findByText('周报写作')).closest<HTMLElement>('.keeco-list-row')!;
  fireEvent.click(skill);
  const entry = dialog().getByRole('textbox', { name: '指令' }) as HTMLTextAreaElement;
  await waitFor(() => expect(entry.value).toBe('按项目列出进展。'));
  fireEvent.change(entry, { target: { value: '我的修改' } });
  fireEvent.click(save());
  expect(await screen.findByText('这个技能在别处更新过，请重新打开再编辑。')).toBeTruthy();
  expect(screen.getByRole('dialog')).toBeTruthy();
});

it('creates a skill by hand, which then shows among the works', async () => {
  auth.user.kind = 'account';
  auth.user.accountId = id(903);
  let created = false;
  const fallback = vi.mocked(pluginApiGet).getMockImplementation()!;
  vi.mocked(pluginApiGet).mockImplementation((path, options) =>
    path === '/api/self/v1/skill'
      ? Promise.resolve({ data: created ? [authoredSkill] : [] } as never)
      : fallback(path, options)
  );
  vi.mocked(pluginApiCommand).mockImplementation(async () => {
    created = true;
    return { id: id(953), latestRevisionId: id(954), latestRevisionNumber: 1 };
  });
  await openCreatorCenter();
  fireEvent.click(screen.getAllByRole('button', { name: /新建/ })[0]!);
  const menu = within(await screen.findByRole('menu'));
  fireEvent.click(menu.getAllByText('手工创建')[1]!);
  expect(await dialog().findByText('新建技能')).toBeTruthy();
  expect((save() as HTMLButtonElement).disabled).toBe(true);
  fireEvent.change(dialog().getByRole('textbox', { name: '名称' }), {
    target: { value: '周报写作' }
  });
  fireEvent.change(dialog().getByRole('textbox', { name: '描述' }), {
    target: { value: '按项目整理本周进展' }
  });
  fireEvent.change(dialog().getByRole('textbox', { name: '指令' }), {
    target: { value: '按项目列出进展。' }
  });
  fireEvent.click(save());
  await waitFor(() =>
    expect(pluginApiCommand).toHaveBeenCalledWith('/api/v1/skill/personal', {
      name: '周报写作',
      description: '按项目整理本周进展',
      instruction: '按项目列出进展。'
    })
  );
  expect(
    await screen.findByText('周报写作', { selector: '.creator-work-body strong' })
  ).toBeTruthy();
  expect(screen.queryByRole('dialog')).toBeNull();
});

it('saves a skill and an agent as keeco.yaml packages holding their current content', async () => {
  developedWorks();
  const fallback = vi.mocked(pluginApiGet).getMockImplementation()!;
  vi.mocked(pluginApiGet).mockImplementation((path, options) =>
    path === '/api/self/v1/skill/revisions/detail'
      ? Promise.resolve({
          id: id(954),
          manifest: { instructionTemplate: '按项目列出进展。' }
        } as never)
      : fallback(path, options)
  );
  vi.spyOn(agentLifecycleApi, 'getDraft').mockResolvedValue({
    spec: { kind: 'Agent' },
    version: 2
  } as never);
  await openCreatorCenter();
  const skill = (await screen.findByText('周报写作')).closest<HTMLElement>('.keeco-list-row')!;
  fireEvent.click(within(skill).getByRole('button', { name: '导出' }));
  fireEvent.click(
    within(await screen.findByRole('dialog', { name: '导出作品' })).getByRole('button', {
      name: '导出'
    })
  );
  await waitFor(() =>
    expect(downloadPackage).toHaveBeenCalledWith(
      '周报写作',
      expect.objectContaining({
        'keeco.yaml': expect.stringContaining('kind: Skill'),
        'SKILL.md': expect.stringContaining('按项目列出进展。')
      })
    )
  );
  const agent = screen.getByRole('link', { name: '周报助手' });
  fireEvent.click(within(agent).getByRole('button', { name: '导出' }));
  fireEvent.click(
    within(await screen.findByRole('dialog', { name: '导出作品' })).getByRole('button', {
      name: '导出'
    })
  );
  await waitFor(() =>
    expect(downloadPackage).toHaveBeenCalledWith(
      '周报助手',
      expect.objectContaining({
        'keeco.yaml': expect.stringContaining('path: agent.json'),
        'agent.json': expect.stringContaining('"kind": "Agent"')
      })
    )
  );
  expect(screen.queryByText('导出失败')).toBeNull();
});

it('lists file-backed skill attachments without offering an unsupported save', async () => {
  developedWorks();
  const fallback = vi.mocked(pluginApiGet).getMockImplementation()!;
  vi.mocked(pluginApiGet).mockImplementation(async (path, options) =>
    path === '/api/self/v1/skill/revisions/detail'
      ? ({
          id: id(954),
          manifest: {
            entry: 'SKILL.md',
            assets: [{ path: 'SKILL.md' }, { path: 'references/guide.md' }]
          }
        } as never)
      : fallback(path, options)
  );
  await openCreatorCenter();
  fireEvent.click(await screen.findByText('周报写作'));
  expect(await dialog().findByText('references/guide.md')).toBeTruthy();
  expect(dialog().getAllByText('SKILL.md')).toHaveLength(1);
  expect(dialog().queryByRole('button', { name: '保存' })).toBeNull();
});

it('exports the file-backed skill entry and attachments from the selected revision', async () => {
  developedWorks();
  const entry =
    '---\nname: weekly-notes\ndescription: Weekly notes\n---\nUse references/guide.md.\n';
  const guide = '# Guide\n\nKeep this text.\n';
  const assets = { 'sha256:entry': entry, 'sha256:guide': guide };
  const fallback = vi.mocked(pluginApiGet).getMockImplementation()!;
  vi.mocked(pluginApiGet).mockImplementation(async (path, options) => {
    if (path === '/api/self/v1/skill/revisions/detail')
      return {
        id: id(954),
        manifest: {
          entry: 'SKILL.md',
          assets: [
            { path: 'SKILL.md', contentDigest: 'sha256:entry' },
            { path: 'references/guide.md', contentDigest: 'sha256:guide' }
          ]
        }
      } as never;
    if (path === '/api/self/v1/skill/assets/detail')
      return { content: assets[options?.query?.digest as keyof typeof assets] } as never;
    return fallback(path, options);
  });

  await openCreatorCenter();
  const skill = (await screen.findByText('周报写作')).closest<HTMLElement>('.keeco-list-row')!;
  fireEvent.click(within(skill).getByRole('button', { name: '导出' }));
  fireEvent.click(
    within(await screen.findByRole('dialog', { name: '导出作品' })).getByRole('button', {
      name: '导出'
    })
  );
  await waitFor(() =>
    expect(downloadPackage).toHaveBeenCalledWith('周报写作', {
      'keeco.yaml': expect.stringContaining('sourceName: weekly-notes'),
      'SKILL.md': entry,
      'references/guide.md': guide
    })
  );
  for (const digest of Object.keys(assets)) {
    expect(pluginApiGet).toHaveBeenCalledWith('/api/self/v1/skill/assets/detail', {
      query: { revisionId: id(954), digest, format: 'content' }
    });
  }
});

it('reports a failed export where it was asked for', async () => {
  developedWorks();
  await openCreatorCenter();
  const agent = await screen.findByRole('link', { name: '周报助手' });
  vi.spyOn(agentLifecycleApi, 'getDraft').mockRejectedValue(new Error('offline'));
  fireEvent.click(within(agent).getByRole('button', { name: '导出' }));
  fireEvent.click(
    within(await screen.findByRole('dialog', { name: '导出作品' })).getByRole('button', {
      name: '导出'
    })
  );
  expect(await screen.findByText('导出失败')).toBeTruthy();
  expect(downloadPackage).not.toHaveBeenCalled();
});
