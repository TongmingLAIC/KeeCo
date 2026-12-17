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
      {list.sessions.map((row) => (
        <MobileSessionRow id={row.id} key={row.id}>
          <button onClick={navigate}>{row.title}</button>
        </MobileSessionRow>
      ))}
      {list.footer}
      {list.dialogs}
    </MobileSessionListContext>
  );
}
const button = (name: string) => screen.getByRole('button', { name });
function start() {
  fireEvent.keyDown(button('a'), { key: 'F10', shiftKey: true });
  fireEvent.click(screen.getByText('多选会话'));
  fireEvent.click(button('全选'));
}

afterEach(() => {
  cleanup();
  vi.clearAllMocks();
});

it('keeps the old selection on a failed page, freezes a successful retry and resets on scope changes', () => {
  const { rerender } = render(<History />);
  start();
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
  start();
  rerender(<History loading />);
  fireEvent.click(button('取消'));
  rerender(<History ids={['a', 'b', 'c']} />);
  expect(load).toHaveBeenCalledOnce();
  expect(screen.queryByRole('checkbox')).toBeNull();
  fireEvent.click(button('b'));
  expect(navigate).toHaveBeenCalledOnce();
});
