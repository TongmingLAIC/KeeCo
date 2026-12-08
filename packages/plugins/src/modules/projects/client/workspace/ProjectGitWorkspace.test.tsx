import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { ProjectGitWorkspace } from './ProjectGitWorkspace';
import {
  getProjectGitOperation,
  getProjectWorkspace,
  getProjectWorkspaceDiff,
  getProjectWorkspaceLog,
  getProjectGitIndex,
  updateProjectGitIndex,
  getProjectGitConflict
} from '@keeco/plugins/projects/client/projectApi';
vi.mock('@keeco/plugins/projects/client/projectApi', () => ({
  getProjectRecovery: async () => ({
    available: false,
    revision: '',
    entries: [],
    truncated: false
  }),
  getProjectGitOperation: vi.fn(),
  actProjectGitOperation: vi.fn(),
  getProjectWorkspace: vi.fn(),
  getProjectWorkspaceDiff: vi.fn(),
  getProjectWorkspaceLog: vi.fn(),
  getProjectGitIndex: vi.fn(),
  updateProjectGitIndex: vi.fn(),
  getProjectGitConflict: vi.fn(),
  resolveProjectGitConflict: vi.fn(),
  getProjectCommitPreview: vi.fn(),
  commitProjectStaged: vi.fn()
}));
vi.mock('@keeco/components/advanced/CodeEditor', () => ({
  default: ({ value }: { value: string }) => <pre>{value}</pre>
}));
vi.mock('@keeco/components/advanced/fileExplorer/ProjectDiffRuntime', () => ({
  default: ({ patch }: { patch: string }) => <pre>{patch}</pre>
}));
beforeEach(() => {
  vi.mocked(getProjectGitOperation).mockResolvedValue({
    revision: 'a'.repeat(64),
    kind: null,
    branch: 'main',
    conflicts: [],
    changedPaths: [],
    affectedPaths: [],
    stagedPaths: [],
    message: '',
    author: { name: '', email: '' }
  });
  vi.mocked(getProjectGitIndex).mockResolvedValue({
    revision: 'a'.repeat(64),
    stagePaths: ['a.ts', 'src/a.ts'],
    unstagePaths: ['src/a.ts'],
    blockedPaths: []
  });
});
afterEach(() => {
  cleanup();
  vi.resetAllMocks();
});
function changeBrowser() {
  return within(screen.getByRole('navigation', { name: 'Git 变更文件' }));
}
function changeRows() {
  return within(changeBrowser().getByLabelText('Git 变更文件文件区域'));
}
async function openChangeFolder(...parts: string[]) {
  const path = within(changeBrowser().getByRole('navigation', { name: '文件夹路径' }));
  fireEvent.click(path.getByRole('button', { name: 'Git 变更文件' }));
  for (const name of parts) fireEvent.click(await changeRows().findByRole('button', { name }));
}

it('reads staged and unstaged changes separately with the selected canonical path', async () => {
  vi.mocked(getProjectWorkspace).mockResolvedValue({
    state: null,
    status: {
      branch: 'main',
      dirtyFiles: 1,
      entries: ['AM src/a.ts'],
      entriesTruncated: false,
      exitCode: 0
    }
  });
  vi.mocked(getProjectWorkspaceDiff).mockResolvedValue({
    exitCode: 0,
    patch: 'diff --git a/src/a.ts b/src/a.ts',
    truncated: false,
    totalBytes: 1
  });
  render(<ProjectGitWorkspace projectId="p" actionsContainer={null} />);
  await screen.findByLabelText('Git 差异');
  await openChangeFolder('已暂存', '已暂存: src');
  fireEvent.click(await changeRows().findByRole('button', { name: '已暂存: src/a.ts' }));
  expect(
    within(changeRows().getByRole('button', { name: '已暂存: src/a.ts' })).getByText('A')
  ).toBeTruthy();
  await waitFor(() =>
    expect(getProjectWorkspaceDiff).toHaveBeenLastCalledWith('p', 'src/a.ts', true)
  );
  await screen.findByLabelText('Git 差异');
  fireEvent.click(screen.getByRole('button', { name: '并排查看' }));
  fireEvent.click(screen.getByRole('button', { name: '自动换行' }));
  await openChangeFolder('未暂存', '未暂存: src');
  fireEvent.click(await changeRows().findByRole('button', { name: '未暂存: src/a.ts' }));
  expect(
    within(changeRows().getByRole('button', { name: '未暂存: src/a.ts' })).getByText('M')
  ).toBeTruthy();
  await waitFor(() =>
    expect(getProjectWorkspaceDiff).toHaveBeenLastCalledWith('p', 'src/a.ts', false)
  );
  await waitFor(() =>
    expect(screen.getByLabelText('Git 差异').getAttribute('data-layout')).toBe('split')
  );
  expect(screen.getByRole('button', { name: '自动换行' }).getAttribute('aria-pressed')).toBe(
    'true'
  );
  fireEvent(window, new CustomEvent('keeco-project-files-changed', { detail: 'p' }));
  await waitFor(() => expect(getProjectWorkspace).toHaveBeenCalledTimes(2));
  expect(
    await changeRows().findByRole('button', { name: '未暂存: src/a.ts', current: true })
  ).toBeTruthy();
  await openChangeFolder('已暂存', '已暂存: src');
  expect(await changeRows().findByRole('button', { name: '已暂存: src/a.ts' })).toBeTruthy();
});
it('reports unavailable Git without claiming a clean repository', async () => {
  vi.mocked(getProjectWorkspace).mockRejectedValue(new Error('Git 未开启'));
  render(<ProjectGitWorkspace projectId="p" actionsContainer={null} />);
  expect((await screen.findByRole('alert')).textContent).toBe('Git 未开启');
  expect(getProjectWorkspaceDiff).not.toHaveBeenCalled();
  expect(screen.queryByText('没有已跟踪文件的未暂存差异')).toBeNull();
});

it('removes the refresh overlay when the selected file becomes conflicted', async () => {
  const before = {
    state: null,
    status: {
      branch: 'main',
      dirtyFiles: 1,
      entries: [' M a.ts'],
      entriesTruncated: false,
      exitCode: 0
    }
  };
  vi.mocked(getProjectWorkspace)
    .mockResolvedValueOnce(before)
    .mockResolvedValueOnce({
      ...before,
      status: { ...before.status, entries: ['UU a.ts'] }
    });
  vi.mocked(getProjectWorkspaceDiff).mockResolvedValue({
    exitCode: 0,
    patch: 'diff --git a/a.ts b/a.ts\n@@ -1 +1 @@\n-old\n+new',
    truncated: false,
    totalBytes: 40
  });
  vi.mocked(getProjectGitConflict).mockResolvedValue({
    path: 'a.ts',
    revision: 'a'.repeat(64),
    base: { state: 'absent' },
    current: { state: 'absent' },
    incoming: { state: 'absent' },
    working: { state: 'absent' },
    canResolve: true,
    hasMarkers: false
  });
  render(<ProjectGitWorkspace projectId="p" actionsContainer={null} />);
  await screen.findByRole('navigation', { name: 'Git 变更文件' });
  await openChangeFolder('未暂存');
  fireEvent.click(await changeRows().findByRole('button', { name: '未暂存: a.ts' }));
  await waitFor(() => expect(getProjectWorkspaceDiff).toHaveBeenLastCalledWith('p', 'a.ts', false));
  await screen.findByLabelText('Git 差异');

  fireEvent(window, new CustomEvent('keeco-project-files-changed', { detail: 'p' }));

  await screen.findByRole('region', { name: '处理文件冲突' });
  expect(screen.queryByText('正在刷新…')).toBeNull();
});

it('removes the refresh overlay after a status read interrupts a pending diff and fails', async () => {
  const before = {
    state: null,
    status: {
      branch: 'main',
      dirtyFiles: 1,
      entries: [' M a.ts'],
      entriesTruncated: false,
      exitCode: 0
    }
  };
  vi.mocked(getProjectWorkspace)
    .mockResolvedValueOnce(before)
    .mockResolvedValueOnce(before)
    .mockRejectedValueOnce(new Error('Git status unavailable'));
  vi.mocked(getProjectWorkspaceDiff)
    .mockResolvedValueOnce({
      exitCode: 0,
      patch: 'diff --git a/a.ts b/a.ts\n@@ -1 +1 @@\n-old\n+new',
      truncated: false,
      totalBytes: 40
    })
    .mockImplementationOnce(() => new Promise(() => {}));
  render(<ProjectGitWorkspace projectId="p" actionsContainer={null} />);
  await screen.findByLabelText('Git 差异');
  await waitFor(() => expect(screen.queryByText('正在刷新…')).toBeNull());

  fireEvent(window, new CustomEvent('keeco-project-files-changed', { detail: 'p' }));
  await screen.findByText('正在刷新…');
  await waitFor(() => expect(getProjectWorkspaceDiff).toHaveBeenCalledTimes(2));
  fireEvent(window, new CustomEvent('keeco-project-files-changed', { detail: 'p' }));

  await screen.findByText('Git status unavailable');
  expect(screen.queryByText('正在刷新…')).toBeNull();
});

it('hides another file’s diff when selection changes during a status refresh', async () => {
  const workspace = {
    state: null,
    status: {
      branch: 'main',
      dirtyFiles: 2,
      entries: [' M first.txt', ' M second.txt'],
      entriesTruncated: false,
      exitCode: 0
    }
  };
  let finishRefresh!: (value: typeof workspace) => void;
  vi.mocked(getProjectWorkspace)
    .mockResolvedValueOnce(workspace)
    .mockImplementationOnce(() => new Promise((resolve) => (finishRefresh = resolve)));
  vi.mocked(getProjectWorkspaceDiff).mockImplementation(async (_projectId, path) => ({
    exitCode: 0,
    patch: `changes to ${path}`,
    truncated: false,
    totalBytes: 20
  }));
  render(
    <ProjectGitWorkspace
      projectId="p"
      actionsContainer={null}
      focus={{ path: 'first.txt', staged: false }}
    />
  );
  await screen.findByText('changes to first.txt');
  await openChangeFolder('未暂存');
  const second = await changeRows().findByRole('button', { name: '未暂存: second.txt' });

  fireEvent(window, new CustomEvent('keeco-project-files-changed', { detail: 'p' }));
  fireEvent.click(second);

  expect(screen.queryByText('changes to first.txt')).toBeNull();
  expect(screen.getByText('读取差异…')).toBeTruthy();
  finishRefresh(workspace);
  await screen.findByText('changes to second.txt');
});

it('shows the requested file when opening or reusing a project changes tab', async () => {
  vi.mocked(getProjectWorkspace).mockResolvedValue({
    state: null,
    status: {
      branch: 'main',
      dirtyFiles: 2,
      entries: [' M workflow.json', 'A  catalog.json'],
      entriesTruncated: false,
      exitCode: 0
    }
  });
  vi.mocked(getProjectWorkspaceDiff).mockResolvedValue({
    exitCode: 0,
    patch: '',
    truncated: false,
    totalBytes: 0
  });
  const { rerender } = render(
    <ProjectGitWorkspace
      projectId="p"
      actionsContainer={null}
      focus={{ path: 'catalog.json', staged: true }}
    />
  );
  await waitFor(() =>
    expect(getProjectWorkspaceDiff).toHaveBeenLastCalledWith('p', 'catalog.json', true)
  );
  rerender(
    <ProjectGitWorkspace
      projectId="p"
      actionsContainer={null}
      focus={{ path: 'workflow.json', staged: false }}
    />
  );
  await waitFor(() =>
    expect(getProjectWorkspaceDiff).toHaveBeenLastCalledWith('p', 'workflow.json', false)
  );
});

it('refreshes an open diff after saving a file in the same project', async () => {
  vi.mocked(getProjectWorkspace).mockResolvedValue({
    state: null,
    status: {
      branch: 'main',
      dirtyFiles: 1,
      entries: [' M src/a.ts'],
      entriesTruncated: false,
      exitCode: 0
    }
  });
  vi.mocked(getProjectWorkspaceDiff)
    .mockResolvedValueOnce({ exitCode: 0, patch: 'before save', truncated: false, totalBytes: 11 })
    .mockResolvedValue({ exitCode: 0, patch: 'after save', truncated: false, totalBytes: 10 });
  render(<ProjectGitWorkspace projectId="p" actionsContainer={null} />);
  await screen.findByText('before save');
  fireEvent(window, new CustomEvent('keeco-project-files-changed', { detail: 'other' }));
  expect(getProjectWorkspace).toHaveBeenCalledTimes(1);
  fireEvent(window, new CustomEvent('keeco-project-files-changed', { detail: 'p' }));
  await screen.findByText('after save');
  expect(getProjectWorkspace).toHaveBeenCalledTimes(2);
});

it('omits empty groups and gives history the whole content area', async () => {
  vi.mocked(getProjectWorkspace).mockResolvedValue({
    state: null,
    status: {
      branch: 'main',
      dirtyFiles: 1,
      entries: [' M a.ts'],
      entriesTruncated: false,
      exitCode: 0
    }
  });
  vi.mocked(getProjectWorkspaceDiff).mockResolvedValue({
    exitCode: 0,
    patch: 'file change',
    truncated: false,
    totalBytes: 11
  });
  vi.mocked(getProjectWorkspaceLog).mockResolvedValue({
    exitCode: 0,
    entries: ['abc123 saved file']
  });
  const actions = document.createElement('div');
  document.body.append(actions);
  const view = render(<ProjectGitWorkspace projectId="p" actionsContainer={actions} />);
  await screen.findByText('file change');
  expect(screen.queryByRole('button', { name: '已暂存' })).toBeNull();
  fireEvent.click(screen.getByRole('button', { name: '提交历史' }));
  await screen.findByText('abc123 saved file');
  expect(screen.queryByRole('navigation', { name: 'Git 变更文件' })).toBeNull();
  fireEvent.click(screen.getByRole('button', { name: '查看差异' }));
  await screen.findByText('file change');
  expect(screen.getByRole('navigation', { name: 'Git 变更文件' })).toBeTruthy();
  view.unmount();
  actions.remove();
});

it('stages the selected file against the displayed revision and keeps failed operations visible', async () => {
  vi.mocked(getProjectWorkspace).mockResolvedValue({
    state: null,
    status: {
      branch: 'main',
      dirtyFiles: 1,
      entries: [' M a.ts'],
      entriesTruncated: false,
      exitCode: 0
    }
  });
  vi.mocked(getProjectWorkspaceDiff).mockResolvedValue({
    exitCode: 0,
    patch: 'working change',
    truncated: false,
    totalBytes: 1
  });
  vi.mocked(updateProjectGitIndex).mockRejectedValueOnce(new Error('文件已变化，请刷新后重试。'));
  render(<ProjectGitWorkspace projectId="p" actionsContainer={null} />);
  await screen.findByRole('navigation', { name: 'Git 变更文件' });
  await openChangeFolder('未暂存');
  const stage = await screen.findByRole('button', { name: '暂存文件：a.ts' });
  await waitFor(() => expect(stage.hasAttribute('disabled')).toBe(false));
  fireEvent.click(stage);
  await screen.findByText('文件已变化，请刷新后重试。');
  expect(updateProjectGitIndex).toHaveBeenCalledWith('p', {
    action: 'stage',
    paths: ['a.ts'],
    expectedRevision: 'a'.repeat(64)
  });
  await waitFor(() => expect(getProjectWorkspace).toHaveBeenCalledTimes(2));
  expect(screen.getByText('文件已变化，请刷新后重试。')).toBeTruthy();
  vi.mocked(updateProjectGitIndex).mockResolvedValue({ action: 'stage', paths: ['a.ts'] });
  await openChangeFolder();
  const retry = await screen.findByRole('button', { name: '暂存此组变更：未暂存' });
  await waitFor(() => expect(retry.hasAttribute('disabled')).toBe(false));
  fireEvent.click(retry);
  await screen.findByText('已暂存 1 个文件');
  expect(screen.queryByText('文件已变化，请刷新后重试。')).toBeNull();
});

it('groups conflicts once, opens resolution rather than combined diff, and offers no ordinary stage action', async () => {
  vi.mocked(getProjectWorkspace).mockResolvedValue({
    state: null,
    status: {
      branch: 'main',
      dirtyFiles: 1,
      entries: ['UU a.ts'],
      entriesTruncated: false,
      exitCode: 0
    }
  });
  vi.mocked(getProjectGitConflict).mockResolvedValue({
    path: 'a.ts',
    revision: 'a'.repeat(64),
    base: { state: 'absent' },
    current: { state: 'absent' },
    incoming: { state: 'absent' },
    working: { state: 'absent' },
    canResolve: true,
    hasMarkers: false
  });
  render(<ProjectGitWorkspace projectId="p" actionsContainer={null} />);
  await screen.findByRole('region', { name: '处理文件冲突' });
  await openChangeFolder('待解决');
  await changeRows().findByRole('button', { name: '待解决: a.ts' });
  expect(screen.queryByRole('button', { name: '未暂存: a.ts' })).toBeNull();
  expect(screen.queryByRole('button', { name: '已暂存: a.ts' })).toBeNull();
  expect(screen.queryByRole('button', { name: '暂存文件：a.ts' })).toBeNull();
  expect(getProjectWorkspaceDiff).not.toHaveBeenCalled();
});

it('clears a failed ordinary diff when switching back to a conflict', async () => {
  vi.mocked(getProjectWorkspace).mockResolvedValue({
    state: null,
    status: {
      branch: 'main',
      dirtyFiles: 2,
      entries: ['UU a.ts', ' M b.ts'],
      entriesTruncated: false,
      exitCode: 0
    }
  });
  vi.mocked(getProjectGitConflict).mockResolvedValue({
    path: 'a.ts',
    revision: 'a'.repeat(64),
    base: { state: 'absent' },
    current: { state: 'absent' },
    incoming: { state: 'absent' },
    working: { state: 'absent' },
    canResolve: true,
    hasMarkers: false
  });
  vi.mocked(getProjectWorkspaceDiff).mockRejectedValue(new Error('diff unavailable'));
  render(<ProjectGitWorkspace projectId="p" actionsContainer={null} />);
  await screen.findByRole('region', { name: '处理文件冲突' });
  await screen.findByRole('navigation', { name: 'Git 变更文件' });
  await openChangeFolder('未暂存');
  fireEvent.click(await changeRows().findByRole('button', { name: '未暂存: b.ts' }));
  await screen.findByText('diff unavailable');
  await openChangeFolder('待解决');
  fireEvent.click(await changeRows().findByRole('button', { name: '待解决: a.ts' }));
  await screen.findByRole('region', { name: '处理文件冲突' });
  expect(screen.queryByText('diff unavailable')).toBeNull();
});

it('refreshes external changes on return without losing the selected staged file', async () => {
  vi.mocked(getProjectWorkspace).mockResolvedValue({
    state: null,
    status: {
      branch: 'main',
      dirtyFiles: 1,
      entries: ['AM src/a.ts'],
      entriesTruncated: false,
      exitCode: 0
    }
  });
  vi.mocked(getProjectWorkspaceDiff).mockResolvedValue({
    exitCode: 0,
    patch: 'diff --git a/src/a.ts b/src/a.ts',
    truncated: false,
    totalBytes: 1
  });
  const view = render(<ProjectGitWorkspace projectId="p" actionsContainer={null} active />);
  await screen.findByLabelText('Git 差异');
  await openChangeFolder('已暂存', '已暂存: src');
  fireEvent.click(await changeRows().findByRole('button', { name: '已暂存: src/a.ts' }));
  await waitFor(() =>
    expect(getProjectWorkspaceDiff).toHaveBeenLastCalledWith('p', 'src/a.ts', true)
  );
  view.rerender(<ProjectGitWorkspace projectId="p" actionsContainer={null} active={false} />);
  fireEvent.focus(window);
  expect(getProjectWorkspace).toHaveBeenCalledTimes(1);
  view.rerender(<ProjectGitWorkspace projectId="p" actionsContainer={null} active />);
  await waitFor(() => expect(getProjectWorkspace).toHaveBeenCalledTimes(2));
  await waitFor(() =>
    expect(getProjectWorkspaceDiff).toHaveBeenLastCalledWith('p', 'src/a.ts', true)
  );
  fireEvent.focus(window);
  await waitFor(() => expect(getProjectWorkspace).toHaveBeenCalledTimes(3));
});
