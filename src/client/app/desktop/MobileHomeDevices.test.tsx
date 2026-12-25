import { cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { afterEach, expect, it, vi } from 'vitest';
import { MobileHomeDevices } from './MobileHomeDevices';
import { LoadFailureScope } from '@keeco/components/basic/LoadFailure';
import { ApiError } from '@keeco/shared/api/errors';
import { sessionPeers, type RemoteSessionGroup } from '../plugins/sessionPeers';
import { MobileDeviceSessions } from './MobileDeviceSessions';
const state = vi.hoisted(() => ({
  compact: true,
  native: false,
  localOwner: true,
  query: vi.fn(),
  available: true,
  enabled: true,
  isLoading: false,
  isError: false,
  error: null as ApiError | null,
  refetchDirectory: vi.fn(),
  refetch: vi.fn(),
  refreshDevice: vi.fn(),
  refreshingDevices: new Set<string>(),
  data: {
    groups: [] as RemoteSessionGroup[]
  }
}));
vi.mock('@keeco/shared/auth', () => ({
  useAuth: () => ({ user: { kind: state.localOwner ? 'local-owner' : 'account' } })
}));
vi.mock('../../shared/api/mobileNativeTransport', () => ({
  hasMobileNativeCarrier: () => state.native
}));
vi.mock('../../shared/hooks/useMobileForm', () => ({
  useMobileForm: () => state.compact
}));
vi.mock('@keeco/plugins/connections/client/usePeerSessionDirectory', () => ({
  usePeerSessionDirectory: (...args: unknown[]) => {
    state.query(...args);
    return state;
  }
}));
vi.mock('../session/SessionLayoutContext', () => ({ useSharedSessionLayout: () => undefined }));
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  state.compact = true;
  state.native = false;
  state.localOwner = true;
  state.available = true;
  state.data.groups = [];
  state.isError = false;
  state.error = null;
  vi.clearAllMocks();
});
const show = (
  selected = '',
  variant: 'home' | 'header' | 'sidebar' | 'footer' | 'rail' = 'home',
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

it('opens the rail picker on hover without taking focus and returns focus on Escape', async () => {
  state.compact = false;
  const select = show('', 'rail');
  const trigger = screen.getByRole('button', { name: /设备.*本机.*在线/ });
  expect(trigger.querySelector('[data-presence="online"] .lucide-monitor')).toBeTruthy();
  expect(state.query).toHaveBeenLastCalledWith(0, '', true);
  fireEvent.mouseEnter(trigger);
  const dialog = await screen.findByRole('dialog', { name: '设备' });
  expect(dialog.contains(document.activeElement)).toBe(false);
  expect(state.query).toHaveBeenLastCalledWith(0, '', false);
  expect(dialog.getAttribute('aria-modal')).toBe('false');
  expect(within(dialog).getByRole('link', { name: '连接设备' }).getAttribute('href')).toBe(
    '/profile/devices?connect=1'
  );
  fireEvent.keyDown(trigger, { key: 'ArrowRight' });
  expect(document.activeElement).toBe(within(dialog).getByRole('button', { name: /本机/ }));
  fireEvent.keyDown(document.activeElement!, { key: 'Escape' });
  expect(trigger.getAttribute('aria-expanded')).toBe('false');
  expect(document.activeElement).toBe(trigger);
  expect(select).not.toHaveBeenCalled();
});
it('shows the browser and device management when the web host has no peer directory', () => {
  state.compact = false;
  state.localOwner = false;
  state.available = false;
  show('', 'rail');
  const trigger = screen.getByRole('button', { name: /当前浏览器.*在线/ });
  expect(trigger.querySelector('.lucide-globe')).toBeTruthy();
  fireEvent.click(trigger);
  expect(screen.getByRole('link', { name: '设备管理' }).getAttribute('href')).toBe(
    '/profile/devices'
  );
  expect(screen.queryByText('连接设备')).toBeNull();
});
it('keeps local status and the plugin setup link without a redundant connection alert', () => {
  state.compact = false;
  state.native = true;
  state.isError = true;
  state.error = new ApiError(503, '连接服务不可用', { error: { code: 'plugin_unavailable' } });
  show('', 'rail', '手机');
  const trigger = screen.getByRole('button', { name: /手机.*在线/ });
  expect(trigger.querySelector('.lucide-smartphone')).toBeTruthy();
  expect(screen.queryByRole('alert')).toBeNull();
  vi.stubGlobal('navigator', { onLine: false });
  fireEvent(window, new Event('offline'));
  expect(trigger.getAttribute('aria-label')).toContain('离线');
  expect(trigger.querySelector('[data-presence="offline"]')).toBeTruthy();
  fireEvent.click(trigger);
  expect(screen.getByRole('link', { name: '启用织星' }).getAttribute('href')).toContain(
    'connections=devices'
  );
  expect(screen.queryByRole('alert')).toBeNull();
  expect(screen.queryByRole('button', { name: '重试' })).toBeNull();
});
it('offers retry in the rail picker for a temporary directory outage', () => {
  state.compact = false;
  state.isError = true;
  state.error = new ApiError(503, '连接服务不可用', {
    error: { code: 'peer_service_unavailable' }
  });
  show('', 'rail');
  fireEvent.click(screen.getByRole('button', { name: /设备.*本机/ }));
  expect(screen.getByRole('alert').textContent).toContain('设备列表读取失败');
  fireEvent.click(screen.getByRole('button', { name: '重试' }));
  expect(state.refetchDirectory).toHaveBeenCalledOnce();
});
it.each([
  ['available', false, 'online'],
  ['available', true, 'unknown'],
  ['unavailable', false, 'offline'],
  ['blocked', false, 'unknown'],
  ['checking', false, 'unknown']
] as const)(
  'shows the selected web host presence for %s (stale=%s)',
  (status, refreshFailed, presence) => {
    state.compact = false;
    state.data.groups = [
      {
        deviceId: 'remote',
        pairingId: '',
        label: '企业站点',
        platform: 'web',
        state: status,
        refreshFailed,
        sessions: []
      }
    ];
    show('remote', 'rail');
    const trigger = screen.getByRole('button', { name: /企业站点/ });
    expect(trigger.querySelector(`[data-presence="${presence}"] .lucide-globe`)).toBeTruthy();
  }
);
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
        <sessionPeers.Navigation deviceId="remote" refresh={0} showDirectoryError={false} />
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
  const home = within(screen.getByRole('region', { name: '最近会话' }));
  expect(screen.queryByRole('button', { name: '多选' })).toBeNull();
  expect(screen.getByRole('link', { name: '项目' }).getAttribute('href')).toBe(
    '/?homeDevice=computer&homeView=projects'
  );
  for (const name of ['文件', '知识', '能力中心']) {
    const shortcut = screen.getByRole('link', { name });
    expect(shortcut.getAttribute('aria-disabled')).toBe('true');
    expect(shortcut.hasAttribute('href')).toBe(false);
  }
  for (const name of ['新会话', '新建项目']) {
    expect(screen.getByRole('button', { name }).hasAttribute('disabled')).toBe(true);
  }
  const active = home.getByRole('link', { name: /电脑上的会话/ });
  expect(within(active).getByText('进行中')).toBeTruthy();
  expect(within(active).getByText('只读')).toBeTruthy();
  expect(within(active).getByText('项目演示')).toBeTruthy();
  expect(active.getAttribute('href')).toBe(
    '/session/session?device=computer&pairing=pair&grant=grant'
  );
  expect(screen.getByRole('link', { name: '空闲会话' })).toBeTruthy();
  fireEvent.click(screen.getByRole('button', { name: '搜索 KeeCo' }));
  fireEvent.change(screen.getByRole('textbox', { name: '搜索会话' }), {
    target: { value: '空闲' }
  });
  expect(screen.queryByText('电脑上的会话')).toBeNull();
  expect(screen.getByRole('link', { name: '空闲会话' }).getAttribute('href')).toBe(
    '/session/idle?device=computer&pairing=pair&grant=write-grant'
  );
});

it('filters waiting sessions on the selected computer and preserves their individual grants', () => {
  state.data.groups = [
    {
      deviceId: 'mac',
      pairingId: 'default',
      label: '电脑',
      state: 'available',
      sessions: [
        {
          id: 'task',
          title: '等审批',
          grantId: 'once',
          pairingId: 'shared',
          actions: ['read'],
          liveRun: { status: 'waiting' }
        },
        { id: 'other', title: '已完成', grantId: 'other', actions: ['read'] }
      ]
    }
  ];
  render(
    <MemoryRouter initialEntries={['/?homeDevice=mac']}>
      <MobileDeviceSessions deviceId="mac" />
    </MemoryRouter>
  );
  fireEvent.click(screen.getByRole('button', { name: /等你确认/ }));
  expect(screen.queryByText('已完成')).toBeNull();
  expect(screen.getByRole('link', { name: /等审批/ }).getAttribute('href')).toBe(
    '/session/task?device=mac&pairing=shared&grant=once'
  );
  fireEvent.click(screen.getByRole('button', { name: '取消' }));
  expect(screen.getByText('已完成')).toBeTruthy();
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
    <MemoryRouter initialEntries={['/?homeView=waiting&homeDevice=computer']}>
      <MobileDeviceSessions deviceId="computer" />
    </MemoryRouter>
  );
  expect(screen.getByRole('link', { name: '设备详情' }).textContent).toContain('工作电脑');
  expect(screen.getByRole('status').getAttribute('aria-busy')).toBe('true');
  expect(screen.getByRole('link', { name: '切换到本机' }).getAttribute('href')).toBe(
    '/?homeView=waiting'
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
    <MemoryRouter initialEntries={['/?homeDevice=work&homeView=grouped']}>
      <MobileDeviceSessions deviceId="work" />
    </MemoryRouter>
  );
  expect(screen.getByRole('button', { name: '空项目' })).toBeTruthy();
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
