import { act, fireEvent, render, screen, within, waitFor } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { App } from 'antd';
import { MemoryRouter } from 'react-router-dom';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import ProfileDevicesSection from './ProfileDevicesSection';
const request = vi.hoisted(() => vi.fn());
const host = vi.hoisted(() => ({ presenceAvailable: true, native: false }));
vi.mock('../../shared/api/mobileNativeTransport', () => ({
  hasMobileNativeCarrier: () => host.native
}));
vi.mock('@keeco/shared/api/client', () => ({ apiRequest: request }));
vi.mock('@keeco/shared/host/useHostFeature', () => ({
  useHostFeature: () => host.presenceAvailable
}));
const base = {
  platform: 'macOS',
  browser: 'Safari',
  kind: 'desktop',
  firstIp: '192.0.2.1',
  lastIp: '192.0.2.2',
  firstLoginAt: '2026-10-12T08:00:00Z',
  lastLoginAt: '2026-10-12T08:10:00Z',
  lastSeenAt: '2026-10-12T08:11:00Z',
  blocked: false
};
const devices = [
  { ...base, id: 'primary', name: 'macOS · Safari', primary: true, current: true, online: true },
  {
    ...base,
    id: 'phone',
    kind: 'phone',
    name: 'iOS · Safari',
    primary: false,
    current: false,
    online: false
  },
  {
    ...base,
    id: 'blocked',
    name: 'Windows · Edge',
    primary: false,
    current: false,
    online: false,
    blocked: true
  }
];
beforeEach(() => {
  host.presenceAvailable = true;
  host.native = false;
  request.mockReset();
  request.mockResolvedValue({ data: devices });
});
function mount() {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false }, mutations: { retry: false } }
  });
  return render(
    <QueryClientProvider client={client}>
      <MemoryRouter>
        <App>
          <ProfileDevicesSection />
        </App>
      </MemoryRouter>
    </QueryClientProvider>
  );
}
describe('login device management', () => {
  it('does not request Web login sessions from the native phone host', () => {
    host.native = true;
    mount();
    expect(request).not.toHaveBeenCalled();
    expect(screen.queryByRole('region', { name: '登录设备管理' })).toBeNull();
  });
  it('does not infer offline devices when this host has no presence transport', async () => {
    host.presenceAvailable = false;
    mount();
    const primary = await screen.findByRole('article', { name: '主设备 macOS · Safari' });
    expect(within(primary).getByText('当前设备')).toBeTruthy();
    expect(within(primary).getByText('在线状态未知')).toBeTruthy();
    expect(screen.getByText('在线状态暂不可用')).toBeTruthy();
    expect(screen.queryByText('离线')).toBeNull();
    expect(screen.queryByText('在线')).toBeNull();
    expect(screen.queryByText(/台设备在线/)).toBeNull();
    fireEvent.click(screen.getByRole('tab', { name: /已禁止\s*1/ }));
    expect(
      within(screen.getByRole('article', { name: 'Windows · Edge' })).getByText('已禁止访问')
    ).toBeTruthy();
  });
  it('switches device filters from the keyboard and identifies the selected panel', async () => {
    mount();
    const other = await screen.findByRole('tab', { name: /其他设备/ });
    other.focus();
    fireEvent.keyDown(other, { key: 'ArrowRight' });
    const blocked = screen.getByRole('tab', { name: /已禁止/ });
    expect(document.activeElement).toBe(blocked);
    const panel = screen.getByRole('tabpanel', { name: /已禁止/ });
    expect(panel.id).toBe(blocked.getAttribute('aria-controls'));
    expect(within(panel).getByRole('article', { name: 'Windows · Edge' })).toBeTruthy();
    fireEvent.keyDown(blocked, { key: 'Home' });
    expect(document.activeElement).toBe(other);
    expect(screen.getByRole('tabpanel', { name: /其他设备/ })).toBeTruthy();
  });
  it('separates old sessions and shows a stable browser device code', async () => {
    request.mockResolvedValue({ data: [devices[0]], legacySessions: 3 });
    mount();
    const primary = await screen.findByRole('article', { name: '主设备 macOS · Safari' });
    expect(within(primary).getByText('primary')).toBeTruthy();
    expect(await screen.findByText('还有 3 个旧登录尚未退出')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: '退出旧登录' }));
    const dialog = await screen.findByRole('dialog');
    expect(
      within(dialog).getByText('这些登录需要重新验证身份。当前设备和已识别设备不会退出。')
    ).toBeTruthy();
    fireEvent.click(within(dialog).getByRole('button', { name: '退出旧登录' }));
    await waitFor(() =>
      expect(request).toHaveBeenCalledWith('/api/v1/account/devices/revoke-legacy', {
        method: 'POST'
      })
    );
  });
  it('dates the first login and first IP the device read carries', async () => {
    mount();
    const primary = await screen.findByRole('article', { name: '主设备 macOS · Safari' });
    // The device read carries firstLoginAt and firstIp alongside the last ones;
    // the details must not drop when the session first appeared.
    expect(within(primary).getByText('首次登录')).toBeTruthy();
    expect(within(primary).getByText('首次访问 IP')).toBeTruthy();
    expect(primary.querySelector('time[datetime="2026-10-12T08:00:00Z"]')).not.toBeNull();
    expect(within(primary).getByText('192.0.2.1')).toBeTruthy();
  });

  it('shows truthful online status, protects primary and separates blocked devices', async () => {
    mount();
    const primary = await screen.findByRole('article', { name: '主设备 macOS · Safari' });
    expect(within(primary).getByText('当前设备')).toBeTruthy();
    expect(within(primary).getByText('在线')).toBeTruthy();
    expect(within(primary).queryByRole('button', { name: '禁止访问' })).toBeNull();
    expect(
      within(screen.getByRole('article', { name: 'iOS · Safari' })).getByText('离线')
    ).toBeTruthy();
    fireEvent.click(screen.getByRole('tab', { name: /已禁止\s*1/ }));
    expect(screen.queryByRole('article', { name: 'iOS · Safari' })).toBeNull();
    const blocked = screen.getByRole('article', { name: 'Windows · Edge' });
    expect(within(blocked).getByRole('button', { name: '恢复访问' })).toBeTruthy();
    expect(within(blocked).queryByRole('button', { name: '设为主设备' })).toBeNull();
  });
  it('confirms and submits the selected device rather than optimistic local changes', async () => {
    mount();
    const phone = await screen.findByRole('article', { name: 'iOS · Safari' });
    fireEvent.click(within(phone).getByRole('button', { name: '设为主设备' }));
    const dialog = await screen.findByRole('dialog');
    expect(within(dialog).getByText('iOS · Safari')).toBeTruthy();
    fireEvent.click(within(dialog).getByRole('button', { name: '设为主设备' }));
    await waitFor(() =>
      expect(request).toHaveBeenCalledWith('/api/v1/account/devices/phone', {
        method: 'POST',
        body: { action: 'primary' }
      })
    );
  });
  it('keeps a failed operation reviewable and reports the server error', async () => {
    request.mockImplementation((_path: string, options?: unknown) =>
      options
        ? Promise.reject(Error('请先将其他设备设为主设备。'))
        : Promise.resolve({ data: devices })
    );
    mount();
    const phone = await screen.findByRole('article', { name: 'iOS · Safari' });
    fireEvent.click(within(phone).getByRole('button', { name: '禁止访问' }));
    const dialog = await screen.findByRole('dialog');
    fireEvent.click(within(dialog).getByRole('button', { name: '禁止访问' }));
    expect(await screen.findByText('请先将其他设备设为主设备。')).toBeTruthy();
    expect(screen.getByRole('dialog')).toBeTruthy();
  });
  it('retains the failed target, retries once and prevents duplicate writes', async () => {
    let writes = 0;
    let finish!: () => void;
    const pendingWrite = new Promise<void>((resolve) => {
      finish = resolve;
    });
    request.mockImplementation((_path: string, options?: unknown) => {
      if (!options) return Promise.resolve({ data: devices });
      writes++;
      if (writes === 1) return Promise.reject(Error('暂时无法更新设备'));
      return pendingWrite;
    });
    mount();
    const phone = await screen.findByRole('article', { name: 'iOS · Safari' });
    fireEvent.click(within(phone).getByRole('button', { name: '禁止访问' }));
    const dialog = await screen.findByRole('dialog');
    fireEvent.click(within(dialog).getByRole('button', { name: '禁止访问' }));
    await within(dialog).findByText('暂时无法更新设备');
    expect(within(dialog).getByText('iOS · Safari')).toBeTruthy();
    const submit = within(dialog).getByRole('button', { name: '禁止访问' });
    fireEvent.click(submit);
    fireEvent.click(submit);
    await waitFor(() => expect(writes).toBe(2));
    expect(
      (within(dialog).getByRole('button', { name: '取消' }) as HTMLButtonElement).disabled
    ).toBe(true);
    await act(async () => {
      finish();
      await pendingWrite;
    });
    await waitFor(() =>
      expect(
        request.mock.calls.filter(([path]) => path === '/api/v1/account/devices')
      ).toHaveLength(2)
    );
    expect(writes).toBe(2);
  });
});
