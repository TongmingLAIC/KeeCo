import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { FileDirectoryNavigator } from './FileDirectoryNavigator';
import type { ExplorerEntry } from './FileNavigator';

afterEach(cleanup);

it('appends another page in the directory list', async () => {
  const first = { key: 'first.txt', name: 'first.txt', folder: false };
  const second = { key: 'second.txt', name: 'second.txt', folder: false };
  const load = vi.fn(
    async (_parent: ExplorerEntry | null, _signal: AbortSignal, cursor?: string) =>
      cursor ? { entries: [second] } : { entries: [first], nextCursor: first.key }
  );
  render(<FileDirectoryNavigator label="项目文件" load={load} onOpen={vi.fn()} />);
  fireEvent.click(await screen.findByRole('button', { name: '加载更多文件' }));
  await screen.findByRole('button', { name: 'second.txt' });
  expect(screen.getByRole('button', { name: 'first.txt' })).toBeTruthy();
  expect(screen.queryByRole('button', { name: '加载更多文件' })).toBeNull();
});

it('keeps owner mutations and clipboard shortcuts while navigating directories', async () => {
  const folder = { key: 'notes', name: 'Notes', folder: true };
  const file = { key: 'notes/readme.md', name: 'readme.md', folder: false };
  const rename = vi.fn(),
    clipboard = vi.fn(),
    root = vi.fn(),
    open = vi.fn();
  const load = vi.fn(async (parent: ExplorerEntry | null) => ({
    entries: parent ? [file] : [folder]
  }));
  render(
    <FileDirectoryNavigator
      label="项目文件"
      load={load}
      onOpen={open}
      onRoot={root}
      onRename={rename}
      onClipboard={clipboard}
      menu={(entry) =>
        entry ? [{ key: 'rename', label: '重命名', onClick: () => rename(entry) }] : []
      }
    />
  );
  fireEvent.doubleClick(await screen.findByRole('button', { name: 'Notes' }));
  const row = await screen.findByRole('button', { name: 'readme.md' });
  fireEvent.click(row);
  fireEvent.keyDown(row, { key: 'c', ctrlKey: true });
  expect(clipboard).toHaveBeenCalledWith('copy', file, folder);
  fireEvent.keyDown(row, { key: 'F2' });
  expect(rename).toHaveBeenCalledWith(file);
  fireEvent.keyDown(row, { key: ' ' });
  expect(open).toHaveBeenCalledWith(file, true);
  fireEvent.click(screen.getByRole('button', { name: '更多操作' }));
  fireEvent.click(await screen.findByRole('menuitem', { name: '重命名' }));
  expect(rename).toHaveBeenCalledTimes(2);
  fireEvent.click(screen.getByRole('button', { name: '返回项目文件根目录' }));
  await waitFor(() => expect(root).toHaveBeenCalledOnce());
  await screen.findByRole('button', { name: 'Notes' });
});

it('keeps folder-only navigation independent of the list and routes a file click to preview', async () => {
  const dir = { key: 'notes', name: 'Notes', folder: true };
  const doc = { key: 'notes/spec', name: 'spec.md', folder: false };
  const load = async (parent: ExplorerEntry | null) => ({ entries: parent ? [doc] : [dir] });
  const open = vi.fn();
  render(<FileDirectoryNavigator label="项目文件" load={load} onOpen={open} />);
  const tree = screen.getByRole('tree', { name: '文件目录' });
  fireEvent.click(await within(tree).findByText('Notes'));
  const listing = within(screen.getByRole('list', { name: '文件列表' }));
  await listing.findByRole('button', { name: 'spec.md' });
  fireEvent.click(await within(tree).findByText('spec.md'));
  expect(open).toHaveBeenCalledExactlyOnceWith(doc, true);
  fireEvent.click(screen.getByRole('button', { name: '目录操作' }));
  fireEvent.click(await screen.findByRole('menuitem', { name: '仅显示文件夹' }));
  expect(within(tree).queryByText('spec.md')).toBeNull();
  expect(listing.getByRole('button', { name: 'spec.md' })).toBeTruthy();
});
