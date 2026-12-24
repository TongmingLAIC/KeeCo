// @vitest-environment jsdom
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { afterEach, expect, it, vi } from 'vitest';
import type {
  InstalledSkillEntry,
  PersonalMemoryEntry,
  PersonalMemoryEntryCommand
} from '@keeco/contracts';
import { Suspense } from 'react';
import { Route, Routes } from 'react-router-dom';
import { bundledCatalogWorkspaces } from '@keeco/shared/pluginUI/catalogWorkspaces';
import catalogWorkspace from './catalog-workspace';
import { writingSkills } from './writing';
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
  vi.spyOn(api, 'apiQuery').mockImplementation(async () => {
    if (unavailable) throw new Error('offline');
    return { entries };
  });
  const write = vi.fn(async ({ change }: PersonalMemoryEntryCommand) => {
    const revision = change.operation === 'create' ? 1 : change.expectedRevision + 1;
    entries =
      change.operation === 'revoke'
        ? []
        : [{ ...entry, revision, kind: change.kind, text: change.text }];
    return { id: entry.id, revision, replayed: false };
  });
  vi.spyOn(api, 'apiCommand').mockImplementation((_path, input) =>
    write(input as PersonalMemoryEntryCommand)
  );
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

it('previews three writing skills without installing or saving a preference and links to the shared plugin page', async () => {
  const command = vi.spyOn(api, 'apiCommand').mockRejectedValue(new Error('unexpected write'));
  const copied = vi.spyOn(clipboard, 'copyTextToClipboard').mockResolvedValue(true);
  const write = mount();
  const section = within(screen.getByRole('region', { name: '写作技能' }));
  expect(section.getAllByRole('listitem')).toHaveLength(3);
  const link = await section.findByRole('link', { name: '插件详情' });
  expect(link.getAttribute('href')).toBe('/market/plugins?plugin=work-methods');
  expect(section.getByText(/会话写到这些内容时会采用对应的写法/)).toBeTruthy();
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
  invocation: { user: false, model: true },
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
  const entries = vi.spyOn(api, 'apiQuery').mockResolvedValue({ entries: [] });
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
    skill('customer-letter', 'other')
  ]);
  expect(await screen.findByText('插件目录')).toBeTruthy();
  expect(entries).not.toHaveBeenCalled();
});

it('keeps writing skills readable while personal methods are unavailable', async () => {
  mount([], true);
  expect(await screen.findByText('无法读取个人方法，仍可查看写作技能。')).toBeTruthy();
  const section = within(screen.getByRole('region', { name: '写作技能' }));
  expect(section.getAllByRole('listitem')).toHaveLength(3);
  expect(screen.getByRole('button', { name: '新建个人方法' }).hasAttribute('disabled')).toBe(true);
});

it('shows installed writing skills for preview without suggesting direct invocation', async () => {
  route([
    skill('decision-brief'),
    skill('customer-letter', 'other'),
    { ...skill('field-brief'), versions: [] }
  ]);
  const section = within(await screen.findByRole('region', { name: '写作技能' }));
  expect(await section.findAllByText('已安装')).toHaveLength(1);
  expect(section.queryByText('会话可选')).toBeNull();
  expect(section.getByRole('link', { name: '插件详情' }).getAttribute('href')).toBe(
    '/market/plugins?plugin=work-methods'
  );
  click(/经营决策简报/);
  expect(screen.queryByText(/在普通会话的「技能」中选择/)).toBeNull();
});

it('adds, edits and removes a personal method using its current revision', async () => {
  const write = mount();
  await waitFor(() =>
    expect(screen.getByRole('button', { name: '新建个人方法' }).hasAttribute('disabled')).toBe(
      false
    )
  );
  expect(screen.getByRole('link', { name: '企业与团队方法' }).getAttribute('href')).toBe(
    '/market/methods?section=team'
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
  click('编辑交接快照');
  fireEvent.click(screen.getByRole('radio', { name: '专业方法' }));
  click('保存方法');
  await dismiss();
  expect(write.mock.calls[1]![0].change).toEqual({
    operation: 'correct',
    id: entry.id,
    expectedRevision: 1,
    kind: 'workflow',
    text: '专业' + entry.text
  });
  click('移除工作方法「交接快照」');
  click('移除');
  await dismiss();
  expect(write.mock.calls[2]![0].change).toEqual({
    operation: 'revoke',
    id: entry.id,
    expectedRevision: 2
  });
  expect(screen.queryByText('交接快照')).toBeNull();
});
