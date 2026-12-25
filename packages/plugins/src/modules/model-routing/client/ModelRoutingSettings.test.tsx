import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { apiCommand, apiQuery } from '@keeco/shared/api/client';
import { ModelRoutingSettings } from './ModelRoutingSettings';
import { modelRoutingSettingsPath, type ModelRoutingView } from './routingSettings';

vi.mock('@keeco/shared/api/client', () => ({ apiQuery: vi.fn(), apiCommand: vi.fn() }));
afterEach(() => {
  cleanup();
  vi.resetAllMocks();
});

const base: ModelRoutingView = {
  settings: { revision: 0, mode: 'off', candidates: [], minimumSavingsRatio: 0.1 },
  defaultKey: null,
  models: [],
  recent: []
};

async function mount(view: ModelRoutingView, inactive = false) {
  vi.mocked(apiQuery).mockResolvedValue(view);
  vi.mocked(apiCommand).mockResolvedValue(view);
  render(
    <QueryClientProvider client={new QueryClient()}>
      <ModelRoutingSettings subjectId="routing-owner" inactive={inactive} />
    </QueryClientProvider>
  );
  return screen.findByRole('combobox', { name: '资料来源预选模型' });
}

async function saveChoice(control: HTMLElement, label: string) {
  fireEvent.mouseDown(control);
  fireEvent.click(await screen.findByText(label, { selector: '.ant-select-item-option-content' }));
  fireEvent.click(screen.getByRole('button', { name: /保\s*存/ }));
  await waitFor(() => expect(apiCommand).toHaveBeenCalledTimes(1));
  const [path, settings] = vi.mocked(apiCommand).mock.calls[0]!;
  expect(path).toBe(modelRoutingSettingsPath);
  return settings;
}

it('requires an explicit source selection even with a single authorized model and routing off', async () => {
  const control = await mount({
    ...base,
    decisionModels: [{ value: 'source-model', label: 'Jev', provider: '示例服务' }]
  });
  expect(control.closest('.ant-select')?.textContent).toContain('关闭预选');
  expect(screen.getByText(/当前输入发送给所选服务/)).toBeTruthy();
  expect(apiCommand).not.toHaveBeenCalled();
  expect(await saveChoice(control, 'Jev · 示例服务')).toEqual({
    ...base.settings,
    readSourceModel: 'source-model'
  });
});

it('names an unavailable default model in Chinese instead of its retired key', async () => {
  await mount({
    ...base,
    defaultKey: 'retired-model',
    models: [],
    decisionModels: []
  });
  expect(screen.getByText('模型已失效')).toBeTruthy();
  expect(screen.queryByText(/retired-model/)).toBeNull();
});

it('allows clearing a retired source model while the plugin and default model are unavailable', async () => {
  const settings = { ...base.settings, revision: 2, mode: 'auto' as const, candidates: ['saved'] };
  const control = await mount(
    {
      ...base,
      settings: { ...settings, readSourceModel: 'retired-model' },
      decisionModels: []
    },
    true
  );
  expect(await saveChoice(control, '关闭预选')).toEqual(settings);
});

it('keeps each additional use off until selected and preserves the source model', async () => {
  const settings = { ...base.settings, revision: 1, readSourceModel: 'discovery' };
  await mount({
    ...base,
    settings,
    decisionModels: [
      { value: 'discovery', label: '资料', provider: 'Novita' },
      { value: 'ranking', label: '排序', provider: 'Novita' }
    ]
  });
  for (const name of [
    '工具与技能筛选模型',
    '上下文与记忆筛选模型',
    '工作流意图分支模型',
    '多 Agent 分工模型'
  ]) {
    const control = screen.getByRole('combobox', { name });
    expect(control.closest('.ant-select')?.textContent).toContain('关闭');
  }
  expect(screen.getByText(/已授权的可选记忆片段/)).toBeTruthy();
  const ranking = screen.getByRole('combobox', { name: '上下文与记忆筛选模型' });
  expect(await saveChoice(ranking, '排序 · Novita')).toEqual({
    ...settings,
    strategyModels: { context: 'ranking' }
  });
});

it('revokes one unavailable binding while preserving all other decisions without a chat model', async () => {
  const settings = { ...base.settings, revision: 2, mode: 'auto' as const, candidates: ['saved'] };
  await mount({
    ...base,
    settings: { ...settings, strategyModels: { workflow: 'gone', delegation: 'kept' } },
    decisionModels: []
  });
  const workflow = screen.getByRole('combobox', { name: '工作流意图分支模型' });
  expect(await saveChoice(workflow, '关闭')).toEqual({
    ...settings,
    strategyModels: { delegation: 'kept' }
  });
});

it('drops an unsaved decision grant when switching accounts', async () => {
  vi.mocked(apiQuery).mockResolvedValue({
    ...base,
    decisionModels: [{ value: 'shared', label: 'Jev', provider: 'Novita' }]
  });
  const client = new QueryClient();
  const form = (id: string) => (
    <QueryClientProvider client={client}>
      <ModelRoutingSettings subjectId={id} />
    </QueryClientProvider>
  );
  const { rerender } = render(form('first'));
  const control = () => screen.findByRole('combobox', { name: '工具与技能筛选模型' });
  fireEvent.mouseDown(await control());
  fireEvent.click(
    await screen.findByText('Jev · Novita', { selector: '.ant-select-item-option-content' })
  );
  expect((await control()).closest('.ant-select')?.textContent).toContain('Jev');
  rerender(form('second'));
  expect((await control()).closest('.ant-select')?.textContent).toContain('关闭');
  expect(screen.queryByRole('button', { name: '放弃修改并刷新' })).toBeNull();
});
