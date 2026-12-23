import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { LocalFoldersProvider } from './LocalFolders';
import { MaterialsNavigation } from './MaterialsNavigation';
import { MemoryRouter } from 'react-router-dom';
import { LocalFilesBrowser } from './LocalFilesBrowser';
import type { DesktopLocalFiles } from '@keeco/contracts';

vi.mock('@keeco/shared/auth/useSignedIn', () => ({ useSignedIn: () => true }));
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

function show(host: DesktopLocalFiles) {
  vi.stubGlobal('keecoHost', {
    version: 1,
    getStatus: vi.fn(),
    onStatus: vi.fn(),
    localFiles: host
  });
  return render(
    <MemoryRouter>
      <LocalFoldersProvider host={host}>
        <MaterialsNavigation area="files" current="local" />
        <LocalFilesBrowser />
      </LocalFoldersProvider>
    </MemoryRouter>
  );
}

async function directoryActions() {
  fireEvent.click(screen.getByRole('button', { name: '文件操作' }));
  return within(await screen.findByRole('menu'));
}

async function chooseFolderFromMenu() {
  fireEvent.click((await directoryActions()).getByRole('menuitem', { name: '打开文件夹' }));
}

it('resolves absolute Windows addresses through the open folder handle', async () => {
  const root = { token: 'selected', name: 'Application', trusted: false, path: 'D:\\Application' };
  const host: DesktopLocalFiles = {
    choose: vi.fn(async () => root),
    list: vi.fn<DesktopLocalFiles['list']>(async (_token, parts) =>
      parts.length
        ? [{ name: 'notes.txt', kind: 'document' }]
        : [{ name: 'KeeCo Files', kind: 'directory' }]
    ),
    setTrust: vi.fn(),
    createFolder: vi.fn().mockResolvedValue(true),
    open: vi.fn(),
    close: vi.fn(async () => {})
  };
  show(host);
  fireEvent.click(screen.getByRole('button', { name: '打开文件夹' }));
  await screen.findByRole('button', { name: 'KeeCo Files' });
  expect(screen.queryByRole('button', { name: '新建' })).toBeNull();
  expect(screen.queryByRole('group', { name: '所选文件操作' })).toBeNull();
  const address = () => screen.getByRole('button', { name: '输入文件夹路径' });
  expect(address().textContent).toBe('D:\\Application');
  const edit = () => fireEvent.click(address());
  const submit = (value: string) => {
    fireEvent.change(screen.getByRole('textbox', { name: '文件夹路径' }), { target: { value } });
    fireEvent.click(screen.getByRole('button', { name: '打开' }));
  };
  edit();
  submit('cd /d "d:\\application\\keeco files"');
  await screen.findByRole('button', { name: 'notes.txt' });
  expect(address().textContent).toBe('D:\\Application\\KeeCo Files');
  expect(host.list).toHaveBeenLastCalledWith(root.token, ['KeeCo Files']);
  vi.mocked(host.list).mockClear();
  edit();
  submit('D:\\Application\\..\\ApplicationOld');
  await screen.findByText('请先用「打开文件夹」选择目标目录。');
  expect(host.list).not.toHaveBeenCalled();
  expect(screen.getByRole('button', { name: 'notes.txt' })).toBeTruthy();
});

it('previews host-authorized bytes without launching an application or importing a document', async () => {
  const host: DesktopLocalFiles = {
    choose: vi.fn(async () => ({ token: 'preview-folder', name: 'Docs', trusted: false })),
    list: vi.fn(async () => [{ name: 'notes.txt', kind: 'document' as const }]),
    read: vi.fn(async () => ({
      bytes: new TextEncoder().encode('local original'),
      sizeBytes: 14,
      modifiedAt: '2026-11-22T00:00:00Z'
    })),
    open: vi.fn(),
    setTrust: vi.fn(),
    close: vi.fn(async () => {})
  };
  show(host);
  fireEvent.click(screen.getByRole('button', { name: '打开文件夹' }));
  fireEvent.click(await screen.findByRole('button', { name: 'notes.txt' }));
  await screen.findByText('local original');
  expect(host.read).toHaveBeenCalledWith('preview-folder', ['notes.txt']);
  expect(screen.getByRole('button', { name: '在系统中定位文件' })).toBeTruthy();
  vi.mocked(host.read!).mockResolvedValueOnce({
    bytes: new TextEncoder().encode('updated'),
    sizeBytes: 7,
    modifiedAt: '2026-11-23T00:00:00Z'
  });
  fireEvent.click(screen.getByRole('button', { name: '重新读取文件' }));
  await screen.findByText('updated');
  expect(host.read).toHaveBeenLastCalledWith('preview-folder', ['notes.txt']);
  expect(host.open).not.toHaveBeenCalled();
});

it('keeps the current directory on picker cancellation and releases its handle when leaving', async () => {
  const root = { token: 'test-handle', name: 'Example', trusted: false };
  const host = {
    choose: vi
      .fn<DesktopLocalFiles['choose']>()
      .mockResolvedValueOnce(root)
      .mockResolvedValue(null),
    list: vi
      .fn<DesktopLocalFiles['list']>()
      .mockResolvedValueOnce([{ name: 'Notes', kind: 'directory' }])
      .mockResolvedValue([{ name: 'plan.txt', kind: 'document' }]),
    setTrust: vi.fn<DesktopLocalFiles['setTrust']>().mockResolvedValue({ ...root, trusted: true }),
    open: vi.fn<DesktopLocalFiles['open']>().mockResolvedValue('opened'),
    close: vi.fn<DesktopLocalFiles['close']>().mockResolvedValue(undefined)
  };
  const ui = show(host);
  fireEvent.click(screen.getByRole('button', { name: '打开文件夹' }));
  fireEvent.click(await screen.findByRole('button', { name: 'Notes' }));
  expect(await screen.findByRole('button', { name: 'plan.txt' })).toBeTruthy();
  expect(host.list).toHaveBeenLastCalledWith(root.token, ['Notes']);
  expect(screen.queryByRole('button', { name: '打开文件夹' })).toBeNull();
  expect(screen.queryByRole('complementary', { name: '文件资源管理器' })).toBeNull();
  await chooseFolderFromMenu();
  await waitFor(() => expect(host.choose).toHaveBeenCalledTimes(2));
  fireEvent.click((await directoryActions()).getByRole('menuitem', { name: '信任此文件夹' }));
  const confirmation = await screen.findByRole('dialog', { name: '是否信任此文件夹？' });
  expect(host.setTrust).not.toHaveBeenCalled();
  fireEvent.click(within(confirmation).getByRole('button', { name: '仅浏览' }));
  expect(host.setTrust).not.toHaveBeenCalled();
  fireEvent.click((await directoryActions()).getByRole('menuitem', { name: '信任此文件夹' }));
  fireEvent.click(
    within(await screen.findByRole('dialog', { name: '是否信任此文件夹？' })).getByRole('button', {
      name: '信任此文件夹'
    })
  );
  await waitFor(() => expect(host.setTrust).toHaveBeenCalledWith(root.token, true));
  fireEvent.click(screen.getByRole('button', { name: 'plan.txt' }));
  expect(await screen.findByText('已用默认应用打开文件。')).toBeTruthy();
  expect(host.open).toHaveBeenCalledWith(root.token, ['Notes', 'plan.txt']);
  ui.unmount();
  expect(host.close).toHaveBeenCalledWith(root.token);
  expect(JSON.stringify(sessionStorage)).not.toContain(root.token);
});

it('shows the centered primary action, switches original roots at their last location and folds roots covered by a drive', async () => {
  const a = { token: 'a', name: 'Design', volumeId: 'disk', trusted: false };
  const b = { token: 'b', name: 'Notes', volumeId: 'disk', trusted: false };
  const drive = { token: 'c', name: 'C:\\', volumeId: 'disk', isVolumeRoot: true, trusted: false };
  const host = {
    choose: vi
      .fn<DesktopLocalFiles['choose']>()
      .mockResolvedValueOnce(a)
      .mockResolvedValueOnce(b)
      .mockResolvedValueOnce(a)
      .mockResolvedValueOnce(drive),
    list: vi.fn<DesktopLocalFiles['list']>(async (token, parts) =>
      token === 'a' && !parts.length
        ? [{ name: 'Drafts', kind: 'directory' }]
        : [{ name: token + '-file.txt', kind: 'document' }]
    ),
    open: vi.fn<DesktopLocalFiles['open']>(),
    setTrust: vi.fn<DesktopLocalFiles['setTrust']>(),
    close: vi.fn<DesktopLocalFiles['close']>().mockResolvedValue(undefined)
  };
  const ui = show(host);
  const sidebar = within(screen.getByRole('navigation', { name: '文件位置' }));
  const primary = screen.getByRole('button', { name: '打开文件夹' });
  expect(primary.closest('.content-state--fill')).toBeTruthy();
  expect(primary.className).toContain('variant-solid');
  fireEvent.click(primary);
  fireEvent.click(await screen.findByRole('button', { name: 'Drafts' }));
  await screen.findByRole('button', { name: 'a-file.txt' });
  await chooseFolderFromMenu();
  await screen.findByRole('button', { name: 'b-file.txt' });
  expect(sidebar.queryByText('Notes')).toBeNull();
  const switchFolder = (await directoryActions()).getByRole('menuitem', {
    name: /^已打开的文件夹/
  });
  fireEvent.mouseEnter(switchFolder);
  fireEvent.click(await screen.findByRole('menuitem', { name: 'Design' }));
  await screen.findByRole('button', { name: 'a-file.txt' });
  expect(host.list).toHaveBeenLastCalledWith(a.token, ['Drafts']);
  fireEvent.click(
    within(screen.getByRole('navigation', { name: '文件夹路径' })).getByRole('button', {
      name: '此电脑'
    })
  );
  const root = within(screen.getByLabelText('此电脑文件区域'));
  expect(root.getByRole('button', { name: 'Design' })).toBeTruthy();
  expect(root.getByRole('button', { name: 'Notes' })).toBeTruthy();
  expect(root.queryByRole('button', { name: 'a-file.txt' })).toBeNull();
  await chooseFolderFromMenu();
  await screen.findByRole('button', { name: 'a-file.txt' });
  await waitFor(() => expect(host.choose).toHaveBeenCalledTimes(3));
  await chooseFolderFromMenu();
  await screen.findByRole('button', { name: 'c-file.txt' });
  const driveActions = await directoryActions();
  expect(driveActions.queryByRole('menuitem', { name: /^已打开的文件夹/ })).toBeNull();
  fireEvent.click(driveActions.getByRole('menuitem', { name: '关闭文件夹 C:\\' }));
  await screen.findByRole('button', { name: 'b-file.txt' });
  ui.unmount();
  expect(host.close.mock.calls.map(([token]) => token).sort()).toEqual(['a', 'b', 'c']);
});

it('loads the next native page on demand', async () => {
  const cursor = { snapshot: 'one', offset: 200 };
  const host: DesktopLocalFiles = {
    choose: async () => ({ token: 'folder', name: 'Docs', trusted: false }),
    list: vi.fn(),
    listPage: vi
      .fn<NonNullable<DesktopLocalFiles['listPage']>>()
      .mockResolvedValueOnce({ entries: [{ name: 'first.txt', kind: 'file' }], next: cursor })
      .mockResolvedValueOnce({ entries: [{ name: 'next.txt', kind: 'file' }], next: null }),
    open: vi.fn(),
    setTrust: vi.fn(),
    close: vi.fn().mockResolvedValue(undefined)
  };
  show(host);
  fireEvent.click(screen.getByRole('button', { name: '打开文件夹' }));
  fireEvent.click(await screen.findByRole('button', { name: '加载更多' }));
  expect(await screen.findByRole('button', { name: 'next.txt' })).toBeTruthy();
  expect(screen.getByRole('button', { name: 'first.txt' })).toBeTruthy();
  expect(host.listPage).toHaveBeenLastCalledWith('folder', [], cursor);
  expect(host.list).not.toHaveBeenCalled();
  expect(screen.queryByRole('button', { name: '加载更多' })).toBeNull();
});

it('creates a folder in the selected row without leaving the current directory', async () => {
  const host: DesktopLocalFiles = {
    choose: async () => ({ token: 'chosen', name: 'Docs', trusted: true }),
    list: async (_, parts) => (parts.length ? [] : [{ name: 'Notes', kind: 'directory' }]),
    createFolder: vi.fn().mockResolvedValue(true),
    revealFolder: vi.fn(),
    open: vi.fn(),
    setTrust: vi.fn(),
    close: vi.fn().mockResolvedValue(undefined)
  };
  show(host);
  fireEvent.click(screen.getByRole('button', { name: '打开文件夹' }));
  fireEvent.contextMenu(await screen.findByRole('button', { name: 'Notes' }));
  fireEvent.click(await screen.findByRole('menuitem', { name: '新建文件夹' }));
  const modal = await screen.findByRole('dialog');
  expect(modal.textContent).toContain('Docs / Notes');
  fireEvent.change(within(modal).getByRole('textbox'), { target: { value: 'Drafts' } });
  fireEvent.click(within(modal).getByRole('button', { name: '创建' }));
  await waitFor(() =>
    expect(host.createFolder).toHaveBeenCalledExactlyOnceWith('chosen', ['Notes'], 'Drafts')
  );
});

it('returns from a nested file preview to its row in the original directory', async () => {
  const host: DesktopLocalFiles = {
    choose: async () => ({ token: 'picked', name: 'Docs', trusted: false }),
    list: async (_, parts) =>
      parts.length
        ? [{ name: 'draft.txt', kind: 'document' }]
        : [
            { name: 'Notes', kind: 'directory' },
            { name: 'root.txt', kind: 'document' }
          ],
    read: vi.fn().mockResolvedValue({
      bytes: new TextEncoder().encode('nested draft'),
      sizeBytes: 12,
      modifiedAt: ''
    }),
    revealFolder: vi.fn(),
    open: vi.fn(),
    setTrust: vi.fn(),
    close: vi.fn().mockResolvedValue(undefined)
  };
  show(host);
  fireEvent.click(screen.getByRole('button', { name: '打开文件夹' }));
  fireEvent.click(await screen.findByRole('button', { name: 'Notes' }));
  const row = await screen.findByRole('button', { name: 'draft.txt' });
  row.focus();
  fireEvent.keyDown(row, { key: ' ' });
  await screen.findByText('nested draft');
  expect(host.read).toHaveBeenCalledWith('picked', ['Notes', 'draft.txt']);
  fireEvent.keyDown(screen.getByRole('region', { name: '预览' }), { key: 'Escape' });
  expect(await screen.findByRole('button', { name: 'draft.txt' })).toBe(row);
  expect(document.activeElement).toBe(row);
});
