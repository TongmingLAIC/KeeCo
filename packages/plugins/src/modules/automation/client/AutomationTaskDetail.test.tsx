import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { cleanup, render, screen } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { MemoryRouter } from 'react-router-dom';
import { ConfigProvider } from '@keeco/components/basic';
import { AutomationTaskDetail } from './AutomationTaskDetail';
import type { AutomationTask } from './automationTaskModel';

vi.mock('@keeco/shared/auth', () => ({
  useAuth: () => ({ status: 'authenticated', user: { kind: 'local-owner', ownerId: 'owner' } })
}));
vi.mock('@keeco/plugins/projects/client/projectApi', () => ({
  listProjects: vi.fn(async () => ({
    available: true,
    projects: [{ id: 'proj-1', name: '工程项目', lifecycle: 'active' }]
  }))
}));

const task = {
  id: 'task-1',
  name: '每周简报',
  prompt: '整理本周进展',
  modelId: 'auto',
  permission: '帮我批准',
  frequency: { kind: 'weekly', time: '09:00', weekdays: [1], timezone: 'Asia/Shanghai' },
  enabled: true,
  source: 'manual',
  notifyOnCompletion: false,
  createdAt: '2026-09-05T08:00:00Z',
  updatedAt: '2026-09-06T08:00:00Z',
  lastRunAt: '2026-09-06T09:00:00Z'
} satisfies AutomationTask;

function show(override: Partial<AutomationTask> = {}) {
  return render(
    <QueryClientProvider
      client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}
    >
      <ConfigProvider theme={{ token: { motion: false } }}>
        <MemoryRouter>
          <AutomationTaskDetail
            task={{ ...task, ...override }}
            runPath={(id) => `/runs/${id}`}
            runs={[]}
            runsLoading={false}
            runsError={null}
            runsRetry={vi.fn()}
            changing={false}
            onEdit={vi.fn()}
            onToggleEnabled={vi.fn()}
            onRemove={vi.fn()}
            allRunsPath="/runs"
            onEnablementNotice={vi.fn()}
          />
        </MemoryRouter>
      </ConfigProvider>
    </QueryClientProvider>
  );
}
afterEach(cleanup);

it('shows when the task was created, as the directory list does', () => {
  const { container } = show();
  const term = [...container.querySelectorAll('dt')].find((node) => node.textContent === '创建于');
  expect(term).toBeTruthy();
  const time = term!.nextElementSibling?.querySelector('time');
  expect(time?.getAttribute('datetime')).toBe(task.createdAt);
  expect(time?.textContent?.trim()).toBeTruthy();
});

it('shows when the task last ran, which the detail used to omit', () => {
  const { container } = show();
  const term = [...container.querySelectorAll('dt')].find(
    (node) => node.textContent === '上次执行'
  );
  expect(term).toBeTruthy();
  const time = term!.nextElementSibling?.querySelector('time');
  expect(time?.getAttribute('datetime')).toBe(task.lastRunAt);
});

it('says a task has not run yet when it carries no last run', () => {
  const { container } = show({ lastRunAt: undefined });
  const term = [...container.querySelectorAll('dt')].find(
    (node) => node.textContent === '上次执行'
  );
  expect(term).toBeTruthy();
  expect(term!.nextElementSibling?.textContent).toBe('尚未执行');
});

it('names the owning project in the detail, matching the mobile banner', async () => {
  const { container } = show({ projectId: 'proj-1' });
  // The mobile banner names the owning project; the desktop detail must not
  // drop which project the task belongs to.
  const term = [...container.querySelectorAll('dt')].find(
    (node) => node.textContent === '所属项目'
  );
  expect(term).toBeTruthy();
  await screen.findByText('工程项目');
  expect(term!.nextElementSibling?.textContent).toBe('工程项目');
});

it('shows how the task was created, as the directory list does', () => {
  const { container } = show({ source: 'agent_authored' });
  // The directory list surfaces the task source (手动/对话/智能体创建); the
  // detail must not drop it once the task is opened.
  const term = [...container.querySelectorAll('dt')].find((node) => node.textContent === '来源');
  expect(term).toBeTruthy();
  expect(term!.nextElementSibling?.textContent).toBe('智能体创建');
});

it('links the source session of a conversation-created task, as the directory list does', () => {
  const { container } = show({
    source: 'conversation',
    creationSession: { id: 'session-1', title: '创建它的会话' }
  });
  // The directory list surfaces the conversation that created the task; the
  // detail must not drop it once the task is opened.
  const term = [...container.querySelectorAll('dt')].find(
    (node) => node.textContent === '来源会话'
  );
  expect(term).toBeTruthy();
  const link = term!.nextElementSibling?.querySelector('a');
  expect(link?.getAttribute('href')).toBe('/session/session-1');
  expect(link?.textContent).toBe('创建它的会话');
});

it('shows when a change-triggered task last checked its source', () => {
  const checkedAt = '2026-12-20T01:30:00.000Z';
  const { container } = show({
    frequency: { kind: 'change', source: 'feishu', timezone: 'Asia/Shanghai', time: '09:00' },
    observation: { status: 'waiting', checkedAt }
  });
  // A change task's "下次执行" only says it is waiting on the source; the engine
  // records when it last checked, and the detail must surface that freshness.
  const term = [...container.querySelectorAll('dt')].find(
    (node) => node.textContent === '下次执行'
  );
  expect(term).toBeTruthy();
  const time = term!.nextElementSibling?.querySelector('time');
  expect(time?.getAttribute('datetime')).toBe(checkedAt);
});
