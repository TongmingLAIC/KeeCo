import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { ProjectRecoveryPanel } from './ProjectRecoveryPanel';
import { FileOpenProvider } from '@keeco/shared/pluginUI/fileNavigation';
import {
  getProjectRecovery,
  getProjectRecoveryFile,
  resolveProjectRecovery
} from '@keeco/plugins/projects/client/projectApi';
vi.mock('@keeco/plugins/projects/client/projectApi', () => ({
  getProjectRecovery: vi.fn(),
  getProjectRecoveryFile: vi.fn(),
  resolveProjectRecovery: vi.fn()
}));
vi.mock('./ProjectRecoveryDiff', () => ({
  default: ({ current, execution }: { current: string; execution: string }) => (
    <div>
      {current} → {execution}
    </div>
  )
}));
const entry = { path: 'answer.txt', kind: 'file' as const, size: 6, reason: '项目已变化' };
const review = { available: true, revision: 'a'.repeat(64), entries: [entry], truncated: false };
const beforeFileChange = vi.fn();
beforeEach(() => {
  vi.mocked(getProjectRecovery).mockResolvedValue(review);
  vi.mocked(getProjectRecoveryFile).mockResolvedValue({
    revision: review.revision,
    entry,
    execution: { text: '执行内容', truncated: false },
    current: { text: '项目内容', truncated: false, version: 7 }
  });
  vi.mocked(resolveProjectRecovery).mockResolvedValue({ ...review, entries: [] });
  beforeFileChange.mockResolvedValue(true);
});
afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.resetAllMocks();
});
async function open() {
  render(
    <FileOpenProvider
      openFile={() => true}
      project={{ openProjectFile: vi.fn(), openGit: vi.fn(), beforeFileChange }}
    >
      <ProjectRecoveryPanel projectId="project" revision={0} />
    </FileOpenProvider>
  );
  fireEvent.click(await screen.findByRole('button', { name: '同步冲突' }));
  fireEvent.click(await screen.findByText('answer.txt'));
  await screen.findByText('项目内容 → 执行内容');
}
it('keeps drafts guarded and submits the observed source revision and destination version', async () => {
  await open();
  beforeFileChange.mockResolvedValueOnce(false);
  fireEvent.click(screen.getByRole('button', { name: '使用执行版本' }));
  fireEvent.click(screen.getByRole('button', { name: '确认保存' }));
  await waitFor(() => expect(beforeFileChange).toHaveBeenCalled());
  expect(resolveProjectRecovery).not.toHaveBeenCalled();
  fireEvent.click(screen.getByRole('button', { name: '确认保存' }));
  await waitFor(() =>
    expect(resolveProjectRecovery).toHaveBeenCalledWith('project', {
      path: 'answer.txt',
      revision: review.revision,
      action: 'use-execution',
      expectedVersion: 7
    })
  );
  await screen.findByText('同步冲突已处理，可以继续执行。');
});
it('requires explicit discard confirmation and does not rewrite the project file', async () => {
  await open();
  fireEvent.click(screen.getByRole('button', { name: '保留项目版本' }));
  expect(resolveProjectRecovery).not.toHaveBeenCalled();
  fireEvent.click(screen.getByRole('button', { name: '确认放弃' }));
  await waitFor(() =>
    expect(resolveProjectRecovery).toHaveBeenCalledWith('project', {
      path: 'answer.txt',
      revision: review.revision,
      action: 'keep-project'
    })
  );
  expect(beforeFileChange).not.toHaveBeenCalled();
});
it('rejects same-path copies and leaves failures visible without retrying', async () => {
  await open();
  fireEvent.click(screen.getByRole('button', { name: '另存副本' }));
  fireEvent.change(screen.getByRole('textbox', { name: '副本路径' }), {
    target: { value: 'answer.txt' }
  });
  expect(screen.getByRole('button', { name: '确认另存' }).hasAttribute('disabled')).toBe(true);
  fireEvent.submit(screen.getByRole('textbox', { name: '副本路径' }).closest('form')!);
  expect(resolveProjectRecovery).not.toHaveBeenCalled();
  fireEvent.change(screen.getByRole('textbox', { name: '副本路径' }), {
    target: { value: 'copy.txt' }
  });
  vi.mocked(resolveProjectRecovery).mockRejectedValueOnce(new Error('目标已存在'));
  fireEvent.click(screen.getByRole('button', { name: '确认另存' }));
  await screen.findByRole('alert');
  expect(resolveProjectRecovery).toHaveBeenCalledTimes(1);
  expect(screen.queryByRole('button', { name: '确认另存' })).toBeNull();
});

it('retains the reviewed decision during background project refreshes', async () => {
  const view = render(<ProjectRecoveryPanel projectId="project" revision={0} />);
  fireEvent.click(await screen.findByRole('button', { name: '同步冲突' }));
  fireEvent.click(await screen.findByText('answer.txt'));
  await screen.findByText('项目内容 → 执行内容');
  fireEvent.click(screen.getByRole('button', { name: '保留项目版本' }));
  const reads = vi.mocked(getProjectRecovery).mock.calls.length;
  view.rerender(<ProjectRecoveryPanel projectId="project" revision={1} />);
  await waitFor(() => expect(getProjectRecovery).toHaveBeenCalledTimes(reads + 1));
  expect(screen.getByRole('button', { name: '确认放弃' })).toBeTruthy();
  expect(getProjectRecoveryFile).toHaveBeenCalledTimes(1);
});

it('reveals conflicts after a busy workspace without requiring a tab switch', async () => {
  vi.mocked(getProjectRecovery).mockResolvedValueOnce({
    ...review,
    pending: true,
    revision: '',
    entries: []
  });
  render(<ProjectRecoveryPanel projectId="project" revision={0} />);
  await screen.findByText('正在核对同步状态…');
  expect(screen.getByRole('button', { name: '同步冲突' }).hasAttribute('disabled')).toBe(true);
  await screen.findByText('1 项执行结果尚未同步');
  expect(getProjectRecovery).toHaveBeenCalledTimes(2);
  fireEvent.click(screen.getByRole('button', { name: '同步冲突' }));
  expect(await screen.findByText('answer.txt')).toBeTruthy();
});

it('preserves visible conflicts and an explicit decision while a refresh is pending', async () => {
  const view = render(<ProjectRecoveryPanel projectId="project" revision={0} />);
  fireEvent.click(await screen.findByRole('button', { name: '同步冲突' }));
  fireEvent.click(await screen.findByText('answer.txt'));
  await screen.findByText('项目内容 → 执行内容');
  fireEvent.click(screen.getByRole('button', { name: '保留项目版本' }));
  vi.mocked(getProjectRecovery).mockResolvedValueOnce({
    ...review,
    pending: true,
    revision: '',
    entries: []
  });
  view.rerender(<ProjectRecoveryPanel projectId="project" revision={1} />);
  await screen.findByText('正在核对同步状态…');
  expect(
    within(screen.getByLabelText('未同步结果文件区域')).getByRole('button', { name: 'answer.txt' })
  ).toBeTruthy();
  expect(screen.getByRole('button', { name: '确认放弃' })).toBeTruthy();
  await screen.findByText('1 项执行结果尚未同步');
  expect(getProjectRecoveryFile).toHaveBeenCalledTimes(1);
});

it('cancels pending polling when the panel leaves the workspace', async () => {
  vi.useFakeTimers();
  vi.mocked(getProjectRecovery).mockResolvedValue({
    ...review,
    pending: true,
    revision: '',
    entries: []
  });
  const view = render(<ProjectRecoveryPanel projectId="project" revision={0} />);
  await act(async () => {});
  expect(screen.getByText('正在核对同步状态…')).toBeTruthy();
  const signal = vi.mocked(getProjectRecovery).mock.calls[0]![1]!;
  view.unmount();
  expect(signal.aborted).toBe(true);
  await act(async () => {
    await vi.advanceTimersByTimeAsync(30_000);
  });
  expect(getProjectRecovery).toHaveBeenCalledTimes(1);
});
