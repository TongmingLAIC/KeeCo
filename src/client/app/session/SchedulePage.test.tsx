import { MemoryRouter, Route, Routes, useLocation } from 'react-router-dom';
import type { AgendaSource } from '@keeco/contracts';
import type { ReactElement } from 'react';
import { fireEvent, render as renderView, screen, waitFor, within } from '@testing-library/react';
import { expect, it, vi } from 'vitest';
import Page from '../../../../packages/plugins/src/modules/meeting-agenda/client/page';
import {
  agendaZone,
  agendaDraftInstant,
  clock,
  viewerZone
} from '../../../../packages/plugins/src/modules/meeting-agenda/client/schedule-format';

const source = {
  id: '01936a40-7e7e-7c1a-9a2b-6c0d1e2f3a4b',
  provider: 'feishu' as const,
  label: '产品团队',
  enabled: true,
  connection: 'error' as const,
  createdAt: '2026-11-01T00:00:00.000Z',
  lastSyncedAt: '2026-11-06T01:12:00.000Z',
  syncError: '需要重新授权',
  syncErrorKind: 'authorization' as const,
  providerCalendar: { connectionId: '01936a40-7e7e-7c1a-9a2b-6c0d1e2f3a4c', calendarId: 'cal' }
};
const local = {
  id: '01936a40-7e7e-7c1a-9a2b-6c0d1e2f3a4d',
  provider: 'keeco' as const,
  label: 'KeeCo 日程',
  enabled: true,
  connection: 'manual' as const,
  createdAt: '2026-11-01T00:00:00.000Z'
};
const event = {
  id: '01936a40-7e7e-7c1a-9a2b-6c0d1e2f3a4e',
  sourceId: source.id,
  externalId: 'feishu-event',
  title: '产品晨会',
  startsAt: '2026-11-06T01:30:00.000Z',
  endsAt: '2026-11-06T02:00:00.000Z',
  joinUrl: null,
  status: 'scheduled' as const,
  evidence: 'calendar' as const,
  observedAt: '2026-11-05T09:30:00.000Z',
  revisionAt: '2026-11-05T09:30:00.000Z',
  dismissedUntil: null,
  timeZone: 'Asia/Shanghai',
  location: { name: '会议室 3A' }
};
const get = vi.hoisted(() => vi.fn());
const command = vi.hoisted(() => vi.fn());
vi.mock('@keeco/shared/api/client', () => ({ apiGet: get, apiCommand: command }));

function PluginDestination() {
  const location = useLocation();
  return (
    <output>
      {new URLSearchParams(location.search).get('plugin')} {location.state.marketReturnTo.search}
    </output>
  );
}

function render(element: ReactElement, path = '/session/agenda?week=2026-11-02&day=2026-11-06') {
  return renderView(
    <MemoryRouter initialEntries={[path]}>
      <Routes>
        <Route path="/session/agenda" element={element} />
        <Route path="/session" element={<p>会话</p>} />
        <Route path="/market/plugins" element={<PluginDestination />} />
      </Routes>
    </MemoryRouter>
  );
}

it('shows the source, time and timezone, then writes an edit back to the original source', async () => {
  const saved = { current: false };
  get.mockImplementation(async (request: string) =>
    request.endsWith('/capability')
      ? { available: true, manualCreate: true, meetingSession: false }
      : request.endsWith('/due')
        ? { events: [] }
        : {
            sources: [local, source],
            events: [
              {
                ...event,
                title: saved.current ? '产品晨会改期' : event.title,
                revisionAt: saved.current ? '2026-11-06T03:00:00.000Z' : event.revisionAt
              }
            ]
          }
  );
  command.mockImplementation(async (_path: string, body: { action?: string }) => {
    if (body.action === 'mutate-event') saved.current = true;
    return { synchronization: 'required' };
  });
  render(<Page assertActive={() => {}} />);
  expect(agendaZone('Asia/Shanghai', new Date('2026-11-06T01:30:00.000Z')).label).toBe(
    '北京时间 · UTC+08:00'
  );
  const row = await screen.findByRole('button', { name: /产品晨会/ });
  expect(row.textContent).toContain(clock(event.startsAt, viewerZone().zone));
  expect(row.textContent).toContain(clock(event.endsAt, viewerZone().zone));
  expect(row.textContent).toContain('会议室 3A');
  expect(row.textContent).toContain('飞书 · 产品团队');
  fireEvent.click(row);
  expect(
    (await screen.findAllByText('北京时间 · UTC+08:00')).some((node) => node.tagName === 'DD')
  ).toBe(true);
  fireEvent.click(await screen.findByRole('button', { name: '编辑' }));
  fireEvent.change(screen.getByLabelText('标题'), { target: { value: '产品晨会改期' } });
  fireEvent.click(screen.getByRole('button', { name: '保存' }));
  await waitFor(() => expect(command).toHaveBeenCalled());
  expect(command.mock.calls[0]![1]).toMatchObject({
    action: 'mutate-event',
    sourceId: source.id,
    eventId: event.id
  });
  expect(command.mock.calls[0]![1].mutation.changes).toEqual({ title: '产品晨会改期' });
  expect(command.mock.calls[1]![1]).toMatchObject({
    action: 'sync-calendar',
    sourceId: source.id
  });
  expect(await screen.findByRole('heading', { name: '产品晨会改期' })).toBeTruthy();
  expect(screen.getByRole('button', { name: /产品晨会改期/ })).toBeTruthy();
  fireEvent.keyDown(screen.getByRole('dialog', { name: '日程详情' }), { key: 'Escape' });
  await waitFor(() => expect(screen.queryByRole('dialog', { name: '日程详情' })).toBeNull());
});

it('keeps the list filters when a narrow detail is closed', async () => {
  get.mockImplementation(async (request: string) =>
    request.endsWith('/capability')
      ? { available: true, manualCreate: true }
      : request.endsWith('/due')
        ? { events: [] }
        : { sources: [local, source], events: [event] }
  );
  render(
    <Page assertActive={() => {}} />,
    '/session/agenda?week=2026-11-02&day=2026-11-06&span=7&calendar=all'
  );
  fireEvent.click(await screen.findByRole('button', { name: /产品晨会/ }));
  const detail = await screen.findByRole('heading', { name: '产品晨会' });
  fireEvent.keyDown(detail.closest('[role="dialog"]') ?? detail, { key: 'Escape' });
  await waitFor(() => expect(screen.queryByRole('heading', { name: '产品晨会' })).toBeNull());
  expect(screen.getByRole('button', { name: /产品晨会/ })).toBeTruthy();
  expect(screen.getByText('11月2日 — 11月8日')).toBeTruthy();
});

it('shows an external sync failure and offers reauthorization', async () => {
  get.mockImplementation(async (request: string) =>
    request.endsWith('/capability')
      ? { available: true, manualCreate: true }
      : request.endsWith('/due')
        ? { events: [] }
        : { sources: [local, source], events: [event] }
  );
  render(<Page assertActive={() => {}} />, '/session/agenda?tab=sources');
  expect(await screen.findByText('飞书日历暂时无法同步')).toBeTruthy();
  expect(
    screen.getByText(new RegExp('最近同步于 ' + clock(source.lastSyncedAt, viewerZone().zone)))
  ).toBeTruthy();
  expect(screen.getByText(/本机日程可正常使用/)).toBeTruthy();
  expect(screen.getByText('需要重新授权')).toBeTruthy();
  expect(screen.getByRole('button', { name: '重新授权' })).toBeTruthy();
  expect(screen.queryByRole('button', { name: '重试' })).toBeNull();
  expect(screen.getByText('同步失败')).toBeTruthy();
});

function renderInstalled(feishu?: Partial<AgendaSource>) {
  const installed = {
    id: source.id,
    provider: source.provider,
    label: source.label,
    enabled: true,
    createdAt: source.createdAt,
    ...feishu
  };
  command.mockReset().mockResolvedValue({});
  get.mockImplementation(async (request: string) =>
    request.endsWith('/capability')
      ? {
          available: true,
          manualCreate: true,
          externalSourcesAvailable: false,
          installedCalendarSources: true
        }
      : request.endsWith('/due')
        ? { events: [] }
        : { sources: feishu ? [installed] : [local], events: feishu?.lastSyncedAt ? [event] : [] }
  );
  render(<Page assertActive={() => {}} />, '/session/agenda?tab=sources&day=2026-11-06');
}

it('retries an installed Feishu source without losing the last synchronized events', async () => {
  renderInstalled({
    connection: 'error',
    syncErrorKind: 'network',
    syncError: '网络中断',
    lastSyncedAt: source.lastSyncedAt
  });
  expect(await screen.findByText('飞书日历连接中断，当前显示上次同步的日程。')).toBeTruthy();
  expect(screen.queryByRole('button', { name: '重新授权' })).toBeNull();
  fireEvent.click(screen.getByRole('button', { name: '重试同步' }));
  await waitFor(() =>
    expect(command).toHaveBeenCalledWith('/api/v1/meeting-agenda', {
      action: 'sync-calendar',
      sourceId: source.id
    })
  );
  fireEvent.click(screen.getByRole('tab', { name: '日程列表' }));
  expect(await screen.findByRole('button', { name: /产品晨会/ })).toBeTruthy();
});

it('allows first sync of an installed calendar without treating it as revoked', async () => {
  renderInstalled({ connection: 'disconnected' });
  const row = (await screen.findByText('尚未完成首次同步')).closest<HTMLElement>(
    '.keeco-agenda-source'
  )!;
  expect(screen.queryByText('同步失败')).toBeNull();
  fireEvent.click(within(row).getByRole('button', { name: '管理' }));
  const sync = await screen.findByText('同步');
  expect(screen.queryByText('不在列表中显示')).toBeNull();
  fireEvent.click(sync);
  await waitFor(() =>
    expect(command).toHaveBeenCalledWith('/api/v1/meeting-agenda', {
      action: 'sync-calendar',
      sourceId: source.id
    })
  );
});

it.each(['添加飞书日历', '重新授权'])(
  'opens the installed Feishu plugin for %s and preserves the source view',
  async (name) => {
    renderInstalled(
      name === '重新授权' ? { connection: 'error', syncErrorKind: 'authorization' } : undefined
    );
    fireEvent.click(await screen.findByRole('button', { name }));
    expect(
      await screen.findByText('@keeco/plugins/feishu ?tab=sources&day=2026-11-06')
    ).toBeTruthy();
    expect(command).not.toHaveBeenCalled();
  }
);

it('uses the chosen day, includes an ongoing multi-day event, and excludes hidden sources', async () => {
  const day = '2026-11-06';
  const at = (date: string, hour: number) =>
    new Date(date + 'T' + String(hour).padStart(2, '0') + ':00:00').toISOString();
  get.mockImplementation(async (path: string) =>
    path.endsWith('/due') || path.endsWith('/capability')
      ? { events: [] }
      : {
          sources: [local, { ...source, enabled: false }],
          events: [
            {
              ...event,
              id: 'monday',
              sourceId: local.id,
              title: '周一',
              startsAt: at('2026-11-02', 9),
              endsAt: at('2026-11-02', 10)
            },
            {
              ...event,
              id: 'overlap',
              sourceId: local.id,
              title: '跨日',
              startsAt: at('2026-11-05', 23),
              endsAt: at(day, 1)
            },
            {
              ...event,
              id: 'midnight',
              sourceId: local.id,
              title: '午夜结束',
              startsAt: at('2026-11-05', 23),
              endsAt: at(day, 0)
            },
            { ...event, id: 'hidden', title: '隐藏日历', startsAt: at(day, 9), endsAt: at(day, 10) }
          ]
        }
  );
  render(
    <Page assertActive={() => {}} />,
    '/session/agenda?day=' + day + '&week=invalid&span=1&calendar=unknown'
  );
  await screen.findByRole('button', { name: /跨日/ });
  expect(document.querySelectorAll('.keeco-agenda-event-title')).toHaveLength(1);
});

it('resolves a named timezone at the selected date and rejects a missing spring-forward hour', () => {
  const winter = agendaZone('America/New_York', new Date('2026-12-01T12:00:00Z'));
  expect(agendaDraftInstant('2027-07-08T09:00:00', winter.label, winter)).toBe(
    '2027-07-08T13:00:00.000Z'
  );
  expect(agendaDraftInstant('2027-03-14T02:30:00', winter.label, winter)).toBeNull();
  expect(agendaDraftInstant('2027-07-08T09:00:00', 'wrong+08:00', winter)).toBeNull();
});

it('retries the sync after an acknowledged external write without writing the event again', async () => {
  get.mockImplementation(async (path: string) =>
    path.endsWith('/due') || path.endsWith('/capability')
      ? { events: [] }
      : { sources: [local, source], events: [event] }
  );
  command.mockReset();
  command
    .mockResolvedValueOnce({ synchronization: 'required' })
    .mockRejectedValueOnce(new Error('网络中断'))
    .mockResolvedValueOnce({});
  render(<Page assertActive={() => {}} />, '/session/agenda?event=' + event.id);
  fireEvent.click(await screen.findByRole('button', { name: '编辑' }));
  fireEvent.change(screen.getByLabelText('标题'), { target: { value: '写回原日历' } });
  fireEvent.click(screen.getByRole('button', { name: '保存' }));
  await screen.findByText('网络中断');
  expect(screen.getByLabelText('标题')).toHaveProperty('disabled', true);
  fireEvent.click(screen.getByRole('button', { name: '重试同步' }));
  await waitFor(() => expect(screen.queryByRole('dialog', { name: '编辑日程' })).toBeNull());
  expect(command.mock.calls.map((call) => call[1].action)).toEqual([
    'mutate-event',
    'sync-calendar',
    'sync-calendar'
  ]);
});
