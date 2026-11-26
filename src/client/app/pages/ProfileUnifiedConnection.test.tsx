import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { beforeEach, expect, it, vi } from 'vitest';
import { ProfileUnifiedConnection } from './ProfileUnifiedConnection';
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

it('opens a host-generated authorization flow and directs the person to KeeCo Web', async () => {
  request.mockImplementation(async (path: string) => {
    if (path === '/api/v1/account/connection') return { mode: 'local', connections: [] };
    if (path.endsWith('/authorization/start'))
      return {
        userCode: 'ABCD-1234-EFGH-5678',
        expiresAt: '2030-10-18T23:00:00Z',
        verificationUrl: 'https://enterprise.example.test/device/authorize'
      };
    if (path.endsWith('/authorization/status')) return { state: 'pending' };
    throw Error(path);
  });
  mount();
  fireEvent.click(await screen.findByRole('button', { name: '连接企业' }));
  fireEvent.change(screen.getByLabelText('KeeCo Web 地址'), {
    target: { value: 'https://enterprise.example.test' }
  });
  fireEvent.click(screen.getByRole('button', { name: '生成设备授权码' }));
  expect(await screen.findByLabelText('设备授权码')).toBeTruthy();
  expect(screen.getByRole('link', { name: '打开 KeeCo Web 授权' }).getAttribute('href')).toBe(
    'https://enterprise.example.test/device/authorize#code=ABCD-1234-EFGH-5678'
  );
  expect(screen.getByText('等待授权确认…')).toBeTruthy();
  expect(request).toHaveBeenCalledWith('/api/v1/account/connection/authorization/start', {
    method: 'POST',
    body: { origin: 'https://enterprise.example.test' }
  });
  expect(screen.queryByText('管理台')).toBeNull();
});

it('routes Web users to the branded authorization page', async () => {
  request.mockResolvedValue({ mode: 'cloud', connections: [] });
  mount();
  expect((await screen.findByRole('link', { name: '授权一台本地设备' })).getAttribute('href')).toBe(
    '/device/authorize'
  );
  expect(screen.queryByText('生成一次性授权码')).toBeNull();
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
  expect(await screen.findByText('本机访问已停止，等待云端确认撤销')).toBeTruthy();
  fireEvent.click(screen.getByRole('button', { name: '重试云端撤销' }));
  expect(screen.getByText(/本机资料、历史额度和用量保留/)).toBeTruthy();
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
  expect(screen.getByText(/企业成员关系、管理员分配的权限和其他设备不受影响/)).toBeTruthy();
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

it('keeps header actions available while collapsed and confirms before revoking', async () => {
  request.mockResolvedValue({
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
  });
  mount();
  const revoke = await screen.findByRole('button', { name: '撤销连接' });
  const disclosure = revoke.closest('details')!;
  expect(disclosure.open).toBe(false);
  const address = screen.getByRole('link', { name: 'https://company.example' });
  expect(address.getAttribute('href')).toBe('https://company.example');
  expect(address.getAttribute('rel')).toBe('noopener noreferrer');
  fireEvent.click(address);
  expect(disclosure.open).toBe(false);
  expect(screen.getByRole('link', { name: /Token 用量/ }).getAttribute('href')).toBe(
    'https://company.example/profile/token'
  );
  expect(screen.getByRole('link', { name: /费用账单/ }).getAttribute('href')).toBe(
    'https://company.example/profile/billing'
  );
  fireEvent.click(revoke);
  const dialog = screen.getByRole('dialog', { name: '撤销连接' });
  expect(disclosure.open).toBe(false);
  expect(request.mock.calls.some(([path]) => path.endsWith('/revoke'))).toBe(false);
  expect(request.mock.calls.some(([path]) => path.endsWith('/catalog'))).toBe(false);
  fireEvent.click(within(dialog).getByRole('button', { name: '取消' }));
  expect(request.mock.calls.some(([path]) => path.endsWith('/revoke'))).toBe(false);
});
