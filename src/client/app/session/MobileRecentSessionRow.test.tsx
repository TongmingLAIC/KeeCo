import { SessionDirectoryProvider } from '../plugins/SessionDirectoryProvider';
import { cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { MemoryRouter, useLocation } from 'react-router-dom';
import { afterEach, expect, it, vi } from 'vitest';
import { MobileRecentSessionRow } from './MobileRecentSessionRow';
import { MobileSessionListContext, useMobileSessionList } from './MobileSessionList';
import { clearSessionDraft, saveSessionDraft } from './sessionDraft';
import type { SessionSummary } from './types';

vi.mock('@keeco/shared/auth', () => ({
  useAuth: () => ({ status: 'authenticated', user: { id: 'me', tenantId: 'personal' } })
}));

const pins = 'keeco.session.pins.personal:me';
const row: SessionSummary = {
  id: 'recent',
  title: '新品发布会',
  preview: '**现场演示**',
  updatedAt: '2026-01-01T00:00:00Z',
  createdAt: '',
  mainRunId: null,
  revision: 1,
  lifecycle: 'open'
};
const guard = vi.fn();
function Recent({ waiting = false }: { waiting?: boolean }) {
  const list = useMobileSessionList({ sessions: [row], scope: 'test', active: true });
  const location = useLocation();
  return (
    <MobileSessionListContext value={list}>
      <MobileRecentSessionRow session={row} onClick={guard} activity={waiting ? 'waiting' : null} />
      <SessionDirectoryProvider>{list.dialogs}</SessionDirectoryProvider>
      <output>{location.state?.sessionReturnTo}</output>
    </MobileSessionListContext>
  );
}

afterEach(() => {
  cleanup();
  guard.mockClear();
  localStorage.removeItem(pins);
  clearSessionDraft('me', 'session:recent');
  clearSessionDraft('other', 'session:recent');
});

it('shows the current account’s unsent text with a live confirmation, pin and timestamp', () => {
  saveSessionDraft('me', 'session:recent', '补充\n演示时间');
  localStorage.setItem(pins, JSON.stringify([row.id]));
  const view = render(
    <MemoryRouter>
      <Recent waiting />
    </MemoryRouter>
  );
  const link = within(screen.getByRole('link'));
  expect(link.getByText('补充 演示时间')).toBeTruthy();
  expect(link.getByText('草稿')).toBeTruthy();
  expect(link.queryByText('现场演示')).toBeNull();
  expect(link.getByText('等你确认')).toBeTruthy();
  expect(link.getByRole('img', { name: '已置顶' })).toBeTruthy();
  expect(screen.getByRole('link').querySelector('time')?.dateTime).toBe(row.updatedAt);
  view.rerender(
    <MemoryRouter>
      <Recent />
    </MemoryRouter>
  );
  expect(link.queryByText('等你确认')).toBeNull();
  expect(link.getByText('草稿')).toBeTruthy();
  fireEvent.click(screen.getByRole('button', { name: '新品发布会 的更多操作' }));
  fireEvent.click(screen.getByText('多选会话'));
  expect(screen.getByRole('checkbox', { name: /新品发布会.*已置顶/, checked: true })).toBeTruthy();
  expect(screen.queryByRole('button', { name: /更多操作/ })).toBeNull();
  expect(guard).not.toHaveBeenCalled();
});

it('names the external agent and marks an archived session on the flat recent row', () => {
  // The grouped directory (SessionDirectory) shows the external-agent badge and
  // the 归档 marker for the same sessions; the flat recent row is the lone
  // renderer that drops them.
  const archived: SessionSummary = {
    ...row,
    lifecycle: 'archived',
    externalAgent: { provider: 'claude-code', projectPath: null }
  };
  function Archived() {
    const list = useMobileSessionList({ sessions: [archived], scope: 'test', active: true });
    return (
      <MobileSessionListContext value={list}>
        <MobileRecentSessionRow session={archived} onClick={guard} />
      </MobileSessionListContext>
    );
  }
  render(
    <MemoryRouter>
      <Archived />
    </MemoryRouter>
  );
  const link = within(screen.getByRole('link'));
  expect(link.getByText('归档')).toBeTruthy();
  expect(link.getByTitle(/Claude/)).toBeTruthy();
});

it('ignores another account’s draft and preserves the list URL on navigation', () => {
  saveSessionDraft('other', 'session:recent', '其他账号草稿');
  render(
    <MemoryRouter initialEntries={['/?source=home']}>
      <Recent />
    </MemoryRouter>
  );
  expect(screen.queryByText('草稿')).toBeNull();
  expect(screen.queryByText('其他账号草稿')).toBeNull();
  fireEvent.click(screen.getByText('现场演示'));
  expect(guard).toHaveBeenCalledOnce();
  expect(screen.getByText('/?source=home')).toBeTruthy();
});
