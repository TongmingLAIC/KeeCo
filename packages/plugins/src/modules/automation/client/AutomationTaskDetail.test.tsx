import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { cleanup, render, screen } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { MemoryRouter } from 'react-router-dom';
import { ConfigProvider } from '@keeco/components/basic';
import { AutomationTaskDetail } from './AutomationTaskDetail';
import type { AutomationRunRecord, AutomationTask } from './automationTaskModel';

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

function show(override: Partial<AutomationTask> = {}, runs: AutomationRunRecord[] = []) {
  return render(
    <QueryClientProvider
      client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}
    >
      <ConfigProvider theme={{ token: { motion: false } }}>
        <MemoryRouter>
          <AutomationTaskDetail
            task={{ ...task, ...override }}
            runPath={(id) => `/runs/${id}`}
            runs={runs}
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

it('shows when the task was last edited, not only when it was created', () => {
  const { container } = show();
  // createdAt alone hides whether the schedule a person is reading reflects a
  // recent edit; the store bumps updatedAt on every write, so the detail must
  // surface it once it differs from the creation time.
  const term = [...container.querySelectorAll('dt')].find((node) => node.textContent === '更新于');
  expect(term).toBeTruthy();
  const time = term!.nextElementSibling?.querySelector('time');
  expect(time?.getAttribute('datetime')).toBe(task.updatedAt);
});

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

it('shows when a recent run actually executed, matching the desktop run table', () => {
  const run: AutomationRunRecord = {
    id: 'run-1',
    automationId: 'task-1',
    automationName: '每周简报',
    status: 'succeeded',
    scheduledAt: '2026-12-20T01:00:00.000Z',
    startedAt: '2026-12-20T01:00:05.000Z',
    finishedAt: '2026-12-20T01:02:30.000Z'
  };
  const { container } = show({}, [run]);
  // The desktop run table, mobile list and compact runs list all show the
  // execution time (startedAt–finishedAt); the detail's recent-run row must not
  // drop it and leave only the scheduled time.
  expect(container.querySelector('time[datetime="2026-12-20T01:00:05.000Z"]')).not.toBeNull();
});

it('shows why a recent run failed, matching the desktop run table', () => {
  const run: AutomationRunRecord = {
    id: 'run-1',
    automationId: 'task-1',
    automationName: '每周简报',
    status: 'failed',
    scheduledAt: '2026-12-20T01:00:00.000Z',
    startedAt: '2026-12-20T01:00:05.000Z',
    finishedAt: '2026-12-20T01:02:30.000Z',
    reason: '执行智能体不可用，请检查安装与授权'
  };
  show({}, [run]);
  // The desktop run table, mobile list and compact runs list all show run.reason
  // for a failed/skipped run; the detail's recent-run row must not leave it
  // unexplained.
  expect(screen.getByText('执行智能体不可用，请检查安装与授权')).toBeTruthy();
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
