import { MemoryRouter } from 'react-router-dom';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { afterEach, expect, it, vi } from 'vitest';
import type { ManagedConnection, RemoteRepositoryView } from '@keeco/contracts';
import { apiCommand } from '@keeco/shared/api';
import { FileOpenProvider } from '@keeco/shared/pluginUI/fileNavigation';
import { RepositoryFetchControls } from './RepositoryFetchControls';
vi.mock('@keeco/shared/api', () => ({ apiCommand: vi.fn() }));
const project = { id: '0199af01-0000-7000-8000-000000000001', branch: 'main' };
const connection = {
  connectionId: '0199af01-0000-7000-8000-000000000002',
  grantedOperations: []
} as unknown as ManagedConnection;
const repository = {
  provider: 'github',
  owner: 'owner',
  name: 'app',
  fullName: 'owner/app',
  externalId: '42'
} as RemoteRepositoryView;
const fetched = {
  provider: 'github',
  externalRepositoryId: repository.externalId,
  branch: 'main',
  commit: 'a'.repeat(40),
  localCommit: 'b'.repeat(40),
  ahead: 2,
  behind: 1,
  related: true,
  fetchedAt: '2026-10-21T00:00:00Z',
  commits: [{ commit: 'a'.repeat(40), subject: '更新项目说明' }],
  truncated: false
};
function show(open = vi.fn()) {
  return render(
    <QueryClientProvider
      client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}
    >
      <MemoryRouter>
        <FileOpenProvider
          openFile={() => true}
          project={{ openGit: vi.fn(), openProjectFile: vi.fn(), openRepositoryComparison: open }}
        >
          <RepositoryFetchControls
            repository={repository}
            connection={connection}
            project={project}
          />
        </FileOpenProvider>
      </MemoryRouter>
    </QueryClientProvider>
  );
}
afterEach(() => {
  cleanup();
  vi.resetAllMocks();
});
it('grants only fetch and presents the exact comparison without a push, checkout or merge action', async () => {
  vi.mocked(apiCommand).mockImplementation(async (path) =>
    path.endsWith('/fetch') ? { fetched } : {}
  );
  show();
  fireEvent.click(screen.getByRole('button', { name: '获取远端更新' }));
  await screen.findByText('更新项目说明');
  expect(screen.getByText(/项目独有 2 个提交，远端独有 1 个提交/)).toBeTruthy();
  expect(apiCommand).toHaveBeenCalledTimes(2);
  expect(apiCommand).toHaveBeenNthCalledWith(
    1,
    `/api/v1/connections/${connection.connectionId}/operations`,
    { operations: ['fetch'] },
    expect.anything()
  );
  expect(apiCommand).toHaveBeenNthCalledWith(
    2,
    '/api/v1/repositories/fetch',
    {
      provider: 'github',
      connectionId: connection.connectionId,
      owner: 'owner',
      repo: 'app',
      projectId: project.id,
      expectedRepositoryId: repository.externalId,
      branch: 'main'
    },
    expect.anything()
  );
  fireEvent.change(screen.getByRole('textbox', { name: '获取更新的远端分支' }), {
    target: { value: '../invalid' }
  });
  expect((screen.getByRole('button', { name: '获取远端更新' }) as HTMLButtonElement).disabled).toBe(
    true
  );
  expect(screen.queryByText('更新项目说明')).toBeNull();
});
it('shows the previously observed commit when it changed since the last fetch', async () => {
  vi.mocked(apiCommand).mockImplementation(async (path) =>
    path.endsWith('/fetch')
      ? { fetched: { ...fetched, previousCommit: 'c'.repeat(40), commit: 'a'.repeat(40) } }
      : {}
  );
  show();
  fireEvent.click(screen.getByRole('button', { name: '获取远端更新' }));
  await screen.findByText('更新项目说明');
  // The observation moved from a known commit; say what it pointed to before so
  // the user can tell the branch advanced rather than re-observed the same tip.
  expect(screen.getByText(/此前观察 cccccccccc/)).toBeTruthy();
});

it('does not show a stale result after cancellation and never automatically retries', async () => {
  vi.mocked(apiCommand).mockImplementation(async (path, _body, options) => {
    if (!path.endsWith('/fetch')) return {};
    return new Promise((_resolve, reject) =>
      options?.signal?.addEventListener('abort', () => reject(Error('canceled')), { once: true })
    );
  });
  show();
  fireEvent.click(screen.getByRole('button', { name: '获取远端更新' }));
  await waitFor(() => expect(apiCommand).toHaveBeenCalledTimes(2));
  fireEvent.click(screen.getByRole('button', { name: '停止获取' }));
  await screen.findByText('已停止等待。已下载的历史会保留，可重新获取当前状态。');
  expect(apiCommand).toHaveBeenCalledTimes(2);
  expect(screen.queryByText('更新项目说明')).toBeNull();
});
it('shows unrelated history and read failures without reporting synchronization', async () => {
  vi.mocked(apiCommand).mockImplementation(async (path) =>
    path.endsWith('/fetch') ? { fetched: { ...fetched, related: false } } : {}
  );
  show();
  fireEvent.click(screen.getByRole('button', { name: '获取远端更新' }));
  await screen.findByText('项目与远端没有共同历史，请核对项目和仓库。');
  vi.mocked(apiCommand).mockRejectedValue(Error('读取权限已撤销'));
  fireEvent.click(screen.getByRole('button', { name: '获取远端更新' }));
  await screen.findByText('读取权限已撤销');
  expect(screen.queryByText('更新项目说明')).toBeNull();
});

it('grants only comparison reads and opens the exact fetched commits in the current workspace', async () => {
  vi.mocked(apiCommand).mockImplementation(async (path) =>
    path.endsWith('/fetch') ? { fetched } : {}
  );
  const open = vi.fn();
  show(open);
  fireEvent.click(screen.getByRole('button', { name: '获取远端更新' }));
  fireEvent.click(await screen.findByRole('button', { name: '审阅文件变更' }));
  await waitFor(() =>
    expect(open).toHaveBeenCalledWith({
      provider: 'github',
      connectionId: connection.connectionId,
      owner: repository.owner,
      repo: repository.name,
      projectId: project.id,
      branch: fetched.branch,
      expectedRepositoryId: fetched.externalRepositoryId,
      localCommit: fetched.localCommit,
      remoteCommit: fetched.commit
    })
  );
  expect(apiCommand).toHaveBeenLastCalledWith(
    `/api/v1/connections/${connection.connectionId}/operations`,
    { operations: ['compare', 'compare-file'] },
    expect.anything()
  );
});
it('does not open a comparison after its dialog is closed during read authorization', async () => {
  let finish!: (value: unknown) => void;
  vi.mocked(apiCommand).mockImplementation(async (path, body) => {
    if (path.endsWith('/fetch')) return { fetched };
    if ((body as { operations?: string[] })?.operations?.includes('compare'))
      return new Promise((resolve) => {
        finish = resolve;
      });
    return {};
  });
  const open = vi.fn(),
    view = show(open);
  fireEvent.click(screen.getByRole('button', { name: '获取远端更新' }));
  fireEvent.click(await screen.findByRole('button', { name: '审阅文件变更' }));
  await waitFor(() => expect(finish).toBeDefined());
  view.unmount();
  finish({});
  await Promise.resolve();
  await Promise.resolve();
  expect(open).not.toHaveBeenCalled();
});
