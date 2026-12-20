import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { beforeEach, expect, it, vi } from 'vitest';
import { PersonalFileTree } from './PersonalFileTree';

const state = vi.hoisted(() => ({
  nested: false,
  readOnly: false,
  manage: true,
  operation: vi.fn(),
  open: vi.fn()
}));
vi.mock('../../shared/hooks/useFileReadOnlyPresentation', () => ({
  useFileReadOnlyPresentation: () => state.readOnly
}));
vi.mock('./fileCatalogOperations', () => ({
  FILE_CATALOG_CHANGED: 'files-changed',
  useFileCatalogOperation: () => state.operation
}));
vi.mock('../../shared/pluginUI/fileNavigation', () => ({
  useFileOpen: () => state.open,
  useFileBrowserNavigation: () => null,
  fileEntryKey: (file: { id: string }) => file.id
}));
vi.mock('./FileEntries', () => ({
  readFileDirectory: async (parentId: string) => ({
    data:
      state.nested && !parentId
        ? [{ id: 'folder', name: '工作记录', kind: 'folder', mediaType: '', version: null }]
        : [
            {
              id: 'document',
              name: '记录.txt',
              kind: 'document',
              mediaType: 'text/plain',
              sizeBytes: 4,
              version: 1,
              updatedAt: '',
              parentId: null
            }
          ],
    directoriesReady: true,
    access: { manage: state.manage },
    hasMore: false,
    ancestors: []
  })
}));
const preview = vi.fn();
beforeEach(() => {
  preview.mockClear();
  state.nested = false;
  state.manage = true;
  state.operation.mockReset();
  state.open.mockReset();
});
it.each([false, true])(
  'keeps personal file mutations behind the phone reading policy: %s',
  async (readOnly) => {
    state.readOnly = readOnly;
    render(
      <MemoryRouter>
        <PersonalFileTree onPreview={preview} />
      </MemoryRouter>
    );
    const row = await screen.findByRole('treeitem', { name: '记录.txt' });
    await waitFor(() =>
      expect(screen.getByRole('region', { name: '会话产物' }).getAttribute('aria-busy')).toBe(
        'false'
      )
    );
    expect(screen.queryAllByRole('button', { name: '新建文本文件' })).toHaveLength(
      readOnly ? 0 : 1
    );
    expect(screen.queryAllByRole('button', { name: '新建文件夹' })).toHaveLength(readOnly ? 0 : 1);
    fireEvent.click(screen.getByText('记录.txt'));
    expect(preview).toHaveBeenCalledOnce();
    expect(state.open).not.toHaveBeenCalled();
    fireEvent.keyDown(row, { key: 'Enter' });
    expect(state.open).toHaveBeenCalledOnce();
    fireEvent.keyDown(row, { key: 'F2' });
    if (readOnly) {
      expect(screen.queryByRole('dialog')).toBeNull();
      fireEvent.contextMenu(row);
      await screen.findByRole('menuitem', { name: '打开' });
      for (const name of ['重命名', '删除', '剪切', '复制', '粘贴']) {
        expect(screen.queryByRole('menuitem', { name })).toBeNull();
      }
      expect(state.operation).not.toHaveBeenCalled();
    } else {
      await screen.findByRole('dialog');
    }
  }
);

it('honors trusted host manage=false on a wide pointer UI while retaining preview', async () => {
  state.readOnly = false;
  state.manage = false;
  render(
    <MemoryRouter>
      <PersonalFileTree onPreview={preview} />
    </MemoryRouter>
  );
  const row = await screen.findByRole('treeitem', { name: '记录.txt' });
  await waitFor(() =>
    expect(screen.getByRole('region', { name: '会话产物' }).getAttribute('aria-busy')).toBe('false')
  );
  expect(screen.queryByRole('button', { name: '新建文本文件' })).toBeNull();
  fireEvent.keyDown(row, { key: 'F2' });
  expect(screen.queryByRole('dialog')).toBeNull();
  fireEvent.click(screen.getByText('记录.txt'));
  expect(state.open).not.toHaveBeenCalled();
  fireEvent.keyDown(row, { key: 'Enter' });
  expect(state.open).toHaveBeenCalledOnce();
  expect(state.operation).not.toHaveBeenCalled();
});

it('creates in the selected file’s parent after a single-click preview', async () => {
  state.nested = true;
  state.readOnly = false;
  state.operation.mockResolvedValue(true);
  render(
    <MemoryRouter>
      <PersonalFileTree onPreview={preview} />
    </MemoryRouter>
  );
  fireEvent.click(await screen.findByText('工作记录'));
  fireEvent.click(await screen.findByText('记录.txt'));
  fireEvent.click(screen.getByRole('button', { name: '新建文件夹' }));
  fireEvent.click(await screen.findByRole('button', { name: '确定' }));
  expect(state.operation).toHaveBeenCalledWith('create-folder', undefined, 'folder', '新建文件夹');
  expect(state.open).not.toHaveBeenCalled();
});
