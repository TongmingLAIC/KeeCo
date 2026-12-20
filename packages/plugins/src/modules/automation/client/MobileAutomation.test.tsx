// @vitest-environment jsdom
import { cleanup, render } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { afterEach, expect, it, vi } from 'vitest';
import type { AutomationRunRecord } from './automationTaskModel';
import { executionTime } from './AutomationDirectory';
import { MobileRuns } from './MobileAutomation';

vi.mock('@keeco/shared/auth', () => ({
  useAuth: () => ({ status: 'authenticated', user: { kind: 'local-owner', ownerId: 'owner' } })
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
