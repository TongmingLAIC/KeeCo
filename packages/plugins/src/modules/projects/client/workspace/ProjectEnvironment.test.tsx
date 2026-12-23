import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { ProjectEnvironmentReview } from '@keeco/contracts';
import { ProjectEnvironment } from './ProjectEnvironment';
import * as api from '@keeco/plugins/projects/client/projectApi';
vi.mock('@keeco/plugins/projects/client/projectApi', () => ({
  getProjectEnvironment: vi.fn(),
  getProjectEnvironmentCache: vi.fn(),
  prepareProjectEnvironment: vi.fn(),
  cancelProjectEnvironment: vi.fn(),
  clearProjectEnvironmentCache: vi.fn()
}));
const review: ProjectEnvironmentReview = {
  root: '',
  manager: 'npm',
  digest: 'a'.repeat(64),
  packageCount: 4,
  registry: 'https://registry.npmjs.org',
  record: null,
  current: false,
  installationPolicy: 'offline-ignore-scripts'
};
const record = {
  id: 'record',
  projectId: 'p',
  root: '',
  manager: 'npm' as const,
  digest: review.digest,
  status: 'preparing' as const,
  startedAt: '2026-10-22T00:00:00Z',
  completedAt: null,
  packageCount: 4,
  totalBytes: 0,
  error: null
};
beforeEach(() => {
  vi.mocked(api.getProjectEnvironment).mockResolvedValue(review);
  vi.mocked(api.getProjectEnvironmentCache).mockResolvedValue({
    bytes: 0,
    archives: 0,
    limitBytes: 1024,
    preparing: []
  });
});
afterEach(() => {
  cleanup();
  vi.resetAllMocks();
  vi.useRealTimers();
});

it('reuses the request key after an ambiguous start failure and prevents double submission', async () => {
  vi.mocked(api.prepareProjectEnvironment)
    .mockRejectedValueOnce(Error('网络中断'))
    .mockResolvedValue(record);
  render(<ProjectEnvironment projectId="p" />);
  const start = await screen.findByRole('button', { name: /准备依赖/ });
  fireEvent.click(start);
  fireEvent.click(start);
  await screen.findByText('网络中断');
  expect(api.prepareProjectEnvironment).toHaveBeenCalledTimes(1);
  const first = vi.mocked(api.prepareProjectEnvironment).mock.calls[0]![1];
  await waitFor(() =>
    expect((screen.getByRole('button', { name: /准备依赖/ }) as HTMLButtonElement).disabled).toBe(
      false
    )
  );
  fireEvent.click(screen.getByRole('button', { name: /准备依赖/ }));
  await screen.findByText('已开始准备，可切换页签后回来查看。');
  expect(vi.mocked(api.prepareProjectEnvironment).mock.calls[1]![1]).toEqual(first);
  expect(first).toMatchObject({ expectedDigest: review.digest, commandKey: expect.any(String) });
});

it('restores an active preparation and requests cancellation without declaring it stopped', async () => {
  vi.mocked(api.getProjectEnvironment).mockResolvedValue({ ...review, record, current: true });
  vi.mocked(api.getProjectEnvironmentCache).mockResolvedValue({
    bytes: 0,
    archives: 0,
    limitBytes: 1024,
    preparing: [record]
  });
  vi.mocked(api.cancelProjectEnvironment).mockResolvedValue({ requested: true });
  render(<ProjectEnvironment projectId="p" />);
  fireEvent.click(await screen.findByRole('button', { name: /取消准备/ }));
  await screen.findByText('已请求取消，正在等待准备任务停止。');
  expect(api.cancelProjectEnvironment).toHaveBeenCalledWith('p', 'record');
  expect(screen.getByText('准备中')).toBeTruthy();
  // An in-progress preparation carries startedAt; show when it began so the
  // wait is not just an undated "准备中".
  expect(document.querySelector('time[datetime="2026-10-22T00:00:00Z"]')).not.toBeNull();
  expect((screen.getByRole('button', { name: /清理缓存/ }) as HTMLButtonElement).disabled).toBe(
    true
  );
});

it('shows when the cached dependencies were prepared and how large they are', async () => {
  vi.mocked(api.getProjectEnvironment).mockResolvedValue({
    ...review,
    current: true,
    record: {
      ...record,
      status: 'prepared',
      completedAt: '2026-10-22T01:02:03Z',
      totalBytes: 2048
    }
  });
  render(<ProjectEnvironment projectId="p" />);
  await screen.findByText('已就绪');
  expect(document.querySelector('time[datetime="2026-10-22T01:02:03Z"]')).not.toBeNull();
  expect(screen.getByText(/2\.0 KB/)).toBeTruthy();
});

it('shows when a failed preparation ended even though it cached no bytes', async () => {
  vi.mocked(api.getProjectEnvironment).mockResolvedValue({
    ...review,
    current: true,
    record: {
      ...record,
      status: 'failed',
      completedAt: '2026-10-22T01:02:03Z',
      error: '依赖准备失败：请检查锁文件、公共 npm 来源、网络与包完整性。'
    }
  });
  render(<ProjectEnvironment projectId="p" />);
  await screen.findByText('准备失败');
  expect(document.querySelector('time[datetime="2026-10-22T01:02:03Z"]')).not.toBeNull();
  // A finished record keeps both ends of the run: the failure shows when it
  // ended but must not drop when it started.
  expect(document.querySelector('time[datetime="2026-10-22T00:00:00Z"]')).not.toBeNull();
});

it('does not display an older preparing observation beside a confirmed ready receipt', async () => {
  vi.mocked(api.getProjectEnvironment).mockResolvedValue({
    ...review,
    current: true,
    record: { ...record, status: 'prepared' }
  });
  vi.mocked(api.getProjectEnvironmentCache).mockResolvedValue({
    bytes: 100,
    archives: 1,
    limitBytes: 1024,
    preparing: [record]
  });
  render(<ProjectEnvironment projectId="p" />);
  await screen.findByText('已就绪');
  expect(screen.queryByRole('button', { name: /取消准备/ })).toBeNull();
});

it('keeps cache cleanup available when the manifest is unreadable and requires confirmation', async () => {
  vi.mocked(api.getProjectEnvironment).mockRejectedValue(Error('请检查项目依赖清单'));
  vi.mocked(api.getProjectEnvironmentCache).mockResolvedValue({
    bytes: 1024,
    archives: 1,
    limitBytes: 1024,
    preparing: []
  });
  vi.mocked(api.clearProjectEnvironmentCache).mockResolvedValue({
    bytes: 0,
    archives: 0,
    limitBytes: 1024,
    preparing: []
  });
  render(<ProjectEnvironment projectId="p" />);
  await screen.findByRole('alert');
  fireEvent.click(screen.getByRole('button', { name: /清理缓存/ }));
  expect(api.clearProjectEnvironmentCache).not.toHaveBeenCalled();
  fireEvent.click(await screen.findByRole('button', { name: '确认' }));
  await waitFor(() => expect(api.clearProjectEnvironmentCache).toHaveBeenCalledWith('p'));
});

it('ignores late results from another project and binds nested directories to a fresh review', async () => {
  let finish!: (value: ProjectEnvironmentReview) => void;
  vi.mocked(api.getProjectEnvironment).mockImplementationOnce(
    () =>
      new Promise((resolve) => {
        finish = resolve;
      })
  );
  const view = render(<ProjectEnvironment projectId="old" />);
  view.rerender(<ProjectEnvironment projectId="new" />);
  await screen.findByText('未准备');
  await act(async () => finish({ ...review, packageCount: 99 }));
  expect(screen.queryByText(/99 个软件包/)).toBeNull();
  fireEvent.change(screen.getByLabelText('依赖目录'), { target: { value: 'apps/web' } });
  fireEvent.click(screen.getByRole('button', { name: '查看' }));
  await waitFor(() =>
    expect(api.getProjectEnvironment).toHaveBeenLastCalledWith(
      'new',
      'apps/web',
      expect.any(AbortSignal)
    )
  );
});

it('keeps polling with back-off through transient 503 errors while preparing until ready', async () => {
  vi.useFakeTimers();
  const transient = Object.assign(new Error('服务暂不可用'), { status: 503 });
  const preparingReview = { ...review, record, current: true };
  const readyReview = {
    ...review,
    record: { ...record, status: 'prepared' as const },
    current: true
  };
  vi.mocked(api.getProjectEnvironment)
    .mockResolvedValueOnce(preparingReview)
    .mockRejectedValueOnce(transient)
    .mockResolvedValueOnce(readyReview);
  vi.mocked(api.getProjectEnvironmentCache)
    .mockResolvedValueOnce({ bytes: 0, archives: 0, limitBytes: 1024, preparing: [record] })
    .mockRejectedValueOnce(transient)
    .mockResolvedValueOnce({ bytes: 100, archives: 1, limitBytes: 1024, preparing: [] });

  render(<ProjectEnvironment projectId="p" />);
  await act(async () => {
    await Promise.resolve();
    await Promise.resolve();
  });
  expect(api.getProjectEnvironment).toHaveBeenCalledTimes(1);

  // First poll tick hits transient 503 -> preserves preparing state so polling stays enabled.
  await act(async () => {
    await vi.advanceTimersByTimeAsync(2000);
  });
  expect(api.getProjectEnvironment).toHaveBeenCalledTimes(2);

  // Back-off retry succeeds and transitions to prepared, stopping further polling.
  await act(async () => {
    await vi.advanceTimersByTimeAsync(2000);
  });
  expect(api.getProjectEnvironment).toHaveBeenCalledTimes(3);
  expect(screen.getByText('已就绪')).toBeTruthy();

  await act(async () => {
    await vi.advanceTimersByTimeAsync(30000);
  });
  expect(api.getProjectEnvironment).toHaveBeenCalledTimes(3);
});
