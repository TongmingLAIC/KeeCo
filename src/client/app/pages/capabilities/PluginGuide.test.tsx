import { RouteReturnProvider } from '@keeco/shared/hooks/useRouteReturn';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { MemoryRouter, useSearchParams } from 'react-router-dom';
import { expect, afterEach, it } from 'vitest';
import { guideSections, loadPluginGuides } from '@keeco/shared/pluginUI/catalogGuides';
import { Search } from 'lucide-react';
import { PluginGuidePage, guideHref, WorkflowFeatures } from './PluginGuide';
import type { PluginPackage } from '../pluginLibraryPresentation';

afterEach(cleanup);

function Guide({ packages }: { packages: PluginPackage[] }) {
  const [params] = useSearchParams();
  return <PluginGuidePage params={params} packages={packages} statusOf={() => 'active'} />;
}
function mount(path: string, packages: PluginPackage[] = []) {
  render(
    <MemoryRouter initialEntries={[path]}>
      <QueryClientProvider client={new QueryClient()}>
        <RouteReturnProvider>
          <Guide packages={packages} />
        </RouteReturnProvider>
      </QueryClientProvider>
    </MemoryRouter>
  );
}

it('keeps the parent graph complete, including services with the same name as a client integration', async () => {
  const guides = await loadPluginGuides();
  expect(new Set(guides.map((guide) => guide.section))).toEqual(
    new Set(guideSections.map((group) => group.key))
  );
  expect(new Set(guides.map((g) => g.key)).size).toBe(guides.length);
  for (const item of guides) {
    expect(item.features.length).toBeGreaterThan(0);
    for (const feature of item.features) {
      expect(feature.title.trim()).not.toBe('');
      expect(feature.description.trim()).not.toBe('');
    }
    expect(item.permission.trim()).not.toBe('');
    expect(item.example.description.trim()).not.toBe('');
    if (item.parent)
      expect(guides.find((parent) => parent.key === item.parent)?.parent).toBeUndefined();
    if (item.parent) expect(guides.some((parent) => parent.key === item.parent)).toBe(true);
  }
  for (const [section, parent] of [
    ['platform', 'platform-services'],
    ['children', 'connections']
  ]) {
    const members = guides.filter((guide) => guide.parent === parent);
    expect(members.length).toBeGreaterThan(0);
    expect(members.every((guide) => guide.section === section)).toBe(true);
  }
});

it('opens a service from the full list without offering product lifecycle actions', async () => {
  mount(guideHref('platform', 'platform-services'));
  fireEvent.click(await screen.findByRole('button', { name: '更多' }));
  const dialog = await screen.findByRole('dialog');
  expect(within(dialog).getAllByRole('button', { name: /评测基准目录/ })).toHaveLength(1);
  fireEvent.click(within(dialog).getByRole('button', { name: /GitHub/ }));
  expect(await screen.findByRole('heading', { name: 'GitHub', level: 1 })).toBeTruthy();
  expect(screen.getByText('只读')).toBeTruthy();
  expect(screen.queryByRole('button', { name: '查看插件' })).toBeNull();
  expect(screen.getByRole('link', { name: 'KeeCo 平台组件' }).getAttribute('href')).toContain(
    'entry=platform-services'
  );
});

it('keeps package lookalikes out of builtin details', async () => {
  const pkg = {
    packageKey: '@keeco/plugins/github',
    packageId: 'untrusted',
    digest: 'other',
    originalVersion: '1.0.0',
    origin: 'user',
    components: []
  } satisfies PluginPackage;
  mount(guideHref('integrations', 'github'), [pkg]);
  await screen.findByRole('heading', { name: 'GitHub', level: 1 });
  expect(screen.queryByRole('button', { name: '查看插件' })).toBeNull();
  expect(screen.queryByText('已启用')).toBeNull();
  fireEvent.click(screen.getByRole('button', { name: '全部功能' }));
  expect((await screen.findByRole('dialog')).textContent).toContain('26 项操作');
});

it('opens specific product instructions', async () => {
  mount(guideHref('builtin', 'work-methods'));
  fireEvent.click(await screen.findByRole('button', { name: '查看用法' }));
  expect((await screen.findByRole('dialog')).textContent).toContain('按读者选择写作方法');
});

it('explains access and the included skill without enabling a package', async () => {
  mount(guideHref('builtin', 'work-methods'));
  const access = await screen.findByRole('heading', { name: '连接与授权' });
  expect(access.closest('section')?.textContent).toContain('无需另连账号');
  fireEvent.click(screen.getByRole('button', { name: /^经营决策简报/ }));
  expect((await screen.findByRole('dialog')).textContent).toContain('面向决策人');
});

it('goes up to the index from a direct detail link without reopening the detail', async () => {
  mount(guideHref('integrations', 'github'));
  await screen.findByRole('heading', { name: 'GitHub', level: 1 });
  fireEvent.click(screen.getByRole('button', { name: /插件与服务/ }));
  expect(await screen.findByRole('link', { name: 'GitHub' })).toBeTruthy();
  fireEvent.click(screen.getByRole('button', { name: '返回' }));
  expect(await screen.findByRole('heading', { name: '按用途浏览' })).toBeTruthy();
});

it('keeps the selected category, heading and member count in sync', async () => {
  mount(guideHref());
  const nav = await screen.findByRole('navigation', { name: '插件分类' });
  for (const { label, key } of guideSections) {
    const tab = within(nav).getByRole('link', { name: label });
    fireEvent.click(tab);
    expect(tab.getAttribute('aria-current')).toBe('page');
    expect(screen.getByRole('heading', { level: 1 }).textContent).toBe(label);
    const members = (await loadPluginGuides()).filter((g) => g.section === key);
    expect(screen.getByRole('heading', { level: 2 }).textContent).toBe(members.length + ' 项');
    for (const item of members) {
      expect(
        screen.getByText(item.name, { selector: 'strong' }).closest('a')?.getAttribute('href')
      ).toBe(guideHref(key, item.key));
    }
  }
});

it('opens the skill and MCP service with their own purpose and source', async () => {
  mount(guideHref('linkee', 'memory'));
  for (const [title, type] of [
    ['灵玑众忆记忆使用指南', '技能'],
    ['灵玑众忆记忆服务', 'MCP']
  ] as const) {
    fireEvent.click(await screen.findByRole('button', { name: new RegExp('^' + title) }));
    const dialog = within(await screen.findByRole('dialog'));
    expect(dialog.getByText('灵玑众忆 · ' + type + ' · 随插件提供')).toBeTruthy();
    expect(dialog.getByText('用途')).toBeTruthy();
    fireEvent.click(dialog.getByRole('button', { name: '完成' }));
  }
});

it('lets a reader inspect the last skill in a group without installation', async () => {
  mount(guideHref('builtin', 'work-methods'));
  fireEvent.click(await screen.findByRole('button', { name: '更多' }));
  const group = within(await screen.findByRole('dialog'));
  expect(group.getByText('全部技能')).toBeTruthy();
  expect(group.getByText('3')).toBeTruthy();
  fireEvent.click(group.getByRole('button', { name: /^客户说明信/ }));
  const detail = within(await screen.findByRole('dialog'));
  expect(detail.getByText(/用客户能理解的语言/)).toBeTruthy();
  expect(detail.queryByText('全部技能')).toBeNull();
});

it('distinguishes workflow instructions from the package operation count', async () => {
  const steps = ['核对网站', '提供任务信息', '确认并交还', '核对结果'].map((title) => ({
    title,
    description: title + '说明',
    icon: Search
  }));
  render(
    <WorkflowFeatures
      workflow={{ steps, example: { title: '使用示例', description: '示例' }, about: '关于' }}
    />
  );
  expect(screen.getAllByRole('listitem')).toHaveLength(3);
  expect(screen.getByText('4 个步骤')).toBeTruthy();
  expect(screen.queryByText('4 项操作')).toBeNull();
  fireEvent.click(screen.getByRole('button', { name: '全部步骤' }));
  const dialog = within(await screen.findByRole('dialog'));
  for (const step of steps) expect(dialog.getByText(step.description)).toBeTruthy();
});
