import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { ProjectFileQuickOpen } from './ProjectFileQuickOpen';
import { FileOpenProvider } from '@keeco/shared/pluginUI/fileNavigation';
import { listProjectFilePaths } from '@keeco/plugins/projects/client/projectApi';
vi.mock('@keeco/plugins/projects/client/projectApi', () => ({
  listProjectFilePaths: vi.fn()
}));
afterEach(() => {
  cleanup();
  vi.resetAllMocks();
});
function show(projectId = 'project') {
  const open = vi.fn(),
    close = vi.fn();
  const renderNode = (id: string) => (
    <FileOpenProvider openFile={() => false} project={{ openProjectFile: open, openGit: vi.fn() }}>
      <ProjectFileQuickOpen projectId={id} open onClose={close} />
    </FileOpenProvider>
  );
  const view = render(renderNode(projectId));
  return { open, close, changeProject: (id: string) => view.rerender(renderNode(id)) };
}
it('finds unopened nested paths with fuzzy matching and opens a pinned editor from the keyboard', async () => {
  vi.mocked(listProjectFilePaths).mockResolvedValue({
    paths: ['docs/App.md', 'src/components/App.tsx', '说明.xlsx'],
    truncated: false
  });
  const { open, close } = show();
  await screen.findByText('App.tsx');
  fireEvent.change(screen.getByRole('combobox'), { target: { value: 's/c/Ap' } });
  await waitFor(() => expect(screen.getAllByRole('option')).toHaveLength(1));
  expect(screen.getByRole('option').textContent).toContain('src/components/App.tsx');
  expect(screen.getByRole('option').querySelector('strong')?.textContent).toBe('App.tsx');
  fireEvent.keyDown(screen.getByRole('combobox'), { key: 'Enter' });
  expect(open).toHaveBeenCalledWith('project', 'src/components/App.tsx', { preview: false });
  expect(close).toHaveBeenCalled();
});
it('keeps focus in the input while arrow keys move the active result and IME Enter does not open', async () => {
  vi.mocked(listProjectFilePaths).mockResolvedValue({
    paths: ['one.ts', 'two.ts'],
    truncated: false
  });
  const { open } = show();
  await screen.findByText('2 个匹配');
  fireEvent.keyDown(screen.getByRole('combobox'), { key: 'ArrowDown' });
  expect(screen.getAllByRole('option')[1]?.getAttribute('aria-selected')).toBe('true');
  fireEvent.keyDown(screen.getByRole('combobox'), { key: 'Enter', isComposing: true });
  expect(open).not.toHaveBeenCalled();
  fireEvent.keyDown(screen.getByRole('combobox'), { key: 'Enter' });
  expect(open).toHaveBeenCalledWith('project', 'two.ts', { preview: false });
});
it('aborts the previous project scan and ignores late results', async () => {
  let finish!: (value: { paths: string[]; truncated: boolean }) => void;
  vi.mocked(listProjectFilePaths).mockImplementation((id) =>
    id === 'old'
      ? new Promise((resolve) => {
          finish = resolve;
        })
      : Promise.resolve({ paths: ['new.ts'], truncated: true })
  );
  const { changeProject } = show('old');
  const signal = vi.mocked(listProjectFilePaths).mock.calls[0]![1];
  changeProject('new');
  await screen.findByText('当前结果不完整。', { exact: false });
  finish({ paths: ['old-secret.ts'], truncated: false });
  await waitFor(() => expect(screen.getAllByRole('option')).toHaveLength(1));
  expect(signal.aborted).toBe(true);
  expect(screen.getByRole('option').textContent).toContain('new.ts');
  expect(screen.queryByText('old-secret.ts')).toBeNull();
});
it('shows access errors without inventing an empty workspace and can retry', async () => {
  vi.mocked(listProjectFilePaths)
    .mockRejectedValueOnce(new Error('项目访问已撤销'))
    .mockResolvedValueOnce({ paths: ['recovered.ts'], truncated: false });
  show();
  await screen.findByRole('alert');
  expect(screen.queryByText('项目中没有可打开的文件')).toBeNull();
  fireEvent.click(screen.getByRole('button', { name: '重试' }));
  await screen.findByText('1 个匹配');
  expect(screen.getByRole('option').textContent).toContain('recovered.ts');
});

it('searches references alongside files and opens the reference instead of a file path', async () => {
  vi.mocked(listProjectFilePaths).mockResolvedValue({ paths: ['README.md'], truncated: false });
  const referenceOpen = vi.fn(),
    fileOpen = vi.fn();
  render(
    <FileOpenProvider
      openFile={() => false}
      project={{ openProjectFile: fileOpen, openGit: vi.fn(), openProjectReference: referenceOpen }}
    >
      <ProjectFileQuickOpen
        projectId="project"
        open
        onClose={vi.fn()}
        references={[
          {
            id: 'reference',
            projectId: 'project',
            kind: 'document',
            documentId: 'document',
            title: '需求说明.md',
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
  await screen.findByText('2 个匹配');
  fireEvent.change(screen.getByRole('combobox'), { target: { value: '需求' } });
  expect(screen.getByText('项目参考 · 固定 v2 · 已有新版本 v3')).toBeTruthy();
  fireEvent.keyDown(screen.getByRole('combobox'), { key: 'Enter' });
  expect(referenceOpen).toHaveBeenCalledWith('project', 'reference', '需求说明.md');
  expect(fileOpen).not.toHaveBeenCalled();
});
