import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import {
  computerUseApi,
  interactionsApi,
  type ComputerUseStatus,
  type InteractionResourceSummary
} from '../../shared/api/interactions';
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
const useStatus = (overrides: Partial<ComputerUseStatus> = {}): ComputerUseStatus => ({
  configured: true,
  driver: null,
  composed: false,
  capabilities: null,
  probeError: null,
  gates: {
    driver: 'unconfigured',
    reachability: 'unknown',
    keecoAuthorization: 'unset',
    osAuthorization: 'not_applicable'
  },
  ...overrides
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

it('names the platform fact when status reports an unavailable driver instead of a credential error', async () => {
  vi.spyOn(interactionsApi, 'listResources').mockResolvedValue({ resources: [] });
  vi.spyOn(interactionsApi, 'applications').mockRejectedValue(new Error('管理操作需要独立凭据。'));
  vi.spyOn(computerUseApi, 'status').mockResolvedValue(useStatus());
  render(<ComputerTabStart onOpenResource={vi.fn()} />);
  await screen.findByText('当前平台暂不支持电脑操作（驱动仅支持 macOS）');
  expect(screen.queryByText('电脑操作暂不可用')).toBeNull();
  expect(screen.queryByText(/管理操作需要独立凭据/)).toBeNull();
});

it('names the platform fact when status probes a non-macOS host', async () => {
  vi.spyOn(interactionsApi, 'listResources').mockResolvedValue({ resources: [] });
  vi.spyOn(interactionsApi, 'applications').mockRejectedValue(
    new Error('此主机尚未配置 Computer Use。')
  );
  vi.spyOn(computerUseApi, 'status').mockResolvedValue(
    useStatus({
      capabilities: {
        providerId: 'cua',
        providerVersion: '0.34.1',
        surfaceKinds: ['native-window'],
        observationModes: ['ax', 'image'],
        actions: ['activate'],
        platform: { os: 'linux', arch: 'x64' },
        permissionStates: [],
        available: false
      }
    })
  );
  render(<ComputerTabStart onOpenResource={vi.fn()} />);
  await screen.findByText('当前平台暂不支持电脑操作（驱动仅支持 macOS）');
  expect(screen.queryByText(/此主机尚未配置 Computer Use/)).toBeNull();
});

it('keeps the generic refusal copy when status reports the driver verified on macOS', async () => {
  vi.spyOn(interactionsApi, 'listResources').mockResolvedValue({ resources: [] });
  vi.spyOn(interactionsApi, 'applications').mockRejectedValue(new Error('连接超时'));
  vi.spyOn(computerUseApi, 'status').mockResolvedValue(
    useStatus({
      gates: {
        driver: 'verified',
        reachability: 'unknown',
        keecoAuthorization: 'unset',
        osAuthorization: 'not_applicable'
      }
    })
  );
  render(<ComputerTabStart onOpenResource={vi.fn()} />);
  await screen.findByText('电脑操作暂不可用');
  expect(screen.getByText('连接超时')).toBeTruthy();
  expect(screen.queryByText(/当前平台暂不支持电脑操作/)).toBeNull();
});
