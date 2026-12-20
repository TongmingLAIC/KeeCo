import { cleanup, render, screen } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { afterEach, expect, it, vi } from 'vitest';
import type { ManagedConnection, RemoteRepositoryView } from '@keeco/contracts';
import { apiGet } from '@keeco/shared/api';
import { RepositoryPullList } from './RepositoryPullList';
vi.mock('@keeco/shared/api', () => ({ apiGet: vi.fn(), apiCommand: vi.fn() }));
vi.mock('@keeco/shared/pluginUI/fileNavigation', () => ({ useProjectOpen: () => undefined }));
const connection = {
  connectionId: 'connection',
  grantedOperations: ['pull-requests', 'pull-request', 'pull-files']
} as ManagedConnection;
const repository = {
  provider: 'github',
  owner: 'owner',
  name: 'app',
  fullName: 'owner/app',
  defaultBranch: 'main',
  archived: false
} as RemoteRepositoryView;
afterEach(() => {
  cleanup();
  vi.clearAllMocks();
});
it('shows when an open pull request was last updated', async () => {
  vi.mocked(apiGet).mockResolvedValue({
    pulls: [
      {
        number: 7,
        title: '修复保存行为',
        body: '',
        bodyTruncated: false,
        state: 'open',
        draft: false,
        author: 'alice',
        webUrl: 'https://example.com/pull/7',
        updatedAt: '2026-11-02T03:04:00.000Z',
        head: { ref: 'feature/fix', sha: null },
        base: { ref: 'main', sha: null }
      }
    ],
    page: 1,
    hasMore: false
  });
  render(
    <MemoryRouter>
      <QueryClientProvider
        client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}
      >
        <RepositoryPullList repository={repository} connection={connection} onOpen={() => {}} />
      </QueryClientProvider>
    </MemoryRouter>
  );
  await screen.findByText('修复保存行为');
  expect(document.querySelector('time[datetime="2026-11-02T03:04:00.000Z"]')).not.toBeNull();
});
