import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { FileDirectoryNavigator } from './FileDirectoryNavigator';
import type { ExplorerEntry } from './directoryEntries';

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
  fireEvent.click(await screen.findByRole('button', { name: 'Notes' }));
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
  fireEvent.click(
    within(screen.getByRole('navigation', { name: '文件夹路径' })).getByRole('button', {
      name: '项目文件'
    })
  );
  await waitFor(() => expect(root).toHaveBeenCalledOnce());
  await screen.findByRole('button', { name: 'Notes' });
});

it('uses a single address bar to reach a directory and preview its files', async () => {
  const dir = { key: 'notes', name: 'Notes', folder: true };
  const doc = { key: 'notes/spec', name: 'spec.md', folder: false };
  const load = async (parent: ExplorerEntry | null) => ({ entries: parent ? [doc] : [dir] });
  const open = vi.fn();
  render(<FileDirectoryNavigator label="项目文件" load={load} onOpen={open} />);
  await screen.findByRole('button', { name: 'Notes' });
  expect(screen.queryByRole('tree')).toBeNull();
  fireEvent.click(
    within(screen.getByRole('navigation', { name: '文件夹路径' })).getByRole('button', {
      name: '项目文件'
    })
  );
  const input = screen.getByRole('textbox', { name: '文件夹路径' });
  fireEvent.change(input, { target: { value: 'cd /Notes' } });
  fireEvent.submit(input.closest('form')!);
  const listing = within(screen.getByRole('list', { name: '文件列表' }));
  fireEvent.keyDown(await listing.findByRole('button', { name: 'spec.md' }), { key: ' ' });
  expect(open).toHaveBeenCalledExactlyOnceWith(doc, true);
});
