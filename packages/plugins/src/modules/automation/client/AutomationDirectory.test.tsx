import { render, screen, within } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { expect, it } from 'vitest';
import { RunList } from './AutomationDirectory';
import type { AutomationRunRecord } from './automationTaskModel';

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
