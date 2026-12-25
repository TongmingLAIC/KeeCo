import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import {
  computerUseApi,
  type ComputerUseStatus,
  interactionsApi,
  type InteractionResourceSummary
} from '@keeco/shared/api/interactions';
import { ComputerTabStart } from './ComputerTabStart';

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});
const resource = (kind: 'browser' | 'computer'): InteractionResourceSummary => ({
  resourceId: kind,
  kind,
  status: 'active',
  fence: 1,
  createdAt: '2026-10-27T00:00:00Z',
  updatedAt: '2026-10-27T00:00:00Z'
});

it('keeps the computer application launcher and opens its returned resource', async () => {
  vi.spyOn(interactionsApi, 'listResources').mockResolvedValue({ resources: [] });
  vi.spyOn(interactionsApi, 'applications').mockResolvedValue({
    apps: [{ appRef: 'notes', name: '笔记' }]
  });
  vi.spyOn(interactionsApi, 'launch').mockResolvedValue(resource('computer'));
  const open = vi.fn();
  render(<ComputerTabStart onOpenResource={open} />);
  fireEvent.click(await screen.findByRole('button', { name: '笔记' }));
  await waitFor(() =>
    expect(open).toHaveBeenCalledWith({ ...resource('computer'), title: '笔记' })
  );
  expect(interactionsApi.launch).toHaveBeenCalledWith({ kind: 'computer', appRef: 'notes' });
});

it('keeps application capability errors visible after resource discovery and lets the user retry', async () => {
  vi.spyOn(interactionsApi, 'listResources').mockResolvedValue({ resources: [] });
  const apps = vi
    .spyOn(interactionsApi, 'applications')
    .mockRejectedValueOnce(new Error('未连接电脑'))
    .mockResolvedValue({ apps: [{ appRef: 'notes', name: '笔记' }] });
  render(<ComputerTabStart onOpenResource={vi.fn()} />);
  await screen.findByText(/未连接电脑/);
  expect(apps).toHaveBeenCalledTimes(1);
  fireEvent.click(screen.getByRole('button', { name: '重新检查' }));
  await screen.findByRole('button', { name: '笔记' });
  expect(screen.queryByText(/未连接电脑/)).toBeNull();
});

it('hides stale desktop resources while the plugin is disabled and still allows grant revocation', async () => {
  vi.spyOn(computerUseApi, 'status').mockResolvedValue({
    configured: true,
    composed: false,
    driver: null,
    probeError: null,
    capabilities: null,
    setting: { enabled: true, revision: 7 }
  });
  const save = vi
    .spyOn(computerUseApi, 'setEnabled')
    .mockResolvedValue({ enabled: false, revision: 8 });
  vi.spyOn(interactionsApi, 'listResources').mockResolvedValue({
    resources: [resource('computer')]
  });
  const apps = vi.spyOn(interactionsApi, 'applications').mockResolvedValue({ apps: [] });
  render(<ComputerTabStart local onOpenResource={vi.fn()} />);
  await screen.findByText('请检查插件的启用状态和访问权限。');
  expect(screen.queryByText('计算机')).toBeNull();
  expect(screen.queryByText('连接当前桌面')).toBeNull();
  expect(screen.queryByText('启用电脑操作')).toBeNull();
  expect(apps).not.toHaveBeenCalled();
  fireEvent.click(screen.getByRole('button', { name: '停用电脑操作' }));
  expect(save).toHaveBeenCalledWith(false, 7);
});

it('connects only the current Windows desktop after grant and unlock', async () => {
  let setting = { enabled: false, revision: 0 };
  let available = false;
  vi.spyOn(computerUseApi, 'status').mockImplementation(async () => ({
    setting,
    composed: true,
    configured: true,
    driver: null,
    probeError: null,
    capabilities: {
      providerId: 'keeco-windows',
      providerVersion: '1.0.0',
      surfaceKinds: ['native-window'],
      observationModes: ['ax', 'image'],
      actions: ['activate'],
      platform: { os: 'windows', arch: 'x64' },
      permissionStates: [{ permission: 'accessibility', state: 'not_applicable' }],
      available
    }
  }));
  const save = vi
    .spyOn(computerUseApi, 'setEnabled')
    .mockImplementation(async (enabled, revision) => {
      setting = { enabled, revision: revision + 1 };
      return setting;
    });
  vi.spyOn(interactionsApi, 'listResources').mockResolvedValue({ resources: [] });
  const apps = vi.spyOn(interactionsApi, 'applications').mockResolvedValue({ apps: [] });
  const desktop = { ...resource('computer'), desktop: true as const };
  const launch = vi.spyOn(interactionsApi, 'launch').mockResolvedValue(desktop);
  const open = vi.fn();
  render(<ComputerTabStart local sessionId="session" onOpenResource={open} />);
  await screen.findByText(/启用后可连接当前 Windows 桌面/);
  fireEvent.click(screen.getByRole('button', { name: '启用电脑操作' }));
  await screen.findByText(/请解锁 Windows/);
  expect(screen.queryByText('申请系统权限')).toBeNull();
  expect(screen.queryByText('连接当前桌面')).toBeNull();
  available = true;
  fireEvent.click(screen.getByRole('button', { name: '重新检查' }));
  const connect = await screen.findByRole('button', { name: '连接当前桌面' });
  expect(screen.getByText('后台协作（默认）')).toBeTruthy();
  expect(screen.getByText('实时接管')).toBeTruthy();
  expect(screen.getByText(/移动鼠标或按键即可打断/)).toBeTruthy();
  expect(screen.queryByText('打开专用窗口')).toBeNull();
  expect(screen.queryByLabelText('搜索本机应用')).toBeNull();
  expect(screen.queryByText('当前设备没有可打开的应用。')).toBeNull();
  expect(launch).not.toHaveBeenCalled();
  fireEvent.click(connect);
  await waitFor(() => expect(open).toHaveBeenCalledWith({ ...desktop, title: '当前桌面' }));
  expect(launch).toHaveBeenCalledWith({ kind: 'computer', desktop: true, sessionId: 'session' });
  expect(save.mock.calls).toEqual([[true, 0]]);
  expect(apps).not.toHaveBeenCalled();
});

it('waits for the local grant before listing apps and binds the launched window to this session', async () => {
  let setting = { enabled: false, revision: 0 };
  vi.spyOn(computerUseApi, 'status').mockImplementation(
    async () =>
      ({
        setting,
        composed: true,
        configured: true,
        driver: null,
        probeError: null,
        capabilities: { available: true, permissionStates: [] }
      }) as unknown as ComputerUseStatus
  );
  const save = vi
    .spyOn(computerUseApi, 'setEnabled')
    .mockImplementation(async (enabled, revision) => {
      setting = { enabled, revision: revision + 1 };
      return setting;
    });
  vi.spyOn(interactionsApi, 'listResources').mockResolvedValue({ resources: [] });
  const apps = vi
    .spyOn(interactionsApi, 'applications')
    .mockResolvedValue({ apps: [{ appRef: 'test.fixture', name: 'Fixture' }] });
  const launch = vi.spyOn(interactionsApi, 'launch').mockResolvedValue(resource('computer'));
  const open = vi.fn();
  render(<ComputerTabStart local sessionId="session" onOpenResource={open} />);
  const enable = await screen.findByRole('button', { name: '启用电脑操作' });
  expect(apps).not.toHaveBeenCalled();
  expect(screen.queryByText('连接当前桌面')).toBeNull();
  fireEvent.click(enable);
  fireEvent.click(await screen.findByRole('button', { name: 'Fixture' }));
  await waitFor(() => expect(open).toHaveBeenCalledTimes(1));
  expect(launch).toHaveBeenCalledWith({
    kind: 'computer',
    appRef: 'test.fixture',
    sessionId: 'session'
  });
  const desktop = { ...resource('computer'), desktop: true as const };
  launch.mockResolvedValueOnce(desktop);
  expect(screen.getByText('后台协作（默认）')).toBeTruthy();
  expect(screen.getByText('实时接管')).toBeTruthy();
  fireEvent.click(screen.getByRole('button', { name: '连接当前桌面' }));
  await waitFor(() => expect(open).toHaveBeenLastCalledWith({ ...desktop, title: '当前桌面' }));
  expect(launch).toHaveBeenLastCalledWith({
    kind: 'computer',
    desktop: true,
    sessionId: 'session'
  });
  fireEvent.click(screen.getByRole('button', { name: '停用电脑操作' }));
  await screen.findByRole('button', { name: '启用电脑操作' });
  expect(save.mock.calls).toEqual([
    [true, 0],
    [false, 1]
  ]);
  expect(screen.queryByText('Fixture')).toBeNull();
});
