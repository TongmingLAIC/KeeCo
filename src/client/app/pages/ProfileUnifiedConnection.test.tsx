import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { beforeEach, expect, it, vi } from 'vitest';
import { ProfileUnifiedConnection } from './ProfileUnifiedConnection';
import { accountConnectionCard } from '@keeco/contracts';
import { AuthContext, type AuthContextValue } from '@keeco/shared/auth/AuthContext';
const request = vi.hoisted(() => vi.fn());
vi.mock('@keeco/shared/api/client', () => ({ apiRequest: request }));
const accountId = '019f5aa0-1234-7000-8000-123456789abc';
const mount = () =>
  render(
    <QueryClientProvider
      client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}
    >
      <ProfileUnifiedConnection />
    </QueryClientProvider>
  );
beforeEach(() => {
  request.mockReset();
});

it('reuses an existing connection to the packaged site without starting a new authorization', async () => {
  const origin = 'https://enterprise.example.test';
  request.mockResolvedValue({
    mode: 'local',
    connections: [
      { id: 'existing', baseUrl: origin, accountId, state: 'connected', availability: 'available' }
    ]
  });
  render(
    <AuthContext.Provider
      value={{ user: { kind: 'local-owner', defaultEnterpriseOrigin: origin } } as AuthContextValue}
    >
      <QueryClientProvider client={new QueryClient()}>
        <ProfileUnifiedConnection />
      </QueryClientProvider>
    </AuthContext.Provider>
  );
  fireEvent.click(await screen.findByRole('button', { name: '连接企业' }));
  await screen.findByText('账号已连接');
  fireEvent.click(screen.getByRole('button', { name: '使用已有邀请' }));
  expect(screen.getByRole('textbox', { name: '连接码或企业邀请' })).toBeTruthy();
  expect(request.mock.calls.every(([path]) => path === '/api/v1/account/connection')).toBe(true);
});

it('previews the Web-issued invitation and connects only after confirmation in the app', async () => {
  const origin = 'https://enterprise.example.test';
  const code = accountConnectionCard(origin, 'one-time-key');
  request.mockImplementation(async (path: string) => {
    if (path === '/api/v1/account/connection') return { mode: 'local', connections: [] };
    if (path.endsWith('/preview'))
      return {
        accountId,
        displayName: '来自网页的账号',
        baseUrl: origin,
        expiresAt: '2030-10-18T23:00:00Z'
      };
    if (path.endsWith('/connect')) return { connected: true };
    throw Error(path);
  });
  mount();
  fireEvent.click(await screen.findByRole('button', { name: '连接企业' }));
  expect(screen.queryByRole('textbox')).toBeNull();
  fireEvent.click(screen.getByRole('button', { name: '使用已有邀请' }));
  const input = screen.getByRole('textbox', { name: '连接码或企业邀请' });
  fireEvent.change(input, { target: { value: origin } });
  fireEvent.click(screen.getByRole('button', { name: '继续' }));
  await screen.findByText('请使用 KeeCo 网页的连接码或企业邀请。');
  expect(request).toHaveBeenCalledTimes(1);

  fireEvent.change(input, { target: { value: code } });
  fireEvent.click(screen.getByRole('button', { name: '继续' }));
  await screen.findByText('来自网页的账号');
  expect(request).toHaveBeenCalledWith('/api/v1/account/connection/preview', {
    method: 'POST',
    body: { authorizationCode: code }
  });
  expect(request.mock.calls.some(([path]) => path.endsWith('/connect'))).toBe(false);
  fireEvent.click(screen.getByRole('button', { name: '确认连接' }));
  await screen.findByText('账号已连接');
  expect(request).toHaveBeenCalledWith('/api/v1/account/connection/connect', {
    method: 'POST',
    body: { authorizationCode: code, confirmAccountId: accountId }
  });
});

it('shows the current browser and offers cross-device scanning without issuing a code on load', async () => {
  request.mockResolvedValue({ mode: 'cloud', connections: [] });
  mount();
  expect(await screen.findByText('当前浏览器')).toBeTruthy();
  expect(screen.getByText('已登录')).toBeTruthy();
  expect(screen.getByRole('link', { name: '管理登录设备' }).getAttribute('href')).toBe(
    '/profile/devices'
  );
  expect(screen.getAllByRole('button', { name: '扫码连接其他设备' })).toHaveLength(1);
  expect(request.mock.calls.map(([path]) => path)).toEqual(['/api/v1/account/connection']);
});

it('leaves a revoked enterprise out of the connection list', async () => {
  request.mockResolvedValue({
    mode: 'local',
    connections: [
      {
        id: 'revoked',
        accountId,
        baseUrl: 'https://testplatform.example.test',
        state: 'revoked',
        availability: 'stopped'
      },
      {
        id: 'live',
        accountId,
        baseUrl: 'https://company.example',
        state: 'connected',
        availability: 'available'
      }
    ]
  });
  mount();
  expect(await screen.findByText('company.example')).toBeTruthy();
  expect(screen.queryByText(/已撤销的设备/)).toBeNull();
  expect(screen.queryByText('testplatform.example.test')).toBeNull();
  expect(screen.queryByText('已撤销')).toBeNull();
});

it('keeps offline revocation pending visible with an explicit retry', async () => {
  request.mockResolvedValue({
    mode: 'local',
    connections: [
      {
        id: 'connection',
        accountId,
        baseUrl: 'https://enterprise.example.test',
        state: 'revocation_pending',
        availability: 'stopped'
      }
    ]
  });
  mount();
  fireEvent.click(await screen.findByText('enterprise.example.test'));
  expect(await screen.findByText('本机访问已停止，服务尚未确认撤销。')).toBeTruthy();
  fireEvent.click(screen.getByRole('button', { name: '重试云端撤销' }));
  expect(screen.getByText('撤销后，此设备将无法访问该账号的会话和企业资源。')).toBeTruthy();
  fireEvent.click(screen.getByRole('button', { name: '确认撤销' }));
  await waitFor(() =>
    expect(request).toHaveBeenCalledWith('/api/v1/account/connection/connection/revoke', {
      method: 'POST'
    })
  );
});

it('keeps enterprise details on the unified page and loads resources only when expanded', async () => {
  request.mockImplementation(async (path: string) => {
    if (path === '/api/v1/account/connection')
      return {
        mode: 'local',
        connections: [
          {
            id: 'connection',
            accountId,
            deviceId: 'device',
            baseUrl: 'https://company.example',
            state: 'connected',
            availability: 'available',
            enterprises: [{ id: 'enterprise', name: '示例企业' }]
          }
        ]
      };
    if (path === '/api/v1/account/resources/catalog') return { models: [], agents: [] };
    throw new Error(path);
  });
  render(
    <QueryClientProvider
      client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}
    >
      <ProfileUnifiedConnection summary />
    </QueryClientProvider>
  );
  await screen.findByText('示例企业');
  expect(request.mock.calls.some(([path]) => path.endsWith('/catalog'))).toBe(false);
  fireEvent.click(screen.getByRole('button', { name: '管理' }));
  await waitFor(() =>
    expect(request.mock.calls.some(([path]) => path.endsWith('/catalog'))).toBe(true)
  );
  fireEvent.click(screen.getByRole('button', { name: '收起' }));
  expect(screen.getByText('示例企业')).toBeTruthy();
  expect(screen.queryByRole('button', { name: '断开此设备连接' })).toBeNull();
  fireEvent.click(screen.getByRole('button', { name: '管理' }));
  fireEvent.click(screen.getByRole('button', { name: '断开此设备连接' }));
  expect(screen.getByText('撤销后，此设备将无法访问该账号的会话和企业资源。')).toBeTruthy();
  expect(request.mock.calls.some(([path]) => path.endsWith('/revoke'))).toBe(false);
});

it('keeps revocation failure inside the confirmation dialog and retries', async () => {
  let attempts = 0;
  request.mockImplementation(async (path: string) => {
    if (path.endsWith('/catalog')) return { models: [], agents: [] };
    if (path.endsWith('/revoke')) {
      if (++attempts === 1) throw new Error('private backend detail');
      return {};
    }
    return {
      mode: 'local',
      connections: [
        {
          id: 'connection',
          accountId,
          baseUrl: 'https://company.example',
          state: 'connected',
          availability: 'available'
        }
      ]
    };
  });
  mount();
  fireEvent.click(await screen.findByText('company.example'));
  fireEvent.click(await screen.findByRole('button', { name: '撤销连接' }));
  const dialog = within(screen.getByRole('dialog', { name: '撤销连接' }));
  fireEvent.click(dialog.getByRole('button', { name: '确认撤销' }));
  expect(await dialog.findByText('操作未完成，请重试。')).toBeTruthy();
  expect(screen.queryByText('private backend detail')).toBeNull();
  fireEvent.click(dialog.getByRole('button', { name: '确认撤销' }));
  await screen.findByText('撤销请求已提交');
  expect(attempts).toBe(2);
});

it('opens connection actions from its summary and confirms before revoking', async () => {
  const response = {
    mode: 'local',
    connections: [
      {
        id: 'connection',
        accountId,
        baseUrl: 'https://company.example',
        state: 'connected',
        availability: 'available'
      }
    ]
  };
  request.mockImplementation(async (path: string) =>
    path.endsWith('/catalog') ? { models: [], agents: [] } : response
  );
  mount();
  const identity = await screen.findByText('company.example', { exact: true });
  const disclosure = identity.closest('details')!;
  expect(disclosure.open).toBe(false);
  expect(disclosure.querySelector('summary')?.querySelector('a, button')).toBeNull();
  expect(screen.queryByRole('button', { name: '撤销连接' })).toBeNull();
  expect(request.mock.calls.some(([path]) => path.endsWith('/catalog'))).toBe(false);
  fireEvent.click(identity);
  expect(disclosure.open).toBe(true);
  const address = screen.getByRole('link', { name: 'https://company.example' });
  expect(address.getAttribute('href')).toBe('https://company.example');
  expect(address.getAttribute('rel')).toBe('noopener noreferrer');
  fireEvent.click(address);
  expect(disclosure.open).toBe(true);
  expect(screen.getByRole('link', { name: /Token 用量/ }).getAttribute('href')).toBe(
    'https://company.example/profile/token'
  );
  expect(screen.getByRole('link', { name: /费用账单/ }).getAttribute('href')).toBe(
    'https://company.example/profile/billing'
  );
  fireEvent.click(screen.getByRole('button', { name: '撤销连接' }));
  const dialog = screen.getByRole('dialog', { name: '撤销连接' });
  expect(disclosure.open).toBe(true);
  expect(request.mock.calls.some(([path]) => path.endsWith('/revoke'))).toBe(false);
  fireEvent.click(within(dialog).getByRole('button', { name: '取消' }));
  expect(request.mock.calls.some(([path]) => path.endsWith('/revoke'))).toBe(false);
});
