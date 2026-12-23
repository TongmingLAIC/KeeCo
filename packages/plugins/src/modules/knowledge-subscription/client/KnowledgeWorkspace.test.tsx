import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { MemoryRouter, useLocation } from 'react-router-dom';
import { expect, it, vi } from 'vitest';
import { knowledgePlanSelection, type SubscriptionPlan } from '@keeco/contracts';
import { scheduling } from './scheduling';
import { KnowledgeWorkspace } from './KnowledgeWorkspace';

const speech = vi.hoisted(() => vi.fn());
vi.mock('@keeco/shared/auth', () => ({
  useAuth: () => ({ user: { kind: 'local-owner', ownerId: 'owner' } })
}));
vi.mock('@keeco/shared/api/client', async (original) => ({
  ...(await original()),
  apiGet: (path: string) =>
    path.endsWith('/speech-prefs')
      ? speech()
      : Promise.resolve({ provider: 'macos-speech', macSupported: true })
}));
const tasks = { create: vi.fn(), list: vi.fn(), runs: vi.fn() };
if (!scheduling) throw new Error('Expected scheduling in this integration test');
vi.spyOn(scheduling, 'useTasks').mockImplementation(tasks.list);
vi.spyOn(scheduling, 'useRuns').mockImplementation(tasks.runs);
vi.spyOn(scheduling, 'useCreate').mockImplementation(
  vi.fn().mockReturnValue({ mutate: tasks.create })
);
vi.mock('@keeco/shared/pluginUI/sessionExecutions', () => ({
  SessionExecutions: {
    useAgentExecutionResult: () => ({ data: { payload: { answer: '本期技术简报' } } })
  }
}));
const plan: SubscriptionPlan = {
  id: '0199d532-379c-70a3-8a57-189226e1391a',
  version: 1,
  name: '研发周报',
  focus: '开发工具',
  days: 7,
  orientation: 'follow',
  sources: ['技术新闻']
};
function Route() {
  const route = useLocation();
  return (
    <output aria-label="route">
      {JSON.stringify({ path: route.pathname, state: route.state })}
    </output>
  );
}
function mount(videoAvailable: boolean, scheduled = false, firstUse = false) {
  const start = vi.fn();
  tasks.create.mockClear();
  speech.mockReset().mockResolvedValue(null);
  tasks.list.mockReturnValue({
    data: scheduled
      ? [
          {
            id: 'task',
            name: plan.name,
            prompt: '简报内容',
            permission: 'request_approval',
            source: 'manual',
            enabled: true,
            schedule: { kind: 'daily', time: '08:30', timezone: 'UTC' },
            resources: [{ provider: 'knowledge-subscription', id: plan.id }]
          }
        ]
      : []
  });
  tasks.runs.mockReturnValue({
    data: [
      { id: 'unrelated', taskId: 'other', status: 'succeeded', sessionId: 'unrelated-session' },
      {
        id: 'recent',
        taskId: 'task',
        status: 'succeeded',
        agentExecutionId: 'result',
        sessionId: 'report-session'
      }
    ]
  });
  render(
    <QueryClientProvider client={new QueryClient()}>
      <MemoryRouter
        initialEntries={[
          '/market/plugins?knowledgeView=' + (firstUse ? 'manage-sources' : 'plans')
        ]}
      >
        <KnowledgeWorkspace
          directory={{ plans: firstUse ? [] : [plan], sources: plan.sources, videoAvailable }}
          {...(!firstUse && { plan })}
          canSchedule={!firstUse}
          select={vi.fn()}
          start={start}
          sources={vi.fn()}
          saveSources={vi.fn()}
          saving={false}
          error=""
        />
        <Route />
      </MemoryRouter>
    </QueryClientProvider>
  );
  return start;
}

it('opens source selection from the catalog and passes the choice to a new draft', async () => {
  const start = mount(false, false, true);
  const drawer = within(await screen.findByRole('dialog', { name: '管理来源' }));
  fireEvent.click(drawer.getByText('技术新闻'));
  expect(start).not.toHaveBeenCalled();
  fireEvent.click(drawer.getByRole('button', { name: '完成' }));
  expect(start).toHaveBeenCalledWith(undefined, { name: '', focus: '', sources: ['技术新闻'] });
  expect(tasks.create).not.toHaveBeenCalled();
});

it('opens only the selected plan in a chat and preserves the return path', () => {
  mount(false);
  fireEvent.click(screen.getByRole('button', { name: '在会话中使用' }));
  const route = JSON.parse(screen.getByLabelText('route').textContent!);
  expect(route.path).toBe('/session');
  expect(route.state.sessionReturnTo).toBe('/market/plugins?knowledgeView=plans');
  expect(route.state.sessionPlugins).toEqual([knowledgePlanSelection(plan.id)]);
  expect(route.state.launchPrompt).toContain(plan.name);
});
it('does not launch video generation when the host cannot render video', async () => {
  mount(false);
  fireEvent.click(screen.getByRole('button', { name: '制作视频' }));
  const dialog = within(await screen.findByRole('dialog'));
  expect(dialog.getByRole('button', { name: '带到会话制作' }).hasAttribute('disabled')).toBe(true);
  expect(tasks.create).not.toHaveBeenCalled();
});
it('saves a paused schedule only after explicit action and without elevated permissions', async () => {
  mount(false);
  fireEvent.click(screen.getByRole('button', { name: '管理订阅计划' }));
  const save = await screen.findByRole('button', { name: '保存定时任务' });
  expect(tasks.create).not.toHaveBeenCalled();
  fireEvent.click(save);
  expect(tasks.create).toHaveBeenCalledWith(
    expect.objectContaining({
      resources: [{ provider: 'knowledge-subscription', id: plan.id }],
      permission: 'request_approval',
      enabled: false,
      schedule: expect.objectContaining({
        kind: 'weekly',
        weekdays: [1, 2, 3, 4, 5],
        time: '08:30'
      })
    })
  );
});
it('shows only the selected task’s report and returns to its delivery conversation', () => {
  mount(true, true);
  expect(screen.getByText('本期技术简报')).toBeTruthy();
  expect(screen.getByRole('link', { name: '在会话中打开' }).getAttribute('href')).toEqual(
    '/session/report-session'
  );
});

it.each([true, false])(
  'prefills an editable video request for the selected brief, delivery=%s',
  async (scheduled) => {
    mount(true, scheduled);
    fireEvent.click(screen.getByRole('button', { name: '制作视频' }));
    const dialog = within(await screen.findByRole('dialog'));
    await dialog.findByText('本机已就绪');
    fireEvent.click(dialog.getByRole('button', { name: '带到会话制作' }));
    const route = JSON.parse(screen.getByLabelText('route').textContent!);
    expect(route.path).toEqual(scheduled ? '/session/report-session' : '/session');
    expect(route.state.sessionPlugins).toEqual([knowledgePlanSelection(plan.id)]);
    expect(route.state.launchPrompt).toContain(scheduled ? '本会话最近交付的简报' : plan.name);
    expect(route.state.launchPrompt).toContain('视频');
    expect(tasks.create).not.toHaveBeenCalled();
  }
);

it('keeps an unverified narration voice from starting a video', async () => {
  mount(true);
  speech.mockResolvedValue({
    provider: 'gateway-tts',
    modelId: 'speaker',
    voice: 'voice',
    verified: false
  });
  fireEvent.click(screen.getByRole('button', { name: '制作视频' }));
  const dialog = within(await screen.findByRole('dialog'));
  await dialog.findByText('配音未就绪');
  expect(dialog.getByRole('button', { name: '带到会话制作' }).hasAttribute('disabled')).toBe(true);
  expect(dialog.getByRole('link', { name: '本机运行配置' })).toBeTruthy();
});
it('can retry voice settings and request a new portrait brief without altering the saved plan', async () => {
  mount(true, true);
  speech.mockRejectedValueOnce(new Error('offline'));
  fireEvent.click(screen.getByRole('button', { name: '制作视频' }));
  const dialog = within(await screen.findByRole('dialog'));
  fireEvent.click(await dialog.findByRole('button', { name: '重试' }));
  await dialog.findByText('本机已就绪');
  const select = async (name: string, option: string) => {
    fireEvent.mouseDown(dialog.getByRole('combobox', { name }));
    const item = await screen.findByText(option, { selector: '.ant-select-item-option-content' });
    fireEvent.click(item);
    await waitFor(() =>
      expect(dialog.getByRole('combobox', { name }).getAttribute('aria-expanded')).toBe('false')
    );
  };
  await select('制作内容', '在新会话中生成简报');
  await select('画幅', '竖版 9:16');
  fireEvent.click(dialog.getByRole('button', { name: '带到会话制作' }));
  const route = JSON.parse(screen.getByLabelText('route').textContent!);
  expect(route.path).toBe('/session');
  expect(route.state.launchPrompt).toContain('竖版视频');
  expect(route.state.launchPrompt).toContain(plan.name);
  expect(plan.orientation).toBe('follow');
});
