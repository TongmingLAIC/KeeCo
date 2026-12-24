// @vitest-environment jsdom
import { cleanup, render } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { MemoryRouter } from 'react-router-dom';
import { afterEach, expect, it, vi } from 'vitest';
import type { AutomationRunRecord, AutomationTask } from './automationTaskModel';
import { executionTime } from './AutomationDirectory';
import { MobileRuns, MobileTaskSettings } from './MobileAutomation';

vi.mock('@keeco/shared/auth', () => ({
  useAuth: () => ({ status: 'authenticated', user: { kind: 'local-owner', ownerId: 'owner' } })
}));
vi.mock('@keeco/plugins/kee/client/taskRequirement', () => ({
  presentKeeTaskRequirement: (requirement: string) => 'PRESENTED:' + requirement
}));
afterEach(cleanup);

const run = {
  id: 'run',
  automationId: 'task',
  automationName: '每周简报',
  status: 'succeeded',
  scheduledAt: '2026-11-13T09:00:00Z',
  startedAt: '2026-11-13T09:00:05Z',
  finishedAt: '2026-11-13T09:02:35Z'
} satisfies AutomationRunRecord;

it('keeps a run’s actual execution time on the phone, matching the desktop run list', () => {
  const { container } = render(
    <MemoryRouter>
      <MobileRuns
        tasks={[]}
        runs={[run]}
        runPath={(id) => `/automations/runs/${id}`}
        detailPath={(id) => `/automations/${id}`}
        avatar={() => undefined}
      />
    </MemoryRouter>
  );
  const link = container.querySelector('.mobile-automation-runs a');
  // The desktop run table renders executionTime (startedAt – finishedAt); the
  // phone list must keep that fact instead of showing only the scheduled time.
  expect(link?.textContent).toContain(executionTime(run));
});

it('shows why a run failed or was skipped on the phone, matching the desktop result', () => {
  const skipped: AutomationRunRecord = {
    ...run,
    status: 'skipped',
    reason: '任务已暂停，本次执行已跳过。'
  };
  const { container } = render(
    <MemoryRouter>
      <MobileRuns
        tasks={[]}
        runs={[skipped]}
        runPath={(id) => `/automations/runs/${id}`}
        detailPath={(id) => `/automations/${id}`}
        avatar={() => undefined}
      />
    </MemoryRouter>
  );
  // The desktop AutomationResult and compact runs list show run.reason for a
  // failed/skipped run; the phone list must not leave the reason unexplained.
  expect(container.querySelector('.mobile-automation-runs a')?.textContent).toContain(
    '任务已暂停，本次执行已跳过。'
  );
});

it('keeps the execution time of a finishedAt-only run on the phone', () => {
  const finished: AutomationRunRecord = {
    id: 'run-finished',
    automationId: 'task',
    automationName: '每周简报',
    status: 'succeeded',
    scheduledAt: '2026-11-13T09:00:00Z',
    finishedAt: '2026-11-13T09:02:35Z'
  };
  const { container } = render(
    <MemoryRouter>
      <MobileRuns
        tasks={[]}
        runs={[finished]}
        runPath={(id) => `/automations/runs/${id}`}
        detailPath={(id) => `/automations/${id}`}
        avatar={() => undefined}
      />
    </MemoryRouter>
  );
  // The desktop detail guards on startedAt||finishedAt and executionTime renders
  // a finishedAt-only run; the phone list must not drop that run's time.
  expect(container.querySelector('.mobile-automation-runs a')?.textContent).toContain(
    executionTime(finished)
  );
});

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
  lastRunAt: '2026-09-06T09:00:00Z',
  nextDueAt: '2026-09-08T01:00:00Z'
} satisfies AutomationTask;

it('keeps the task’s last run and creation time on the phone, matching the desktop detail', () => {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const { container } = render(
    <QueryClientProvider client={client}>
      <MemoryRouter>
        <MobileTaskSettings
          task={task}
          manage={false}
          openManage={() => {}}
          historyPath="/automations/history"
          onEdit={() => {}}
          actions={null}
        />
      </MemoryRouter>
    </QueryClientProvider>
  );
  // The desktop detail shows 下次执行, 上次执行 and 创建于; the phone settings
  // view must keep those facts instead of dropping them.
  expect(container.querySelector(`time[datetime="${task.nextDueAt}"]`)).not.toBeNull();
  expect(container.querySelector(`time[datetime="${task.lastRunAt}"]`)).not.toBeNull();
  expect(container.querySelector(`time[datetime="${task.createdAt}"]`)).not.toBeNull();
});

it('shows when the task was last edited on the phone settings, as the desktop detail does', () => {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const { container } = render(
    <QueryClientProvider client={client}>
      <MemoryRouter>
        <MobileTaskSettings
          task={task}
          manage={false}
          openManage={() => {}}
          historyPath="/automations/history"
          onEdit={() => {}}
          actions={null}
        />
      </MemoryRouter>
    </QueryClientProvider>
  );
  // The desktop detail surfaces 更新于 when the store bumps updatedAt; the phone
  // settings must not drop when the task was last edited.
  expect(container.querySelector(`time[datetime="${task.updatedAt}"]`)).not.toBeNull();
});

it('shows how the task was created on the phone settings, matching the desktop detail', () => {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const { container } = render(
    <QueryClientProvider client={client}>
      <MemoryRouter>
        <MobileTaskSettings
          task={{ ...task, source: 'agent_authored' }}
          manage={false}
          openManage={() => {}}
          historyPath="/automations/history"
          onEdit={() => {}}
          actions={null}
        />
      </MemoryRouter>
    </QueryClientProvider>
  );
  // The desktop detail names 来源 (手动/对话/智能体创建); the phone settings must
  // not drop how the task came to exist.
  expect(container.textContent).toContain('智能体创建');
});

it('links the source session of a conversation-created task on the phone, matching the desktop detail', () => {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const { container } = render(
    <QueryClientProvider client={client}>
      <MemoryRouter>
        <MobileTaskSettings
          task={{
            ...task,
            source: 'conversation',
            creationSession: { id: 'session-1', title: '创建它的会话' }
          }}
          manage={false}
          openManage={() => {}}
          historyPath="/automations/history"
          onEdit={() => {}}
          actions={null}
        />
      </MemoryRouter>
    </QueryClientProvider>
  );
  // The desktop detail links the conversation that created the task; the phone
  // settings must not drop that source session.
  const link = container.querySelector('a[href="/session/session-1"]');
  expect(link).not.toBeNull();
  expect(link?.textContent).toContain('创建它的会话');
});

it('presents the task requirement on the phone manage sheet, matching the desktop detail', () => {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  render(
    <QueryClientProvider client={client}>
      <MemoryRouter>
        <MobileTaskSettings
          task={task}
          manage
          openManage={() => {}}
          historyPath="/automations/history"
          onEdit={() => {}}
          actions={null}
        />
      </MemoryRouter>
    </QueryClientProvider>
  );
  // The desktop detail shows presentKeeTaskRequirement(task.prompt) so the Kee
  // attention template boilerplate is stripped; the phone manage sheet must not
  // dump the raw prompt. The sheet is a portal, so read from the document body.
  const text = document.querySelector('.mobile-automation-options')?.textContent ?? '';
  expect(text).toContain('PRESENTED:' + task.prompt);
});

it('shows when a change-triggered task last checked its source on the phone', () => {
  const checkedAt = '2026-12-20T01:30:00.000Z';
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const { container } = render(
    <QueryClientProvider client={client}>
      <MemoryRouter>
        <MobileTaskSettings
          task={{
            ...task,
            frequency: {
              kind: 'change',
              source: 'feishu',
              timezone: 'Asia/Shanghai',
              time: '09:00'
            },
            observation: { status: 'waiting', checkedAt }
          }}
          manage={false}
          openManage={() => {}}
          historyPath="/automations/history"
          onEdit={() => {}}
          actions={null}
        />
      </MemoryRouter>
    </QueryClientProvider>
  );
  // The desktop detail dates a change task's wait with observation.checkedAt;
  // the phone settings must keep that freshness too.
  expect(container.querySelector(`time[datetime="${checkedAt}"]`)).not.toBeNull();
});
