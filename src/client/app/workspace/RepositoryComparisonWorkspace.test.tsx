import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { afterEach, expect, it, vi } from 'vitest';
import { apiGet } from '@keeco/shared/api';
import { RepositoryComparisonWorkspace } from '@keeco/plugins/projects/client/workspace/RepositoryComparisonWorkspace';
import {
  repositoryComparisonTab,
  repositoryComparisonFromSearch
} from '@keeco/plugins/projects/client/workspace/repositoryComparisonTab';
import { readWorkspaceLayout, writeWorkspaceLayout } from './workspaceTabStorage';
vi.mock('@keeco/shared/api', () => ({ apiGet: vi.fn() }));
vi.mock('../../components/advanced/fileExplorer/ProjectDiffViewer', () => ({
  ProjectDiffViewer: ({ patch }: { patch: string }) => <pre aria-label="审阅差异">{patch}</pre>
}));
const reference = {
  provider: 'github' as const,
  connectionId: '019a15af-3605-7400-91ec-ffc8191cc668',
  projectId: '019a15af-3605-7400-91ec-ffc8191cc669',
  owner: 'owner',
  repo: 'app',
  branch: 'main',
  expectedRepositoryId: '42',
  localCommit: 'a'.repeat(40),
  remoteCommit: 'b'.repeat(40)
};
const comparison = {
  revision: 'c'.repeat(64),
  localCommit: reference.localCommit,
  remoteCommit: reference.remoteCommit,
  baseCommit: 'd'.repeat(40),
  mode: 'incoming',
  truncated: false,
  files: [
    { path: 'src/first.ts', previousPath: 'old.ts', status: 'renamed', kind: 'file' },
    { path: 'src/large.ts', previousPath: null, status: 'added', kind: 'file' }
  ]
};
function show() {
  return render(
    <QueryClientProvider
      client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}
    >
      <RepositoryComparisonWorkspace reference={reference} />
    </QueryClientProvider>
  );
}
afterEach(() => {
  cleanup();
  vi.resetAllMocks();
  localStorage.clear();
});
it('selects files in the shared tree and reads only the fixed comparison revision', async () => {
  vi.mocked(apiGet).mockImplementation(async (path, options) =>
    path.endsWith('/compare')
      ? { comparison }
      : {
          patch: options?.query?.path === 'src/first.ts' ? 'first patch' : null,
          unavailableReason: '文件两端内容合计超过 512 KiB'
        }
  );
  show();
  expect((await screen.findByLabelText('审阅差异')).textContent).toBe('first patch');
  expect(screen.getByText('原路径：old.ts')).toBeTruthy();
  fireEvent.click(await screen.findByText('large.ts'));
  await screen.findByText('文件两端内容合计超过 512 KiB');
  expect(screen.queryByLabelText('审阅差异')).toBeNull();
  expect(vi.mocked(apiGet).mock.calls.at(-1)?.[1]?.query).toEqual({
    ...reference,
    path: 'src/large.ts',
    expectedRevision: comparison.revision
  });
});
it('hides previously loaded patches when an explicit refresh rejects the observation', async () => {
  let stale = false;
  vi.mocked(apiGet).mockImplementation(async (path) => {
    if (stale) throw Error('本地提交或远端获取结果已变化');
    return path.endsWith('/compare') ? { comparison } : { patch: 'old patch' };
  });
  show();
  await screen.findByLabelText('审阅差异');
  stale = true;
  fireEvent.click(screen.getByRole('button', { name: '刷新审阅' }));
  expect((await screen.findByRole('alert')).textContent).toContain('已变化');
  expect(screen.queryByLabelText('审阅差异')).toBeNull();
  expect(screen.queryByRole('tree')).toBeNull();
});
it('labels unrelated and truncated comparisons and never requests an absent file', async () => {
  vi.mocked(apiGet).mockResolvedValue({
    comparison: { ...comparison, mode: 'unrelated', truncated: true, files: [] }
  });
  show();
  await screen.findByText('没有远端文件变更。');
  expect(screen.getByText(/两端没有共同历史/)).toBeTruthy();
  expect(screen.getByText(/仅显示前 500/)).toBeTruthy();
  fireEvent.click(screen.getByRole('button', { name: '刷新审阅' }));
  await screen.findByText('没有远端文件变更。');
  expect(vi.mocked(apiGet).mock.calls.every(([path]) => path.endsWith('/compare'))).toBe(true);
});
it('restores validated comparisons with distinct identities for each pair of commits', () => {
  const tab = repositoryComparisonTab(reference);
  writeWorkspaceLayout('compare-test', { tabs: [tab], active: tab.key, full: false });
  expect(readWorkspaceLayout('compare-test')?.tabs).toEqual([tab]);
  expect(repositoryComparisonTab({ ...reference, remoteCommit: 'e'.repeat(40) }).key).not.toBe(
    tab.key
  );
  const search = (value: unknown) => `?comparison=${encodeURIComponent(JSON.stringify(value))}`;
  expect(repositoryComparisonFromSearch(search(reference))).toEqual(reference);
  expect(
    repositoryComparisonFromSearch(search({ ...reference, remoteCommit: '--invalid' }))
  ).toBeNull();
  expect(repositoryComparisonFromSearch(search({ ...reference, repo: '../private' }))).toBeNull();
});
