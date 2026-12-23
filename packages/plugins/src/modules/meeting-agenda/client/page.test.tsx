import { act, render, screen } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { App } from 'antd';
import { MemoryRouter } from 'react-router-dom';
import { i18n } from '@keeco/shared/i18n';
import { newEntityId } from '@keeco/ids';
import { AgendaSourceStatus } from './source-status';
import AgendaPage from './page';

const snapshot = vi.hoisted(() => ({ sources: [] as unknown[], events: [] as unknown[] }));
vi.mock('@keeco/shared/api/client', async (original) => ({
  ...(await original<typeof import('@keeco/shared/api/client')>()),
  apiGet: vi.fn(async (path: string) =>
    path.endsWith('/capability')
      ? { available: true, version: '0.1.0', manualCreate: true }
      : path.endsWith('/due')
        ? { events: [] }
        : { sources: snapshot.sources, events: snapshot.events }
  )
}));

afterEach(async () => {
  snapshot.sources = [];
  snapshot.events = [];
  await act(() => i18n.changeLanguage('zh-CN'));
});

it('shows the participant count on the desktop agenda row, matching the home card', async () => {
  const source = {
    id: newEntityId(),
    provider: 'keeco' as const,
    label: '用户日历',
    enabled: true,
    connection: 'manual' as const,
    createdAt: '2026-11-17T10:00:00.000Z'
  };
  const startsAt = new Date();
  const endsAt = new Date(startsAt.getTime() + 60 * 60 * 1000);
  const now = startsAt.toISOString();
  snapshot.sources = [source];
  snapshot.events = [
    {
      id: newEntityId(),
      sourceId: source.id,
      externalId: 'e1',
      title: '季度评审',
      startsAt: now,
      endsAt: endsAt.toISOString(),
      joinUrl: null,
      status: 'scheduled',
      evidence: 'manual',
      observedAt: now,
      revisionAt: now,
      dismissedUntil: null,
      participants: ['王工', '李敏', 'Alice']
    }
  ];
  render(
    <App>
      <MemoryRouter initialEntries={['/session/agenda?span=1']}>
        <AgendaPage assertActive={() => {}} />
      </MemoryRouter>
    </App>
  );
  // The home card surfaces the participant count (card.tsx); the desktop list
  // row must not drop it.
  expect(await screen.findByText(/3 位参与人/)).toBeTruthy();
});

it('marks a calendar-missing event on the desktop agenda row, as the card and detail do', async () => {
  const source = {
    id: newEntityId(),
    provider: 'keeco' as const,
    label: '用户日历',
    enabled: true,
    connection: 'manual' as const,
    createdAt: '2026-11-17T10:00:00.000Z'
  };
  const startsAt = new Date();
  const endsAt = new Date(startsAt.getTime() + 60 * 60 * 1000);
  const now = startsAt.toISOString();
  snapshot.sources = [source];
  snapshot.events = [
    {
      id: newEntityId(),
      sourceId: source.id,
      externalId: 'e1',
      title: '季度评审',
      startsAt: now,
      endsAt: endsAt.toISOString(),
      joinUrl: null,
      status: 'scheduled',
      evidence: 'manual',
      observedAt: now,
      revisionAt: now,
      dismissedUntil: null,
      calendarMissing: true
    }
  ];
  render(
    <App>
      <MemoryRouter initialEntries={['/session/agenda?span=1']}>
        <AgendaPage assertActive={() => {}} />
      </MemoryRouter>
    </App>
  );
  // The agenda card and the schedule detail label an event whose calendar was
  // removed 暂不可用; the desktop list row must not read as if it were still
  // reachable.
  expect(await screen.findByText('暂不可用')).toBeTruthy();
});

it('localizes the built-in calendar name before the first local source exists', async () => {
  await act(() => i18n.changeLanguage('en-US'));
  render(
    <App>
      <MemoryRouter initialEntries={['/session/agenda?create=1']}>
        <AgendaPage assertActive={() => {}} />
      </MemoryRouter>
    </App>
  );
  const calendar = await screen.findByRole('textbox', { name: 'Calendar' });
  expect((calendar as HTMLInputElement).value).toBe('This device · My calendar');
});

it('dates a source that has not synced yet with when it was added', () => {
  const source = {
    id: newEntityId(),
    provider: 'feishu' as const,
    label: '飞书日历',
    enabled: true,
    connection: 'connected' as const,
    createdAt: '2026-11-17T10:00:00.000Z'
  };
  render(<AgendaSourceStatus source={source} />);
  // A never-synced source shows "尚未完成首次同步" but would otherwise carry no
  // time at all; surface when it was added so the row is not undated.
  expect(screen.getByText('尚未完成首次同步')).toBeTruthy();
  expect(screen.getByText(/添加于/)).toBeTruthy();
  expect(document.querySelector('time[datetime="2026-11-17T10:00:00.000Z"]')).not.toBeNull();
});

it('updates calendar source labels with the language while preserving provider errors', async () => {
  await act(() => i18n.changeLanguage('en-US'));
  const source = {
    id: newEntityId(),
    provider: 'keeco' as const,
    label: '用户日历',
    enabled: true,
    connection: 'manual' as const,
    createdAt: '2026-11-17T10:00:00.000Z'
  };
  const { rerender } = render(<AgendaSourceStatus source={source} />);
  expect(screen.getByText('Manually maintained')).toBeTruthy();
  await act(() => i18n.changeLanguage('zh-CN'));
  expect(screen.getByText('手动整理')).toBeTruthy();
  await act(() => i18n.changeLanguage('en-US'));
  rerender(<AgendaSourceStatus source={{ ...source, connection: 'error' }} />);
  expect(screen.getByText('The last sync failed. Please try again.')).toBeTruthy();
  rerender(
    <AgendaSourceStatus
      source={{ ...source, connection: 'error', syncError: '提供方原始错误内容' }}
    />
  );
  expect(screen.getByText('提供方原始错误内容')).toBeTruthy();
});
