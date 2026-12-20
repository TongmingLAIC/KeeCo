import { cleanup, render, screen } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { MemoryRouter } from 'react-router-dom';
import { afterEach, expect, it, vi } from 'vitest';
import type { MeetingCatalog } from '@keeco/contracts';
import MeetingRecordsPage from './MeetingRecordsPage';

vi.mock('@keeco/shared/hooks/useMobileForm', () => ({ useMobileForm: () => false }));
vi.mock('@keeco/shared/auth', () => ({
  useAuth: () => ({ user: { id: 'owner', accountId: 'owner', tenantId: 'tenant' } })
}));
vi.mock('@keeco/shared/systemAppearance/homeRecentUsage', () => ({
  useRecordHomeWorkspace: () => {}
}));
vi.mock('@keeco/plugins/projects/client/projectApi', () => ({
  listProjects: async () => ({ available: true, projects: [] })
}));
const catalog: MeetingCatalog = {
  items: [
    {
      sessionId: 'session',
      title: '季度复盘会',
      createdAt: '2026-10-20T00:00:00.000Z',
      updatedAt: '2026-10-22T08:30:00.000Z',
      status: '已整理'
    }
  ]
};
vi.mock('@keeco/shared/api/client', () => ({
  apiGet: vi.fn(async () => catalog)
}));

afterEach(cleanup);

it('shows when a meeting was last re-processed, not only when it started', async () => {
  render(
    <QueryClientProvider
      client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}
    >
      <MemoryRouter>
        <MeetingRecordsPage />
      </MemoryRouter>
    </QueryClientProvider>
  );
  await screen.findByText('季度复盘会');
  // The catalog bumps updatedAt on every re-analysis; showing only createdAt makes
  // a re-processed meeting look untouched. Surface the later time too.
  expect(document.querySelector('time[datetime="2026-10-22T08:30:00.000Z"]')).not.toBeNull();
});
