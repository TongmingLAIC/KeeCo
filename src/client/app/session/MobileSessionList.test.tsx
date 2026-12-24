import { SessionDirectoryProvider } from '../plugins/SessionDirectoryProvider';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import {
  MobileSessionListContext,
  MobileSessionRow,
  useMobileSessionList
} from './MobileSessionList';

vi.mock('@keeco/shared/auth', () => ({
  useAuth: () => ({ user: { id: 'test', tenantId: 'personal' } })
}));

const load = vi.fn();
const navigate = vi.fn();
const pins = 'keeco.session.pins.personal:test';
function History({
  scope = 'recent',
  ids = ['a', 'b'],
  more = true,
  loading = false,
  failed = false
}: {
  scope?: string;
  ids?: string[];
  more?: boolean;
  loading?: boolean;
  failed?: boolean;
}) {
  const list = useMobileSessionList({
    active: true,
    scope,
    sessions: ids.map((id) => ({ id, title: id })),
    hasMore: more,
    loading,
    failed,
    loadMore: load
  });
  return (
    <MobileSessionListContext value={list}>
      {list.header}
      {!list.selecting && <button onClick={list.startSelecting}>多选</button>}
      {list.sessions.map((row) => (
        <MobileSessionRow id={row.id} key={row.id}>
          <button onClick={navigate}>{row.title}</button>
        </MobileSessionRow>
      ))}
      {list.footer}
      <SessionDirectoryProvider>{list.dialogs}</SessionDirectoryProvider>
    </MobileSessionListContext>
  );
}
const button = (name: string) => screen.getByRole('button', { name });
function enterSelection() {
  fireEvent.keyDown(button('a'), { key: 'F10', shiftKey: true });
  fireEvent.click(screen.getByText('多选会话'));
}
function selectAll() {
  enterSelection();
  fireEvent.click(button('全选'));
}

afterEach(() => {
  cleanup();
  localStorage.removeItem(pins);
  vi.clearAllMocks();
});

it('starts selection with no implicit targets and keeps row gestures from navigating', () => {
  render(<History more={false} />);
  fireEvent.click(button('多选'));
  expect(screen.getAllByRole('checkbox', { checked: false })).toHaveLength(2);
  expect(button('删除').hasAttribute('disabled')).toBe(true);
  fireEvent.keyDown(screen.getByRole('checkbox', { name: 'b' }), { key: 'Enter' });
  expect(screen.getByRole('checkbox', { name: 'b', checked: true })).toBeTruthy();
  expect(navigate).not.toHaveBeenCalled();
});

it('omits the bulk toggle for a single conversation and lets cancel exit selection', () => {
  render(<History ids={['a']} more={false} />);
  enterSelection();
  expect(screen.getByRole('checkbox', { checked: true })).toBeTruthy();
  expect(screen.queryByRole('button', { name: /全选|清空选择/ })).toBeNull();
  fireEvent.click(button('取消'));
  expect(screen.queryByRole('checkbox')).toBeNull();
  expect(navigate).not.toHaveBeenCalled();
});

it('clears all checks without leaving selection and disables actions until a row is checked', () => {
  render(<History more={false} />);
  selectAll();
  fireEvent.click(button('清空选择'));
  expect(screen.getByText('选择会话')).toBeTruthy();
  expect(screen.getAllByRole('checkbox', { checked: false })).toHaveLength(2);
  expect(button('置顶').hasAttribute('disabled')).toBe(true);
  expect(button('删除').hasAttribute('disabled')).toBe(true);
  fireEvent.click(screen.getByRole('checkbox', { name: 'b' }));
  expect(button('置顶').hasAttribute('disabled')).toBe(false);
  expect(button('删除').hasAttribute('disabled')).toBe(false);
  expect(navigate).not.toHaveBeenCalled();
});

it('pins a mixed selection and offers unpin only when every selected row is pinned', () => {
  localStorage.setItem(pins, JSON.stringify(['a', 'other']));
  render(<History more={false} />);
  selectAll();
  expect(screen.getByRole('checkbox', { name: /已置顶/, checked: true })).toBeTruthy();
  fireEvent.click(button('置顶'));
  expect(screen.queryByRole('checkbox')).toBeNull();
  selectAll();
  expect(screen.getAllByRole('checkbox', { name: /已置顶/, checked: true })).toHaveLength(2);
  fireEvent.click(button('取消置顶'));
  expect(JSON.parse(localStorage.getItem(pins)!)).toEqual(['other']);
});

it('keeps the selection while a refresh temporarily clears rows and discards missing IDs afterwards', () => {
  const { rerender } = render(<History more={false} />);
  selectAll();
  rerender(<History ids={[]} loading />);
  expect(screen.getByText('正在读取会话…')).toBeTruthy();
  expect(button('删除').hasAttribute('disabled')).toBe(true);
  rerender(<History ids={['b', 'c']} more={false} />);
  expect(screen.getByRole('checkbox', { name: 'b', checked: true })).toBeTruthy();
  expect(screen.getByRole('checkbox', { name: 'c', checked: false })).toBeTruthy();
});

it('keeps the old selection on a failed page, freezes a successful retry and resets on scope changes', () => {
  const { rerender } = render(<History />);
  selectAll();
  expect(load).toHaveBeenCalledOnce();
  rerender(<History loading />);
  expect(button('删除').hasAttribute('disabled')).toBe(true);
  fireEvent.click(screen.getByRole('checkbox', { name: 'b' }));
  rerender(<History failed />);
  expect(screen.getByRole('alert').textContent).toContain('已保留之前的选择');
  expect(screen.getAllByRole('checkbox', { checked: true })).toHaveLength(1);
  expect(navigate).not.toHaveBeenCalled();
  fireEvent.click(button('全选'));
  rerender(<History loading />);
  rerender(<History more={false} ids={['a', 'b', 'c']} />);
  expect(load).toHaveBeenCalledTimes(2);
  expect(screen.getAllByRole('checkbox', { checked: true })).toHaveLength(3);
  rerender(<History more={false} ids={['d', 'b', 'c']} />);
  expect(screen.getByRole('checkbox', { name: 'd', checked: false })).toBeTruthy();
  expect(screen.getByText('已选 2 项')).toBeTruthy();
  rerender(<History scope="project" />);
  expect(screen.queryByRole('checkbox')).toBeNull();
});

it('never resumes a cancelled select-all when a pending history page arrives', () => {
  const { rerender } = render(<History />);
  selectAll();
  rerender(<History loading />);
  fireEvent.click(button('取消'));
  rerender(<History ids={['a', 'b', 'c']} />);
  expect(load).toHaveBeenCalledOnce();
  expect(screen.queryByRole('checkbox')).toBeNull();
  fireEvent.click(button('b'));
  expect(navigate).toHaveBeenCalledOnce();
});
