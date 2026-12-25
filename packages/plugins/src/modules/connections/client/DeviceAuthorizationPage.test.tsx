import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { beforeEach, expect, it, vi } from 'vitest';
import DeviceAuthorizationPage from './DeviceAuthorizationPage';
import { ApiError } from '@keeco/shared/api/errors';
const mocks = vi.hoisted(() => ({ request: vi.fn(), login: vi.fn(), status: 'authenticated' }));
vi.mock('@keeco/shared/api/client', () => ({ apiRequest: mocks.request }));
vi.mock('@keeco/shared/auth', () => ({ useAuth: () => ({ status: mocks.status }) }));
vi.mock('@keeco/shared/auth/authChallengeContext', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@keeco/shared/auth/authChallengeContext')>();
  return { ...actual, useAuthChallenge: () => ({ requestLogin: mocks.login }) };
});

const mount = () =>
  render(
    <QueryClientProvider
      client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}
    >
      <DeviceAuthorizationPage />
    </QueryClientProvider>
  );
const openAuthorizationLink = () =>
  window.history.replaceState(null, '', '/device/authorize#code=ABCD-1234-EFGH-5678');
beforeEach(() => {
  window.history.replaceState(null, '', '/device/authorize');
  mocks.request.mockReset();
  mocks.login.mockReset();
  mocks.status = 'authenticated';
});

it('requires explicit enterprise acceptance, preserves pending membership, then explicitly authorizes the phone', async () => {
  window.history.replaceState(
    null,
    '',
    '/device/authorize#enterprise=ABCD-EFGH-JKMN&code=ABCD-1234-EFGH-5678'
  );
  mocks.request.mockImplementation(async (path: string) => {
    if (path.endsWith('/resolve')) return { organizationName: '示例企业' };
    if (path.endsWith('/redeem')) return { status: 'invited' };
    return {
      accountId: 'same-account',
      displayName: '我的账号',
      deviceName: '我的手机',
      expiresAt: '2030-01-01T00:00:00Z'
    };
  });
  mount();
  await screen.findByText('示例企业');
  expect(window.location.hash).toBe('');
  expect(mocks.request).toHaveBeenCalledTimes(1);
  fireEvent.click(screen.getByRole('button', { name: '申请加入' }));
  await screen.findByText(/加入申请已提交，等待企业审核/);
  await screen.findByText('我的手机');
  expect(mocks.request.mock.calls.map(([path]) => path)).toEqual([
    '/api/public/v1/enterprise-codes/resolve',
    '/api/v1/enterprise-codes/redeem',
    '/api/v1/account/device-authorization/inspect'
  ]);
  fireEvent.click(screen.getByRole('button', { name: '确认授权此设备' }));
  await screen.findByRole('heading', { name: '授权已完成' });
  expect(mocks.request).toHaveBeenLastCalledWith('/api/v1/account/device-authorization/approve', {
    method: 'POST',
    body: { code: 'ABCD1234EFGH5678', confirmAccountId: 'same-account' }
  });
});

it('shows the signed-in browser and its management link when opened directly', () => {
  mount();
  expect(screen.getByRole('heading', { name: '当前浏览器' })).toBeTruthy();
  expect(screen.getByText('已登录')).toBeTruthy();
  expect(screen.getByRole('link', { name: '管理登录设备' }).getAttribute('href')).toBe(
    '/profile/devices'
  );
  expect(screen.queryByRole('textbox')).toBeNull();
  expect(mocks.request).not.toHaveBeenCalled();
});

it('requires account inspection and explicit confirmation before granting a device', async () => {
  openAuthorizationLink();
  mocks.request.mockResolvedValue({
    accountId: 'verified-account',
    displayName: '测试账号',
    deviceName: 'KeeCo 桌面应用',
    expiresAt: '2030-01-01T00:00:00Z'
  });
  mount();
  expect(screen.queryByRole('button', { name: '确认授权此设备' })).toBeNull();
  expect(await screen.findByText('测试账号')).toBeTruthy();
  expect(mocks.request).toHaveBeenCalledTimes(1);
  expect(mocks.request).toHaveBeenLastCalledWith('/api/v1/account/device-authorization/inspect', {
    method: 'POST',
    body: { code: 'ABCD1234EFGH5678' },
    signal: expect.any(AbortSignal)
  });
  expect(screen.queryByRole('textbox')).toBeNull();
  expect(screen.getByText('此设备将用你的账号访问有权限的会话和企业资源。')).toBeTruthy();
  expect(screen.queryByText('账号详情')).toBeNull();
  const authorize = screen.getByRole('button', { name: '确认授权此设备' });
  expect(authorize.classList.contains('ant-btn-variant-solid')).toBe(true);
  fireEvent.click(authorize);
  await waitFor(() =>
    expect(mocks.request).toHaveBeenLastCalledWith('/api/v1/account/device-authorization/approve', {
      method: 'POST',
      body: { code: 'ABCD1234EFGH5678', confirmAccountId: 'verified-account' }
    })
  );
  expect(await screen.findByRole('heading', { name: '授权已完成' })).toBeTruthy();
});

it('prompts guests to sign in and does not send a grant request', () => {
  openAuthorizationLink();
  mocks.status = 'guest';
  mount();
  fireEvent.click(screen.getByRole('button', { name: '登录 KeeCo 继续' }));
  expect(mocks.login).toHaveBeenCalledWith('manual');
  expect(mocks.request).not.toHaveBeenCalled();
});

it.each([
  [409, '登录账号已变化，请重新核验设备。'],
  [409, '授权码不存在、已使用或已过期，请在应用中重新发起。'],
  [401, '请先登录 KeeCo。']
])('requires fresh inspection after approval fails with %s: %s', async (status, message) => {
  openAuthorizationLink();
  const preview = {
    accountId: 'first-account',
    displayName: '原账号',
    deviceName: '本机',
    expiresAt: '2030-01-01T00:00:00Z'
  };
  mocks.request
    .mockResolvedValueOnce(preview)
    .mockRejectedValueOnce(new ApiError(status, message))
    .mockResolvedValueOnce({
      ...preview,
      accountId: 'second-account',
      displayName: '重新核验的账号'
    })
    .mockResolvedValueOnce({
      ...preview,
      accountId: 'second-account',
      displayName: '重新核验的账号'
    });
  mount();
  fireEvent.click(await screen.findByRole('button', { name: '确认授权此设备' }));
  expect(await screen.findByText(message)).toBeTruthy();
  expect(screen.queryByRole('button', { name: '确认授权此设备' })).toBeNull();
  expect(screen.queryByRole('heading', { name: '授权已完成' })).toBeNull();
  expect(mocks.request).toHaveBeenCalledTimes(2);
  fireEvent.click(screen.getByRole('button', { name: '重新核验' }));
  expect(await screen.findByText('重新核验的账号')).toBeTruthy();
  fireEvent.click(screen.getByRole('button', { name: '确认授权此设备' }));
  await screen.findByRole('heading', { name: '授权已完成' });
  expect(mocks.request).toHaveBeenLastCalledWith('/api/v1/account/device-authorization/approve', {
    method: 'POST',
    body: { code: 'ABCD1234EFGH5678', confirmAccountId: 'second-account' }
  });
});

it('localizes an enterprise invitation failure instead of showing the server English message', async () => {
  window.history.replaceState(null, '', '/device/authorize#enterprise=ABCD-EFGH-JKMN');
  mocks.request.mockImplementation(async (path: string) => {
    if (path.endsWith('/resolve')) return { organizationName: '示例企业' };
    if (path.endsWith('/redeem'))
      throw new ApiError(410, 'Enterprise code has expired', {
        error: { code: 'code_expired', message: 'Enterprise code has expired' }
      });
    return {};
  });
  mount();
  await screen.findByText('示例企业');
  fireEvent.click(screen.getByRole('button', { name: '申请加入' }));
  expect(await screen.findByText('企业邀请码已过期。')).toBeTruthy();
  expect(document.body.textContent).not.toContain('Enterprise code has expired');
});

it('keeps a failed preview recoverable without sending an approval', async () => {
  openAuthorizationLink();
  mocks.request
    .mockRejectedValueOnce(new ApiError(503, '授权服务暂不可用。'))
    .mockResolvedValueOnce({
      accountId: 'account',
      displayName: '我的账号',
      deviceName: '本机',
      expiresAt: '2030-01-01T00:00:00Z'
    });
  mount();
  await screen.findByText('授权服务暂不可用。');
  expect(screen.queryByRole('button', { name: '确认授权此设备' })).toBeNull();
  const retry = screen.getByRole('button', { name: '重新核验' });
  expect(retry.classList.contains('ant-btn-variant-outlined')).toBe(true);
  fireEvent.click(retry);
  await screen.findByRole('button', { name: '确认授权此设备' });
  expect(mocks.request.mock.calls.every(([path]) => path.endsWith('/inspect'))).toBe(true);
});
