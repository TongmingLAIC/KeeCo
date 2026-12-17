import { cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { afterEach, expect, it, vi } from 'vitest';
import { MobileHomeDevices } from './MobileHomeDevices';
import { LoadFailureScope } from '@keeco/components/basic/LoadFailure';
import { RemoteSessionNavigation } from '../session/RemoteSessionNavigation';
import type { RemoteSessionGroup } from '../session/useRemoteSessionGroups';
import { MobileDeviceSessions } from './MobileDeviceSessions';
const state = vi.hoisted(() => ({
  compact: true,
  query: vi.fn(),
  available: true,
  enabled: true,
  isLoading: false,
  isError: false,
  refetchDirectory: vi.fn(),
  refetch: vi.fn(),
  refreshDevice: vi.fn(),
  refreshingDevices: new Set<string>(),
  data: {
    groups: [] as RemoteSessionGroup[]
  }
}));
vi.mock('../../shared/hooks/useMobileForm', () => ({
  useMobileForm: () => state.compact
}));
vi.mock('../session/useRemoteSessionGroups', () => ({
  useRemoteSessionGroups: (...args: unknown[]) => {
    state.query(...args);
    return state;
  }
}));
vi.mock('../session/SessionLayoutContext', () => ({ useSharedSessionLayout: () => undefined }));
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  state.compact = true;
  state.data.groups = [];
  state.isError = false;
  vi.clearAllMocks();
});
const show = (
  selected = '',
  variant: 'home' | 'header' | 'sidebar' | 'footer' = 'home',
  localLabel?: string
) => {
  const select = vi.fn();
  render(
    <MemoryRouter>
      <MobileHomeDevices
        selected={selected}
        variant={variant}
        localLabel={localLabel}
        onSelect={select}
      />
    </MemoryRouter>
  );
  return select;
};
it.each(['home', 'sidebar'] as const)('opens a bottom drawer from the compact %s', (variant) => {
  show('', variant);
  fireEvent.click(screen.getByRole('button', { name: '本机' }));
  const dialog = screen.getByRole('dialog', { name: '设备' });
  expect(dialog.closest('.ant-drawer-bottom')).toBeTruthy();
  expect(within(dialog).getByRole('link', { name: '连接设备' }).getAttribute('href')).toBe(
    '/profile/devices?connect=1'
  );
});
it('shows the local device name in the home header and its picker', () => {
  show('', 'header', '我的 iPhone');
  fireEvent.click(screen.getByRole('button', { name: '我的 iPhone' }));
  const dialog = within(screen.getByRole('dialog', { name: '切换设备' }));
  expect(dialog.getByRole('button', { name: '我的 iPhone' }).getAttribute('aria-pressed')).toBe(
    'true'
  );
  const scan = vi.fn().mockResolvedValue({ status: 'cancelled' });
  vi.stubGlobal('__keecoCodeScanner', { scan, cancel: vi.fn() });
  const button = dialog.getByRole('button', { name: '扫一扫' });
  expect(button.closest('.ant-drawer-footer')).toBeTruthy();
  fireEvent.click(button);
  expect(scan).toHaveBeenCalledTimes(1);
});
it('distinguishes reachable devices from the complete shared session count', () => {
  state.data.groups = [
    {
      deviceId: 'a',
      pairingId: 'one',
      label: '办公室',
      state: 'available',
      sessions: [],
      nextCursor: 'more'
    },
    { deviceId: 'b', pairingId: 'two', label: '书房', state: 'unavailable', sessions: [] }
  ];
  const select = show('', 'footer');
  fireEvent.click(screen.getByRole('button', { name: /本机.*1 台可连接/ }));
  const sheet = within(screen.getByRole('dialog', { name: '切换设备' }));
  expect(sheet.queryByText(/已共享/)).toBeNull();
  fireEvent.click(sheet.getByRole('button', { name: /办公室/ }));
  expect(select).toHaveBeenCalledWith('a');
});

it('opens a non-modal picker from the wide sidebar and returns focus on Escape', () => {
  state.compact = false;
  const select = show('', 'sidebar');
  const trigger = screen.getByRole('button', { name: '本机' });
  expect(state.query).toHaveBeenLastCalledWith(0, '', true);
  fireEvent.click(trigger);
  expect(state.query).toHaveBeenLastCalledWith(0, '', false);
  const dialog = screen.getByRole('dialog', { name: '设备' });
  expect(dialog.getAttribute('aria-modal')).toBe('false');
  expect(within(dialog).getByRole('link', { name: '连接设备' }).getAttribute('href')).toBe(
    '/profile/devices?connect=1'
  );
  fireEvent.keyDown(within(dialog).getByRole('button', { name: '本机' }), { key: 'Escape' });
  expect(trigger.getAttribute('aria-expanded')).toBe('false');
  expect(document.activeElement).toBe(trigger);
  expect(select).not.toHaveBeenCalled();
});
it.each([true, false])(
  'switches from an unavailable device back to local (compact=%s)',
  (compact) => {
    state.compact = compact;
    state.data.groups = [
      {
        deviceId: 'computer',
        pairingId: 'pair',
        label: '工作电脑',
        state: 'unavailable',
        sessions: []
      }
    ];
    const select = show('computer', 'sidebar');
    const trigger = screen.getByRole('button', { name: /工作电脑\s*暂时无法连接/ });
    fireEvent.click(trigger);
    const picker = within(screen.getByRole('dialog'));
    expect(
      picker.getByRole('button', { name: /工作电脑\s*暂时无法连接/ }).getAttribute('aria-pressed')
    ).toBe('true');
    fireEvent.click(screen.getByRole('button', { name: '本机' }));
    expect(select).toHaveBeenCalledWith('');
    expect(trigger.getAttribute('aria-expanded')).toBe('false');
  }
);
it('retries a directory failure without disguising it as an empty list', () => {
  state.isError = true;
  show();
  expect(screen.getByRole('alert').querySelector('svg')).toBeTruthy();
  fireEvent.click(screen.getByRole('button', { name: '重试' }));
  expect(state.refetchDirectory).toHaveBeenCalledOnce();
});
it('moves a remote directory failure into the open sidebar picker with one retry', async () => {
  state.compact = false;
  state.isError = true;
  render(
    <MemoryRouter>
      <LoadFailureScope>
        <MobileHomeDevices selected="remote" variant="sidebar" />
        <RemoteSessionNavigation deviceId="remote" refresh={0} showDirectoryError={false} />
      </LoadFailureScope>
    </MemoryRouter>
  );
  expect(screen.getByRole('alert').textContent).toContain('设备会话读取失败');
  fireEvent.click(screen.getByRole('button', { name: /所选设备/ }));
  const picker = within(screen.getByRole('dialog'));
  expect((await picker.findByRole('alert')).textContent).toContain('设备列表读取失败');
  expect(screen.getAllByRole('button', { name: '重试' })).toHaveLength(1);
  fireEvent.click(picker.getByRole('button', { name: '重试' }));
  expect(state.refetchDirectory).toHaveBeenCalledOnce();
});

it('preserves the selected device on a failed background index refresh with an actionable warning', () => {
  state.isError = true;
  state.data.groups = [
    {
      deviceId: 'remote',
      pairingId: 'pair',
      label: '工作电脑',
      state: 'available',
      sessions: [{ id: 'cached', title: '已读取的会话', grantId: 'grant', actions: ['read'] }]
    }
  ];
  render(
    <MemoryRouter>
      <MobileDeviceSessions deviceId="remote" />
    </MemoryRouter>
  );
  expect(screen.getByRole('link', { name: /已读取的会话/ })).toBeTruthy();
  expect(screen.getByRole('status').textContent).toContain('设备列表读取失败');
  expect(screen.queryByText(/新建会话需要单独授权/)).toBeNull();
  fireEvent.click(screen.getByRole('button', { name: '重试' }));
  expect(state.refetchDirectory).toHaveBeenCalledOnce();
});

it('distinguishes an unverified peer from a confirmed read-only grant', () => {
  const group: RemoteSessionGroup = {
    deviceId: 'work',
    pairingId: 'pair',
    label: '工作电脑',
    state: 'available',
    sessionsState: 'partial',
    refreshFailed: true,
    canCreateSession: false,
    sessions: [{ id: 'cached', title: '已读取的会话', grantId: 'grant', actions: ['read'] }]
  };
  state.data.groups = [group];
  const home = () => (
    <MemoryRouter>
      <MobileDeviceSessions deviceId="work" identity="owner" />
    </MemoryRouter>
  );
  const view = render(home());
  expect(screen.getByRole('link', { name: '设备详情' }).textContent).toContain('状态未更新');
  expect(screen.getByRole('link', { name: /已读取的会话/ })).toBeTruthy();
  expect(screen.queryByText(/新建会话需要单独授权/)).toBeNull();
  expect(screen.queryByRole('textbox')).toBeNull();
  fireEvent.click(screen.getByRole('button', { name: '重试' }));
  expect(state.refreshDevice).toHaveBeenCalledWith('work');
  state.data.groups = [{ ...group, refreshFailed: false, sessionsState: 'ready' }];
  view.rerender(home());
  expect(screen.getByText(/新建会话需要单独授权/)).toBeTruthy();
  expect(screen.queryByRole('textbox')).toBeNull();
});

it('opens the authoritative remote session and keeps the selected device in the return address', () => {
  state.data.groups = [
    {
      deviceId: 'computer',
      pairingId: 'pair',
      label: '工作电脑',
      state: 'available',
      sessions: [
        {
          id: 'session',
          title: '电脑上的会话',
          grantId: 'grant',
          actions: ['read'],
          project: { id: 'work', name: '项目演示' },
          liveRun: { status: 'running' }
        },
        { id: 'idle', title: '空闲会话', grantId: 'write-grant', actions: ['read', 'input.submit'] }
      ]
    }
  ];
  render(
    <MemoryRouter initialEntries={['/?homeDevice=computer']}>
      <MobileDeviceSessions deviceId="computer" />
    </MemoryRouter>
  );
  const folder = screen.getByRole('button', { name: '项目演示' });
  expect(folder.getAttribute('aria-expanded')).toBe('true');
  fireEvent.click(folder);
  expect(folder.getAttribute('aria-expanded')).toBe('false');
  expect(within(folder).getByRole('img', { name: '进行中' })).toBeTruthy();
  expect(screen.queryByRole('link', { name: /电脑上的会话/ })).toBeNull();
  fireEvent.click(folder);
  const active = screen.getByRole('link', { name: /电脑上的会话\s*只读/ });
  expect(within(active).getByRole('img', { name: '进行中' })).toBeTruthy();
  expect(active.getAttribute('href')).toBe(
    '/session/session?device=computer&pairing=pair&grant=grant'
  );
  expect(screen.getByRole('link', { name: '空闲会话' })).toBeTruthy();
});
it('does not fall back to local conversations when a selected device disappears', () => {
  render(
    <MemoryRouter>
      <MobileDeviceSessions deviceId="missing" />
    </MemoryRouter>
  );
  expect(screen.getByRole('alert').textContent).toContain('此设备已不在连接列表中');
  expect(screen.getByRole('link', { name: '检查设备' }).getAttribute('href')).toBe(
    '/profile/devices'
  );
});

it('can leave a checking device without losing the previous home view', () => {
  state.data.groups = [
    {
      deviceId: 'computer',
      pairingId: 'pair',
      label: '工作电脑',
      state: 'checking',
      sessions: []
    }
  ];
  render(
    <MemoryRouter initialEntries={['/?homeView=todos&homeDevice=computer']}>
      <MobileDeviceSessions deviceId="computer" />
    </MemoryRouter>
  );
  expect(screen.getByRole('link', { name: '设备详情' }).textContent).toContain('工作电脑');
  expect(screen.getByRole('status').getAttribute('aria-busy')).toBe('true');
  expect(screen.getByRole('link', { name: '切换到本机' }).getAttribute('href')).toBe(
    '/?homeView=todos'
  );
});

it('retains device details but hides stale rows when the available peer cannot list sessions', () => {
  state.data.groups = [
    {
      deviceId: 'computer',
      pairingId: 'pair',
      label: '工作电脑',
      state: 'available',
      sessionsState: 'unavailable',
      sessions: [{ id: 'stale', title: '旧会话', grantId: 'grant', actions: ['read'] }]
    }
  ];
  render(
    <MemoryRouter>
      <MobileDeviceSessions deviceId="computer" />
    </MemoryRouter>
  );
  expect(screen.getByRole('link', { name: '设备详情' }).textContent).toContain('工作电脑');
  expect(screen.getByRole('alert').textContent).toContain('设备已连接，会话读取失败');
  expect(screen.queryByText('旧会话')).toBeNull();
  expect(screen.getAllByRole('link', { name: '切换到本机' })).toHaveLength(1);
  fireEvent.click(screen.getByRole('button', { name: '重试' }));
  expect(state.refreshDevice).toHaveBeenCalledWith('computer');
});

it.each(['blocked', 'unavailable'] as const)(
  'keeps %s recovery scoped to the selected peer and hides prior session content',
  (stateName) => {
    state.data.groups = [
      {
        deviceId: 'work',
        pairingId: 'work-pair',
        label: '工作电脑',
        state: stateName,
        sessionsState: 'unavailable',
        canCreateSession: true,
        sessions: [
          { id: 'cached', grantId: 'grant', title: '敏感记录', actions: ['read', 'input.submit'] }
        ]
      }
    ];
    render(
      <MemoryRouter initialEntries={['/?homeDevice=work']}>
        <MobileDeviceSessions deviceId="work" identity="owner" />
      </MemoryRouter>
    );
    expect(screen.queryByText('敏感记录')).toBeNull();
    expect(screen.queryByRole('textbox')).toBeNull();
    expect(screen.getByRole('alert').textContent).toContain(
      stateName === 'blocked' ? '权限已变更' : '暂时无法连接'
    );
    expect(screen.getByRole('link', { name: '检查设备' }).getAttribute('href')).toBe(
      '/profile/devices?peer=work-pair'
    );
    fireEvent.click(screen.getByRole('button', { name: '重试' }));
    expect(state.refreshDevice).toHaveBeenCalledWith('work');
  }
);

it('links an empty remote project to a new conversation only when supported by its owner', () => {
  const group: RemoteSessionGroup = {
    deviceId: 'mac',
    pairingId: 'pair',
    label: '办公室',
    state: 'available',
    sessions: [],
    projects: [{ id: 'empty', name: '空项目' }],
    canCreateSession: true,
    composer: { models: [], projectCreation: true }
  };
  state.data.groups = [group];
  const page = () => (
    <MemoryRouter initialEntries={['/?homeDevice=mac&homeView=projects']}>
      <MobileDeviceSessions deviceId="mac" />
    </MemoryRouter>
  );
  const view = render(page());
  const action = { name: '在 空项目 中新建会话' };
  expect(screen.getByRole('link', action).getAttribute('href')).toBe(
    '/?homeDevice=mac&homeProject=empty'
  );
  state.data.groups = [{ ...group, canCreateSession: false }];
  view.rerender(page());
  expect(screen.queryByRole('link', action)).toBeNull();
});

it('filters remote project sessions without merging identical project names or mixing devices', () => {
  state.data.groups = ['a', 'b'].map((deviceId) => ({
    deviceId,
    pairingId: 'pair-' + deviceId,
    label: '工作电脑',
    state: 'available',
    sessions: [
      {
        id: '1',
        title: deviceId + '-设计',
        project: { id: 'ux', name: '月报' },
        grantId: 'first',
        actions: ['read']
      },
      {
        id: '2',
        title: deviceId + '-预算',
        project: { id: 'finance', name: '月报' },
        pairingId: 'other',
        grantId: 'second',
        actions: ['read']
      },
      { id: '3', title: '单独会话', grantId: 'third', actions: ['read'] }
    ]
  }));
  render(
    <MemoryRouter initialEntries={['/?homeDevice=b&homeView=projects']}>
      <MobileDeviceSessions deviceId="b" />
    </MemoryRouter>
  );
  const input = screen.getByRole('textbox', { name: '搜索项目会话' });
  expect(screen.queryByText('单独会话')).toBeNull();
  fireEvent.change(input, { target: { value: '月报' } });
  const projects = screen.getAllByRole('button', { name: '月报' });
  expect(projects).toHaveLength(2);
  fireEvent.click(projects[0]!);
  expect(screen.queryByRole('link', { name: /设计/ })).toBeNull();
  expect(screen.getByRole('link', { name: /预算/ }).getAttribute('href')).toBe(
    '/session/2?device=b&pairing=other&grant=second'
  );
  fireEvent.change(input, { target: { value: 'b-预算' } });
  expect(screen.getAllByRole('button', { name: '月报' })).toHaveLength(1);
  fireEvent.change(input, { target: { value: 'a-预算' } });
  expect(screen.getByText('没有匹配的会话')).toBeTruthy();
});

it('keeps peer task runs dated and linked to their own sessions, with project assignment taking precedence', () => {
  const task = {
    scheduledTask: true as const,
    scheduledTaskId: 'job',
    scheduledTaskName: '周报',
    title: '周报',
    grantId: 'grant',
    actions: ['read']
  };
  state.data.groups = [
    {
      deviceId: 'work',
      pairingId: 'pair',
      state: 'available',
      label: '电脑',
      projects: [
        { id: 'empty', name: '空项目' },
        { id: 'p', name: '进展' }
      ],
      sessions: [
        { ...task, id: 'earlier', scheduledAt: '2026-11-16T06:00:00.000Z' },
        {
          ...task,
          id: 'assigned',
          scheduledAt: '2026-11-15T06:00:00.000Z',
          project: { id: 'p', name: '进展' }
        },
        { ...task, id: 'later', scheduledAt: '2026-11-17T06:00:00.000Z' },
        { id: 'unassigned', title: '随记', grantId: 'grant', actions: ['read'] }
      ]
    }
  ];
  render(
    <MemoryRouter initialEntries={['/?homeDevice=work']}>
      <MobileDeviceSessions deviceId="work" />
    </MemoryRouter>
  );
  expect(screen.getByRole('button', { name: '空项目' })).toBeTruthy();
  fireEvent.click(screen.getByRole('button', { name: '定时任务运行记录' }));
  const tasks = within(screen.getByRole('region', { name: '定时任务运行记录' }));
  expect(tasks.getAllByRole('link').map((link) => link.getAttribute('href'))).toEqual([
    '/session/later?device=work&pairing=pair&grant=grant',
    '/session/earlier?device=work&pairing=pair&grant=grant'
  ]);
  expect(tasks.getAllByRole('link')[0]?.querySelector('time')?.dateTime).toBe(
    '2026-11-17T06:00:00.000Z'
  );
  expect(
    within(screen.getByRole('region', { name: '项目与会话' }))
      .getByRole('link')
      .getAttribute('href')
  ).toContain('/session/assigned?');
  expect(
    within(screen.getByRole('region', { name: '未归入项目' })).getAllByRole('link')
  ).toHaveLength(1);
});
