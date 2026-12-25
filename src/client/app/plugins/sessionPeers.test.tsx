import { cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { MemoryRouter, useLocation } from 'react-router-dom';
import { sessionPeers } from './sessionPeers';
import type { RemoteSessionGroup } from '@keeco/plugins/connections/client/usePeerSessionDirectory';

const state = vi.hoisted(() => ({
  enabled: true,
  isError: false,
  isPending: false,
  isFetching: false,
  refetchDirectory: vi.fn(),
  refetch: vi.fn(),
  refreshDevice: vi.fn(),
  refreshingDevices: new Set<string>(),
  data: { groups: [] as RemoteSessionGroup[] }
}));
vi.mock('@keeco/plugins/connections/client/usePeerSessionDirectory', () => ({
  usePeerSessionDirectory: () => state
}));
afterEach(cleanup);
beforeEach(() => {
  Object.assign(state, { enabled: true, isError: false, isPending: false, isFetching: false });
  state.refetch.mockReset();
  state.refreshDevice.mockReset();
  state.refreshingDevices.clear();
  state.data.groups = [
    { deviceId: 'remote', pairingId: 'pair', label: '我的电脑', state: 'unavailable', sessions: [] }
  ];
});
function Location() {
  return <output data-testid="location">{useLocation().pathname}</output>;
}
function setup(beforeNavigate?: () => boolean, initialEntry = '/') {
  return render(
    <MemoryRouter initialEntries={[initialEntry]}>
      <Location />
      <sessionPeers.Navigation deviceId="remote" refresh={0} beforeNavigate={beforeNavigate} />
    </MemoryRouter>
  );
}

it('identifies remote scope, keeps recovery separate from collapse and disables duplicate refresh', () => {
  const view = setup();
  const group = screen.getByRole('region', { name: '我的电脑的会话' });
  expect(within(group).getByText('暂时无法连接此设备')).toBeTruthy();
  fireEvent.click(within(group).getByRole('button', { name: '刷新' }));
  expect(state.refreshDevice).toHaveBeenCalledWith('remote');
  state.isFetching = true;
  state.refreshingDevices.add('remote');
  view.rerender(
    <MemoryRouter>
      <sessionPeers.Navigation deviceId="remote" refresh={0} />
    </MemoryRouter>
  );
  expect(screen.getByRole('button', { name: '正在刷新…' }).hasAttribute('disabled')).toBe(true);
  state.isFetching = false;
  state.refreshingDevices.clear();
  state.data.groups[0]!.state = 'available';
  view.rerender(
    <MemoryRouter>
      <sessionPeers.Navigation deviceId="remote" refresh={0} />
    </MemoryRouter>
  );
  expect(screen.queryByText('暂时无法连接此设备')).toBeNull();
});

it('retains the navigation guard when opening device management', () => {
  const guard = vi.fn(() => false);
  setup(guard);
  fireEvent.click(screen.getByRole('link', { name: '设备管理' }));
  expect(guard).toHaveBeenCalledOnce();
  expect(screen.getByTestId('location').textContent).toBe('/');
  guard.mockReturnValue(true);
  fireEvent.click(screen.getByRole('link', { name: '设备管理' }));
  expect(screen.getByTestId('location').textContent).toBe('/profile/devices');
});

it('announces directory failure without dropping already visible device groups', () => {
  state.isError = true;
  setup();
  const warning = screen.getByRole('alert');
  expect(within(warning).getByText('设备会话读取失败')).toBeTruthy();
  fireEvent.click(within(warning).getByRole('button', { name: '重试' }));
  expect(state.refetchDirectory).toHaveBeenCalledOnce();
  expect(screen.getByRole('region', { name: '我的电脑的会话' })).toBeTruthy();
});

it('renders only the selected device and keeps its original grant in the session link', () => {
  state.data.groups = ['remote', 'other'].map((deviceId) => ({
    deviceId,
    pairingId: deviceId + '-pair',
    label: deviceId,
    state: 'available' as const,
    sessions: [
      {
        id: deviceId + '-session',
        title: deviceId + ' conversation',
        grantId: deviceId + '-grant',
        actions: ['read', 'input.submit'],
        liveRun: { status: 'waiting' as const },
        project: { id: 'project', name: '产品方案' }
      }
    ]
  }));
  setup(undefined, '/session/remote-session?grant=remote-grant&pairing=remote-pair&device=remote');
  const folder = screen.getByRole('button', { name: '产品方案' });
  expect(folder.getAttribute('aria-expanded')).toBe('true');
  const link = screen.getByRole('link', { name: /^remote conversation\s*等你确认$/ });
  expect(link.getAttribute('aria-current')).toBe('page');
  expect(within(link).getByRole('img', { name: '等你确认' })).toBeTruthy();
  expect(link.getAttribute('href')).toBe(
    '/session/remote-session?device=remote&pairing=remote-pair&grant=remote-grant'
  );
  expect(screen.queryByText('other conversation')).toBeNull();
  expect(screen.queryByText(/远端设备/)).toBeNull();
  fireEvent.click(folder);
  expect(screen.queryByRole('link', { name: /remote conversation/ })).toBeNull();
});
