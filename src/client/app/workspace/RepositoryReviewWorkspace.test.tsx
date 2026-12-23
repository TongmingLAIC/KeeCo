import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { MemoryRouter } from 'react-router-dom';
import { afterEach, expect, it, vi } from 'vitest';
import type { ManagedConnection, RemoteRepositoryView } from '@keeco/contracts';
import { apiGet, apiCommand } from '@keeco/shared/api';
import { RepositoryReviewWorkspace } from '@keeco/plugins/projects/client/workspace/RepositoryReviewWorkspace';
import { RepositoryPullList } from '@keeco/plugins/projects/client/RepositoryPullList';
import { FileOpenProvider } from '../../shared/pluginUI/fileNavigation';
import {
  repositoryReviewTab,
  repositoryReviewFromSearch
} from '@keeco/plugins/projects/client/workspace/repositoryReviewTab';
import { readWorkspaceLayout, writeWorkspaceLayout } from './workspaceTabStorage';
vi.mock('@keeco/shared/api', () => ({ apiGet: vi.fn(), apiCommand: vi.fn() }));
vi.mock('../../components/advanced/fileExplorer/ProjectDiffViewer', () => ({
  ProjectDiffViewer: ({ patch, truncated }: { patch: string; truncated: boolean }) => (
    <pre aria-label="审阅差异" data-truncated={truncated}>
      {patch}
    </pre>
  )
}));
const reference = {
  provider: 'github' as const,
  connectionId: '019a15af-3605-7400-91ec-ffc8191cc668',
  owner: 'owner',
  repo: 'app',
  number: 12
};
const head = 'a'.repeat(40),
  base = 'b'.repeat(40);
const pull = {
  number: 12,
  title: '修复文件读取',
  body: '<script>unsafe()</script>',
  bodyTruncated: false,
  state: 'open',
  draft: false,
  author: 'owner',
  webUrl: 'https://github.com/owner/app/pull/12',
  updatedAt: null,
  head: { ref: 'feature/files', sha: head },
  base: { ref: 'main', sha: base }
};
const file = {
  path: 'src/file.ts',
  previousPath: null,
  status: 'modified',
  additions: 1,
  deletions: 1,
  patch: '-before\n+after',
  patchIncomplete: false
};
function show(node: React.ReactNode) {
  return render(
    <MemoryRouter>
      <QueryClientProvider
        client={
          new QueryClient({ defaultOptions: { queries: { retry: false, staleTime: 30_000 } } })
        }
      >
        {node}
      </QueryClientProvider>
    </MemoryRouter>
  );
}
afterEach(() => {
  cleanup();
  vi.resetAllMocks();
  localStorage.clear();
});
it('loads more review files from the shared browser and opens their versioned patches', async () => {
  vi.mocked(apiGet).mockImplementation(async (path, options) =>
    path.endsWith('/pull')
      ? { pull }
      : {
          files:
            options?.query?.page === 2
              ? [{ ...file, path: 'assets/picture.png', patch: null, patchIncomplete: true }]
              : [file],
          page: options?.query?.page,
          hasMore: options?.query?.page === 1,
          incomplete: false,
          head,
          base
        }
  );
  show(<RepositoryReviewWorkspace reference={reference} />);
  await screen.findByText('修复文件读取');
  expect((await screen.findByLabelText('审阅差异')).textContent).toBe(file.patch);
  expect(document.querySelector('script')).toBeNull();
  expect(
    vi.mocked(apiGet).mock.calls.find(([path]) => path.endsWith('/pull-files'))?.[1]?.query
  ).toMatchObject({ head, base, number: 12 });
  fireEvent.click(screen.getByRole('button', { name: '返回文件列表' }));
  fireEvent.click(screen.getByRole('button', { name: '上级文件夹' }));
  fireEvent.click(screen.getByRole('button', { name: '加载更多文件' }));
  fireEvent.click(await screen.findByRole('button', { name: 'assets' }));
  fireEvent.click(await screen.findByRole('button', { name: 'assets/picture.png' }));
  await screen.findByText(/提供方未返回可显示的文本差异/);
});
it('hides outdated files on a revision conflict and reloads the complete review', async () => {
  let revision = 0;
  vi.mocked(apiGet).mockImplementation(async (path, options) => {
    if (path.endsWith('/pull'))
      return {
        pull: { ...pull, head: { ref: 'feature/files', sha: revision ? 'c'.repeat(40) : head } }
      };
    if (options?.query?.page === 2) {
      revision = 1;
      throw new Error('合并请求的提交已变化');
    }
    return {
      files: [{ ...file, patch: revision ? 'new revision' : file.patch }],
      page: 1,
      hasMore: !revision,
      incomplete: false,
      head: options?.query?.head,
      base
    };
  });
  show(<RepositoryReviewWorkspace reference={reference} />);
  await screen.findByLabelText('审阅差异');
  fireEvent.click(screen.getByRole('button', { name: '返回文件列表' }));
  fireEvent.click(screen.getByRole('button', { name: '加载更多文件' }));
  await screen.findByRole('alert');
  expect(screen.queryByLabelText('审阅差异')).toBeNull();
  fireEvent.click(screen.getByRole('button', { name: '重新读取详情和差异' }));
  await screen.findByText('new revision');
  expect(vi.mocked(apiGet).mock.calls.at(-1)?.[1]?.query).toMatchObject({
    head: 'c'.repeat(40),
    page: 1
  });
});
it('rechecks files on explicit refresh even when detail returns the same head and base', async () => {
  let reads = 0;
  vi.mocked(apiGet).mockImplementation(async (path) => {
    if (path.endsWith('/pull')) return { pull };
    if (++reads > 1) throw new Error('合并请求的提交已变化');
    return { files: [file], page: 1, hasMore: false, incomplete: false, head, base };
  });
  show(<RepositoryReviewWorkspace reference={reference} />);
  await screen.findByLabelText('审阅差异');
  fireEvent.click(screen.getByRole('button', { name: '刷新审阅' }));
  expect((await screen.findByRole('alert')).textContent).toContain('提交已变化');
  expect(reads).toBe(2);
  expect(screen.queryByLabelText('审阅差异')).toBeNull();
});
it('requires explicit read consent and opens the shared workspace tab without navigating away from the current session', async () => {
  const connection = {
    kind: 'service',
    connectorId: 'github',
    connectionId: reference.connectionId,
    grantedOperations: ['repositories'],
    status: 'active'
  } as ManagedConnection;
  const repository = {
    provider: 'github',
    owner: 'owner',
    name: 'app',
    fullName: 'owner/app'
  } as RemoteRepositoryView;
  const open = vi.fn(),
    close = vi.fn();
  vi.mocked(apiCommand).mockResolvedValue({ connection });
  vi.mocked(apiGet).mockResolvedValue({ pulls: [pull], hasMore: false, page: 1 });
  show(
    <FileOpenProvider
      openFile={() => true}
      project={{ openGit: vi.fn(), openProjectFile: vi.fn(), openRepositoryReview: open }}
    >
      <RepositoryPullList repository={repository} connection={connection} onOpen={close} />
    </FileOpenProvider>
  );
  expect(apiGet).not.toHaveBeenCalled();
  fireEvent.click(screen.getByRole('button', { name: '允许读取合并请求' }));
  await screen.findByText('修复文件读取');
  expect(apiCommand).toHaveBeenCalledWith(
    `/api/v1/connections/${reference.connectionId}/operations`,
    { operations: ['pull-requests', 'pull-request', 'pull-files'] }
  );
  fireEvent.click(screen.getByText('修复文件读取'));
  expect(open).toHaveBeenCalledWith(reference);
  expect(close).toHaveBeenCalledTimes(1);
});
it('restores only validated review references and canonical tab identities', () => {
  const tab = repositoryReviewTab(reference);
  writeWorkspaceLayout('test-review', { tabs: [tab], active: tab.key, full: false });
  expect(readWorkspaceLayout('test-review')?.tabs).toEqual([tab]);
  expect(
    repositoryReviewFromSearch(`?review=${encodeURIComponent(JSON.stringify(reference))}`)
  ).toEqual(reference);
  expect(
    repositoryReviewFromSearch(
      `?review=${encodeURIComponent(JSON.stringify({ ...reference, repo: '../private' }))}`
    )
  ).toBeNull();
});
