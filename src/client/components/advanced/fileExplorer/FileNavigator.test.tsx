import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { FileNavigator, type ExplorerEntry, type ExplorerDirectory } from './FileNavigator';
import { ConfigProvider } from '@keeco/components/basic';
import { FileNavigationDismiss } from './FileNavigationRail';

afterEach(cleanup);
const folder = { key: 'source', name: 'source', folder: true };
const file = { key: 'source/readme.md', name: 'readme.md', folder: false };

it('loads another page within an expanded folder and retains it on refresh', async () => {
  const last = { key: 'source/second.md', name: 'second.md', folder: false };
  const load = vi.fn(async (parent: ExplorerEntry | null, _signal: AbortSignal, cursor?: string) =>
    parent
      ? cursor
        ? { entries: [last] }
        : { entries: [file], nextCursor: 'readme.md' }
      : { entries: [folder] }
  );
  const tree = (revision: number) => (
    <FileNavigator label="项目文件" load={load} revision={revision} onOpen={vi.fn()} />
  );
  const view = render(tree(0));
  fireEvent.click(await screen.findByRole('treeitem', { name: 'source' }));
  fireEvent.click(await screen.findByRole('treeitem', { name: '加载更多文件' }));
  await screen.findByRole('treeitem', { name: 'second.md' });
  expect(screen.getByRole('treeitem', { name: 'readme.md' })).toBeTruthy();
  expect(screen.queryByRole('treeitem', { name: '加载更多文件' })).toBeNull();
  view.rerender(tree(1));
  await waitFor(() => {
    expect(load.mock.calls.filter((call) => call[2] === 'readme.md')).toHaveLength(2);
  });
  expect(screen.getByRole('treeitem', { name: 'second.md' })).toBeTruthy();
});

function dragFile(name: string) {
  const dataTransfer = { setData: vi.fn(), effectAllowed: 'all', dropEffect: 'none' };
  const row = screen.getByRole('treeitem', { name });
  fireEvent.dragStart(row.querySelector('[draggable="true"]') ?? row, { dataTransfer });
  return { row, dataTransfer };
}

it.each(['folder', 'file'])(
  'drops a %s into an empty folder without requiring a horizontal sorting gesture',
  async (kind) => {
    // jsdom has no layout/DragEvent. Give the real tree its actual indent and
    // pointer positions; zero-width geometry hides the directory-drop failure.
    const width = vi.spyOn(HTMLElement.prototype, 'offsetWidth', 'get').mockReturnValue(16);
    const destination = { key: 'archive', name: 'archive', folder: true };
    const onMove = vi.fn(async () => {});
    const load = vi.fn(async (parent: ExplorerEntry | null) => ({
      entries: parent?.key === folder.key ? [file] : parent ? [] : [folder, destination]
    }));
    try {
      render(<FileNavigator label="项目文件" load={load} onOpen={vi.fn()} onMove={onMove} />);
      fireEvent.click(await screen.findByText('source'));
      await screen.findByText('readme.md');
      const source = screen.getByRole('treeitem', {
        name: kind === 'folder' ? 'source' : 'readme.md'
      });
      const target = screen.getByText('archive');
      vi.spyOn(target, 'getBoundingClientRect').mockReturnValue({
        x: 0,
        y: 0,
        left: 0,
        top: 0,
        right: 200,
        bottom: 28,
        width: 200,
        height: 28,
        toJSON() {}
      });
      const dataTransfer = { effectAllowed: 'all', dropEffect: 'none' };
      const drag = (node: HTMLElement, type: string) => {
        const event = new MouseEvent(type, {
          bubbles: true,
          cancelable: true,
          clientX: 100,
          clientY: 14
        });
        Object.defineProperty(event, 'dataTransfer', { value: dataTransfer });
        fireEvent(node, event);
      };
      drag(source, 'dragstart');
      drag(target, 'dragenter');
      drag(target, 'dragover');
      drag(target, 'drop');
      drag(source, 'dragend');
      await waitFor(() =>
        expect(onMove).toHaveBeenCalledExactlyOnceWith(
          kind === 'folder' ? folder : file,
          destination
        )
      );
    } finally {
      width.mockRestore();
    }
  }
);

it('opens a hovered lazy directory and clears the target when the drag ends', async () => {
  const destination = { key: 'archive', name: 'archive', folder: true };
  const onMove = vi.fn(async () => {});
  const load = vi.fn(async (parent: ExplorerEntry | null) => ({
    entries:
      parent?.key === destination.key
        ? [{ key: 'archive/nested', name: 'nested', folder: true }]
        : parent
          ? [file]
          : [folder, destination]
  }));
  render(<FileNavigator label="项目文件" load={load} onOpen={vi.fn()} onMove={onMove} />);
  await screen.findByText('archive');
  vi.useFakeTimers();
  try {
    const { row, dataTransfer } = dragFile('source');
    fireEvent.dragEnter(screen.getByText('archive'), { dataTransfer });
    expect(screen.getByRole('treeitem', { name: 'archive' }).getAttribute('data-file-drop')).toBe(
      'true'
    );
    await act(async () => {
      await vi.advanceTimersByTimeAsync(800);
    });
    expect(screen.getByText('nested')).toBeTruthy();
    fireEvent.dragEnd(row, { dataTransfer });
    expect(screen.getByRole('treeitem', { name: 'archive' }).hasAttribute('data-file-drop')).toBe(
      false
    );
    expect(onMove).not.toHaveBeenCalled();
  } finally {
    vi.useRealTimers();
  }
});

it('rejects directory cycles, file targets, same-parent moves and external row drops', async () => {
  const child = { key: 'source/child', name: 'child', folder: true };
  const onMove = vi.fn(async () => {});
  const load = vi.fn(async (parent: ExplorerEntry | null) => ({
    entries: parent ? [child, file] : [folder]
  }));
  render(<FileNavigator label="项目文件" load={load} onOpen={vi.fn()} onMove={onMove} />);
  fireEvent.click(await screen.findByText('source'));
  await screen.findByText('child');
  const source = dragFile('source');
  for (const name of ['child', 'source', 'readme.md']) {
    fireEvent.dragOver(screen.getByText(name), { dataTransfer: source.dataTransfer });
    expect(source.dataTransfer.dropEffect).toBe('none');
  }
  fireEvent.drop(screen.getByText('child'), { dataTransfer: source.dataTransfer });
  fireEvent.dragEnd(source.row, { dataTransfer: source.dataTransfer });
  const leaf = dragFile('readme.md');
  fireEvent.drop(screen.getByText('source'), { dataTransfer: leaf.dataTransfer });
  fireEvent.dragEnd(leaf.row, { dataTransfer: leaf.dataTransfer });
  fireEvent.drop(screen.getByText('source'), { dataTransfer: leaf.dataTransfer });
  expect(onMove).not.toHaveBeenCalled();
});

it.each(['header', 'blank area'])(
  'moves a nested file to the root via the %s without reopening it',
  async (target) => {
    let moved = false;
    const onMove = vi.fn(async () => {
      moved = true;
    });
    const onOpen = vi.fn();
    const load = vi.fn(async (parent: ExplorerEntry | null) => ({
      entries: parent ? (moved ? [] : [file]) : moved ? [folder, file] : [folder]
    }));
    const view = render(
      <FileNavigator label="项目文件" load={load} onOpen={onOpen} onMove={onMove} />
    );
    fireEvent.click(await screen.findByText('source'));
    await screen.findByText('readme.md');
    const { dataTransfer } = dragFile('readme.md');
    const dropTarget =
      target === 'header'
        ? screen.getByLabelText('移到根目录')
        : view.container.querySelector('.file-navigator-viewport')!;
    expect(fireEvent.dragOver(dropTarget, { dataTransfer })).toBe(false);
    expect(dataTransfer.dropEffect).toBe('move');
    fireEvent.drop(dropTarget, { dataTransfer });
    await waitFor(() => expect(onMove).toHaveBeenCalledExactlyOnceWith(file, null));
    await waitFor(() => expect(screen.queryByLabelText('移到根目录')).toBeNull());
    expect(onOpen).not.toHaveBeenCalled();
    await waitFor(() =>
      expect(screen.getByRole('region', { name: '项目文件' }).getAttribute('aria-busy')).toBe(
        'false'
      )
    );
    expect(screen.getAllByText('readme.md')).toHaveLength(1);
  }
);

it('ignores external drops and root-level no-op moves', async () => {
  const onMove = vi.fn();
  const load = vi.fn(async () => ({ entries: [file] }));
  const view = render(
    <FileNavigator label="项目文件" load={load} onOpen={vi.fn()} onMove={onMove} />
  );
  await screen.findByText('readme.md');
  const blank = view.container.querySelector('.file-navigator-viewport')!;
  fireEvent.drop(blank, { dataTransfer: { getData: () => file.key } });
  const { row, dataTransfer } = dragFile('readme.md');
  expect(screen.queryByLabelText('移到根目录')).toBeNull();
  expect(fireEvent.dragOver(blank, { dataTransfer })).toBe(true);
  fireEvent.drop(blank, { dataTransfer });
  fireEvent.dragEnd(row, { dataTransfer });
  expect(onMove).not.toHaveBeenCalled();
});

it('keeps loading until the newest refresh removes the old path after a move', async () => {
  const movedFile = { ...file, key: 'readme.md' };
  let moved = false;
  const roots: ((result: ExplorerDirectory<ExplorerEntry>) => void)[] = [];
  const load = vi.fn(async (parent: ExplorerEntry | null) => {
    if (parent) return { entries: moved ? [] : [file] };
    if (!moved) return { entries: [folder] };
    return new Promise<ExplorerDirectory<ExplorerEntry>>((resolve) => roots.push(resolve));
  });
  const onMove = vi.fn(async () => {
    moved = true;
  });
  const component = (revision: number) => (
    <FileNavigator
      label="项目文件"
      load={load}
      onOpen={vi.fn()}
      onMove={onMove}
      revision={revision}
    />
  );
  const view = render(component(0));
  fireEvent.click(await screen.findByText('source'));
  await screen.findByText('readme.md');
  const { row, dataTransfer } = dragFile('readme.md');
  fireEvent.drop(screen.getByLabelText('移到根目录'), { dataTransfer });
  fireEvent.dragEnd(row, { dataTransfer });
  await waitFor(() => expect(roots).toHaveLength(1));
  view.rerender(component(1));
  await act(async () => roots[0]({ entries: [folder, movedFile] }));
  await waitFor(() => expect(roots).toHaveLength(2));
  expect(screen.getByRole('region', { name: '项目文件' }).getAttribute('aria-busy')).toBe('true');
  await act(async () => roots[1]({ entries: [folder, movedFile] }));
  await waitFor(() =>
    expect(screen.getByRole('region', { name: '项目文件' }).getAttribute('aria-busy')).toBe('false')
  );
  expect(screen.getAllByText('readme.md')).toHaveLength(1);
  expect(view.container.querySelector('[data-file-key="source/readme.md"]')).toBeNull();
});

it('finishes the native drag while a move is pending and blocks a second gesture until failure is reported', async () => {
  const load = vi.fn(async (parent: ExplorerEntry | null) => ({
    entries: parent ? [file] : [folder]
  }));
  let reject!: (error: Error) => void;
  const onMove = vi.fn(
    () =>
      new Promise<void>((_resolve, fail) => {
        reject = fail;
      })
  );
  render(<FileNavigator label="项目文件" load={load} onOpen={vi.fn()} onMove={onMove} />);
  fireEvent.click(await screen.findByText('source'));
  await screen.findByText('readme.md');
  const { row, dataTransfer } = dragFile('readme.md');
  fireEvent.drop(screen.getByLabelText('移到根目录'), { dataTransfer });
  await waitFor(() => expect(onMove).toHaveBeenCalledTimes(1));
  expect(row.getAttribute('draggable')).toBe('true');
  fireEvent.dragEnd(row, { dataTransfer });
  expect(fireEvent.dragStart(row, { dataTransfer })).toBe(false);
  expect(screen.queryByLabelText('移到根目录')).toBeNull();
  await act(async () => reject(new Error('目标已有同名文件')));
  expect(screen.getByRole('alert').textContent).toContain('目标已有同名文件');
  expect(screen.getByText('readme.md')).toBeTruthy();
  expect(onMove).toHaveBeenCalledTimes(1);
});

it('drops stale drags after owner changes and keeps late move errors out of the new tree', async () => {
  const load = vi.fn(async (parent: ExplorerEntry | null) => ({
    entries: parent ? [file] : [folder]
  }));
  let reject!: (error: Error) => void;
  const onMove = vi.fn(
    () =>
      new Promise<void>((_resolve, fail) => {
        reject = fail;
      })
  );
  const component = (scope: string) => (
    <FileNavigator
      label="项目文件"
      load={load}
      expansionScope={scope}
      onOpen={vi.fn()}
      onMove={onMove}
    />
  );
  const view = render(component('old'));
  fireEvent.click(await screen.findByText('source'));
  await screen.findByText('readme.md');
  const { dataTransfer } = dragFile('readme.md');
  fireEvent.drop(screen.getByLabelText('移到根目录'), { dataTransfer });
  await waitFor(() => expect(onMove).toHaveBeenCalledTimes(1));
  view.rerender(component('new'));
  await act(async () => reject(new Error('old-owner-error')));
  expect(screen.queryByRole('alert')).toBeNull();
  fireEvent.click(await screen.findByText('source'));
  await screen.findByText('readme.md');
  dragFile('readme.md');
  view.rerender(component('third'));
  expect(screen.queryByLabelText('移到根目录')).toBeNull();
  fireEvent.drop(view.container.querySelector('.file-navigator-viewport')!, { dataTransfer });
  expect(onMove).toHaveBeenCalledTimes(1);
});

it('refreshes open folders without collapsing them and stops loading removed branches', async () => {
  let roots = [folder];
  let children = [file];
  const load = vi.fn(async (parent: ExplorerEntry | null) => ({
    entries: parent ? children : roots
  }));
  const view = render(<FileNavigator label="文件" load={load} onOpen={vi.fn()} revision={0} />);
  fireEvent.click(await screen.findByText('source'));
  await screen.findByText('readme.md');
  children = [{ ...file, name: 'renamed.md' }];
  view.rerender(<FileNavigator label="文件" load={load} onOpen={vi.fn()} revision={1} />);
  await screen.findByText('renamed.md');
  expect(screen.getByRole('treeitem', { name: 'source' }).getAttribute('aria-expanded')).toBe(
    'true'
  );
  roots = [];
  load.mockClear();
  view.rerender(<FileNavigator label="文件" load={load} onOpen={vi.fn()} revision={2} />);
  await waitFor(() => expect(screen.queryByText('source')).toBeNull());
  expect(load.mock.calls.every(([parent]) => parent === null)).toBe(true);
  expect(screen.queryByRole('alert')).toBeNull();
});

it('rejects late results from a previous file owner', async () => {
  let complete!: (directory: ExplorerDirectory<ExplorerEntry>) => void;
  let oldSignal!: AbortSignal;
  const oldLoad = vi.fn((_parent: ExplorerEntry | null, signal: AbortSignal) => {
    oldSignal = signal;
    return new Promise<ExplorerDirectory<ExplorerEntry>>((resolve) => {
      complete = resolve;
    });
  });
  const currentLoad = vi.fn(async () => ({
    entries: [{ key: 'current', name: 'current.txt', folder: false }]
  }));
  const view = render(<FileNavigator label="文件" load={oldLoad} onOpen={vi.fn()} />);
  view.rerender(<FileNavigator label="文件" load={currentLoad} onOpen={vi.fn()} />);
  await screen.findByText('current.txt');
  expect(oldSignal.aborted).toBe(true);
  await act(async () =>
    complete({ entries: [{ key: 'private', name: 'previous-owner.txt', folder: false }] })
  );
  expect(screen.queryByText('previous-owner.txt')).toBeNull();
  expect(screen.getByText('current.txt')).toBeTruthy();
});

it.each([false, true])(
  'keeps one authoritative parent while a moved node refreshes (folder=%s)',
  async (isFolder) => {
    const destination = { key: 'destination', name: 'destination', folder: true };
    const source = { key: 'source', name: 'source', folder: true };
    const moved = { key: 'stable-id', name: 'moved', folder: isFolder };
    const child = { key: 'child-id', name: 'child.txt', folder: false };
    let moving = false;
    let finishSource!: (result: ExplorerDirectory<ExplorerEntry>) => void;
    const load = vi.fn(async (parent: ExplorerEntry | null) => {
      if (!parent) return { entries: [destination, source] };
      if (parent.key === moved.key) return { entries: [child] };
      if (parent.key === destination.key) return { entries: moving ? [moved] : [] };
      if (moving)
        return new Promise<ExplorerDirectory<ExplorerEntry>>((resolve) => {
          finishSource = resolve;
        });
      return { entries: [moved] };
    });
    const onClipboard = vi.fn();
    const component = (revision: number) => (
      <ConfigProvider theme={{ token: { motion: false } }}>
        <FileNavigator
          label="文件"
          load={load}
          onOpen={vi.fn()}
          onClipboard={onClipboard}
          revision={revision}
        />
      </ConfigProvider>
    );
    const view = render(component(0));
    fireEvent.click(await screen.findByText('destination'));
    fireEvent.click(await screen.findByText('source'));
    await screen.findByText('moved');
    if (isFolder) {
      fireEvent.click(screen.getByText('moved'));
      await screen.findByText('child.txt');
    }
    moving = true;
    view.rerender(component(1));
    await waitFor(() => expect(finishSource).toBeTypeOf('function'));
    expect(screen.getAllByRole('treeitem', { name: 'moved' })).toHaveLength(1);
    // Commands must resolve the new parent before the old branch finishes reading.
    fireEvent.click(screen.getByText('moved'));
    fireEvent.keyDown(screen.getByRole('tree'), { key: 'c', ctrlKey: true });
    expect(onClipboard).toHaveBeenLastCalledWith('copy', moved, destination);
    await act(async () => finishSource({ entries: [] }));
    expect(screen.getAllByRole('treeitem', { name: 'moved' })).toHaveLength(1);
    if (isFolder) {
      fireEvent.click(screen.getByText('moved'));
      await screen.findByText('child.txt');
    }
  }
);
it('refreshes a revision received while the previous directory read is still pending', async () => {
  let finish!: (result: ExplorerDirectory<ExplorerEntry>) => void;
  const load = vi
    .fn(async () => ({ entries: [file] }))
    .mockImplementationOnce(
      () =>
        new Promise<ExplorerDirectory<ExplorerEntry>>((resolve) => {
          finish = resolve;
        })
    );
  const view = render(<FileNavigator label="文件" load={load} onOpen={vi.fn()} revision={0} />);
  view.rerender(<FileNavigator label="文件" load={load} onOpen={vi.fn()} revision={1} />);
  await act(async () => finish({ entries: [] }));
  await screen.findByText('readme.md');
  expect(load).toHaveBeenCalledTimes(2);
});

it('waits for an active file to load before scrolling to it', async () => {
  let finish!: (result: ExplorerDirectory<ExplorerEntry>) => void;
  const load = vi.fn(async (parent: ExplorerEntry | null) => {
    if (!parent) return { entries: [folder] };
    return new Promise<ExplorerDirectory<ExplorerEntry>>((resolve) => {
      finish = resolve;
    });
  });
  const warnings = vi.spyOn(console, 'error');
  try {
    render(
      <FileNavigator
        label="文件"
        load={load}
        onOpen={vi.fn()}
        selectedKey={file.key}
        reveal={[folder]}
      />
    );
    await screen.findByRole('treeitem', { name: 'source' });
    await waitFor(() => expect(finish).toBeTypeOf('function'));
    expect(
      warnings.mock.calls.filter((args) => args.some((arg) => String(arg).includes('scrollTo')))
    ).toEqual([]);
    await act(async () => finish({ entries: [file] }));
    expect(
      (await screen.findByRole('treeitem', { name: 'readme.md' })).getAttribute('aria-selected')
    ).toBe('true');
    expect(
      warnings.mock.calls.filter((args) => args.some((arg) => String(arg).includes('scrollTo')))
    ).toEqual([]);
  } finally {
    warnings.mockRestore();
  }
});
it('does not retain an old read error when a queued refresh succeeds', async () => {
  let fail!: (error: Error) => void;
  const load = vi
    .fn(async () => ({ entries: [file] }))
    .mockImplementationOnce(
      () =>
        new Promise<ExplorerDirectory<ExplorerEntry>>((_resolve, reject) => {
          fail = reject;
        })
    );
  const view = render(<FileNavigator label="文件" load={load} onOpen={vi.fn()} revision={0} />);
  view.rerender(<FileNavigator label="文件" load={load} onOpen={vi.fn()} revision={1} />);
  await act(async () => fail(new Error('outdated read failed')));
  await screen.findByText('readme.md');
  expect(screen.queryByRole('alert')).toBeNull();
});
it('closes a context menu when its file disappears instead of targeting the root', async () => {
  let entries = [file];
  const load = vi.fn(async () => ({ entries }));
  const menu = (entry: ExplorerEntry | null) => [
    { key: 'action', label: entry ? '重命名文件' : '新建根目录文件' }
  ];
  const tree = (revision: number) => (
    <ConfigProvider theme={{ token: { motion: false } }}>
      <FileNavigator label="文件" load={load} onOpen={vi.fn()} menu={menu} revision={revision} />
    </ConfigProvider>
  );
  const view = render(tree(0));
  fireEvent.contextMenu(await screen.findByText('readme.md'));
  await screen.findByRole('menuitem', { name: '重命名文件' });
  entries = [];
  view.rerender(tree(1));
  await waitFor(() => expect(screen.queryByRole('menu')).toBeNull());
  expect(screen.queryByRole('menuitem', { name: '新建根目录文件' })).toBeNull();
});

it('retries an expanded directory whose first read failed without requiring a collapse', async () => {
  let fail = true;
  const load = vi.fn(async (parent: ExplorerEntry | null) => {
    if (parent && fail) throw new Error('文件夹读取失败');
    return { entries: parent ? [file] : [folder] };
  });
  render(<FileNavigator label="文件" load={load} onOpen={vi.fn()} />);
  fireEvent.click(await screen.findByText('source'));
  await screen.findByRole('alert');
  fail = false;
  fireEvent.click(screen.getByRole('button', { name: '重试' }));
  await screen.findByText('readme.md');
  expect(screen.queryByRole('alert')).toBeNull();
  expect(screen.getByRole('treeitem', { name: 'source' }).getAttribute('aria-expanded')).toBe(
    'true'
  );
});

it('does not show a previous owner’s delayed folder error in the current tree', async () => {
  let reject!: (reason: Error) => void;
  const oldLoad = vi.fn((parent: ExplorerEntry | null) =>
    parent
      ? new Promise<ExplorerDirectory<ExplorerEntry>>((_resolve, fail) => {
          reject = fail;
        })
      : Promise.resolve({ entries: [folder] })
  );
  const view = render(<FileNavigator label="文件" load={oldLoad} onOpen={vi.fn()} />);
  fireEvent.click(await screen.findByText('source'));
  const load = vi.fn(async () => ({ entries: [{ ...file, name: 'current.md' }] }));
  view.rerender(<FileNavigator label="文件" load={load} onOpen={vi.fn()} />);
  await screen.findByText('current.md');
  await act(async () => reject(new Error('previous folder unavailable')));
  expect(screen.queryByRole('alert')).toBeNull();
  expect(screen.getByText('current.md')).toBeTruthy();
});

it('reveals an active nested file, opens with Enter, and uses the focused entry for file commands', async () => {
  const load = vi.fn(async (parent: ExplorerEntry | null) => ({
    entries: parent ? [file] : [folder]
  }));
  const onOpen = vi.fn(),
    onRename = vi.fn(),
    onClipboard = vi.fn();
  render(
    <FileNavigator
      label="文件"
      load={load}
      onOpen={onOpen}
      selectedKey={file.key}
      reveal={[folder]}
      onRename={onRename}
      onClipboard={onClipboard}
    />
  );
  await screen.findByRole('treeitem', { name: 'readme.md' });
  const tree = screen.getByRole('tree');
  tree.focus();
  fireEvent.keyDown(tree, { key: 'End' });
  fireEvent.keyDown(tree, { key: 'Enter' });
  expect(onOpen).toHaveBeenLastCalledWith(file, false);
  fireEvent.keyDown(tree, { key: 'F2' });
  expect(onRename).toHaveBeenLastCalledWith(file);
  fireEvent.keyDown(tree, { key: 'c', metaKey: true });
  expect(onClipboard).toHaveBeenLastCalledWith('copy', file, folder);
});

it('collapses an active nested folder and ignores clicks on its exiting rows', async () => {
  const child = { key: 'source/nested', name: 'nested', folder: true };
  const leaf = { key: 'source/nested/index.ts', name: 'index.ts', folder: false };
  const load = vi.fn(async (parent: ExplorerEntry | null) => ({
    entries: !parent ? [folder] : parent.key === folder.key ? [child] : [leaf]
  }));
  const onOpen = vi.fn();
  render(
    <FileNavigator
      label="文件"
      load={load}
      onOpen={onOpen}
      selectedKey={leaf.key}
      reveal={[folder, child]}
    />
  );
  await screen.findByText('index.ts');
  const nested = screen.getByText('nested');
  fireEvent.click(screen.getByText('source'));
  expect(screen.getByRole('treeitem', { name: 'source' }).getAttribute('aria-expanded')).toBe(
    'false'
  );
  // A pointer may have targeted a child before the parent collapse committed.
  expect(() => fireEvent.click(nested)).not.toThrow();
  expect(onOpen).not.toHaveBeenCalled();
  fireEvent.click(screen.getByText('source'));
  await screen.findByText('index.ts');
  fireEvent.click(screen.getByText('index.ts'), { detail: 1 });
  expect(onOpen).not.toHaveBeenCalled();
  fireEvent.keyDown(screen.getByRole('tree'), { key: ' ' });
  expect(onOpen).toHaveBeenCalledExactlyOnceWith(leaf, true);
});

it('opens row actions without opening the file and keeps portal keys out of tree commands', async () => {
  const onOpen = vi.fn(),
    onDelete = vi.fn(),
    rename = vi.fn();
  const load = vi.fn(async () => ({ entries: [file] }));
  render(
    <FileNavigator
      label="文件"
      load={load}
      onOpen={onOpen}
      onDelete={onDelete}
      menu={(entry) => [{ key: 'rename', label: '重命名', onClick: () => rename(entry) }]}
    />
  );
  fireEvent.click(await screen.findByRole('button', { name: '文件操作：readme.md' }));
  const command = await screen.findByRole('menuitem', { name: '重命名' });
  fireEvent.keyDown(command, { key: 'Delete' });
  expect(onDelete).not.toHaveBeenCalled();
  expect(onOpen).not.toHaveBeenCalled();
  fireEvent.click(command);
  expect(rename).toHaveBeenCalledWith(file);
  expect(onOpen).not.toHaveBeenCalled();
});

it('moves keyboard commands to the visible ancestor after collapsing all folders', async () => {
  const nested = { key: 'source/nested', name: 'nested', folder: true };
  const leaf = { key: 'source/nested/file.md', name: 'file.md', folder: false };
  const load = vi.fn(async (parent: ExplorerEntry | null) => ({
    entries: !parent ? [folder] : parent.key === folder.key ? [nested] : [leaf]
  }));
  const onOpen = vi.fn(),
    onRename = vi.fn(),
    onDelete = vi.fn(),
    onClipboard = vi.fn();
  render(
    <FileNavigator
      label="文件"
      load={load}
      onOpen={onOpen}
      selectedKey={leaf.key}
      reveal={[folder, nested]}
      onRename={onRename}
      onDelete={onDelete}
      onClipboard={onClipboard}
    />
  );
  await screen.findByText('file.md');
  fireEvent.click(screen.getByRole('button', { name: '折叠全部文件夹' }));
  const tree = screen.getByRole('tree');
  tree.focus();
  fireEvent.keyDown(tree, { key: 'F2' });
  expect(onRename).toHaveBeenLastCalledWith(folder);
  fireEvent.keyDown(tree, { key: 'Delete' });
  expect(onDelete).toHaveBeenLastCalledWith(folder);
  fireEvent.keyDown(tree, { key: 'x', ctrlKey: true });
  expect(onClipboard).toHaveBeenLastCalledWith('cut', folder, null);
  expect(onOpen).not.toHaveBeenCalled();
  fireEvent.keyDown(tree, { key: 'Enter' });
  expect(screen.getByRole('treeitem', { name: 'source' }).getAttribute('aria-expanded')).toBe(
    'true'
  );
});

it('restores expanded branches through current listings and isolates owners', async () => {
  sessionStorage.clear();
  const nested = { key: 'source/nested', name: 'nested', folder: true };
  const leaf = { key: 'source/nested/index.ts', name: 'index.ts', folder: false };
  const load = vi.fn(async (parent: ExplorerEntry | null) => ({
    entries: !parent ? [folder] : parent.key === folder.key ? [nested] : [leaf]
  }));
  const renderTree = (scope: string) =>
    render(<FileNavigator label="文件" expansionScope={scope} load={load} onOpen={vi.fn()} />);
  let view = renderTree('account-a:project');
  fireEvent.click(await screen.findByText('source'));
  fireEvent.click(await screen.findByText('nested'));
  await screen.findByText('index.ts');
  view.unmount();
  view = renderTree('account-b:project');
  await screen.findByText('source');
  expect(screen.getByRole('treeitem', { name: 'source' }).getAttribute('aria-expanded')).toBe(
    'false'
  );
  view.unmount();
  view = renderTree('account-a:project');
  await screen.findByText('index.ts');
  fireEvent.click(screen.getByRole('button', { name: '折叠全部文件夹' }));
  view.unmount();
  renderTree('account-a:project');
  await screen.findByText('source');
  expect(screen.getByRole('treeitem', { name: 'source' }).getAttribute('aria-expanded')).toBe(
    'false'
  );
  sessionStorage.clear();
});

it('does not reopen the active path on refresh and can explicitly reveal it again', async () => {
  const load = vi.fn(async (parent: ExplorerEntry | null) => ({
    entries: parent ? [file] : [folder]
  }));
  const renderTree = (revision: number) => (
    <FileNavigator
      label="文件"
      load={load}
      onOpen={vi.fn()}
      selectedKey={file.key}
      reveal={[folder]}
      revision={revision}
    />
  );
  const view = render(renderTree(0));
  await screen.findByText('readme.md');
  fireEvent.click(screen.getByRole('button', { name: '折叠全部文件夹' }));
  view.rerender(renderTree(1));
  await waitFor(() =>
    expect(load.mock.calls.filter(([parent]) => parent === null)).toHaveLength(2)
  );
  expect(screen.getByRole('treeitem', { name: 'source' }).getAttribute('aria-expanded')).toBe(
    'false'
  );
  fireEvent.click(screen.getByRole('button', { name: '定位当前文件' }));
  await waitFor(() =>
    expect(screen.getByRole('treeitem', { name: 'source' }).getAttribute('aria-expanded')).toBe(
      'true'
    )
  );
  expect(screen.getByRole('treeitem', { name: 'readme.md' }).getAttribute('aria-selected')).toBe(
    'true'
  );
});

it('never loads missing or injected saved paths and tolerates disabled storage', async () => {
  sessionStorage.setItem(
    'keeco:file-navigation:v1:stale',
    JSON.stringify(['source', '../private', 'removed'])
  );
  const load = vi.fn(async () => ({
    entries: [{ key: 'current', name: 'current.txt', folder: false }]
  }));
  render(<FileNavigator label="文件" expansionScope="stale" load={load} onOpen={vi.fn()} />);
  await screen.findByText('current.txt');
  expect(load.mock.calls).toHaveLength(1);
  const fail = vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => {
    throw new Error('disabled');
  });
  expect(() =>
    fireEvent.click(screen.getByRole('button', { name: '折叠全部文件夹' }))
  ).not.toThrow();
  fail.mockRestore();
  sessionStorage.clear();
});

it('restores nested expansion only after its collapsed ancestor is opened', async () => {
  const nested = { key: 'source/nested', name: 'nested', folder: true };
  const leaf = { key: 'source/nested/index.ts', name: 'index.ts', folder: false };
  sessionStorage.setItem('keeco:file-navigation:v1:nested', JSON.stringify([nested.key]));
  const load = vi.fn(async (parent: ExplorerEntry | null) => ({
    entries: !parent ? [folder] : parent.key === folder.key ? [nested] : [leaf]
  }));
  render(<FileNavigator label="文件" expansionScope="nested" load={load} onOpen={vi.fn()} />);
  fireEvent.click(await screen.findByText('source'));
  await screen.findByText('index.ts');
  expect(screen.getByRole('treeitem', { name: 'nested' }).getAttribute('aria-expanded')).toBe(
    'true'
  );
  sessionStorage.clear();
});

it('does not restore the previous owner’s expanded entries while the new root is loading', async () => {
  const oldLoad = vi.fn(async (parent: ExplorerEntry | null) => ({
    entries: parent ? [file] : [folder]
  }));
  const view = render(<FileNavigator label="文件" load={oldLoad} onOpen={vi.fn()} />);
  fireEvent.click(await screen.findByText('source'));
  await screen.findByText('readme.md');
  let finish!: (directory: ExplorerDirectory<ExplorerEntry>) => void;
  const load = vi.fn(
    (_parent: ExplorerEntry | null) =>
      new Promise<ExplorerDirectory<ExplorerEntry>>((resolve) => {
        finish = resolve;
      })
  );
  view.rerender(<FileNavigator label="文件" load={load} onOpen={vi.fn()} />);
  expect(load.mock.calls.map(([parent]) => parent)).toEqual([null]);
  await act(async () => finish({ entries: [] }));
  expect(load.mock.calls.map(([parent]) => parent)).toEqual([null]);
});

it('handles only supported clipboard shortcuts and preserves modified or composing keys', async () => {
  const clipboard = vi.fn(),
    cancel = vi.fn();
  render(
    <FileNavigator
      label="文件"
      load={async () => ({ entries: [file] })}
      onOpen={vi.fn()}
      selectedKey={file.key}
      onClipboard={clipboard}
      clipboardActions={['cut', 'paste']}
      onCancelClipboard={cancel}
    />
  );
  await screen.findByText('readme.md');
  const tree = screen.getByRole('tree');
  expect(fireEvent.keyDown(tree, { key: 'c', ctrlKey: true })).toBe(true);
  fireEvent.keyDown(tree, { key: 'x', ctrlKey: true, shiftKey: true });
  fireEvent.keyDown(tree, { key: 'x', ctrlKey: true, altKey: true });
  fireEvent.keyDown(tree, { key: 'x', ctrlKey: true, isComposing: true });
  expect(clipboard).not.toHaveBeenCalled();
  fireEvent.keyDown(tree, { key: 'x', metaKey: true });
  expect(clipboard).toHaveBeenCalledWith('cut', file, null);
  fireEvent.keyDown(tree, { key: 'Escape' });
  expect(cancel).toHaveBeenCalledOnce();
});

it('dismisses the controlled context menu after an action without opening the file', async () => {
  const action = vi.fn(),
    onOpen = vi.fn();
  render(
    <ConfigProvider theme={{ token: { motion: false } }}>
      <FileNavigator
        label="文件"
        load={async () => ({ entries: [file] })}
        onOpen={onOpen}
        menu={() => [{ key: 'cut', label: '剪切', onClick: action }]}
      />
    </ConfigProvider>
  );
  fireEvent.contextMenu(await screen.findByRole('treeitem', { name: 'readme.md' }));
  fireEvent.click(await screen.findByRole('menuitem', { name: '剪切' }));
  expect(action).toHaveBeenCalledOnce();
  await waitFor(() => expect(screen.queryByRole('menu')).toBeNull());
  expect(onOpen).not.toHaveBeenCalled();
});

it('locates a file from a collapsed branch without opening it or replacing the current directory', async () => {
  const load = vi.fn(async (parent: ExplorerEntry | null) => ({
    entries: parent ? [file] : [folder]
  }));
  const onFolder = vi.fn();
  const onOpen = vi.fn();
  render(<FileNavigator label="文件" load={load} onOpen={onOpen} onFolder={onFolder} />);
  const label = await screen.findByText(folder.name);
  fireEvent.click(label);
  await screen.findByText(file.name);
  fireEvent.click(label);
  expect(onFolder).not.toHaveBeenCalled();
  expect(screen.queryByRole('treeitem', { name: file.name })).toBeNull();
  const search = screen.getByRole('combobox', { name: '搜索文件和文件夹' });
  fireEvent.focus(search);
  fireEvent.change(search, { target: { value: 'SOURCE/readme' } });
  expect(screen.getByRole('option').textContent).toContain('source/readme.md');
  fireEvent.keyDown(search, { key: 'Enter' });
  expect(
    (await screen.findByRole('treeitem', { name: file.name })).getAttribute('aria-selected')
  ).toBe('true');
  expect(onOpen).not.toHaveBeenCalled();
  expect(onFolder).not.toHaveBeenCalled();
  fireEvent.click(screen.getByRole('button', { name: '预览' }));
  expect(onOpen).toHaveBeenCalledExactlyOnceWith(file, true);
});

it('lets a drawer user drill into a folder before tapping a file once to preview it', async () => {
  const dismiss = vi.fn(),
    onFolder = vi.fn(),
    onOpen = vi.fn();
  const load = async (parent: ExplorerEntry | null) => ({ entries: parent ? [file] : [folder] });
  render(
    <FileNavigationDismiss.Provider value={dismiss}>
      <FileNavigator label="文件" load={load} onOpen={onOpen} onFolder={onFolder} dismissOnFolder />
    </FileNavigationDismiss.Provider>
  );
  fireEvent.click(await screen.findByText(folder.name));
  const child = await screen.findByText(file.name);
  expect(dismiss).not.toHaveBeenCalled();
  expect(onFolder).not.toHaveBeenCalled();
  fireEvent.click(child);
  expect(dismiss).toHaveBeenCalledOnce();
  expect(onOpen).toHaveBeenCalledExactlyOnceWith(file, true);
});

it('searches unopened subfolders and opens the matching authoritative entry in a browsing workspace', async () => {
  const nested = { key: 'nested', name: 'src', folder: true };
  const document = { key: 'manual', name: '使用手册.md', folder: false };
  const load = vi.fn(async (parent: ExplorerEntry | null) => ({
    entries: !parent ? [folder] : parent.key === folder.key ? [nested] : [document]
  }));
  const onOpen = vi.fn();
  render(<FileNavigator label="项目文件" load={load} onOpen={onOpen} browseOnClick />);
  await screen.findByRole('treeitem', { name: folder.name });
  expect(load).toHaveBeenCalledTimes(1);
  const search = screen.getByRole('combobox', { name: '搜索文件和文件夹' });
  fireEvent.focus(search);
  fireEvent.change(search, { target: { value: '使用手册' } });
  const match = await screen.findByRole('option');
  expect(match.textContent).toContain('source/src/使用手册.md');
  fireEvent.click(match);
  await waitFor(() => expect(onOpen).toHaveBeenCalledExactlyOnceWith(document, true));
  expect(screen.getByRole('treeitem', { name: '使用手册.md' }).getAttribute('aria-level')).toBe(
    '3'
  );
});
