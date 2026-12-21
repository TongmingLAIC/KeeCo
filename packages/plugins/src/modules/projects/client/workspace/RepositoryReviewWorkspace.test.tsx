import { cleanup, render, screen } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { afterEach, expect, it, vi } from 'vitest';
import type { RepositoryReviewReference } from '@keeco/contracts';
import { apiGet } from '@keeco/shared/api';
import { RepositoryReviewWorkspace } from './RepositoryReviewWorkspace';
vi.mock('@keeco/shared/api', () => ({ apiGet: vi.fn(), apiCommand: vi.fn() }));
const reference: RepositoryReviewReference = {
  provider: 'github',
  connectionId: '0b3d8a8e-7c4a-7f5a-9e2b-1a2b3c4d5e6f',
  owner: 'owner',
  repo: 'app',
  number: 7
};
afterEach(() => {
  cleanup();
  vi.clearAllMocks();
});
it('shows when a reviewed pull request was last updated', async () => {
  vi.mocked(apiGet).mockImplementation(async (path) =>
    path.includes('pull-files')
      ? { files: [], page: 1, hasMore: false, incomplete: false }
      : {
          pull: {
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
        }
  );
  render(
    <QueryClientProvider
      client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}
    >
      <RepositoryReviewWorkspace reference={reference} />
    </QueryClientProvider>
  );
  await screen.findByText('修复保存行为');
  expect(document.querySelector('time[datetime="2026-11-02T03:04:00.000Z"]')).not.toBeNull();
});

it('names the pull request author even when it has no description', async () => {
  vi.mocked(apiGet).mockImplementation(async (path) =>
    path.includes('pull-files')
      ? { files: [], page: 1, hasMore: false, incomplete: false }
      : {
          pull: {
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
        }
  );
  render(
    <QueryClientProvider
      client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}
    >
      <RepositoryReviewWorkspace reference={reference} />
    </QueryClientProvider>
  );
  // The pull list always shows the author; the review detail nested it inside
  // the description disclosure, so an empty body silently dropped it.
  await screen.findByText('修复保存行为');
  expect(screen.getByText(/alice/)).toBeTruthy();
});
