import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { NavigationIcon } from '@keeco/shared/icons/NavigationIcon';
import { i18n } from '@keeco/shared/i18n';
import { CreateProjectDialog, ProjectPicker, workspaceReason } from './ProjectControls';

const layout = vi.hoisted(() => ({ openProjectFiles: vi.fn() }));
vi.mock('../navigation/projectFileLauncher', () => ({
  useProjectFileLauncher: () => layout.openProjectFiles
}));

/** The dialog's own focus-close contract, per Modal render, in render order. */
const modalSpy = vi.hoisted(() => ({
  captures: [] as { focusable?: unknown; hasAfterClose: boolean }[]
}));
vi.mock('@keeco/components/basic', async (importOriginal) => {
  const actual = (await importOriginal()) as typeof import('@keeco/components/basic');
  const ActualModal = actual.Modal;
  const ModalSpy = (props: import('react').ComponentProps<typeof ActualModal>) => {
    modalSpy.captures.push({
      focusable: props.focusable,
      hasAfterClose: typeof props.afterClose === 'function'
    });
    return <ActualModal {...props} />;
  };
  return { ...actual, Modal: Object.assign(ModalSpy, ActualModal) };
});

const api = vi.hoisted(() => ({
  list: vi.fn(),
  choose: vi.fn(),
  chooseAuxiliary: vi.fn(),
  createFolder: vi.fn(),
  create: vi.fn(),
  createWorkspace: vi.fn(),
  resolveWorkspace: vi.fn(),
  get: vi.fn(),
  branches: vi.fn(),
  changeBranch: vi.fn(),
  workspace: vi.fn()
}));
vi.mock('@keeco/plugins/projects/client/projectApi', async (original) => ({
  ...(await original<typeof import('@keeco/plugins/projects/client/projectApi')>()),
  listProjects: api.list,
  chooseProjectFolder: api.choose,
  chooseProjectAuxiliaryFolder: api.chooseAuxiliary,
  createFolderProject: api.createFolder,
  createProject: api.create,
  createWorkspaceProject: api.createWorkspace,
  resolveDefaultWorkspace: api.resolveWorkspace,
  getProject: api.get,
  getProjectWorkspace: api.workspace,
  getProjectBranches: api.branches,
  changeProjectBranch: api.changeBranch
}));
const GIB = 1024 * 1024 * 1024;
beforeEach(() => {
  vi.clearAllMocks();
  api.branches.mockResolvedValue({ current: null, branches: [], revision: 'a'.repeat(64) });
  api.list.mockResolvedValue({ available: true, localFoldersAvailable: true, projects: [] });
  api.choose.mockResolvedValue({
    selection: { token: 'host-selection', path: '/code/project', name: 'project' }
  });
  api.createFolder.mockResolvedValue({ project: { id: 'server-project', name: 'project' } });
  api.resolveWorkspace.mockResolvedValue({
    root: 'D:\\KeeCoWorkspaces',
    source: 'd-drive',
    freeBytes: 320 * GIB,
    thresholdBytes: 8 * GIB,
    folderName: 'project'
  });
  api.createWorkspace.mockResolvedValue({ project: { id: 'workspace-project', name: 'project' } });
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

it('shows the free space of the chosen volume in gigabytes rather than a capped megabyte count', () => {
  // A real volume's free space is in the hundreds of gigabytes; the label must
  // not present it as a raw megabyte total.
  const reason = workspaceReason({
    root: 'D:\\KeeCoWorkspaces',
    source: 'd-drive',
    freeBytes: 320 * GIB,
    thresholdBytes: 8 * GIB
  });
  expect(reason).toContain('320.0 GB');
  expect(reason).not.toContain('MB');
});

it('names the free-space threshold the ladder required when it fell back to the data directory', () => {
  // "未找到满足条件的外部盘" leaves "条件" unstated; the ladder's threshold is
  // the condition, so the fallback must say what free space it required.
  const reason = workspaceReason({
    root: '/data/workspaces',
    source: 'data-root-fallback',
    freeBytes: 2 * GIB,
    thresholdBytes: 8 * GIB
  });
  expect(reason).toContain('8.0 GB');
  expect(reason).toContain('/data/workspaces');
});

it('keeps project creation in the selector menu without projects', async () => {
  render(<ProjectPicker projectId={null} onSelect={vi.fn()} />);
  const picker = screen.getByRole('button', { name: '选择项目' });
  expect(api.list).not.toHaveBeenCalled();
  expect(picker.classList.contains('ant-btn-variant-text')).toBe(true);
  expect(screen.queryByRole('button', { name: '新建项目' })).toBeNull();
  fireEvent.click(picker);
  const menuAction = await screen.findByRole('button', { name: '新建项目' });
  expect(menuAction.classList.contains('ant-btn-variant-text')).toBe(true);
  fireEvent.click(menuAction);
  const addFolder = await screen.findByRole('button', {
    name: '添加文件夹',
    description: '可选。选择主文件夹后，可继续添加辅助文件夹。'
  });
  expect(addFolder.classList.contains('ant-btn-variant-text')).toBe(true);
  expect(addFolder.dataset.hoverStyle).not.toBe('outlined');
  const location = screen.getByRole('button', { name: '更改位置' });
  expect(location.classList.contains('ant-btn-variant-text')).toBe(true);
  expect(screen.getByRole('group', { name: '主文件夹 可读写' })).toBeTruthy();
  const appearance = screen.getByRole('button', { name: '选择项目图标和颜色' });
  expect(appearance.classList.contains('ant-btn-variant-text')).toBe(true);
  const submit = screen.getByRole('button', { name: '创建并使用' });
  expect(submit.classList.contains('ant-btn-variant-solid')).toBe(true);
  fireEvent.click(addFolder);
  const auxiliary = await screen.findByRole('button', { name: '添加辅助文件夹' });
  expect(auxiliary.classList.contains('ant-btn-variant-text')).toBe(true);
});

it('uses the workspace projects icon in the conversation project selector', () => {
  const { container } = render(
    <>
      <NavigationIcon name="projects" />
      <ProjectPicker projectId={null} onSelect={vi.fn()} />
    </>
  );
  const navigation = container.querySelector('.keeco-navigation-icon .keeco-project-icon');
  const picker = screen
    .getByRole('button', { name: '选择项目' })
    .querySelector('.keeco-project-icon');
  const pathsOf = (icon: Element | null) =>
    Array.from(icon?.querySelectorAll('path') ?? [], (path) => path.getAttribute('d'));
  expect(pathsOf(navigation)).toHaveLength(2);
  expect(pathsOf(picker)).toEqual(pathsOf(navigation));
});

it('uses the host selection token, preserves the proposed folder name and returns the server ID', async () => {
  const onCreated = vi.fn();
  render(<CreateProjectDialog open onClose={vi.fn()} onCreated={onCreated} useImmediately />);
  fireEvent.click(await screen.findByRole('button', { name: '添加文件夹' }));
  expect(await screen.findByText('/code/project')).toBeTruthy();
  expect((screen.getByRole('textbox', { name: '项目名称' }) as HTMLInputElement).value).toBe(
    'project'
  );
  fireEvent.click(screen.getByRole('button', { name: /创建并使用/ }));
  await waitFor(() =>
    expect(onCreated).toHaveBeenCalledWith({ id: 'server-project', name: 'project' })
  );
  expect(api.createFolder).toHaveBeenCalledWith(
    expect.objectContaining({ selectionToken: 'host-selection', name: 'project' })
  );
  expect(api.createFolder.mock.calls[0]![0]).not.toHaveProperty('path');
  expect(api.create).not.toHaveBeenCalled();
});

const chooseAuxiliary = async (name: string) => {
  api.chooseAuxiliary.mockResolvedValueOnce({
    selection: { token: 'host-' + name, name, path: '/code/' + name }
  });
  fireEvent.click(screen.getByRole('button', { name: '添加辅助文件夹' }));
};
const permissions = async () => within(await screen.findByRole('dialog', { name: '文件夹权限' }));

it('stages per-folder access in the project draft and sends only confirmed grants with opaque tokens', async () => {
  const onCreated = vi.fn();
  render(<CreateProjectDialog open onClose={vi.fn()} onCreated={onCreated} />);
  fireEvent.click(await screen.findByRole('button', { name: '添加文件夹' }));
  await screen.findByRole('button', { name: '添加辅助文件夹' });
  await chooseAuxiliary('reference');
  const read = await permissions();
  expect((read.getByRole('radio', { name: '只读' }) as HTMLInputElement).checked).toBe(true);
  expect(read.getByText(/创建项目后/)).toBeTruthy();
  fireEvent.click(read.getByRole('button', { name: '确认授权' }));
  await screen.findByRole('button', { name: '更改权限：/code/reference' });
  await chooseAuxiliary('delivery');
  const write = await permissions();
  fireEvent.click(write.getByRole('radio', { name: '可读写' }));
  fireEvent.click(write.getByRole('button', { name: '确认授权' }));
  const edit = await screen.findByRole('button', { name: '更改权限：/code/delivery' });
  expect(edit.textContent).toContain('可读写');
  fireEvent.click(edit);
  const dialog = await permissions();
  expect((dialog.getByRole('radio', { name: '可读写' }) as HTMLInputElement).checked).toBe(true);
  fireEvent.click(dialog.getByRole('radio', { name: '只读' }));
  fireEvent.click(dialog.getByRole('button', { name: '取消' }));
  expect(api.createFolder).not.toHaveBeenCalled();
  fireEvent.click(screen.getByRole('button', { name: '创建项目' }));
  await waitFor(() => expect(onCreated).toHaveBeenCalledOnce());
  expect(api.createFolder.mock.calls[0]![0]).toMatchObject({
    name: 'project',
    selectionToken: 'host-selection',
    auxiliaryFolders: [
      { selectionToken: 'host-reference', access: 'read' },
      { selectionToken: 'host-delivery', access: 'write' }
    ]
  });
  expect(JSON.stringify(api.createFolder.mock.calls[0]![0])).not.toContain('/code/');
});

it('rejects overlapping folders and clears staged permissions with the main folder', async () => {
  render(<CreateProjectDialog open onClose={vi.fn()} onCreated={vi.fn()} />);
  fireEvent.click(await screen.findByRole('button', { name: '添加文件夹' }));
  await screen.findByRole('button', { name: '添加辅助文件夹' });
  await chooseAuxiliary('project/docs');
  expect((await screen.findByRole('alert')).textContent).toContain('不能重复');
  await chooseAuxiliary('notes');
  fireEvent.click((await permissions()).getByRole('button', { name: '确认授权' }));
  await screen.findByRole('button', { name: '更改权限：/code/notes' });
  api.choose.mockResolvedValueOnce({
    selection: { token: 'next', name: 'notes', path: '/code/notes' }
  });
  fireEvent.click(screen.getByRole('button', { name: '更换文件夹' }));
  await screen.findByRole('alert');
  expect((screen.getByRole('button', { name: '创建项目' }) as HTMLButtonElement).disabled).toBe(
    true
  );
  fireEvent.click(screen.getByRole('button', { name: '清除文件夹选择' }));
  expect(await screen.findByText(/将同时清除所有辅助文件夹/)).toBeTruthy();
  fireEvent.click(screen.getByRole('button', { name: '确认' }));
  expect(screen.queryByRole('button', { name: '添加辅助文件夹' })).toBeNull();
  fireEvent.click(screen.getByRole('button', { name: '添加文件夹' }));
  await screen.findByRole('button', { name: '添加辅助文件夹' });
  expect(screen.queryByText('/code/notes')).toBeNull();
});

it('does not create a project when the native folder picker is canceled', async () => {
  api.choose.mockResolvedValue({ selection: null });
  render(<CreateProjectDialog open onClose={vi.fn()} onCreated={vi.fn()} />);
  fireEvent.click(await screen.findByRole('button', { name: '添加文件夹' }));
  await waitFor(() => expect(api.choose).toHaveBeenCalledOnce());
  expect(api.createFolder).not.toHaveBeenCalled();
  expect(api.create).not.toHaveBeenCalled();
});

it('opens a local folder project directly from the picker footer', async () => {
  const onSelect = vi.fn();
  render(<ProjectPicker projectId={null} onSelect={onSelect} />);
  fireEvent.click(screen.getByRole('button', { name: '选择项目' }));
  fireEvent.click(await screen.findByRole('button', { name: '打开本地文件夹' }));
  await waitFor(() => expect(api.choose).toHaveBeenCalledOnce());
  await waitFor(() =>
    expect(api.createFolder).toHaveBeenCalledWith(
      expect.objectContaining({ selectionToken: 'host-selection', name: 'project' })
    )
  );
  await waitFor(() =>
    expect(onSelect).toHaveBeenCalledWith({ id: 'server-project', name: 'project' })
  );
});

it.each(['select', 'clear'] as const)(
  'preserves a later %s action when folder creation finishes',
  async (action) => {
    const existing = { id: 'existing-project', name: 'Existing', lifecycle: 'active' };
    api.get.mockResolvedValue({ project: existing });
    api.list.mockResolvedValue({
      available: true,
      localFoldersAvailable: true,
      projects: [existing]
    });
    let resolveCreation!: (value: { project: { id: string; name: string } }) => void;
    api.createFolder.mockReturnValueOnce(
      new Promise((resolve) => {
        resolveCreation = resolve;
      })
    );
    const onSelect = vi.fn();
    render(
      <ProjectPicker projectId={action === 'clear' ? existing.id : null} onSelect={onSelect} />
    );
    fireEvent.click(screen.getByRole('button', { name: '选择项目' }));
    fireEvent.click(await screen.findByRole('button', { name: '打开本地文件夹' }));
    await waitFor(() => expect(api.createFolder).toHaveBeenCalledOnce());
    fireEvent.click(
      screen.getByRole('button', { name: action === 'clear' ? '清除项目选择' : 'Existing' })
    );
    expect(onSelect).toHaveBeenCalledWith(action === 'clear' ? null : existing);
    await act(async () => resolveCreation({ project: { id: 'server-project', name: 'project' } }));
    expect(onSelect).toHaveBeenCalledTimes(1);
  }
);

it('does not create a folder project when the picker is canceled', async () => {
  api.choose.mockResolvedValue({ selection: null });
  const onSelect = vi.fn();
  render(<ProjectPicker projectId={null} onSelect={onSelect} />);
  fireEvent.click(screen.getByRole('button', { name: '选择项目' }));
  fireEvent.click(await screen.findByRole('button', { name: '打开本地文件夹' }));
  await waitFor(() => expect(api.choose).toHaveBeenCalledOnce());
  expect(api.createFolder).not.toHaveBeenCalled();
  expect(onSelect).not.toHaveBeenCalled();
});

it('shows why opening a local folder failed instead of failing silently', async () => {
  api.createFolder.mockRejectedValueOnce(new Error('本机文件夹服务不可用'));
  const onSelect = vi.fn();
  render(<ProjectPicker projectId={null} onSelect={onSelect} />);
  fireEvent.click(screen.getByRole('button', { name: '选择项目' }));
  fireEvent.click(await screen.findByRole('button', { name: '打开本地文件夹' }));
  const alert = await screen.findByRole('alert');
  expect(alert.textContent).toContain('本机文件夹服务不可用');
  expect(onSelect).not.toHaveBeenCalled();
  // The button must return to its idle label so the user can retry.
  expect(screen.getByRole('button', { name: '打开本地文件夹' })).toBeTruthy();
});

it('labels the open-folder shortcut in English instead of falling back to Chinese', async () => {
  // `interfaceCopy` returns the Chinese source when a key is unregistered, so an
  // untranslated shortcut silently ships Chinese copy to English users.
  await act(() => i18n.changeLanguage('en-US'));
  try {
    render(<ProjectPicker projectId={null} onSelect={vi.fn()} />);
    fireEvent.click(screen.getByRole('button', { name: 'Choose project' }));
    expect(await screen.findByRole('button', { name: 'Open a local folder' })).toBeTruthy();
  } finally {
    await act(() => i18n.changeLanguage('zh-CN'));
  }
});

it('reports a failed native picker separately from a cancelled one', async () => {
  api.choose.mockRejectedValueOnce(new Error('本机文件选择器不可用'));
  const onSelect = vi.fn();
  render(<ProjectPicker projectId={null} onSelect={onSelect} />);
  fireEvent.click(screen.getByRole('button', { name: '选择项目' }));
  fireEvent.click(await screen.findByRole('button', { name: '打开本地文件夹' }));
  expect((await screen.findByRole('alert')).textContent).toContain('本机文件选择器不可用');
  expect(api.createFolder).not.toHaveBeenCalled();
  expect(onSelect).not.toHaveBeenCalled();
});

it('hides the open-folder button when local folders are unavailable', async () => {
  api.list.mockResolvedValue({ available: true, localFoldersAvailable: false, projects: [] });
  render(<ProjectPicker projectId={null} onSelect={vi.fn()} />);
  fireEvent.click(screen.getByRole('button', { name: '选择项目' }));
  await screen.findByRole('button', { name: '新建项目' });
  expect(screen.queryByRole('button', { name: '打开本地文件夹' })).toBeNull();
});

it('includes the selected appearance in folder creation and retains it after a failed save', async () => {
  api.createFolder.mockRejectedValueOnce(new Error('请重试'));
  render(<CreateProjectDialog open onClose={vi.fn()} onCreated={vi.fn()} />);
  fireEvent.click(await screen.findByRole('button', { name: '添加文件夹' }));
  await screen.findByText('/code/project');
  fireEvent.click(screen.getByRole('button', { name: '选择项目图标和颜色' }));
  fireEvent.click(await screen.findByRole('button', { name: '蓝色' }));
  fireEvent.click(screen.getByRole('button', { name: '代码' }));
  fireEvent.click(screen.getByRole('button', { name: '创建项目' }));
  await screen.findByRole('alert');
  expect(api.createFolder.mock.calls[0]![0]).toMatchObject({
    appearance: { kind: 'icon', value: 'code', color: 'blue' },
    selectionToken: 'host-selection'
  });
  expect(
    screen
      .getByRole('button', { name: '选择项目图标和颜色' })
      .querySelector('[data-project-symbol="code"][data-project-color="blue"]')
  ).toBeTruthy();
});

it('shows ordinary project creation without advertising a folder picker on online backends', async () => {
  api.list.mockResolvedValue({ available: true, projects: [] });
  render(<CreateProjectDialog open onClose={vi.fn()} onCreated={vi.fn()} />);
  await waitFor(() => expect(api.list).toHaveBeenCalled());
  expect(screen.queryByRole('button', { name: '添加文件夹' })).toBeNull();
  expect(screen.getByRole('button', { name: '创建项目' })).toBeTruthy();
});

it('updates folder-derived names but preserves names edited by the user', async () => {
  render(<CreateProjectDialog open onClose={vi.fn()} onCreated={vi.fn()} />);
  fireEvent.click(await screen.findByRole('button', { name: '添加文件夹' }));
  await screen.findByText('/code/project');
  api.choose.mockResolvedValue({ selection: { token: 'next', name: 'next', path: '/code/next' } });
  fireEvent.click(screen.getByRole('button', { name: '更换文件夹' }));
  await waitFor(() =>
    expect((screen.getByLabelText('项目名称') as HTMLInputElement).value).toBe('next')
  );
  fireEvent.change(screen.getByLabelText('项目名称'), { target: { value: '手动名称' } });
  api.choose.mockResolvedValue({
    selection: { token: 'third', name: 'third', path: '/code/third' }
  });
  fireEvent.click(screen.getByRole('button', { name: '更换文件夹' }));
  await screen.findByText('/code/third');
  expect((screen.getByLabelText('项目名称') as HTMLInputElement).value).toBe('手动名称');
  api.choose.mockResolvedValue({ selection: null });
  fireEvent.click(screen.getByRole('button', { name: '更换文件夹' }));
  await waitFor(() => expect(screen.queryByRole('button', { name: '正在选择…' })).toBeNull());
  expect(screen.getByText('/code/third')).toBeTruthy();
  const changeFolder = screen.getByRole('button', { name: '更换文件夹' });
  expect(document.activeElement).toBe(changeFolder);
  expect(changeFolder.classList.contains('ant-btn-variant-text')).toBe(true);
  const clearFolder = screen.getByRole('button', { name: '清除文件夹选择' });
  expect(clearFolder.classList.contains('ant-btn-variant-text')).toBe(true);
  fireEvent.click(clearFolder);
  expect(screen.queryByText('/code/third')).toBeNull();
  expect(document.activeElement).toBe(screen.getByRole('button', { name: '添加文件夹' }));
});

it('keeps capability failure recoverable without resetting the draft', async () => {
  api.list.mockRejectedValueOnce(new Error('offline'));
  render(<CreateProjectDialog open onClose={vi.fn()} onCreated={vi.fn()} />);
  await screen.findByText('文件夹选项读取失败');
  fireEvent.change(screen.getByLabelText('项目名称'), { target: { value: '我的项目' } });
  fireEvent.click(screen.getByRole('button', { name: '重试' }));
  await screen.findByRole('button', { name: '添加文件夹' });
  expect((screen.getByLabelText('项目名称') as HTMLInputElement).value).toBe('我的项目');
});

it('separates folder waiting from saving and blocks duplicate creation and dismissal', async () => {
  let resolveSelection!: (value: { selection: null }) => void;
  api.choose.mockReturnValue(
    new Promise((resolve) => {
      resolveSelection = resolve;
    })
  );
  const onClose = vi.fn();
  render(<CreateProjectDialog open initialName="我的项目" onClose={onClose} onCreated={vi.fn()} />);
  fireEvent.click(await screen.findByRole('button', { name: '添加文件夹' }));
  expect(screen.getByRole('button', { name: '正在选择…' })).toBeTruthy();
  expect((screen.getByRole('button', { name: '创建项目' }) as HTMLButtonElement).disabled).toBe(
    true
  );
  fireEvent.click(screen.getByRole('button', { name: '取消' }));
  fireEvent.keyDown(screen.getByLabelText('项目名称'), { key: 'Enter', code: 'Enter' });
  expect(onClose).not.toHaveBeenCalled();
  expect(api.create).not.toHaveBeenCalled();
  await act(async () => resolveSelection({ selection: null }));
  expect(document.activeElement).toBe(screen.getByRole('button', { name: '添加文件夹' }));
  expect((screen.getByRole('button', { name: '创建项目' }) as HTMLButtonElement).disabled).toBe(
    false
  );
});

it('preserves failed submissions and reuses the command key until the draft is edited', async () => {
  api.createFolder.mockRejectedValue(new Error('保存失败'));
  render(<CreateProjectDialog open onClose={vi.fn()} onCreated={vi.fn()} />);
  const addFolder = await screen.findByRole('button', { name: '添加文件夹' });
  await act(async () => {
    fireEvent.click(addFolder);
  });
  await screen.findByText('/code/project');
  expect(screen.queryByText('项目说明（可选）')).toBeNull();
  await act(async () => {
    fireEvent.click(screen.getByRole('button', { name: '创建项目' }));
  });
  await screen.findByRole('alert');
  expect(document.activeElement).toBe(screen.getByLabelText('项目名称'));
  const first = api.createFolder.mock.calls[0]![0];
  await act(async () => {
    fireEvent.click(screen.getByRole('button', { name: '创建项目' }));
  });
  await waitFor(() => expect(api.createFolder).toHaveBeenCalledTimes(2));
  expect(api.createFolder.mock.calls[1]![0]).toEqual(first);
  expect(first).toMatchObject({ description: '' });
  expect(screen.getByText('/code/project')).toBeTruthy();
  fireEvent.change(screen.getByLabelText('项目名称'), { target: { value: '修改名称' } });
  await act(async () => {
    fireEvent.click(screen.getByRole('button', { name: '创建项目' }));
  });
  await waitFor(() => expect(api.createFolder).toHaveBeenCalledTimes(3));
  expect(api.createFolder.mock.calls[2]![0].commandKey).not.toBe(first.commandKey);
});

it('submits with Enter, ignores IME confirmation and does not reset a draft when initialName changes', async () => {
  api.createWorkspace.mockResolvedValue({ project: { id: 'server', name: '我的项目' } });
  const onCreated = vi.fn();
  const { rerender } = render(
    <CreateProjectDialog open initialName="原始搜索" onClose={vi.fn()} onCreated={onCreated} />
  );
  await screen.findByText(/优先 D 盘/);

  fireEvent.change(screen.getByLabelText('项目名称'), { target: { value: '我的项目' } });
  rerender(
    <CreateProjectDialog open initialName="刷新搜索" onClose={vi.fn()} onCreated={onCreated} />
  );
  expect((screen.getByLabelText('项目名称') as HTMLInputElement).value).toBe('我的项目');
  fireEvent.keyDown(screen.getByLabelText('项目名称'), {
    key: 'Enter',
    keyCode: 229,
    isComposing: true
  });
  expect(api.createWorkspace).not.toHaveBeenCalled();
  fireEvent.keyDown(screen.getByLabelText('项目名称'), { key: 'Enter', keyCode: 13 });
  await waitFor(() => expect(onCreated).toHaveBeenCalledWith({ id: 'server', name: '我的项目' }));
  expect(api.createWorkspace).toHaveBeenCalledWith(
    expect.objectContaining({ name: '我的项目', folderName: '我的项目' })
  );
});

it('creates the default workspace from the prefilled folder name without asking the host', async () => {
  const onCreated = vi.fn();
  render(<CreateProjectDialog open onClose={vi.fn()} onCreated={onCreated} />);
  await screen.findByText(/优先 D 盘/);
  expect(api.resolveWorkspace).toHaveBeenCalled();
  expect(api.choose).not.toHaveBeenCalled();
  fireEvent.change(screen.getByLabelText('项目名称'), { target: { value: '报告生成器' } });
  expect((screen.getByLabelText('工作区文件夹名') as HTMLInputElement).value).toBe('报告生成器');
  fireEvent.click(screen.getByRole('button', { name: '创建项目' }));
  await waitFor(() =>
    expect(onCreated).toHaveBeenCalledWith({ id: 'workspace-project', name: 'project' })
  );
  expect(api.createWorkspace).toHaveBeenCalledWith(
    expect.objectContaining({ name: '报告生成器', folderName: '报告生成器' })
  );
  expect(api.create).not.toHaveBeenCalled();
  expect(api.createFolder).not.toHaveBeenCalled();
});

it('uses the project name for the preview and folder when the workspace name is cleared', async () => {
  const onCreated = vi.fn();
  render(<CreateProjectDialog open onClose={vi.fn()} onCreated={onCreated} />);
  await screen.findByText(/优先 D 盘/);
  fireEvent.change(screen.getByLabelText('项目名称'), { target: { value: '松柏 资料' } });
  fireEvent.change(screen.getByLabelText('工作区文件夹名'), { target: { value: '' } });
  expect(screen.getByText('D:\\KeeCoWorkspaces\\松柏-资料')).toBeTruthy();
  fireEvent.click(screen.getByRole('button', { name: '创建项目' }));
  await waitFor(() =>
    expect(api.createWorkspace).toHaveBeenCalledWith(
      expect.objectContaining({ name: '松柏 资料', folderName: '松柏-资料' })
    )
  );
  expect(api.create).not.toHaveBeenCalled();
  expect(api.createFolder).not.toHaveBeenCalled();
});

it('suppresses the dialog focus restore only for a created close, keeping it for cancel', async () => {
  const lastCapture = () => modalSpy.captures.at(-1);
  modalSpy.captures.length = 0;
  api.create.mockResolvedValue({ project: { id: 'plain-project', name: '项目' } });
  const onCreated = vi.fn();
  const props = { onClose: vi.fn(), onCreated, onAfterClose: vi.fn() };
  const { rerender } = render(<CreateProjectDialog open {...props} />);
  await screen.findByText(/优先 D 盘/);
  expect(lastCapture()?.focusable).toMatchObject({ focusTriggerAfterClose: true });
  expect(lastCapture()?.hasAfterClose).toBe(true);
  fireEvent.change(screen.getByLabelText('项目名称'), { target: { value: '项目' } });
  // The dialog prefills the default workspace folder; clear it to take the plain-create path.
  fireEvent.change(screen.getByLabelText('工作区文件夹名'), { target: { value: '' } });
  fireEvent.click(screen.getByRole('button', { name: '创建项目' }));
  await waitFor(() =>
    expect(onCreated).toHaveBeenCalledWith({ id: 'plain-project', name: '项目' })
  );
  // The parent closes in the created batch; that close must not refocus a trigger.
  rerender(<CreateProjectDialog open={false} {...props} />);
  expect(lastCapture()?.focusable).toMatchObject({ focusTriggerAfterClose: false });
  expect(lastCapture()?.hasAfterClose).toBe(false);
  // A cancel close keeps the default focus restore.
  rerender(<CreateProjectDialog open {...props} />);
  await screen.findByLabelText('项目名称');
  fireEvent.click(screen.getByRole('button', { name: '取消' }));
  expect(props.onClose).toHaveBeenCalled();
  rerender(<CreateProjectDialog open={false} {...props} />);
  expect(lastCapture()?.focusable).toMatchObject({ focusTriggerAfterClose: true });
  expect(lastCapture()?.hasAfterClose).toBe(true);
});

it('ignores a late folder result from a closed dialog after reopening', async () => {
  let finish!: (value: { selection: { token: string; name: string; path: string } }) => void;
  api.choose.mockReturnValue(
    new Promise((resolve) => {
      finish = resolve;
    })
  );
  const props = { onClose: vi.fn(), onCreated: vi.fn() };
  const { rerender } = render(<CreateProjectDialog open {...props} />);
  fireEvent.click(await screen.findByRole('button', { name: '添加文件夹' }));
  rerender(<CreateProjectDialog open={false} {...props} />);
  rerender(<CreateProjectDialog open initialName="新草稿" {...props} />);
  await act(async () => finish({ selection: { token: 'late', name: 'late', path: '/late' } }));
  expect(screen.queryByText('/late')).toBeNull();
  expect((screen.getByLabelText('项目名称') as HTMLInputElement).value).toBe('新草稿');
});

it.each([false, true])(
  'opens project files from the project menu (local folder: %s)',
  async (local) => {
    const project = {
      id: 'project',
      name: '当前项目',
      lifecycle: 'active',
      ...(local ? { localFolder: { path: '/selected/project' } } : {})
    };
    api.get.mockResolvedValue({ project });
    render(<ProjectPicker projectId="project" onSelect={vi.fn()} />);
    await screen.findByText('当前项目');
    expect(await screen.findByText('当前设备')).toBeTruthy();
    expect(screen.queryByText('/selected/project')).toBeNull();
    expect(screen.queryByRole('button', { name: '浏览项目文件' })).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: '选择项目' }));
    const button = await screen.findByRole('button', { name: '浏览项目文件' });
    expect(screen.getAllByRole('button', { name: '浏览项目文件' })).toHaveLength(1);
    fireEvent.click(button);
    expect(layout.openProjectFiles).toHaveBeenCalledWith('project', '当前项目');
  }
);

it('identifies a phone project as local without offering desktop folder or Git actions', async () => {
  vi.stubGlobal('__keecoNativeBridge', { request: vi.fn() });
  const project = { id: 'project', name: '手机项目', lifecycle: 'active' };
  api.get.mockResolvedValue({ project });
  api.list.mockResolvedValue({
    available: true,
    localFoldersAvailable: false,
    projects: [project]
  });
  render(<ProjectPicker projectId="project" onSelect={vi.fn()} />);
  expect(await screen.findByText('当前设备')).toBeTruthy();
  expect(screen.queryByText('远程环境')).toBeNull();
  fireEvent.click(screen.getByRole('button', { name: '选择项目' }));
  expect(await screen.findByRole('button', { name: '浏览项目文件' })).toBeTruthy();
  expect(screen.queryByRole('button', { name: '打开本地文件夹' })).toBeNull();
  expect(api.branches).not.toHaveBeenCalled();
});

const localProject = {
  id: 'project',
  name: '当前项目',
  lifecycle: 'active',
  localFolder: { path: '/selected/project' }
};
const branchReview = {
  current: 'main',
  head: 'b'.repeat(40),
  revision: 'a'.repeat(64),
  truncated: false,
  branches: [
    { name: 'main', commit: 'b'.repeat(40), checkedOutElsewhere: false },
    { name: 'feature', commit: 'b'.repeat(40), checkedOutElsewhere: false }
  ]
};

it('shows only the current branch and switches through the existing branch list', async () => {
  api.get.mockResolvedValue({ project: localProject });
  api.branches.mockResolvedValue(branchReview);
  api.changeBranch.mockImplementation(async () => {
    api.branches.mockResolvedValue({ ...branchReview, current: 'feature' });
    return { branch: 'feature', head: branchReview.head };
  });
  render(<ProjectPicker projectId="project" onSelect={vi.fn()} />);
  const trigger = await screen.findByRole('button', { name: '当前分支：main，切换分支' });
  expect(trigger.classList.contains('ant-btn-variant-text')).toBe(true);
  fireEvent.click(trigger);
  const current = await screen.findByRole('button', { name: '切换到 main' });
  expect(current.getAttribute('aria-current')).toBe('true');
  const refresh = screen.getByRole('button', { name: '刷新分支' });
  for (const button of [current, refresh]) {
    expect(button.classList.contains('ant-btn-variant-text')).toBe(true);
  }
  expect(screen.queryByText(/个变更/)).toBeNull();
  expect(screen.queryByLabelText('搜索或创建分支')).toBeNull();
  fireEvent.change(screen.getByLabelText('搜索分支'), { target: { value: 'new-branch' } });
  expect(screen.queryByRole('button', { name: /创建并切换/ })).toBeNull();
  fireEvent.change(screen.getByLabelText('搜索分支'), { target: { value: 'feature' } });
  fireEvent.click(screen.getByRole('button', { name: '切换到 feature' }));
  await screen.findByRole('button', { name: '当前分支：feature，切换分支' });
  expect(api.changeBranch).toHaveBeenCalledWith('project', {
    action: 'switch',
    name: 'feature',
    expectedRevision: branchReview.revision
  });
  expect(api.workspace).not.toHaveBeenCalled();
});

it.each(['empty', 'unavailable', 'loading'])('hides the branch control when %s', async (state) => {
  api.get.mockResolvedValue({ project: localProject });
  if (state === 'unavailable') api.branches.mockRejectedValue(new Error('不是 Git 仓库'));
  if (state === 'loading') api.branches.mockReturnValue(new Promise(() => {}));
  render(<ProjectPicker projectId="project" onSelect={vi.fn()} />);
  await screen.findByText('当前项目');
  await waitFor(() => expect(api.branches).toHaveBeenCalledWith('project'));
  expect(screen.queryByRole('button', { name: /切换分支/ })).toBeNull();
  expect(screen.queryByText(/正在读取 Git|不是 Git 仓库|个变更/)).toBeNull();
});

it('refreshes the active branch after external changes and hides the control when branches disappear', async () => {
  api.get.mockResolvedValue({ project: localProject });
  api.branches.mockResolvedValue(branchReview);
  render(<ProjectPicker projectId="project" onSelect={vi.fn()} />);
  await screen.findByRole('button', { name: '当前分支：main，切换分支' });
  api.branches.mockResolvedValue({ ...branchReview, current: 'feature' });
  act(() => window.dispatchEvent(new Event('focus')));
  await screen.findByRole('button', { name: '当前分支：feature，切换分支' });
  api.branches.mockResolvedValue({ ...branchReview, current: null, branches: [] });
  act(() =>
    window.dispatchEvent(new CustomEvent('keeco-project-files-changed', { detail: 'project' }))
  );
  await waitFor(() => expect(screen.queryByRole('button', { name: /切换分支/ })).toBeNull());
});
