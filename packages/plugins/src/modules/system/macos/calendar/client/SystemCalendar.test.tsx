import { Context } from '@keeco/cordis';
import { MemoryRouter } from 'react-router-dom';
import type { SystemCalendarEvent, SystemCalendarReply } from '@keeco/contracts';
import { PluginSurface } from '@keeco/components/advanced/PluginSurface';
import { ApiError } from '@keeco/shared/api/errors';
import { UISurfaceProvider, UISurfaceRegistry } from '@keeco/shared/pluginUI/index';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { calendarPackage } from '../identity';
import { createCalendarUIPlugin } from './index';
import SystemCalendar from './SystemCalendar';
import { systemCalendarApi } from './systemCalendarApi';

vi.mock('./systemCalendarApi', () => ({
  systemCalendarApi: { systemCalendar: vi.fn() }
}));

const invoke = vi.mocked(systemCalendarApi.systemCalendar);
const calendars = [
  { id: 'work', title: '工作日历', account: '公司' },
  { id: 'home', title: '个人日历', account: '本机' }
];
const event: SystemCalendarEvent = {
  externalId: 'example',
  title: '每周例会',
  text: '研讨室',
  startsAt: '2026-11-03T00:00:00.000Z',
  endsAt: '2026-11-03T01:00:00.000Z',
  revisionAt: '2026-11-03T00:00:00.000Z',
  status: 'scheduled',
  allDay: false
};

beforeEach(() => vi.resetAllMocks());
afterEach(cleanup);

function open() {
  const view = render(<SystemCalendar installationId="installed-calendar" />);
  expect(invoke).not.toHaveBeenCalled();
  fireEvent.click(screen.getByRole('button', { name: '查看系统日历' }));
  return view;
}

it('only exposes its launch action to its active installation and retires pending requests with the surface', async () => {
  const root = new Context();
  const registry = new UISurfaceRegistry(root);
  const fiber = root.plugin(createCalendarUIPlugin());
  await fiber;
  try {
    const ui = (pkg: string, installationId?: string) => (
      <UISurfaceProvider value={registry}>
        <PluginSurface slot="plugin.launch" pluginPackage={pkg} installationId={installationId} />
      </UISurfaceProvider>
    );
    const view = render(ui('@keeco/plugins/ios-calendar', 'other'));
    expect(screen.queryByRole('button')).toBeNull();
    view.rerender(ui(calendarPackage));
    expect(screen.queryByRole('button')).toBeNull();
    view.rerender(ui(calendarPackage, 'installed-calendar'));
    invoke.mockImplementation(() => new Promise(() => {}));
    fireEvent.click(await screen.findByRole('button', { name: '查看系统日历' }));
    await waitFor(() => expect(invoke).toHaveBeenCalledOnce());
    expect(invoke).toHaveBeenCalledWith(
      'installed-calendar',
      { action: 'status' },
      expect.any(AbortSignal)
    );
    await act(async () => {
      await fiber.dispose();
    });
    expect(invoke.mock.calls[0][2]?.aborted).toBe(true);
    expect(screen.queryByRole('dialog')).toBeNull();
  } finally {
    await root.fiber.dispose();
  }
});

it('asks only on an explicit click, lists calendars, and reads only the selected calendar', async () => {
  let granted = false;
  invoke.mockImplementation(async (_id, request) => {
    if (request.action === 'authorize') granted = true;
    if (request.action === 'list') return { permission: 'granted', calendars };
    if (request.action === 'read') return { permission: 'granted', events: [event] };
    return { permission: granted ? 'granted' : 'not-determined' };
  });
  open();
  const authorize = await screen.findByRole('button', { name: '允许访问' });
  expect(invoke.mock.calls.map(([, body]) => body.action)).toEqual(['status']);
  fireEvent.click(authorize);
  const calendar = await screen.findByRole('combobox', { name: '日历' });
  fireEvent.mouseDown(calendar);
  fireEvent.click(await screen.findByText('个人日历 · 本机'));
  const start = screen.getByLabelText('开始日期') as HTMLInputElement;
  const end = screen.getByLabelText('结束日期') as HTMLInputElement;
  const until = new Date(end.value + 'T00:00:00');
  until.setDate(until.getDate() + 1);
  fireEvent.click(screen.getByRole('button', { name: '读取日程' }));
  await screen.findByText(event.title);
  expect(screen.getByText(event.text)).toBeTruthy();
  expect(invoke.mock.calls.map(([, body]) => body.action)).toEqual([
    'status',
    'authorize',
    'list',
    'read'
  ]);
  expect(invoke.mock.calls.every(([id]) => id === 'installed-calendar')).toBe(true);
  expect(invoke.mock.lastCall?.[1]).toEqual({
    action: 'read',
    calendarId: 'home',
    from: new Date(start.value + 'T00:00:00').toISOString(),
    to: until.toISOString()
  });
  fireEvent.click(screen.getByRole('button', { name: '重新检查' }));
  expect(screen.queryByText(event.title)).toBeNull();
  await screen.findByRole('combobox', { name: '日历' });
  expect(invoke.mock.calls.filter(([, body]) => body.action === 'read')).toHaveLength(1);
});

it('clears sensitive results immediately on blur and rechecks access on focus without prompting again', async () => {
  invoke
    .mockResolvedValueOnce({ permission: 'granted' })
    .mockResolvedValueOnce({ permission: 'granted', calendars })
    .mockResolvedValueOnce({ permission: 'granted', events: [event] })
    .mockResolvedValue({ permission: 'denied' });
  open();
  fireEvent.click(await screen.findByRole('button', { name: '读取日程' }));
  await screen.findByText(event.title);
  fireEvent(window, new Event('blur'));
  expect(screen.queryByText(event.title)).toBeNull();
  expect(screen.queryByText('工作日历 · 公司')).toBeNull();
  fireEvent(window, new Event('focus'));
  await screen.findByText('系统日历访问已被拒绝，请在系统设置中允许后重新检查。');
  expect(screen.queryByRole('button', { name: '允许访问' })).toBeNull();
  expect(invoke.mock.calls.map(([, body]) => body.action)).toEqual([
    'status',
    'list',
    'read',
    'status'
  ]);
});

it('discards a late result when the installation changes, including if the request ignores abort', async () => {
  let finish!: (reply: SystemCalendarReply) => void;
  const read = new Promise<SystemCalendarReply>((resolve) => {
    finish = resolve;
  });
  invoke
    .mockResolvedValueOnce({ permission: 'granted' })
    .mockResolvedValueOnce({ permission: 'granted', calendars })
    .mockReturnValueOnce(read)
    .mockResolvedValue({ permission: 'restricted' });
  const view = open();
  fireEvent.click(await screen.findByRole('button', { name: '读取日程' }));
  const signal = invoke.mock.lastCall?.[2];
  view.rerender(<SystemCalendar installationId="replacement" />);
  expect(signal?.aborted).toBe(true);
  fireEvent.click(screen.getByRole('button', { name: '查看系统日历' }));
  await screen.findByText('系统限制了日历访问。');
  await act(async () => {
    finish({ permission: 'granted', events: [event] });
  });
  expect(screen.queryByText(event.title)).toBeNull();
  expect(invoke.mock.lastCall?.[0]).toBe('replacement');
});

it('keeps policy refusal visible and offers a retry without another prompt', async () => {
  invoke
    .mockResolvedValueOnce({ permission: 'not-determined' })
    .mockRejectedValueOnce(new ApiError(403, 'Forbidden'))
    .mockResolvedValue({ permission: 'denied' });
  render(
    <MemoryRouter>
      <SystemCalendar installationId="installed-calendar" />
    </MemoryRouter>
  );
  fireEvent.click(screen.getByRole('button', { name: '查看系统日历' }));
  fireEvent.click(await screen.findByRole('button', { name: '允许访问' }));
  expect((await screen.findByRole('alert')).textContent).toContain('日程');
  expect(screen.getByRole('link', { name: '管理日程插件' }).getAttribute('href')).toBe(
    '/market/plugins?plugin=%40keeco%2Fplugins%2Fagenda'
  );
  fireEvent.click(screen.getByRole('button', { name: '重新检查' }));
  await screen.findByText('系统日历访问已被拒绝，请在系统设置中允许后重新检查。');
  expect(invoke.mock.calls.filter(([, request]) => request.action === 'authorize')).toHaveLength(1);
});

it('shows the last included day of a multi-day calendar event', async () => {
  invoke
    .mockResolvedValueOnce({ permission: 'granted' })
    .mockResolvedValueOnce({ permission: 'granted', calendars })
    .mockResolvedValueOnce({
      permission: 'granted',
      events: [
        {
          ...event,
          allDay: true,
          endsAt: '2026-11-06T00:00:00.000Z',
          calendarDates: { start: '2026-11-03', end: '2026-11-06' }
        }
      ]
    });
  open();
  fireEvent.click(await screen.findByRole('button', { name: '读取日程' }));
  await screen.findByText('2026-11-03 — 2026-11-05 · 全天');
});
