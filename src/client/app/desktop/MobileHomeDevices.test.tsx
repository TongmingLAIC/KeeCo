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
vi.mock('../session/useRemoteSessionGroups', () => ({ useRemoteSessionGroups: () => state }));
vi.mock('../session/SessionLayout', () => ({ useSharedSessionLayout: () => undefined }));
afterEach(() => {
  cleanup();
  state.compact = true;
  state.data.groups = [];
  state.isError = false;
  vi.clearAllMocks();
});
const show = (
  selected = '',
  variant: 'home' | 'header' | 'sidebar' = 'home',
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
  const dialog = within(screen.getByRole('dialog', { name: '设备' }));
  expect(dialog.getByRole('button', { name: '我的 iPhone' }).getAttribute('aria-pressed')).toBe(
    'true'
  );
  expect(dialog.getByRole('button', { name: '扫一扫' })).toBeTruthy();
});
it('opens a non-modal picker from the wide sidebar and returns focus on Escape', () => {
  state.compact = false;
  const select = show('', 'sidebar');
  const trigger = screen.getByRole('button', { name: '本机' });
  fireEvent.click(trigger);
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
  fireEvent.click(screen.getByRole('button', { name: '重试' }));
  expect(state.refetchDirectory).toHaveBeenCalledOnce();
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
