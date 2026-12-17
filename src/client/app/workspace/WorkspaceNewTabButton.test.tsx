import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { Store, TerminalSquare } from 'lucide-react';
import { WorkspaceNewTabButton } from './WorkspaceNewTabButton';
afterEach(cleanup);
it('uses the existing menu to switch overflowed files without creating a new tab', async () => {
  const onNew = vi.fn(),
    onSelect = vi.fn();
  render(
    <WorkspaceNewTabButton
      onNew={onNew}
      onSelect={onSelect}
      active="file:a"
      tabs={[
        { key: 'file:a', title: '方案 A.md' },
        { key: 'file:b', title: '方案 B.md' }
      ]}
    />
  );
  fireEvent.click(screen.getByRole('button', { name: '新建标签页' }));
  expect(onNew).toHaveBeenCalledOnce();
  onNew.mockClear();
  fireEvent.click(screen.getByRole('button', { name: '打开标签页菜单' }));
  fireEvent.click(await screen.findByRole('menuitem', { name: '方案 B.md' }));
  expect(onSelect).toHaveBeenCalledWith('file:b');
  expect(onNew).not.toHaveBeenCalled();
});

it('shows dirty state in the vertical list and reopens through the same menu', async () => {
  const onReopen = vi.fn();
  render(
    <WorkspaceNewTabButton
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

it('lists the declared capabilities in the popup instead of opening the guide', async () => {
  const onOpenCapability = vi.fn(),
    onNew = vi.fn();
  render(
    <WorkspaceNewTabButton
      onNew={onNew}
      onOpenCapability={onOpenCapability}
      capabilities={[
        { key: 'terminal', label: '终端', icon: TerminalSquare, group: 'workspace', state: 'append' },
        { key: 'market', label: '能力市场', icon: Store, group: 'surfaces', state: 'open' }
      ]}
    />
  );
  expect(screen.queryByRole('menu')).toBeNull();
  fireEvent.click(screen.getByRole('button', { name: '新建标签页' }));
  // Each entry states its effect: appendable ones add a sub-tab, opened
  // singletons only focus, closed ones create their main tab.
  expect(await screen.findByRole('menuitem', { name: /终端/ }).then((item) => item.textContent)).toContain(
    '新建子标签页'
  );
  expect(screen.getByRole('menuitem', { name: /能力市场/ }).textContent).toContain('已打开');
  fireEvent.click(screen.getByRole('menuitem', { name: /终端/ }));
  expect(onOpenCapability).toHaveBeenCalledWith('terminal');
  expect(onNew).not.toHaveBeenCalled();
});
