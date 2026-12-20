import { cleanup, render, screen } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { MemoryRouter } from 'react-router-dom';
import { ConfigProvider } from '@keeco/components/basic';
import { AutomationTaskDetail } from './AutomationTaskDetail';
import type { AutomationTask } from './automationTaskModel';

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
