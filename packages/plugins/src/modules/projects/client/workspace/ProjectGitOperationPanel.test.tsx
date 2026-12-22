import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import type { ProjectGitOperationReview } from '@keeco/contracts';
import { ProjectGitOperationPanel } from './ProjectGitOperationPanel';
import { FileOpenProvider } from '@keeco/shared/pluginUI/fileNavigation';
import {
  getProjectGitOperation,
  actProjectGitOperation
} from '@keeco/plugins/projects/client/projectApi';
vi.mock('@keeco/plugins/projects/client/projectApi', () => ({
  getProjectGitOperation: vi.fn(),
  actProjectGitOperation: vi.fn()
}));
afterEach(() => {
  cleanup();
  vi.resetAllMocks();
});
const review = (extra: Partial<ProjectGitOperationReview> = {}): ProjectGitOperationReview => ({
  revision: 'a'.repeat(64),
  kind: 'merge',
  branch: 'main',
  conflicts: [],
  changedPaths: ['a.ts'],
  affectedPaths: ['a.ts'],
  stagedPaths: ['a.ts'],
  message: 'Merge branch incoming',
  author: { name: 'Test', email: 'test@example.invalid' },
  ...extra
});
it('reviews affected files and requires explicit confirmation before aborting', async () => {
  vi.mocked(getProjectGitOperation).mockResolvedValue(review());
  vi.mocked(actProjectGitOperation).mockResolvedValue({
    state: 'complete',
    notice: '已取消当前 Git 操作。',
    review: review({ kind: null })
  });
  const onChanged = vi.fn();
  render(
    <ProjectGitOperationPanel projectId="p" revision={1} disabled={false} onChanged={onChanged} />
  );
  fireEvent.click(await screen.findByRole('button', { name: '取消合并…' }));
  const dialog = await screen.findByRole('dialog');
  await within(dialog).findByText('a.ts');
  const confirm = within(dialog).getByRole('button', { name: '确认取消操作' }) as HTMLButtonElement;
  expect(confirm.disabled).toBe(true);
  fireEvent.click(within(dialog).getByRole('checkbox'));
  fireEvent.click(confirm);
  await waitFor(() => expect(onChanged).toHaveBeenCalledOnce());
  expect(actProjectGitOperation).toHaveBeenCalledWith('p', {
    action: 'abort',
    expectedRevision: 'a'.repeat(64),
    confirmDiscard: true
  });
  await screen.findByText('已取消当前 Git 操作。');
});
it('respects an unsaved editor guard and keeps a failed action unavailable until a fresh review', async () => {
  vi.mocked(getProjectGitOperation).mockResolvedValue(review());
  vi.mocked(actProjectGitOperation).mockRejectedValue(new Error('状态已变化'));
  const guard = vi.fn().mockResolvedValueOnce(false).mockResolvedValue(true);
  const onChanged = vi.fn();
  render(
    <FileOpenProvider
      openFile={() => true}
      project={{ openProjectFile: vi.fn(), openGit: vi.fn(), beforeFileChange: guard }}
    >
      <ProjectGitOperationPanel projectId="p" revision={1} disabled={false} onChanged={onChanged} />
    </FileOpenProvider>
  );
  fireEvent.click(await screen.findByRole('button', { name: '继续合并' }));
  const dialog = await screen.findByRole('dialog');
  const confirm = () =>
    within(dialog).getByRole('button', { name: '确认继续操作' }) as HTMLButtonElement;
  await waitFor(() => expect(confirm().disabled).toBe(false));
  fireEvent.click(confirm());
  await within(dialog).findByText('请先保存编辑器草稿或完成正在进行的文件操作。');
  expect(guard).toHaveBeenCalledWith('p', '');
  expect(actProjectGitOperation).not.toHaveBeenCalled();
  await waitFor(() => expect(confirm().classList.contains('ant-btn-loading')).toBe(false));
  fireEvent.click(confirm());
  await within(dialog).findByText('状态已变化');
  expect(confirm().disabled).toBe(true);
  expect(onChanged).toHaveBeenCalledOnce();
  fireEvent.click(within(dialog).getByRole('button', { name: '重新核对' }));
  await waitFor(() => expect(confirm().disabled).toBe(false));
});
it('does not enable continuation for unresolved conflicts and explains unavailable abort', async () => {
  vi.mocked(getProjectGitOperation).mockResolvedValue(
    review({
      conflicts: ['a.ts'],
      continueUnavailable: '请先解决并暂存所有冲突文件。',
      abortUnavailable: '操作包含自动保存的工作进度。'
    })
  );
  render(
    <ProjectGitOperationPanel projectId="p" revision={1} disabled={false} onChanged={vi.fn()} />
  );
  expect(
    ((await screen.findByRole('button', { name: '继续合并' })) as HTMLButtonElement).disabled
  ).toBe(true);
  fireEvent.click(screen.getByRole('button', { name: '取消合并…' }));
  await screen.findByText('操作包含自动保存的工作进度。');
  expect((screen.getByRole('button', { name: '确认取消操作' }) as HTMLButtonElement).disabled).toBe(
    true
  );
});
it('names the branch the in-progress operation applies to', async () => {
  vi.mocked(getProjectGitOperation).mockResolvedValue(review({ branch: 'feature/login' }));
  render(
    <ProjectGitOperationPanel projectId="p" revision={1} disabled={false} onChanged={vi.fn()} />
  );
  // The review carries the branch Git is operating on; the panel otherwise
  // only names the operation, so the branch context is lost.
  await screen.findByText((text) => text.includes('feature/login'));
});
it('marks which listed files are already staged for the current step', async () => {
  vi.mocked(getProjectGitOperation).mockResolvedValue(
    review({ affectedPaths: ['a.ts', 'b.ts'], stagedPaths: ['b.ts'] })
  );
  render(
    <ProjectGitOperationPanel projectId="p" revision={1} disabled={false} onChanged={vi.fn()} />
  );
  fireEvent.click(await screen.findByRole('button', { name: '继续合并' }));
  const dialog = await screen.findByRole('dialog');
  // The review distinguishes staged files, which the current step consumes,
  // from the rest of the operation's affected files. The list flattened them.
  const staged = await waitFor(() => {
    const node = dialog.querySelector('.project-git-operation-staged');
    expect(node).not.toBeNull();
    return node!;
  });
  expect(staged.closest('li')?.textContent).toContain('b.ts');
});

it('reports partial or unknown execution without claiming completion', async () => {
  vi.mocked(getProjectGitOperation).mockResolvedValue(
    review({ kind: 'rebase', step: 2, total: 3 })
  );
  vi.mocked(actProjectGitOperation).mockResolvedValue({
    state: 'paused',
    notice: '操作停在新的冲突处，请继续处理待解决文件。',
    review: review({ kind: 'rebase', conflicts: ['next.ts'], continueUnavailable: '请先解决冲突' })
  });
  render(
    <ProjectGitOperationPanel projectId="p" revision={1} disabled={false} onChanged={vi.fn()} />
  );
  fireEvent.click(await screen.findByRole('button', { name: '继续变基' }));
  const dialog = await screen.findByRole('dialog');
  await waitFor(() =>
    expect(
      (within(dialog).getByRole('button', { name: '确认继续操作' }) as HTMLButtonElement).disabled
    ).toBe(false)
  );
  fireEvent.click(within(dialog).getByRole('button', { name: '确认继续操作' }));
  await screen.findByText('操作停在新的冲突处，请继续处理待解决文件。');
  expect((screen.getByRole('button', { name: '继续变基' }) as HTMLButtonElement).disabled).toBe(
    true
  );
});
