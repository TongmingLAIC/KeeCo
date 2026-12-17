import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { FileSystemToolbarContext } from '@keeco/components/advanced/fileExplorer/FileSystemToolbarContext';
import { MOBILE_FORM_QUERY } from '@keeco/shared/hooks/useMobileForm';
import { FileSystemExplorer } from './FileSystemExplorer';
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});
const items = [
  { id: 'folder', name: '项目', folder: true },
  { id: 'file', name: '笔记.md' }
];
describe('shared filesystem interactions', () => {
  it('keeps phone directory tools in a sheet and preserves folder navigation', async () => {
    vi.stubGlobal('matchMedia', (query: string) => ({
      media: query,
      matches: query === MOBILE_FORM_QUERY || query === '(pointer: coarse)',
      addEventListener: vi.fn(),
      removeEventListener: vi.fn()
    }));
    const navigate = vi.fn();
    let finish!: () => void;
    const refresh = vi.fn(
      () =>
        new Promise<void>((resolve) => {
          finish = resolve;
        })
    );
    render(
      <FileSystemExplorer
        appearance="workbench"
        standardControls
        label="产物"
        items={items}
        path={[{ id: 'parent', name: '当前目录' }]}
        onNavigate={navigate}
        onOpen={vi.fn()}
        onRefresh={refresh}
        toolbar={<button>筛选类型</button>}
      />
    );
    expect(screen.queryByRole('checkbox')).toBeNull();
    expect(screen.queryByRole('button', { name: '筛选类型' })).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: '目录工具' }));
    const tools = within(await screen.findByRole('dialog', { name: '目录工具' }));
    expect(tools.getByRole('button', { name: '筛选类型' })).toBeTruthy();
    fireEvent.click(tools.getByRole('menuitem', { name: '刷新' }));
    expect(refresh).toHaveBeenCalledOnce();
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    const trigger = screen.getByRole('button', { name: '目录工具' });
    expect(trigger.getAttribute('aria-busy')).toBe('true');
    expect(trigger.querySelector('.loading-logo')).toBeTruthy();
    finish();
    await waitFor(() => expect(trigger.querySelector('.loading-logo')).toBeNull());
    fireEvent.click(screen.getByRole('button', { name: '产物' }));
    expect(navigate).toHaveBeenCalledWith('');
  });

  it('waits for the shared toolbar host before mounting directory controls', () => {
    const toolbar = render(<div aria-label="顶部工具栏" />).getByLabelText('顶部工具栏');
    const explorer = (
      <FileSystemExplorer appearance="workbench" label="文件" items={items} onOpen={vi.fn()} />
    );
    const view = render(
      <FileSystemToolbarContext.Provider value={null}>{explorer}</FileSystemToolbarContext.Provider>
    );
    expect(screen.queryByRole('textbox', { name: '查找当前列表' })).toBeNull();
    expect(screen.getByRole('button', { name: '笔记.md' })).toBeTruthy();
    view.rerender(
      <FileSystemToolbarContext.Provider value={toolbar}>
        {explorer}
      </FileSystemToolbarContext.Provider>
    );
    expect(within(toolbar).getByRole('textbox', { name: '查找当前列表' })).toBeTruthy();
  });

  it('selects without opening and opens on double click or Enter', () => {
    const open = vi.fn();
    render(<FileSystemExplorer label="会话产物" items={items} onOpen={open} />);
    const file = screen.getByRole('button', { name: '笔记.md' });
    fireEvent.click(file);
    expect(open).not.toHaveBeenCalled();
    expect(file.getAttribute('aria-pressed')).toBe('true');
    fireEvent.doubleClick(file);
    expect(open).toHaveBeenCalledWith(items[1]);
    fireEvent.keyDown(file, { key: 'Enter' });
    expect(open).toHaveBeenCalledTimes(2);
  });
  it('leaves Space on the row action button to its native menu behavior', () => {
    const preview = vi.fn();
    render(
      <FileSystemExplorer label="文件" items={[items[1]!]} onOpen={vi.fn()} onPreview={preview} />
    );
    const file = screen.getByRole('button', { name: '笔记.md' });
    fireEvent.click(file);
    const menu = screen.getByRole('button', { name: '更多操作' });
    expect(fireEvent.keyDown(menu, { key: ' ' })).toBe(true);
    expect(preview).not.toHaveBeenCalled();
    fireEvent.keyDown(file, { key: ' ' });
    expect(preview).toHaveBeenCalledWith(items[1]);
  });
  it('offers blank-space actions and keeps folders first across layouts', async () => {
    const refresh = vi.fn();
    render(
      <FileSystemExplorer
        label="会话产物"
        items={[
          { id: 'file-2', name: '报告.txt' },
          { id: 'folder-2', name: '资料', folder: true },
          ...items.toReversed()
        ]}
        onOpen={vi.fn()}
        onRefresh={refresh}
        onOperation={vi.fn()}
      />
    );
    fireEvent.contextMenu(screen.getByLabelText('会话产物文件区域'));
    fireEvent.click(await screen.findByRole('menuitem', { name: '刷新' }));
    expect(refresh).toHaveBeenCalledTimes(1);
    const fileList = screen.getByRole('list', { name: '文件列表' });
    const expectedOrder = ['folder-2', 'folder', 'file-2', 'file'];
    fireEvent.click(screen.getByRole('button', { name: '卡片视图' }));
    expect(fileList.getAttribute('data-layout')).toBe('grid');
    expect(Array.from(fileList.children, (item) => item.getAttribute('data-entry-id'))).toEqual(
      expectedOrder
    );
    fireEvent.click(screen.getByRole('button', { name: '列表视图' }));
    expect(fileList.getAttribute('data-layout')).toBe('list');
    expect(
      within(fileList)
        .getAllByRole('listitem')
        .map((item) => item.getAttribute('data-entry-id'))
    ).toEqual(expectedOrder);
  });
  it('keeps the copy source across directory changes, then pastes through the adapter', async () => {
    const operate = vi.fn().mockResolvedValue(undefined);
    const props = { label: '文件', items, onOpen: vi.fn(), onOperation: operate };
    const view = render(<FileSystemExplorer {...props} />);
    fireEvent.click(screen.getByRole('button', { name: '笔记.md' }));
    fireEvent.keyDown(screen.getByLabelText('文件文件区域'), { key: 'c', ctrlKey: true });
    view.rerender(
      <FileSystemExplorer {...props} path={[{ id: 'folder', name: '项目' }]} items={[]} />
    );
    fireEvent.keyDown(screen.getByLabelText('文件文件区域'), { key: 'v', ctrlKey: true });
    await waitFor(() => expect(operate).toHaveBeenCalledWith({ action: 'copy', item: items[1] }));
  });
  it('does not delete until confirmed and supports selecting several files', async () => {
    const operate = vi.fn().mockResolvedValue(undefined);
    render(
      <FileSystemExplorer label="文件" items={items} onOpen={vi.fn()} onOperation={operate} />
    );
    fireEvent.keyDown(screen.getByLabelText('文件文件区域'), { key: 'a', metaKey: true });
    fireEvent.keyDown(screen.getByLabelText('文件文件区域'), { key: 'Delete' });
    expect(operate).not.toHaveBeenCalled();
    fireEvent.click(
      within(await screen.findByRole('dialog')).getByRole('button', { name: /删\s*除/ })
    );
    await waitFor(() => expect(operate).toHaveBeenCalledTimes(2));
    expect(operate.mock.calls[0]![0]).toMatchObject({ action: 'delete', item: items[0] });
  });
  it('keeps a pinned delivery preview-only even in a directory with writable files', async () => {
    const operate = vi.fn();
    render(
      <FileSystemExplorer
        label="产物"
        items={[...items, { id: 'result', name: '交付报告.pdf', previewOnly: true }]}
        onOpen={vi.fn()}
        onOperation={operate}
        onDownload={vi.fn()}
      />
    );
    const delivery = screen.getByRole('button', { name: '交付报告.pdf' });
    fireEvent.click(delivery);
    fireEvent.keyDown(delivery, { key: 'Delete' });
    expect(screen.queryByRole('dialog')).toBeNull();
    fireEvent.contextMenu(delivery);
    expect(
      (await screen.findByRole('menuitem', { name: '重命名' })).getAttribute('aria-disabled')
    ).toBe('true');
    expect(screen.queryByRole('menuitem', { name: '下载' })).toBeNull();
    expect(operate).not.toHaveBeenCalled();
  });
  it('omits unsupported writes for a read-only catalog', async () => {
    render(<FileSystemExplorer label="产物" items={items} onOpen={vi.fn()} />);
    fireEvent.contextMenu(screen.getByLabelText('产物文件区域'));
    await screen.findByRole('menuitem', { name: '打开' });
    expect(screen.queryByRole('menuitem', { name: '新建文件夹' })).toBeNull();
    expect(screen.queryByRole('menuitem', { name: '删除' })).toBeNull();
  });
  it('shows the root in the compact address bar while retaining folder navigation', () => {
    const props = { compact: true, label: '会话产物', items, onOpen: vi.fn(), onNavigate: vi.fn() };
    const view = render(<FileSystemExplorer {...props} />);
    expect(
      within(screen.getByRole('navigation', { name: '文件夹路径' })).getByRole('button', {
        name: '会话产物'
      })
    ).toBeTruthy();
    expect(screen.queryByText('2 个项目')).toBeNull();
    view.rerender(<FileSystemExplorer {...props} path={[{ id: 'folder', name: '项目' }]} />);
    fireEvent.click(screen.getByRole('button', { name: '会话产物' }));
    expect(props.onNavigate).toHaveBeenCalledWith('');
  });

  it('searches the directory only after IME composition is committed', () => {
    const change = vi.fn();
    const props = { label: '产物', appearance: 'workbench' as const, items, onOpen: vi.fn() };
    const { rerender } = render(
      <FileSystemExplorer {...props} directorySearch={{ value: '', change }} />
    );
    const field = screen.getByRole<HTMLInputElement>('textbox', { name: '查找当前列表' });

    fireEvent.change(field, { target: { value: 'a' } });
    expect(change).toHaveBeenCalledExactlyOnceWith('a');
    change.mockClear();

    fireEvent.compositionStart(field);
    fireEvent.input(field, { target: { value: 'ab' }, isComposing: true });
    rerender(<FileSystemExplorer {...props} directorySearch={{ value: 'a', change }} />);
    fireEvent.input(field, { target: { value: 'abi' }, isComposing: true });
    fireEvent.keyDown(field, { key: 'Escape', isComposing: true });
    expect(field.value).toBe('abi');
    expect(change).not.toHaveBeenCalled();

    fireEvent.input(field, { target: { value: 'a笔记' }, isComposing: true });
    fireEvent.compositionEnd(field, { data: '笔记' });
    expect(field.value).toBe('a笔记');
    expect(change).toHaveBeenCalledExactlyOnceWith('a笔记');
  });
});

it('uses the same selection and quick-preview keys in the full and compact browser', () => {
  const open = vi.fn(),
    preview = vi.fn();
  const view = render(
    <FileSystemExplorer label="文件" browse items={items} onOpen={open} onPreview={preview} />
  );
  const file = screen.getByRole('button', { name: '笔记.md' });
  fireEvent.click(file);
  expect(open).toHaveBeenCalledWith(items[1]);
  fireEvent.keyDown(file, { key: ' ' });
  expect(preview).toHaveBeenCalledWith(items[1]);
  view.rerender(
    <FileSystemExplorer label="文件" compact items={items} onOpen={open} onPreview={preview} />
  );
  fireEvent.click(screen.getByRole('button', { name: '查找当前列表' }));
  fireEvent.change(screen.getByRole('textbox', { name: '查找当前列表' }), {
    target: { value: '笔记' }
  });
  expect(screen.queryByRole('button', { name: '项目' })).toBeNull();
  fireEvent.doubleClick(screen.getByRole('button', { name: '笔记.md' }));
  expect(open).toHaveBeenCalledWith(items[1]);
});

it('does not replay completed items after a partial batch failure', async () => {
  const operate = vi
    .fn()
    .mockResolvedValueOnce(true)
    .mockRejectedValueOnce(new Error('locked'))
    .mockResolvedValue(true);
  render(<FileSystemExplorer label="文件" items={items} onOpen={vi.fn()} onOperation={operate} />);
  const area = screen.getByLabelText('文件文件区域');
  fireEvent.keyDown(area, { key: 'a', ctrlKey: true });
  fireEvent.keyDown(area, { key: 'Delete' });
  const dialog = within(await screen.findByRole('dialog'));
  fireEvent.click(dialog.getByRole('button', { name: /删除/ }));
  await screen.findAllByText(/已完成 1 项/);
  fireEvent.click(dialog.getByRole('button', { name: /删除/ }));
  await waitFor(() => expect(operate).toHaveBeenCalledTimes(3));
  expect(operate.mock.calls[2]![0].item.id).toBe('file');
});

it('selects rows through checkboxes without opening them and supports selecting the current list', () => {
  const open = vi.fn();
  render(
    <FileSystemExplorer
      label="文件"
      items={items}
      layout="list"
      onOpen={open}
      onOperation={vi.fn()}
    />
  );
  fireEvent.click(screen.getByRole('checkbox', { name: '选择 笔记.md' }));
  expect(screen.getByRole('checkbox', { name: '全选' })).toHaveProperty('indeterminate', true);
  fireEvent.click(screen.getByRole('checkbox', { name: '全选' }));
  expect(screen.getByRole('checkbox', { name: '选择 项目' })).toHaveProperty('checked', true);
  expect(open).not.toHaveBeenCalled();
  const name = within(screen.getByRole('button', { name: '笔记.md' })).getByText('笔记.md');
  fireEvent.click(name, { detail: 1 });
  fireEvent.click(name, { detail: 2 });
  fireEvent.doubleClick(name);
  expect(open).toHaveBeenCalledTimes(1);
});
