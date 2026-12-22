import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { afterEach, expect, it, vi } from 'vitest';
import type {
  ManagedConnection,
  RemoteRepositoryView,
  RepositoryPushSubmission
} from '@keeco/contracts';
import { apiCommand, apiGet } from '@keeco/shared/api';
import { RepositoryPushControls } from './RepositoryPushControls';
vi.mock('@keeco/shared/api', () => ({
  apiGet: vi.fn(),
  apiCommand: vi.fn(),
  createClientIdempotencyKey: () => 'stable-push-command'
}));
const project = { id: '0199af01-0000-7000-8000-000000000001', branch: 'feature/editor' };
const connection = {
  connectionId: '0199af01-0000-7000-8000-000000000002',
  ownerAccountId: '0199af01-0000-7000-8000-000000000003',
  grantedOperations: ['push-review', 'push-submissions', 'push']
} as ManagedConnection;
const repository = {
  provider: 'github',
  owner: 'owner',
  name: 'app',
  fullName: 'owner/app',
  externalId: '42',
  archived: false
} as RemoteRepositoryView;
const review = {
  projectId: project.id,
  provider: 'github',
  repository: repository.fullName,
  externalRepositoryId: '42',
  sourceBranch: project.branch,
  sourceCommit: 'a'.repeat(40),
  remoteCommit: null,
  branch: project.branch,
  revision: 'b'.repeat(64),
  commits: [{ commit: 'a'.repeat(40), subject: '修复文件保存' }],
  unavailableReason: null,
  truncated: false
};
let records: RepositoryPushSubmission[] = [];
afterEach(() => {
  cleanup();
  vi.resetAllMocks();
  sessionStorage.clear();
  records = [];
});
function show(granted = true) {
  vi.mocked(apiGet).mockImplementation(async (path, options) =>
    path.endsWith('push-review')
      ? { review }
      : {
          submissions: options?.query?.commandKey
            ? records.filter((item) => item.commandKey === options.query!.commandKey)
            : records.slice(0, 50)
        }
  );
  vi.mocked(apiCommand).mockResolvedValue({});
  return render(
    <QueryClientProvider
      client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}
    >
      <RepositoryPushControls
        repository={repository}
        connection={granted ? connection : { ...connection, grantedOperations: [] }}
        project={project}
      />
    </QueryClientProvider>
  );
}
async function load() {
  fireEvent.click(screen.getByRole('button', { name: '审阅待推送提交' }));
  await screen.findByText('修复文件保存');
  await waitFor(() => expect(screen.queryByText('正在读取推送记录…')).toBeNull());
}
const receipt = (status: RepositoryPushSubmission['status']): RepositoryPushSubmission => ({
  id: '0199af01-0000-7000-8000-000000000004',
  commandKey: 'stable-push-command',
  projectId: project.id,
  provider: 'github',
  repository: repository.fullName,
  externalRepositoryId: '42',
  branch: project.branch,
  sourceCommit: review.sourceCommit,
  remoteCommit: null,
  status,
  writeAttempt: 'reported',
  message: null,
  createdAt: '2026-10-21T00:00:00Z'
});

it('reviews exact commits before independent push consent and preserves one submission', async () => {
  show(false);
  await load();
  expect(apiCommand).toHaveBeenCalledWith(expect.stringContaining('/operations'), {
    operations: ['push-review', 'push-submissions']
  });
  expect((screen.getByRole('button', { name: '确认推送' }) as HTMLButtonElement).disabled).toBe(
    true
  );
  fireEvent.click(screen.getByRole('checkbox', { name: '允许此连接推送代码' }));
  vi.mocked(apiCommand).mockImplementation(async (path) =>
    path.endsWith('/pushes') ? { submission: receipt('succeeded') } : {}
  );
  fireEvent.click(screen.getByRole('button', { name: '确认推送' }));
  await screen.findByText('推送成功');
  expect(apiCommand).toHaveBeenCalledWith(expect.stringContaining('/operations'), {
    operations: ['push']
  });
  expect(apiCommand).toHaveBeenCalledWith(
    '/api/v1/repositories/pushes',
    expect.objectContaining({
      expectedRevision: review.revision,
      branch: project.branch,
      projectId: project.id,
      commandKey: 'stable-push-command'
    })
  );
  expect(
    vi.mocked(apiCommand).mock.calls.filter(([path]) => path.endsWith('/pushes'))
  ).toHaveLength(1);
});
it('retains an uncertain command across reopening and queries records without another write', async () => {
  const first = show();
  await load();
  vi.mocked(apiCommand).mockRejectedValue(new Error('响应丢失'));
  fireEvent.click(screen.getByRole('button', { name: '确认推送' }));
  await screen.findByText('响应丢失');
  first.unmount();
  show();
  expect(screen.queryByRole('button', { name: '确认推送' })).toBeNull();
  expect((screen.getByRole('textbox', { name: '推送目标分支' }) as HTMLInputElement).disabled).toBe(
    true
  );
  records = [receipt('succeeded')];
  await waitFor(() =>
    expect(
      (screen.getByRole('button', { name: '刷新推送记录' }) as HTMLButtonElement).disabled
    ).toBe(false)
  );
  fireEvent.click(screen.getByRole('button', { name: '刷新推送记录' }));
  await screen.findByRole('button', { name: '重新审阅' });
  expect(
    vi.mocked(apiCommand).mock.calls.filter(([path]) => path.endsWith('/pushes'))
  ).toHaveLength(1);
  fireEvent.click(screen.getByRole('button', { name: '重新审阅' }));
  expect(sessionStorage.length).toBe(0);
});
it('requires a fresh review after a stale revision refusal', async () => {
  show();
  await load();
  vi.mocked(apiCommand).mockRejectedValue(
    Object.assign(new Error('提交已变化'), { code: 'repository_review_changed' })
  );
  fireEvent.click(screen.getByRole('button', { name: '确认推送' }));
  await screen.findByText('提交已变化');
  expect(screen.queryByRole('button', { name: '确认推送' })).toBeNull();
  expect(sessionStorage.length).toBe(0);
  expect(screen.getByRole('button', { name: '审阅待推送提交' })).toBeTruthy();
});
it('does not resubmit the same uncertain commit after local recovery storage is absent', async () => {
  records = [receipt('unknown')];
  show();
  await load();
  expect(screen.queryByRole('button', { name: '确认推送' })).toBeNull();
  expect(apiCommand).not.toHaveBeenCalled();
  expect(screen.getByText('推送结果未确认')).toBeTruthy();
  const verifyRecord = await screen.findByRole('button', { name: '核验 feature/editor aaaaaaaa' });
  expect(verifyRecord.classList.contains('ant-btn-variant-text')).toBe(true);
});
it('shows the recorded remote base of a push that was checked against a different commit', async () => {
  records = [{ ...receipt('succeeded'), remoteCommit: 'd'.repeat(40) }];
  show();
  await load();
  // The receipt stores the remote commit the push was compared with; the
  // pre-push review shows it but the submission list otherwise drops it.
  expect(await screen.findByText('dddddddddd')).toBeTruthy();
});
it('invalidates a review when the target branch is edited', async () => {
  show();
  await load();
  fireEvent.change(screen.getByRole('textbox', { name: '推送目标分支' }), {
    target: { value: 'another' }
  });
  expect(screen.queryByText('修复文件保存')).toBeNull();
  expect(screen.queryByRole('button', { name: '确认推送' })).toBeNull();
});

it('unlocks fresh review after an exact remote match while preserving the original unknown status', async () => {
  show();
  await load();
  vi.mocked(apiCommand).mockImplementation(async (path) => {
    if (path.endsWith('/pushes')) {
      records = [receipt('unknown')];
      return { submission: records[0] };
    }
    if (path.endsWith('/verify')) {
      records = [
        {
          ...receipt('unknown'),
          verification: {
            id: 'verification',
            submissionId: receipt('unknown').id,
            observedCommit: review.sourceCommit,
            matches: true,
            checkedAt: '2026-10-21T01:00:00Z'
          }
        }
      ];
      return { submission: records[0] };
    }
    return {};
  });
  fireEvent.click(screen.getByRole('button', { name: '确认推送' }));
  await screen.findByText('推送结果未确认');
  fireEvent.click(screen.getByRole('button', { name: '核验当前推送' }));
  await screen.findByRole('button', { name: '重新审阅' });
  expect(screen.getAllByText(/核验时远端已指向目标提交/).length).toBeGreaterThan(0);
  expect(records[0]!.status).toBe('unknown');
  expect(apiCommand).toHaveBeenCalledWith(expect.stringContaining('/operations'), {
    operations: ['verify-push']
  });
  expect(
    vi.mocked(apiCommand).mock.calls.filter(([path]) => path.endsWith('/pushes'))
  ).toHaveLength(1);
});
it('recovers the exact command even when it is older than the displayed recent records', async () => {
  const first = show();
  await load();
  vi.mocked(apiCommand).mockRejectedValue(new Error('响应丢失'));
  fireEvent.click(screen.getByRole('button', { name: '确认推送' }));
  await screen.findByText('响应丢失');
  first.unmount();
  records = [
    ...Array.from({ length: 50 }, (_, index) => ({
      ...receipt('succeeded'),
      id: `recent-record-${index}`,
      commandKey: `recent-command-${index}`
    })),
    receipt('succeeded')
  ];
  show();
  await screen.findByRole('button', { name: '重新审阅' });
  expect(apiGet).toHaveBeenCalledWith(
    '/api/v1/repositories/push-submissions',
    expect.objectContaining({
      query: expect.objectContaining({ commandKey: 'stable-push-command' })
    })
  );
  expect(
    vi.mocked(apiCommand).mock.calls.filter(([path]) => path.endsWith('/pushes'))
  ).toHaveLength(1);
});
it('retains the pending command after a differing remote observation or a failed verification', async () => {
  show();
  await load();
  vi.mocked(apiCommand).mockImplementation(async (path) => {
    if (path.endsWith('/pushes')) {
      records = [receipt('unknown')];
      return { submission: records[0] };
    }
    if (path.endsWith('/verify')) {
      records = [
        {
          ...receipt('unknown'),
          verification: {
            id: 'verification',
            submissionId: receipt('unknown').id,
            observedCommit: 'c'.repeat(40),
            matches: false,
            checkedAt: '2026-10-21T01:00:00Z'
          }
        }
      ];
      return { submission: records[0] };
    }
    return {};
  });
  fireEvent.click(screen.getByRole('button', { name: '确认推送' }));
  await screen.findByText('推送结果未确认');
  fireEvent.click(screen.getByRole('button', { name: '核验当前推送' }));
  await screen.findAllByText(/与目标提交不同/);
  expect(screen.queryByRole('button', { name: '重新审阅' })).toBeNull();
  await waitFor(() =>
    expect(
      (screen.getByRole('button', { name: '核验当前推送' }) as HTMLButtonElement).disabled
    ).toBe(false)
  );
  vi.mocked(apiCommand).mockRejectedValue(new Error('无法读取远端'));
  fireEvent.click(screen.getByRole('button', { name: '核验当前推送' }));
  await screen.findByText('无法读取远端');
  expect(screen.queryByRole('button', { name: '确认推送' })).toBeNull();
  expect(sessionStorage.length).toBe(1);
});
