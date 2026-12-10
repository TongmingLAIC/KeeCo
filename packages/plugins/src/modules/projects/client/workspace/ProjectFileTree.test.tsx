import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { ProjectFileTree } from './ProjectFileTree';
import { FileOpenProvider } from '@keeco/shared/pluginUI/fileNavigation';
import {
  getProjectWorkspace,
  listProjectFiles,
  listProjectFilePaths,
  readProjectFile,
  writeProjectFile,
  removeProjectFile,
  observeProjectFileNode,
  createProjectDirectory,
  moveProjectFileNode,
  copyProjectFileNode,
  copyProjectFileToProject
} from '@keeco/plugins/projects/client/projectApi';

vi.mock('@keeco/plugins/projects/client/projectApi', () => ({
  getProjectRecovery: async () => ({
    available: false,
    revision: '',
    entries: [],
    truncated: false
  }),
  getProjectWorkspace: vi.fn(),
  listProjectFiles: vi.fn(),
  listProjectFilePaths: vi.fn(),
  readProjectFile: vi.fn(),
  writeProjectFile: vi.fn(),
  removeProjectFile: vi.fn(),
  observeProjectFileNode: vi.fn(),
  createProjectDirectory: vi.fn(),
  moveProjectFileNode: vi.fn(),
  copyProjectFileNode: vi.fn(),
  copyProjectFileToProject: vi.fn(),
  removeProjectFileNode: vi.fn()
}));
afterEach(() => {
  for (const button of screen.queryAllByRole('button', { name: /取消复制|取消剪切/ }))
    fireEvent.click(button);
  cleanup();
  vi.resetAllMocks();
});

const file = {
  path: 'src/main.ts',
  version: 7,
  digest: 'digest',
  sizeBytes: 4,
  updatedAt: '',
  lifecycle: 'alive' as const
};
function prepareFiles() {
  vi.mocked(listProjectFiles).mockImplementation(async (_id, prefix) => ({
    prefix: prefix ?? '',
    truncated: false,
    entries:
      prefix === 'src'
        ? [{ name: 'main.ts', kind: 'file', version: 7, sizeBytes: 4 }]
        : [{ name: 'src', kind: 'directory', version: null, sizeBytes: null }]
  }));
  vi.mocked(getProjectWorkspace).mockResolvedValue({
    state: null,
    status: {
      branch: 'main',
      dirtyFiles: 0,
      entries: [],
      entriesTruncated: false,
      exitCode: 0,
      changes: []
    }
  });
  vi.mocked(readProjectFile).mockResolvedValue({
    file,
    formatClass: 'text',
    text: 'test',
    offset: 0,
    totalCharacters: 4,
    nextOffset: null
  });
}

it('loads and opens files while optional Git status is still pending', async () => {
  prepareFiles();
  vi.mocked(getProjectWorkspace).mockReturnValue(new Promise(() => {}));
  const openProjectFile = vi.fn();
  const view = render(
    <FileOpenProvider openFile={() => true} project={{ openProjectFile, openGit: vi.fn() }}>
      <ProjectFileTree projectId="project" selectedPath="src/main.ts" />
    </FileOpenProvider>
  );
  await screen.findByRole('treeitem', { name: 'main.ts' });
  fireEvent.doubleClick(screen.getByText('main.ts'));
  expect(openProjectFile).toHaveBeenCalled();
  const signal = vi.mocked(getProjectWorkspace).mock.calls[0][1];
  view.unmount();
  expect(signal?.aborted).toBe(true);
});

it('hides file creation actions while the project has no workspace folder', async () => {
  prepareFiles();
  vi.mocked(listProjectFiles).mockImplementation(async (_id, prefix) => ({
    prefix: prefix ?? '',
    truncated: false,
    entries: []
  }));
  const openProjectFile = vi.fn();
  render(
    <FileOpenProvider openFile={() => true} project={{ openProjectFile, openGit: vi.fn() }}>
      <ProjectFileTree projectId="project" workspaceMissing />
    </FileOpenProvider>
  );
  await screen.findByText('创建工作区后即可管理项目文件');
  expect(screen.queryByRole('button', { name: '新建文件' })).toBeNull();
  expect(screen.queryByRole('button', { name: '新建文件夹' })).toBeNull();
});

it('opens quick file search for the visible project instead of a retained hidden tab', async () => {
  prepareFiles();
  vi.mocked(listProjectFilePaths).mockImplementation(async (projectId) => ({
    paths: [`${projectId}.txt`],
    truncated: false
  }));
  const openProjectFile = vi.fn();
  render(
    <FileOpenProvider openFile={() => true} project={{ openProjectFile, openGit: vi.fn() }}>
      <div role="tabpanel" hidden>
        <ProjectFileTree projectId="background" presentation="directory" />
      </div>
      <div role="tabpanel">
        <ProjectFileTree projectId="current" presentation="directory" />
      </div>
    </FileOpenProvider>
  );

  fireEvent.keyDown(window, { key: 'p', ctrlKey: true });

  const search = await screen.findByRole('combobox', { name: '按文件名或路径查找' });
  await screen.findByRole('option', { name: /current\.txt/ });
  expect(listProjectFilePaths).toHaveBeenCalledOnce();
  fireEvent.keyDown(search, { key: 'Enter' });
  expect(openProjectFile).toHaveBeenCalledWith('current', 'current.txt', { preview: false });
});

it('protects unsaved editors when dragging to root and uses the freshly observed revision', async () => {
  prepareFiles();
  vi.mocked(observeProjectFileNode).mockResolvedValue({
    path: 'src/main.ts',
    kind: 'file',
    revision: 'observed-drag-revision'
  });
  vi.mocked(moveProjectFileNode).mockResolvedValue({
    source: 'src/main.ts',
    destination: 'main.ts',
    kind: 'file'
  });
  const beforeFileChange = vi.fn().mockResolvedValue(false);
  const fileMoved = vi.fn();
  render(
    <FileOpenProvider
      openFile={() => true}
      project={{
        openProjectFile: vi.fn(),
        openGit: vi.fn(),
        beforeFileChange,
        fileMoved
      }}
    >
      <ProjectFileTree projectId="project" selectedPath="src/main.ts" />
    </FileOpenProvider>
  );
  const dragToRoot = async () => {
    const row = await screen.findByRole('treeitem', { name: 'main.ts' });
    const dataTransfer = { setData: vi.fn(), effectAllowed: 'all', dropEffect: 'none' };
    const source = row.querySelector('[draggable="true"]') ?? row;
    fireEvent.dragStart(source, { dataTransfer });
    fireEvent.drop(screen.getByLabelText('移到根目录'), { dataTransfer });
    fireEvent.dragEnd(source, { dataTransfer });
    await waitFor(() =>
      expect(screen.getByRole('region', { name: '项目文件' }).getAttribute('aria-busy')).toBe(
        'false'
      )
    );
  };
  await dragToRoot();
  expect(beforeFileChange).toHaveBeenCalledWith('project', 'src/main.ts');
  expect(moveProjectFileNode).not.toHaveBeenCalled();
  expect(fileMoved).not.toHaveBeenCalled();
  beforeFileChange.mockResolvedValue(true);
  await dragToRoot();
  expect(moveProjectFileNode).toHaveBeenCalledExactlyOnceWith(
    'project',
    'src/main.ts',
    'main.ts',
    'observed-drag-revision'
  );
  expect(fileMoved).toHaveBeenCalledExactlyOnceWith('project', 'src/main.ts', 'main.ts');
});

it('creates in the selected directory without overwriting and retains conflicts for correction', async () => {
  prepareFiles();
  const openProjectFile = vi.fn();
  vi.mocked(writeProjectFile)
    .mockRejectedValueOnce(new Error('文件已存在'))
    .mockResolvedValueOnce({ file: { ...file, path: 'src/created.ts', version: 1 } });
  render(
    <FileOpenProvider openFile={() => true} project={{ openProjectFile, openGit: vi.fn() }}>
      <ProjectFileTree projectId="project" selectedPath="src/main.ts" />
    </FileOpenProvider>
  );
  await screen.findByRole('treeitem', { name: 'main.ts' });
  fireEvent.click(screen.getByRole('button', { name: '新建文件' }));
  const input = screen.getByRole('textbox', { name: '新文件名称' });
  fireEvent.change(input, { target: { value: '../escape.ts' } });
  fireEvent.keyDown(input, { key: 'Enter' });
  expect(writeProjectFile).not.toHaveBeenCalled();
  fireEvent.change(input, { target: { value: 'main.ts' } });
  fireEvent.click(screen.getByRole('button', { name: '创建' }));
  await screen.findByRole('alert');
  expect(writeProjectFile).toHaveBeenCalledWith('project', 'src/main.ts', '', 0);
  expect(openProjectFile).not.toHaveBeenCalled();
  fireEvent.change(input, { target: { value: 'created.ts' } });
  fireEvent.click(await screen.findByRole('button', { name: '创建' }));
  await waitFor(() =>
    expect(openProjectFile).toHaveBeenCalledWith('project', 'src/created.ts', { preview: false })
  );
});

it('blocks deletion for protected edits and uses the observed version when confirming', async () => {
  prepareFiles();
  const beforeFileChange = vi.fn().mockResolvedValue(false);
  const fileRemoved = vi.fn();
  vi.mocked(removeProjectFile).mockRejectedValueOnce(new Error('文件已被修改，请刷新后重试'));
  render(
    <FileOpenProvider
      openFile={() => true}
      project={{ openProjectFile: vi.fn(), openGit: vi.fn(), beforeFileChange, fileRemoved }}
    >
      <ProjectFileTree projectId="project" selectedPath="src/main.ts" />
    </FileOpenProvider>
  );
  await screen.findByRole('treeitem', { name: 'main.ts' });
  const tree = screen.getByRole('tree', { name: '项目文件' });
  fireEvent.keyDown(tree, { key: 'Delete' });
  await waitFor(() => expect(beforeFileChange).toHaveBeenCalledTimes(1));
  expect(readProjectFile).not.toHaveBeenCalled();
  expect(removeProjectFile).not.toHaveBeenCalled();
  beforeFileChange.mockResolvedValue(true);
  fireEvent.keyDown(tree, { key: 'Delete' });
  const confirm = await screen.findByRole('button', { name: '删除' });
  fireEvent.click(confirm);
  await screen.findByRole('alert');
  expect(removeProjectFile).toHaveBeenCalledWith('project', 'src/main.ts', 7);
  expect(fileRemoved).not.toHaveBeenCalled();
  expect(screen.getByRole('dialog')).toBeTruthy();
});

it('navigates directory hierarchy by keyboard and shows actual Git changes', async () => {
  vi.mocked(listProjectFiles).mockImplementation(async (_id, prefix) => ({
    prefix: prefix ?? '',
    truncated: false,
    entries:
      prefix === 'src'
        ? [{ name: 'main.ts', kind: 'file', version: 1, sizeBytes: 12 }]
        : [
            { name: 'src', kind: 'directory', version: null, sizeBytes: null },
            { name: 'README.md', kind: 'file', version: 1, sizeBytes: 10 }
          ]
  }));
  vi.mocked(getProjectWorkspace).mockResolvedValue({
    state: null,
    status: {
      branch: 'main',
      dirtyFiles: 1,
      entries: [],
      entriesTruncated: false,
      exitCode: 0,
      changes: [
        {
          path: 'src/main.ts',
          status: ' M',
          index: ' ',
          worktree: 'M',
          staged: false,
          unstaged: true,
          untracked: false,
          conflicted: false
        }
      ]
    }
  });
  const openProjectFile = vi.fn();
  render(
    <FileOpenProvider openFile={() => true} project={{ openProjectFile, openGit: vi.fn() }}>
      <ProjectFileTree projectId="project" />
    </FileOpenProvider>
  );
  const folder = await screen.findByRole('treeitem', { name: 'src' });
  const tree = screen.getByRole('tree', { name: '项目文件' });
  tree.focus();
  fireEvent.keyDown(tree, { key: 'Home' });
  fireEvent.keyDown(tree, { key: 'ArrowRight' });
  const file = await screen.findByRole('treeitem', { name: 'main.ts' });
  expect(file.textContent).toContain('M');
  fireEvent.keyDown(tree, { key: 'ArrowRight' });
  expect(tree.getAttribute('aria-activedescendant')).toBe(file.id);
  fireEvent.keyDown(tree, { key: 'Enter' });
  expect(openProjectFile).toHaveBeenCalledWith('project', 'src/main.ts', { preview: false });
  openProjectFile.mockClear();
  fireEvent.click(screen.getByText('main.ts'), { detail: 1 });
  expect(openProjectFile).toHaveBeenCalledExactlyOnceWith('project', 'src/main.ts', {
    preview: true
  });
  fireEvent.keyDown(tree, { key: ' ' });
  expect(openProjectFile).toHaveBeenLastCalledWith('project', 'src/main.ts', { preview: true });
  fireEvent.doubleClick(screen.getByText('main.ts'));
  expect(openProjectFile).toHaveBeenLastCalledWith('project', 'src/main.ts', { preview: false });
  fireEvent.keyDown(tree, { key: 'ArrowLeft' });
  expect(tree.getAttribute('aria-activedescendant')).toBe(folder.id);
  fireEvent.keyDown(tree, { key: 'ArrowLeft' });
  await waitFor(() => expect(screen.queryByRole('treeitem', { name: 'main.ts' })).toBeNull());
  fireEvent.keyDown(tree, { key: 'End' });
  expect(tree.getAttribute('aria-activedescendant')).toBe(
    screen.getByRole('treeitem', { name: 'README.md' }).id
  );
});

it('creates actual folders and routes F2 renames through a fresh observation and dirty editor guard', async () => {
  prepareFiles();
  vi.mocked(observeProjectFileNode).mockResolvedValue({
    path: 'src',
    kind: 'directory',
    revision: 'source-revision'
  });
  vi.mocked(createProjectDirectory).mockResolvedValue({
    path: 'src/empty',
    kind: 'directory',
    revision: 'created-revision'
  });
  vi.mocked(moveProjectFileNode).mockResolvedValue({
    source: 'src',
    destination: 'lib',
    kind: 'directory'
  });
  const beforeFileChange = vi.fn().mockResolvedValue(false);
  const fileMoved = vi.fn();
  render(
    <FileOpenProvider
      openFile={() => true}
      project={{ openProjectFile: vi.fn(), openGit: vi.fn(), beforeFileChange, fileMoved }}
    >
      <ProjectFileTree projectId="project" selectedPath="src/main.ts" />
    </FileOpenProvider>
  );
  await screen.findByRole('treeitem', { name: 'main.ts' });
  fireEvent.click(screen.getByRole('button', { name: '新建文件夹' }));
  fireEvent.change(screen.getByRole('textbox', { name: '文件夹名称' }), {
    target: { value: 'empty' }
  });
  fireEvent.click(screen.getByRole('button', { name: '创建' }));
  await waitFor(() => expect(createProjectDirectory).toHaveBeenCalledWith('project', 'src/empty'));
  await waitFor(() =>
    expect((screen.getByRole('button', { name: '新建文件夹' }) as HTMLButtonElement).disabled).toBe(
      false
    )
  );
  fireEvent.contextMenu(screen.getByRole('treeitem', { name: 'src' }));
  fireEvent.click(await screen.findByRole('menuitem', { name: '重命名' }));
  const input = await screen.findByRole('textbox', { name: '新名称' });
  fireEvent.change(input, { target: { value: 'lib' } });
  fireEvent.click(screen.getByRole('button', { name: '重命名' }));
  await waitFor(() => expect(beforeFileChange).toHaveBeenCalledWith('project', 'src'));
  expect(moveProjectFileNode).not.toHaveBeenCalled();
  await waitFor(() =>
    expect((screen.getByRole('button', { name: '重命名' }) as HTMLButtonElement).disabled).toBe(
      false
    )
  );
  beforeFileChange.mockResolvedValue(true);
  fireEvent.click(screen.getByRole('button', { name: '重命名' }));
  await waitFor(() =>
    expect(moveProjectFileNode).toHaveBeenCalledWith('project', 'src', 'lib', 'source-revision')
  );
  expect(fileMoved).toHaveBeenCalledWith('project', 'src', 'lib');
});

async function cutFixture() {
  prepareFiles();
  vi.mocked(listProjectFiles).mockImplementation(async (_id, prefix) => ({
    prefix: prefix ?? '',
    truncated: false,
    entries: !prefix
      ? [
          { name: 'src', kind: 'directory', version: null, sizeBytes: null },
          { name: 'target', kind: 'directory', version: null, sizeBytes: null }
        ]
      : prefix === 'src'
        ? [{ name: 'main.ts', kind: 'file', version: 7, sizeBytes: 4 }]
        : []
  }));
  vi.mocked(observeProjectFileNode).mockResolvedValue({
    path: 'src/main.ts',
    kind: 'file',
    revision: 'cut-revision'
  });
  vi.mocked(moveProjectFileNode).mockResolvedValue({
    source: 'src/main.ts',
    destination: 'target/main.ts',
    kind: 'file'
  });
  const beforeFileChange = vi.fn().mockResolvedValue(true),
    fileMoved = vi.fn();
  render(
    <FileOpenProvider
      openFile={() => true}
      project={{ openProjectFile: vi.fn(), openGit: vi.fn(), beforeFileChange, fileMoved }}
    >
      <ProjectFileTree projectId="project" selectedPath="src/main.ts" />
    </FileOpenProvider>
  );
  await screen.findByRole('treeitem', { name: 'main.ts' });
  return { tree: screen.getByRole('tree', { name: '项目文件' }), beforeFileChange, fileMoved };
}
it('cuts by keyboard and pastes into a folder using the captured revision and editor move guard', async () => {
  const f = await cutFixture();
  fireEvent.keyDown(f.tree, { key: 'x', ctrlKey: true });
  await screen.findByText('已剪切 main.ts');
  expect(screen.getByRole('treeitem', { name: 'main.ts' }).getAttribute('data-file-cut')).toBe(
    'true'
  );
  expect(moveProjectFileNode).not.toHaveBeenCalled();
  fireEvent.click(screen.getByText('target', { exact: true }));
  fireEvent.keyDown(f.tree, { key: 'v', ctrlKey: true });
  await waitFor(() =>
    expect(f.fileMoved).toHaveBeenCalledWith('project', 'src/main.ts', 'target/main.ts')
  );
  expect(moveProjectFileNode).toHaveBeenCalledWith(
    'project',
    'src/main.ts',
    'target/main.ts',
    'cut-revision'
  );
  expect(f.beforeFileChange).toHaveBeenCalledWith('project', 'src/main.ts');
  await waitFor(() => expect(screen.queryByText('已剪切 main.ts')).toBeNull());
});
it('keeps a cut when the dirty editor guard cancels and clears it on an uncertain move failure', async () => {
  const f = await cutFixture();
  f.beforeFileChange.mockResolvedValue(false);
  fireEvent.keyDown(f.tree, { key: 'x', metaKey: true });
  await screen.findByText('已剪切 main.ts');
  fireEvent.click(screen.getByText('target', { exact: true }));
  fireEvent.keyDown(f.tree, { key: 'v', metaKey: true });
  await waitFor(() => expect(f.beforeFileChange).toHaveBeenCalled());
  expect(moveProjectFileNode).not.toHaveBeenCalled();
  expect(screen.getByText('已剪切 main.ts')).toBeTruthy();
  await waitFor(() =>
    expect((screen.getByRole('button', { name: '取消剪切' }) as HTMLButtonElement).disabled).toBe(
      false
    )
  );
  f.beforeFileChange.mockResolvedValue(true);
  vi.mocked(moveProjectFileNode).mockRejectedValue(new Error('文件已变化'));
  fireEvent.keyDown(f.tree, { key: 'v', metaKey: true });
  await screen.findByText(/文件已变化；请刷新核对后重新剪切/);
  expect(f.fileMoved).not.toHaveBeenCalled();
  expect(screen.queryByText('已剪切 main.ts')).toBeNull();
  fireEvent.keyDown(f.tree, { key: 'v', metaKey: true });
  expect(moveProjectFileNode).toHaveBeenCalledTimes(1);
});
it('cancels a pending cut and ignores its late observation', async () => {
  const f = await cutFixture();
  let finish!: (value: { path: string; kind: 'file'; revision: string }) => void;
  vi.mocked(observeProjectFileNode).mockImplementation(
    () =>
      new Promise((resolve) => {
        finish = resolve;
      })
  );
  fireEvent.keyDown(f.tree, { key: 'x', ctrlKey: true });
  const signal = vi.mocked(observeProjectFileNode).mock.calls.at(-1)![2];
  fireEvent.keyDown(f.tree, { key: 'Escape' });
  expect(signal?.aborted).toBe(true);
  expect((screen.getByRole('button', { name: '新建文件' }) as HTMLButtonElement).disabled).toBe(
    false
  );
  await act(async () => finish({ path: 'src/main.ts', kind: 'file', revision: 'late' }));
  expect(screen.queryByText('已剪切 main.ts')).toBeNull();
  fireEvent.click(screen.getByText('target', { exact: true }));
  fireEvent.keyDown(f.tree, { key: 'v', ctrlKey: true });
  expect(moveProjectFileNode).not.toHaveBeenCalled();
});
it('offers cut and paste in the menu and prevents moving a directory into itself', async () => {
  const f = await cutFixture();
  fireEvent.contextMenu(screen.getByRole('treeitem', { name: 'src' }));
  fireEvent.click(await screen.findByRole('menuitem', { name: /剪切/ }));
  await screen.findByText('已剪切 src');
  fireEvent.keyDown(f.tree, { key: 'v', ctrlKey: true });
  expect(moveProjectFileNode).not.toHaveBeenCalled();
  fireEvent.contextMenu(screen.getByRole('treeitem', { name: 'target' }));
  fireEvent.click(await screen.findByRole('menuitem', { name: /粘贴/ }));
  await waitFor(() =>
    expect(moveProjectFileNode).toHaveBeenCalledWith('project', 'src', 'target/src', 'cut-revision')
  );
});

it('copies saved content without moving or saving source drafts and allows pasting again', async () => {
  const f = await cutFixture();
  fireEvent.keyDown(f.tree, { key: 'c', ctrlKey: true });
  await screen.findByText('已复制 main.ts（已保存内容）');
  expect(screen.getByRole('treeitem', { name: 'main.ts' }).getAttribute('data-file-cut')).not.toBe(
    'true'
  );
  fireEvent.click(screen.getByText('target', { exact: true }));
  fireEvent.keyDown(f.tree, { key: 'v', ctrlKey: true });
  await waitFor(() =>
    expect(copyProjectFileNode).toHaveBeenCalledWith(
      'project',
      'src/main.ts',
      'target/main.ts',
      'cut-revision'
    )
  );
  expect(moveProjectFileNode).not.toHaveBeenCalled();
  expect(writeProjectFile).not.toHaveBeenCalled();
  expect(f.beforeFileChange).not.toHaveBeenCalled();
  expect(f.fileMoved).not.toHaveBeenCalled();
  expect(screen.getByText('已复制 main.ts（已保存内容）')).toBeTruthy();
});
it('names a same-directory copy without permitting an overwrite through Enter', async () => {
  const f = await cutFixture();
  fireEvent.keyDown(f.tree, { key: 'c', metaKey: true });
  await screen.findByText('已复制 main.ts（已保存内容）');
  fireEvent.keyDown(f.tree, { key: 'v', metaKey: true });
  const input = await screen.findByRole('textbox', { name: '副本名称' });
  expect((input as HTMLInputElement).value).toBe('main 副本.ts');
  fireEvent.change(input, { target: { value: 'main.ts' } });
  fireEvent.keyDown(input, { key: 'Enter' });
  expect(copyProjectFileNode).not.toHaveBeenCalled();
  fireEvent.change(input, { target: { value: 'another.ts' } });
  fireEvent.click(screen.getByRole('button', { name: '复制' }));
  await waitFor(() =>
    expect(copyProjectFileNode).toHaveBeenCalledWith(
      'project',
      'src/main.ts',
      'src/another.ts',
      'cut-revision'
    )
  );
  expect(f.fileMoved).not.toHaveBeenCalled();
});
it('clears failed copy state and does not blindly repeat a possibly partial copy', async () => {
  const f = await cutFixture();
  vi.mocked(copyProjectFileNode).mockRejectedValue(new Error('部分文件已保留'));
  fireEvent.keyDown(f.tree, { key: 'c', ctrlKey: true });
  await screen.findByText('已复制 main.ts（已保存内容）');
  fireEvent.click(screen.getByText('target', { exact: true }));
  fireEvent.keyDown(f.tree, { key: 'v', ctrlKey: true });
  await screen.findByText(/部分文件已保留；请刷新核对后重新复制/);
  fireEvent.keyDown(f.tree, { key: 'v', ctrlKey: true });
  expect(copyProjectFileNode).toHaveBeenCalledTimes(1);
  expect(screen.queryByText('已复制 main.ts（已保存内容）')).toBeNull();
});
it('copies folders from the shared menu and rejects pasting inside the source', async () => {
  const f = await cutFixture();
  fireEvent.contextMenu(screen.getByRole('treeitem', { name: 'src' }));
  fireEvent.click(await screen.findByRole('menuitem', { name: '复制' }));
  await screen.findByText('已复制 src（已保存内容）');
  fireEvent.keyDown(f.tree, { key: 'v', ctrlKey: true });
  expect(copyProjectFileNode).not.toHaveBeenCalled();
  fireEvent.click(screen.getByText('target', { exact: true }));
  fireEvent.keyDown(f.tree, { key: 'v', ctrlKey: true });
  await waitFor(() =>
    expect(copyProjectFileNode).toHaveBeenCalledWith('project', 'src', 'target/src', 'cut-revision')
  );
});
it('cancels copy preparation and ignores a late observation', async () => {
  const f = await cutFixture();
  let finish!: (value: { path: string; kind: 'file'; revision: string }) => void;
  vi.mocked(observeProjectFileNode).mockImplementation(
    () =>
      new Promise((resolve) => {
        finish = resolve;
      })
  );
  fireEvent.keyDown(f.tree, { key: 'c', ctrlKey: true });
  const signal = vi.mocked(observeProjectFileNode).mock.calls.at(-1)![2];
  fireEvent.click(await screen.findByRole('button', { name: '取消复制' }));
  expect(signal?.aborted).toBe(true);
  await act(async () => finish({ path: 'src/main.ts', kind: 'file', revision: 'late' }));
  fireEvent.click(screen.getByText('target', { exact: true }));
  fireEvent.keyDown(f.tree, { key: 'v', ctrlKey: true });
  expect(copyProjectFileNode).not.toHaveBeenCalled();
});

it('keeps a copied reference across project navigation and pastes through the cross-project endpoint', async () => {
  const f = await cutFixture();
  fireEvent.keyDown(f.tree, { key: 'c', ctrlKey: true });
  await screen.findByText('已复制 main.ts（已保存内容）');
  cleanup();
  render(<ProjectFileTree projectId="second-project" />);
  await screen.findByRole('treeitem', { name: 'target' });
  fireEvent.contextMenu(screen.getByRole('treeitem', { name: 'target' }));
  fireEvent.click(await screen.findByRole('menuitem', { name: /粘贴/ }));
  await waitFor(() =>
    expect(copyProjectFileToProject).toHaveBeenCalledWith(
      'project',
      'src/main.ts',
      'second-project',
      'target/main.ts',
      'cut-revision'
    )
  );
  expect(copyProjectFileNode).not.toHaveBeenCalled();
  expect(moveProjectFileNode).not.toHaveBeenCalled();
  expect(f.beforeFileChange).not.toHaveBeenCalled();
});
it('does not turn a cross-project cut into an unverified copy-and-delete', async () => {
  const f = await cutFixture();
  fireEvent.keyDown(f.tree, { key: 'x', ctrlKey: true });
  await screen.findByText('已剪切 main.ts');
  cleanup();
  render(<ProjectFileTree projectId="second-project" />);
  await screen.findByRole('treeitem', { name: 'target' });
  await screen.findByText('已剪切 main.ts（请在源项目内粘贴）');
  fireEvent.contextMenu(screen.getByRole('treeitem', { name: 'target' }));
  expect(
    (await screen.findByRole('menuitem', { name: /粘贴/ })).getAttribute('aria-disabled')
  ).toBe('true');
  expect(copyProjectFileToProject).not.toHaveBeenCalled();
  expect(moveProjectFileNode).not.toHaveBeenCalled();
});

it('labels project references and keeps filesystem mutations away from them', async () => {
  prepareFiles();
  const open = vi.fn();
  const fileOpen = vi.fn();
  render(
    <FileOpenProvider
      openFile={() => false}
      project={{
        openProjectFile: fileOpen,
        openGit: vi.fn(),
        openProjectReference: open,
        fileMoved: vi.fn(),
        beforeFileChange: async () => true
      }}
    >
      <ProjectFileTree
        projectId="project"
        references={[
          {
            id: 'reference',
            projectId: 'project',
            kind: 'document',
            documentId: 'document',
            title: '固定需求.md',
            format: 'markdown',
            pinnedVersion: 2,
            pinnedDigest: 'sha256:a',
            lifecycle: 'active',
            source: 'revised',
            currentVersion: 3,
            addedAt: '',
            removedAt: null
          }
        ]}
      />
    </FileOpenProvider>
  );
  const title = await screen.findByText('固定需求.md');
  expect(screen.getByText('项目参考')).toBeTruthy();
  fireEvent.click(title);
  expect(open).toHaveBeenCalledOnce();
  fireEvent.doubleClick(title);
  expect(open).toHaveBeenCalledWith('project', 'reference', '固定需求.md');
  expect(fileOpen).not.toHaveBeenCalled();
  const tree = screen.getByRole('tree');
  for (const event of [
    { key: 'Delete' },
    { key: 'F2' },
    { key: 'x', ctrlKey: true },
    { key: 'c', ctrlKey: true }
  ])
    fireEvent.keyDown(tree, event);
  expect(observeProjectFileNode).not.toHaveBeenCalled();
  expect(readProjectFile).not.toHaveBeenCalled();
  expect(removeProjectFile).not.toHaveBeenCalled();
  expect(screen.queryByRole('dialog')).toBeNull();
});

it('creates inside the empty directory reached from the project file list', async () => {
  prepareFiles();
  vi.mocked(listProjectFiles).mockImplementation(async (_id, prefix = '') => ({
    prefix,
    truncated: false,
    entries: prefix ? [] : [{ name: 'drafts', kind: 'directory', version: null, sizeBytes: null }]
  }));
  vi.mocked(createProjectDirectory).mockResolvedValue({
    path: 'drafts/ideas',
    kind: 'directory',
    revision: 'new'
  });
  render(
    <FileOpenProvider
      openFile={() => true}
      project={{ openProjectFile: vi.fn(), openGit: vi.fn() }}
    >
      <ProjectFileTree projectId="project" presentation="directory" />
    </FileOpenProvider>
  );
  fireEvent.click(
    await within(screen.getByRole('list', { name: '文件列表' })).findByText('drafts')
  );
  const empty = (await screen.findByRole('heading', { name: '此文件夹为空' })).closest('section')!;
  fireEvent.click(within(empty).getByRole('button', { name: '新建文件夹' }));
  const input = await screen.findByRole('textbox', { name: '文件夹名称' });
  fireEvent.change(input, { target: { value: 'ideas' } });
  fireEvent.keyDown(input, { key: 'Enter', code: 'Enter', keyCode: 13 });
  await waitFor(() =>
    expect(createProjectDirectory).toHaveBeenCalledWith('project', 'drafts/ideas')
  );
});
