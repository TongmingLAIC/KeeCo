import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { MemoryRouter } from 'react-router-dom';
import { ApiError } from '@keeco/shared/api/errors';
import { afterEach, describe, expect, it, vi } from 'vitest';
import ComputerUseGuidePage from './ComputerUseGuidePage';
import type { ComputerUseStatus } from '@keeco/shared/api/interactions';

const statusApi = vi.hoisted(() => ({ status: vi.fn(), setEnabled: vi.fn(), capacity: vi.fn() }));

vi.mock('@keeco/shared/api/interactions', () => ({
  computerUseApi: {
    setEnabled: statusApi.setEnabled,
    status: (...args: unknown[]) => statusApi.status(...args)
  },
  interactionOpsApi: { status: (...args: unknown[]) => statusApi.capacity(...args) }
}));

const DRIVER = {
  binaryPath: '/opt/keeco/cua-driver',
  version: '0.34.1',
  sha256: 'a'.repeat(64),
  verified: true,
  failure: null
};

const grantedStatus: ComputerUseStatus = {
  configured: true,
  driver: DRIVER,
  composed: true,
  capabilities: {
    providerId: 'cua',
    providerVersion: '0.34.1',
    surfaceKinds: ['native-window'],
    observationModes: ['ax', 'image'],
    actions: ['activate', 'set_text', 'pointer'],
    platform: { os: 'macos', arch: 'arm64' },
    permissionStates: [
      { permission: 'accessibility', state: 'granted' },
      { permission: 'screen_capture', state: 'granted' }
    ],
    available: true
  },
  probeError: null,
  probedAt: '2026-11-07T01:00:00Z'
};

function mount() {
  statusApi.capacity.mockResolvedValue({
    capacity: { nodeId: 'local', maxLive: 8, live: 2, countedStatuses: [] }
  });
  return render(
    <MemoryRouter>
      <QueryClientProvider client={new QueryClient()}>
        <ComputerUseGuidePage />
      </QueryClientProvider>
    </MemoryRouter>
  );
}

describe('Computer Use authorization', () => {
  afterEach(() => {
    cleanup();
    statusApi.status.mockReset();
    statusApi.capacity.mockReset();
  });

  it('toggles one account-level switch using the displayed revision', async () => {
    statusApi.status.mockResolvedValue({
      ...grantedStatus,
      setting: { enabled: false, revision: 2 }
    });
    statusApi.setEnabled.mockImplementation(async () => {
      statusApi.status.mockResolvedValue({
        ...grantedStatus,
        setting: { enabled: true, revision: 3 }
      });
    });
    mount();
    expect(await screen.findByText(/电脑操作开关仅影响当前登录的账号/)).toBeDefined();
    const toggle = await screen.findByRole('switch', { name: '允许当前账号使用电脑操作' });
    fireEvent.click(toggle);
    await waitFor(() => expect(toggle.getAttribute('aria-checked')).toBe('true'));
    expect(statusApi.setEnabled).toHaveBeenCalledWith(true, 2);
    expect(await screen.findByText('已允许当前账号使用电脑操作。')).toBeDefined();
    expect(screen.getByText('已允许')).toBeDefined();
    fireEvent.click(screen.getByRole('button', { name: '查看当前账号授权详情' }));
    const detail = within(await screen.findByRole('dialog'));
    expect(detail.getByText('开启')).toBeDefined();
    expect(detail.queryByRole('link', { name: '资源授权' })).toBeNull();
  });

  it('can re-enable a disabled account from its detail using the same revision', async () => {
    statusApi.status.mockResolvedValue({
      ...grantedStatus,
      setting: { enabled: false, revision: 8 }
    });
    statusApi.setEnabled.mockImplementation(async () => {
      statusApi.status.mockResolvedValue({
        ...grantedStatus,
        setting: { enabled: true, revision: 9 }
      });
    });
    mount();
    fireEvent.click(await screen.findByRole('button', { name: '查看当前账号授权详情' }));
    const detail = within(await screen.findByRole('dialog'));
    expect(detail.getByText('已停止电脑操作')).toBeDefined();
    fireEvent.click(detail.getByRole('button', { name: '重新允许' }));
    expect(await detail.findByText('已允许电脑操作')).toBeDefined();
    expect(statusApi.setEnabled).toHaveBeenCalledWith(true, 8);
    expect(detail.queryByRole('button', { name: '重新允许' })).toBeNull();
  });

  it('shows reported permissions, probe time and pinned driver details', async () => {
    statusApi.status.mockResolvedValue(grantedStatus);
    mount();
    await screen.findByText('已通过');
    expect(screen.getByText('2 / 8')).toBeDefined();
    expect(screen.getByText('可达')).toBeDefined();
    expect(screen.getByText('未知')).toBeDefined();
    expect(screen.getAllByText('已授予')).toHaveLength(3);
    expect(screen.getByText('已加载')).toBeDefined();
    expect(screen.getByText(/探测于/)).toBeDefined();
    expect(screen.getByText('辅助功能树、屏幕图像 / 激活、输入、指针')).toBeDefined();
    fireEvent.click(screen.getByText('驱动详情'));
    expect(screen.getByText(DRIVER.binaryPath)).toBeDefined();
    expect(screen.getByText(DRIVER.sha256)).toBeDefined();
  });

  it('guides the missing permission on the machine that executes the driver', async () => {
    statusApi.status.mockResolvedValue({
      ...grantedStatus,
      capabilities: {
        ...grantedStatus.capabilities!,
        permissionStates: [
          { permission: 'accessibility', state: 'granted' },
          { permission: 'screen_capture', state: 'prompt' }
        ],
        available: false,
        availabilityReason: 'cua-driver TCC gate: Screen Recording=prompt'
      },
      permissionHost: { name: 'KeeComputerUse', settingsUrl: 'keeco-computer-use://permissions' }
    });
    mount();
    await screen.findByText('需要屏幕录制权限');
    expect(screen.getAllByText('待授权').length).toBeGreaterThan(0);
    expect(screen.getByText('系统设置 → 隐私与安全性 → 屏幕录制 → KeeComputerUse')).toBeDefined();
    const link = screen.getByRole('link', { name: '打开本机 KeeComputerUse 权限设置' });
    expect(link.getAttribute('href')).toBe('keeco-computer-use://permissions');
    fireEvent.click(screen.getByRole('button', { name: '查看权限详情' }));
    expect(screen.getByRole('heading', { name: '尚未授权屏幕录制' })).toBeDefined();
    expect(screen.getByText('驱动所在的 Mac')).toBeDefined();
    fireEvent.click(screen.getByRole('button', { name: '返回电脑操作' }));
    fireEvent.click(screen.getByText('驱动详情'));
    expect(screen.getByText(/授予辅助功能和屏幕录制权限/)).toBeDefined();
    expect(document.body.textContent).not.toContain('cua-driver TCC gate');
    expect(document.body.textContent).not.toContain('Screen Recording');
  });

  it('names every surface kind and semantic action instead of leaking raw codes', async () => {
    // surfaceKindSchema: web/document/native-window/mobile-screen;
    // semanticActionKindSchema: switch_page/respond_dialog/activate/set_text/...
    statusApi.status.mockResolvedValue({
      ...grantedStatus,
      capabilities: {
        ...grantedStatus.capabilities!,
        surfaceKinds: ['web', 'mobile-screen'],
        actions: ['switch_page', 'respond_dialog', 'activate']
      }
    });
    mount();
    await screen.findByText('已通过');
    const text = document.body.textContent ?? '';
    expect(text).not.toContain('web');
    expect(text).not.toContain('mobile-screen');
    expect(text).not.toContain('switch_page');
    expect(text).not.toContain('respond_dialog');
  });

  it('names an unknown permission and capability in Chinese instead of leaking raw codes', async () => {
    statusApi.status.mockResolvedValue({
      ...grantedStatus,
      capabilities: {
        ...grantedStatus.capabilities!,
        observationModes: ['ax', 'future_mode'],
        permissionStates: [
          { permission: 'accessibility', state: 'granted' },
          { permission: 'future_permission', state: 'prompt' }
        ]
      }
    });
    mount();
    await screen.findByText('已通过');
    const text = document.body.textContent ?? '';
    expect(text).toContain('其他权限');
    expect(text).toContain('其他能力');
    expect(text).not.toContain('future_permission');
    expect(text).not.toContain('future_mode');
  });

  it('returns to the checks when the driver confirms the missing permission', async () => {
    statusApi.status
      .mockResolvedValueOnce({
        ...grantedStatus,
        capabilities: {
          ...grantedStatus.capabilities!,
          permissionStates: [{ permission: 'screen_capture', state: 'denied' }]
        }
      })
      .mockResolvedValue(grantedStatus);
    mount();
    fireEvent.click(await screen.findByRole('button', { name: '查看权限详情' }));
    expect(screen.getByText('已拒绝')).toBeDefined();
    fireEvent.click(screen.getByRole('button', { name: '刷新复检' }));
    await screen.findByRole('table', { name: '电脑操作权限' });
    expect(screen.queryByText('系统权限不足')).toBeNull();
  });

  it('exposes a failed pin without offering the helper or reporting permissions', async () => {
    statusApi.status.mockResolvedValue({
      ...grantedStatus,
      driver: { ...DRIVER, verified: false, failure: 'digest_mismatch' },
      composed: false,
      permissionHost: { name: 'KeeComputerUse', settingsUrl: 'keeco-computer-use://permissions' }
    });
    mount();
    await screen.findByText('驱动未通过校验');
    expect(screen.getByText(/SHA-256 不一致/)).toBeDefined();
    expect(document.body.textContent).not.toContain('digest_mismatch');
    expect(screen.queryByText('已授予')).toBeNull();
    expect(screen.queryByRole('link', { name: /权限设置/ })).toBeNull();
  });

  it('explains a failed pin with server detail in Chinese without leaking the diagnostic or path', async () => {
    statusApi.status.mockResolvedValue({
      ...grantedStatus,
      driver: {
        ...DRIVER,
        verified: false,
        failure: 'digest_mismatch: driver binary digest mismatch at /private/driver/other'
      },
      composed: false
    });
    mount();
    await screen.findByText('驱动未通过校验');
    expect(screen.getByText(/SHA-256 不一致/)).toBeDefined();
    expect(document.body.textContent).not.toContain('digest mismatch');
    expect(document.body.textContent).not.toContain('/private/driver/other');
  });

  it('shows the recovery for an unconfigured driver without fabricating a probe', async () => {
    statusApi.status.mockResolvedValue({
      configured: false,
      driver: null,
      composed: false,
      capabilities: null,
      probeError: null
    });
    mount();
    await screen.findByText('本部署未配置电脑操作');
    expect(screen.getByText(/配置驱动路径、版本和 SHA-256/)).toBeDefined();
    expect(screen.queryByText(/探测于/)).toBeNull();
    expect(screen.queryByText('已授予')).toBeNull();
  });

  it('keeps composition failure distinct from the driver check', async () => {
    statusApi.status.mockResolvedValue({
      ...grantedStatus,
      composed: false,
      composeBlockers: ['缺少执行服务']
    });
    mount();
    await screen.findByText('电脑操作能力尚未加载');
    expect(screen.getByText('缺少执行服务')).toBeDefined();
    expect(screen.getByText('已通过')).toBeDefined();
    expect(screen.queryByText('已授予')).toBeNull();
  });

  it('fails closed when capability probing fails or returns no permission evidence', async () => {
    statusApi.status
      .mockResolvedValueOnce({ ...grantedStatus, probeError: 'driver transport failure' })
      .mockResolvedValueOnce({ ...grantedStatus, capabilities: null });
    mount();
    await screen.findByText('能力探测失败');
    expect(screen.getByText(/无法连接电脑操作驱动/)).toBeDefined();
    expect(document.body.textContent).not.toContain('driver transport failure');
    expect(screen.queryByText('已授予')).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: '刷新复检' }));
    await screen.findByText(/尚未取得有效权限状态/);
    expect(screen.queryByText('已授予')).toBeNull();
  });

  it('distinguishes a reported unknown permission from a missing permission', async () => {
    statusApi.status.mockResolvedValue({
      ...grantedStatus,
      capabilities: {
        ...grantedStatus.capabilities!,
        available: false,
        permissionStates: [{ permission: 'accessibility', state: 'unknown' }],
        availabilityReason: 'driver transport failure'
      }
    });
    mount();
    await screen.findByText('权限状态尚未确认');
    expect(screen.getAllByText('未知').length).toBeGreaterThan(0);
    expect(screen.getByText('未确认')).toBeDefined();
    expect(screen.queryByText('已授予')).toBeNull();
    expect(screen.getByText(/检查权限设置，然后刷新复检/)).toBeDefined();
    fireEvent.click(screen.getByText('驱动详情'));
    expect(screen.getByText(/无法连接电脑操作驱动/)).toBeDefined();
    expect(document.body.textContent).not.toContain('driver transport failure');
  });

  it('does not link to an arbitrary helper URL from the status endpoint', async () => {
    statusApi.status.mockResolvedValue({
      ...grantedStatus,
      permissionHost: { name: 'KeeComputerUse', settingsUrl: 'https://example.invalid/' }
    });
    mount();
    await screen.findByText('已通过');
    expect(screen.queryByRole('link', { name: /权限设置/ })).toBeNull();
  });

  it('retries transient errors and hides cached status when authorization is lost', async () => {
    statusApi.status
      .mockRejectedValueOnce(new Error('连接失败'))
      .mockResolvedValueOnce(grantedStatus)
      .mockRejectedValueOnce(new Error('暂时无法连接'))
      .mockRejectedValueOnce(new ApiError(403, '无权查看'))
      .mockRejectedValueOnce(new Error('连接已中断'))
      .mockResolvedValueOnce(grantedStatus);
    mount();
    await screen.findByText('连接失败');
    expect(screen.queryByText('已授予')).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: '重试' }));
    await screen.findByText('已通过');
    fireEvent.click(screen.getByRole('button', { name: '刷新复检' }));
    await screen.findByText(/下方显示上次读取的状态/);
    expect(screen.getAllByText('已授予')).toHaveLength(3);
    fireEvent.click(screen.getByRole('button', { name: '重试' }));
    await waitFor(() => expect(screen.queryByText('已通过')).toBeNull());
    expect(screen.queryByText(DRIVER.binaryPath)).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: '重试' }));
    await screen.findByText('连接已中断');
    expect(screen.queryByText('已通过')).toBeNull();
    expect(screen.queryByText(/下方显示上次读取的状态/)).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: '重试' }));
    await screen.findByText('已通过');
  });

  it('shows a revoked or denied KeeCo grant separately from OS permission and stops there', async () => {
    statusApi.status.mockResolvedValue({
      ...grantedStatus,
      gates: {
        driver: 'verified',
        reachability: 'reachable',
        keecoAuthorization: 'revoked',
        osAuthorization: 'granted'
      }
    });
    mount();
    await screen.findByText('KeeCo 授权已撤销');
    expect(screen.getByText('已撤销')).toBeDefined();
    expect(screen.getByText('电脑操作已停止。')).toBeDefined();
    expect(screen.getAllByText('已授予').length).toBeGreaterThan(0);
    statusApi.status.mockResolvedValue({
      ...grantedStatus,
      gates: {
        driver: 'verified',
        reachability: 'reachable',
        keecoAuthorization: 'denied',
        osAuthorization: 'denied'
      }
    });
    fireEvent.click(screen.getByRole('button', { name: '刷新复检' }));
    await screen.findByText('KeeCo 授权已拒绝');
    expect(screen.getAllByText('已拒绝').length).toBeGreaterThan(1);
    expect(screen.queryByText('已撤销')).toBeNull();
  });
});
