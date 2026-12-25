import { MemoryRouter } from 'react-router-dom';
import type { ReactElement } from 'react';
import { fireEvent, render as renderView, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import Page from '../../../../packages/plugins/src/modules/meeting-agenda/client/page';

const state = vi.hoisted(() => ({
  snapshot: {} as { sources: object[]; events: object[] },
  command: vi.fn()
}));
vi.mock('@keeco/shared/api/client', () => ({
  apiGet: async (path: string) =>
    path.endsWith('/due')
      ? { events: [] }
      : path.endsWith('/capability')
        ? { available: true, meetingSession: true, nativeLaunch: true, manualCreate: true }
        : state.snapshot,
  apiCommand: (...args: unknown[]) => state.command(...args)
}));
const event = {
  id: 'event',
  sourceId: 'source',
  title: '产品例会',
  startsAt: null,
  endsAt: null,
  joinUrl: 'https://meeting.tencent.com/s/example',
  status: 'scheduled',
  evidence: 'manual'
};
beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(new Date('2026-10-21T00:00:00Z'));
  state.command.mockReset();
  state.snapshot = {
    sources: [
      { id: 'source', provider: 'feishu', label: '我的日历', enabled: true, connection: 'manual' }
    ],
    events: [event]
  };
});
afterEach(() => vi.useRealTimers());
it('disables opening ended meetings but preserves access to an existing meeting session', async () => {
  const open = vi.fn();
  state.snapshot.events = [
    {
      ...event,
      endsAt: '2026-10-20T05:00:00Z',
      meetingBinding: { sessionId: 'existing-session', state: 'ready' }
    }
  ];
  render(<Page embedded assertActive={() => {}} onOpenSession={open} />);
  await screen.findByText('已结束');
  fireEvent.click(screen.getByRole('button', { name: /产品例会/ }));
  expect(screen.getByRole('button', { name: '打开会议' }).hasAttribute('disabled')).toBe(true);
  fireEvent.click(screen.getByRole('button', { name: '查看会议记录' }));
  await waitFor(() => expect(open).toHaveBeenCalledWith('existing-session'));
  expect(state.command).not.toHaveBeenCalled();
});
it('opens the plugin meeting card from a notification reference without creating or joining anything automatically', async () => {
  const open = vi.fn();
  state.command.mockResolvedValue({ sessionId: 'native-session', event });
  render(
    <Page
      embedded
      assertActive={() => {}}
      onOpenSession={open}
      onRecord={open}
      focusEventId="event"
    />
  );
  expect(await screen.findByRole('heading', { name: '产品例会' })).toBeTruthy();
  expect(state.command).not.toHaveBeenCalled();
  fireEvent.click(screen.getByRole('button', { name: '打开会议' }));
  fireEvent.click(await screen.findByRole('button', { name: '打开会议并开启会议记录' }));
  await waitFor(() =>
    expect(open).toHaveBeenCalledWith(
      'native-session',
      expect.objectContaining({ eventId: 'event' })
    )
  );
  expect(state.command).toHaveBeenCalledWith('/api/v1/meeting-agenda', {
    action: 'prepare-meeting',
    eventId: 'event'
  });
});
it('uses fresh plugin data to disable a cancelled notification target and rejects an unknown reference', async () => {
  state.snapshot.events = [{ ...event, status: 'cancelled' }];
  const view = render(
    <Page embedded assertActive={() => {}} onOpenSession={() => {}} focusEventId="event" />
  );
  await screen.findByRole('heading', { name: '产品例会' });
  expect(screen.getByRole('button', { name: '打开会议' }).hasAttribute('disabled')).toBe(true);
  expect(screen.queryByRole('link', { name: '打开会议' })).toBeNull();
  view.unmount();
  render(
    <Page embedded assertActive={() => {}} onOpenSession={() => {}} focusEventId="not-owned" />
  );
  await waitFor(() => expect(screen.getByRole('alert').textContent).toContain('日程已不可用'));
  expect(screen.queryByRole('dialog')).toBeNull();
  expect(state.command).not.toHaveBeenCalled();
});

it('shows one cross-source card and opens its existing shared session from either notification reference', async () => {
  const open = vi.fn();
  state.snapshot.sources.push({
    id: 'second-source',
    provider: 'tencent-meeting',
    label: '腾讯会议',
    enabled: true,
    connection: 'connected'
  });
  const occurrence = { ...event, startsAt: '2026-10-22T04:03:00Z', endsAt: '2026-10-22T05:00:00Z' };
  state.snapshot.events = [
    { ...occurrence, meetingBinding: { sessionId: 'existing-session', state: 'ready' } },
    { ...occurrence, id: 'second-event', sourceId: 'second-source' }
  ];
  render(
    <Page
      embedded
      assertActive={() => {}}
      onOpenSession={open}
      onRecord={open}
      focusEventId="second-event"
    />
  );
  await screen.findByRole('heading', { name: '产品例会' });
  expect(screen.getAllByRole('button', { name: /产品例会/ })).toHaveLength(1);
  expect(screen.getByText(/飞书会议 · 腾讯会议/)).toBeTruthy();
  fireEvent.keyDown(screen.getByRole('dialog', { name: '日程详情' }), { key: 'Escape' });
  fireEvent.click(await screen.findByRole('button', { name: /产品例会/ }));
  fireEvent.click(screen.getByRole('button', { name: '查看会议记录' }));
  await waitFor(() => expect(open).toHaveBeenCalledWith('existing-session'));
  expect(state.command).not.toHaveBeenCalled();
});

it('separates an updated source without hiding the original meeting history', async () => {
  state.snapshot.sources.push({
    id: 'second-source',
    provider: 'tencent-meeting',
    label: '腾讯会议',
    enabled: true,
    connection: 'connected'
  });
  const occurrence = { ...event, startsAt: '2026-10-22T04:03:00Z', endsAt: '2026-10-22T05:00:00Z' };
  state.snapshot.events = [
    { ...occurrence, meetingBinding: { sessionId: 'existing-session', state: 'ready' } },
    {
      ...occurrence,
      id: 'second-event',
      sourceId: 'second-source',
      startsAt: '2026-10-22T04:05:00Z'
    }
  ];
  render(<Page embedded assertActive={() => {}} onOpenSession={() => {}} />);
  await waitFor(() => expect(screen.getAllByRole('button', { name: /产品例会/ })).toHaveLength(2));
});

it('keeps an open notification tied to its requested source when that source moves', async () => {
  const open = vi.fn();
  state.command.mockResolvedValue({
    sessionId: 'rescheduled-session',
    event: { ...event, id: 'second-event' }
  });
  state.snapshot.sources.push({
    id: 'second-source',
    provider: 'tencent-meeting',
    label: '腾讯会议',
    enabled: true,
    connection: 'connected'
  });
  const occurrence = { ...event, startsAt: '2026-10-22T04:03:00Z', endsAt: '2026-10-22T05:00:00Z' };
  state.snapshot.events = [
    { ...occurrence, meetingBinding: { sessionId: 'existing-session', state: 'ready' } },
    { ...occurrence, id: 'second-event', sourceId: 'second-source' }
  ];
  render(
    <Page
      embedded
      assertActive={() => {}}
      onOpenSession={open}
      onRecord={open}
      focusEventId="second-event"
    />
  );
  await screen.findByRole('heading', { name: '产品例会' });
  state.snapshot = {
    ...state.snapshot,
    events: [
      state.snapshot.events[0]!,
      {
        ...occurrence,
        id: 'second-event',
        sourceId: 'second-source',
        startsAt: '2026-10-22T04:05:00Z'
      }
    ]
  };
  fireEvent.click(screen.getByRole('button', { name: '刷新' }));
  await waitFor(() => expect(screen.getAllByRole('button', { name: /产品例会/ })).toHaveLength(2));
  fireEvent.click(screen.getByRole('button', { name: '打开会议' }));
  fireEvent.click(await screen.findByRole('button', { name: '打开会议并开启会议记录' }));
  await waitFor(() =>
    expect(open).toHaveBeenCalledWith(
      'rescheduled-session',
      expect.objectContaining({ eventId: 'second-event' })
    )
  );
  expect(state.command).toHaveBeenCalledWith('/api/v1/meeting-agenda', {
    action: 'prepare-meeting',
    eventId: 'second-event'
  });
});

it('retains cards after disconnect while blocking new meeting handoff', async () => {
  state.snapshot.sources = [
    {
      id: 'source',
      provider: 'feishu',
      label: '我的日历',
      enabled: true,
      connection: 'disconnected',
      providerCalendar: { connectionId: 'connection', calendarId: 'calendar' }
    }
  ];
  render(<Page embedded assertActive={() => {}} onOpenSession={() => {}} />);
  fireEvent.click(await screen.findByRole('button', { name: /产品例会/ }));
  expect(screen.getByText('日历来源不可用，请检查外部应用授权。')).toBeTruthy();
  expect(screen.getByRole('button', { name: '打开会议' }).hasAttribute('disabled')).toBe(true);
  expect(state.command).not.toHaveBeenCalled();
});

function render(element: ReactElement) {
  return renderView(element, { wrapper: MemoryRouter });
}

it('reads only the selected phone calendar day after confirmation and forgets results on close', async () => {
  const form = await import('@keeco/shared/hooks/useMobileForm');
  const device = await import('@keeco/shared/api/mobileDevice');
  const mobile = vi.spyOn(form, 'useMobileForm').mockReturnValue(true);
  const capabilities = vi
    .spyOn(device, 'mobileDeviceCapabilities')
    .mockResolvedValue(['calendar.list']);
  const read = vi.spyOn(device, 'performMobileDeviceAction').mockResolvedValue({
    status: 'completed',
    events: [
      {
        title: '本机评审',
        startMs: Date.now(),
        endMs: Date.now() + 3600000,
        allDay: false,
        location: '会议室'
      }
    ]
  });
  try {
    render(<Page assertActive={() => {}} />);
    fireEvent.click(await screen.findByRole('button', { name: /手机日历/ }));
    const confirm = await screen.findByRole('button', { name: '读取当天日程' });
    expect(read).not.toHaveBeenCalled();
    fireEvent.click(confirm);
    await screen.findByText('本机评审');
    expect(read).toHaveBeenCalledExactlyOnceWith(
      'calendar.list',
      {
        startAt: new Date(2026, 9, 21).toISOString(),
        endAt: new Date(2026, 9, 22).toISOString()
      },
      expect.any(AbortSignal)
    );
    fireEvent.keyDown(screen.getByRole('dialog'), { key: 'Escape' });
    await waitFor(() => expect(screen.queryByText('本机评审')).toBeNull());
  } finally {
    read.mockRestore();
    capabilities.mockRestore();
    mobile.mockRestore();
  }
});

it('opens a newly saved event outside the current mobile range with local clock times', async () => {
  const form = await import('@keeco/shared/hooks/useMobileForm');
  const mobile = vi.spyOn(form, 'useMobileForm').mockReturnValue(true);
  try {
    state.snapshot.events = [];
    state.command.mockImplementationOnce((_url, body) => {
      const saved = { id: 'saved', sourceId: 'source', status: 'scheduled', ...body.event };
      state.snapshot.events = [saved];
      return { event: saved };
    });
    render(<Page assertActive={() => {}} />);
    await screen.findByText('暂无日程');
    fireEvent.click(screen.getByRole('button', { name: '新增日程' }));
    fireEvent.change(await screen.findByLabelText('标题'), { target: { value: '发布会彩排' } });
    fireEvent.change(screen.getByLabelText('开始时间'), { target: { value: '2026-12-18T14:00' } });
    fireEvent.change(screen.getByLabelText('结束时间'), { target: { value: '2026-12-18T15:00' } });
    fireEvent.click(screen.getByRole('button', { name: '保存' }));
    await screen.findByRole('heading', { name: '发布会彩排' });
    expect(state.command).toHaveBeenCalledWith(
      '/api/v1/meeting-agenda',
      expect.objectContaining({
        action: 'create-personal-event',
        event: expect.objectContaining({
          title: '发布会彩排',
          startsAt: new Date(2026, 11, 18, 14).toISOString()
        })
      })
    );
    expect(screen.getByRole('button', { name: /14:00.*发布会彩排/, hidden: true })).toBeTruthy();
  } finally {
    mobile.mockRestore();
  }
});

it('retains the mobile agenda draft on a lost response and changes its key only after explicit new creation', async () => {
  const { ApiError } = await import('@keeco/shared/api');
  const form = await import('@keeco/shared/hooks/useMobileForm');
  const mobile = vi.spyOn(form, 'useMobileForm').mockReturnValue(true);
  const { personalAgendaInput } = await import('@keeco/contracts');
  const { personalAgenda } =
    await import('../../../../packages/plugins/src/modules/meeting-agenda/personal');
  const rows: import('../../../../packages/plugins/src/modules/meeting-agenda/recurrence').AgendaRow[] =
    [];
  const source = {
    id: 'source',
    provider: 'keeco',
    enabled: true,
    connection: 'manual',
    label: '本机',
    createdAt: new Date().toISOString()
  } as const;
  const agenda = personalAgenda({
    sources: async () => [source],
    events: async () => rows,
    saveEvent: async (_owner, row) => {
      rows.push(row);
    },
    coordinate: async (_owner, action) => action(),
    projectId: async () => null,
    saveSource: vi.fn(),
    saveProjectId: vi.fn()
  });
  let first = true;
  try {
    state.snapshot = { sources: [source], events: rows };
    state.command.mockImplementation(async (_url, { action, ...body }) => {
      expect(action).toBe('create-personal-event');
      const parsed = { commandKey: body.commandKey, event: personalAgendaInput.parse(body.event) };
      const saved = await agenda.create('owner', parsed.commandKey, parsed.event).catch((cause) => {
        throw new ApiError(cause.statusCode, cause.message, { error: { code: cause.code } });
      });
      if (first) {
        first = false;
        return {};
      }
      return { event: saved };
    });
    render(<Page assertActive={() => {}} />);
    await screen.findByText('暂无日程');
    fireEvent.click(screen.getByRole('button', { name: '新增日程' }));
    const title = await screen.findByLabelText('标题');
    fireEvent.change(title, { target: { value: '首次日程' } });
    const save = screen.getByRole('button', { name: '保存' });
    fireEvent.click(save);
    await screen.findByText(/未确认日程是否保存/);
    expect(rows).toHaveLength(1);
    fireEvent.change(title, { target: { value: '修改版本' } });
    fireEvent.click(save);
    fireEvent.click(await screen.findByRole('button', { name: '保留当前内容，另建日程' }));
    expect(rows).toHaveLength(1);
    expect(screen.getByDisplayValue('修改版本')).toBeTruthy();
    fireEvent.click(save);
    await screen.findByRole('heading', { name: '修改版本' });
    expect(rows.map((row) => row.title)).toEqual(['首次日程', '修改版本']);
  } finally {
    mobile.mockRestore();
  }
});
