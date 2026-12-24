import { renderWithApplicationUI } from '../../../../../../../src/client/app/test/applicationUI';
const render = renderWithApplicationUI(['keeco.memory']);
import { fireEvent, screen, waitFor } from '@testing-library/react';
import { beforeEach, expect, it, vi } from 'vitest';
import type { ProjectMemoryView } from '@keeco/contracts';
import { ApiError } from '@keeco/shared/api';
const api = vi.hoisted(() => ({ read: vi.fn(), save: vi.fn() }));
vi.mock('../api/projectMemory', () => ({
  projectMemoryApi: api
}));
import { ProjectPanels as ProjectMemory } from './ProjectPanels';
async function clickSave() {
  const button = screen.getByRole('button', { name: /保\s*存/ });
  await waitFor(() => expect(button.classList.contains('ant-btn-loading')).toBe(false));
  fireEvent.click(button);
}
const document: ProjectMemoryView = {
  memory: { text: '# 发布约定\n\n- 先试用再发布' },
  enabled: true,
  revision: 2,
  updatedAt: '2026-10-10T00:00:00Z'
};
beforeEach(() => {
  vi.clearAllMocks();
  api.read.mockResolvedValue(document);
  api.save.mockResolvedValue({ revision: 3, replayed: false });
});
it('renders Markdown and saves one text document without a title or frontend ID', async () => {
  render(<ProjectMemory projectId="project-a" active />);
  await screen.findByRole('heading', { name: '发布约定' });
  expect(api.read).toHaveBeenCalledWith('project-a', { signal: expect.any(AbortSignal) });
  fireEvent.click(screen.getByRole('button', { name: '编辑记忆' }));
  expect(screen.queryByLabelText('记忆标题')).toBeNull();
  fireEvent.change(screen.getByLabelText('记忆正文'), {
    target: { value: '# 设计决定\n\n次要操作使用无边框按钮。' }
  });
  await clickSave();
  await waitFor(() => expect(api.save).toHaveBeenCalledOnce());
  expect(api.save.mock.calls[0]).toEqual([
    'project-a',
    {
      commandId: expect.any(String),
      expectedRevision: 2,
      memory: { text: '# 设计决定\n\n次要操作使用无边框按钮。' },
      enabled: true
    },
    { signal: expect.any(AbortSignal) }
  ]);
});
it('retains Markdown after a conflict and keeps idempotency only for unchanged retries', async () => {
  api.save.mockRejectedValue(new ApiError(409, 'conflict'));
  render(<ProjectMemory projectId="project-a" active />);
  await screen.findByRole('heading', { name: '发布约定' });
  fireEvent.click(screen.getByRole('button', { name: '编辑记忆' }));
  fireEvent.change(screen.getByLabelText('记忆正文'), { target: { value: '我的修改' } });
  await clickSave();
  await screen.findByRole('alert');
  expect((screen.getByLabelText('记忆正文') as HTMLTextAreaElement).value).toBe('我的修改');
  await clickSave();
  await waitFor(() => expect(api.save).toHaveBeenCalledTimes(2));
  expect(api.save.mock.calls[1]).toEqual(api.save.mock.calls[0]);
  fireEvent.change(screen.getByLabelText('记忆正文'), { target: { value: '修订后的内容' } });
  await clickSave();
  await waitFor(() => expect(api.save).toHaveBeenCalledTimes(3));
  expect(api.save.mock.calls[2]![1].commandId).not.toBe(api.save.mock.calls[0]![1].commandId);
});
it('disables the document without dropping its Markdown, and allows explicitly clearing text', async () => {
  render(<ProjectMemory projectId="project-a" active />);
  await screen.findByRole('heading', { name: '发布约定' });
  fireEvent.click(screen.getByRole('button', { name: '编辑记忆' }));
  fireEvent.click(screen.getByRole('switch', { name: '启用项目记忆' }));
  await clickSave();
  await waitFor(() =>
    expect(api.save).toHaveBeenCalledWith(
      'project-a',
      expect.objectContaining({ memory: document.memory, enabled: false }),
      { signal: expect.any(AbortSignal) }
    )
  );
});
it('allows explicitly clearing the Markdown document', async () => {
  render(<ProjectMemory projectId="project-a" active />);
  await screen.findByRole('heading', { name: '发布约定' });
  fireEvent.click(screen.getByRole('button', { name: '编辑记忆' }));
  fireEvent.change(screen.getByLabelText('记忆正文'), { target: { value: '' } });
  await clickSave();
  await waitFor(() =>
    expect(api.save).toHaveBeenLastCalledWith(
      'project-a',
      expect.objectContaining({ memory: { text: '' } }),
      { signal: expect.any(AbortSignal) }
    )
  );
});
it('keeps archived Markdown visible and read only', async () => {
  render(<ProjectMemory projectId="project-a" active={false} />);
  await screen.findByRole('heading', { name: '发布约定' });
  expect(screen.queryByRole('button', { name: '编辑记忆' })).toBeNull();
  expect(screen.getByText(/只读/)).toBeTruthy();
});
it('does not show a late document from a previous project', async () => {
  let finish!: (value: ProjectMemoryView) => void;
  api.read
    .mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          finish = resolve;
        })
    )
    .mockResolvedValue({ ...document, memory: { text: '' } });
  const view = render(<ProjectMemory key="a" projectId="project-a" active />);
  await waitFor(() =>
    expect(api.read).toHaveBeenCalledWith('project-a', { signal: expect.any(AbortSignal) })
  );
  view.rerender(<ProjectMemory key="b" projectId="project-b" active />);
  await screen.findByRole('button', { name: '添加记忆' });
  finish(document);
  await waitFor(() =>
    expect(api.read).toHaveBeenCalledWith('project-b', { signal: expect.any(AbortSignal) })
  );
  expect(screen.queryByRole('heading', { name: '发布约定' })).toBeNull();
});
