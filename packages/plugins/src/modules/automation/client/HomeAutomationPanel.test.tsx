// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { AutomationTask } from './api';
import { HomeAutomationPanel } from './HomeAutomationPanel';

const state = vi.hoisted(() => ({
  tasks: [] as unknown[],
  query: undefined as { enabled?: boolean } | undefined,
  status: { isLoading: false, error: null as unknown, isFetching: false, refetch: vi.fn() }
}));
vi.mock('@keeco/plugins/automation/client/hooks', () => ({
  useAutomationTasks: (options: { enabled?: boolean }) => {
    state.query = options;
    return { ...state.status, data: state.tasks };
  }
}));
vi.mock('@keeco/shared/auth', () => ({
  useAuth: () => ({ status: 'authenticated', user: { kind: 'local-owner', ownerId: 'owner' } })
}));
beforeEach(() => {
  state.tasks = [];
  state.query = undefined;
  state.status = { isLoading: false, error: null, isFetching: false, refetch: vi.fn() };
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
const show = (active = true) =>
  render(
    <MemoryRouter>
      <HomeAutomationPanel scopeKey="home:owner" active={active} />
    </MemoryRouter>
  );
const rows = () => within(screen.getByRole('list')).getAllByRole('link');

it('lists what runs next first, each row opening its own task', () => {
  state.tasks = [
    task('weekly', '周报', { enabled: false }),
    task('later', '月报', { nextDueAt: '2026-12-25T01:00:00.000Z' }),
    task('daily', '日报', { nextDueAt: '2026-11-25T01:00:00.000Z' }),
    task('memory', '记忆同步', { schedule: { kind: 'change', source: 'linkeemem' } })
  ];
  show();
  expect(state.query).toEqual({ enabled: true, retry: false });
  expect(rows().map((link) => link.getAttribute('href'))).toEqual([
    '/automations/daily',
    '/automations/later',
    '/automations/memory',
    '/automations/weekly'
  ]);
  expect(rows().map((link) => link.querySelector('.home-automation-name')?.textContent)).toEqual([
    '日报',
    '月报',
    '记忆同步',
    '周报'
  ]);
  const next = rows().map((link) => link.querySelector('.home-automation-next')?.textContent);
  expect(next[0]).not.toBe('');
  expect(next[0]).not.toBe('已暂停');
  expect(next.slice(2)).toEqual(['检查来源中', '已暂停']);
  expect(screen.queryByText('新建任务')).toBeNull();
});
it('shows five tasks at most and links the rest to the automation page', () => {
  state.tasks = Array.from({ length: 7 }, (_, index) => task(`task-${index}`, `任务 ${index + 1}`));
  show();
  expect(rows()).toHaveLength(5);
  const more = screen.getByRole('link', { name: '还有 2 个任务' });
  expect(more.getAttribute('href')).toBe('/automations');
});
it('offers to create the first task when none is scheduled', () => {
  show();
  expect(screen.getByText('还没有已安排的任务')).toBeTruthy();
  expect(screen.queryByRole('list')).toBeNull();
  expect(screen.getByRole('link', { name: '新建任务' }).getAttribute('href')).toBe(
    '/automations/new'
  );
});
it('reports a failed read with a retry and keeps the last rows out of the way', () => {
  state.status = { ...state.status, error: new Error('offline') };
  show();
  const alert = screen.getByRole('alert');
  expect(alert.textContent).toContain('自动化任务读取失败');
  fireEvent.click(within(alert).getByRole('button', { name: '重试' }));
  expect(state.status.refetch).toHaveBeenCalledTimes(1);
  expect(screen.queryByRole('list')).toBeNull();
});
it('shows a loading state without rows', () => {
  state.status = { ...state.status, isLoading: true };
  show();
  expect(screen.getByRole('status').textContent).toBe('正在加载…');
  expect(screen.queryByRole('list')).toBeNull();
});
it('stops reading while the home is out of view', () => {
  show(false);
  expect(state.query).toEqual({ enabled: false, retry: false });
});
