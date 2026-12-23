import {
  act,
  cleanup,
  fireEvent,
  render,
  renderHook,
  screen,
  waitFor
} from '@testing-library/react';
import { MemoryRouter, useLocation } from 'react-router-dom';
import { afterEach, expect, it, vi } from 'vitest';
import { MobileSessionDelete } from './MobileSessionDelete';
import { useSessionPins } from '@keeco/shared/hooks/sessionOrganization';

const api = vi.hoisted(() => ({
  owner: 'owner',
  detail: vi.fn(),
  remove: vi.fn(),
  refresh: vi.fn(),
  complete: vi.fn(),
  cancel: vi.fn()
}));
vi.mock('./sessionApi', () => ({ getSessionDetail: api.detail, deleteSession: api.remove }));
vi.mock('@keeco/plugins/projects/client/projectApi', () => ({
  announceProjectsChanged: api.refresh
}));
vi.mock('@keeco/shared/auth', () => ({
  useAuth: () => ({
    status: 'authenticated',
    user: { kind: 'local-owner', ownerId: api.owner, tenantId: 'personal', id: 'user' }
  })
}));

const pins = 'keeco.session.pins.personal:user';
const rows = [
  { id: 'first', title: '周报', revision: 2 },
  { id: 'second', title: '账单', revision: 3 },
  { id: 'third', title: '计划' }
];
function deferred() {
  let resolve!: (value: object) => void;
  const promise = new Promise<object>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}
function CurrentPath() {
  return <output>{useLocation().pathname}</output>;
}
function dialog(sessions = rows) {
  return (
    <MemoryRouter initialEntries={['/session/third']}>
      <MobileSessionDelete sessions={sessions} onCancel={api.cancel} onComplete={api.complete} />
      <CurrentPath />
    </MemoryRouter>
  );
}
const confirm = () => screen.getByRole('button', { name: /^删\s*除$/ });
afterEach(() => {
  cleanup();
  localStorage.clear();
  api.owner = 'owner';
  vi.resetAllMocks();
  vi.restoreAllMocks();
});

it('confirms the displayed revisions once and keeps failed conversations selected and pinned', async () => {
  localStorage.setItem(pins, JSON.stringify(['first', 'second', 'third', 'other']));
  const pending = deferred();
  api.remove
    .mockReturnValueOnce(pending.promise)
    .mockRejectedValueOnce(new Error('会话已更新'))
    .mockResolvedValueOnce({ lifecycle: 'tombstoned' });
  api.detail.mockResolvedValue({ role: 'owner', session: { id: 'third', revision: 7 } });
  const { rerender } = render(dialog());
  expect(screen.getByText('删除 3 个会话？')).toBeTruthy();
  expect(screen.getByText(/此操作不可撤销/)).toBeTruthy();
  expect(api.remove).not.toHaveBeenCalled();
  expect(api.detail).not.toHaveBeenCalled();
  rerender(dialog(rows.map((row) => ({ ...row, revision: 99 }))));
  const button = confirm();
  fireEvent.click(button);
  fireEvent.click(button);
  fireEvent.click(screen.getByRole('button', { name: /取\s*消/ }));
  expect(api.cancel).not.toHaveBeenCalled();
  expect(api.remove.mock.calls).toEqual([['first', 2]]);
  pending.resolve({ lifecycle: 'tombstoned' });
  await waitFor(() => expect(api.complete).toHaveBeenCalledOnce());
  expect(api.remove.mock.calls).toEqual([
    ['first', 2],
    ['second', 3],
    ['third', 7]
  ]);
  expect(api.detail.mock.calls).toEqual([['third']]);
  expect(api.complete).toHaveBeenCalledWith(['first', 'third'], '有 1 个会话未删除。会话已更新');
  expect(JSON.parse(localStorage.getItem(pins)!)).toEqual(['second', 'other']);
  expect(api.refresh).toHaveBeenCalledOnce();
  expect(screen.getByText('/session')).toBeTruthy();
});

it('does not delete a session when its detail is read-only', async () => {
  api.detail.mockResolvedValue({ role: 'viewer', session: { id: 'third', revision: 3 } });
  render(dialog(rows.slice(2)));
  expect(screen.getByText('计划')).toBeTruthy();
  fireEvent.click(confirm());
  await waitFor(() => expect(api.complete).toHaveBeenCalledWith([], expect.any(String)));
  expect(api.remove).not.toHaveBeenCalled();
  expect(api.refresh).not.toHaveBeenCalled();
  expect(screen.getByText('/session/third')).toBeTruthy();
});

it('reports a pin storage error without offering to delete the same session again', async () => {
  localStorage.setItem(pins, JSON.stringify(['first']));
  api.remove.mockResolvedValue({ lifecycle: 'tombstoned' });
  render(dialog(rows.slice(0, 1)));
  vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => {
    throw new Error('quota');
  });
  fireEvent.click(confirm());
  await waitFor(() =>
    expect(api.complete).toHaveBeenCalledWith(['first'], expect.stringContaining('置顶设置'))
  );
  expect(api.refresh).toHaveBeenCalledOnce();
  expect(screen.getByText('/session/third')).toBeTruthy();
});

it('stops before the next write if the owner changes during a detail read', async () => {
  const pending = deferred();
  api.detail.mockReturnValue(pending.promise);
  const { rerender } = render(dialog([...rows].reverse()));
  fireEvent.click(confirm());
  expect(api.detail).toHaveBeenCalledOnce();
  api.owner = 'other';
  rerender(dialog());
  await act(async () => pending.resolve({ role: 'owner', session: { id: 'third', revision: 3 } }));
  expect(api.cancel).toHaveBeenCalledOnce();
  expect(api.remove).not.toHaveBeenCalled();
  expect(api.complete).not.toHaveBeenCalled();
});

it('updates pins in one write, preserving other pins and ignoring repeated requests', () => {
  const { result } = renderHook(useSessionPins);
  const writes = vi.spyOn(Storage.prototype, 'setItem');
  act(() => {
    result.current.setPinned(['first', 'second', 'first'], true);
    result.current.setPinned(['first'], true);
  });
  expect(result.current.ids).toEqual(['first', 'second']);
  expect(writes).toHaveBeenCalledOnce();
  act(() => result.current.setPinned(['first', 'third'], false));
  expect(result.current.ids).toEqual(['second']);
  expect(writes).toHaveBeenCalledTimes(2);
});
