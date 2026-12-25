import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { WorkspaceTabMenu } from './WorkspaceTabMenu';
afterEach(cleanup);
it('switches overflowed files', async () => {
  const onSelect = vi.fn();
  render(
    <WorkspaceTabMenu
      onSelect={onSelect}
      active="file:a"
      tabs={[
        { key: 'file:a', title: '方案 A.md' },
        { key: 'file:b', title: '方案 B.md' }
      ]}
    />
  );
  fireEvent.click(screen.getByRole('button', { name: '打开标签页菜单' }));
  fireEvent.click(await screen.findByRole('menuitem', { name: '方案 B.md' }));
  expect(onSelect).toHaveBeenCalledWith('file:b');
});

it('shows dirty state in the vertical list and reopens through the same menu', async () => {
  const onReopen = vi.fn();
  render(
    <WorkspaceTabMenu
      tabs={[{ key: 'a', title: 'notes.md' }]}
      dirtyTabs={new Set(['a'])}
      onReopen={onReopen}
    />
  );
  expect(screen.getAllByRole('button')).toHaveLength(1);
  fireEvent.click(screen.getByRole('button', { name: '打开标签页菜单' }));
  expect(await screen.findByRole('menuitem', { name: 'notes.md · 未保存' })).toBeTruthy();
  fireEvent.click(screen.getByRole('menuitem', { name: '重新打开已关闭的标签页' }));
  expect(onReopen).toHaveBeenCalledOnce();
});
