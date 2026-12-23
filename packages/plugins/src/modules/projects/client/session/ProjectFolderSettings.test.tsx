import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { beforeEach, expect, it, vi } from 'vitest';
import type { ProjectView } from '@keeco/contracts';
import { ProjectFolderSettings } from './ProjectFolderSettings';
const api = vi.hoisted(() => ({
  choose: vi.fn(),
  chooseAuxiliary: vi.fn(),
  update: vi.fn(),
  updateAuxiliary: vi.fn(),
  announce: vi.fn()
}));
vi.mock('./ProjectControls', () => ({
  projectMessage: (error: Error) => error.message,
  useProjectsCatalog: () => ({ localFoldersAvailable: true })
}));
vi.mock('@keeco/plugins/projects/client/projectApi', () => ({
  chooseProjectFolder: api.choose,
  chooseProjectAuxiliaryFolder: api.chooseAuxiliary,
  updateProjectAuxiliaryFolders: api.updateAuxiliary,
  updateProjectFolder: api.update,
  announceProjectsChanged: api.announce
}));
const project: ProjectView = {
  id: 'project',
  name: '项目',
  description: '',
  revision: 3,
  lifecycle: 'active',
  sessionCount: 0,
  createdAt: '',
  updatedAt: ''
};
beforeEach(() => {
  vi.clearAllMocks();
  api.choose.mockResolvedValue({
    selection: { path: '/selected', token: 'host-token', name: 'selected' }
  });
  api.update.mockResolvedValue({
    project: { ...project, revision: 4, localFolder: { path: '/selected' } }
  });
});
it.each([false, true])(
  'saves a host-selected association only on save (existing: %s)',
  async (linked) => {
    const current = linked ? { ...project, localFolder: { path: '/old' } } : project;
    const changed = vi.fn();
    const event = vi.fn();
    window.addEventListener('keeco-project-folder-changed', event);
    try {
      render(<ProjectFolderSettings project={current} onChanged={changed} onBrowse={vi.fn()} />);
      fireEvent.click(screen.getByRole('button', { name: linked ? '更换文件夹' : '关联文件夹' }));
      await screen.findByText('/selected');
      expect(screen.getByRole('dialog').textContent).toContain('可读写');
      expect(screen.getByRole('dialog').textContent).toContain('新建、修改和删除文件');
      expect(api.update).not.toHaveBeenCalled();
      fireEvent.click(screen.getByRole('button', { name: '保存' }));
      await waitFor(() =>
        expect(changed).toHaveBeenCalledWith(
          expect.objectContaining({ revision: 4, localFolder: { path: '/selected' } })
        )
      );
      expect(api.update).toHaveBeenCalledWith(current, 'host-token');
      expect(api.announce).toHaveBeenCalledOnce();
      expect(event).toHaveBeenCalledOnce();
    } finally {
      window.removeEventListener('keeco-project-folder-changed', event);
    }
  }
);
it('preserves the old binding when the picker is canceled or saving fails', async () => {
  api.choose.mockResolvedValueOnce({ selection: null });
  api.update.mockRejectedValueOnce(new Error('任务尚未结束'));
  const changed = vi.fn();
  render(
    <ProjectFolderSettings
      project={{ ...project, localFolder: { path: '/old' } }}
      onChanged={changed}
      onBrowse={vi.fn()}
    />
  );
  fireEvent.click(screen.getByRole('button', { name: '更换文件夹' }));
  await waitFor(() => expect(api.choose).toHaveBeenCalledOnce());
  expect(api.update).not.toHaveBeenCalled();
  await waitFor(() =>
    expect((screen.getByRole('button', { name: '更换文件夹' }) as HTMLButtonElement).disabled).toBe(
      false
    )
  );
  fireEvent.click(screen.getByRole('button', { name: '更换文件夹' }));
  fireEvent.click(await screen.findByRole('button', { name: '保存' }));
  await screen.findAllByText('任务尚未结束');
  expect(changed).not.toHaveBeenCalled();
  expect(api.announce).not.toHaveBeenCalled();
  expect(screen.getAllByText('/old')).toHaveLength(2);
});
const linked: ProjectView = {
  ...project,
  localFolder: { path: '/old' },
  auxiliaryFolders: [{ id: 'existing', path: '/reference', access: 'read' }]
};
it('adds a folder to the project only after confirming its access, preserving existing grants', async () => {
  api.chooseAuxiliary.mockResolvedValueOnce({
    selection: { token: 'host-selection', path: '/delivery', name: 'delivery' }
  });
  const changed = vi.fn();
  const next = {
    ...linked,
    revision: 4,
    auxiliaryFolders: [
      ...linked.auxiliaryFolders!,
      { id: 'new', path: '/delivery', access: 'write' }
    ]
  };
  api.updateAuxiliary.mockResolvedValueOnce({ project: next });
  render(<ProjectFolderSettings project={linked} onChanged={changed} onBrowse={vi.fn()} />);
  fireEvent.click(screen.getByRole('button', { name: '添加辅助文件夹' }));
  await screen.findByRole('dialog', { name: '文件夹权限' });
  expect(api.updateAuxiliary).not.toHaveBeenCalled();
  fireEvent.click(screen.getByRole('radio', { name: '可读写' }));
  fireEvent.click(screen.getByRole('button', { name: '确认授权' }));
  await waitFor(() => expect(changed).toHaveBeenCalledWith(next));
  expect(api.updateAuxiliary).toHaveBeenCalledWith(linked, [
    { id: 'existing', access: 'read' },
    { selectionToken: 'host-selection', access: 'write' }
  ]);
  expect(api.announce).toHaveBeenCalledOnce();
});
it('keeps the previous access on save failure and retries using the existing grant id', async () => {
  const changed = vi.fn();
  api.updateAuxiliary
    .mockRejectedValueOnce(new Error('任务尚未结束'))
    .mockResolvedValueOnce({ project: { ...linked, revision: 4 } });
  render(<ProjectFolderSettings project={linked} onChanged={changed} onBrowse={vi.fn()} />);
  fireEvent.click(screen.getByRole('button', { name: '更改权限：/reference' }));
  fireEvent.click(await screen.findByRole('radio', { name: '可读写' }));
  fireEvent.click(screen.getByRole('button', { name: '确认授权' }));
  expect((await screen.findByRole('alert')).textContent).toContain('任务尚未结束');
  expect(changed).not.toHaveBeenCalled();
  expect(screen.getByRole('button', { name: '更改权限：/reference' }).textContent).toContain(
    '只读'
  );
  const retry = screen.getByRole<HTMLButtonElement>('button', { name: '确认授权' });
  await waitFor(() => {
    expect(retry.disabled).toBe(false);
    expect(retry.classList.contains('ant-btn-loading')).toBe(false);
  });
  fireEvent.click(retry);
  await waitFor(() => expect(changed).toHaveBeenCalledOnce());
  expect(api.updateAuxiliary).toHaveBeenCalledTimes(2);
  expect(api.updateAuxiliary).toHaveBeenLastCalledWith(linked, [
    { id: 'existing', access: 'write' }
  ]);
  expect(api.chooseAuxiliary).not.toHaveBeenCalled();
});
it('confirms removal without touching the main folder', async () => {
  const changed = vi.fn();
  api.updateAuxiliary.mockResolvedValueOnce({
    project: { ...linked, revision: 4, auxiliaryFolders: [] }
  });
  render(<ProjectFolderSettings project={linked} onChanged={changed} onBrowse={vi.fn()} />);
  fireEvent.click(screen.getByRole('button', { name: '移除辅助文件夹：/reference' }));
  expect(api.updateAuxiliary).not.toHaveBeenCalled();
  fireEvent.click(await screen.findByRole('button', { name: '确认' }));
  await waitFor(() => expect(api.updateAuxiliary).toHaveBeenCalledWith(linked, []));
  expect(api.update).not.toHaveBeenCalled();
});
it('confirms unlinking and submits null with the current revision', async () => {
  const current = linked;
  const changed = vi.fn();
  api.update.mockResolvedValueOnce({ project: { ...project, revision: 4 } });
  render(<ProjectFolderSettings project={current} onChanged={changed} onBrowse={vi.fn()} />);
  fireEvent.click(screen.getByRole('button', { name: '取消关联' }));
  expect(await screen.findByText(/同时移除本项目所有辅助文件夹/)).toBeTruthy();
  expect(api.update).not.toHaveBeenCalled();
  fireEvent.click(await screen.findByRole('button', { name: '确认' }));
  await waitFor(() => expect(api.update).toHaveBeenCalledWith(current, null));
  expect(changed).toHaveBeenCalledWith({ ...project, revision: 4 });
});
