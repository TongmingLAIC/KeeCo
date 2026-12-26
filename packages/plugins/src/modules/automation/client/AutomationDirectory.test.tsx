import { render, screen, within } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { expect, it } from 'vitest';
import { RunList, TaskTable } from './AutomationDirectory';
import type { AutomationRunRecord, AutomationTask } from './automationTaskModel';

function showTask(task: AutomationTask) {
  render(
    <MemoryRouter>
      <TaskTable tasks={[task]} detailPath={(id) => '/automations/' + id} />
    </MemoryRouter>
  );
  return within(screen.getByRole('region', { name: '已安排任务列表' })).getByRole('table');
}

function show(run: AutomationRunRecord) {
  render(
    <MemoryRouter>
      <RunList runs={[run]} runPath={(id) => '/automations/runs/' + id} />
    </MemoryRouter>
  );
  return screen.getByRole('table', { name: '运行记录' });
}

it('keeps the recorded reason on a failed or skipped run row', () => {
  // The mobile runs list, the compact panel and the run detail all show
  // run.reason for a failed/skipped run; the desktop table must not drop it.
  const table = show({
    id: 'run',
    automationId: 'task',
    automationName: '每周简报',
    status: 'failed',
    scheduledAt: '2026-11-13T00:00:00Z',
    reason: '模型调用超时'
  });
  expect(within(table).getByText('模型调用超时')).toBeTruthy();
});

it('dates when the task last ran, not only when it will next run', () => {
  // The mobile list, the compact panel and the task detail all show 上次执行;
  // next-vs-last execution is a paired field, so the directory table must keep
  // the last run too instead of dropping it for the next due time alone.
  const table = showTask({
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
  });
  expect(table.querySelector('time[datetime="2026-09-06T09:00:00Z"]')).not.toBeNull();
});

it('states the schedule zone when a task fires in a different zone from the device', () => {
  const table = showTask({
    id: 'task-1',
    name: '每日简报',
    prompt: '整理今日重点',
    modelId: 'auto',
    permission: '帮我批准',
    frequency: { kind: 'daily', time: '09:00', timezone: 'UTC' },
    enabled: false,
    source: 'manual',
    notifyOnCompletion: false,
    createdAt: '2026-09-05T08:00:00Z',
    updatedAt: '2026-09-06T08:00:00Z'
  });
  expect(within(table).getAllByText('每天 09:00（协调世界时 · UTC+00:00）')).toHaveLength(2);
});
