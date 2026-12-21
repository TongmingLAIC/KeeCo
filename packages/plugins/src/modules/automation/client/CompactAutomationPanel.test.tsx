// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { AutomationTask } from './api';
import { AutomationUIHostContext, type AutomationUIHost } from './host';
import { CompactAutomationPanel } from './CompactAutomationPanel';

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
  Frame: ({ children }: { children: React.ReactNode }) => <div>{children}</div>,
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
