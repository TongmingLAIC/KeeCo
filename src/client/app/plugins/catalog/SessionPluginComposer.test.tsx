import { useState } from 'react';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { SessionPluginSelection } from '@keeco/contracts';
import { useSessionPlugins } from './useSessionPlugins';
import { AgentInputComposer } from '../../../components/advanced/AgentInputComposer';
import { SessionPluginComposer } from './SessionPluginComposer';

const api = vi.hoisted(() => ({ get: vi.fn(), command: vi.fn() }));
vi.mock('../../../shared/api/client', () => ({ apiGet: api.get, apiCommand: api.command }));
vi.mock('../../../shared/auth', () => ({
  useAuth: () => ({
    status: 'authenticated',
    user: { id: 'user', accountId: 'user', tenantId: 'tenant' }
  })
}));
const row = (name: string, inject: string[], provide: string[], configurable = false) => ({
  id: name,
  name,
  summary: `${name} Cordis 插件`,
  at: true,
  selectable: true,
  abilities: [],
  selection: { cordis: { sourceNamespace: 'test', packageKey: name }, operations: [] },
  composition: { entryId: name, name, inject, provide, configurable, config: {} }
});
function Entry({
  home,
  onSubmit,
  initialSelection = []
}: {
  home: boolean;
  onSubmit: (plugins: SessionPluginSelection[]) => void;
  initialSelection?: SessionPluginSelection[];
}) {
  const [selected, setSelected] = useState(initialSelection);
  const plugins = useSessionPlugins(selected, setSelected);
  const [value, setValue] = useState('开始');
  return (
    <AgentInputComposer
      value={value}
      onValueChange={setValue}
      onSubmit={() => onSubmit(plugins.current)}
      actionLayout={home ? 'single' : undefined}
      features={{ pluginActions: false }}
      pluginControl={plugins.control}
    />
  );
}
function pluginAction(home: boolean, count: number) {
  const label = `插件，当前 ${count} 项`;
  if (!home) return screen.getByRole('button', { name: label });
  const input = screen.getByRole<HTMLTextAreaElement>('textbox', { name: '消息输入' });
  fireEvent.change(input, { target: { value: input.value.trimEnd() + ' /' } });
  return screen.getByRole('option', { name: new RegExp(`插件.*已选择 ${count} 项`) });
}
afterEach(() => {
  cleanup();
  vi.clearAllMocks();
});
describe('shared Cordis composition entry', () => {
  for (const home of [true, false])
    it(`${home ? 'home' : 'session'} combines dependency plugins, retains local config and submits the same plan`, async () => {
      api.get.mockResolvedValue({
        items: [{ ...row('格式', [], ['format'], true), at: false }, row('报告', ['format'], [])]
      });
      api.command.mockResolvedValue({ entries: [] });
      const submit = vi.fn();
      render(
        <QueryClientProvider
          client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}
        >
          <Entry home={home} onSubmit={submit} />
        </QueryClientProvider>
      );
      fireEvent.click(pluginAction(home, 0));
      expect(await screen.findByText('会话插件组合')).toBeTruthy();
      fireEvent.click(await screen.findByRole('button', { name: '加入组合 报告' }));
      expect(screen.getByRole('heading', { name: '当前组合 · 2' })).toBeTruthy();
      fireEvent.click(screen.getByText('会话配置'));
      fireEvent.change(screen.getByRole('textbox', { name: '格式 会话配置' }), {
        target: { value: '{"language":"中文"}' }
      });
      fireEvent.click(screen.getByRole('button', { name: '保存组合' }));
      await waitFor(() =>
        expect(api.command).toHaveBeenCalledWith('/api/v1/session-plugins/compose', {
          plugins: [
            {
              cordis: { sourceNamespace: 'test', packageKey: '格式' },
              operations: [],
              config: { language: '中文' }
            },
            { cordis: { sourceNamespace: 'test', packageKey: '报告' }, operations: [] }
          ]
        })
      );
      if (home) {
        expect(pluginAction(true, 2)).toBeTruthy();
        fireEvent.keyDown(screen.getByRole('textbox', { name: '消息输入' }), { key: 'Escape' });
      } else {
        await waitFor(() => expect(pluginAction(false, 2)).toBeTruthy());
      }
      fireEvent.click(screen.getByRole('button', { name: /发送/ }));
      expect(submit.mock.calls[0]?.[0][0].config).toEqual({ language: '中文' });
    });
});

for (const home of [true, false])
  it(`${home ? 'home' : 'session'} edits declared plugin fields and blocks invalid composition configuration`, async () => {
    const plugin = row('运行监测', [], ['monitor'], true);
    api.get.mockResolvedValue({
      items: [
        {
          ...plugin,
          composition: {
            ...plugin.composition,
            config: { capacity: 300 },
            configSchema: {
              type: 'object',
              additionalProperties: false,
              properties: {
                capacity: {
                  type: 'integer',
                  title: '事件保留数量',
                  minimum: 1,
                  maximum: 10000,
                  default: 300
                }
              }
            }
          }
        }
      ]
    });
    api.command.mockResolvedValue({ entries: [] });
    render(
      <QueryClientProvider
        client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}
      >
        <Entry home={home} onSubmit={vi.fn()} />
      </QueryClientProvider>
    );
    fireEvent.click(pluginAction(home, 0));
    fireEvent.click(await screen.findByRole('button', { name: '加入组合 运行监测' }));
    fireEvent.click(screen.getByText('会话配置'));
    fireEvent.click(screen.getByText('高级配置（JSON）'));
    fireEvent.change(screen.getByRole('textbox', { name: '运行监测 会话配置' }), {
      target: { value: '{"capacity":0}' }
    });
    expect(screen.getByRole('button', { name: '保存组合' }).hasAttribute('disabled')).toBe(true);
    expect(screen.getByRole('alert').textContent).toContain('配置不符合插件声明');
    fireEvent.change(screen.getByRole('spinbutton', { name: '事件保留数量' }), {
      target: { value: '17' }
    });
    fireEvent.click(screen.getByRole('button', { name: '保存组合' }));
    await waitFor(() =>
      expect(api.command).toHaveBeenCalledWith('/api/v1/session-plugins/compose', {
        plugins: [
          {
            cordis: { sourceNamespace: 'test', packageKey: '运行监测' },
            operations: [],
            config: { capacity: 17 }
          }
        ]
      })
    );
  });

it('uses shared search and text save controls, and confirms removal before changing the draft', async () => {
  const item = {
    ...row('格式', [], ['format']),
    contract: 'test.format',
    category: 'test',
    providerName: 'test',
    availability: 'ready' as const,
    configurationRequired: false,
    configurationStatus: 'not_required' as const,
    removable: true,
    surfaces: []
  };
  render(
    <SessionPluginComposer
      open
      onClose={() => {}}
      items={[item]}
      selected={[item.selection]}
      onChange={() => {}}
      loading={false}
      onReload={() => {}}
    />
  );
  const search = screen.getByRole('textbox', { name: '搜索插件' });
  expect(search.closest('.tm-search-input')).toBeTruthy();
  fireEvent.change(search, { target: { value: '找不到的插件' } });
  expect(screen.queryByRole('button', { name: '已加入 格式' })).toBeNull();
  fireEvent.change(search, { target: { value: '' } });
  expect(screen.getByRole('button', { name: '已加入 格式' })).toBeTruthy();
  const save = screen.getByRole('button', { name: '保存组合' });
  expect(save.classList.contains('ant-btn-variant-solid')).toBe(true);
  expect(save.classList.contains('ant-btn-color-primary')).toBe(true);
  expect(save.closest('.ant-modal-footer')).toBeTruthy();
  fireEvent.click(screen.getByRole('button', { name: '移除 格式' }));
  expect(screen.getByRole('heading', { name: '当前组合 · 1' })).toBeTruthy();
  fireEvent.click(screen.getByRole('button', { name: '确认' }));
  await waitFor(() => expect(screen.getByRole('heading', { name: '当前组合 · 0' })).toBeTruthy());
});

it('keeps the conversation default out of manual selections while other plugins remain selectable', async () => {
  api.get.mockResolvedValue({
    items: [{ ...row('DataMind', [], []), at: false, defaultForSession: true }, row('报告', [], [])]
  });
  api.command.mockResolvedValue({ entries: [] });
  const submit = vi.fn();
  render(
    <QueryClientProvider client={new QueryClient()}>
      <Entry home={false} onSubmit={submit} />
    </QueryClientProvider>
  );
  fireEvent.click(screen.getByRole('button', { name: '插件，当前 0 项' }));
  await screen.findByText('会话内置');
  expect(screen.queryByRole('button', { name: '加入组合 DataMind' })).toBeNull();
  fireEvent.click(screen.getByRole('button', { name: '加入组合 报告' }));
  fireEvent.click(screen.getByRole('button', { name: '保存组合' }));
  await waitFor(() =>
    expect(api.command).toHaveBeenCalledWith('/api/v1/session-plugins/compose', {
      plugins: [{ cordis: { sourceNamespace: 'test', packageKey: '报告' }, operations: [] }]
    })
  );
});

it('omits internal plugins from manual choices but keeps their saved references', async () => {
  const search = row('联网检索', [], []);
  const selection = { ...search.selection, operations: ['web.search'] };
  const disabled = row('翻译', [], []);
  api.get.mockResolvedValue({
    items: [
      { ...row('运行监测', [], ['monitor']), at: undefined },
      { ...search, selection, at: false },
      { ...row('内置数据', [], []), defaultForSession: true },
      {
        ...disabled,
        selectable: false,
        selection: undefined,
        cordisDocument: { product: disabled.selection.cordis },
        statusDetail: '翻译插件已停用'
      },
      row('报告', [], [])
    ]
  });
  render(
    <QueryClientProvider client={new QueryClient()}>
      <Entry home={false} initialSelection={[selection, disabled.selection]} onSubmit={vi.fn()} />
    </QueryClientProvider>
  );
  await screen.findByRole('button', { name: '插件：联网检索' });
  const input = screen.getByRole('textbox', { name: '消息输入' });
  fireEvent.change(input, { target: { value: '@' } });
  expect(screen.getByRole('option', { name: /报告/ })).toBeTruthy();
  expect(screen.queryAllByRole('option', { name: /运行监测|联网检索|翻译|内置数据/ })).toHaveLength(
    0
  );
  fireEvent.change(input, { target: { value: '/web.search' } });
  expect(screen.getByText('没有匹配的结果')).toBeTruthy();
  fireEvent.change(input, { target: { value: '' } });
  fireEvent.click(pluginAction(false, 2));
  const catalog = within(await screen.findByRole('region', { name: '插件目录' }));
  expect(catalog.getByRole('button', { name: '加入组合 报告' })).toBeTruthy();
  expect(catalog.queryByText(/运行监测|联网检索|翻译/)).toBeNull();
  expect(screen.getByRole('button', { name: '移除 联网检索' })).toBeTruthy();
  expect(screen.getByText('翻译插件已停用')).toBeTruthy();
  expect(screen.getByRole('button', { name: '移除 翻译' })).toBeTruthy();
});

it('offers KeeCo Creation in @ while preserving existing authoring references and third-party plugins', async () => {
  const catalogRow = (
    name: string,
    packageKey: string,
    at: boolean,
    sourceNamespace = 'bundled'
  ) => {
    const cordis = { sourceNamespace, packageKey };
    return {
      ...row(name, [], []),
      packageKey,
      at,
      cordisDocument: { product: cordis },
      selection: { cordis, operations: ['read'] }
    };
  };
  const agent = catalogRow('智能体创建', 'agent-creator', false);
  const skill = catalogRow('技能创建', 'skill-creator', false);
  const agentOptimizer = catalogRow('智能体优化', 'agent-optimizer', false);
  const skillOptimizer = catalogRow('技能优化', 'skill-optimizer', false);
  const creation = catalogRow('KeeCo 创作', 'keeco-creation', true);
  const imported = {
    ...catalogRow('团队创建助手', 'agent-creator', true, 'enterprise'),
    selection: { installationId: 'custom-agent-creator', controlVersion: 1, operations: [] }
  };
  const importedOptimizer = catalogRow('团队优化助手', 'skill-optimizer', true, 'enterprise');
  api.get.mockResolvedValue({
    items: [agent, skill, agentOptimizer, skillOptimizer, creation, imported, importedOptimizer]
  });
  const previous = [skill.selection, skillOptimizer.selection];
  const submit = vi.fn();
  render(
    <QueryClientProvider client={new QueryClient()}>
      <Entry home={false} onSubmit={submit} initialSelection={previous} />
    </QueryClientProvider>
  );
  const input = screen.getByRole('textbox', { name: '消息输入' });
  await screen.findByRole('button', { name: '插件：技能创建' });
  await screen.findByRole('button', { name: '插件：技能优化' });
  fireEvent.change(input, { target: { value: '请帮我 @' } });
  expect(await screen.findByRole('option', { name: /KeeCo 创作/ })).toBeTruthy();
  const legacyNames = /智能体创建|技能创建|智能体优化|技能优化/;
  expect(screen.queryAllByRole('option', { name: legacyNames })).toHaveLength(0);
  fireEvent.change(input, { target: { value: '请帮我 @创建' } });
  expect(screen.getByRole('option', { name: /团队创建助手/ })).toBeTruthy();
  expect(screen.queryAllByRole('option', { name: legacyNames })).toHaveLength(0);
  fireEvent.change(input, { target: { value: '请帮我 @优化' } });
  expect(screen.getByRole('option', { name: /团队优化助手/ })).toBeTruthy();
  expect(screen.queryAllByRole('option', { name: legacyNames })).toHaveLength(0);
  fireEvent.change(input, { target: { value: '/智能体创建' } });
  expect(screen.queryByRole('option', { name: /智能体创建 · 读取进度/ })).toBeNull();
  fireEvent.change(input, { target: { value: '请帮我 @KeeCo' } });
  fireEvent.click(screen.getByRole('option', { name: /KeeCo 创作/ }));
  fireEvent.click(screen.getByRole('button', { name: /发送/ }));
  expect(submit).toHaveBeenCalledWith([...previous, creation.selection]);
  fireEvent.click(pluginAction(false, 3));
  expect(await screen.findByRole('button', { name: '加入组合 智能体创建' })).toBeTruthy();
});

it('keeps plugin permissions out of slash commands even after loading mentions', async () => {
  const cordis = { sourceNamespace: 'bundled', packageKey: 'keeco-creation' };
  const operations = [
    'creation.catalog',
    'creation.read',
    'creation.import',
    'creation.generate',
    'creation.edit'
  ];
  api.get.mockResolvedValue({
    items: [{ ...row('KeeCo 创作', [], []), selection: { cordis, operations } }]
  });
  const submit = vi.fn();
  render(
    <QueryClientProvider client={new QueryClient()}>
      <Entry home={false} onSubmit={submit} />
    </QueryClientProvider>
  );
  const input = screen.getByRole('textbox', { name: '消息输入' });
  fireEvent.change(input, { target: { value: '/' } });
  expect(api.get).not.toHaveBeenCalled();
  fireEvent.change(input, { target: { value: '@创作' } });
  await screen.findByRole('option', { name: /KeeCo 创作/ });
  for (const value of ['/', '/创作', '请帮我 /生成草稿', '/creation.generate']) {
    fireEvent.change(input, { target: { value } });
    const menu = within(screen.getByRole('listbox', { name: '选择快捷指令' }));
    expect(menu.queryByRole('region', { name: '插件操作' })).toBeNull();
    expect(menu.queryByRole('option', { name: /KeeCo 创作|生成草稿|creation\./ })).toBeNull();
  }
  fireEvent.change(input, { target: { value: '请帮我 @创作' } });
  fireEvent.click(screen.getByRole('option', { name: /KeeCo 创作/ }));
  fireEvent.click(screen.getByRole('button', { name: /发送/ }));
  expect(submit).toHaveBeenCalledWith([{ cordis, operations }]);
  fireEvent.click(pluginAction(false, 1));
  const allowed = await screen.findByRole('group', { name: '允许的操作' });
  expect(allowed.textContent).not.toContain('creation.');
  expect(within(allowed).getByRole('checkbox', { name: '生成草稿', checked: true })).toBeTruthy();
});

it('moves an @ selection to the toolbar and keeps its details and removal independent of the text', async () => {
  const plugin = row('报告', [], []);
  api.get.mockResolvedValue({
    items: [
      {
        ...plugin,
        icon: '/assets/report.svg',
        selection: { ...plugin.selection, operations: ['report#read', 'report.export'] },
        abilities: [
          { id: 'report#read', pendingTitle: '读取报告' },
          { id: 'report.export', display: { operation: '导出报告', summary: '保存为 PDF 文件' } }
        ]
      }
    ]
  });
  render(
    <QueryClientProvider client={new QueryClient()}>
      <Entry home onSubmit={vi.fn()} />
    </QueryClientProvider>
  );
  const input = screen.getByRole('textbox', { name: '消息输入' }) as HTMLTextAreaElement;
  fireEvent.change(input, { target: { value: '/report.export' } });
  expect(screen.getByText('没有匹配的结果')).toBeTruthy();
  fireEvent.change(input, { target: { value: '请分析 @报告' } });
  fireEvent.click(await screen.findByRole('option', { name: /报告.*Cordis/ }));
  const chip = await screen.findByRole('button', { name: '插件：报告' });
  expect(chip.closest('.agent-composer__toolbar')).toBeTruthy();
  expect(chip.textContent).toBe('报告');
  expect(chip.querySelector('img')?.getAttribute('src')).toBe('/assets/report.svg');
  expect(input.value.trim()).toBe('请分析');
  fireEvent.mouseEnter(chip);
  fireEvent.click(await screen.findByRole('button', { name: '查看详情' }));
  const details = await screen.findByRole('dialog', { name: '插件详情' });
  expect(within(details).getByText('读取报告')).toBeTruthy();
  expect(within(details).getByText('导出报告')).toBeTruthy();
  expect(within(details).getAllByText('已选')).toHaveLength(2);
  fireEvent.click(within(details).getByRole('button', { name: /close|关闭/i }));
  fireEvent.keyDown(chip, { key: 'ArrowDown' });
  fireEvent.click(await screen.findByRole('button', { name: '移除引用' }));
  expect(screen.queryByRole('button', { name: '插件：报告' })).toBeNull();
  expect(input.value.trim()).toBe('请分析');
});

it('shows two plugin references inline and opens the complete live selection from the count', async () => {
  const names = ['Klein', '报告', '运行监测', '灵玑'];
  api.get.mockResolvedValue({ items: names.map((name) => row(name, [], [])) });
  api.command.mockResolvedValue({ entries: [] });
  const submit = vi.fn();
  render(
    <QueryClientProvider client={new QueryClient()}>
      <Entry home onSubmit={submit} />
    </QueryClientProvider>
  );
  fireEvent.click(pluginAction(true, 0));
  for (const name of names) {
    fireEvent.click(await screen.findByRole('button', { name: '加入组合 ' + name }));
  }
  fireEvent.click(screen.getByRole('button', { name: '保存组合' }));
  const toolbar = within(await screen.findByRole('group', { name: '本轮插件' }));
  const toolbarLabels = () => toolbar.getAllByRole('button').map((button) => button.textContent);
  expect(toolbarLabels()).toEqual(['Klein', '报告', '+2']);
  fireEvent.click(screen.getByRole('button', { name: /发送/ }));
  expect(submit).toHaveBeenCalledWith(names.map((name) => row(name, [], []).selection));
  const more = toolbar.getByRole('button', { name: '查看全部 4 个已选插件' });
  fireEvent.mouseEnter(more);
  expect((await screen.findByRole('tooltip')).textContent).toBe('查看全部 4 个已选插件');
  fireEvent.click(more);
  const dialog = within(await screen.findByRole('dialog', { name: '已选插件' }));
  expect(dialog.getByText('4 个')).toBeTruthy();
  expect(dialog.getAllByRole('listitem').map((item) => item.textContent)).toEqual(names);
  fireEvent.click(dialog.getByRole('button', { name: '运行监测' }));
  const details = within(await screen.findByRole('dialog', { name: '插件详情' }));
  expect(details.getByText('运行监测 Cordis 插件')).toBeTruthy();
  fireEvent.click(details.getByRole('button', { name: /close|关闭/i }));
  fireEvent.click(dialog.getByRole('button', { name: '移除 Klein' }));
  expect(toolbarLabels()).toEqual(['报告', '运行监测', '+1']);
  fireEvent.click(dialog.getByRole('button', { name: '移除 灵玑' }));
  expect(dialog.getAllByRole('listitem')).toHaveLength(2);
  fireEvent.click(dialog.getByRole('button', { name: /close|关闭/i }));
  expect(toolbarLabels()).toEqual(['报告', '运行监测']);
});
