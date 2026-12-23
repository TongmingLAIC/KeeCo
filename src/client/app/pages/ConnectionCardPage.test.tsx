// @vitest-environment-options {"url":"https://company.example/"}
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { MemoryRouter } from 'react-router-dom';
import { beforeEach, expect, it, vi } from 'vitest';
import { readConnectionCode } from '@keeco/contracts';
import { AuthContext, type AuthContextValue } from '@keeco/shared/auth/AuthContext';
import ConnectionCardPage from './ConnectionCardPage';
const state = vi.hoisted(() => ({
  mode: 'local',
  invite: false,
  accountId: '019f5aa0-1234-7000-8000-123456789abc' as string | undefined,
  request: vi.fn(),
  copy: vi.fn()
}));
vi.mock('@keeco/shared/auth', () => ({
  useAuth: () => ({
    user: {
      id: 'member-not-account',
      accountId: state.accountId,
      name: '本人',
      email: 'me@example.test'
    },
    refreshUser: vi.fn()
  }),
  useCan: () => state.invite
}));
vi.mock('@keeco/components/advanced/auth/AccountLoginMethods', () => ({
  AccountLoginMethods: () => <div>登录方式</div>
}));
vi.mock('@keeco/components/advanced/auth/AccountWorkContexts', () => ({
  AccountWorkContexts: ({ action }: { action?: import('react').ReactNode }) => (
    <section>企业与团队{action}</section>
  )
}));
vi.mock('@keeco/shared/api/client', () => ({ apiRequest: state.request }));
vi.mock('@keeco/components/basic', async (original) => ({
  ...(await original<typeof import('@keeco/components/basic')>()),
  copyTextToClipboard: state.copy,
  QRCode: ({ value }: { value: string }) => <div data-testid="qr" data-value={value} />
}));
const encoded = Buffer.from(
  JSON.stringify({
    version: 1,
    invitationId: '019f5aa0-1234-7000-8000-123456789abc',
    deviceId: '019f5aa0-1234-7000-8000-123456789abd',
    secret: 'x'.repeat(43),
    certificate: 'c'.repeat(220),
    endpoint: 'https://192.168.1.2:9000',
    expiresAt: '2030-01-01T00:00:00.000Z',
    label: '办公电脑'
  })
).toString('base64url');
const ready = {
  available: true,
  listener: 'listening',
  device: { deviceId: 'device', label: '办公电脑' },
  pairs: [],
  settings: null
};
const mount = (
  client = new QueryClient({ defaultOptions: { queries: { retry: false } } }),
  session: AuthContextValue | null = null
) =>
  render(
    <MemoryRouter>
      <QueryClientProvider client={client}>
        <AuthContext.Provider value={session}>
          <ConnectionCardPage />
        </AuthContext.Provider>
      </QueryClientProvider>
    </MemoryRouter>
  );
beforeEach(() => {
  state.mode = 'local';
  state.accountId = '019f5aa0-1234-7000-8000-123456789abc';
  state.copy.mockReset().mockResolvedValue(true);
  state.invite = false;
  state.request.mockReset();
});
it('opens enterprise sign-in from the local card without navigating to management', async () => {
  const origin = 'https://enterprise.example.test';
  state.request.mockImplementation(async (path: string) =>
    path.endsWith('/status') ? ready : { mode: 'local', connections: [] }
  );
  mount(undefined, {
    user: { kind: 'local-owner', defaultEnterpriseOrigin: origin }
  } as AuthContextValue);
  fireEvent.click(await screen.findByRole('button', { name: '连接企业' }));
  await screen.findByRole('button', { name: '登录并确认', busy: false });
  expect(screen.getByText(origin)).toBeTruthy();
  expect(state.request.mock.calls.some(([path]) => path.endsWith('/start'))).toBe(false);
});
it('offers one account retry if a refresh fails after the local card and enterprise summary loaded', async () => {
  const client = new QueryClient();
  let offline = false;
  state.request.mockImplementation(async (path: string) => {
    if (path.endsWith('/status')) return ready;
    if (offline) throw new Error('offline');
    return { mode: 'local', connections: [] };
  });
  const view = mount(client);
  try {
    await screen.findByRole('button', { name: '添加设备' });
    offline = true;
    await act(() => client.invalidateQueries({ queryKey: ['account-connection'] }));
    await screen.findByText('连接暂时无法加载');
    expect(screen.queryByText('名片暂不可用')).toBeNull();
    const retry = screen.getByRole('button', { name: '重试' });
    offline = false;
    fireEvent.click(retry);
    await screen.findByRole('button', { name: '添加设备' });
    expect(screen.queryByText('连接暂时无法加载')).toBeNull();
  } finally {
    view.unmount();
    client.clear();
  }
});
it('only offers outbound pairing on a client-only device card', async () => {
  state.request.mockImplementation(async (path: string) =>
    path.endsWith('/status')
      ? { ...ready, clientOnly: true, remoteAvailable: true, listener: 'off' }
      : { mode: 'local', connections: [] }
  );
  mount();
  await screen.findByText(/使用蜂窝网络时/);
  expect(screen.getByRole('button', { name: '输入连接码' })).toBeTruthy();
  expect(screen.queryByRole('button', { name: '添加设备' })).toBeNull();
  expect(state.request.mock.calls.some(([url]) => /\/(prepare|invite)$/.test(url))).toBe(false);
});
it('creates the local device card only after an explicit action and carries the connected enterprise address without credentials', async () => {
  state.request.mockImplementation(async (path: string) => {
    if (path === '/api/v1/account/connection')
      return {
        mode: 'local',
        connections: [
          {
            id: 'connection',
            accountId: 'account',
            baseUrl: 'https://company.example',
            state: 'connected',
            availability: 'available',
            enterprises: [{ id: 'org', name: '示例企业' }]
          }
        ]
      };
    if (path.endsWith('/status') || path.endsWith('/prepare')) return ready;
    if (path.endsWith('/invite')) return { code: encoded, expiresAt: '2030-01-01T00:00:00Z' };
    return {};
  });
  mount();
  if (state.mode === 'local')
    fireEvent.click(await screen.findByRole('button', { name: '添加设备' }));
  const qr = await screen.findByTestId('qr');
  expect(readConnectionCode(qr.getAttribute('data-value')!)).toMatchObject({
    kind: 'device',
    code: encoded,
    serviceOrigin: 'https://company.example'
  });
  expect(state.request.mock.calls.filter(([path]) => path.endsWith('/invite'))).toHaveLength(1);
  expect(screen.queryByRole('combobox')).toBeNull();
  expect(state.request.mock.calls.some(([path]) => path.includes('/device-access'))).toBe(false);
  expect(screen.queryByRole('textbox')).toBeNull();
});
it('prepares the network on request and provides device approval on the card itself', async () => {
  let enabled = false,
    decision = false;
  state.request.mockImplementation(async (path: string) => {
    if (path === '/api/v1/account/connection') return { mode: 'local', connections: [] };
    if (path.endsWith('/status'))
      return {
        ...ready,
        listener: enabled ? 'listening' : 'off',
        pairs: enabled
          ? [
              {
                id: 'peer',
                label: '我的手机',
                direction: 'incoming',
                state: decision ? 'paired' : 'pending',
                acknowledged: true,
                fingerprint: 'fingerprint',
                verificationCode: '12345 67890'
              }
            ]
          : []
      };
    if (path.endsWith('/prepare')) {
      enabled = true;
      return ready;
    }
    if (path.endsWith('/invite')) return { code: encoded, expiresAt: '2030-01-01T00:00:00Z' };
    if (path.endsWith('/decide')) {
      decision = true;
      return {};
    }
    return {};
  });
  mount();
  fireEvent.click(await screen.findByRole('button', { name: '添加设备' }));
  await screen.findByText('12345 67890');
  await screen.findByRole('button', { name: '一致，允许连接' });
  expect(state.request.mock.calls.some(([path]) => path.endsWith('/prepare'))).toBe(true);
  expect(state.request.mock.calls.some(([path]) => path.endsWith('/interfaces'))).toBe(false);
  expect(screen.queryByRole('combobox')).toBeNull();
  expect(screen.queryByRole('button', { name: '开启并继续' })).toBeNull();
  fireEvent.click(await screen.findByRole('button', { name: '一致，允许连接' }));
  await waitFor(() =>
    expect(state.request).toHaveBeenCalledWith('/api/v1/connectors/devices/lan/decide', {
      method: 'POST',
      body: { pairingId: 'peer', approve: true }
    })
  );
});
it('shows a non-secret service code on the cloud card and only exposes invitations to permitted actors', async () => {
  state.mode = 'cloud';
  state.request.mockResolvedValue({ mode: 'cloud', connections: [] });
  const view = mount();
  const qr = await screen.findByTestId('qr');
  expect(readConnectionCode(qr.getAttribute('data-value')!)).toEqual({
    kind: 'service',
    origin: 'https://company.example'
  });
  expect(state.request).toHaveBeenCalledTimes(1);
  expect(screen.queryByRole('button', { name: '邀请加入企业' })).toBeNull();
  view.unmount();
  state.invite = true;
  mount();
  expect(await screen.findByRole('button', { name: '邀请加入企业' })).toBeTruthy();
  expect(state.request.mock.calls.some(([path]) => path === '/api/v1/enterprise-codes')).toBe(
    false
  );
});

it('shows account and enterprise information with the QR, and copies only the authoritative account ID', async () => {
  state.request.mockImplementation(async (path: string) => {
    if (path === '/api/v1/account/connection') return { mode: 'cloud', connections: [] };
    return {};
  });
  const view = mount();
  await screen.findByTestId('qr');
  expect(screen.getByText('me@example.test')).toBeTruthy();
  expect(screen.getByText('账号与安全')).toBeTruthy();
  fireEvent.click(screen.getByText('账号与安全'));
  fireEvent.click(screen.getByRole('button', { name: '复制账号 ID' }));
  expect(state.copy).toHaveBeenCalledWith(state.accountId);
  view.unmount();
  state.accountId = undefined;
  mount();
  expect(await screen.findByText('账号 ID 暂不可用')).toBeTruthy();
  expect(screen.queryByText('member-not-account')).toBeNull();
  expect(screen.queryByRole('button', { name: '复制账号 ID' })).toBeNull();
});
it('renews an expired card automatically without a generate or refresh step', async () => {
  let issued = 0;
  state.request.mockImplementation(async (path: string) => {
    if (path === '/api/v1/account/connection') return { mode: 'local', connections: [] };
    if (path.endsWith('/status') || path.endsWith('/prepare')) return ready;
    if (path.endsWith('/invite'))
      return {
        code: encoded,
        expiresAt: ++issued === 1 ? '2020-01-01T00:00:00Z' : '2030-01-01T00:00:00Z'
      };
    return {};
  });
  mount();
  fireEvent.click(await screen.findByRole('button', { name: '添加设备' }));
  await screen.findByTestId('qr');
  expect(issued).toBe(2);
  expect(screen.queryByRole('button', { name: '显示新的二维码' })).toBeNull();
  expect(screen.queryByRole('button', { name: '撤销二维码' })).toBeNull();
});

it('does not choose an enterprise for a device card when several services are connected', async () => {
  state.request.mockImplementation(async (path: string) => {
    if (path === '/api/v1/account/connection')
      return {
        mode: 'local',
        connections: ['a', 'b'].map((name) => ({
          id: name,
          accountId: 'account',
          baseUrl: `https://${name}.example`,
          state: 'connected',
          availability: 'available',
          enterprises: []
        }))
      };
    if (path.endsWith('/status') || path.endsWith('/prepare')) return ready;
    if (path.endsWith('/invite')) return { code: encoded, expiresAt: '2030-01-01T00:00:00Z' };
    return {};
  });
  mount();
  fireEvent.click(await screen.findByRole('button', { name: '添加设备' }));
  const qr = await screen.findByTestId('qr');
  expect(readConnectionCode(qr.getAttribute('data-value')!)).not.toHaveProperty('serviceOrigin');
  expect(screen.queryByRole('combobox')).toBeNull();
});

it('opening the local page neither starts pairing nor exposes a local account ID', async () => {
  state.request.mockImplementation(async (path: string) =>
    path === '/api/v1/account/connection' ? { mode: 'local', connections: [] } : ready
  );
  mount();
  await screen.findByRole('button', { name: '添加设备' });
  expect(screen.queryByText('账号 ID')).toBeNull();
  expect(screen.queryByText('me@example.test')).toBeNull();
  expect(screen.queryByText('登录方式')).toBeNull();
  expect(state.request.mock.calls.some(([path]) => /\/(prepare|invite|decide)$/.test(path))).toBe(
    false
  );
});

it('does not permit blind approval when the host has no verification digits', async () => {
  state.request.mockImplementation(async (path: string) =>
    path === '/api/v1/account/connection'
      ? { mode: 'local', connections: [] }
      : {
          ...ready,
          pairs: [
            {
              id: 'pair',
              direction: 'incoming',
              state: 'pending',
              label: '手机',
              fingerprint: 'private fingerprint'
            }
          ]
        }
  );
  mount();
  const approve = await screen.findByRole('button', { name: '一致，允许连接' });
  expect(screen.getByRole('button', { name: '拒绝' }).nextElementSibling).toBe(approve);
  expect((approve as HTMLButtonElement).disabled).toBe(true);
  expect(screen.queryByText('private fingerprint')).toBeNull();
  fireEvent.click(approve);
  expect(state.request.mock.calls.some(([path]) => path.endsWith('/decide'))).toBe(false);
});
