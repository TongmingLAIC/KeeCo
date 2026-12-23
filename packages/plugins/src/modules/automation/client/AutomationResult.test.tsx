import { fireEvent, render, screen } from '@testing-library/react';
import { expect, it, vi } from 'vitest';
import { MemoryRouter } from 'react-router-dom';
import { ConfigProvider } from '@keeco/components/basic';
import { AutomationResult, AutomationRunDetail } from './AutomationResult';
import { AutomationUIHostContext, type AutomationUIHost } from './host';
import type { AutomationRunRecord } from './automationTaskModel';
const result = vi.hoisted(() => ({
  data: {
    payload: null as unknown,
    reports: [] as { artifactId: string; title: string; previewUrl: string; downloadUrl: string }[]
  }
}));
vi.mock('@keeco/plugins/sessions/client/hooks/executions', () => ({
  useAgentExecutionResult: () => ({ ...result, isLoading: false, error: null, refetch: vi.fn() })
}));
const run = {
  id: 'run',
  automationId: 'task',
  automationName: '每周简报',
  status: 'succeeded',
  scheduledAt: '2026-11-13T00:00:00Z',
  executionId: 'execution'
} satisfies AutomationRunRecord;
function show(payload: unknown, reports: typeof result.data.reports = []) {
  result.data = { payload, reports };
  render(
    <ConfigProvider theme={{ token: { motion: false } }}>
      <AutomationUIHostContext.Provider
        value={{ MessageText: ({ text }) => <p>{text}</p> } as AutomationUIHost}
      >
        <AutomationResult run={run} />
      </AutomationUIHostContext.Provider>
    </ConfigProvider>
  );
}
it('keeps structured results available behind an explicit disclosure', () => {
  show({ total: 3, completed: true });
  const details = screen.getByText('查看原始结果').closest('details')!;
  expect(details.open).toBe(false);
  fireEvent.click(screen.getByText('查看原始结果'));
  expect(details.open).toBe(true);
  expect(details.textContent).toContain('"total": 3');
});
it('preserves a zero result instead of treating it as missing', () => {
  show(0);
  expect(screen.getByText('0')).toBeTruthy();
  expect(screen.queryByText('本次任务没有生成可展示的内容')).toBeNull();
});
it('explains an empty result without displaying null', () => {
  show(null);
  expect(screen.getByText('本次任务没有生成可展示的内容')).toBeTruthy();
  expect(screen.queryByText('null')).toBeNull();
});

it('names the schedule timezone of a timed run, as the task detail does', () => {
  const timed: AutomationRunRecord = {
    ...run,
    frequency: { kind: 'daily', time: '09:00', timezone: 'America/New_York' }
  };
  render(
    <ConfigProvider theme={{ token: { motion: false } }}>
      <MemoryRouter>
        <AutomationRunDetail run={timed} taskPath="/tasks/task" />
      </MemoryRouter>
    </ConfigProvider>
  );
  // The task detail names 时区 for a timed task; the run detail must not drop the
  // zone the schedule fired in, leaving only the wall-clock condition.
  expect(screen.getByText('时区')).toBeTruthy();
  expect(screen.getByText(/纽约|New_York|America/)).toBeTruthy();
});

it('opens a saved report in the current window and keeps its download available', async () => {
  const saved = {
    artifactId: 'report',
    title: '简报',
    previewUrl: '/api/v1/reports/report/preview',
    downloadUrl: '/api/v1/reports/report/download'
  };
  show(null, [saved]);
  fireEvent.click(screen.getByRole('link', { name: '简报' }));
  expect(await screen.findByRole('dialog', { name: '简报' })).toBeTruthy();
  expect(screen.getByTitle('简报').getAttribute('src')).toBe(saved.previewUrl);
  expect(screen.getByRole('link', { name: '下载报告', hidden: true }).getAttribute('href')).toBe(
    saved.downloadUrl
  );
});
