// @vitest-environment jsdom
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { afterEach, expect, it, vi } from 'vitest';
import type { InstalledSkillEntry, PersonalMemoryEntry } from '@keeco/contracts';
import { scopedMemoryApi } from '@keeco/plugins/memory/client/api/scopedMemory';
import { Suspense } from 'react';
import { Route, Routes } from 'react-router-dom';
import { bundledCatalogWorkspaces } from '@keeco/plugins/catalog/client';
import catalogWorkspace from './catalog-workspace';
import { catalogMethods, writingSkills } from '@keeco/plugins/work-methods/public';
import * as api from '@keeco/shared/api/client';
import * as clipboard from '@keeco/components/basic/copyText';
import WorkMethods from './index';

vi.mock('@keeco/shared/auth', () => ({
  useAuth: () => ({
    status: 'authenticated',
    user: { kind: 'local-owner', ownerId: 'owner', tenantId: 'tenant' }
  })
}));
afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

const entry: PersonalMemoryEntry = {
  id: '01920612-1000-7000-8000-000000000003',
  kind: 'workflow',
  text: '方法 · 交接快照\n场景 · 月度复盘\n\n用快照作标题。',
  revision: 3,
  sourceSessionId: null,
  createdAt: '2026-12-09T01:00:00Z',
  updatedAt: '2026-12-09T01:00:00Z'
};

function mount(initial: PersonalMemoryEntry[] = [], unavailable = false) {
  let entries = initial;
  vi.spyOn(scopedMemoryApi, 'entries').mockImplementation(async () => {
    if (unavailable) throw new Error('offline');
    return entries;
  });
  const write = vi.spyOn(scopedMemoryApi, 'writeEntry').mockImplementation(async ({ change }) => {
    const revision = change.operation === 'create' ? 1 : change.expectedRevision + 1;
    entries =
      change.operation === 'revoke'
        ? []
        : [{ ...entry, revision, kind: change.kind, text: change.text }];
    return { id: entry.id, revision, replayed: false };
  });
  render(
    <QueryClientProvider client={new QueryClient()}>
      <MemoryRouter>
        <WorkMethods
          skills={writingSkills('zh-CN').map(({ key }) => key)}
          Header={({ title, actions, primaryAction }) => (
            <header>
              <h1>{title}</h1>
              {actions}
              {primaryAction}
            </header>
          )}
        />
      </MemoryRouter>
    </QueryClientProvider>
  );
  return write;
}

const click = (name: string | RegExp) => fireEvent.click(screen.getByRole('button', { name }));
const dismiss = () => waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
const preview = (task: string) => {
  fireEvent.change(screen.getByRole('textbox', { name: '预览方法匹配' }), {
    target: { value: task }
  });
  return screen.getByRole('status').textContent;
};

it('previews three writing skills without installing or saving a preference and links to the shared plugin page', async () => {
  const command = vi.spyOn(api, 'apiCommand').mockRejectedValue(new Error('unexpected write'));
  const copied = vi.spyOn(clipboard, 'copyTextToClipboard').mockResolvedValue(true);
  const write = mount();
  const section = within(screen.getByRole('region', { name: '写作技能' }));
  expect(section.getAllByRole('listitem')).toHaveLength(3);
  const link = await section.findByRole('link', { name: '插件详情' });
  expect(link.getAttribute('href')).toBe('/market/plugins?plugin=work-methods');
  expect(section.getByText(/安装后不会自动套用/)).toBeTruthy();
  expect(screen.getByText(/选择「组合工作方法」后/)).toBeTruthy();
  for (const [index, skill] of writingSkills('zh-CN').entries()) {
    click(new RegExp(skill.name));
    const dialog = within(screen.getByRole('dialog'));
    expect(dialog.getByText(skill.description)).toBeTruthy();
    expect(dialog.getByText(skill.example, { normalizer: (text) => text })).toBeTruthy();
    expect(dialog.getByText('定稿校对（可选）')).toBeTruthy();
    expect(copied).toHaveBeenCalledTimes(index);
    fireEvent.click(dialog.getByRole('button', { name: '复制校对文本' }));
    expect(await dialog.findByRole('button', { name: '已复制' })).toBeTruthy();
    expect(copied).toHaveBeenLastCalledWith(
      '请按原任务和材料做一次定稿校对。检查每个判断是否有充分证据，删去重复，补上影响读者行动的遗漏。只交付可直接使用的完整终稿。'
    );
    expect(dialog.getByRole('link', { name: '插件详情' }).getAttribute('href')).toBe(
      '/market/plugins?plugin=work-methods'
    );
    fireEvent.click(dialog.getByRole('button', { name: '关闭' }));
    await dismiss();
  }
  expect(command).not.toHaveBeenCalled();
  expect(write).not.toHaveBeenCalled();
});

const skill = (slug: string, packageKey = 'work-methods'): InstalledSkillEntry => ({
  name: slug,
  skillId: 'skill',
  state: 'active',
  origin: 'builtin',
  invocation: { user: true, model: false },
  source: {
    kind: 'standard',
    packageKey,
    memberKey: 'skill:' + slug,
    slug,
    installationId: 'installed',
    packageId: 'package',
    publisher: { name: 'KeeCo' }
  },
  versions: [{ label: '1.0.0', selections: [{ skillId: 'skill', revisionId: 'revision' }] }]
});

it('contributes a launch link only to the active installation on the standard details page', async () => {
  const context: Parameters<typeof catalogWorkspace.detail>[0] = {
    pkg: { packageKey: 'work-methods', digest: 'current' },
    serverIds: [],
    matchingIds: ['installed'],
    installed: true,
    enabledId: 'installed',
    active: true,
    localOwner: true,
    management: false,
    manageAccounts: true,
    busy: false,
    onInstall: vi.fn(),
    onManage: vi.fn(),
    hostAccountConnection: null
  };
  const contribution = (overrides: Partial<typeof context>) =>
    catalogWorkspace.detail({ ...context, ...overrides })?.leadingSections?.[0]?.children;
  expect(contribution({ installed: false, active: false, enabledId: undefined })).toBeUndefined();
  expect(contribution({ active: false })).toBeUndefined();
  expect(contribution({ management: true })).toBeUndefined();
  vi.spyOn(api, 'apiGet').mockResolvedValue({ data: [skill('decision-brief')], unavailable: [] });
  render(
    <QueryClientProvider client={new QueryClient()}>
      <MemoryRouter>
        {contribution({})}
        {contribution({ enabledId: 'another' })}
      </MemoryRouter>
    </QueryClientProvider>
  );
  const links = await screen.findAllByRole('link', { name: '打开工作方法库' });
  expect(links).toHaveLength(1);
  expect(links[0]!.getAttribute('href')).toBe('/market/methods');
});

function route(skills: InstalledSkillEntry[]) {
  vi.spyOn(api, 'apiGet').mockResolvedValue({ data: skills, unavailable: [] });
  const entries = vi.spyOn(scopedMemoryApi, 'entries').mockResolvedValue([]);
  const workspace = bundledCatalogWorkspaces.find(({ path }) => path === '/market/methods');
  expect(workspace).toBe(catalogWorkspace);
  render(
    <QueryClientProvider client={new QueryClient()}>
      <MemoryRouter initialEntries={['/market/methods']}>
        <Suspense fallback={null}>
          <Routes>
            <Route path="/market/methods" element={<catalogWorkspace.Page Header={() => null} />} />
            <Route path="/market/plugins" element={<div>插件目录</div>} />
          </Routes>
        </Suspense>
      </MemoryRouter>
    </QueryClientProvider>
  );
  return entries;
}

it('keeps disabled and lookalike installations out of the workspace without loading memory', async () => {
  const entries = route([
    { ...skill('decision-brief'), state: 'disabled' },
    { ...skill('field-brief'), versions: [] },
    { ...skill('customer-letter'), origin: 'user' },
    { ...skill('customer-letter'), invocation: { model: true, user: false } },
    skill('customer-letter', 'other')
  ]);
  expect(await screen.findByText('插件目录')).toBeTruthy();
  expect(entries).not.toHaveBeenCalled();
});

it('previews the full current catalog when personal memory is unavailable', async () => {
  mount([], true);
  expect(await screen.findByText('无法读取个人方法和偏好，仍可浏览方法库。')).toBeTruthy();
  const catalog = catalogMethods('zh-CN');
  for (const [title, office] of [
    ['专业方法', false],
    ['Office 文档方法', true]
  ] as const) {
    const section = within(screen.getByRole('region', { name: title }));
    expect(section.getAllByRole('listitem')).toHaveLength(
      catalog.filter(({ domain }) => (domain === 'office') === office).length
    );
  }
  click(/财务差异分析/);
  expect(screen.getByText('个人设置不可用，仍可查看方法。')).toBeTruthy();
  expect(screen.queryByRole('radio')).toBeNull();
});

it('identifies only selectable revisions of the matching writing skill in the installed package', async () => {
  route([
    skill('decision-brief'),
    skill('customer-letter', 'other'),
    { ...skill('field-brief'), invocation: { model: true, user: true } },
    { ...skill('field-brief'), versions: [] }
  ]);
  const section = within(await screen.findByRole('region', { name: '写作技能' }));
  expect(await section.findAllByText('会话可选')).toHaveLength(1);
  expect(section.getByRole('link', { name: '插件详情' }).getAttribute('href')).toBe(
    '/market/plugins?plugin=work-methods'
  );
  click(/经营决策简报/);
  expect(screen.getByText(/选择「经营决策简报」，可随时移除/)).toBeTruthy();
});

it('previews saved methods locally, honors a one-off opt out, and copies only an explicitly saved method', async () => {
  const write = mount([entry]);
  await screen.findByRole('button', { name: '编辑交接快照' });
  expect(screen.getByRole('link', { name: '企业与团队方法' }).getAttribute('href')).toBe(
    '/market/methods?section=team'
  );
  expect(preview('月度复盘')).toContain('交接快照 · 场景匹配');
  expect(preview('用交接快照')).toContain('交接快照 · 明确点名');
  expect(preview('这季度卖得比原定计划好还是差？')).toContain('财务差异分析 · 语义相关');
  expect(preview('给文件清单命令行工具增加一个最小字节数选项')).toContain('纵向切片开发');
  expect(preview('月度复盘，这次不用工作方法')).toBe('没有匹配的方法');
  click(/财务差异分析/);
  click('另存为个人方法');
  expect(write).not.toHaveBeenCalled();
  fireEvent.change(screen.getByRole('textbox', { name: '适用场景' }), {
    target: { value: '月度复盘，经营分析' }
  });
  click('保存方法');
  await dismiss();
  expect(write.mock.calls[0]![0].change).toEqual({
    operation: 'create',
    kind: 'workflow',
    text: expect.stringContaining('专业方法 · 财务差异分析\n场景 · 月度复盘、经营分析\n\n核对期间')
  });
});

it('keeps Office tool names out of the catalog, method details and personal drafts', async () => {
  const write = mount([entry]);
  await screen.findByRole('button', { name: '编辑交接快照' });
  const controls = /inspect|replaceAllText|replaceTextRange/;
  expect(screen.getByRole('region', { name: 'Office 文档方法' }).textContent).not.toMatch(controls);
  click(/Word 原文校审/);
  expect(screen.getByRole('dialog').textContent).not.toMatch(controls);
  click('另存为个人方法');
  const steps = screen.getByRole<HTMLTextAreaElement>('textbox', { name: '具体做法' }).value;
  expect(steps).toContain('选区');
  expect(steps).not.toMatch(controls);
  expect(write).not.toHaveBeenCalled();
});

it('persists feedback by method id and version and restores the default by revoking its revision', async () => {
  const write = mount();
  await waitFor(() =>
    expect(screen.getByRole('button', { name: '新建个人方法' }).hasAttribute('disabled')).toBe(
      false
    )
  );
  async function choose(name: string) {
    click(/财务差异分析/);
    fireEvent.click(within(screen.getByRole('dialog')).getByRole('radio', { name }));
    click('保存偏好');
    await dismiss();
  }
  expect(preview('做预算复盘')).toContain('财务差异分析');
  await choose('优先使用');
  expect(preview('帮我写一首诗')).toBe('没有匹配的方法');
  await choose('避免使用');
  expect(preview('继续做预算复盘')).toBe('没有匹配的方法');
  await choose('恢复默认');
  expect(preview('帮我做预算复盘')).toContain('财务差异分析');
  expect(write.mock.calls.map(([{ change }]) => change)).toEqual([
    {
      operation: 'create',
      kind: 'preference',
      text: 'KeeCo · work-method · finance.variance@1 · prefer'
    },
    {
      operation: 'correct',
      id: entry.id,
      expectedRevision: 1,
      kind: 'preference',
      text: 'KeeCo · work-method · finance.variance@1 · avoid'
    },
    { operation: 'revoke', id: entry.id, expectedRevision: 2 }
  ]);
});

it('adds and removes a personal method from the library using its current revision', async () => {
  const write = mount();
  await waitFor(() =>
    expect(screen.getByRole('button', { name: '新建个人方法' }).hasAttribute('disabled')).toBe(
      false
    )
  );
  click('新建个人方法');
  for (const [name, value] of Object.entries({
    标题: '交接快照',
    适用场景: '月度复盘',
    具体做法: '用快照作标题。'
  }))
    fireEvent.change(screen.getByRole('textbox', { name }), { target: { value } });
  click('保存方法');
  await dismiss();
  expect(write.mock.calls[0]![0].change).toEqual({
    operation: 'create',
    kind: 'workflow',
    text: entry.text
  });
  click('移除工作方法「交接快照」');
  click('移除');
  await dismiss();
  expect(write.mock.calls[1]![0].change).toEqual({
    operation: 'revoke',
    id: entry.id,
    expectedRevision: 1
  });
  expect(screen.queryByText('交接快照')).toBeNull();
});
