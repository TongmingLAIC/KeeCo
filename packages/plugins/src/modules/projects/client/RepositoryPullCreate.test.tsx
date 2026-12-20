import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { afterEach, expect, it, vi } from 'vitest';
import type { ManagedConnection, RemoteRepositoryView } from '@keeco/contracts';
import { apiCommand, apiGet } from '@keeco/shared/api';
import { RepositoryPullCreate } from './RepositoryPullCreate';
vi.mock('@keeco/shared/api', () => ({
  apiGet: vi.fn(),
  apiCommand: vi.fn(),
  createClientIdempotencyKey: () => 'stable-create-command'
}));
const connection = {
  connectionId: 'connection',
  grantedOperations: ['create-pull', 'pull-submissions']
} as ManagedConnection;
const repository = {
  provider: 'github',
  owner: 'owner',
  name: 'app',
  fullName: 'owner/app',
  defaultBranch: 'main',
  archived: false
} as RemoteRepositoryView;
const head = 'a'.repeat(40),
  base = 'b'.repeat(40);
afterEach(() => {
  cleanup();
  vi.clearAllMocks();
});
function show(granted = true) {
  vi.mocked(apiGet).mockImplementation(async (path) =>
    path.includes('branches')
      ? {
          branches: [
            { name: 'main', commit: base },
            { name: 'feature/fix', commit: head }
          ],
          page: 1,
          hasMore: false
        }
      : { submissions: [] }
  );
  const onOpen = vi.fn();
  render(
    <QueryClientProvider
      client={
        new QueryClient({
          defaultOptions: { queries: { retry: false }, mutations: { retry: false } }
        })
      }
    >
      <RepositoryPullCreate
        repository={repository}
        connection={granted ? connection : { ...connection, grantedOperations: [] }}
        onOpen={onOpen}
      />
    </QueryClientProvider>
  );
  fireEvent.click(screen.getByRole('button', { name: '创建合并请求' }));
  return onOpen;
}
async function fill() {
  await waitFor(() =>
    expect(apiGet).toHaveBeenCalledWith('/api/v1/repositories/branches', expect.anything())
  );
  fireEvent.mouseDown(screen.getByRole('combobox', { name: '来源分支' }));
  fireEvent.click(
    await screen.findByText('feature/fix', { selector: '.ant-select-item-option-content' })
  );
  fireEvent.change(screen.getByRole('textbox', { name: '合并请求标题' }), {
    target: { value: '修复保存行为' }
  });
  fireEvent.change(screen.getByRole('textbox', { name: '合并请求说明' }), {
    target: { value: '新增回归测试。' }
  });
}
it('requires creation consent and submits the selected revisions as a draft before opening the shared review', async () => {
  const open = show(false);
  expect(apiCommand).not.toHaveBeenCalled();
  vi.mocked(apiCommand).mockResolvedValue({});
  fireEvent.click(screen.getByRole('button', { name: '允许创建合并请求' }));
  await fill();
  vi.mocked(apiCommand).mockResolvedValue({
    submission: { status: 'succeeded', pull: { number: 42 } }
  });
  fireEvent.click(screen.getByRole('button', { name: '创建草稿合并请求' }));
  await screen.findByText('已创建 #42');
  expect(apiCommand).toHaveBeenLastCalledWith(
    '/api/v1/repositories/pulls',
    expect.objectContaining({
      head: 'feature/fix',
      base: 'main',
      headCommit: head,
      baseCommit: base,
      draft: true,
      title: '修复保存行为',
      body: '新增回归测试。',
      commandKey: 'stable-create-command'
    })
  );
  fireEvent.click(screen.getByRole('button', { name: '打开合并请求 #42' }));
  expect(open).toHaveBeenCalledWith(42);
});
it('keeps the exact command after a lost response and locks the submitted draft while querying', async () => {
  show();
  await fill();
  vi.mocked(apiCommand).mockRejectedValue(new Error('网络中断'));
  fireEvent.click(screen.getByRole('button', { name: '创建草稿合并请求' }));
  await screen.findByText('网络中断');
  expect((screen.getByRole('textbox', { name: '合并请求标题' }) as HTMLInputElement).disabled).toBe(
    true
  );
  const first = vi.mocked(apiCommand).mock.calls.at(-1)![1];
  vi.mocked(apiCommand).mockResolvedValue({
    submission: { status: 'unknown', message: '请检查远端列表。' }
  });
  fireEvent.click(screen.getByRole('button', { name: '查询提交结果' }));
  await screen.findByText('请检查远端列表。');
  expect(vi.mocked(apiCommand).mock.calls.at(-1)![1]).toEqual(first);
});
it('shows when each recent submission was created', async () => {
  vi.mocked(apiGet).mockImplementation(async (path) =>
    path.includes('branches')
      ? { branches: [{ name: 'main', commit: base }], page: 1, hasMore: false }
      : {
          submissions: [
            {
              id: 'sub-1',
              provider: 'github',
              connectionId: 'connection',
              owner: 'owner',
              repo: 'app',
              title: '修复保存行为',
              head: 'feature/fix',
              base: 'main',
              status: 'succeeded',
              pull: { number: 42 },
              revisionChanged: false,
              message: null,
              createdAt: '2026-11-02T03:04:00.000Z'
            }
          ]
        }
  );
  render(
    <QueryClientProvider
      client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}
    >
      <RepositoryPullCreate repository={repository} connection={connection} onOpen={() => {}} />
    </QueryClientProvider>
  );
  await screen.findByText('修复保存行为');
  expect(document.querySelector('time[datetime="2026-11-02T03:04:00.000Z"]')).not.toBeNull();
});
it('returns stale branch submissions to editing without losing the explanation', async () => {
  show();
  await fill();
  vi.mocked(apiCommand).mockRejectedValue(
    Object.assign(new Error('分支已变化'), { code: 'repository_review_changed' })
  );
  fireEvent.click(screen.getByRole('button', { name: '创建草稿合并请求' }));
  await screen.findByText('分支已变化');
  expect((screen.getByRole('textbox', { name: '合并请求标题' }) as HTMLInputElement).disabled).toBe(
    false
  );
  expect((screen.getByRole('textbox', { name: '合并请求说明' }) as HTMLTextAreaElement).value).toBe(
    '新增回归测试。'
  );
});
