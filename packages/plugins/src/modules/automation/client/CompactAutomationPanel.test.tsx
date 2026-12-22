// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { AutomationTask } from './api';
import { AutomationUIHostContext, type AutomationUIHost } from './host';
import { CompactAutomationPanel } from './CompactAutomationPanel';
import { nextOccurrenceText } from './AutomationDirectory';
import { fromAutomationTaskWire } from './automationTaskModel';

const state = vi.hoisted(() => ({
  tasks: [] as unknown[],
  runs: [] as unknown[]
}));
vi.mock('@keeco/plugins/automation/client/hooks', () => ({
  useAutomationTasks: () => ({
    data: state.tasks,
    isLoading: false,
    error: null,
    refetch: vi.fn()
  }),
  useAutomationRuns: () => ({
    data: state.runs,
    isLoading: false,
    error: null,
    refetch: vi.fn()
  })
}));
vi.mock('@keeco/shared/auth', () => ({
  useAuth: () => ({ status: 'authenticated', user: { kind: 'local-owner', ownerId: 'owner' } })
}));
vi.mock('@keeco/plugins/kee/client/taskRequirement', () => ({
  presentKeeTaskRequirement: (requirement: string) => 'PRESENTED:' + requirement
}));

beforeEach(() => {
  state.tasks = [];
  state.runs = [];
});
afterEach(cleanup);

const task = (id: string, name: string, extra: Partial<AutomationTask> = {}): AutomationTask => ({
  id,
  tenantId: 'tenant',
  name,
  prompt: '',
  permission: 'request_approval',
  schedule: { kind: 'daily', time: '09:00', timezone: 'Asia/Shanghai' },
  enabled: true,
  source: 'manual',
  createdAt: '2026-11-01T00:00:00.000Z',
  updatedAt: '2026-11-01T00:00:00.000Z',
  ...extra
});

const host = {
  Frame: ({
    children,
    sections,
    onChange
  }: {
    children: React.ReactNode;
    sections: { value: string; label: string }[];
    onChange: (value: string) => void;
  }) => (
    <div>
      {sections.map((section) => (
        <button key={section.value} onClick={() => onChange(section.value)}>
          {section.label}
        </button>
      ))}
      {children}
    </div>
  ),
  QueryMessage: ({ children }: { children: React.ReactNode }) => <div>{children}</div>
} as unknown as AutomationUIHost;

function show() {
  return render(
    <MemoryRouter>
      <AutomationUIHostContext.Provider value={host}>
        <CompactAutomationPanel onLocationChange={() => {}} />
      </AutomationUIHostContext.Provider>
    </MemoryRouter>
  );
}

it('presents the task requirement in the compact preview, matching the desktop detail', () => {
  state.tasks = [task('task-1', '每周简报', { prompt: '整理本周进展' })];
  show();
  // The desktop detail shows presentKeeTaskRequirement(task.prompt) so the Kee
  // attention template boilerplate is stripped; the compact preview must not
  // dump the raw prompt.
  fireEvent.click(screen.getByRole('button', { name: /每周简报/ }));
  expect(screen.getByText('PRESENTED:整理本周进展')).toBeTruthy();
});

it('shows the task permission in the compact detail, matching the desktop detail', () => {
  state.tasks = [task('task-1', '每周简报', { permission: 'request_approval' })];
  show();
  fireEvent.click(screen.getByRole('button', { name: /每周简报/ }));
  // The desktop detail shows 访问权限 via interfaceCopy(task.permission) and the
  // mobile banner shows 执行权限; the compact detail must not drop how the task
  // may act on the owner's behalf.
  expect(screen.getByText(/请求批准/)).toBeTruthy();
});

it('dates when a change task last checked its source in the compact detail, matching the desktop detail', () => {
  const checkedAt = '2026-12-20T01:30:00.000Z';
  state.tasks = [
    task('task-1', '变更监听', {
      schedule: { kind: 'change', source: 'feishu', timezone: 'Asia/Shanghai' },
      observation: { status: 'waiting', checkedAt }
    })
  ];
  show();
  fireEvent.click(screen.getByRole('button', { name: /变更监听/ }));
  // The desktop detail dates the last source check for a change task; the
  // compact detail must not leave the wait undated.
  expect(window.document.querySelector(`time[datetime="${checkedAt}"]`)).not.toBeNull();
});

it('shows the schedule timezone in the compact detail, matching the desktop detail', () => {
  state.tasks = [
    task('task-1', '每周简报', {
      schedule: { kind: 'daily', time: '09:00', timezone: 'America/New_York' }
    })
  ];
  show();
  fireEvent.click(screen.getByRole('button', { name: /每周简报/ }));
  // The desktop detail names the schedule timezone (e.g. 每天 09:00 in
  // America/New_York); the compact detail must not drop which zone it fires in.
  expect(screen.getByText(/America\/New_York|纽约|美东/)).toBeTruthy();
});

it('names the execution target in the compact detail, matching the desktop detail', () => {
  state.tasks = [task('task-1', '每周简报', { agentId: 'agent-1' })];
  show();
  fireEvent.click(screen.getByRole('button', { name: /每周简报/ }));
  // The desktop detail shows 执行智能体 (resourceNames/agentName, else a labelled
  // fallback); the compact detail must not drop which target runs the task.
  expect(screen.getByText(/执行智能体|插件方案/)).toBeTruthy();
});

it('shows how the task was created in the compact detail, matching the desktop detail', () => {
  state.tasks = [task('task-1', '每周简报', { source: 'agent_authored' })];
  show();
  fireEvent.click(screen.getByRole('button', { name: /每周简报/ }));
  // The desktop detail names 来源 (手动/对话/智能体创建); the compact detail must
  // not drop how the task came to exist.
  expect(screen.getByText(/智能体创建/)).toBeTruthy();
});

it('shows a pinned model in the compact detail, matching the desktop detail', () => {
  state.tasks = [task('task-1', '每周简报', { modelId: 'gpt-x' })];
  show();
  fireEvent.click(screen.getByRole('button', { name: /每周简报/ }));
  // The desktop detail and mobile manage sheet show the model when it is not
  // 'auto'; the compact detail must not drop a pinned model.
  expect(screen.getByText(/模型 · gpt-x/)).toBeTruthy();
});

it('shows the completion notification state in the compact detail, matching the desktop detail', () => {
  state.tasks = [task('task-1', '每周简报', { notifyOnCompletion: true })];
  show();
  fireEvent.click(screen.getByRole('button', { name: /每周简报/ }));
  // The desktop detail shows 完成后通知 (已开启/已关闭) and the mobile manage
  // sheet repeats it; the compact detail must not drop whether the owner is
  // notified.
  expect(screen.getByText(/完成后通知/)).toBeTruthy();
});

it('shows when a task runs next in the compact preview, matching the home panel and desktop table', () => {
  const wire = task('task-1', '每周简报', { nextDueAt: '2026-12-25T01:00:00.000Z' });
  state.tasks = [wire];
  show();
  // The home automation panel and the desktop table both surface the next
  // occurrence; the compact preview row must not leave it out.
  expect(screen.getByText(nextOccurrenceText(fromAutomationTaskWire(wire)))).toBeTruthy();
});

it('dates the last run in the compact detail, matching the desktop detail', () => {
  state.tasks = [task('task-1', '每周简报', { lastRunAt: '2026-12-18T01:00:00.000Z' })];
  show();
  fireEvent.click(screen.getByRole('button', { name: /每周简报/ }));
  // The desktop detail and mobile list both surface lastRunAt; the compact
  // detail must not drop when the task last executed.
  expect(window.document.querySelector('time[datetime="2026-12-18T01:00:00.000Z"]')).not.toBeNull();
});

it('shows why a run failed or was skipped in the compact runs list, matching the desktop', () => {
  state.tasks = [task('task-1', '每周简报')];
  state.runs = [
    {
      id: 'run',
      tenantId: 'tenant',
      taskId: 'task-1',
      status: 'skipped',
      reason: 'task_paused',
      scheduledAt: '2026-12-20T01:00:00.000Z',
      createdAt: '2026-12-20T01:00:00.000Z'
    }
  ];
  show();
  fireEvent.click(screen.getByRole('button', { name: '运行记录' }));
  // The desktop AutomationResult shows run.reason for a failed/skipped run; the
  // compact runs list must not leave the reason unexplained.
  expect(screen.getByText(/任务已暂停，本次执行已跳过/)).toBeTruthy();
});

it('keeps the execution time of a finishedAt-only run in the compact runs list', () => {
  state.tasks = [task('task-1', '每周简报')];
  state.runs = [
    {
      id: 'run',
      tenantId: 'tenant',
      taskId: 'task-1',
      status: 'succeeded',
      scheduledAt: '2026-12-20T01:00:00.000Z',
      finishedAt: '2026-12-20T01:02:30.000Z',
      createdAt: '2026-12-20T01:00:00.000Z'
    }
  ];
  show();
  fireEvent.click(screen.getByRole('button', { name: '运行记录' }));
  // The desktop detail guards on startedAt||finishedAt; the compact runs list
  // must not drop a finishedAt-only run's execution time.
  expect(window.document.querySelector('time[datetime="2026-12-20T01:02:30.000Z"]')).not.toBeNull();
});

it('shows when a run executed in the compact runs list, matching the desktop run table', () => {
  state.tasks = [task('task-1', '每周简报')];
  state.runs = [
    {
      id: 'run',
      tenantId: 'tenant',
      taskId: 'task-1',
      status: 'succeeded',
      scheduledAt: '2026-12-20T01:00:00.000Z',
      startedAt: '2026-12-20T01:00:05.000Z',
      finishedAt: '2026-12-20T01:02:30.000Z',
      createdAt: '2026-12-20T01:00:00.000Z'
    }
  ];
  show();
  fireEvent.click(screen.getByRole('button', { name: '运行记录' }));
  // The desktop run table has an 执行时间 column from startedAt/finishedAt; the
  // compact runs list must not drop when the run actually executed.
  expect(window.document.querySelector('time[datetime="2026-12-20T01:00:05.000Z"]')).not.toBeNull();
});

it('dates when the task was created in the compact detail, matching the desktop detail', () => {
  state.tasks = [
    task('task-1', '每周简报', {
      createdAt: '2026-11-05T03:00:00.000Z',
      updatedAt: '2026-11-05T03:00:00.000Z'
    })
  ];
  show();
  fireEvent.click(screen.getByRole('button', { name: /每周简报/ }));
  // The desktop detail and mobile list both surface createdAt (创建于); the
  // compact detail must not drop when the task was created.
  expect(window.document.querySelector('time[datetime="2026-11-05T03:00:00.000Z"]')).not.toBeNull();
});

it('shows when the task was last edited in the compact detail, matching the desktop detail', () => {
  state.tasks = [
    task('task-1', '每周简报', {
      createdAt: '2026-11-05T03:00:00.000Z',
      updatedAt: '2026-11-09T08:15:00.000Z'
    })
  ];
  show();
  fireEvent.click(screen.getByRole('button', { name: /每周简报/ }));
  // The desktop detail surfaces 更新于 when updatedAt differs from createdAt; the
  // compact detail must not drop when the task was last edited.
  expect(window.document.querySelector('time[datetime="2026-11-09T08:15:00.000Z"]')).not.toBeNull();
});

it('shows when the task runs next in the compact detail, matching the desktop detail', () => {
  const wire = task('task-1', '每周简报', { nextDueAt: '2026-12-25T01:00:00.000Z' });
  state.tasks = [wire];
  show();
  // The list row and the desktop detail both surface the next occurrence; the
  // selected detail must not drop it once a task is opened.
  fireEvent.click(screen.getByRole('button', { name: /每周简报/ }));
  expect(screen.getByText(nextOccurrenceText(fromAutomationTaskWire(wire)))).toBeTruthy();
});

it('marks a run awaiting the owner in the compact runs list, matching the desktop run list', () => {
  state.runs = [
    {
      id: 'run',
      tenantId: 'tenant',
      taskId: 'task-1',
      status: 'succeeded',
      scheduledAt: '2026-12-20T01:00:00.000Z',
      pendingInteraction: true,
      createdAt: '2026-12-20T01:00:00.000Z'
    }
  ];
  show();
  fireEvent.click(screen.getByRole('button', { name: '运行记录' }));
  // The desktop RunStatus and the mobile run list both surface "待你处理"
  // for a run with pendingInteraction; the compact runs list must not show a
  // plain "已完成" that hides the fact the owner still has to act.
  expect(screen.getByText(/待你处理/)).toBeTruthy();
});

it('links the source conversation in the compact detail, matching the desktop detail', () => {
  state.tasks = [
    task('task-1', '每周简报', {
      creationSession: { id: 'session-7', title: '周会纪要整理' }
    })
  ];
  show();
  fireEvent.click(screen.getByRole('button', { name: /每周简报/ }));
  // The desktop detail and the mobile settings both link the conversation that
  // created the task; the compact detail must not drop that source session.
  const link = screen.getByRole('link', { name: /周会纪要整理/ });
  expect(link.getAttribute('href')).toBe('/session/session-7');
});
