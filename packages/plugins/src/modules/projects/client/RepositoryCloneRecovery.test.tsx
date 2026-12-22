import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { afterEach, expect, it, vi } from 'vitest';
import type { RepositoryCloneView } from '@keeco/contracts';
import { apiGet, apiCommand } from '@keeco/shared/api';
import { RepositoryCloneRecovery } from './RepositoryCloneRecovery';
vi.mock('@keeco/shared/api', () => ({ apiGet: vi.fn(), apiCommand: vi.fn() }));
afterEach(() => {
  cleanup();
  vi.resetAllMocks();
});
const job = {
  id: 'job',
  provider: 'github',
  connectionId: 'connection',
  repository: 'owner/repo',
  destination: '原项目'
} as RepositoryCloneView;
const review = {
  jobId: job.id,
  projectName: job.destination,
  revision: 'a'.repeat(64),
  fileCount: 4,
  totalBytes: 1024,
  unavailableReason: null
};
function show() {
  const onRecovered = vi.fn(async () => {});
  render(
    <QueryClientProvider
      client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}
    >
      <RepositoryCloneRecovery job={job} onRecovered={onRecovered} />
    </QueryClientProvider>
  );
  return onRecovered;
}
function catalog(enabled = true) {
  vi.mocked(apiGet).mockResolvedValue({
    connectors: [
      {
        connectorId: 'github',
        operations: enabled ? [{ id: 'review-clone-recovery' }, { id: 'recover-clone' }] : []
      }
    ]
  });
}
it('separates checking from confirmed recovery and preserves the exact reviewed revision', async () => {
  catalog();
  vi.mocked(apiCommand).mockImplementation(async (path) =>
    path.endsWith('/recovery-review')
      ? { recovery: review }
      : path.endsWith('/recover')
        ? { clone: { ...job, projectId: 'project' }, projectReady: true }
        : {}
  );
  const recovered = show();
  fireEvent.click(await screen.findByRole('button', { name: '检查保留的下载' }));
  expect(apiCommand).not.toHaveBeenCalled();
  fireEvent.click(screen.getByRole('button', { name: '允许并检查下载' }));
  await screen.findByText(/已核对 4 个文件/);
  expect(apiCommand).toHaveBeenNthCalledWith(1, '/api/v1/connections/connection/operations', {
    operations: ['review-clone-recovery']
  });
  expect(apiCommand).not.toHaveBeenCalledWith(
    '/api/v1/repository-clones/job/recover',
    expect.anything()
  );
  fireEvent.click(screen.getByRole('button', { name: '允许并恢复项目' }));
  await waitFor(() => expect(recovered).toHaveBeenCalledOnce());
  expect(apiCommand).toHaveBeenCalledWith('/api/v1/repository-clones/job/recover', {
    expectedRevision: review.revision,
    confirm: true
  });
});
it('shows when the retained download was created and last progressed', async () => {
  catalog();
  vi.mocked(apiCommand).mockResolvedValue({});
  const timed = {
    ...job,
    createdAt: '2026-11-02T03:04:00.000Z',
    updatedAt: '2026-11-02T05:06:07.000Z'
  } as RepositoryCloneView;
  render(
    <QueryClientProvider
      client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}
    >
      <RepositoryCloneRecovery job={timed} onRecovered={vi.fn(async () => {})} />
    </QueryClientProvider>
  );
  fireEvent.click(await screen.findByRole('button', { name: '检查保留的下载' }));
  expect(document.querySelector('time[datetime="2026-11-02T03:04:00.000Z"]')).not.toBeNull();
  expect(document.querySelector('time[datetime="2026-11-02T05:06:07.000Z"]')).not.toBeNull();
});

it('does not offer recovery for an incomplete download or a host without the capability', async () => {
  catalog(false);
  show();
  await waitFor(() => expect(apiGet).toHaveBeenCalled());
  expect(screen.queryByRole('button')).toBeNull();
  cleanup();
  catalog();
  vi.mocked(apiCommand).mockImplementation(async (path) =>
    path.endsWith('/recovery-review')
      ? { recovery: { ...review, revision: null, unavailableReason: '下载尚未完成' } }
      : {}
  );
  show();
  fireEvent.click(await screen.findByRole('button', { name: '检查保留的下载' }));
  fireEvent.click(screen.getByRole('button', { name: '允许并检查下载' }));
  await screen.findByText('下载尚未完成');
  expect(screen.queryByRole('button', { name: '允许并恢复项目' })).toBeNull();
});
it('clears a stale review and checks the original job after an uncertain publication response', async () => {
  catalog();
  vi.mocked(apiCommand).mockImplementation(async (path) => {
    if (path.endsWith('/recovery-review')) return { recovery: review };
    if (path.endsWith('/recover')) throw new Error('下载内容已变化');
    return {};
  });
  const recovered = show();
  fireEvent.click(await screen.findByRole('button', { name: '检查保留的下载' }));
  fireEvent.click(screen.getByRole('button', { name: '允许并检查下载' }));
  fireEvent.click(await screen.findByRole('button', { name: '允许并恢复项目' }));
  await screen.findByRole('alert');
  expect(recovered).toHaveBeenCalledOnce();
  expect(screen.queryByRole('button', { name: '允许并恢复项目' })).toBeNull();
  expect(apiCommand).not.toHaveBeenCalledWith('/api/v1/repository-clones', expect.anything());
});
it('describes native recovery as binding the existing directory without inventing file counts', async () => {
  catalog();
  vi.mocked(apiCommand).mockImplementation(async (path) =>
    path.endsWith('/recovery-review')
      ? {
          recovery: {
            ...review,
            destinationKind: 'local-folder',
            fileCount: null,
            totalBytes: null
          }
        }
      : {}
  );
  show();
  fireEvent.click(await screen.findByRole('button', { name: '检查保留的下载' }));
  fireEvent.click(screen.getByRole('button', { name: '允许并检查下载' }));
  await screen.findByText(/已核对原本地仓库目录/);
  expect(screen.queryByText(/0 个文件/)).toBeNull();
  expect(
    (screen.getByRole('button', { name: '允许并恢复项目' }) as HTMLButtonElement).disabled
  ).toBe(false);
});
