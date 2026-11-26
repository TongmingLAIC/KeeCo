import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { PinnedSessions } from './PinnedSessions';

const sessionApiMock = vi.hoisted(() => ({ getSessionDetail: vi.fn() }));
vi.mock('./sessionApi', () => ({ getSessionDetail: sessionApiMock.getSessionDetail }));
vi.mock('@keeco/shared/auth', () => ({
  useAuth: () => ({ status: 'authenticated', user: { id: 'test', tenantId: 'test' } })
}));

/** This jsdom harness exposes no localStorage global; pins read through a stub. */
const storage = new Map<string, string>();
beforeEach(() => {
  vi.stubGlobal('localStorage', {
    getItem: (key: string) => storage.get(key) ?? null,
    setItem: (key: string, value: string) => void storage.set(key, value),
    removeItem: (key: string) => void storage.delete(key),
    clear: () => storage.clear()
  });
});
afterEach(() => {
  cleanup();
  storage.clear();
  vi.unstubAllGlobals();
  sessionApiMock.getSessionDetail.mockReset();
});

function pinnedSession(id: string, title: string) {
  return {
    session: {
      id,
      title,
      lifecycle: 'open',
      revision: 1,
      updatedAt: '2026-11-01',
      projectId: null
    }
  };
}

function mount(reload: number) {
  return render(
    <MemoryRouter>
      <PinnedSessions heading="置顶" activeId={null} reload={reload} onOpen={() => {}} />
    </MemoryRouter>
  );
}

it('keeps rendered pins in place while a reload refresh refetches them', async () => {
  storage.set('keeco.session.pins.test:test', JSON.stringify(['p1', 'p2']));
  let release!: () => void;
  sessionApiMock.getSessionDetail
    .mockResolvedValueOnce(pinnedSession('p1', '第一份计划'))
    .mockResolvedValueOnce(pinnedSession('p2', '第二份计划'))
    // The reload bump refetches both pins; hold p2's response in flight.
    .mockResolvedValueOnce(pinnedSession('p1', '第一份计划'))
    .mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          release = () => resolve(pinnedSession('p2', '第二份计划'));
        })
    );
  const view = mount(0);
  expect(await screen.findByText('第一份计划')).toBeTruthy();
  expect(await screen.findByText('第二份计划')).toBeTruthy();
  expect(screen.queryByText('读取置顶会话…')).toBeNull();

  view.rerender(
    <MemoryRouter>
      <PinnedSessions heading="置顶" activeId={null} reload={1} onOpen={() => {}} />
    </MemoryRouter>
  );
  // The second read is still in flight, yet both rendered rows must stay put
  // instead of collapsing back to placeholders on every refocus.
  expect(screen.getByText('第一份计划')).toBeTruthy();
  expect(screen.getByText('第二份计划')).toBeTruthy();
  expect(screen.queryByText('读取置顶会话…')).toBeNull();
  expect(sessionApiMock.getSessionDetail).toHaveBeenCalledTimes(4);

  release();
  expect(await screen.findByText('第二份计划')).toBeTruthy();
});

it('retries only unresolved pins and keeps available conversations visible', async () => {
  storage.set('keeco.session.pins.test:test', JSON.stringify(['a', 'b', 'c']));
  const failed = new Set(['a', 'b']);
  sessionApiMock.getSessionDetail.mockImplementation(async (id: string) => {
    if (failed.has(id)) throw new Error('unavailable');
    return pinnedSession(id, '会话 ' + id);
  });
  mount(0);
  await screen.findByRole('link', { name: '会话 c' });
  expect(screen.getAllByRole('alert')).toHaveLength(1);
  const retry = () =>
    fireEvent.click(within(screen.getByRole('alert')).getByRole('button', { name: '重试' }));
  sessionApiMock.getSessionDetail.mockClear();
  failed.delete('a');
  retry();
  await screen.findByRole('link', { name: '会话 a' });
  expect(sessionApiMock.getSessionDetail.mock.calls.map(([id]) => id)).toEqual(['a', 'b']);
  sessionApiMock.getSessionDetail.mockClear();
  failed.clear();
  retry();
  await screen.findByRole('link', { name: '会话 b' });
  expect(sessionApiMock.getSessionDetail.mock.calls.map(([id]) => id)).toEqual(['b']);
  await waitFor(() => expect(screen.queryByRole('alert')).toBeNull());
});

it('shows a previously pinned original-app session once KeeCo has continued it', async () => {
  storage.set('keeco.session.pins.test:test', JSON.stringify(['native', 'local']));
  const native = pinnedSession('native', '原应用会话');
  let continued = false;
  sessionApiMock.getSessionDetail.mockImplementation(async (id: string) =>
    id === 'native'
      ? { session: { ...native.session, externalHistoryOnly: !continued } }
      : pinnedSession('local', 'KeeCo 会话')
  );
  const view = mount(0);
  await screen.findByRole('link', { name: 'KeeCo 会话' });
  expect(screen.queryByRole('link', { name: '原应用会话' })).toBeNull();
  continued = true;
  view.rerender(
    <MemoryRouter>
      <PinnedSessions heading="置顶" activeId={null} reload={1} onOpen={() => {}} />
    </MemoryRouter>
  );
  expect(await screen.findByRole('link', { name: '原应用会话' })).toBeTruthy();
});
